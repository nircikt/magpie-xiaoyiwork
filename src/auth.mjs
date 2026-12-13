
import { credentialExpiryMs } from "./config.mjs"
import { CODES, upstreamError } from "./errors.mjs"
import { withTimeout } from "./http.mjs"
import { deviceIdOf } from "./identity.mjs"
import {
  createBusinessCredential,
  fetchRemoteModels,
  refreshAccessToken,
} from "./desktop-api.mjs"
import {
  importLocalAccount,
  maskedAccountId,
  readAuthSession,
  readBusinessCredential,
  writeBusinessCredential,
} from "./client-store.mjs"

export const _test = {
  hooks: {
    importLocalAccount,
    readBusinessCredential,
    readAuthSession,
    refreshAccessToken,
    createBusinessCredential,
    writeBusinessCredential,
    fetchRemoteModels,
    now: () => Date.now(),
  },
}

function signInRequired(message) {
  return upstreamError(message, 401, { code: CODES.signInRequired })
}

function signInExpired(message) {
  return upstreamError(message, 401, { code: CODES.sessionExpired, signIn: "expired" })
}

const IMPORT_FAILED_MESSAGE =
  "没有读到小艺Work的登录态：请先打开小艺Work 桌面端登录一次，再回来点『从本地导入』。"

const REVOKED_IMPORT_MESSAGE =
  "小艺Work 客户端登录态已失效（凭据已被作废）。请打开小艺Work 重新登录一次，再回来导入。"

const REVOKED_REFRESH_MESSAGE =
  "小艺Work 凭据已被厂商作废，无法续期：请打开小艺Work 重新登录，然后重新导入。"

const LIVENESS_TIMEOUT_MS = 4000

export async function assertCredentialLive(result, { signal } = {}) {
  const credential = String(result?.access ?? "").trim()
  const uid = String(result?.uid ?? "").trim()
  const deviceId = String(result?.metadata?.deviceId ?? "").trim()
  const check = _test.hooks.fetchRemoteModels
  if (!credential || !uid || typeof check !== "function") return

  try {
    await check({
      credential,
      uid,
      deviceId,
      signal: withTimeout(signal, LIVENESS_TIMEOUT_MS),
    })
  } catch (e) {
    const status = Number(e?.status) || 0
    if (status === 401 || status === 403) throw signInExpired(REVOKED_IMPORT_MESSAGE)
  }
}

async function safeRead(fn) {
  if (typeof fn !== "function") return null
  try {
    const value = await fn()
    return value && typeof value === "object" ? value : null
  } catch {
    return null
  }
}

export async function importFromClient({ signal } = {}) {
  const found = await safeRead(_test.hooks.importLocalAccount)
  if (!found || typeof found.access !== "string" || !found.access.trim()) {
    throw signInRequired(IMPORT_FAILED_MESSAGE)
  }

  const uid = String(found.uid ?? "").trim()
  if (!uid || !String(found.metadata?.deviceId ?? "").trim()) {
    throw signInRequired("本机登录态缺少账号身份或设备信息，请重新登录小艺Work 后再导入。")
  }
  const createdAt = Number(found.metadata?.credentialCreatedAt) || 0
  const expires = Number(found.expires) || credentialExpiryMs(0, createdAt)
  const result = {
    type: "success",
    access: found.access.trim(),
    refresh: typeof found.refresh === "string" ? found.refresh : "",
    expires,
    accountId:
      typeof found.accountId === "string" && found.accountId
        ? found.accountId
        : maskedAccountId(uid),
    uid,
    metadata: found.metadata && typeof found.metadata === "object" ? found.metadata : {},
  }
  await assertCredentialLive(result, { signal })
  return result
}

function sessionUidOf(session) {
  return String(session?.uid ?? session?.user?.uid ?? "").trim()
}

function sessionRefreshFor(session, uid, fallback) {
  const sessionUid = sessionUidOf(session)
  if (sessionUid !== uid) return fallback
  return typeof session?.refreshToken === "string" && session.refreshToken.trim()
    ? session.refreshToken.trim()
    : fallback
}

export function isAuthCode(value) {
  if (!value || typeof value !== "object") return false
  const status = Number(value.status ?? value.upstreamStatus) || 0
  if (status === 401 || status === 403) return true
  const code = String(value.code ?? "")
  return Boolean(code) && /AUTH_UNAUTHORIZED|SESSION_EXPIRED|TOKEN_EXPIRED|CREDENTIAL_INVALID/i.test(code)
}

function isAuthRejection(err) {
  if (!err || typeof err !== "object") return false
  // 只把「明确的认证失败」当续期失败。5xx/网络错误/上游格式变了都不是凭据失效，
  // 旧代码把 status>=400 全算失效，误杀后可恢复的刷新。
  if (isAuthCode(err)) return true
  const body = err.body ?? err.response?.body ?? err.payload
  if (body && typeof body === "object" && String(body.code ?? "") === CODES.sessionExpired) return true
  return false
}

export function refreshLockKey(auth) {
  if (!auth || typeof auth !== "object") return ""
  const uid = String(auth.uid ?? "").trim()
  const token = String(auth.refresh ?? auth.refreshToken ?? "").trim()
  // 没有 refresh_token 就没法安全去重，直接放行各自执行。
  if (!uid || !token) return ""
  return `${uid}\u0000${token}`
}

export async function refreshAccount(auth) {
  if (!auth || typeof auth !== "object") return undefined
  const key = refreshLockKey(auth)
  if (!key) return refreshAccountOnce(auth)

  const running = inFlightRefreshes.get(key)
  if (running) return running

  const task = refreshAccountOnce(auth).finally(() => {
    if (inFlightRefreshes.get(key) === task) inFlightRefreshes.delete(key)
  })
  inFlightRefreshes.set(key, task)
  return task
}

const inFlightRefreshes = new Map()

async function refreshAccountOnce(auth) {
  if (!auth || typeof auth !== "object") return undefined

  const hooks = _test.hooks
  const now = Number(typeof hooks.now === "function" ? hooks.now() : Date.now())
  const expires = Number(auth.expires)

  if (!Number.isFinite(expires) || expires <= 0 || expires <= now) {
    throw signInExpired(
      "小艺Work 的网关凭据已过期（businessCredential 约 8 天有效，过期后无法自助续期），请重新从小艺Work 导入。",
    )
  }

  const uid = String(auth.uid ?? "").trim()
  if (!uid) {
    throw signInExpired("小艺Work 账号缺少 uid，无法续期，请重新从小艺Work 导入。")
  }

  const deviceId = deviceIdOf(auth, uid)
  const previousCreated = Number(auth.metadata?.credentialCreatedAt) || 0

  const adoptNewer = (entry, session) => {
    if (!entry || typeof entry.credential !== "string" || !entry.credential.trim()) return null
    const created = Number(entry.createdAt) || 0
    if (created <= previousCreated) return null
    if (String(entry.uid ?? "") !== uid) return null
    const validUntil = credentialExpiryMs(entry.validTimeSec, entry.createdAt)
    if (!Number.isFinite(validUntil) || validUntil <= now) return null
    return {
      access: entry.credential.trim(),
      refresh: sessionRefreshFor(session, uid, auth.refresh || ""),
      expires: validUntil,
      metadata: { ...(auth.metadata ?? {}), credentialCreatedAt: created, deviceId },
    }
  }

  const readRegistry = async () => {
    const entry = await safeRead(hooks.readBusinessCredential)
    const session = await safeRead(hooks.readAuthSession)
    return { entry, session }
  }

  const registryBeforeRefresh = await readRegistry()
  const adopted = adoptNewer(registryBeforeRefresh.entry, registryBeforeRefresh.session)
  if (adopted) return adopted

  const credential =
    (typeof auth.access === "string" && auth.access.trim()) ||
    (String(registryBeforeRefresh.entry?.uid ?? "") === uid && typeof registryBeforeRefresh.entry?.credential === "string"
      ? registryBeforeRefresh.entry.credential.trim()
      : "")
  const refreshToken = sessionRefreshFor(
    registryBeforeRefresh.session,
    uid,
    typeof auth.refresh === "string" ? auth.refresh.trim() : "",
  )

  if (!credential) {
    throw signInExpired("小艺Work 账号没有 businessCredential，无法续期，请重新导入。")
  }
  if (!refreshToken) {
    throw signInExpired("小艺Work 账号没有 refreshToken，且本机没有更新的凭据，请重新从小艺Work 导入。")
  }

  let token = ""
  try {
    const refreshed = await hooks.refreshAccessToken({ credential, uid, deviceId, refreshToken })
    token = typeof refreshed?.token === "string" ? refreshed.token.trim() : ""
    if (!token) {
      throw upstreamError("小艺Work 续期响应缺少 token（响应形状变了）", 502, {
        code: CODES.upstreamError,
      })
    }
  } catch (err) {
    if (isAuthRejection(err)) {
      const registryAfterRefresh = await readRegistry()
      const rescued = adoptNewer(registryAfterRefresh.entry, registryAfterRefresh.session)
      if (rescued) return rescued
      throw signInExpired(REVOKED_REFRESH_MESSAGE)
    }
    throw err
  }

  let created
  try {
    created = await hooks.createBusinessCredential({ accessToken: token, uid, deviceId })
  } catch (err) {
    if (isAuthRejection(err)) {
      const registryAfterRefresh = await readRegistry()
      const rescued = adoptNewer(registryAfterRefresh.entry, registryAfterRefresh.session)
      if (rescued) return rescued
      throw signInExpired(
        `小艺Work 铸新凭据被上游拒绝（${String(err?.message ?? "无原因")}），请重新从小艺Work 导入。`,
      )
    }
    throw err
  }

  const newCredential =
    typeof created?.businessCredential === "string" ? created.businessCredential.trim() : ""
  if (!newCredential) {
    throw upstreamError("小艺Work 铸凭据响应缺少 businessCredential（响应形状变了）", 502, {
      code: CODES.upstreamError,
    })
  }

  const newExpires = credentialExpiryMs(created?.validTime, now)

  let credentialWriteBack = false
  let credentialWriteBackError = ""
  try {
    await hooks.writeBusinessCredential({
      credential: newCredential,
      uid,
      createdAt: now,
      validTimeSec: Math.floor(newExpires / 1000),
    })
    credentialWriteBack = true
  } catch (err) {
    credentialWriteBackError = String(err?.message ?? err ?? "").trim().slice(0, 200) || "写回失败"
  }

  return {
    access: newCredential,
    refresh: refreshToken || auth.refresh,
    expires: newExpires,
    metadata: {
      ...(auth.metadata ?? {}),
      credentialCreatedAt: now,
      deviceId,
      credentialWriteBack,
      ...(credentialWriteBack ? {} : { credentialWriteBackError }),
    },
  }
}