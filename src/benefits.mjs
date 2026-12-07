import { GATEWAY_ORIGIN, USER_AGENT, randomTraceId } from "./config.mjs"
import { apiFetch } from "./http.mjs"
import { credentialOf, uidOf, deviceIdOf } from "./identity.mjs"

export const PLATFORM_AGENT_ID = "agent208b6760552b4fa0b395e5165d0d771e"
export const CHECKIN_MESSAGE = "当前已核验接口中没有每日签到领奖活动；会员积分与活动权益包可在工作台查看。"
export function dailyCheckin() { return { outcome: "inactive", message: CHECKIN_MESSAGE } }

// Explicit UTC+8 conversion: never interpret vendor wall time in the server's time zone.
export function vendorTime(value) {
  if (value == null || value === "") return null
  if (typeof value === "number" || /^\d{10}(?:\d{3})?$/.test(String(value))) {
    const n = Number(value); const ms = n < 1e12 ? n * 1000 : n
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null
  }
  let s = String(value).trim()
  if (/^\d{14}$/.test(s)) s = s.replace(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/, "$1-$2-$3T$4:$5:$6+08:00")
  else if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    s = s.replaceAll("/", "-").replace(" ", "T")
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s += "T23:59:59"
    s += "+08:00"
  }
  const ms = Date.parse(s)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}
export function normalizeBenefits(body, now = Date.now()) {
  if (!body || typeof body !== "object" || !Array.isArray(body.privilegeList)) {
    throw new Error("权益接口未返回 privilegeList，活动状态待重试")
  }
  return body.privilegeList.filter(p => p && typeof p === "object").map((p, index) => {
    const detail = Array.isArray(p.privilegeDetail) ? p.privilegeDetail.map(String).join("；") : String(p.privilegeDetail ?? "")
    const hit = detail.match(/(?:剩余(?:积分|点数|AI点|点)?|余额)\s*[:：]?\s*([\d,]+(?:\.\d+)?)/)
    const expires = vendorTime(p.expireTime)
    return {
      id: String(p.privilegeId ?? index), name: String(p.privilegeName || "活动权益包"), detail,
      remaining: hit ? Number(hit[1].replaceAll(",", "")) : null,
      expires, status: expires && Date.parse(expires) <= now ? "expired" : "available",
    }
  })
}
export async function fetchBenefits(auth, { signal, fetcher = apiFetch } = {}) {
  const credential = credentialOf(auth, "access"), uid = uidOf(auth), deviceId = deviceIdOf(auth)
  if (!credential || !uid || !deviceId) throw new Error("请先登录小艺Work，再查询活动权益")
  const body = await fetcher(`${GATEWAY_ORIGIN}/ability-billing/v1/agent-purchases-client/privilege/query`, {
    method: "POST", signal,
    headers: { "user-agent": USER_AGENT, "content-type": "application/json", businessCredential: credential, "x-uid": uid, "x-device-id": deviceId, "x-hag-trace-id": randomTraceId() },
    json: { accountType: "HW_UID", agentId: PLATFORM_AGENT_ID, endpoint: { device: { brand: "HUAWEI", deviceId, deviceType: "11", prdVer: "1.0.7.7" }, eduMode: "NONEDU", foregroundPkgName: "", isXiaoyiAPP: false, language: "zh_CN", languageMode: "MANDARIN", locale: "default" } },
  })
  const code = body?.code ?? body?.errorCode
  if (code != null && !["0", "200", ""].includes(String(code))) throw new Error("活动权益查询未成功，请检查账号状态后重试")
  return normalizeBenefits(body)
}
export function benefitWindows(benefits) {
  return benefits.map(p => ({ name: p.name, display: [p.detail || "服务端未给出余额", p.expires ? `到期 ${p.expires}` : ""].filter(Boolean).join(" · "), ...(p.expires ? { runsOutAt: p.expires } : {}), aside: true }))
}
