
import {
  API_BASE,
  CHAT_PATH,
  CHAT_TIMEOUT_MS,
  USER_AGENT,
  BUSINESS_ID,
  REQUEST_FROM,
  PROVIDER,
  randomTraceId,
} from "./config.mjs"
import {
  CODES,
  retryAfterSeconds,
  upstreamError,
  errorBody,
  errorResponseOf,
  chatErrorStatus,
  classifyNetworkError,
} from "./errors.mjs"
import { hasThinkingToggle, resolveModelId } from "./models.mjs"
import { readBusinessCredential } from "./client-store.mjs"
import { credentialOf, uidOf, deviceIdOf, derivedDeviceId } from "./identity.mjs"
import { QUOTA_HINT, upstreamMessageOf } from "./http.mjs"
import { getFetch } from "./runtime.mjs"
import { mergeUsage, normalizeUsage } from "./usage.mjs"
import {
  assertCarryBound,
  malformedFrameError,
  parseSseChunk,
  takeFrames,
} from "./sse.mjs"

const encoder = new TextEncoder()

// 连接/首帧预算：响应头到手即 clearTimeout，body 阶段交给空闲看门狗（C3/T21）。
const CONNECT_TIMEOUT_MS = CHAT_TIMEOUT_MS
// 200 响应头之后必须尽快看到第一个完整 SSE 事件；不能靠正文 idle 兜底。
export const FIRST_FRAME_TIMEOUT_MS = 45_000
// body 空闲上限：只有真实正文/推理/工具调用/usage 才续期，纯 keepalive 不续期（C4/AL5）。
export const BODY_IDLE_MS = 45_000
// finish_reason 之后等 [DONE]（含 usage 尾帧）的短窗口。
export const FINISH_DRAIN_MS = 5_000

function chatUrl() {
  return `${String(API_BASE).replace(/\/+$/, "")}${CHAT_PATH}`
}

export function authHeaders(auth) {
  const uid = uidOf(auth)
  const deviceId = deviceIdOf(auth, uid)

  const headers = new Headers()
  headers.set("content-type", "application/json")
  headers.set("accept", "text/event-stream")
  headers.set("user-agent", USER_AGENT)
  headers.set("accept-encoding", "identity")
  headers.set("businessCredential", credentialOf(auth))
  headers.set("x-uid", uid)
  headers.set("x-device-id", deviceId)
  // X6：每次 attempt 重新生成 trace 与 request-id。复用同一个 id 会让上游幂等去重
  // 把 408 重试/刷新重试判成重复请求，拿回旧响应（刷新后仍 401）。
  headers.set("x-hag-trace-id", randomTraceId())
  headers.set("x-magpie-req-id", randomTraceId())
  headers.set("x-request-from", REQUEST_FROM)
  headers.set("x-businessId", BUSINESS_ID)
  return headers
}

const GATEWAY_MESSAGE_KEYS = ["error.message", "desc", "message", "errorMessage", "error.desc", "error"]

// 帧级/信封级业务码的语义分组。既有精确码表，也有可配置词根：
// 上游换一个字面量不该让鉴权/欠费/模型三类掉回 502。
const AUTH_CODE_HINT = /auth|login|token|session|unauthor|forbidden|credential|未登录|登录已失效|登录过期|重新登录/i
const MODEL_CODE_HINT = /model_not_found|model_unavailable|no_such_model|model_not_exist|unknown_model|模型不存在|模型不可用/i
const QUOTA_CODE_HINT = /quota|balance|insufficient|point|credit|exhaust|欠费|余额|额度|点数|积分/i
const RATE_CODE_HINT = /rate|limit|frequen|too_many|throttl|限流|频率/i
const SERVER_CODE_HINT = /server_error|internal|busy|overload|unavailable|timeout|crowd|拥挤|稍后|繁忙/i
const AUDIT_HINT = /audit|审核不通过|内容审核|安全审核|违规内容|敏感内容/i

// 上游业务码里可以直接读成 HTTP 语义的那几个。
const BUSINESS_CODE_TABLE = new Map([
  ["111110", 402],
  ["4100404", 404],
  ["invalid_token", 401],
  ["authFailed", 401],
  ["model_not_found", 404],
  ["model_unavailable", 404],
  ["quota_exhausted", 402],
  ["insufficient_quota", 402],
  ["rate_limited", 429],
  ["server_error", 503],
])

function httpStatusOfCode(rawCode) {
  const text = String(rawCode ?? "").trim()
  if (!text) return 0
  const exact = BUSINESS_CODE_TABLE.get(text)
  if (exact) return exact
  // 纯数字：既可能是 HTTP 状态码，也可能是业务码；只认 400–599 这段。
  const numeric = Number(text)
  if (Number.isInteger(numeric) && numeric >= 400 && numeric <= 599) return numeric
  return 0
}

function codeLooksLikeSuccess(rawCode) {
  const text = String(rawCode ?? "").trim().toLowerCase()
  return text === "" || text === "0" || text === "200" || text === "ok" || text === "success" || text === "true"
}

export function mapUpstreamError(status, body, headers) {
  const code = Number(status) || 0
  const said = upstreamMessageOf(body, "", { keys: GATEWAY_MESSAGE_KEYS, maxText: 2000 })
  const message = said || `小艺Work 网关返回 HTTP ${code || "未知"}`

  if (code === 401) {
    return { status: 401, code: CODES.sessionExpired, message, signIn: "expired" }
  }
  if (code === 402) {
    // 欠费是终局：不动凭据、不附 retry-after。
    return { status: 402, code: CODES.insufficientQuota, message, signIn: "kept" }
  }
  if (code === 403) {
    // 模型级 403 只搁置该模型；账号级能力 403 才做 1 秒短 rest。
    if (MODEL_CODE_HINT.test(message) || /model|模型/i.test(message)) {
      return { status: 403, code: CODES.modelNotFound, message }
    }
    return { status: 429, code: CODES.rateLimited, message, retryAfter: 1 }
  }
  if (code === 404) return { status: 404, code: CODES.modelNotFound, message }
  if (code === 405) return { status: 501, code: CODES.notImplemented, message }
  if (code === 408) return { status: 504, code: CODES.upstreamTimeout, message }
  if (code === 409) return { status: 409, code: CODES.concurrencyConflict, message }
  if (code === 422) return { status: 400, code: CODES.invalidRequest, message }
  if (code === 429) {
    if (QUOTA_HINT.test(message)) {
      return { status: 402, code: CODES.insufficientQuota, message, signIn: "kept" }
    }
    // O9：429 一定带 retry-after；上游给了就照抄（clamp 1–60），没给回退 60。
    return {
      status: 429,
      code: CODES.rateLimited,
      message,
      retryAfter: retryAfterSeconds(headers?.get?.("retry-after")),
    }
  }
  if (code === 400) {
    return AUDIT_HINT.test(message)
      ? { status: 400, code: CODES.auditBlocked, message, signIn: "kept" }
      : { status: 400, code: CODES.invalidRequest, message }
  }
  if (code === 504) return { status: 504, code: CODES.upstreamTimeout, message }
  if (code >= 500) return { status: 503, code: CODES.upstreamUnavailable, message }
  return { status: 502, code: CODES.upstreamError, message }
}

export function mapErrorFrame(error) {
  const rawCode = String(error?.code ?? error?.errorCode ?? "").trim()
  const message = String(error?.message ?? "").trim() || "小艺Work 网关返回了一个错误帧"

  // 1) 能读成 HTTP 语义的业务码（含 111110 → 402、纯数字 HTTP 码）
  const asHttp = httpStatusOfCode(rawCode)
  if (asHttp) return mapUpstreamError(asHttp, { message })

  // 2) 语义词根
  if (AUTH_CODE_HINT.test(rawCode)) {
    return { status: 401, code: CODES.sessionExpired, message, signIn: "expired" }
  }
  if (MODEL_CODE_HINT.test(rawCode)) {
    return { status: 404, code: CODES.modelNotFound, message }
  }
  if (QUOTA_CODE_HINT.test(rawCode) || QUOTA_HINT.test(message)) {
    return { status: 402, code: CODES.insufficientQuota, message, signIn: "kept" }
  }
  if (RATE_CODE_HINT.test(rawCode)) {
    return { status: 429, code: CODES.rateLimited, message }
  }
  if (SERVER_CODE_HINT.test(rawCode) || /拥挤|稍后|繁忙|busy|overload|try again/i.test(message)) {
    return { status: 503, code: CODES.upstreamUnavailable, message }
  }
  return { status: 502, code: CODES.upstreamError, message }
}

// AC9/AD4/A9：一帧到底算不算错误，四个判定点必须同口径：
// error 对象 → 非成功 code（含 success:false、数字/数字串业务码）→ 才算内容。
export function frameErrorOf(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null
  const rawError = json.error
  if (rawError && typeof rawError === "object") {
    const code = rawError.code ?? json.code ?? json.errorCode
    const message = String(rawError.message ?? rawError.desc ?? "").trim()
    return mapErrorFrame({ code, message })
  }
  if (typeof rawError === "string" && rawError.trim()) {
    return mapErrorFrame({ code: json.code ?? json.errorCode, message: rawError.trim() })
  }
  if (json.success === false) {
    const message = upstreamMessageOf(json, "", { keys: GATEWAY_MESSAGE_KEYS, maxText: 2000 })
    // success:false 但带可识别业务码时按码表走（402/401/404…），否则才退回 502。
    const mapped = mapErrorFrame({ code: json.code ?? json.errorCode, message })
    if (mapped.status !== 502) return mapped
    return { status: 502, code: CODES.upstreamError, message: message || "上游返回 success:false" }
  }
  const rawCode = json.code ?? json.errorCode
  if (codeLooksLikeSuccess(rawCode)) return null
  return mapErrorFrame({ code: rawCode, message: upstreamMessageOf(json, "", { keys: GATEWAY_MESSAGE_KEYS, maxText: 2000 }) })
}


function apiErrorOf(mapped) {
  return upstreamError(mapped.message, mapped.status, {
    code: mapped.code,
    ...(mapped.signIn ? { signIn: mapped.signIn } : {}),
    ...(mapped.retryAfter !== undefined ? { retryAfter: mapped.retryAfter } : {}),
  })
}

function httpError(mapped) {
  return errorResponseOf(apiErrorOf(mapped), { status: mapped.status })
}

function errorFrame(mapped) {
  const payload = errorBody(apiErrorOf(mapped))
  payload.error.status = mapped.status
  return `data: ${JSON.stringify(payload)}\n\n`
}


function vendorDeltaOf(deltaIn) {
  const pick = (primary, legacy) => {
    if (typeof deltaIn?.[primary] === "string") return deltaIn[primary]
    if (typeof deltaIn?.[legacy] === "string") return deltaIn[legacy]
    return ""
  }
  return {
    reasoning: pick("reasoning_content", "reasoning_token_text"),
    content: pick("content", "token_text"),
  }
}

function argumentsOf(toolCall) {
  const fn = toolCall?.function
  if (typeof fn?.arguments === "string") return fn.arguments
  if (typeof toolCall?.value === "string") return toolCall.value
  if (toolCall?.json_value !== undefined) {
    try {
      return JSON.stringify(toolCall.json_value)
    } catch {
      return ""
    }
  }
  return ""
}

function mapToolCalls(toolCalls, decode) {
  const restore = typeof decode === "function" ? decode : null
  return toolCalls.map((toolCall, i) => {
    const name = String(toolCall?.function?.name ?? toolCall?.name ?? "")
    return {
      index: Number.isInteger(toolCall?.index) ? toolCall.index : i,
      id: typeof toolCall?.id === "string" ? toolCall.id : "",
      type: "function",
      function: {
        name: restore ? restore(name) : name,
        arguments: argumentsOf(toolCall),
      },
    }
  })
}

function chunkIdOf(json) {
  const raw = typeof json?.id === "string" ? json.id.trim() : ""
  if (raw && !raw.startsWith("null-")) return `chatcmpl-${raw}`
  return `chatcmpl-${randomTraceId()}`
}

export function translateFrame(json, model, state = {}) {
  const id = state.id || chunkIdOf(json)
  const created = Number.isFinite(state.created) ? state.created : Math.floor(Date.now() / 1000)
  const sentRoles =
    state.sentRoles instanceof Set
      ? state.sentRoles
      : new Set(state.sentRole === true ? [0] : [])

  const frameError = frameErrorOf(json)
  if (frameError) {
    return { id, created, sentRoles, chunks: [], usage: null, error: frameError }
  }

  const usage = normalizeUsage(json?.usage)
  const choices = Array.isArray(json?.choices) ? json.choices : []
  if (!choices.length) return { id, created, sentRoles, chunks: [], usage, error: null }

  const chunks = []
  for (const [position, choice] of choices.entries()) {
    const index = Number.isInteger(choice?.index) ? choice.index : position
    const deltaIn = choice?.delta ?? choice?.message ?? {}
    const { reasoning, content } = vendorDeltaOf(deltaIn)
    const toolCalls = Array.isArray(deltaIn.tool_calls)
      ? mapToolCalls(deltaIn.tool_calls, state.decode)
      : []
    const meaningful = reasoning !== "" || content !== "" || toolCalls.length > 0

    const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : null
    if (!meaningful && !finishReason) continue

    const delta = {}
    if (meaningful && !sentRoles.has(index)) {
      delta.role = typeof deltaIn.role === "string" && deltaIn.role ? deltaIn.role : "assistant"
      sentRoles.add(index)
    }
    if (reasoning !== "") delta.reasoning_content = reasoning
    if (content !== "") delta.content = content
    if (toolCalls.length) delta.tool_calls = toolCalls

    // n>1 时上游会并行给多个 choice：逐条转发，别只留第一个（否则客户端要再来一发）。
    chunks.push({
      id,
      object: "chat.completion.chunk",
      created,
      model: String(model ?? json?.model ?? ""),
      choices: [{ index, delta, finish_reason: finishReason }],
    })
  }
  return { id, created, sentRoles, chunks, usage, error: null }
}

function frameJson(frame) {
  return frame?.json ?? null
}

export function aggregate(frames, decode) {
  let id = ""
  let model = ""
  let usage = null
  let doneSeen = false
  const slots = new Map()

  const slotOf = (index) => {
    let slot = slots.get(index)
    if (!slot) {
      slot = { index, content: "", reasoning: "", finishReason: null, sawFinish: false, toolCalls: new Map() }
      slots.set(index, slot)
    }
    return slot
  }

  for (const frame of frames ?? []) {
    if (String(frame?.data ?? "").trim() === "[DONE]") {
      doneSeen = true
      continue
    }
    if (frame?.parseError) throw malformedFrameError(frame)
    const json = frameJson(frame)
    if (!json || typeof json !== "object") continue
    const frameError = frameErrorOf(json)
    if (frameError) throw apiErrorOf(frameError)

    if (!id && typeof json.id === "string" && !json.id.startsWith("null-")) id = json.id
    if (!model && typeof json.model === "string") model = json.model
    const nextUsage = normalizeUsage(json.usage)
    usage = mergeUsage(usage, nextUsage)

    const choices = Array.isArray(json.choices) ? json.choices : []
    for (const [position, choice] of choices.entries()) {
      const index = Number.isInteger(choice?.index) ? choice.index : position
      const slot = slotOf(index)
      const message = choice?.delta ?? choice?.message ?? {}
      const delta = vendorDeltaOf(message)
      slot.reasoning += delta.reasoning
      slot.content += delta.content

      if (Array.isArray(message.tool_calls)) {
        for (const [i, toolCall] of mapToolCalls(message.tool_calls, decode).entries()) {
          const at = toolCall.index ?? i
          const prev = slot.toolCalls.get(at)
          if (!prev) {
            slot.toolCalls.set(at, toolCall)
            continue
          }
          if (!prev.id && toolCall.id) prev.id = toolCall.id
          if (!prev.function.name && toolCall.function.name) prev.function.name = toolCall.function.name
          prev.function.arguments += toolCall.function.arguments
        }
      }

      if (typeof choice.finish_reason === "string" && choice.finish_reason) {
        slot.finishReason = choice.finish_reason
        slot.sawFinish = true
      }
    }
  }

  if (!slots.size) {
    throw upstreamError("小艺Work 上游没有返回任何 choice（响应形状变了）", 502, {
      code: CODES.upstreamError,
    })
  }

  const ordered = [...slots.values()].sort((a, b) => a.index - b.index)
  if (!ordered.every((slot) => slot.sawFinish)) {
    if (!doneSeen) {
      throw upstreamError("小艺Work 上游流在 finish_reason 之前结束（响应被截断）", 504, {
        code: CODES.upstreamTimeout,
      })
    }
    for (const slot of ordered) {
      if (!slot.sawFinish) {
        slot.finishReason = "stop"
        slot.sawFinish = true
      }
    }
  }

  const callsOf = (slot) =>
    [...slot.toolCalls.values()]
      .filter((call) => Boolean(String(call.function?.name ?? "").trim()))
      .sort((a, b) => a.index - b.index)
      .map((call) => ({
        ...call,
        function: { ...call.function, arguments: call.function.arguments || "{}" },
      }))

  const hasAnswer = ordered.some((slot) => slot.content !== "" || slot.reasoning !== "" || callsOf(slot).length > 0)
  if (!hasAnswer) {
    // AG1：finish_reason 有、可用产出为零不算成功回答，落 502 让宿主看见真空包。
    throw upstreamError("小艺Work 上游给出了 finish_reason 但没有任何正文或工具调用", 502, {
      code: CODES.upstreamError,
    })
  }

  const choices = ordered.map((slot) => {
    const calls = callsOf(slot)
    const message = {
      role: "assistant",
      content: calls.length && slot.content === "" ? null : slot.content,
      ...(slot.reasoning !== "" ? { reasoning_content: slot.reasoning } : {}),
      ...(calls.length ? { tool_calls: calls.map(({ index: _index, ...rest }) => rest) } : {}),
    }
    return { index: slot.index, message, finish_reason: slot.finishReason }
  })

  return {
    id: id ? `chatcmpl-${id}` : `chatcmpl-${randomTraceId()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: String(model || ""),
    choices,
    ...(usage ? { usage } : {}),
  }
}

async function peekFirstFrame(
  response,
  { signal, timeoutMs = FIRST_FRAME_TIMEOUT_MS } = {},
) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const initial = []
  let buffer = ""
  let timer = null
  let onAbort = null
  const deadlineAt = Date.now() + timeoutMs

  const cancel = () => {
    try {
      const promise = reader.cancel()
      if (promise && typeof promise.catch === "function") promise.catch(() => {})
    } catch {
    }
  }

  try {
    for (;;) {
      if (signal?.aborted) {
        cancel()
        throw upstreamError("请求已被调用方取消", 499, { code: CODES.aborted })
      }
      assertCarryBound(buffer)

      const waiters = [
        reader.read().then((value) => ({ value })),
        new Promise((resolve) => {
          const remaining = Math.max(0, deadlineAt - Date.now())
          timer = setTimeout(() => resolve({ timeout: true }), remaining)
          timer.unref?.()
        }),
      ]
      if (signal) {
        waiters.push(
          new Promise((resolve) => {
            onAbort = () => resolve({ aborted: true })
            signal.addEventListener("abort", onAbort, { once: true })
          }),
        )
      }

      const next = await Promise.race(waiters)
      clearTimeout(timer)
      timer = null
      if (onAbort) {
        signal?.removeEventListener?.("abort", onAbort)
        onAbort = null
      }

      if (next?.aborted) {
        cancel()
        throw upstreamError("请求已被调用方取消", 499, { code: CODES.aborted })
      }
      if (next?.timeout) {
        cancel()
        throw upstreamError(
          `小艺Work 上游在 ${timeoutMs}ms 内没有返回任何 SSE 帧`,
          504,
          { code: CODES.upstreamTimeout },
        )
      }

      const { value, done } = next.value
      if (done) {
        buffer += decoder.decode()
        const tail = buffer.trim()
        if (tail) initial.push(...parseSseChunk(tail))
        return { reader, initial, buffer: "", done: true, decoder }
      }
      buffer += decoder.decode(value, { stream: true })
      const taken = takeFrames(buffer)
      buffer = taken.rest
      initial.push(...taken.frames)
      if (initial.length) return { reader, initial, buffer, done: false, decoder }
    }
  } catch (error) {
    cancel()
    throw error
  } finally {
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener?.("abort", onAbort)
  }
}

function translateStream({
  reader,
  initial,
  buffer,
  model,
  id,
  created,
  decoder = new TextDecoder(),
  signal,
  decode,
  idleMs = BODY_IDLE_MS,
  drainMs = FINISH_DRAIN_MS,
  expectedChoices = 1,
}) {
  let state = {
    id: id || "",
    created: Number.isFinite(created) ? created : Math.floor(Date.now() / 1000),
    sentRoles: new Set(),
    decode,
  }
  const queue = []
  let pending = initial.slice()
  let rest = buffer || ""
  let readerDone = false
  let finished = false
  let lastUsage = null
  let sawPayload = false
  let doneFrameSeen = false
  const pendingToolCalls = new Map()
  const emittedRoles = new Set()
  const knownChoices = new Set()
  const finishReasons = new Map()

  const enqueue = (text) => queue.push(text)
  const emitChunk = (chunk) => enqueue(`data: ${JSON.stringify(chunk)}\n\n`)
  const stopReader = (reason) => {
    try {
      const promise = reader.cancel(reason)
      if (promise && typeof promise.catch === "function") promise.catch(() => {})
    } catch {
    }
  }

  // body 阶段只靠空闲看门狗：真实正文才续期，纯 `: keepalive` 不续期（C4/AL5）。
  // 连接阶段的总超时在 forwardChat 里已随首帧 clearTimeout，长回答不再被 10min 截断。
  let idleTimer = null
  let idleResolve = null
  let drainTimer = null
  const clearIdle = () => {
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    idleResolve = null
  }
  const clearDrain = () => {
    if (drainTimer) {
      clearTimeout(drainTimer)
      drainTimer = null
    }
  }
  const armIdle = () => {
    clearIdle()
    if (finished) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      const fire = idleResolve
      idleResolve = null
      fire?.()
    }, idleMs)
    idleTimer.unref?.()
  }
  const armDrain = () => {
    clearDrain()
    if (finished) return
    // finish_reason 到了但 [DONE] 还没来：留一个短窗口收尾帧（含 usage），超时就地收口。
    drainTimer = setTimeout(() => {
      drainTimer = null
      finalize()
    }, drainMs)
    drainTimer.unref?.()
  }

  const detach = () => {
    try {
      signal?.removeEventListener?.("abort", onAbort)
    } catch {
    }
  }
  const onAbort = () => {
    if (finished) return
    clearIdle()
    clearDrain()
    enqueue(
      errorFrame({
        status: 499,
        code: CODES.aborted,
        message: "请求已被调用方取消",
      }),
    )
    finished = true
    stopReader(signal?.reason)
    detach()
  }
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  }

  const flushToolCalls = (choiceIndex) => {
    const selected = [...pendingToolCalls.entries()]
      .filter(([, call]) => call.choiceIndex === choiceIndex)
      .sort((a, b) => a[1].index - b[1].index)
    for (const [key] of selected) pendingToolCalls.delete(key)
    const calls = selected
      .filter(([, call]) => Boolean(String(call.name ?? "").trim()))
      .map(([, call]) => ({
        index: call.index,
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.args || "{}" },
      }))
    if (!calls.length) return
    sawPayload = true
    const delta = { ...(emittedRoles.has(choiceIndex) ? {} : { role: "assistant" }), tool_calls: calls }
    emittedRoles.add(choiceIndex)
    emitChunk({
      id: state.id,
      object: "chat.completion.chunk",
      created: state.created,
      model: String(model ?? ""),
      choices: [{ index: choiceIndex, delta, finish_reason: null }],
    })
  }

  const flushAllToolCalls = () => {
    const choices = new Set([...pendingToolCalls.values()].map((call) => call.choiceIndex))
    for (const choiceIndex of [...choices].sort((a, b) => a - b)) flushToolCalls(choiceIndex)
  }

  const armDrainWhenAllFinished = () => {
    if (!knownChoices.size) return
    if (knownChoices.size < expectedChoices) {
      clearDrain()
      return
    }
    for (const choiceIndex of knownChoices) {
      if (!finishReasons.has(choiceIndex)) {
        clearDrain()
        return
      }
    }
    armDrain()
  }

  const processFrame = (frame) => {
    if (String(frame?.data ?? "").trim() === "[DONE]") {
      doneFrameSeen = true
      // [DONE] 是权威收口信号：不等 EOF，也不因为缺 finish_reason 把完整回答判成失败。
      finalize()
      stopReader()
      return
    }
    if (frame?.parseError) {
      enqueue(errorFrame({ status: 502, code: CODES.upstreamError, message: malformedFrameError(frame).message }))
      finished = true
      clearIdle()
      clearDrain()
      stopReader()
      detach()
      return
    }
    const json = frameJson(frame)
    if (!json) return
    const out = translateFrame(json, model, state)
    state = { id: out.id, created: out.created, sentRoles: out.sentRoles, decode }
    lastUsage = mergeUsage(lastUsage, out.usage)
    if (out.error) {
      enqueue(errorFrame(out.error))
      finished = true
      clearIdle()
      clearDrain()
      stopReader()
      detach()
      return
    }
    let progress = Boolean(out.usage)
    for (const chunk of out.chunks) {
      const choice = chunk.choices?.[0]
      const delta = choice?.delta ?? {}
      const choiceIndex = Number.isInteger(choice?.index) ? choice.index : 0
      const newChoice = !knownChoices.has(choiceIndex)
      knownChoices.add(choiceIndex)
      if (newChoice && !choice?.finish_reason) clearDrain()
      if (choice?.finish_reason) finishReasons.set(choiceIndex, choice.finish_reason)
      else if (finishReasons.has(choiceIndex)) clearDrain()

      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
        progress = true
        for (const call of delta.tool_calls) {
          const callIndex = Number.isInteger(call.index) ? call.index : 0
          const key = `${choiceIndex}:${callIndex}`
          const prev =
            pendingToolCalls.get(key) ??
            { choiceIndex, index: callIndex, id: "", name: "", args: "" }
          if (call.id) prev.id = prev.id || call.id
          const name = call.function?.name ?? ""
          if (name) prev.name = prev.name || name
          prev.args += call.function?.arguments ?? ""
          pendingToolCalls.set(key, prev)
        }
        delete delta.tool_calls
        if (!choice?.finish_reason && !delta.content && !delta.reasoning_content) {
          if (delta.role) state.sentRoles.delete(choiceIndex)
          continue
        }
      }

      if (choice?.finish_reason) flushToolCalls(choiceIndex)
      const roleAlreadySent = emittedRoles.has(choiceIndex)
      if (delta.role) emittedRoles.add(choiceIndex)
      if (choice?.finish_reason && roleAlreadySent) delete delta.role
      if (delta.content || delta.reasoning_content) {
        sawPayload = true
        progress = true
      }
      if (choice?.finish_reason) progress = true
      if (!choice?.finish_reason && Object.keys(delta).length === 0) continue
      emitChunk(chunk)
    }
    if (finishReasons.size) armDrainWhenAllFinished()
    return progress
  }

  const finalize = () => {
    if (finished) return
    clearIdle()
    clearDrain()
    flushAllToolCalls()

    if (!sawPayload) {
      // AG1/AD12：没有任何正文与可用工具调用时，不能发 [DONE] 冒充成功。
      enqueue(
        finishReasons.size || doneFrameSeen
          ? errorFrame({
              status: 502,
              code: CODES.upstreamError,
              message: "小艺Work 上游结束了本轮但没有任何正文或可用工具调用",
            })
          : errorFrame({
              status: 504,
              code: CODES.upstreamTimeout,
              message: "小艺Work 上游流在 finish_reason 之前结束（响应被截断）",
            }),
      )
      finished = true
      stopReader()
      detach()
      return
    }

    const missingFinish = [...knownChoices].filter((choiceIndex) => !finishReasons.has(choiceIndex))
    if (missingFinish.length) {
      if (!doneFrameSeen) {
        enqueue(
          errorFrame({
            status: 504,
            code: CODES.upstreamTimeout,
            message: "小艺Work 上游流在 finish_reason 之前结束（响应被截断）",
          }),
        )
        finished = true
        stopReader()
        detach()
        return
      }
      for (const choiceIndex of missingFinish.sort((a, b) => a - b)) {
        finishReasons.set(choiceIndex, "stop")
        emitChunk({
          id: state.id,
          object: "chat.completion.chunk",
          created: state.created,
          model: String(model ?? ""),
          choices: [{ index: choiceIndex, delta: {}, finish_reason: "stop" }],
        })
      }
    }
    if (lastUsage) {
      emitChunk({
        id: state.id,
        object: "chat.completion.chunk",
        created: state.created,
        model: String(model ?? ""),
        choices: [],
        usage: lastUsage,
      })
    }
    enqueue("data: [DONE]\n\n")
    finished = true
    stopReader()
    detach()
  }

  return new ReadableStream({
    async pull(controller) {
      for (;;) {
        if (queue.length) {
          controller.enqueue(encoder.encode(queue.shift()))
          return
        }
        if (finished) {
          clearIdle()
          clearDrain()
          controller.close()
          return
        }
        if (pending.length) {
          const progress = processFrame(pending.shift())
          if (progress) armIdle()
          continue
        }
        if (readerDone) {
          finalize()
          continue
        }

        if (!idleTimer) armIdle()
        const next = await Promise.race([
          reader.read().catch((e) => ({ error: e })),
          new Promise((resolve) => {
            idleResolve = () => resolve({ idle: true })
          }),
        ])
        idleResolve = null

        if (next?.idle) {
          enqueue(
            errorFrame({
              status: 504,
              code: CODES.upstreamTimeout,
              message: `小艺Work 上游连续 ${idleMs}ms 没有真实数据（只有心跳或完全静默）`,
            }),
          )
          readerDone = true
          finished = true
          stopReader()
          detach()
          continue
        }

        if (next?.error) {
          if (signal?.aborted) {
            enqueue(
              errorFrame({
                status: 499,
                code: CODES.aborted,
                message: "请求已被调用方取消",
              }),
            )
          } else {
            enqueue(
              errorFrame({
                status: 504,
                code: CODES.upstreamTimeout,
                message: `小艺Work 上游流中断：${String(next.error?.message ?? next.error)}`,
              }),
            )
          }
          readerDone = true
          finished = true
          stopReader()
          detach()
          continue
        }
        const { value, done } = next
        if (done) {
          readerDone = true
          rest += decoder.decode()
          const tail = rest.trim()
          if (tail) pending.push(...parseSseChunk(tail))
          rest = ""
          continue
        }
        rest += decoder.decode(value, { stream: true })
        const taken = takeFrames(rest)
        rest = taken.rest
        pending.push(...taken.frames)
        try {
          assertCarryBound(rest)
        } catch (e) {
          enqueue(errorFrame({ status: 502, code: CODES.upstreamError, message: e.message }))
          readerDone = true
          finished = true
          stopReader()
          detach()
        }
      }
    },
    cancel(reason) {
      clearIdle()
      clearDrain()
      detach()
      stopReader(reason)
    },
  })
}

function parseRequestBody(body) {
  if (body === null || body === undefined) return {}
  if (body instanceof ArrayBuffer) body = new TextDecoder().decode(body)
  if (ArrayBuffer.isView(body)) body = new TextDecoder().decode(body)
  if (typeof body !== "string") {
    throw upstreamError("请求体类型不受支持", 400, { code: CODES.invalidRequest })
  }
  const text = body.trim()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw upstreamError("请求体不是合法 JSON", 400, { code: CODES.invalidRequest })
  }
}

// AL6：stream 严格判真。0 / null / "false" 都不是流式；只有 true / 1 / "true" / "1" 才是。
// 键完全缺席时保持既有默认（按流式处理），避免老客户端被静默改成 JSON。
export function wantsStreamOf(source, override) {
  const raw =
    override !== undefined
      ? override
      : source && typeof source === "object"
        ? Object.hasOwn(source, "stream")
          ? source.stream
          : undefined
        : undefined
  if (raw === undefined) return true
  return raw === true || raw === 1 || raw === "true" || raw === "1"
}

// 把已经读完的帧序列翻成一条 OpenAI 兼容 SSE。
// AG3/AG1 要求：content-type 兜底路与正文路共用同一套帧翻译，不能各写一套。
function framesToSse(frames, model, decode) {
  let state = { id: "", created: Math.floor(Date.now() / 1000), sentRoles: new Set(), decode }
  let doneSeen = false
  let lastUsage = null
  let sawPayload = false
  const parts = []
  const knownChoices = new Set()
  const finishReasons = new Map()

  for (const frame of frames ?? []) {
    if (String(frame?.data ?? "").trim() === "[DONE]") {
      doneSeen = true
      continue
    }
    if (frame?.parseError) return { error: { status: 502, code: CODES.upstreamError, message: malformedFrameError(frame).message } }
    const json = frameJson(frame)
    if (!json) continue
    const out = translateFrame(json, model, state)
    state = { id: out.id, created: out.created, sentRoles: out.sentRoles, decode }
    lastUsage = mergeUsage(lastUsage, out.usage)
    if (out.error) return { error: out.error }
    for (const chunk of out.chunks) {
      const choice = chunk.choices?.[0]
      const delta = choice?.delta ?? {}
      const choiceIndex = Number.isInteger(choice?.index) ? choice.index : 0
      knownChoices.add(choiceIndex)
      if (choice?.finish_reason) finishReasons.set(choiceIndex, choice.finish_reason)
      if (delta.content || delta.reasoning_content) sawPayload = true
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.some((call) => String(call.function?.name ?? "").trim())) {
        sawPayload = true
      }
      if (!choice?.finish_reason && Object.keys(delta).length === 0) continue
      if (choice?.finish_reason && Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
        const toolDelta = {
          ...(delta.role ? { role: delta.role } : {}),
          tool_calls: delta.tool_calls,
        }
        parts.push(`data: ${JSON.stringify({
          ...chunk,
          choices: [{ ...choice, delta: toolDelta, finish_reason: null }],
        })}\n\n`)
        delete delta.role
        delete delta.tool_calls
        chunk.choices = [{ ...choice, delta, finish_reason: choice.finish_reason }]
      }
      parts.push(`data: ${JSON.stringify(chunk)}\n\n`)
    }
  }

  if (!sawPayload) {
    return {
      error: finishReasons.size || doneSeen
        ? {
            status: 502,
            code: CODES.upstreamError,
            message: "小艺Work 上游结束了本轮但没有任何正文或可用工具调用",
          }
        : {
            status: 504,
            code: CODES.upstreamTimeout,
            message: "小艺Work 上游流在 finish_reason 之前结束（响应被截断）",
          },
    }
  }
  const missingFinish = [...knownChoices].filter((choiceIndex) => !finishReasons.has(choiceIndex))
  if (missingFinish.length) {
    if (!doneSeen) {
      return {
        error: {
          status: 504,
          code: CODES.upstreamTimeout,
          message: "小艺Work 上游流在 finish_reason 之前结束（响应被截断）",
        },
      }
    }
    for (const choiceIndex of missingFinish.sort((a, b) => a - b)) {
      finishReasons.set(choiceIndex, "stop")
      parts.push(`data: ${JSON.stringify({
        id: state.id,
        object: "chat.completion.chunk",
        created: state.created,
        model: String(model ?? ""),
        choices: [{ index: choiceIndex, delta: {}, finish_reason: "stop" }],
      })}\n\n`)
    }
  }
  if (lastUsage) {
    parts.push(
      `data: ${JSON.stringify({
        id: state.id,
        object: "chat.completion.chunk",
        created: state.created,
        model: String(model ?? ""),
        choices: [],
        usage: lastUsage,
      })}\n\n`,
    )
  }
  parts.push("data: [DONE]\n\n")
  return { text: parts.join("") }
}

export async function fresherCredential(auth, getAuth, readLocalCredential = readBusinessCredential) {
  let fresh = null
  try {
    fresh = typeof getAuth === "function" ? await getAuth() : null
  } catch {
    fresh = null
  }
  const base = fresh ?? auth ?? {}

  let local = null
  try {
    local =
      typeof readLocalCredential === "function"
        ? await readLocalCredential()
        : readBusinessCredential()
  } catch {
    local = null
  }
  if (!local) return null

  const credential = String(local.credential || "").trim()
  const created = Number(local.createdAt)
  const previous = Number(auth?.metadata?.credentialCreatedAt)
  if (!credential) return null
  if (!Number.isFinite(created)) return null
  if (!Number.isFinite(previous) || created <= previous) return null

  const uid = String(auth?.uid ?? "").trim()
  const localUid = String(local.uid ?? "").trim()
  if (!uid || !localUid || localUid !== uid) return null
  const freshUid = String(base?.uid ?? "").trim()
  if (freshUid && freshUid !== uid) return null

  const deviceId = derivedDeviceId(uid)

  return {
    ...base,
    type: "oauth",
    access: credential,
    uid,
    metadata: {
      ...(base?.metadata || {}),
      ...(deviceId ? { deviceId } : {}),
      credentialCreatedAt: created,
    },
  }
}

import { decodeToolName, encodeToolName, normalizeTools } from "./tool-schema.mjs"

const ERROR_BODY_LIMIT = 64 * 1024
const ERROR_BODY_TIMEOUT_MS = 2000

async function readBoundedText(response, signal, { limit = ERROR_BODY_LIMIT, timeoutMs = ERROR_BODY_TIMEOUT_MS } = {}) {
  if (!response?.body) return ""
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  let bytes = 0
  let done = false
  let readError = null
  const cap = Number.isFinite(limit) && limit > 0 ? limit : ERROR_BODY_LIMIT
  const ms = Number(timeoutMs)
  const deadline =
    Number.isFinite(ms) && ms > 0
      ? AbortSignal.timeout(Math.min(ms, 2_147_483_647))
      : null
  const combined = deadline && signal ? AbortSignal.any([deadline, signal]) : deadline || signal
  const onAbort = () => {
    try {
      const promise = reader.cancel()
      if (promise && typeof promise.catch === "function") promise.catch(() => {})
    } catch {
    }
  }
  combined?.addEventListener("abort", onAbort, { once: true })
  if (combined?.aborted) onAbort()
  try {
    while (!done && bytes < cap) {
      const chunk = await reader.read()
      done = chunk.done === true
      if (!chunk.value) continue
      const remaining = cap - bytes
      const value =
        chunk.value.byteLength > remaining ? chunk.value.subarray(0, remaining) : chunk.value
      bytes += value.byteLength
      text += decoder.decode(value, { stream: true })
      if (chunk.value.byteLength > remaining) {
        done = true
        onAbort()
        if (cap > ERROR_BODY_LIMIT) {
          throw upstreamError(`小艺Work 上游响应体超过 ${cap} 字节上限，已停止读取`, 502, {
            code: CODES.upstreamError,
          })
        }
      }
    }
    text += decoder.decode()
  } catch (error) {
    readError = error
  } finally {
    try {
      combined?.removeEventListener("abort", onAbort)
    } catch {
    }
    if (!done) onAbort()
  }
  if (signal?.aborted) {
    throw upstreamError("请求已被调用方取消", 499, { code: CODES.aborted })
  }
  if (deadline?.aborted) {
    throw upstreamError(`读取小艺Work 上游响应体超过 ${ms}ms`, 504, {
      code: CODES.upstreamTimeout,
    })
  }
  if (readError?.name === "ApiError") throw readError
  if (readError) {
    throw upstreamError(`读取小艺Work 上游响应体失败：${String(readError?.message ?? readError)}`, 503, {
      code: CODES.upstreamUnavailable,
    })
  }
  return text
}

function businessErrorOf(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  // AC6/AL4：先按码表判，success:false 只在码表未命中时兜底 502，
  // 否则最该映射的欠费/掉登录反而一律落 502。
  const direct = frameErrorOf(value)
  if (direct) return direct
  const inner = value.data
  if (inner && typeof inner === "object" && !Array.isArray(inner)) {
    return frameErrorOf(inner)
  }
  return null
}

export async function forwardChat({
  body,
  auth,
  getAuth,
  signal,
  stream,
  readLocalCredential,
}) {
  let parsed
  try {
    parsed = parseRequestBody(body)
  } catch (e) {
    return httpError({
      status: chatErrorStatus(e) || 400,
      code: String(e?.code || CODES.invalidRequest),
      message: String(e?.message ?? e),
    })
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return httpError({
      status: 400,
      code: CODES.invalidRequest,
      message: "请求体必须是 JSON 对象（例如 {model, messages}）",
    })
  }

  if (!credentialOf(auth)) {
    return httpError({
      status: 401,
      code: CODES.signInRequired,
      message: "小艺Work 还没有登录凭据，请先在 magpie 里完成一次登录",
    })
  }

  const rawModel = String(parsed?.model ?? "")
  const bareModel = rawModel.replace(/^xiaoyiwork\//i, "")
  const model = String(resolveModelId(bareModel) ?? bareModel)
  const bodyIsJson = typeof body === "string"
  const unchanged =
    bodyIsJson &&
    parsed?.stream === true &&
    model === rawModel &&
    !("temperature" in parsed) &&
    !("top_p" in parsed) &&
    !Array.isArray(parsed.tools) &&
    !(model.startsWith("Kimi_") && parsed.tool_choice?.type === "function") &&
    !(hasThinkingToggle(model) && ("reasoning_effort" in parsed || "reasoningEffort" in parsed))

  const toolNameTable = new Map()
  const decode = (name) => decodeToolName(name, toolNameTable)

  let payload
  if (unchanged) {
    payload = body
  } else {
    const upstreamBody = {
      ...parsed,
      ...(model ? { model } : {}),
      stream: true,
    }
    delete upstreamBody.temperature
    delete upstreamBody.top_p
    try {
      if (Array.isArray(upstreamBody.tools)) {
        upstreamBody.tools = normalizeTools(upstreamBody.tools, toolNameTable)
      }
      // AL1/AL2：扁平形态 {type:"function", name} 也要认，否则非 Kimi 模型会把它原样透传成 400。
      const choice = upstreamBody.tool_choice
      const chosenName =
        choice && typeof choice === "object"
          ? String(choice.function?.name ?? choice.name ?? "").trim()
          : ""
      const wantsNamed = choice && typeof choice === "object" && (choice.type === "function" || Boolean(chosenName))
      if (wantsNamed) {
        const encoded = encodeToolName(chosenName)
        const selected = upstreamBody.tools?.filter(
          (tool) => tool.type === "function" && tool.function?.name === encoded,
        )
        if (!selected?.length) {
          throw upstreamError(
            `tool_choice 指定的工具 ${JSON.stringify(chosenName)} 没有在 tools 里定义`,
            400,
            { code: CODES.invalidRequest },
          )
        }
        if (model.startsWith("Kimi_")) {
          upstreamBody.tools = selected
          upstreamBody.tool_choice = "required"
        } else {
          upstreamBody.tool_choice = {
            type: "function",
            function: { name: encoded },
          }
        }
      }
      // tool_choice 指着必选但根本没给工具：上游会直接 400，这里先剔除。
      if (!Array.isArray(upstreamBody.tools) || !upstreamBody.tools.length) {
        if (upstreamBody.tool_choice !== undefined) delete upstreamBody.tool_choice
        if (Array.isArray(upstreamBody.tools) && !upstreamBody.tools.length) delete upstreamBody.tools
      }
    } catch (e) {
      return httpError({ status: Number(e.status) || 400, code: String(e.code || CODES.invalidRequest), message: String(e.message) })
    }
    if (hasThinkingToggle(model) && ("reasoning_effort" in upstreamBody || "reasoningEffort" in upstreamBody)) {
      const rawEffort = upstreamBody.reasoning_effort ?? upstreamBody.reasoningEffort
      const effort = String(rawEffort ?? "").toLowerCase()
      if (!upstreamBody.thinking) {
        upstreamBody.thinking = {
          type: ["none", "off", "disabled", "min", "minimal"].includes(effort)
            ? "disabled"
            : "enabled",
        }
      }
      delete upstreamBody.reasoning_effort
      delete upstreamBody.reasoningEffort
    }
    payload = JSON.stringify(upstreamBody)
  }

  const wantsStream = wantsStreamOf(parsed, stream)
  const askedChoices = Number(parsed?.n)
  const expectedChoices =
    Number.isInteger(askedChoices) && askedChoices > 0 && askedChoices <= 16 ? askedChoices : 1

  // 生成请求不是幂等操作：HTTP 408 只如实返回，不自动重发。
  const sendOnce = async (snapshot) => {
    // 「响应头」预算：headers 到手就 clearTimeout，body 阶段改由空闲看门狗兜。
    const gate = new AbortController()
    const timer = setTimeout(
      () => gate.abort(new DOMException("响应头超时", "TimeoutError")),
      CONNECT_TIMEOUT_MS,
    )
    timer.unref?.()
    const attemptSignal = signal ? AbortSignal.any([gate.signal, signal]) : gate.signal

    try {
      const response = await getFetch()(chatUrl(), {
        method: "POST",
        headers: authHeaders(snapshot),
        body: payload,
        signal: attemptSignal,
      })
      return { response }
    } catch (e) {
      return { error: fetchFailure(e, signal) }
    } finally {
      clearTimeout(timer)
    }
  }

  const sendOutcome = await sendOnce(auth)
  if (sendOutcome.error) return httpError(sendOutcome.error)
  let response = sendOutcome.response

  if (response.status === 401) {
    const firstText = await readBoundedText(response, signal)
    const fresher = await fresherCredential(auth, getAuth, readLocalCredential)
    if (!fresher) return httpError(mapUpstreamError(401, firstText, response.headers))
    const retried = await sendOnce(fresher)
    if (retried.error) return httpError(retried.error)
    response = retried.response
  }

  if (!response.ok) {
    const text = await readBoundedText(response, signal)
    return httpError(mapUpstreamError(response.status, text, response.headers))
  }

  if (!response.body) {
    return httpError({
      status: 503,
      code: CODES.upstreamUnavailable,
      message: "小艺Work 网关返回了空响应体",
    })
  }

  const contentType = String(response.headers?.get?.("content-type") ?? "").toLowerCase()
  if (!contentType.includes("text/event-stream")) {
    const raw = await readBoundedText(response, signal, {
      limit: 8 * 1024 * 1024,
      timeoutMs: CHAT_TIMEOUT_MS,
    })
    let json = null
    try {
      json = JSON.parse(raw)
    } catch {
    }
    const mapped = businessErrorOf(json)
    if (mapped) return httpError(mapped)
    // 允许一层 data 信封（{success:true,data:{choices:[…]}}）也当完成体处理。
    const completionLike =
      json && typeof json === "object"
        ? Array.isArray(json.choices)
          ? json
          : json.data && typeof json.data === "object" && Array.isArray(json.data.choices)
            ? json.data
            : null
        : null
    if (completionLike) {
      const normalized = {
        ...completionLike,
        choices: completionLike.choices.map((choice) => ({
          ...choice,
          finish_reason: choice?.finish_reason || "stop",
        })),
      }
      const firstMessage = normalized.choices[0]?.message
      if (Array.isArray(firstMessage?.tool_calls)) {
        firstMessage.tool_calls = firstMessage.tool_calls.filter(
          (call) => Boolean(String(call?.function?.name ?? call?.name ?? "").trim()),
        )
      }
      if (!wantsStream) {
        try {
          const completion = aggregate([{ json: normalized }], decode)
          if (model) completion.model = model
          return jsonResponse(completion)
        } catch (e) {
          if (e?.name === "ApiError") return httpErrorFromApiError(e)
          return httpError(fetchFailure(e, signal))
        }
      }
      const rendered = framesToSse(
        [{ json: normalized }, { data: "[DONE]", json: null, parseError: null }],
        model,
        decode,
      )
      if (rendered.error) return httpError(rendered.error)
      return new Response(rendered.text, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
      })
    }
    if (raw.trim() && !raw.includes("data:")) {
      return httpError({
        status: 502,
        code: CODES.upstreamError,
        message: "小艺Work 网关返回了无法识别的非 SSE 响应",
      })
    }
    if (!raw.trim()) {
      return httpError({
        status: 504,
        code: CODES.upstreamTimeout,
        message: "小艺Work 上游在返回任何 SSE 帧之前就结束了",
      })
    }
    // content-type 标错但实际是 SSE 文本时仍按 SSE 解析。
    const frames = parseSseChunk(raw)
    if (!wantsStream) {
      try {
        const completion = aggregate(frames, decode)
        if (model) completion.model = model
        return jsonResponse(completion)
      } catch (e) {
        if (e?.name === "ApiError") return httpErrorFromApiError(e)
        return httpError(fetchFailure(e, signal))
      }
    }
    // 同一条帧翻译流水线（vendor 字段映射、槽过滤、usage 尾帧、单一 [DONE]）。
    const rendered = framesToSse(frames, model, decode)
    if (rendered.error) return httpError(rendered.error)
    return new Response(rendered.text, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
    })
  }

  if (!wantsStream) {
    try {
      const frames = parseSseChunk(
        await readBoundedText(response, signal, { limit: 8 * 1024 * 1024, timeoutMs: CHAT_TIMEOUT_MS }),
      )
      const completion = aggregate(frames, decode)
      if (model) completion.model = model
      return jsonResponse(completion)
    } catch (e) {
      if (e?.name === "ApiError") return httpErrorFromApiError(e)
      return httpError(fetchFailure(e, signal))
    }
  }

  let peeked
  try {
    peeked = await peekFirstFrame(response, { signal })
  } catch (e) {
    if (e?.name === "ApiError") return httpErrorFromApiError(e)
    return httpError(fetchFailure(e, signal))
  }

  const first = peeked.initial[0]
  if (String(first?.data ?? "").trim() === "[DONE]") {
    try {
      await peeked.reader.cancel().catch(() => {})
    } catch {
    }
    return httpError({
      status: 502,
      code: CODES.upstreamError,
      message: "小艺Work 上游只返回了 [DONE]，没有任何正文或工具调用",
    })
  }
  if (first?.parseError) {
    try {
      await peeked.reader.cancel().catch(() => {})
    } catch {
    }
    return httpError({ status: 502, code: CODES.upstreamError, message: malformedFrameError(first).message })
  }
  const firstJson = frameJson(first)
  const firstError = frameErrorOf(firstJson)
  if (firstError) {
    try {
      await peeked.reader.cancel().catch(() => {})
    } catch {
    }
    return httpError(firstError)
  }

  if (peeked.done && !peeked.initial.length) {
    return httpError({
      status: 504,
      code: CODES.upstreamTimeout,
      message: "小艺Work 上游在返回任何 SSE 帧之前就结束了",
    })
  }

  const bodyStream = translateStream({
    reader: peeked.reader,
    initial: peeked.initial,
    buffer: peeked.buffer,
    decoder: peeked.decoder,
    decode,
    model,
    id: chunkIdOf(firstJson ?? {}),
    created: Math.floor(Date.now() / 1000),
    signal,
    expectedChoices,
  })

  return new Response(bodyStream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  })
}

function httpErrorFromApiError(err) {
  return errorResponseOf(err)
}

function fetchFailure(error, signal) {
  const { status, code, kind } = classifyNetworkError(error, { aborted: signal?.aborted === true })
  if (kind === "aborted") return { status, code, message: "请求已被调用方取消" }
  if (kind === "timeout") {
    return {
      status,
      code,
      message: `小艺Work 网关在 ${CHAT_TIMEOUT_MS}ms 内没有响应（或响应被中断）`,
    }
  }
  return {
    status,
    code,
    message: `连接小艺Work 网关失败：${String(error?.message ?? error)}`,
  }
}

function jsonResponse(value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

export function modelsResponse(table) {
  const data = Object.entries(table ?? {}).map(([key, model]) => ({
    id: String(model?.id ?? key),
    object: "model",
    created: 0,
    owned_by: PROVIDER,
    name: String(model?.name ?? model?.id ?? key),
  }))

  return jsonResponse({ object: "list", data })
}

export { normalizeUsage, parseSseChunk }

export const _test = Object.freeze({
  peekFirstFrame,
  translateStream,
  framesToSse,
  mergeUsage,
})
