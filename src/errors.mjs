
export const CODES = Object.freeze({
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  aborted: "aborted",
  auditBlocked: "audit_blocked",
  invalidRequest: "invalid_request",
  modelNotFound: "model_not_found",
  concurrencyConflict: "concurrency_conflict",
  insufficientQuota: "insufficient_quota",
  rateLimited: "rate_limited",
  upstreamUnavailable: "upstream_unavailable",
  upstreamTimeout: "upstream_timeout",
  upstreamError: "upstream_error",
  internalError: "internal_error",
  notImplemented: "not_implemented",
})

const VOCAB = new Set(Object.values(CODES))

export class ApiError extends Error {
  constructor(status = 0, code = CODES.upstreamError, message = "", body = null) {
    super(String(message ?? ""))
    this.name = "ApiError"
    this.status = Number(status) || 0
    this.code = code
    this.body = body ?? null
  }
}

function codeOfStatus(status) {
  if (status === 400) return CODES.invalidRequest
  if (status === 401 || status === 403) return CODES.sessionExpired
  if (status === 402) return CODES.insufficientQuota
  if (status === 404) return CODES.modelNotFound
  if (status === 405) return CODES.notImplemented
  if (status === 408) return CODES.upstreamTimeout
  if (status === 409) return CODES.concurrencyConflict
  if (status === 422) return CODES.invalidRequest
  if (status === 429) return CODES.rateLimited
  if (status === 499) return CODES.aborted
  if (status === 501) return CODES.notImplemented
  if (status === 503) return CODES.upstreamUnavailable
  if (status === 504) return CODES.upstreamTimeout
  if (status >= 500) return CODES.upstreamUnavailable
  return CODES.upstreamError
}

function statusOfCode(code) {
  switch (code) {
    case CODES.signInRequired:
    case CODES.sessionExpired:
      return 401
    case CODES.auditBlocked:
    case CODES.invalidRequest:
      return 400
    case CODES.insufficientQuota:
      return 402
    case CODES.modelNotFound:
      return 404
    case CODES.concurrencyConflict:
      return 409
    case CODES.rateLimited:
      return 429
    case CODES.notImplemented:
      return 501
    case CODES.upstreamUnavailable:
      return 503
    case CODES.upstreamTimeout:
      return 504
    case CODES.aborted:
      return 499
    default:
      return 502
  }
}

const DEFAULT_MESSAGES = Object.freeze({
  sign_in_required: "小艺Work 还没有登录凭据，请先在 magpie 里完成一次登录",
  session_expired: "小艺Work 的登录已失效，请重新登录一次",
  aborted: "请求已被调用方取消",
  audit_blocked: "小艺Work 上游的内容安全审核拦下了这次请求",
  invalid_request: "小艺Work 网关认为这次请求的参数不合法",
  model_not_found: "小艺Work 网关不认识这个模型 id（或该模型对当前账号不可用）",
  concurrency_conflict: "同一小艺Work 账号的并发请求撞车了，稍后重试即可",
  insufficient_quota: "小艺Work 账号的点数/会员权益不足，需要充值或开通会员",
  rate_limited: "小艺Work 网关限流了，请稍后重试",
  upstream_unavailable: "小艺Work 网关暂时不可用",
  upstream_timeout: "小艺Work 网关等待超时",
  upstream_error: "小艺Work 网关返回了错误，且没有给出可分类的原因",
  internal_error: "magpie-xiaoyiwork 插件内部错误（请把这条报给插件作者）",
  not_implemented: "小艺Work 网关不支持这个能力",
})

export function upstreamError(message, status = 0, opts = {}) {
  const text = String(message ?? "").trim() || "小艺Work 网关请求失败，且没有给出原因"
  const numeric = Number(status) || 0
  const code = opts.code && VOCAB.has(opts.code) ? opts.code : codeOfStatus(numeric)
  const err = new ApiError(numeric, code, text, opts.body ?? null)
  if (opts.signIn) err.signIn = opts.signIn
  if (opts.internal) err.internal = true
  return err
}

export function errorCode(err) {
  if (!err) return CODES.upstreamError
  if (typeof err.code === "string" && VOCAB.has(err.code)) return err.code
  if (err.signIn === "expired") return CODES.sessionExpired
  if (err.internal) return CODES.internalError
  return codeOfStatus(Number(err.status) || 0)
}

export function chatErrorStatus(err) {
  return statusOfCode(errorCode(err))
}

export function signInHeaders(err) {
  const said = String(err?.signIn ?? "").trim()
  if (said === "expired" || said === "kept") return { "x-magpie-sign-in": said }
  const status = Number(err?.status) || 0
  if (status !== 401 && status !== 403) return {}
  const code = errorCode(err)
  if (code === CODES.signInRequired) return {}
  if (code === CODES.sessionExpired) return { "x-magpie-sign-in": "expired" }
  return { "x-magpie-sign-in": "kept" }
}

export function errorBody(err) {
  const code = errorCode(err)
  const message = String(err?.message ?? "").trim() || DEFAULT_MESSAGES[code] || DEFAULT_MESSAGES.upstream_error
  return {
    error: {
      type: "upstream_error",
      code,
      status: statusOfCode(code),
      message,
    },
  }
}

export function errorResponseOf(err, { status } = {}) {
  const payload = errorBody(err)
  const httpStatus = Number(status ?? chatErrorStatus(err)) || 502
  if (status !== undefined) payload.error.status = Number(status)
  return new Response(JSON.stringify(payload), {
    status: httpStatus,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...signInHeaders(err),
    },
  })
}

export function classifyNetworkError(e, { aborted = false, status } = {}) {
  const name = String(e?.name ?? "")
  const kind = aborted
    ? "aborted"
    : name === "TimeoutError" || name === "AbortError"
      ? "timeout"
      : "network"
  return {
    kind,
    code:
      kind === "network"
        ? CODES.upstreamUnavailable
        : kind === "aborted"
          ? CODES.aborted
          : CODES.upstreamTimeout,
    status: status ?? (kind === "network" ? 503 : kind === "aborted" ? 499 : 504),
  }
}

