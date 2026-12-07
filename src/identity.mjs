
import { deviceIdFor } from "./client-store.mjs"

export function uidOf(auth) {
  return String(auth?.uid || "").trim()
}

export function credentialOf(auth, prefer = "") {
  if (!auth) return ""
  const first = prefer === "access" ? auth.access : auth.type === "api" ? auth.key : auth.access
  return String(first || auth.access || auth.key || "").trim()
}

export function derivedDeviceId(uid) {
  try {
    return String(deviceIdFor(uid) || "")
  } catch {
    return ""
  }
}

export function deviceIdOf(auth, uid = uidOf(auth)) {
  const stored = String(auth?.metadata?.deviceId ?? "").trim()
  return stored || derivedDeviceId(uid)
}