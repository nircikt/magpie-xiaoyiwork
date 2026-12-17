
import { Buffer } from "node:buffer"

import { API_TIMEOUT_MS, USER_AGENT } from "./config.mjs"
import { ApiError, CODES, classifyNetworkError, retryAfterSeconds } from "./errors.mjs"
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

function messageFrom(body, keys, maxText = 300) {
  for (const key of keys) {
    const said = stringAt(body, key)
    if (said) return said.slice(0, maxText)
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
        const said = messageFrom(parsed, keys, maxText)
        if (said) return said
      }
    } catch {
    }
    return raw.slice(0, maxText) || fallback
  }
  if (typeof body !== "object") return fallback
  return messageFrom(body, keys, maxText) || fallback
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

function errorFromResponse(status, body, headers = null) {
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
    const err = quotaish
      ? new ApiError(402, CODES.insufficientQuota, message, body)
      : new ApiError(429, CODES.rateLimited, message, body)
    if (!quotaish) err.retryAfter = retryAfterSeconds(headers?.get?.("retry-after"))
    return err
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
  const { status, code, kind } = classifyNetworkError(e, { aborted })

  const err =
    kind === "aborted"
      ? new ApiError(status, code, `请求 ${host} 已被取消`, null)
      : kind === "timeout"
        ? new ApiError(status, code, `请求 ${host} 超时：${timeoutMs} ms 内没有响应`, null)
        : new ApiError(
            status,
            code,
            `连不上 ${host}：${String(e?.code ?? e?.cause?.code ?? e?.name ?? e?.message ?? e)}`,
            null,
          )
  // 保留上层可判别的失败类别与原始异常，避免取消/超时/断流被抹成同一种错误。
  err.kind = kind
  if (e !== undefined) err.cause = e
  return err
}

export function withTimeout(signal, ms) {
  const deadline = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([deadline, signal]) : deadline
}

const BODY_LIMIT = 4 * 1024 * 1024
const ERROR_BODY_LIMIT = 64 * 1024
const ERROR_BODY_TIMEOUT_MS = 2000

function cancelReader(reader, reason) {
  try {
    const promise = reader.cancel(reason)
    if (promise && typeof promise.then === "function") promise.then(() => {}, () => {})
  } catch {
  }
}

function abortFailure(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  return new DOMException("This operation was aborted", "AbortError")
}

function bodyTooLarge(limit) {
  const err = new ApiError(
    502,
    CODES.upstreamError,
    `上游响应体超过 ${limit} 字节上限，已停止读取`,
    null,
  )
  err.kind = "body_too_large"
  return err
}

async function readBounded(res, signal, { limit, timeoutMs } = {}) {
  const cap = Number.isFinite(limit) && limit > 0 ? limit : BODY_LIMIT
  if (!res?.body) return null
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  let done = false
  let released = false
  const deadline = AbortSignal.timeout(timeoutMs ?? ERROR_BODY_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([deadline, signal]) : deadline
  const release = (reason) => {
    if (released) return
    released = true
    cancelReader(reader, reason)
  }
  const onAbort = () => release(combined.reason)
  combined.addEventListener("abort", onAbort, { once: true })
  if (combined.aborted) onAbort()
  try {
    while (!done) {
      if (combined.aborted) throw abortFailure(combined)
      const chunk = await reader.read()
      // abort 期间 cancel 可能让 read 以 done=true 收口，这里必须以 abort 为准。
      if (combined.aborted) throw abortFailure(combined)
      done = chunk.done === true
      if (chunk.value?.byteLength) {
        total += chunk.value.byteLength
        if (total > cap) {
          const err = bodyTooLarge(cap)
          release(err)
          throw err
        }
        chunks.push(chunk.value)
      }
    }
  } finally {
    try {
      combined.removeEventListener("abort", onAbort)
    } catch {
    }
    if (!done) release()
  }
  if (total === 0) return null
  const text = Buffer.concat(chunks, total).toString("utf8")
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
      let parsed = null
      try {
        parsed = await readBounded(res, signal, {
          limit: ERROR_BODY_LIMIT,
          timeoutMs: ERROR_BODY_TIMEOUT_MS,
        })
      } catch (e) {
        // 错误体读不完不能把真实的 429/403 状态码改写成 504；
        // 调用方主动取消仍必须保真为 499。
        if (signal?.aborted) throw e
        parsed = ""
      }
      throw errorFromResponse(res.status, parsed, res.headers)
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
