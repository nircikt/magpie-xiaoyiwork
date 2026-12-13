
import { createHash, randomBytes } from "node:crypto"
import { createServer } from "node:http"

import { CLIENT_ID, GATEWAY_ORIGIN, credentialExpiryMs, validTimeSecOf } from "./config.mjs"
import { CODES, upstreamError } from "./errors.mjs"
import { apiFetch } from "./http.mjs"
import { createBusinessCredential } from "./desktop-api.mjs"
import {
  accountNameOf,
  deviceIdFor,
  readBusinessCredential,
  writeBusinessCredential,
} from "./client-store.mjs"


export const AUTHORIZE_URL = "https://oauth-login.cloud.huawei.com/oauth2/v3/authorize"
export const TOKEN_URL = "https://oauth-login.cloud.huawei.com/oauth2/v3/token"
export const UID_URL = "https://oauth-login.cloud.huawei.com/rest.php"

export const CALLBACK_PORT = 17355
export const CALLBACK_PATH = "/auth/callback"
export const REDIRECT_URI = `http://127.0.0.1:${CALLBACK_PORT}${CALLBACK_PATH}`

export const SCOPE =
  "openid profile https://www.huawei.com/auth/drive https://www.huawei.com/auth/drive.xiaoyiwork"

export const LOGIN_TIMEOUT_MS = 10 * 60_000

const PKCE_CHARSET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
const PKCE_LENGTH = 43

const DEFAULTS = Object.freeze({
  apiFetch,
  exchangeCodeForToken,
  fetchUid,
  createBusinessCredential,
  readBusinessCredential,
  writeBusinessCredential,
  deviceIdFor,
  startCallbackServer,
  completeBrowserLogin,
  now: () => Date.now(),
})

export const _test = { hooks: { ...DEFAULTS } }

function dep(name) {
  const hook = _test.hooks?.[name]
  return typeof hook === "function" ? hook : DEFAULTS[name]
}

export function base64url(value) {
  return Buffer.from(value).toString("base64url")
}

export function newPkce() {
  const bytes = randomBytes(PKCE_LENGTH)
  let verifier = ""
  for (const byte of bytes) verifier += PKCE_CHARSET[byte % PKCE_CHARSET.length]
  const challenge = base64url(createHash("sha256").update(verifier, "ascii").digest())
  return { verifier, challenge, state: randomBytes(16).toString("hex") }
}

export function buildAuthorizeUrl({ challenge, state } = {}) {
  const challengeValue = String(challenge ?? "").trim()
  const stateValue = String(state ?? "").trim()
  if (!challengeValue || !stateValue) {
    throw upstreamError("发起华为登录缺少 PKCE challenge 或 state（插件内部错误）", 502, {
      code: CODES.internalError,
    })
  }

  const url = new URL(AUTHORIZE_URL)
  const query = url.searchParams
  query.set("response_type", "code")
  query.set("access_type", "offline")
  query.set("client_id", CLIENT_ID)
  query.set("redirect_uri", REDIRECT_URI)
  query.set("scope", SCOPE)
  query.set("code_challenge", challengeValue)
  query.set("code_challenge_method", "S256")
  query.set("state", stateValue)
  query.set("display", "page")
  return url.toString()
}

export function decodeIdToken(jwt) {
  const parts = String(jwt ?? "").split(".")
  if (parts.length !== 3 || !parts[1]) {
    throw upstreamError("华为登录返回的 id_token 不是合法 JWT（响应形状变了）", 400, {
      code: CODES.invalidRequest,
    })
  }
  let payload
  try {
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
  } catch {
    throw upstreamError("华为登录返回的 id_token payload 解不开（响应形状变了）", 400, {
      code: CODES.invalidRequest,
    })
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw upstreamError("华为登录返回的 id_token payload 不是对象（响应形状变了）", 400, {
      code: CODES.invalidRequest,
    })
  }
  return payload
}

export async function exchangeCodeForToken({ code, verifier, signal } = {}) {
  const grantCode = String(code ?? "").trim()
  const pkceVerifier = String(verifier ?? "").trim()
  if (!grantCode) {
    throw upstreamError("华为登录回调没有 code（浏览器流程可能被取消）", 400, {
      code: CODES.invalidRequest,
    })
  }
  if (!pkceVerifier) {
    throw upstreamError("华为登录缺少 PKCE verifier（插件内部错误）", 502, {
      code: CODES.internalError,
    })
  }

  const body = await dep("apiFetch")(TOKEN_URL, {
    method: "POST",
    form: {
      grant_type: "authorization_code",
      code: grantCode,
      client_id: CLIENT_ID,
      code_verifier: pkceVerifier,
      redirect_uri: REDIRECT_URI,
    },
    signal,
  })

  const accessToken = String(body?.access_token ?? "").trim()
  if (!accessToken) {
    throw upstreamError("华为换票响应缺少 access_token（响应形状变了）", 502, {
      code: CODES.upstreamError,
      body,
    })
  }
  const expiresIn = Number(body?.expires_in)
  return {
    accessToken,
    refreshToken: String(body?.refresh_token ?? "").trim(),
    idToken: String(body?.id_token ?? "").trim(),
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600,
  }
}

export async function fetchUid({ openId, accessToken, signal } = {}) {
  const openid = String(openId ?? "").trim()
  const token = String(accessToken ?? "").trim()
  if (!openid || !token) {
    throw upstreamError("华为登录缺少 openid / access_token，无法查询 uid（响应形状变了）", 502, {
      code: CODES.upstreamError,
    })
  }

  const body = await dep("apiFetch")(UID_URL, {
    method: "POST",
    form: {
      nsp_svc: "huawei.oauth2.user.getTokenInfo",
      open_id: openid,
      access_token: token,
    },
    signal,
  })

  const uid = String(body?.uid ?? "").trim()
  if (!uid) {
    throw upstreamError("华为 uid 查询响应缺少 uid（响应形状变了）", 502, {
      code: CODES.upstreamError,
      body,
    })
  }
  return uid
}

function callbackListenError(error, port) {
  const sysCode = String(error?.code ?? "")
  if (sysCode === "EADDRINUSE") {
    return upstreamError(
      `端口 ${port} 被小艺Work 客户端占用，请关闭客户端或改用「粘贴回调链接」`,
      409,
      { code: CODES.concurrencyConflict },
    )
  }
  return upstreamError(
    `无法在本机 127.0.0.1:${port} 启动登录回调服务：${sysCode || String(error?.message ?? error)}`,
    503,
    { code: CODES.upstreamUnavailable },
  )
}

function cancelledError() {
  return upstreamError("登录已取消（浏览器登录流程被中止），请重新点「浏览器登录」", 0, {
    code: CODES.upstreamTimeout,
  })
}

export async function startCallbackServer({
  port = CALLBACK_PORT,
  path = CALLBACK_PATH,
  state,
  timeoutMs = LOGIN_TIMEOUT_MS,
  signal,
} = {}) {
  const expectedState = String(state ?? "").trim()
  if (!expectedState) {
    throw upstreamError("登录回调服务缺少 state（插件内部错误）", 502, {
      code: CODES.internalError,
    })
  }
  if (signal?.aborted) throw cancelledError()

  let settled = false
  let resolveCode
  let rejectCode
  const codePromise = new Promise((resolve, reject) => {
    resolveCode = resolve
    rejectCode = reject
  })
  codePromise.catch(() => {})

  const respond = (res, status, text) => {
    try {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8" })
      res.end(`<!doctype html><meta charset="utf-8"><p>${text}</p>`)
    } catch {
    }
  }

  const server = createServer((req, res) => {
    if (req.method !== "GET") {
      respond(res, 405, "只接受 GET 回调。")
      return
    }

    let url
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1")
    } catch {
      respond(res, 400, "回调地址不合法。")
      return
    }
    if (url.pathname !== path) {
      respond(res, 404, "Not Found")
      return
    }

    const gotState = String(url.searchParams.get("state") ?? "")
    if (gotState !== expectedState) {
      respond(res, 400, "登录回调的 state 不一致，已忽略（可能是过期的登录页）。")
      return
    }

    const providerError = url.searchParams.get("error")
    if (providerError) {
      const description = url.searchParams.get("error_description") || providerError
      respond(res, 400, "华为登录没有完成，可以关闭此页面回到 magpie。")
      settleReject(
        upstreamError(`华为登录没有完成：${description.slice(0, 200)}`, 401, {
          code: CODES.signInRequired,
        }),
      )
      return
    }

    const code = String(url.searchParams.get("code") ?? "").trim()
    if (!code) {
      respond(res, 400, "登录回调缺少 code，请重新发起登录。")
      settleReject(
        upstreamError("登录回调缺少 code（浏览器流程可能被取消）", 400, {
          code: CODES.invalidRequest,
        }),
      )
      return
    }

    respond(res, 200, "登录成功，可以关闭此页面回到 magpie。")
    settleResolve(code)
  })

  let timer = null
  const onAbort = () => settleReject(cancelledError())

  function cleanup() {
    if (timer) clearTimeout(timer)
    timer = null
    if (signal && typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", onAbort)
    }
    try {
      server.close()
    } catch {
    }
  }

  function settleResolve(code) {
    if (settled) return
    settled = true
    cleanup()
    resolveCode(code)
  }

  function settleReject(error) {
    if (settled) return
    settled = true
    cleanup()
    rejectCode(error)
  }

  try {
    await new Promise((resolve, reject) => {
      const onListenError = (error) => {
        server.removeListener("listening", onListening)
        reject(callbackListenError(error, port))
      }
      const onListening = () => {
        server.removeListener("error", onListenError)
        resolve()
      }
      server.once("error", onListenError)
      server.once("listening", onListening)
      server.listen(port, "127.0.0.1")
    })
  } catch (error) {
    cleanup()
    throw error
  }

  const actualPort = Number(server.address()?.port) || port
  if (signal && typeof signal.addEventListener === "function") {
    if (signal.aborted) {
      settleReject(cancelledError())
    } else {
      signal.addEventListener("abort", onAbort, { once: true })
    }
  }
  timer = null
  if (!settled) {
    timer = setTimeout(() => {
      settleReject(
        upstreamError("等待浏览器登录回调超时（10 分钟），请重新点登录", 504, {
          code: CODES.upstreamTimeout,
        }),
      )
    }, timeoutMs)
    timer?.unref?.()
  }

  server.on("error", (error) => {
    settleReject(
      upstreamError(`登录回调服务出错：${String(error?.message ?? error)}`, 503, {
        code: CODES.upstreamUnavailable,
      }),
    )
  })

  return {
    codePromise,
    port: actualPort,
    close() {
      settleReject(cancelledError())
    },
  }
}

export function parseCallbackInput(text, { expectedState = "" } = {}) {
  const raw = String(text ?? "").trim()
  if (!raw) {
    throw upstreamError("没有收到登录回调内容：请粘贴完整回调链接或 code", 400, {
      code: CODES.invalidRequest,
    })
  }

  if (/^https?:\/\//i.test(raw)) {
    let url
    try {
      url = new URL(raw)
    } catch {
      throw upstreamError("登录回调链接解析失败：请粘贴地址栏里的完整链接", 400, {
        code: CODES.invalidRequest,
      })
    }

    const host = url.hostname.toLowerCase()
    if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(host)) {
      throw upstreamError(
        "这不是本机登录回调链接：只接受 http://127.0.0.1:17355/auth/callback 开头的地址",
        400,
        { code: CODES.invalidRequest },
      )
    }
    if (url.pathname !== CALLBACK_PATH) {
      throw upstreamError(
        `这不是小艺Work 的登录回调路径：只接受 ${REDIRECT_URI}（登录成功后会跳到这个地址）`,
        400,
        { code: CODES.invalidRequest },
      )
    }

    const providerError = url.searchParams.get("error")
    if (providerError) {
      const description = url.searchParams.get("error_description") || providerError
      throw upstreamError(`华为登录没有完成：${description.slice(0, 200)}`, 401, {
        code: CODES.signInRequired,
      })
    }

    const code = String(url.searchParams.get("code") ?? "").trim()
    const state = String(url.searchParams.get("state") ?? "").trim()
    if (!code) {
      throw upstreamError("登录回调链接里没有 code：请确认登录已完成并复制整条地址", 400, {
        code: CODES.invalidRequest,
      })
    }

    const expected = String(expectedState ?? "").trim()
    return { code, state, fromUrl: true, stateMatch: expected ? state === expected : null }
  }

  if (/^[A-Za-z0-9._~=-]{1,4096}$/.test(raw)) {
    return { code: raw, state: "", fromUrl: false, stateMatch: null }
  }

  throw upstreamError(
    "这既不像登录回调链接，也不像 code：请粘贴 http://127.0.0.1:17355/auth/callback?code=… 整条链接，或只粘贴 code",
    400,
    { code: CODES.invalidRequest },
  )
}

export async function completeBrowserLogin({ code, verifier, signal } = {}) {
  const now = Number(dep("now")())

  const token = await dep("exchangeCodeForToken")({ code, verifier, signal })
  const payload = decodeIdToken(token?.idToken)
  const openId = String(payload.openid ?? payload.open_id ?? "").trim()
  if (!openId) {
    throw upstreamError("华为登录的 id_token 里没有 openid（响应形状变了）", 502, {
      code: CODES.upstreamError,
    })
  }

  let queriedUid = ""
  try {
    queriedUid = String((await dep("fetchUid")({ openId, accessToken: token.accessToken, signal })) ?? "").trim()
  } catch (error) {
    if (signal?.aborted || !String(payload.uid ?? "").trim()) throw error
  }
  const uid = queriedUid || String(payload.uid ?? "").trim()
  if (!uid) {
    throw upstreamError("华为登录没有拿到 uid（响应形状变了）", 502, {
      code: CODES.upstreamError,
    })
  }

  const deviceId = String((await dep("deviceIdFor")(uid)) ?? "").trim()
  const created = await dep("createBusinessCredential")({
    accessToken: token.accessToken,
    uid,
    deviceId,
    signal,
  })

  const credential = String(created?.businessCredential ?? "").trim()
  if (!credential) {
    throw upstreamError("小艺Work 铸凭据响应缺少 businessCredential（响应形状变了）", 502, {
      code: CODES.upstreamError,
    })
  }

  const validTimeSec = validTimeSecOf(credentialExpiryMs(created?.validTime, now))

  try {
    const current = await dep("readBusinessCredential")()
    if (current && String(current.uid ?? "").trim() === uid) {
      await dep("writeBusinessCredential")({
        credential,
        uid,
        createdAt: now,
        validTimeSec,
      })
    }
  } catch {
  }

  return {
    type: "success",
    access: credential,
    refresh: token.refreshToken || "",
    expires: validTimeSec * 1000,
    accountId: accountNameOf(
      {
        displayName: payload.display_name ?? payload.displayName,
        nickname: payload.nickname,
      },
      uid,
    ),
    uid,
    metadata: {
      deviceId,
      credentialCreatedAt: now,
      gateway: GATEWAY_ORIGIN,
      ...(token?.cookieHeader ? { cookieHeader: String(token.cookieHeader).slice(0, 4096) } : {}),
      ...(token?.csrfToken ? { csrfToken: String(token.csrfToken).slice(0, 512) } : {}),
    },
  }
}

function failureText(error) {
  const text = String(error?.message ?? error ?? "").trim()
  return text ? text.slice(0, 500) : "浏览器登录失败，请重试"
}

export async function beginBrowserLogin({ signal } = {}) {
  const pkce = newPkce()
  const url = buildAuthorizeUrl(pkce)

  let completing = null
  const complete = (args) => (completing ??= Promise.resolve().then(() => dep("completeBrowserLogin")(args)))

  let server
  try {
    server = await dep("startCallbackServer")({
      port: CALLBACK_PORT,
      path: CALLBACK_PATH,
      state: pkce.state,
      timeoutMs: LOGIN_TIMEOUT_MS,
      signal,
    })
  } catch (error) {
    if (error?.code !== CODES.concurrencyConflict) throw error

    return {
      url,
      method: "code",
      opened: false,
      instructions:
        "端口 17355 被小艺Work 客户端占用，无法自动接住回调。magpie 会打开下面的登录链接；若浏览器没有自动打开，请手动打开链接登录，完成后把回调链接贴进来。",
      async callback(value, opts = {}) {
        try {
          const parsed = parseCallbackInput(value, { expectedState: pkce.state })
          if (parsed.stateMatch === false) {
            return {
              type: "failed",
              error: "登录回调的 state 与发起时不一致（可能是过期的登录页），请重新点「浏览器登录」。",
            }
          }
          return await complete({
            code: parsed.code,
            verifier: pkce.verifier,
            signal: opts?.signal,
          })
        } catch (error) {
          return { type: "failed", error: failureText(error) }
        }
      },
    }
  }

  return {
    url,
    method: "auto",
    opened: false,
    instructions:
      "magpie 会打开下面的登录链接；若浏览器没有自动打开，请手动打开链接完成华为登录，登录成功后会自动回到 magpie。",
    async callback(_value, opts = {}) {
      const onAbort = () => {
        try {
          server.close?.()
        } catch {
        }
      }
      const signal = opts?.signal
      if (signal?.aborted) onAbort()
      else signal?.addEventListener?.("abort", onAbort, { once: true })
      try {
        const code = await server.codePromise
        return await complete({
          code,
          verifier: pkce.verifier,
          signal: opts?.signal,
        })
      } catch (error) {
        return { type: "failed", error: failureText(error) }
      } finally {
        try {
          signal?.removeEventListener?.("abort", onAbort)
        } catch {
        }
        try {
          server.close?.()
        } catch {
        }
      }
    },
  }
}
