
import { execFileSync } from "node:child_process"
import { createCipheriv, createDecipheriv, createHash, pbkdf2Sync, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { dirname, join } from "node:path"
import { API_BASE, credentialExpiryMs } from "./config.mjs"

const KEYCHAIN_ROOT = "HKCU\\Software\\ClawDesktop\\keychain"
const MACHINE_GUID_KEY = "HKLM\\SOFTWARE\\Microsoft\\Cryptography"

const SYSTEM_INFORMATION_KEY = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\SystemInformation"

const SERVICE_BUSINESS_CREDENTIAL = "business-credential"
const SERVICE_AUTH_SESSION = "auth-session"

const VALUE_DEFAULT = "ZGVmYXVsdA"

const USER_DATA_DIR_NAMES = Object.freeze(["xiaoyiWork", "xiaoyiwork", "claw-desktop"])

const KEYRING_APP_NAMES = Object.freeze(["xiaoyiwork", "xiaoyiWork", "小艺Work", "Electron"])

const FIXED_IV = Buffer.alloc(16, 0x20)
const PBKDF2_SALT = "saltysalt"

const SIGN_IN_REQUIRED = "sign_in_required"
const SESSION_EXPIRED = "session_expired"

const NO_CLIENT_MESSAGE =
  "本机没有找到已登录的小艺Work：请先打开小艺Work 并登录一次，再回到 magpie 点「从本机小艺Work 导入」"
const EXPIRED_MESSAGE =
  "小艺Work 的登录凭据已过期：请打开小艺Work 重新登录一次，再回到 magpie 重新导入"

function clientError(code, message, cause) {
  const err = new Error(String(message ?? ""))
  err.name = "ClientStoreError"
  err.code = code
  err.status = 401
  if (cause) err.cause = cause
  return err
}

function isClientStoreError(err) {
  return Boolean(err) && (err.code === SIGN_IN_REQUIRED || err.code === SESSION_EXPIRED)
}

function normalizeError(err) {
  if (isClientStoreError(err)) return err
  const detail = String(err?.message ?? err).slice(0, 200)
  return clientError(SIGN_IN_REQUIRED, `${NO_CLIENT_MESSAGE}（${detail}）`, err)
}

const NEGATIVE_CACHE_TTL_MS = 30_000
const NEGATIVE_CACHE_MAX_KEYS = 64
let negativeCacheNow = () => Date.now()

function negativeSlot() {
  let at = 0
  let error = null
  return {
    hit(now) {
      return error && now - at < NEGATIVE_CACHE_TTL_MS ? error : null
    },
    fail(reason, now) {
      at = now
      error = normalizeError(reason)
      return error
    },
    clear() {
      at = 0
      error = null
    },
  }
}

const negativeCaches = new Map()

function negativeHit(key) {
  const slot = negativeCaches.get(key)
  return slot ? slot.hit(negativeCacheNow()) : null
}

function negativeFail(key, reason) {
  let slot = negativeCaches.get(key)
  if (!slot) {
    for (const [cachedKey, cachedSlot] of negativeCaches) {
      if (!cachedSlot.hit(negativeCacheNow())) negativeCaches.delete(cachedKey)
    }
    if (negativeCaches.size >= NEGATIVE_CACHE_MAX_KEYS) negativeCaches.delete(negativeCaches.keys().next().value)
    slot = negativeSlot()
    negativeCaches.set(key, slot)
  }
  return slot.fail(reason, negativeCacheNow())
}

function negativeClear(key) {
  negativeCaches.get(key)?.clear()
}

function clearNegativeCaches() {
  for (const slot of negativeCaches.values()) slot.clear()
  negativeCaches.clear()
}

function platformOf(options = {}) {
  return String(options.platform ?? process.platform)
}

function homeOf(options = {}) {
  return String(options.home ?? homedir())
}

function envOf(options = {}) {
  return options.env ?? process.env
}

function appDataRoot(platform, home, env) {
  if (platform === "win32") {
    const fromEnv = String(env.APPDATA ?? "").trim()
    return fromEnv || join(home, "AppData", "Roaming")
  }
  if (platform === "darwin") return join(home, "Library", "Application Support")
  const xdg = String(env.XDG_CONFIG_HOME ?? "").trim()
  return xdg || join(home, ".config")
}

export function userDataDirs(options = {}) {
  const platform = platformOf(options)
  const root = appDataRoot(platform, homeOf(options), envOf(options))
  return USER_DATA_DIR_NAMES.map((name) => join(root, name))
}

function looksLikeClientDir(dir, platform) {
  try {
    if (existsSync(join(dir, "secure-store"))) return true
    return platform === "win32" && existsSync(join(dir, "Local State"))
  } catch {
    return false
  }
}

export function userDataDir(options = {}) {
  const platform = platformOf(options)
  const dirs = userDataDirs(options)
  for (const dir of dirs) {
    if (looksLikeClientDir(dir, platform)) return dir
  }
  return dirs[0]
}

export function secureStoreFilePath(dataDir, service, account) {
  const name = Buffer.from(String(account ?? ""), "utf8").toString("base64url")
  return join(String(dataDir), "secure-store", String(service), `${name}.json`)
}

function regQuery(keyPath, valueName) {
  if (process.platform !== "win32") return null
  let out
  try {
    out = execFileSync("reg.exe", ["query", keyPath, "/v", valueName], {
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
  } catch {
    return null
  }
  const m = /^\s+\S+\s+REG_SZ\s+(.+?)\s*$/m.exec(out)
  return m ? m[1].trim() : null
}


function normalizeKeyPath(path) {
  return String(path ?? "")
    .trim()
    .replace(/^HKCU\\/i, "HKEY_CURRENT_USER\\")
    .replace(/^HKLM\\/i, "HKEY_LOCAL_MACHINE\\")
    .toLowerCase()
}

export function parseKeychainDump(text) {
  const values = new Map()
  let current = ""
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trimEnd()
    if (!line.trim()) continue
    if (/^HKEY_/i.test(line.trim())) {
      current = normalizeKeyPath(line.trim())
      continue
    }
    if (!current) continue
    const m = /^\s+(\S+)\s+REG_SZ\s+(.+?)\s*$/.exec(line)
    if (m) values.set(`${current}\u0000${m[1]}`, m[2])
  }
  return values
}

const KEYCHAIN_CACHE_TTL_MS = 2_000
let keychainSnapshot = null

function keychainValue(keyPath, valueName, { fresh = false } = {}) {
  if (process.platform !== "win32") return null
  const key = `${normalizeKeyPath(keyPath)}\u0000${String(valueName)}`
  const now = Date.now()
  if (!fresh && keychainSnapshot && now - keychainSnapshot.at < KEYCHAIN_CACHE_TTL_MS) {
    return keychainSnapshot.values.get(key) ?? null
  }
  let out = ""
  try {
    out = execFileSync("reg.exe", ["query", KEYCHAIN_ROOT, "/s"], {
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
  } catch {
    keychainSnapshot = { at: now, values: new Map() }
    return null
  }
  keychainSnapshot = { at: now, values: parseKeychainDump(out) }
  return keychainSnapshot.values.get(key) ?? null
}

function invalidateKeychain() {
  keychainSnapshot = null
}

const DPAPI_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Security",
  "$b64 = [Console]::In.ReadToEnd().Trim()",
  "$blob = [Convert]::FromBase64String($b64)",
  "$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($blob, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([Convert]::ToBase64String($plain))",
].join("\n")

let encodedDpapiScript = null

function dpapiUnprotect(cipher) {
  if (process.platform !== "win32") {
    throw clientError(SIGN_IN_REQUIRED, "DPAPI 只在 Windows 上存在；macOS / Linux 应走 Keychain / libsecret 路径")
  }
  encodedDpapiScript ??= Buffer.from(DPAPI_SCRIPT, "utf16le").toString("base64")
  const input = Buffer.from(cipher).toString("base64")
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodedDpapiScript]
  let last = null
  for (const exe of ["pwsh", "powershell"]) {
    try {
      const out = execFileSync(exe, args, {
        input,
        encoding: "utf8",
        timeout: 20_000,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      })
      return Buffer.from(String(out).trim(), "base64")
    } catch (e) {
      last = e
      if (e?.code === "ENOENT") continue
      break
    }
  }
  throw clientError(
    SESSION_EXPIRED,
    "解不开小艺Work 的加密凭据（DPAPI）。可能是换了 Windows 用户、或客户端改了加密方式 —— 请用当前 Windows 用户打开小艺Work 重新登录一次",
    last,
  )
}

let cachedAesKey = null

function aesKey(options = {}) {
  if (cachedAesKey) return cachedAesKey
  const dataDir = options.dataDir ?? userDataDir({ platform: "win32" })
  const cacheKey = `aes-key:${dataDir}`
  const cachedFailure = negativeHit(cacheKey)
  if (cachedFailure) throw cachedFailure

  try {
    const stateFile = join(dataDir, "Local State")
    if (!existsSync(stateFile)) {
      throw clientError(SIGN_IN_REQUIRED, NO_CLIENT_MESSAGE)
    }
    let wrappedB64 = ""
    try {
      const state = JSON.parse(readFileSync(stateFile, "utf8"))
      wrappedB64 = String(state?.os_crypt?.encrypted_key ?? "")
    } catch (e) {
      throw clientError(SESSION_EXPIRED, "小艺Work 的 Local State 读不出来（文件损坏或没有权限）——请打开小艺Work 重新登录一次", e)
    }
    const wrapped = Buffer.from(wrappedB64, "base64")
    if (wrapped.length <= 5 || wrapped.subarray(0, 5).toString() !== "DPAPI") {
      throw clientError(
        SESSION_EXPIRED,
        "小艺Work 的登录凭据换了加密方式（不是 DPAPI，可能是客户端升级到了 App-Bound）——请在 magpie 里退出后改用浏览器登录一次",
      )
    }
    const unprotect = typeof options.unprotect === "function" ? options.unprotect : dpapiUnprotect
    const key = unprotect(wrapped.subarray(5))
    if (key.length !== 32) {
      throw clientError(SESSION_EXPIRED, `小艺Work 的 AES key 长度异常（${key.length} 字节），客户端可能升级了加密格式`)
    }
    cachedAesKey = key
    negativeClear(cacheKey)
    return key
  } catch (e) {
    throw negativeFail(cacheKey, e)
  }
}


function keyBuffer(key, bytes, what) {
  const buf = Buffer.isBuffer(key) ? key : Buffer.from(key ?? [])
  if (buf.length !== bytes) {
    throw clientError(
      SESSION_EXPIRED,
      `${what}长度异常（${buf.length} 字节，期望 ${bytes}）—— 客户端的加密格式可能变了`,
    )
  }
  return buf
}

function versionOf(blob) {
  return Buffer.from(blob).subarray(0, 3).toString("ascii")
}

function decryptGcm(blob, key, version) {
  const buf = Buffer.from(blob)
  assertPrefix(buf, version, "AES-256-GCM")
  const key32 = keyBuffer(key, 32, "AES-256-GCM 密钥")
  if (buf.length < 3 + 12 + 16) {
    throw clientError(SESSION_EXPIRED, `${version} 密文太短（缺 nonce / tag），凭据可能已损坏 —— 请重新登录一次`)
  }
  const nonce = buf.subarray(3, 15)
  const tag = buf.subarray(buf.length - 16)
  const ciphertext = buf.subarray(15, buf.length - 16)
  try {
    const decipher = createDecipheriv("aes-256-gcm", key32, nonce)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8")
  } catch (e) {
    if (isClientStoreError(e)) throw e
    throw clientError(SESSION_EXPIRED, "解不开小艺Work 的 AES-256-GCM 密文（密钥不匹配或数据损坏）—— 请重新登录一次", e)
  }
}

export function decryptV10(blob, key) {
  const version = versionOf(blob)
  if (version === "v11" || version === "v20") {
    throw clientError(SESSION_EXPIRED, `小艺Work 用了 App-Bound 加密（${version}），DPAPI 解不开 —— 请改用浏览器登录一次`)
  }
  if (version !== "v10") {
    throw clientError(SESSION_EXPIRED, `不认识的 safeStorage 版本（${JSON.stringify(version)}），客户端可能升级了加密格式 —— 请重新登录一次`)
  }
  return decryptGcm(blob, key, "v10")
}

export function encryptV10(text, key) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, nonce)
  const sealed = Buffer.concat([cipher.update(Buffer.from(String(text), "utf8")), cipher.final()])
  return Buffer.concat([Buffer.from("v10", "ascii"), nonce, sealed, cipher.getAuthTag()])
}

function assertPrefix(blob, expected, algorithm) {
  const version = versionOf(blob)
  if (version !== expected) {
    throw clientError(
      SESSION_EXPIRED,
      `不是 ${expected} 密文（实际 ${JSON.stringify(version)}），不能用 ${algorithm} 解 —— 客户端可能升级了加密格式`,
    )
  }
}

function decryptCbc(blob, key, version, options = {}) {
  const buf = Buffer.from(blob)
  assertPrefix(buf, version, "AES-128-CBC")
  const key16 = keyBuffer(key, 16, "AES-128-CBC 密钥")
  const body = buf.subarray(3)
  const prefixed = options.ivMode === "prefixed"
  let iv = FIXED_IV
  let ciphertext = body
  if (prefixed) {
    if (body.length <= 16 || (body.length - 16) % 16 !== 0) {
      throw clientError(SESSION_EXPIRED, `${version} 密文长度不对（缺 IV 或不是 16 字节块）—— 凭据可能已损坏`)
    }
    iv = body.subarray(0, 16)
    ciphertext = body.subarray(16)
  } else if (body.length === 0 || body.length % 16 !== 0) {
    throw clientError(SESSION_EXPIRED, `${version} 密文长度不对（不是 16 字节块）—— 凭据可能已损坏`)
  }
  try {
    const decipher = createDecipheriv("aes-128-cbc", key16, iv)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8")
  } catch (e) {
    if (isClientStoreError(e)) throw e
    throw clientError(SESSION_EXPIRED, "解不开小艺Work 的 AES-128-CBC 密文（密钥不匹配或数据损坏）—— 请重新登录一次", e)
  }
}

function encryptCbc(text, key, version) {
  const key16 = keyBuffer(key, 16, "AES-128-CBC 密钥")
  const cipher = createCipheriv("aes-128-cbc", key16, FIXED_IV)
  const sealed = Buffer.concat([cipher.update(Buffer.from(String(text), "utf8")), cipher.final()])
  return Buffer.concat([Buffer.from(version, "ascii"), sealed])
}

export function decryptV10Cbc(blob, key, options = {}) {
  return decryptCbc(blob, key, "v10", options)
}

export function encryptV10Cbc(text, key) {
  return encryptCbc(text, key, "v10")
}

export function decryptV11Cbc(blob, key, options = {}) {
  return decryptCbc(blob, key, "v11", options)
}

export function encryptV11Cbc(text, key) {
  return encryptCbc(text, key, "v11")
}

export function decryptV11Gcm(blob, key) {
  return decryptGcm(blob, key, "v11")
}

export function deriveMacKey(password, length = 16) {
  return pbkdf2Sync(String(password ?? ""), PBKDF2_SALT, 1003, length, "sha1")
}

export function deriveLinuxKey(password, length = 16) {
  return pbkdf2Sync(String(password ?? ""), PBKDF2_SALT, 1, length, "sha1")
}

function linuxV10Key() {
  return deriveLinuxKey("peanuts", 16)
}

function linuxEmptyKey() {
  return deriveLinuxKey("", 16)
}


export function macKeychainLookups(appName) {
  const app = String(appName ?? "")
  return [`${app} Key`, app, `${app} App Store Key`].map((account) => ({
    service: `${app} Safe Storage`,
    account,
  }))
}

export function keyringAppNames() {
  return [...KEYRING_APP_NAMES]
}

function runSecurityFindGenericPassword(service, account) {
  const args = ["find-generic-password", "-s", service]
  if (account) args.push("-a", account)
  args.push("-w")
  for (const exe of ["security", "/usr/bin/security"]) {
    try {
      return String(
        execFileSync(exe, args, {
          encoding: "utf8",
          timeout: 30_000,
          stdio: ["ignore", "pipe", "pipe"],
        }),
      ).trim()
    } catch (e) {
      if (e?.code === "ENOENT") continue
      return ""
    }
  }
  throw clientError(
    SESSION_EXPIRED,
    "macOS 上找不到 security 命令，读不了钥匙串 —— 请确认系统完整，或改用浏览器登录一次",
  )
}

function runSecretToolLookup(appName) {
  for (const exe of ["secret-tool", "/usr/bin/secret-tool"]) {
    try {
      return String(
        execFileSync(exe, ["lookup", "application", appName], {
          encoding: "utf8",
          timeout: 10_000,
          stdio: ["ignore", "pipe", "pipe"],
        }),
      ).trim()
    } catch (e) {
      if (e?.code === "ENOENT") continue
      return ""
    }
  }
  throw clientError(
    SESSION_EXPIRED,
    "Linux 上没有 secret-tool（libsecret-tools），读不了 keyring —— 请安装并解锁 Secret Service，或改用浏览器登录一次",
  )
}

function* macSecrets() {
  const seen = new Set()
  for (const app of KEYRING_APP_NAMES) {
    for (const { service, account } of macKeychainLookups(app)) {
      const password = runSecurityFindGenericPassword(service, account)
      if (!password || seen.has(password)) continue
      seen.add(password)
      yield { password, label: `${service}/${account}` }
    }
    const anyAccount = runSecurityFindGenericPassword(`${app} Safe Storage`, "")
    if (anyAccount && !seen.has(anyAccount)) {
      seen.add(anyAccount)
      yield { password: anyAccount, label: `${app} Safe Storage/*` }
    }
  }
}

function* linuxSecrets() {
  const seen = new Set()
  for (const app of KEYRING_APP_NAMES) {
    const password = runSecretToolLookup(app)
    if (!password || seen.has(password)) continue
    seen.add(password)
    yield { password, label: `application=${app}` }
  }
}

function secretsOf(platform, options = {}) {
  if (typeof options.secrets === "function") return options.secrets()
  if (options.secrets) return options.secrets
  return platform === "darwin" ? macSecrets() : linuxSecrets()
}

function keyCandidate(secret, platform) {
  const derive = platform === "darwin" ? deriveMacKey : deriveLinuxKey
  return {
    platform,
    label: secret.label,
    password: secret.password,
    key16: derive(secret.password, 16),
    key32: derive(secret.password, 32),
  }
}

let cachedKeyCandidate = null

function keyringMissingMessage(platform) {
  if (platform === "darwin") {
    return (
      "读不到小艺Work 的钥匙串密钥（Keychain）：请在「钥匙串访问」里解锁登录钥匙串，并允许 security " +
      "读取「xiaoyiwork Safe Storage」（打包显示名可能是 小艺Work）；或打开小艺Work 重新登录一次，" +
      "也可以改用浏览器登录"
    )
  }
  return (
    "读不到小艺Work 的 keyring 密钥：需要已安装并解锁 Secret Service（libsecret / gnome-keyring），" +
    "例如 `secret-tool lookup application=xiaoyiwork` 能返回内容；KWallet 后端暂不支持。" +
    "也可以改用浏览器登录"
  )
}

function decryptFailedMessage(platform, version) {
  const where = platform === "darwin" ? "macOS Keychain" : "Linux keyring"
  return (
    `小艺Work 的安全存储解不开（${where} / ${version}）：密钥与密文不匹配，或凭据已损坏 —— ` +
    "请打开小艺Work 重新登录一次；也可以改用浏览器登录"
  )
}

function unknownVersionError(version) {
  return clientError(
    SESSION_EXPIRED,
    `不认识的小艺Work 安全存储版本（${JSON.stringify(version)}），客户端可能升级了加密格式 —— ` +
      "请重新登录一次，或改用浏览器登录",
  )
}

function looksLikeEnvelope(text) {
  const trimmed = String(text ?? "").trim()
  return trimmed.startsWith("{") && trimmed.endsWith("}")
}

function decryptWithKeyring(blob, version, platform, options = {}) {
  const cacheKey = `keyring:${platform}:${blob.subarray(0, 8).toString("hex")}`
  const algorithms = []
  if (platform === "darwin") {
    if (version === "v10") {
      algorithms.push((b, c) => decryptV10Cbc(b, c.key16, { ivMode: "fixed" }))
      algorithms.push((b, c) => decryptV10Cbc(b, c.key16, { ivMode: "prefixed" }))
    } else {
      algorithms.push((b, c) => decryptV11Cbc(b, c.key16, { ivMode: "fixed" }))
      algorithms.push((b, c) => decryptV11Cbc(b, c.key16, { ivMode: "prefixed" }))
      algorithms.push((b, c) => decryptV11Gcm(b, c.key32))
    }
  } else {
    algorithms.push((b, c) => decryptV11Cbc(b, c.key16, { ivMode: "fixed" }))
    algorithms.push((b, c) => decryptV11Gcm(b, c.key32))
    algorithms.push((b) => decryptV11Cbc(b, linuxEmptyKey(), { ivMode: "fixed" }))
  }

  const attempt = (candidate) => {
    let last = null
    for (const fn of algorithms) {
      try {
        const text = fn(blob, candidate)
        if (!looksLikeEnvelope(text)) {
          last = clientError(SESSION_EXPIRED, "解出来的内容不是安全存储信封（密钥可能不匹配）")
          continue
        }
        return { text }
      } catch (e) {
        last = e
      }
    }
    return { error: last }
  }

  if (options.keyCandidate?.platform === platform) {
    const hit = attempt(options.keyCandidate)
    if (hit.text !== undefined) {
      negativeClear(cacheKey)
      return hit.text
    }
  }
  if (cachedKeyCandidate?.platform === platform) {
    const hit = attempt(cachedKeyCandidate)
    if (hit.text !== undefined) {
      negativeClear(cacheKey)
      return hit.text
    }
    cachedKeyCandidate = null
  }

  const cachedFailure = negativeHit(cacheKey)
  if (cachedFailure) throw cachedFailure

  try {
    let lastError = null
    let found = false
    for (const secret of secretsOf(platform, options)) {
      found = true
      const candidate = keyCandidate(secret, platform)
      const hit = attempt(candidate)
      if (hit.text !== undefined) {
        cachedKeyCandidate = candidate
        negativeClear(cacheKey)
        return hit.text
      }
      lastError = hit.error
    }

    if (!found) throw clientError(SESSION_EXPIRED, keyringMissingMessage(platform), lastError ?? undefined)
    throw clientError(SESSION_EXPIRED, decryptFailedMessage(platform, version), lastError ?? undefined)
  } catch (e) {
    throw negativeFail(cacheKey, e)
  }
}

function decryptLinuxV10(blob) {
  let last = null
  for (const key of [linuxV10Key(), linuxEmptyKey()]) {
    try {
      const text = decryptV10Cbc(blob, key, { ivMode: "fixed" })
      if (looksLikeEnvelope(text)) return text
      last = clientError(SESSION_EXPIRED, "解出来的内容不是安全存储信封（密钥可能不匹配）")
    } catch (e) {
      last = e
    }
  }
  throw clientError(
    SESSION_EXPIRED,
    "解不开小艺Work 的安全存储（Linux / v10）：凭据可能已损坏 —— 请打开小艺Work 重新登录一次；也可以改用浏览器登录",
    last,
  )
}

export function decryptSafeStorage(blobBase64, options = {}) {
  const platform = platformOf(options)
  const encoded = String(blobBase64 ?? "").trim()
  if (!encoded) {
    throw clientError(SESSION_EXPIRED, "小艺Work 的安全存储里是空的 —— 请打开小艺Work 重新登录一次")
  }
  if (!/^[A-Za-z0-9+/=_-]+$/.test(encoded)) {
    throw clientError(SESSION_EXPIRED, "小艺Work 的安全存储内容不是 base64（凭据可能损坏）—— 请打开小艺Work 重新登录一次")
  }
  const blob = Buffer.from(encoded, "base64")
  if (blob.length < 3) {
    throw clientError(SESSION_EXPIRED, "小艺Work 的安全存储密文太短（凭据可能损坏）—— 请打开小艺Work 重新登录一次")
  }
  const version = versionOf(blob)

  if (platform === "win32") {
    return decryptV10(blob, options.key ?? aesKey(options))
  }
  if (version !== "v10" && version !== "v11") throw unknownVersionError(version)
  if (platform !== "darwin" && version === "v10") return decryptLinuxV10(blob)
  return decryptWithKeyring(blob, version, platform, options)
}

export function parseEnvelope(text, expected = {}) {
  let envelope
  try {
    envelope = JSON.parse(String(text))
  } catch (e) {
    throw clientError(SESSION_EXPIRED, "安全存储里的内容不是 JSON（凭据可能损坏）—— 请打开小艺Work 重新登录一次", e)
  }
  if (!envelope || typeof envelope !== "object") {
    throw clientError(SESSION_EXPIRED, "安全存储的信封不是对象（凭据可能损坏）—— 请打开小艺Work 重新登录一次")
  }
  if (expected.service && envelope.s !== expected.service) {
    throw clientError(
      SESSION_EXPIRED,
      `安全存储里读到的服务名不符（期望 ${expected.service}，实际 ${String(envelope.s)}）—— 请重新登录一次`,
    )
  }
  if (expected.account && envelope.a !== expected.account) {
    throw clientError(
      SESSION_EXPIRED,
      `安全存储里读到的账号名不符（期望 ${expected.account}，实际 ${String(envelope.a)}）—— 请重新登录一次`,
    )
  }
  const raw = envelope.v
  if (typeof raw !== "string") return raw ?? null
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function readSecureStoreText(file) {
  if (!existsSync(file)) return null
  try {
    const text = readFileSync(file, "utf8").trim()
    return text || null
  } catch (e) {
    throw clientError(SESSION_EXPIRED, "读不出小艺Work 的安全存储文件（权限或磁盘问题）—— 请打开小艺Work 重新登录一次", e)
  }
}

export function readServicePayload(service, valueName, account, options = {}) {
  const platform = platformOf(options)
  let encoded = null
  if (platform === "win32") {
    encoded = keychainValue(`${KEYCHAIN_ROOT}\\${service}`, valueName, {
      fresh: options.fresh === true,
    })
  } else {
    const dataDir =
      options.dataDir ??
      userDataDir({ platform, home: options.home, env: options.env })
    encoded = readSecureStoreText(secureStoreFilePath(dataDir, service, account))
  }
  if (!encoded) return null
  try {
    const text = options.decrypt ? options.decrypt(encoded) : decryptSafeStorage(encoded, options)
    return parseEnvelope(text, { service, account })
  } catch (e) {
    if (isClientStoreError(e)) throw e
    throw clientError(
      SESSION_EXPIRED,
      `小艺Work 的安全存储解不开（${service}）。客户端可能升级了加密方式，或凭据已损坏 —— 请打开小艺Work 重新登录一次`,
      e,
    )
  }
}

export function readBusinessCredential(options = {}) {
  const payload = readServicePayload(SERVICE_BUSINESS_CREDENTIAL, VALUE_DEFAULT, "default", options)
  if (!payload || typeof payload !== "object") return null
  const credential = String(payload.credential ?? "").trim()
  if (!credential) {
    throw clientError(SESSION_EXPIRED, "小艺Work 的业务凭据存储里是空的 —— 请打开小艺Work 重新登录一次")
  }
  return {
    credential,
    uid: String(payload.uid ?? "").trim(),
    createdAt: Number(payload.createdAt) || 0,
    validTimeSec: Number(payload.validTimeSec) || 0,
  }
}

export function businessCredentialEnvelope({ credential, uid, createdAt, validTimeSec }) {
  return {
    s: SERVICE_BUSINESS_CREDENTIAL,
    a: "default",
    v: JSON.stringify({ credential, uid, createdAt, validTimeSec }),
  }
}

const BUSINESS_CREDENTIAL_KEY_PATH = `${KEYCHAIN_ROOT}\\${SERVICE_BUSINESS_CREDENTIAL}`

function writeBackError(message, cause) {
  const err = new Error(String(message ?? ""))
  err.name = "ClientStoreWriteError"
  err.code = "internal_error"
  err.status = 502
  if (cause) err.cause = cause
  return err
}

const REIMPORT_HINT = "插件可能需要重新导入；也可以打开小艺Work 重新登录一次再导入。"

function briefReason(err) {
  const text = String(err?.message ?? err ?? "").trim()
  return text.slice(0, 160) || "未知原因"
}

function primaryKeyForWrite(platform, options = {}) {
  if (options.keyCandidate?.platform === platform) return options.keyCandidate
  if (cachedKeyCandidate?.platform === platform) return cachedKeyCandidate
  const cacheKey = `keyring:${platform}`
  const cachedFailure = negativeHit(cacheKey)
  if (cachedFailure) throw cachedFailure
  try {
    for (const secret of secretsOf(platform, options)) {
      const candidate = keyCandidate(secret, platform)
      cachedKeyCandidate = candidate
      negativeClear(cacheKey)
      return candidate
    }
    throw clientError(SESSION_EXPIRED, keyringMissingMessage(platform))
  } catch (e) {
    throw negativeFail(cacheKey, e)
  }
}

function writeSecureStoreFile(file, encoded) {
  const dir = dirname(file)
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(tmp, encoded, { encoding: "utf8", mode: 0o600 })
    renameSync(tmp, file)
  } catch (e) {
    try {
      unlinkSync(tmp)
    } catch {
    }
    const detail = e?.code ?? e?.status ?? "unknown"
    throw writeBackError(`写回小艺Work 凭据失败：安全存储文件写入被系统拒绝（${detail}）。${REIMPORT_HINT}`, e)
  }
}

export function writeBusinessCredential(entry, options = {}) {
  const credential = String(entry?.credential ?? "").trim()
  const uid = String(entry?.uid ?? "").trim()
  const validTimeSec = Number(entry?.validTimeSec)
  const createdAtRaw = Number(entry?.createdAt)
  const platform = platformOf(options)

  if (!credential || !uid) {
    throw writeBackError("拒绝写回小艺Work 凭据：缺少凭据或 uid（插件内部错误）")
  }
  if (!Number.isFinite(validTimeSec) || validTimeSec <= 0) {
    throw writeBackError("拒绝写回小艺Work 凭据：有效期不是正数（插件内部错误）")
  }

  let current
  try {
    current = readBusinessCredential({ ...options, fresh: true })
  } catch (e) {
    throw writeBackError(
      `写回小艺Work 凭据前读不到当前凭据（${briefReason(e)}），为避免覆盖别的账号已放弃写回。${REIMPORT_HINT}`,
      e,
    )
  }
  if (current && current.uid && current.uid !== uid) {
    throw writeBackError(
      `拒绝写回小艺Work 凭据：本机存储里的凭据属于另一个账号，插件不会跨账号覆盖。请打开小艺Work 重新登录后再导入。`,
    )
  }

  const envelope = businessCredentialEnvelope({
    credential,
    uid,
    createdAt: Number.isFinite(createdAtRaw) && createdAtRaw > 0 ? createdAtRaw : Date.now(),
    validTimeSec: Math.floor(validTimeSec),
  })
  const plaintext = JSON.stringify(envelope)

  if (platform === "win32") {
    let encoded
    try {
      encoded = encryptV10(plaintext, aesKey(options)).toString("base64")
    } catch (e) {
      throw writeBackError(`写回小艺Work 凭据失败：加密密钥不可用（${briefReason(e)}）。${REIMPORT_HINT}`, e)
    }

    try {
      execFileSync(
        "reg",
        ["add", BUSINESS_CREDENTIAL_KEY_PATH, "/v", VALUE_DEFAULT, "/t", "REG_SZ", "/d", encoded, "/f"],
        { encoding: "utf8", timeout: 10_000, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] },
      )
    } catch (e) {
      const detail = e?.status ?? e?.code ?? "unknown"
      throw writeBackError(`写回小艺Work 凭据失败：注册表写入被系统拒绝（${detail}）。${REIMPORT_HINT}`, e)
    }
    invalidateKeychain()
  } else {
    let encoded
    try {
      const key = primaryKeyForWrite(platform, options)
      const sealed = platform === "darwin" ? encryptV10Cbc(plaintext, key.key16) : encryptV11Cbc(plaintext, key.key16)
      encoded = sealed.toString("base64")
    } catch (e) {
      throw writeBackError(`写回小艺Work 凭据失败：加密密钥不可用（${briefReason(e)}）。${REIMPORT_HINT}`, e)
    }
    const dataDir =
      options.dataDir ??
      userDataDir({ platform, home: options.home, env: options.env })
    const file = secureStoreFilePath(dataDir, SERVICE_BUSINESS_CREDENTIAL, "default")
    writeSecureStoreFile(file, encoded)
  }

  let readBack = null
  try {
    readBack = readBusinessCredential(options)
  } catch (e) {
    throw writeBackError(
      `写回小艺Work 凭据后回读失败（${briefReason(e)}），凭据没有被确认生效。${REIMPORT_HINT}`,
      e,
    )
  }
  if (!readBack || readBack.credential !== credential) {
    throw writeBackError(`写回小艺Work 凭据后回读校验不一致（写入未生效）。${REIMPORT_HINT}`)
  }

  return { written: true }
}

export function readAuthSession(options = {}) {
  const payload = readServicePayload(SERVICE_AUTH_SESSION, VALUE_DEFAULT, "default", options)
  if (!payload || typeof payload !== "object") return null
  const user = payload.user && typeof payload.user === "object" ? payload.user : {}
  return {
    refreshToken: String(payload.refreshToken ?? "").trim(),
    user: {
      uid: String(user.uid ?? "").trim(),
      displayName: String(user.displayName ?? user.nickname ?? "").trim(),
      nickname: String(user.nickname ?? "").trim(),
    },
  }
}


export function parseIoregUuid(text) {
  const raw = String(text ?? "")
  const marker = "IOPlatformUUID"
  const at = raw.indexOf(marker)
  if (at < 0) return ""
  const line = raw.slice(at + marker.length).split("\n")[0]
  return line.replace(/=|\s+|"/gi, "").toLowerCase()
}

export function parseMachineIdText(text) {
  return String(text ?? "")
    .replace(/\r+|\n+|\s+/gi, "")
    .toLowerCase()
}

export function hashMachineId(raw) {
  const text = parseMachineIdText(raw)
  return text ? createHash("sha256").update(text).digest("hex") : ""
}

export function linuxMachineIdPaths(env = process.env) {
  const paths = ["/var/lib/dbus/machine-id", "/etc/machine-id"]
  const runtime = String(env?.XDG_RUNTIME_DIR ?? "").trim()
  if (runtime) paths.push(join(runtime, "dbus", "machine-id"))
  return paths
}

function readLinuxMachineId(options = {}) {
  const env = envOf(options)
  const readFile = options.readFile ?? ((file) => readFileSync(file, "utf8"))
  for (const file of linuxMachineIdPaths(env)) {
    try {
      const text = parseMachineIdText(readFile(file, "utf8"))
      if (text) return text
    } catch {
    }
  }
  return parseMachineIdText(typeof options.hostname === "function" ? options.hostname() : hostname())
}

let cachedMachineId = null

export function machineDeviceId(options = {}) {
  if (cachedMachineId) return cachedMachineId
  const platform = platformOf(options)
  const cacheKey = `machine-id:${platform}`
  const cachedFailure = negativeHit(cacheKey)
  if (cachedFailure) throw cachedFailure

  try {
    let raw = ""
    if (platform === "win32") {
      raw = regQuery(MACHINE_GUID_KEY, "MachineGuid") ?? ""
    } else if (platform === "darwin") {
      let out = ""
      try {
        out = String(
          execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
            encoding: "utf8",
            timeout: 10_000,
            stdio: ["ignore", "pipe", "pipe"],
          }),
        )
      } catch (e) {
        throw clientError(SESSION_EXPIRED, "读不到本机 IOPlatformUUID（ioreg 失败），算不出设备标识 —— 请重新导入一次", e)
      }
      raw = parseIoregUuid(out)
    } else {
      raw = readLinuxMachineId(options)
    }
    if (!raw) {
      throw clientError(
        SIGN_IN_REQUIRED,
        "读不到本机设备标识（Windows MachineGuid / macOS IOPlatformUUID / Linux machine-id），算不出 x-device-id —— 请确认系统正常后重新导入",
      )
    }
    cachedMachineId = hashMachineId(raw)
    negativeClear(cacheKey)
    return cachedMachineId
  } catch (e) {
    throw negativeFail(cacheKey, e)
  }
}

const PHONE_TYPE_MISS_TTL_MS = 60_000
let cachedPhoneType = null
let cachedPhoneTypeAt = 0

export function phoneTypeOf(systemProductName) {
  const raw = String(systemProductName ?? "").trim()
  if (!raw) return ""
  return createHash("sha256").update(raw).digest("hex").slice(0, 32)
}

export function marketPhoneType() {
  if (cachedPhoneType) return cachedPhoneType
  const now = Date.now()
  if (cachedPhoneType === "" && now - cachedPhoneTypeAt < PHONE_TYPE_MISS_TTL_MS) return ""
  let raw = ""
  try {
    raw = regQuery(SYSTEM_INFORMATION_KEY, "SystemProductName") ?? ""
  } catch {
    raw = ""
  }
  cachedPhoneType = phoneTypeOf(raw)
  cachedPhoneTypeAt = now
  return cachedPhoneType
}

function composeDeviceId(machine, uid) {
  const prefix = String(machine ?? "").trim().toLowerCase()
  const id = String(uid ?? "").trim()
  return id ? `${prefix}_${id}` : prefix
}

export function deviceIdFor(uid, machine = machineDeviceId()) {
  return composeDeviceId(machine, uid)
}

export function maskedAccountId(uid) {
  const tail = String(uid ?? "").trim().slice(-4)
  return tail ? `小艺Work ${tail}` : "小艺Work"
}

function maskRawPhone(text) {
  const digits = text.replace(/[\s\-()+]/g, "")
  if (!/^\d{7,}$/.test(digits)) return text
  return `${digits.slice(0, 3)}${"*".repeat(Math.max(digits.length - 5, 0))}${digits.slice(-2)}`
}

function maskRawEmail(text) {
  const at = text.indexOf("@")
  if (at <= 0 || /\s/.test(text)) return text
  const local = text.slice(0, at)
  const domain = text.slice(at + 1)
  if (!local || !/^[^\s@]+\.[^\s@]{2,}$/.test(domain)) return text
  return `${local.slice(0, 2)}****@${domain}`
}

function safeAccountName(value) {
  const text = String(value ?? "").trim()
  if (!text) return ""
  return maskRawEmail(maskRawPhone(text)).slice(0, 64)
}

export function accountNameOf(session, uid) {
  const user = session?.user && typeof session.user === "object" ? session.user : {}
  const candidates = [user.displayName, user.nickname, session?.displayName, session?.nickname]
  for (const candidate of candidates) {
    const name = safeAccountName(candidate)
    if (name) return name
  }
  return maskedAccountId(uid)
}

export function toAccount({ entry, session, deviceId }) {
  const credential = String(entry?.credential ?? "").trim()
  if (!credential) throw clientError(SIGN_IN_REQUIRED, NO_CLIENT_MESSAGE)

  const entryUid = String(entry?.uid ?? "").trim()
  const sessionUid = String(session?.uid ?? session?.user?.uid ?? "").trim()
  if (entryUid && sessionUid && entryUid !== sessionUid) {
    throw clientError(
      SESSION_EXPIRED,
      "小艺Work 客户端正在切换账号（本机凭据与登录会话不是同一个账号），请稍后重试导入",
    )
  }
  const uid = entryUid || sessionUid
  if (!uid) throw clientError(SESSION_EXPIRED, "小艺Work 的登录态里没有 uid —— 请打开客户端重新登录一次")

  const refresh = String(session?.refreshToken ?? "").trim()
  if (!refresh) {
    throw clientError(SESSION_EXPIRED, "小艺Work 的登录会话里没有 refreshToken，导入后无法续期 —— 请打开客户端重新登录一次")
  }

  const device = String(deviceId ?? "").trim()
  if (!device) throw clientError(SIGN_IN_REQUIRED, "算不出设备标识（机器 ID），无法导入小艺Work 的登录态")

  const hasWindow = Number.isFinite(entry?.validTimeSec) && entry.validTimeSec > 0 &&
    Number.isFinite(entry?.createdAt) && entry.createdAt > 0
  const expires = credentialExpiryMs(entry?.validTimeSec, entry?.createdAt)
  // 缺时间窗时 expires=0 不能被当成"未过期"放行：refreshAccount 随后必然
  // 判 expired，用户会在导入成功后再失败一次。直接给出可行动提示。
  if (!hasWindow || expires <= 0) {
    throw clientError(SESSION_EXPIRED, "本机登录态缺少凭据有效期（validTimeSec/createdAt），请打开小艺Work 重新登录后再导入")
  }
  if (expires <= Date.now()) throw clientError(SESSION_EXPIRED, EXPIRED_MESSAGE)

  return {
    access: credential,
    refresh,
    expires,
    uid,
    accountId: accountNameOf(session, uid),
    metadata: {
      deviceId: device,
      credentialCreatedAt: Number(entry?.createdAt) || 0,
      gateway: API_BASE,
    },
  }
}

export const READERS = Object.freeze({ readBusinessCredential, readAuthSession, deviceIdFor })

export async function importLocalAccount(readers = {}) {
  const read = { ...READERS, ...readers }
  try {
    const entry = await read.readBusinessCredential()
    if (!entry) throw clientError(SIGN_IN_REQUIRED, NO_CLIENT_MESSAGE)

    const session = await read.readAuthSession()
    if (!session || !session.refreshToken) {
      throw clientError(SESSION_EXPIRED, "小艺Work 只有业务凭据、没有可续期的登录会话 —— 请打开客户端重新登录一次")
    }

    const deviceId = await read.deviceIdFor(entry.uid || session.user?.uid)
    return toAccount({ entry, session, deviceId })
  } catch (e) {
    throw normalizeError(e)
  }
}

export const _test = Object.freeze({
  decryptV10,
  encryptV10,
  decryptV10Cbc,
  decryptV11Cbc,
  decryptV11Gcm,
  encryptV10Cbc,
  encryptV11Cbc,
  deriveMacKey,
  deriveLinuxKey,
  parseEnvelope,
  businessCredentialEnvelope,
  composeDeviceId,
  maskedAccountId,
  accountNameOf,
  phoneTypeOf,
  toAccount,
  normalizeError,
  userDataDirs,
  userDataDir,
  secureStoreFilePath,
  readServicePayload,
  decryptSafeStorage,
  parseKeychainDump,
  parseIoregUuid,
  parseMachineIdText,
  hashMachineId,
  linuxMachineIdPaths,
  readLinuxMachineId,
  macKeychainLookups,
  keyringAppNames,
  keyringMissingMessage,
  decryptFailedMessage,
  aesKey,
  negativeCache: Object.freeze({
    clear: clearNegativeCaches,
    setClock(clock) {
      negativeCacheNow = typeof clock === "function" ? clock : () => Date.now()
    },
  }),
})