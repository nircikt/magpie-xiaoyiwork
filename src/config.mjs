import { randomBytes } from "node:crypto"

export const PROVIDER = "xiaoyiwork"
export const PROVIDER_NAME = "小艺Work"
export const SDK = "@ai-sdk/openai-compatible"
export const GATEWAY_ORIGIN = "https://hag-drcn.op.dbankcloud.com"
export const API_BASE = GATEWAY_ORIGIN + "/celia/v1/sse-api"
export const CHAT_PATH = "/chat/completions"
export const CLIENT_ID = "6917612679526496902"
export const BUSINESS_ID = "WINPC_XIAOYI_WORK"
export const REQUEST_FROM = "xiaoyiWork"
export const CLIENT_VERSION = "1.0.0"
export const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) XiaoyiWork/0.7.7 Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36"
export const API_TIMEOUT_MS = 20_000
export const ASSUMED_CREDENTIAL_LIFETIME_MS = 7 * 24 * 3600 * 1000
export function credentialExpiryMs(validTimeSec, createdAt = 0) {
  const sec = Number(validTimeSec)
  if (Number.isFinite(sec) && sec > 0) return sec * 1000
  const created = Number(createdAt)
  return Number.isFinite(created) && created > 0 ? created + ASSUMED_CREDENTIAL_LIFETIME_MS : 0
}
export function validTimeSecOf(ms) { return Math.floor(Number(ms) / 1000) }
export const CHAT_TIMEOUT_MS = 10 * 60_000
export const ICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='16' fill='%232865e8'/%3E%3Cpath d='M17 18l15 15 15-15M17 46l15-15 15 15' fill='none' stroke='white' stroke-width='7' stroke-linecap='round'/%3E%3C/svg%3E"
export function randomTraceId() { return randomBytes(16).toString("hex") }
