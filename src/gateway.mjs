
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
  upstreamError,
  errorBody,
  errorResponseOf,
  chatErrorStatus,
  classifyNetworkError,
} from "./errors.mjs"
import { hasThinkingToggle, resolveModelId } from "./models.mjs"
import { readBusinessCredential } from "./client-store.mjs"
import { credentialOf, uidOf, deviceIdOf, derivedDeviceId } from "./identity.mjs"
import { QUOTA_HINT, upstreamMessageOf, withTimeout } from "./http.mjs"
import { getFetch } from "./runtime.mjs"

const encoder = new TextEncoder()

const TIMEOUT_RETRY_LIMIT = 4
const TIMEOUT_RETRY_BACKOFF_MS = [400, 800, 1600]

function chatUrl() {
  return `${String(API_BASE).replace(/\/+$/, "")}${CHAT_PATH}`
}

export function authHeaders(auth, requestId = "") {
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
  headers.set("x-hag-trace-id", randomTraceId())
  if (requestId) headers.set("x-magpie-req-id", String(requestId))
  headers.set("x-request-from", REQUEST_FROM)
  headers.set("x-businessId", BUSINESS_ID)
  return headers
}

const GATEWAY_MESSAGE_KEYS = ["error.message", "desc", "message", "errorMessage", "error.desc", "error"]

export function mapUpstreamError(status, body) {
  const code = Number(status) || 0
  const said = upstreamMessageOf(body, "", { keys: GATEWAY_MESSAGE_KEYS, maxText: 2000 })
  const message = said || `小艺Work 网关返回 HTTP ${code || "未知"}`

  if (code === 401) {
    return { status: 401, code: CODES.sessionExpired, message, signIn: "expired" }
  }
  if (code === 400) return { status: 400, code: CODES.invalidRequest, message }
  if (code === 429) {
    if (QUOTA_HINT.test(message)) return { status: 402, code: CODES.insufficientQuota, message }
    return { status: 429, code: CODES.rateLimited, message }
  }
  if (code === 402) return { status: 402, code: CODES.insufficientQuota, message }
  if (code === 403) {
    return { status: 402, code: CODES.insufficientQuota, message }
  }
  if (code === 404) {
    return { status: 502, code: CODES.upstreamError, message }
  }
  if (code === 408) {
    return { status: 504, code: CODES.upstreamTimeout, message }
  }
  if (code >= 500) return { status: 503, code: CODES.upstreamUnavailable, message }
  return { status: 502, code: CODES.upstreamError, message }
}

export function mapErrorFrame(error) {
  const rawCode = String(error?.code ?? "")
  const message = String(error?.message ?? "").trim() || "小艺Work 网关返回了一个错误帧"

  if (rawCode === "111110") {
    return { status: 402, code: CODES.insufficientQuota, message }
  }
  if (rawCode === "authFailed" || /^auth/i.test(rawCode)) {
    return { status: 401, code: CODES.sessionExpired, message, signIn: "expired" }
  }
  if (rawCode === "model_not_found" || rawCode === "model_unavailable") {
    return { status: 404, code: CODES.modelNotFound, message }
  }
  if (QUOTA_HINT.test(message)) {
    return { status: 402, code: CODES.insufficientQuota, message }
  }
  if (rawCode === "server_error" || /拥挤|稍后|繁忙|busy|overload|try again/i.test(message)) {
    return { status: 503, code: CODES.upstreamUnavailable, message }
  }
  return { status: 502, code: CODES.upstreamError, message }
}

function apiErrorOf(mapped) {
  return upstreamError(mapped.message, mapped.status, {
    code: mapped.code,
    ...(mapped.signIn ? { signIn: mapped.signIn } : {}),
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

function numberFrom(...values) {
  for (const value of values) {
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return 0
}

export function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object" || !Object.keys(usage).length) return null
  const prompt = numberFrom(usage.prompt_tokens, usage.input_tokens)
  const completion = numberFrom(usage.completion_tokens, usage.output_tokens)
  const total = numberFrom(usage.total_tokens, prompt + completion)
  const out = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total }
  const details = usage.prompt_tokens_details
  if (details && typeof details === "object") {
    out.prompt_tokens_details = { cached_tokens: numberFrom(details.cached_tokens) }
  }
  const completionDetails = usage.completion_tokens_details
  if (completionDetails && typeof completionDetails === "object") {
    out.completion_tokens_details = {
      reasoning_tokens: numberFrom(completionDetails.reasoning_tokens),
    }
  }
  return out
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

function mapToolCalls(toolCalls) {
  return toolCalls.map((toolCall, i) => ({
    index: Number.isInteger(toolCall?.index) ? toolCall.index : i,
    id: typeof toolCall?.id === "string" ? toolCall.id : "",
    type: "function",
    function: {
      name: String(toolCall?.function?.name ?? toolCall?.name ?? ""),
      arguments: argumentsOf(toolCall),
    },
  }))
}

function chunkIdOf(json) {
  const raw = typeof json?.id === "string" ? json.id.trim() : ""
  if (raw && !raw.startsWith("null-")) return `chatcmpl-${raw}`
  return `chatcmpl-${randomTraceId()}`
}

export function translateFrame(json, model, state = {}) {
  const id = state.id || chunkIdOf(json)
  const created = Number.isFinite(state.created) ? state.created : Math.floor(Date.now() / 1000)
  let sentRole = state.sentRole === true

  if (json?.error) {
    return { id, created, sentRole, chunks: [], usage: null, error: mapErrorFrame(json.error) }
  }

  const usage = normalizeUsage(json?.usage)
  const choice = json?.choices?.[0]
  if (!choice) return { id, created, sentRole, chunks: [], usage, error: null }

  const deltaIn = choice.delta ?? choice.message ?? {}
  const { reasoning, content } = vendorDeltaOf(deltaIn)
  const toolCalls = Array.isArray(deltaIn.tool_calls) ? mapToolCalls(deltaIn.tool_calls) : []
  const meaningful = reasoning !== "" || content !== "" || toolCalls.length > 0

  const finishReason = typeof choice.finish_reason === "string" ? choice.finish_reason : null
  if (!meaningful && !finishReason) return { id, created, sentRole, chunks: [], usage, error: null }

  const delta = {}
  if (meaningful && !sentRole) {
    delta.role = typeof deltaIn.role === "string" && deltaIn.role ? deltaIn.role : "assistant"
    sentRole = true
  }
  if (reasoning !== "") delta.reasoning_content = reasoning
  if (content !== "") delta.content = content
  if (toolCalls.length) delta.tool_calls = toolCalls

  const chunk = {
    id,
    object: "chat.completion.chunk",
    created,
    model: String(model ?? json?.model ?? ""),
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
  return { id, created, sentRole, chunks: [chunk], usage, error: null }
}

const normalizeBreaks = (text) => String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n")

function parseFrameBlock(raw, baseId = null) {
  const frames = []
  let id = baseId
  let dataLines = []
  const flush = () => {
    if (!dataLines.length) return
    const data = dataLines.join("\n").trim()
    dataLines = []
    if (!data) return
    let json = null
    if (data !== "[DONE]") {
      try {
        json = JSON.parse(data)
      } catch {
        json = null
      }
    }
    frames.push({ id, data, json })
  }
  for (const line of raw.split("\n")) {
    if (line.startsWith("id:")) {
      flush()
      const n = Number(line.slice(3).trim())
      if (Number.isFinite(n)) id = n
      continue
    }
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trim())
      continue
    }
    // SSE 规范：空行或任何非 data 字段都结束当前 data 块。
    flush()
  }
  flush()
  return frames
}

export function parseSseChunk(text) {
  const frames = []
  for (const raw of normalizeBreaks(text).split("\n\n")) {
    if (!raw.trim()) continue
    frames.push(...parseFrameBlock(raw))
  }
  return frames
}

function takeFrames(buffer) {
  const frames = []
  let rest = normalizeBreaks(buffer)
  let at = rest.indexOf("\n\n")
  while (at >= 0) {
    const raw = rest.slice(0, at)
    rest = rest.slice(at + 2)
    if (raw.trim()) frames.push(...parseFrameBlock(raw))
    at = rest.indexOf("\n\n")
  }
  return { frames, rest }
}

function frameJson(frame) {
  return frame?.json ?? null
}

export function aggregate(frames) {
  let id = ""
  let model = ""
  let content = ""
  let reasoning = ""
  let finishReason = null
  let usage = null
  let sawFinish = false
  const toolCalls = new Map()

  for (const frame of frames ?? []) {
    const json = frameJson(frame)
    if (!json) continue
    if (json.error) throw apiErrorOf(mapErrorFrame(json.error))

    if (!id && typeof json.id === "string" && !json.id.startsWith("null-")) id = json.id
    if (!model && typeof json.model === "string") model = json.model
    const nextUsage = normalizeUsage(json.usage)
    if (nextUsage) usage = nextUsage

    const choice = json?.choices?.[0]
    if (!choice) continue
    const message = choice.delta ?? choice.message ?? {}
    const delta = vendorDeltaOf(message)
    reasoning += delta.reasoning
    content += delta.content

    if (Array.isArray(message.tool_calls)) {
      for (const [i, toolCall] of mapToolCalls(message.tool_calls).entries()) {
        const at = toolCall.index ?? i
        const prev = toolCalls.get(at)
        if (!prev) {
          toolCalls.set(at, toolCall)
          continue
        }
        if (!prev.id && toolCall.id) prev.id = toolCall.id
        if (!prev.function.name && toolCall.function.name) prev.function.name = toolCall.function.name
        prev.function.arguments += toolCall.function.arguments
      }
    }

    if (typeof choice.finish_reason === "string" && choice.finish_reason) {
      finishReason = choice.finish_reason
      sawFinish = true
    }
  }

  if (!sawFinish) {
    throw upstreamError("小艺Work 上游流在 finish_reason 之前结束（响应被截断）", 504, {
      code: CODES.upstreamTimeout,
    })
  }

  const calls = [...toolCalls.values()]
    .filter((call) => Boolean(String(call.function?.name ?? "").trim()))
    .sort((a, b) => a.index - b.index)
    .map((call) => ({
      ...call,
      function: { ...call.function, arguments: call.function.arguments || "{}" },
    }))
  const message = {
    role: "assistant",
    content: calls.length && content === "" ? null : content,
    ...(reasoning !== "" ? { reasoning_content: reasoning } : {}),
    ...(calls.length ? { tool_calls: calls.map(({ index: _index, ...rest }) => rest) } : {}),
  }

  return {
    id: id ? `chatcmpl-${id}` : `chatcmpl-${randomTraceId()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: String(model || ""),
    choices: [{ index: 0, message, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  }
}

const SSE_CARRY_LIMIT = 1024 * 1024

function assertCarryBound(buffer) {
  if (String(buffer ?? "").length <= SSE_CARRY_LIMIT) return
  throw upstreamError("上游 SSE 事件超过 1MiB 仍未结束（已中止，避免无限缓冲）", 502, {
    code: CODES.upstreamError,
  })
}

async function peekFirstFrame(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const initial = []
  let buffer = ""

  for (;;) {
    const { value, done } = await reader.read()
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
    try {
      assertCarryBound(buffer)
    } catch (e) {
      try {
        reader.cancel().catch(() => {})
      } catch {
      }
      throw e
    }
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
}) {
  let state = {
    id: id || "",
    created: Number.isFinite(created) ? created : Math.floor(Date.now() / 1000),
    sentRole: false,
  }
  const queue = []
  let pending = initial.slice()
  let rest = buffer || ""
  let readerDone = false
  let finished = false
  let finishSeen = false
  let lastUsage = null
  const pendingToolCalls = new Map()
  let roleSent = false

  const enqueue = (text) => queue.push(text)
  const stopReader = (reason) => {
    try {
      const promise = reader.cancel(reason)
      if (promise && typeof promise.catch === "function") promise.catch(() => {})
    } catch {
    }
  }
  const detach = () => {
    try {
      signal?.removeEventListener?.("abort", onAbort)
    } catch {
    }
  }
  const onAbort = () => {
    if (finished) return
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

  const flushToolCalls = () => {
    if (!pendingToolCalls.size) return
    const calls = [...pendingToolCalls.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, call]) => Boolean(String(call.name ?? "").trim()))
      .map(([index, call]) => ({
        index,
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.args || "{}" },
      }))
    pendingToolCalls.clear()
    if (!calls.length) return
    const delta = { ...(roleSent ? {} : { role: "assistant" }), tool_calls: calls }
    roleSent = true
    enqueue(
      `data: ${JSON.stringify({
        id: state.id,
        object: "chat.completion.chunk",
        created: state.created,
        model: String(model ?? ""),
        choices: [{ index: 0, delta, finish_reason: null }],
      })}\n\n`,
    )
  }

  const processFrame = (frame) => {
    if (String(frame?.data ?? "").trim() === "[DONE]") {
      finalize()
      stopReader()
      return
    }
    const json = frameJson(frame)
    if (!json) return
    const out = translateFrame(json, model, state)
    state = { id: out.id, created: out.created, sentRole: out.sentRole }
    if (out.usage) lastUsage = out.usage
    if (out.error) {
      enqueue(errorFrame(out.error))
      finished = true
      stopReader()
      detach()
      return
    }
    for (const chunk of out.chunks) {
      const choice = chunk.choices?.[0]
      const delta = choice?.delta ?? {}
      if (choice?.finish_reason) finishSeen = true

      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
        for (const call of delta.tool_calls) {
          const prev = pendingToolCalls.get(call.index) ?? { id: "", name: "", args: "" }
          if (call.id) prev.id = prev.id || call.id
          const name = call.function?.name ?? ""
          if (name) prev.name = prev.name || name
          prev.args += call.function?.arguments ?? ""
          pendingToolCalls.set(call.index, prev)
        }
        delete delta.tool_calls
        if (!choice?.finish_reason && !delta.content && !delta.reasoning_content) {
          if (!roleSent) state = { ...state, sentRole: false }
          continue
        }
      }

      if (choice?.finish_reason) flushToolCalls()
      if (delta.role) roleSent = true
      if (!choice?.finish_reason && Object.keys(delta).length === 0) continue
      enqueue(`data: ${JSON.stringify(chunk)}\n\n`)
    }
    if (finishSeen && !finished) finalize()
  }

  const finalize = () => {
    if (finished) return
    if (!finishSeen) {
      enqueue(
        errorFrame({
          status: 504,
          code: CODES.upstreamTimeout,
          message: "小艺Work 上游流在 finish_reason 之前结束（响应被截断）",
        }),
      )
    } else {
      if (lastUsage) {
        enqueue(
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
      enqueue("data: [DONE]\n\n")
    }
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
          controller.close()
          return
        }
        if (pending.length) {
          processFrame(pending.shift())
          continue
        }
        if (readerDone) {
          finalize()
          continue
        }

        const next = await reader.read().catch((e) => ({ error: e }))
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

function sleepUnlessAborted(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    function finish() {
      clearTimeout(timer)
      signal?.removeEventListener("abort", finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal?.addEventListener("abort", finish, { once: true })
    if (signal?.aborted) finish()
  })
}

import { normalizeTools } from "./tool-schema.mjs"

const ERROR_BODY_LIMIT = 64 * 1024
const ERROR_BODY_TIMEOUT_MS = 2000

async function readBoundedText(response, signal, { limit = ERROR_BODY_LIMIT, timeoutMs = ERROR_BODY_TIMEOUT_MS } = {}) {
  if (!response?.body) return ""
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  let done = false
  const deadline = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([deadline, signal]) : deadline
  const onAbort = () => {
    try {
      const promise = reader.cancel()
      if (promise && typeof promise.catch === "function") promise.catch(() => {})
    } catch {
    }
  }
  combined.addEventListener("abort", onAbort, { once: true })
  if (combined.aborted) onAbort()
  try {
    while (!done && text.length < limit) {
      const chunk = await reader.read()
      done = chunk.done === true
      if (chunk.value) text += decoder.decode(chunk.value, { stream: true })
    }
    text += decoder.decode()
  } catch {
  } finally {
    try {
      combined.removeEventListener("abort", onAbort)
    } catch {
    }
    if (!done) onAbort()
  }
  return text.slice(0, limit)
}

function businessErrorOf(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const said = upstreamMessageOf(value, "", {
    keys: ["message", "desc", "errorMessage", "error.message", "error.desc"],
    maxText: 2000,
  })
  const rawError = value.error
  if (typeof rawError === "string" && rawError.trim()) {
    return mapErrorFrame({ code: value.code, message: rawError.trim() })
  }
  if (rawError && typeof rawError === "object") {
    return mapErrorFrame({
      code: rawError.code ?? value.code,
      message: String(rawError.message ?? rawError.desc ?? said ?? ""),
    })
  }
  if (value.success === false) {
    return { status: 502, code: CODES.upstreamError, message: said || "上游返回 success:false" }
  }
  const code = value.code ?? value.errorCode
  if (code === undefined || code === null || code === "") return null
  const text = String(code).trim()
  if (text === "0" || text === "200") return null
  return mapErrorFrame({ code: text, message: said })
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
      if (Array.isArray(upstreamBody.tools)) upstreamBody.tools = normalizeTools(upstreamBody.tools)
      if (model.startsWith("Kimi_") && upstreamBody.tool_choice?.type === "function") {
        const name = upstreamBody.tool_choice.function?.name
        const selected = upstreamBody.tools?.filter(t => t.type === "function" && t.function?.name === name)
        if (!selected?.length) throw upstreamError(`tool_choice 指定的工具 ${JSON.stringify(String(name ?? ""))} 没有在 tools 里定义`, 400, { code: CODES.invalidRequest })
        upstreamBody.tools = selected
        upstreamBody.tool_choice = "required"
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

  const wantsStream = stream === undefined ? parsed?.stream !== false : stream !== false
  const combined = withTimeout(signal, CHAT_TIMEOUT_MS)
  const requestId = randomTraceId()

  const send = (snapshot) =>
    getFetch()(chatUrl(), {
      method: "POST",
      headers: authHeaders(snapshot, requestId),
      body: payload,
      signal: combined,
    })

  const sendWithTimeoutRetry = async (snapshot) => {
    for (let attempt = 1; attempt <= TIMEOUT_RETRY_LIMIT; attempt += 1) {
      let response
      try {
        response = await send(snapshot)
      } catch (e) {
        return { error: fetchFailure(e, signal) }
      }
      if (response.status !== 408) return { response }

      const text = await readBoundedText(response, signal)
      if (attempt === TIMEOUT_RETRY_LIMIT) {
        const mapped = mapUpstreamError(408, text)
        return {
          error: {
            ...mapped,
            message: `${mapped.message}（HTTP 408，已重试 ${attempt - 1} 次）`,
          },
        }
      }
      await sleepUnlessAborted(TIMEOUT_RETRY_BACKOFF_MS[attempt - 1] ?? 0, signal)
      if (signal?.aborted) return { error: fetchFailure(null, signal) }
      if (combined.aborted) return { error: fetchFailure({ name: "TimeoutError" }, signal) }
    }
  }

  const sendOutcome = await sendWithTimeoutRetry(auth)
  if (sendOutcome.error) return httpError(sendOutcome.error)
  let response = sendOutcome.response

  if (response.status === 401) {
    const firstText = await readBoundedText(response, signal)
    const fresher = await fresherCredential(auth, getAuth, readLocalCredential)
    if (!fresher) return httpError(mapUpstreamError(401, firstText))
    const retried = await sendWithTimeoutRetry(fresher)
    if (retried.error) return httpError(retried.error)
    response = retried.response
  }

  if (!response.ok) {
    const text = await readBoundedText(response, signal)
    return httpError(mapUpstreamError(response.status, text))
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
    if (json && typeof json === "object" && Array.isArray(json.choices)) {
      const normalized = {
        ...json,
        choices: json.choices.map((choice) => ({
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
          const completion = aggregate([{ json: normalized }])
          if (model) completion.model = model
          return jsonResponse(completion)
        } catch (e) {
          if (e?.name === "ApiError") return httpErrorFromApiError(e)
          return httpError(fetchFailure(e, signal))
        }
      }
      const out = translateFrame(normalized, model, {
        id: "",
        created: Math.floor(Date.now() / 1000),
        sentRole: false,
      })
      const parts = out.chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
      if (out.usage) {
        parts.push(
          `data: ${JSON.stringify({
            id: out.id,
            object: "chat.completion.chunk",
            created: out.created,
            model: String(model ?? normalized.model ?? ""),
            choices: [],
            usage: out.usage,
          })}\n\n`,
        )
      }
      parts.push("data: [DONE]\n\n")
      return new Response(parts.join(""), {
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
        const completion = aggregate(frames)
        if (model) completion.model = model
        return jsonResponse(completion)
      } catch (e) {
        if (e?.name === "ApiError") return httpErrorFromApiError(e)
        return httpError(fetchFailure(e, signal))
      }
    }
    const firstFrame = frames[0]
    const firstError = firstFrame?.json?.error
    if (firstError) {
      return httpError(mapErrorFrame(firstError))
    }
    return new Response(
      frames.map((frame) => `data: ${frame.data}\n\n`).join("") + "data: [DONE]\n\n",
      {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
      },
    )
  }

  if (!wantsStream) {
    try {
      const frames = parseSseChunk(
        await readBoundedText(response, signal, { limit: 8 * 1024 * 1024, timeoutMs: CHAT_TIMEOUT_MS }),
      )
      const completion = aggregate(frames)
      if (model) completion.model = model
      return jsonResponse(completion)
    } catch (e) {
      if (e?.name === "ApiError") return httpErrorFromApiError(e)
      return httpError(fetchFailure(e, signal))
    }
  }

  let peeked
  try {
    peeked = await peekFirstFrame(response)
  } catch (e) {
    if (e?.name === "ApiError") return httpErrorFromApiError(e)
    return httpError(fetchFailure(e, signal))
  }

  const first = peeked.initial[0]
  const firstJson = frameJson(first)
  if (firstJson?.error) {
    try {
      await peeked.reader.cancel().catch(() => {})
    } catch {
    }
    const mapped = mapErrorFrame(firstJson.error)
    return httpError(mapped)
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
    model,
    id: chunkIdOf(firstJson ?? {}),
    created: Math.floor(Date.now() / 1000),
    signal,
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
