
import { API_TIMEOUT_MS, USER_AGENT } from "./config.mjs"
import { ApiError, CODES, classifyNetworkError } from "./errors.mjs"
import { getFetch } from "./runtime.mjs"

export const QUOTA_HINT = /quota|balance|insufficient|余额|积分不足|点数不足|额度不足|权益不足/i
const AUDIT_HINT = /audit|审核不通过|内容审核|安全审核|违规内容|敏感内容/i

const BODY_MESSAGE_KEYS = [
  "message",
  "msg",
  "desc",
  "description",
  "errorMessage",
  "error_description",
  "error.message",
  "error.desc",
  "data.message",
  "data.desc",
  "data.error",
  "error",
]

function stringAt(body, path) {
  let value = body
  for (const part of path.split(".")) {
    if (!value || typeof value !== "object") return ""
    value = value[part]
  }
  return typeof value === "string" && value.trim() ? value.trim() : ""
}

function messageFrom(body, keys) {
  for (const key of keys) {
    const said = stringAt(body, key)
    if (said) return said
  }
  return ""
}

export function upstreamMessageOf(
  body,
  fallback = "上游没有给出原因",
  { keys = BODY_MESSAGE_KEYS, maxText = 300 } = {},
) {
  if (body === null || body === undefined) return fallback
  if (typeof body === "string") {
    const raw = body.trim()
    if (!raw) return fallback
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === "object") {
        const said = messageFrom(parsed, keys)
        if (said) return said
      }
    } catch {
    }
    return raw.slice(0, maxText) || fallback
  }
  if (typeof body !== "object") return fallback
  return messageFrom(body, keys) || fallback
}

function rawTextOf(body) {
  if (!body) return ""
  if (typeof body === "string") return body
  try {
    return JSON.stringify(body)
  } catch {
    return ""
  }
}

function hostOf(url) {
  try {
    return new URL(url).host
  } catch {
    return "上游"
  }
}

function errorFromResponse(status, body) {
  const message = upstreamMessageOf(body, `小艺Work 网关返回 HTTP ${status}`)
  const raw = rawTextOf(body)

  if (status === 401 || status === 403) {
    const err = new ApiError(401, CODES.sessionExpired, message, body)
    err.upstreamStatus = status
    return err
  }
  if (status === 402) return new ApiError(402, CODES.insufficientQuota, message, body)
  if (status === 429) {
    const quotaish = QUOTA_HINT.test(message) || QUOTA_HINT.test(raw)
    return quotaish
      ? new ApiError(402, CODES.insufficientQuota, message, body)
      : new ApiError(429, CODES.rateLimited, message, body)
  }
  if (status === 400) {
    const blocked = AUDIT_HINT.test(message) || AUDIT_HINT.test(raw)
    return blocked
      ? new ApiError(400, CODES.auditBlocked, message, body)
      : new ApiError(400, CODES.invalidRequest, message, body)
  }
  if (status === 404) return new ApiError(404, CODES.upstreamError, message, body)
  if (status === 405) return new ApiError(405, CODES.notImplemented, message, body)
  if (status === 408) return new ApiError(408, CODES.upstreamTimeout, message, body)
  if (status === 409) return new ApiError(409, CODES.concurrencyConflict, message, body)
  if (status === 422) return new ApiError(422, CODES.invalidRequest, message, body)
  if (status === 501) return new ApiError(501, CODES.notImplemented, message, body)
  if (status === 504) return new ApiError(504, CODES.upstreamTimeout, message, body)
  if (status >= 500) return new ApiError(status, CODES.upstreamUnavailable, message, body)
  return new ApiError(status, CODES.upstreamError, message, body)
}

function networkError(e, { url, timeoutMs, aborted }) {
  const host = hostOf(url)
  const { status, code, kind } = classifyNetworkError(e, { aborted, status: 0 })

  if (kind === "aborted") return new ApiError(status, code, `请求 ${host} 已被取消`, null)
  if (kind === "timeout") {
    return new ApiError(status, code, `请求 ${host} 超时：${timeoutMs} ms 内没有响应`, null)
  }
  const sysCode = String(e?.code ?? e?.cause?.code ?? "")
  const name = String(e?.name ?? "")
  return new ApiError(status, code, `连不上 ${host}：${sysCode || name || String(e?.message ?? e)}`, null)
}

export function withTimeout(signal, ms) {
  const deadline = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([deadline, signal]) : deadline
}

const BODY_LIMIT = 4 * 1024 * 1024
const ERROR_BODY_LIMIT = 64 * 1024
const ERROR_BODY_TIMEOUT_MS = 2000

async function readBounded(res, signal, { limit, timeoutMs } = {}) {
  const cap = Number.isFinite(limit) && limit > 0 ? limit : BODY_LIMIT
  if (!res?.body) return null
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  let done = false
  const deadline = AbortSignal.timeout(timeoutMs ?? ERROR_BODY_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([deadline, signal]) : deadline
  const abortReader = () => {
    try {
      const promise = reader.cancel()
      if (promise && typeof promise.catch === "function") promise.catch(() => {})
    } catch {
    }
  }
  combined.addEventListener("abort", abortReader, { once: true })
  if (combined.aborted) abortReader()
  try {
    while (!done && text.length < cap) {
      const chunk = await reader.read()
      done = chunk.done === true
      if (chunk.value) text += decoder.decode(chunk.value, { stream: true })
    }
    text += decoder.decode()
  } catch {
  } finally {
    try {
      combined.removeEventListener("abort", abortReader)
    } catch {
    }
    if (!done) abortReader()
  }
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

export async function apiFetch(url, o = {}) {
  const {
    method = "POST",
    json,
    form,
    headers: extra = {},
    signal,
    timeoutMs = API_TIMEOUT_MS,
  } = o

  const isForm = form !== undefined
  const body = isForm ? new URLSearchParams(form).toString() : JSON.stringify(json)

  const headers = {
    accept: "application/json",
    "content-type": isForm ? "application/x-www-form-urlencoded" : "application/json",
    ...extra,
    "user-agent": USER_AGENT,
  }

  try {
    const res = await getFetch()(url, {
      method: String(method).toUpperCase(),
      headers,
      body,
      signal: withTimeout(signal, timeoutMs),
    })
    if (!res.ok) {
      const parsed = await readBounded(res, signal, {
        limit: ERROR_BODY_LIMIT,
        timeoutMs: ERROR_BODY_TIMEOUT_MS,
      })
      throw errorFromResponse(res.status, parsed)
    }
    const parsed = await readBounded(res, signal, {
      limit: BODY_LIMIT,
      timeoutMs: timeoutMs + ERROR_BODY_TIMEOUT_MS,
    })
    return parsed
  } catch (e) {
    if (e instanceof ApiError) throw e
    throw networkError(e, { url, timeoutMs, aborted: signal?.aborted === true })
  }
}
