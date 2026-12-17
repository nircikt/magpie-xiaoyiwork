
import {
  API_TIMEOUT_MS,
  CLIENT_ID,
  CLIENT_VERSION,
  GATEWAY_ORIGIN,
  USER_AGENT,
  credentialExpiryMs,
  randomTraceId,
  validTimeSecOf,
} from "./config.mjs"
import { CODES, upstreamError } from "./errors.mjs"
import { apiFetch, upstreamMessageOf } from "./http.mjs"
import { marketPhoneType } from "./client-store.mjs"

export const _test = {
  hooks: {
    marketPhoneType,
  },
}

const CREDENTIAL_CREATE_PATH = "/user-credential/v1/business-credential/create"
const CREDENTIAL_REFRESH_PATH = "/user-credential/v1/xiaoyiwork/refresh-token"

const MODEL_QUERY_PATH = "/user-ability-gallery/v1/agent/user/query"
const MODEL_QUERY_AGENT_ID = "agent208b6760552b4fa0b395e5165d0d771e"

const BILLING_PRIVILEGE_PATH = "/ability-billing/v1/agent-purchases-client/privilege/query"
const BILLING_AGENT_ID = "1"

const BILLING_POINT_LEDGER_PATH = "/ability-billing/v1/agent-purchases-client/order/operate"
const POINT_LEDGER_PAGE_SIZE = 100
const POINT_LEDGER_MAX_PAGES = 20
const POINT_LEDGER_MAX_RECORDS = POINT_LEDGER_PAGE_SIZE * POINT_LEDGER_MAX_PAGES
const DECIMAL_RE = /^(?:\d+\.?\d*|\.\d+)$/

const CLIENT_SYS_VER = "5.0.0"
const CLIENT_PRD_VER = "1.0.7.7"
const PRD_PKG_NAME = "com.huawei.hmos.vassistant"

function isCredentialPath(url) {
  return url.includes("/user-credential/")
}

function credentialHeaders({ credential, uid, deviceId }) {
  return {
    businessCredential: credential,
    "x-uid": String(uid),
    "x-device-id": deviceId,
  }
}

const VENDOR_MESSAGE_KEYS = ["desc", "errorMessage", "message"]

async function postGateway(path, { json, headers = {}, signal, timeoutMs = API_TIMEOUT_MS } = {}) {
  const url = `${GATEWAY_ORIGIN}${path}`
  try {
    return await apiFetch(url, {
      method: "POST",
      json,
      headers: {
        "content-type": "application/json",
        "user-agent": USER_AGENT,
        "x-hag-trace-id": randomTraceId(),
        ...headers,
      },
      signal,
      timeoutMs,
    })
  } catch (err) {
    throw asGatewayError(err, url)
  }
}

function asGatewayError(err, url) {
  const status = Number(err?.status) || 0
  const message = String(err?.message ?? "").trim()

  if (status === 404 && isCredentialPath(url)) {
    return upstreamError(`小艺Work 凭据接口不认旧凭据（HTTP 404）：${message || "无响应正文"}`, 401, {
      code: CODES.sessionExpired,
      body: err?.body,
    })
  }
  if (status === 404) {
    return upstreamError(`小艺Work 接口路径不存在（HTTP 404）：${message || "无响应正文"}`, 502, {
      code: CODES.upstreamError,
      body: err?.body,
    })
  }
  if (err instanceof Error) return err
  return upstreamError(message || "小艺Work 网关请求失败（没有响应正文）", status)
}

function bodyObject(raw, what) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw upstreamError(`小艺Work ${what}没有返回 JSON 对象（响应形状变了）`, 502, {
      code: CODES.upstreamError,
      body: raw,
    })
  }
  return raw
}

function assertVendorOk(body, what) {
  const raw = body.code ?? body.errorCode
  if (raw === undefined || raw === null || raw === "") return body

  const said = String(raw).trim()
  if (said === "0" || said === "200") return body

  const detail = upstreamMessageOf(body, "上游没有给 desc", { keys: VENDOR_MESSAGE_KEYS })

  if (said === "authFailed" || /^auth/i.test(said)) {
    throw upstreamError(`小艺Work 网关拒绝了凭据（code=${said}）：${detail}`, 401, {
      code: CODES.sessionExpired,
      body,
    })
  }
  throw upstreamError(`小艺Work ${what}返回 code=${said}：${detail}`, 502, {
    code: CODES.upstreamError,
    body,
  })
}

function extractCredential(body) {
  const candidates = [
    body?.credentialResult?.businessCredential,
    body?.credentialResult?.credential,
    body?.data?.businessCredential,
    body?.data?.credential,
    body?.businessCredential,
    body?.credential,
  ]
  for (const value of candidates) {
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return ""
}

function extractValidTime(body) {
  const value = body?.credentialResult?.validTime
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

function requireArgs(args, what) {
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== "string" || !value.trim()) {
      throw upstreamError(`小艺Work ${what}缺少 ${key}（插件内部调用错误）`, 502, {
        code: CODES.internalError,
        internal: true,
      })
    }
  }
}

export async function refreshAccessToken({ credential, uid, deviceId, refreshToken, signal }) {
  requireArgs({ uid: String(uid ?? ""), deviceId }, "续期")

  const body = bodyObject(
    await postGateway(CREDENTIAL_REFRESH_PATH, {
      json: { refreshToken },
      headers: credentialHeaders({ credential, uid, deviceId }),
      signal,
    }),
    "续期",
  )
  assertVendorOk(body, "续期")

  const token = typeof body.token === "string" ? body.token.trim() : ""
  if (!token) {
    throw upstreamError("小艺Work 续期响应缺少 token（响应形状变了）", 502, {
      code: CODES.upstreamError,
      body,
    })
  }
  return { token }
}

export async function createBusinessCredential({ accessToken, uid, deviceId, signal }) {
  requireArgs({ accessToken, uid: String(uid ?? ""), deviceId }, "铸凭据")

  const body = bodyObject(
    await postGateway(CREDENTIAL_CREATE_PATH, {
      json: {
        deviceId,
        uid: String(uid),
        clientId: CLIENT_ID,
        sysVer: CLIENT_SYS_VER,
        version: CLIENT_VERSION,
        ts: String(Date.now()),
      },
      headers: {
        authorization: `Bearer ${accessToken}`,
        "x-uid": String(uid),
        "x-client-version": CLIENT_VERSION,
      },
      signal,
    }),
    "铸凭据",
  )
  assertVendorOk(body, "铸凭据")

  const businessCredential = extractCredential(body)
  if (!businessCredential) {
    throw upstreamError("小艺Work 铸凭据响应缺少 businessCredential（响应形状变了）", 502, {
      code: CODES.upstreamError,
      body,
    })
  }

  const validTime = extractValidTime(body) || validTimeSecOf(credentialExpiryMs(0, Date.now()))

  return { businessCredential, validTime }
}

export async function fetchRemoteModels({ credential, uid, deviceId, signal }) {
  requireArgs({ credential, uid: String(uid ?? ""), deviceId }, "模型目录")

  const phoneType = _test.hooks.marketPhoneType()

  const body = bodyObject(
    await postGateway(MODEL_QUERY_PATH, {
      json: {
        type: "CELIA_CLAW_USER_MODEL_QUERY",
        terminalInfo: {
          agentId: MODEL_QUERY_AGENT_ID,
          brand: "HUAWEI",
          countryCode: "CN",
          deviceType: "PC",
          language: "zh_CN",
          locale: "zh-CN",
          manufacturer: "HUAWEI",
          osType: "Hap",
          ...(phoneType ? { phoneType } : {}),
          prdVer: CLIENT_PRD_VER,
          privacyOption: {},
          sysVer: "OpenHarmony-6.1.1.35(Beta1)",
          ohosApiVersion: 24,
        },
        pagination: { limit: 500, start: "0" },
      },
      headers: {
        ...credentialHeaders({ credential, uid, deviceId }),
        "x-prd-pkg-name": PRD_PKG_NAME,
      },
      signal,
    }),
    "模型目录",
  )
  assertVendorOk(body, "模型目录")
  return { ok: true }
}

export async function fetchBilling({ credential, uid, deviceId, signal }) {
  requireArgs({ credential, uid: String(uid ?? ""), deviceId }, "额度查询")

  const body = bodyObject(
    await postGateway(BILLING_PRIVILEGE_PATH, {
      json: {
        accountType: "HW_UID",
        agentId: BILLING_AGENT_ID,
        endpoint: {
          device: {
            brand: "HUAWEI",
            deviceId,
            deviceType: "11",
            prdVer: CLIENT_PRD_VER,
          },
          eduMode: "NONEDU",
          foregroundPkgName: "",
          isXiaoyiAPP: false,
          language: "zh_CN",
          languageMode: "MANDARIN",
          locale: "default",
        },
      },
      headers: credentialHeaders({ credential, uid, deviceId }),
      signal,
    }),
    "额度查询",
  )
  assertVendorOk(body, "额度查询")

  const snapshot = normalizeBillingResponse(body)
  if (!snapshot) {
    const celia = body?.celiaPremiumPrivilege
    const reason =
      !celia || typeof celia !== "object" || Array.isArray(celia)
        ? "缺少 celiaPremiumPrivilege"
        : "缺少可识别的 aiPoints 点数"
    throw upstreamError(`小艺Work 额度响应${reason}（响应形状变了）`, 502, {
      code: CODES.upstreamError,
      body,
    })
  }
  return snapshot
}

export async function fetchPointLedger({ credential, uid, deviceId, signal }) {
  requireArgs({ credential, uid: String(uid ?? ""), deviceId }, "点数明细")

  const records = []
  const pageSignatures = new Set()
  let pageNo = 1

  while (pageNo <= POINT_LEDGER_MAX_PAGES) {
    assertNotAborted(signal)

    const body = bodyObject(
      await postGateway(BILLING_POINT_LEDGER_PATH, {
        json: {
          operateType: "AI_POINT_DETAIL_QUERY",
          operateInfo: {
            pageNo,
            pageSize: POINT_LEDGER_PAGE_SIZE,
            searchType: "all",
          },
          endpoint: { device: { brand: "HUAWEI", deviceId, prdVer: CLIENT_PRD_VER } },
        },
        headers: {
          ...credentialHeaders({ credential, uid, deviceId }),
          "x-prd-pkg-name": PRD_PKG_NAME,
        },
        signal,
      }),
      "点数明细",
    )
    assertVendorOk(body, "点数明细")

    const rawRecords = Array.isArray(body?.detail?.records) ? body.detail.records : []
    const currentPage = finiteNonNegative(body?.detail?.currentPage)
    if (currentPage !== null && Math.floor(currentPage) !== pageNo) break
    const signature = rawRecords
      .map((record) =>
        [
          record?.id ?? "",
          record?.createTime ?? "",
          record?.change ?? "",
          record?.bizTitle ?? "",
          record?.bizDescription ?? "",
        ].join("\u0000"),
      )
      .join("\u0001")
    if (rawRecords.length && pageSignatures.has(signature)) break
    if (rawRecords.length) pageSignatures.add(signature)
    const page = normalizePointLedger(body)
    records.push(...page)

    const total = finiteNonNegative(body?.detail?.total)
    const reachedTotal = total !== null && records.length >= Math.floor(total)
    const reportedSize = finiteNonNegative(body?.detail?.pageSize)
    const pageSize =
      reportedSize !== null && reportedSize > 0 ? Math.floor(reportedSize) : POINT_LEDGER_PAGE_SIZE
    const shortPage = rawRecords.length < pageSize
    // total 缺失时不猜测翻页：上游若忽略 pageNo，盲翻会把同一页重复计入流水。
    if (shortPage || total === null || reachedTotal || records.length >= POINT_LEDGER_MAX_RECORDS) break

    pageNo += 1
  }

  return records.slice(0, POINT_LEDGER_MAX_RECORDS)
}

function assertNotAborted(signal) {
  if (!signal?.aborted) return
  if (signal.reason instanceof Error) throw signal.reason
  const error = new Error("点数明细读取已取消")
  error.name = "AbortError"
  throw error
}

function finiteNonNegative(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : null
  }
  if (typeof value === "string") {
    const text = value.trim()
    if (!DECIMAL_RE.test(text)) return null
    const number = Number(text)
    return Number.isFinite(number) && number >= 0 ? number : null
  }
  return null
}

function hasValue(value) {
  return value !== null && value !== undefined && value !== ""
}

export function normalizePointLedger(body) {
  const records = Array.isArray(body?.detail?.records) ? body.detail.records : []

  return records
    .filter((record) => record && typeof record === "object")
    .map((record) => ({
      change: parsePointChange(record.change),
      type: record.type ?? "",
      bizId: typeof record.bizId === "string" ? record.bizId.trim() : "",
      bizTitle: typeof record.bizTitle === "string" ? record.bizTitle.trim() : "",
      bizDescription: typeof record.bizDescription === "string" ? record.bizDescription.trim() : "",
      createTime: typeof record.createTime === "string" ? record.createTime.trim() : "",
    }))
}

function parsePointChange(value) {
  const text = String(value ?? "").replace(/[,\s]/g, "")
  const number = Number(text)
  return Number.isFinite(number) ? number : 0
}

const BILLING_POINT_FIELDS = [
  "memberPoints",
  "purchasedPoints",
  "freePoints",
  "compstPoints",
  "giftPoints",
]

export function normalizeBillingResponse(body) {
  const celia = body?.celiaPremiumPrivilege
  if (!celia || typeof celia !== "object" || Array.isArray(celia)) return null

  const points = celia.aiPoints
  // 缺 aiPoints 或整个点数对象换了形状时，不能把它当成“余额 0”。
  // 返回 null 让调用方走 usage_failed / 形状错误，而不是显示欠费。
  if (!points || typeof points !== "object" || Array.isArray(points)) return null

  const membership = celia.membership && typeof celia.membership === "object" ? celia.membership : {}
  const subscription = celia.subscription && typeof celia.subscription === "object"
    ? celia.subscription
    : {}

  const knownFields = BILLING_POINT_FIELDS.filter((key) => hasValue(points[key]))
  const hasTotal = hasValue(points.totalPoints)
  if (!knownFields.length && !hasTotal) return null

  let total = null
  if (hasTotal) {
    total = finiteNonNegative(points.totalPoints)
    if (total === null) return null
  } else {
    total = 0
    for (const key of knownFields) {
      const value = finiteNonNegative(points[key])
      if (value === null) return null
      total += value
    }
  }

  if (!Number.isFinite(total) || total < 0) return null

  const membershipName =
    (typeof membership.skuGroupName === "string" && membership.skuGroupName.trim()) ||
    (typeof subscription.skuGroupName === "string" && subscription.skuGroupName.trim()) ||
    ""

  return { points: total, membershipName }
}
