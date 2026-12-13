import test from "node:test"
import assert from "node:assert/strict"
import { createCipheriv, createHash, randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  _test,
  businessCredentialEnvelope,
  deviceIdFor,
  encryptV10,
  importLocalAccount,
  machineDeviceId,
  phoneTypeOf,
  writeBusinessCredential,
} from "../src/client-store.mjs"
import {
  _test as desktopTest,
  createBusinessCredential,
  fetchBilling,
  fetchPointLedger,
  fetchRemoteModels,
  refreshAccessToken,
} from "../src/desktop-api.mjs"
import { API_BASE } from "../src/config.mjs"

const UID = "20080000000005621"
const MACHINE = "e783ac52d1aa00b1c2d3e4f506172839aabbccddeeff00112233445566778899"
const CREDENTIAL = "fake-business-credential-for-tests-only"
const REFRESH = "fake-refresh-token-for-tests-only"

function sealV10(plaintext, key) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, nonce)
  const sealed = Buffer.concat([cipher.update(Buffer.from(plaintext, "utf8")), cipher.final()])
  return Buffer.concat([Buffer.from("v10", "ascii"), nonce, sealed, cipher.getAuthTag()])
}

function envelopeOf(service, account, payload) {
  return JSON.stringify({ s: service, a: account, v: JSON.stringify(payload) })
}

function sessionFixture() {
  return {
    refreshToken: REFRESH,
    user: { uid: UID, displayName: "tester", nickname: "" },
  }
}

function entryFixture(overrides = {}) {
  return {
    credential: CREDENTIAL,
    uid: UID,
    createdAt: Date.now() - 60_000,
    validTimeSec: Math.floor((Date.now() + 7 * 86_400_000) / 1000),
    ...overrides,
  }
}

function stubReaders(entry, session, deviceId = `${MACHINE}_${UID}`) {
  return {
    readBusinessCredential: () => entry,
    readAuthSession: () => session,
    deviceIdFor: () => deviceId,
  }
}


test("v10 密文能用测试密钥解回来（v10 || nonce || ct || tag）", () => {
  const key = randomBytes(32)
  const plaintext = envelopeOf("auth-session", "default", { refreshToken: REFRESH })
  const blob = sealV10(plaintext, key)
  assert.equal(_test.decryptV10(blob, key), plaintext)
})

test("错的 key / 被改过的密文都会抛错（GCM tag 校验），不会给出乱码", () => {
  const key = randomBytes(32)
  const blob = sealV10("payload", key)
  assert.throws(() => _test.decryptV10(blob, randomBytes(32)))

  const tampered = Buffer.from(blob)
  tampered[tampered.length - 20] ^= 0xff
  assert.throws(() => _test.decryptV10(tampered, key))
})

test("App-Bound 加密（v11/v20）明确报错，未知版本也报错", () => {
  const key = randomBytes(32)
  assert.throws(() => _test.decryptV10(Buffer.from("v11" + "x".repeat(40)), key), /App-Bound/)
  assert.throws(() => _test.decryptV10(Buffer.from("v20" + "x".repeat(40)), key), /App-Bound/)
  assert.throws(() => _test.decryptV10(Buffer.from("zzz" + "x".repeat(40)), key), /safeStorage/)
  assert.throws(() => _test.decryptV10(Buffer.from("v10"), key), /太短/)
})


test("v10 CBC（macOS 固定 IV）往返一致，密文里不带 IV", () => {
  const key = Buffer.alloc(16, 9)
  const plaintext = envelopeOf("business-credential", "default", {
    credential: "bc-fixture",
    uid: "uid-fixture",
    createdAt: 1_700_000_000_000,
    validTimeSec: 1_700_600_000,
  })
  const blob = _test.encryptV10Cbc(plaintext, key)

  assert.equal(blob.subarray(0, 3).toString(), "v10")
  assert.equal((blob.length - 3) % 16, 0, "v10 之后是整块 CBC 密文")
  assert.equal(_test.decryptV10Cbc(blob, key), plaintext)
  assert.equal(_test.decryptV10Cbc(blob, key, { ivMode: "fixed" }), plaintext)

  for (let i = 1; i <= 8; i += 1) {
    assert.throws(() => _test.decryptV10Cbc(blob, Buffer.alloc(16, i)))
  }
  assert.throws(() => _test.decryptV10Cbc(Buffer.concat([Buffer.from("v10"), Buffer.alloc(15)]), key), /长度/)
})

test("v10 CBC 也支持旧式前置 IV 布局（ivMode: prefixed）", () => {
  const key = randomBytes(16)
  const iv = randomBytes(16)
  const plaintext = envelopeOf("auth-session", "default", { refreshToken: REFRESH })
  const cipher = createCipheriv("aes-128-cbc", key, iv)
  const sealed = Buffer.concat([cipher.update(Buffer.from(plaintext, "utf8")), cipher.final()])
  const blob = Buffer.concat([Buffer.from("v10", "ascii"), iv, sealed])

  assert.equal(_test.decryptV10Cbc(blob, key, { ivMode: "prefixed" }), plaintext)
})

test("v11 CBC（Electron 44 的 Linux 真实格式）往返一致", () => {
  const key = randomBytes(16)
  const plaintext = envelopeOf("business-credential", "default", entryFixture())
  const blob = _test.encryptV11Cbc(plaintext, key)

  assert.equal(blob.subarray(0, 3).toString(), "v11")
  assert.equal((blob.length - 3) % 16, 0)
  assert.equal(_test.decryptV11Cbc(blob, key), plaintext)
  let wrong = null
  try {
    wrong = _test.decryptV11Cbc(blob, randomBytes(16))
  } catch {
    wrong = null
  }
  assert.notEqual(wrong, plaintext)
})

test("v11 AES-256-GCM 往返一致；篡改 tag 会抛错（跨版本兜底布局）", () => {
  const key = randomBytes(32)
  const nonce = randomBytes(12)
  const plaintext = envelopeOf("auth-session", "default", { refreshToken: REFRESH })
  const cipher = createCipheriv("aes-256-gcm", key, nonce)
  const sealed = Buffer.concat([cipher.update(Buffer.from(plaintext, "utf8")), cipher.final()])
  const blob = Buffer.concat([Buffer.from("v11", "ascii"), nonce, sealed, cipher.getAuthTag()])

  assert.equal(_test.decryptV11Gcm(blob, key), plaintext)

  const tampered = Buffer.from(blob)
  tampered[tampered.length - 1] ^= 0xff
  assert.throws(() => _test.decryptV11Gcm(tampered, key))
})

test("decryptSafeStorage：按平台前缀分派；未知版本 / 非 base64 都是中文错误", () => {
  const plaintext = envelopeOf("business-credential", "default", entryFixture())

  const macPassword = randomBytes(16).toString("base64")
  const macKey16 = _test.deriveMacKey(macPassword)
  const macBlob = _test.encryptV10Cbc(plaintext, macKey16).toString("base64")
  const macCandidate = {
    platform: "darwin",
    key16: macKey16,
    key32: _test.deriveMacKey(macPassword, 32),
  }
  assert.equal(_test.decryptSafeStorage(macBlob, { platform: "darwin", keyCandidate: macCandidate }), plaintext)

  const linuxPassword = randomBytes(16).toString("base64")
  const linuxKey16 = _test.deriveLinuxKey(linuxPassword)
  const linuxBlob = _test.encryptV11Cbc(plaintext, linuxKey16).toString("base64")
  assert.equal(
    _test.decryptSafeStorage(linuxBlob, {
      platform: "linux",
      keyCandidate: {
        platform: "linux",
        key16: linuxKey16,
        key32: _test.deriveLinuxKey(linuxPassword, 32),
      },
    }),
    plaintext,
  )

  const basicTextBlob = _test.encryptV10Cbc(plaintext, _test.deriveLinuxKey("peanuts")).toString("base64")
  assert.equal(_test.decryptSafeStorage(basicTextBlob, { platform: "linux" }), plaintext)

  const gcmKey32 = _test.deriveLinuxKey(linuxPassword, 32)
  const nonce = randomBytes(12)
  const gcmCipher = createCipheriv("aes-256-gcm", gcmKey32, nonce)
  const gcmSealed = Buffer.concat([gcmCipher.update(Buffer.from(plaintext, "utf8")), gcmCipher.final()])
  const gcmBlob = Buffer.concat([Buffer.from("v11"), nonce, gcmSealed, gcmCipher.getAuthTag()]).toString("base64")
  assert.equal(
    _test.decryptSafeStorage(gcmBlob, {
      platform: "linux",
      keyCandidate: {
        platform: "linux",
        key16: linuxKey16,
        key32: gcmKey32,
      },
    }),
    plaintext,
  )

  assert.throws(
    () => _test.decryptSafeStorage(Buffer.from("v99nope").toString("base64"), { platform: "darwin" }),
    /不认识/,
  )
  assert.throws(() => _test.decryptSafeStorage("   ", { platform: "linux" }), /空的/)
  assert.throws(() => _test.decryptSafeStorage("not base64!!", { platform: "darwin" }), /base64/)
})

test("PBKDF2 参数与 Chromium 的已知答案一致（macOS 1003 轮 / Linux 1 轮）", () => {
  assert.equal(_test.deriveLinuxKey("peanuts").toString("hex"), "fd621fe5a2b402539dfa147ca9272778")
  assert.equal(_test.deriveLinuxKey("").toString("hex"), "d0d0ec9c7d77d43ac54187fa4818d17f")
  assert.equal(_test.deriveLinuxKey("zxqfb").toString("hex"), "b756307474b00da355f773f02f861ae4")

  assert.equal(_test.deriveMacKey("password").length, 16)
  assert.equal(_test.deriveMacKey("password", 32).length, 32)
  assert.deepEqual(_test.deriveMacKey("password"), _test.deriveMacKey("password"))
  assert.notDeepEqual(_test.deriveMacKey("password"), _test.deriveMacKey("Password"))
})

test("Keychain / libsecret 查询名按 Electron 44 规则生成", () => {
  assert.deepEqual(_test.macKeychainLookups("xiaoyiwork"), [
    { service: "xiaoyiwork Safe Storage", account: "xiaoyiwork Key" },
    { service: "xiaoyiwork Safe Storage", account: "xiaoyiwork" },
    { service: "xiaoyiwork Safe Storage", account: "xiaoyiwork App Store Key" },
  ])
  assert.ok(_test.keyringAppNames().includes("xiaoyiwork"))
  assert.ok(_test.keyringAppNames().includes("Electron"))
})


test("userDataDirs：Windows / macOS / Linux 的候选目录（不碰 fs，全部用注入值）", () => {
  const win = _test.userDataDirs({
    platform: "win32",
    home: "H",
    env: { APPDATA: "A" },
  })
  assert.deepEqual(win, [join("A", "xiaoyiWork"), join("A", "xiaoyiwork"), join("A", "claw-desktop")])

  const winNoEnv = _test.userDataDirs({ platform: "win32", home: "H", env: {} })
  assert.deepEqual(winNoEnv, [
    join("H", "AppData", "Roaming", "xiaoyiWork"),
    join("H", "AppData", "Roaming", "xiaoyiwork"),
    join("H", "AppData", "Roaming", "claw-desktop"),
  ])

  const mac = _test.userDataDirs({ platform: "darwin", home: "H", env: {} })
  assert.deepEqual(mac, [
    join("H", "Library", "Application Support", "xiaoyiWork"),
    join("H", "Library", "Application Support", "xiaoyiwork"),
    join("H", "Library", "Application Support", "claw-desktop"),
  ])

  const linuxXdg = _test.userDataDirs({ platform: "linux", home: "H", env: { XDG_CONFIG_HOME: "X" } })
  assert.deepEqual(linuxXdg, [join("X", "xiaoyiWork"), join("X", "xiaoyiwork"), join("X", "claw-desktop")])

  const linuxDefault = _test.userDataDirs({ platform: "linux", home: "H", env: {} })
  assert.deepEqual(linuxDefault, [
    join("H", ".config", "xiaoyiWork"),
    join("H", ".config", "xiaoyiwork"),
    join("H", ".config", "claw-desktop"),
  ])
})

test("secureStoreFilePath = <dataDir>/secure-store/<service>/<base64url(account)>.json", () => {
  const dataDir = join("D", "data")
  assert.equal(
    _test.secureStoreFilePath(dataDir, "business-credential", "default"),
    join(dataDir, "secure-store", "business-credential", "ZGVmYXVsdA.json"),
  )
})

test("parseKeychainDump：reg query /s 输出 → 归一后的键路径 + 值名", () => {
  const dump = [
    "HKEY_CURRENT_USER\\Software\\ClawDesktop\\keychain",
    "HKEY_CURRENT_USER\\Software\\ClawDesktop\\keychain\\business-credential",
    "    ZGVmYXVsdA    REG_SZ    djEwYWJj",
    "",
    "HKEY_CURRENT_USER\\Software\\ClawDesktop\\keychain\\auth-session",
    "    ZGVmYXVsdA    REG_SZ    djEwZGVm",
    "",
  ].join("\r\n")

  const values = _test.parseKeychainDump(dump)
  assert.equal(values.size, 2)
  assert.equal(
    values.get("hkey_current_user\\software\\clawdesktop\\keychain\\business-credential\u0000ZGVmYXVsdA"),
    "djEwYWJj",
  )
  assert.equal(
    values.get("hkey_current_user\\software\\clawdesktop\\keychain\\auth-session\u0000ZGVmYXVsdA"),
    "djEwZGVm",
  )
  assert.equal(_test.parseKeychainDump("HKEY_CURRENT_USER\\Software\\ClawDesktop\\keychain\r\n").size, 0)
})

test("非 Windows 文件存储：读 secure-store 文件，经注入的解密器还原信封", (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "xyw-client-store-"))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))

  const entry = entryFixture()
  const envelope = businessCredentialEnvelope(entry)
  const cipherB64 = Buffer.from("fake-ciphertext-for-tests").toString("base64")
  const file = _test.secureStoreFilePath(dataDir, "business-credential", "default")
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${cipherB64}\n`, "utf8")

  const seen = []
  const payload = _test.readServicePayload("business-credential", "ZGVmYXVsdA", "default", {
    platform: "darwin",
    dataDir,
    decrypt: (encoded) => {
      seen.push(encoded)
      return JSON.stringify(envelope)
    },
  })

  assert.deepEqual(seen, [cipherB64], "读文件后先 trim，再交给解密器")
  assert.deepEqual(payload, JSON.parse(envelope.v))
  assert.equal(payload.credential, entry.credential)

  assert.equal(
    _test.readServicePayload("auth-session", "ZGVmYXVsdA", "default", {
      platform: "linux",
      dataDir,
      decrypt: () => {
        throw new Error("不该调用解密器")
      },
    }),
    null,
  )
})

test("非 Windows 文件存储：解密器抛错时归一成 session_expired，并保留 cause", (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "xyw-client-store-"))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))

  const file = _test.secureStoreFilePath(dataDir, "auth-session", "default")
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, Buffer.from("whatever").toString("base64"), "utf8")

  const boom = new Error("keyring 锁着")
  assert.throws(
    () =>
      _test.readServicePayload("auth-session", "ZGVmYXVsdA", "default", {
        platform: "linux",
        dataDir,
        decrypt: () => {
          throw boom
        },
      }),
    (err) => {
      assert.equal(err.code, "session_expired")
      assert.equal(err.status, 401)
      assert.equal(err.cause, boom)
      assert.match(err.message, /auth-session/)
      return true
    },
  )
})


test("parseIoregUuid：多行 ioreg 输出取 IOPlatformUUID，去引号/等号/空白并小写", () => {
  const out = [
    "+-o Root  <class IORegistryEntry, id 0x100000100, retain 24>",
    '    "IOPlatformUUID" = "12345678-ABCD-EF01-2345-6789ABCDEF01"',
    '    "IOPlatformSerialNumber" = "ABC123"',
  ].join("\n")

  assert.equal(_test.parseIoregUuid(out), "12345678-abcd-ef01-2345-6789abcdef01")
  assert.equal(_test.parseIoregUuid("no uuid in this output"), "")
})

test("parseMachineIdText / hashMachineId：machine-id 去空白转小写，sha256 是 64 位 hex", () => {
  assert.equal(_test.parseMachineIdText("  ABC-DEF \r\n"), "abc-def")
  assert.equal(_test.parseMachineIdText("a1b2\nc3d4\n"), "a1b2c3d4")

  const hash = _test.hashMachineId("  ABC-DEF \n")
  assert.equal(hash, createHash("sha256").update("abc-def").digest("hex"))
  assert.match(hash, /^[0-9a-f]{64}$/)
  assert.equal(_test.hashMachineId(""), "")
  assert.equal(_test.hashMachineId("   \r\n"), "")
})

test("linuxMachineIdPaths：dbus → /etc/machine-id → $XDG_RUNTIME_DIR/dbus/machine-id", () => {
  assert.deepEqual(_test.linuxMachineIdPaths({}), ["/var/lib/dbus/machine-id", "/etc/machine-id"])
  assert.deepEqual(_test.linuxMachineIdPaths({ XDG_RUNTIME_DIR: "/run/user/1000" }), [
    "/var/lib/dbus/machine-id",
    "/etc/machine-id",
    join("/run/user/1000", "dbus", "machine-id"),
  ])
})

test("readLinuxMachineId：按顺序读 machine-id，缺文件时继续，内容去空白转小写", () => {
  const seen = []
  const readFile = (file) => {
    seen.push(file)
    if (file === "/var/lib/dbus/machine-id") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
    if (file === "/etc/machine-id") return "  AABBCCDD \n"
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
  }
  assert.equal(_test.readLinuxMachineId({ env: {}, readFile }), "aabbccdd")
  assert.deepEqual(seen.slice(0, 2), ["/var/lib/dbus/machine-id", "/etc/machine-id"])
})


test("machineDeviceId：读不到机器号 → 30 秒负缓存，期间不再 spawn（注入读取器）", (t) => {
  const cache = _test.negativeCache
  cache.clear()
  let now = 5_000_000
  let calls = 0
  cache.setClock(() => now)
  t.after(() => {
    cache.setClock(null)
    cache.clear()
  })

  const options = {
    platform: "linux",
    env: {},
    readFile: () => {
      calls += 1
      return ""
    },
    hostname: () => {
      calls += 1
      return ""
    },
  }

  let firstError = null
  try {
    machineDeviceId(options)
  } catch (e) {
    firstError = e
  }
  assert.ok(firstError, "读不到机器号必须抛错")
  assert.equal(firstError.code, "sign_in_required")
  assert.equal(calls, 3, "两个 machine-id 路径 + hostname 各读一次")

  let secondError = null
  try {
    machineDeviceId(options)
  } catch (e) {
    secondError = e
  }
  assert.equal(secondError, firstError, "负缓存必须重抛同一份干净错误")
  assert.equal(calls, 3, "30 秒内不许重新 spawn")

  now += 30_001
  assert.throws(() => machineDeviceId(options))
  assert.equal(calls, 6, "负缓存 TTL 过后才允许重读")
})

test("aesKey：DPAPI 失败 → 30 秒负缓存，期间不再跑 PowerShell（注入 Local State + unprotect）", (t) => {
  const cache = _test.negativeCache
  cache.clear()
  let now = 7_000_000
  let attempts = 0
  cache.setClock(() => now)
  const dataDir = mkdtempSync(join(tmpdir(), "xyw-aes-"))
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true })
    cache.setClock(null)
    cache.clear()
  })

  const wrapped = Buffer.concat([Buffer.from("DPAPI"), Buffer.from("fake-wrapped-key")])
  writeFileSync(
    join(dataDir, "Local State"),
    JSON.stringify({ os_crypt: { encrypted_key: wrapped.toString("base64") } }),
    "utf8",
  )
  const unprotect = () => {
    attempts += 1
    throw new Error("DPAPI 解不开（测试）")
  }
  const options = { dataDir, unprotect }

  let firstError = null
  try {
    _test.aesKey(options)
  } catch (e) {
    firstError = e
  }
  assert.ok(firstError, "DPAPI 失败必须抛错")
  assert.equal(attempts, 1)
  assert.match(firstError.message, /本地|小艺Work/, "错误必须是归一后的干净中文文案")

  let secondError = null
  try {
    _test.aesKey(options)
  } catch (e) {
    secondError = e
  }
  assert.equal(secondError, firstError, "负缓存必须重抛同一份干净错误")
  assert.equal(attempts, 1, "30 秒内不许再跑 DPAPI")

  now += 30_001
  assert.throws(() => _test.aesKey(options))
  assert.equal(attempts, 2, "负缓存 TTL 过后才允许重试")
})

test("macOS Keychain：密钥读取失败 → 30 秒负缓存，期间不再枚举 security", (t) => {
  const cache = _test.negativeCache
  cache.clear()
  let now = 9_000_000
  let enumerations = 0
  cache.setClock(() => now)
  t.after(() => {
    cache.setClock(null)
    cache.clear()
  })

  const rightKey = _test.deriveMacKey("the-real-key")
  const plaintext = envelopeOf("business-credential", "default", entryFixture())
  const blob = _test.encryptV10Cbc(plaintext, rightKey).toString("base64")
  const secrets = () => {
    enumerations += 1
    return [{ password: "wrong-key", label: "injected" }]
  }

  let firstError = null
  try {
    _test.decryptSafeStorage(blob, { platform: "darwin", secrets })
  } catch (e) {
    firstError = e
  }
  assert.ok(firstError, "密钥不对必须抛错")
  assert.equal(enumerations, 1)

  let secondError = null
  try {
    _test.decryptSafeStorage(blob, { platform: "darwin", secrets })
  } catch (e) {
    secondError = e
  }
  assert.equal(secondError, firstError, "负缓存必须重抛同一份干净错误")
  assert.equal(enumerations, 1, "30 秒内不许重新枚举 keychain")

  now += 30_001
  assert.throws(() => _test.decryptSafeStorage(blob, { platform: "darwin", secrets }))
  assert.equal(enumerations, 2, "负缓存 TTL 过后才允许重试")
})

test("Linux libsecret：密钥读取失败 → 30 秒负缓存，期间不再枚举 secret-tool", (t) => {
  const cache = _test.negativeCache
  cache.clear()
  let now = 11_000_000
  let enumerations = 0
  cache.setClock(() => now)
  t.after(() => {
    cache.setClock(null)
    cache.clear()
  })

  const rightKey = _test.deriveLinuxKey("the-real-linux-key")
  const plaintext = envelopeOf("business-credential", "default", entryFixture())
  const blob = _test.encryptV11Cbc(plaintext, rightKey).toString("base64")
  const secrets = () => {
    enumerations += 1
    return [{ password: "wrong-linux-key", label: "injected" }]
  }

  let firstError = null
  try {
    _test.decryptSafeStorage(blob, { platform: "linux", secrets })
  } catch (e) {
    firstError = e
  }
  assert.ok(firstError, "密钥不对必须抛错")
  assert.equal(enumerations, 1)

  let secondError = null
  try {
    _test.decryptSafeStorage(blob, { platform: "linux", secrets })
  } catch (e) {
    secondError = e
  }
  assert.equal(secondError, firstError, "负缓存必须重抛同一份干净错误")
  assert.equal(enumerations, 1, "30 秒内不许重新枚举 keyring")

  now += 30_001
  assert.throws(() => _test.decryptSafeStorage(blob, { platform: "linux", secrets }))
  assert.equal(enumerations, 2, "负缓存 TTL 过后才允许重试")
})


test("encryptV10 → decryptV10 往返一致，格式是 v10 | nonce(12) | ct | tag(16)", () => {
  const key = randomBytes(32)
  const plaintext = envelopeOf("business-credential", "default", entryFixture())
  const blob = encryptV10(plaintext, key)

  assert.equal(blob.subarray(0, 3).toString(), "v10")
  assert.ok(blob.length > 3 + 12 + 16, "密文里应含 nonce 与 tag")
  assert.equal(_test.decryptV10(blob, key), plaintext)

  const again = encryptV10(plaintext, key)
  assert.notEqual(again.toString("base64"), blob.toString("base64"))
  assert.equal(_test.decryptV10(again, key), plaintext)
})

test("business-credential 信封 = {s,a,v}，v 是四字段 payload 的 JSON 字符串", () => {
  const entry = entryFixture()
  const envelope = businessCredentialEnvelope(entry)

  assert.deepEqual(Object.keys(envelope).sort(), ["a", "s", "v"])
  assert.equal(envelope.s, "business-credential")
  assert.equal(envelope.a, "default")
  assert.equal(typeof envelope.v, "string")
  assert.deepEqual(JSON.parse(envelope.v), {
    credential: entry.credential,
    uid: entry.uid,
    createdAt: entry.createdAt,
    validTimeSec: entry.validTimeSec,
  })

  const key = randomBytes(32)
  const blob = encryptV10(JSON.stringify(envelope), key)
  const payload = _test.parseEnvelope(_test.decryptV10(blob, key), {
    service: "business-credential",
    account: "default",
  })
  assert.deepEqual(payload, JSON.parse(envelope.v))
})

test("非 Windows 写回：原子写 secure-store 文件 + 回读校验（注入 key/decrypt，不碰 keyring）", (t) => {
  const base = mkdtempSync(join(tmpdir(), "xyw-client-write-"))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const entry = entryFixture()

  const linuxDir = join(base, "linux")
  const linuxPassword = "test-linux-keyring-password"
  const linuxKey16 = _test.deriveLinuxKey(linuxPassword)
  const linuxCandidate = {
    platform: "linux",
    key16: linuxKey16,
    key32: _test.deriveLinuxKey(linuxPassword, 32),
  }
  const linuxDecrypt = (encoded) => _test.decryptV11Cbc(Buffer.from(encoded, "base64"), linuxKey16)

  assert.deepEqual(
    writeBusinessCredential(entry, {
      platform: "linux",
      dataDir: linuxDir,
      keyCandidate: linuxCandidate,
      decrypt: linuxDecrypt,
    }),
    { written: true },
  )

  const linuxFile = _test.secureStoreFilePath(linuxDir, "business-credential", "default")
  const linuxBlob = Buffer.from(readFileSync(linuxFile, "utf8"), "base64")
  assert.equal(linuxBlob.subarray(0, 3).toString(), "v11")
  const linuxEnvelope = JSON.parse(linuxDecrypt(linuxBlob.toString("base64")))
  assert.equal(linuxEnvelope.s, "business-credential")
  assert.equal(linuxEnvelope.a, "default")
  assert.equal(JSON.parse(linuxEnvelope.v).credential, entry.credential)

  assert.throws(
    () =>
      writeBusinessCredential(
        { ...entry, uid: "20080000000009999" },
        {
          platform: "linux",
          dataDir: linuxDir,
          keyCandidate: linuxCandidate,
          decrypt: linuxDecrypt,
        },
      ),
    (err) => {
      assert.equal(err.code, "internal_error")
      assert.match(err.message, /另一个账号/)
      return true
    },
  )

  const macDir = join(base, "mac")
  const macPassword = "test-mac-keychain-password"
  const macKey16 = _test.deriveMacKey(macPassword)
  const macCandidate = {
    platform: "darwin",
    key16: macKey16,
    key32: _test.deriveMacKey(macPassword, 32),
  }
  const macDecrypt = (encoded) => _test.decryptV10Cbc(Buffer.from(encoded, "base64"), macKey16)

  assert.deepEqual(
    writeBusinessCredential(entry, {
      platform: "darwin",
      dataDir: macDir,
      keyCandidate: macCandidate,
      decrypt: macDecrypt,
    }),
    { written: true },
  )
  const macFile = _test.secureStoreFilePath(macDir, "business-credential", "default")
  const macBlob = Buffer.from(readFileSync(macFile, "utf8"), "base64")
  assert.equal(macBlob.subarray(0, 3).toString(), "v10")
  assert.equal(JSON.parse(macDecrypt(macBlob.toString("base64"))).s, "business-credential")
})

test("writeBusinessCredential：参数不合法直接拒绝，且 message 不含凭据", () => {
  const bad = [
    { credential: "", uid: UID, createdAt: Date.now(), validTimeSec: 2_000_000_000 },
    { credential: CREDENTIAL, uid: "", createdAt: Date.now(), validTimeSec: 2_000_000_000 },
    { credential: CREDENTIAL, uid: UID, createdAt: Date.now(), validTimeSec: 0 },
    { credential: CREDENTIAL, uid: UID, createdAt: Date.now(), validTimeSec: Number.NaN },
    { credential: CREDENTIAL, uid: UID, createdAt: Date.now() },
  ]

  for (const entry of bad) {
    assert.throws(
      () => writeBusinessCredential(entry),
      (err) => {
        assert.equal(err.code, "internal_error")
        assert.equal(err.status, 502)
        assert.equal(String(err.message).includes(CREDENTIAL), false)
        return true
      },
    )
  }
})


test("信封 {s,a,v}：v 是 JSON 字符串时解成对象，并校验 service/account", () => {
  const text = envelopeOf("business-credential", "default", entryFixture())
  const payload = _test.parseEnvelope(text, { service: "business-credential", account: "default" })
  assert.equal(payload.credential, CREDENTIAL)
  assert.equal(payload.uid, UID)
  assert.ok(payload.validTimeSec > 0)
})

test("信封的 s / a 对不上就丢（防止把别的服务的密文当凭据）", () => {
  const text = envelopeOf("auth-session", "default", { refreshToken: REFRESH })
  assert.throws(() => _test.parseEnvelope(text, { service: "business-credential", account: "default" }), /服务名/)
  assert.throws(() => _test.parseEnvelope(text, { service: "auth-session", account: "other" }), /账号名/)
  assert.throws(() => _test.parseEnvelope("not json", {}), /不是 JSON/)
})


test("deviceIdFor = 机器 sha256 前缀 + '_' + uid；uid 为空只给前缀", () => {
  assert.equal(deviceIdFor(UID, MACHINE), `${MACHINE}_${UID}`)
  assert.equal(deviceIdFor("", MACHINE), MACHINE)
  assert.equal(deviceIdFor(UID, MACHINE.toUpperCase()), `${MACHINE}_${UID}`)
  assert.equal(_test.composeDeviceId("ABC", " 42 "), "abc_42")
})

test("账号名打码：displayName → nickname → uid 尾号；未打码手机号兜底打星", () => {
  const label = _test.maskedAccountId(UID)
  assert.equal(label, "小艺Work 5621")
  assert.ok(!label.includes(UID))
  assert.equal(_test.maskedAccountId(""), "小艺Work")
  assert.equal(_test.accountNameOf(null, ""), "小艺Work")

  assert.equal(_test.accountNameOf({ user: { displayName: "178******97" } }, UID), "178******97")
  assert.equal(_test.accountNameOf({ user: { nickname: "tester" } }, UID), "tester")
  assert.equal(_test.accountNameOf({ displayName: "  tester  " }, UID), "tester")
  const raw = "17812345678"
  const masked = _test.accountNameOf({ user: { displayName: raw } }, UID)
  assert.equal(masked, "178******78")
  assert.equal(masked.includes(raw), false)

  const intl = _test.accountNameOf({ user: { displayName: "+86 178 1234 5678" } }, UID)
  assert.equal(/\d{7,}/.test(intl), false)

  const email = _test.accountNameOf({ user: { displayName: "someone@example.com" } }, UID)
  assert.equal(email, "so****@example.com")
  assert.equal(email.includes("someone@"), false)
})

test("toAccount：accountId 按 displayName → nickname → uid 尾号；其余字段语义不变", () => {
  const entry = entryFixture()
  const base = { entry, deviceId: `${MACHINE}_${UID}` }

  const account = _test.toAccount({
    ...base,
    session: {
      refreshToken: REFRESH,
      user: { uid: UID, displayName: "178******97", nickname: "nick" },
    },
  })
  assert.equal(account.accountId, "178******97")
  assert.equal(account.uid, UID)
  assert.equal(account.access, CREDENTIAL)
  assert.equal(account.refresh, REFRESH)
  assert.equal(account.expires, entry.validTimeSec * 1000)
  assert.equal(account.metadata.deviceId, `${MACHINE}_${UID}`)

  const byNickname = _test.toAccount({
    ...base,
    session: { refreshToken: REFRESH, user: { displayName: "  ", nickname: "nick" } },
  })
  assert.equal(byNickname.accountId, "nick")

  const byTail = _test.toAccount({
    ...base,
    session: { refreshToken: REFRESH, user: {} },
  })
  assert.equal(byTail.accountId, "小艺Work 5621")
})


test("导入映射：access=业务凭据，refresh=RT，expires=validTimeSec*1000，metadata 只放非 secret", async () => {
  const entry = entryFixture()
  const account = await importLocalAccount(stubReaders(entry, sessionFixture()))

  assert.equal(account.access, CREDENTIAL)
  assert.equal(account.refresh, REFRESH)
  assert.equal(account.expires, entry.validTimeSec * 1000)
  assert.equal(account.uid, UID)
  assert.equal(account.accountId, "tester")
  assert.equal(account.metadata.deviceId, `${MACHINE}_${UID}`)
  assert.equal(account.metadata.credentialCreatedAt, entry.createdAt)
  assert.equal(account.metadata.gateway, API_BASE)
  const dump = JSON.stringify(account.metadata)
  assert.ok(!dump.includes(CREDENTIAL))
  assert.ok(!dump.includes(REFRESH))
  assert.equal("accessToken" in account, false)
})

test("uid 缺失时回退到 session.user.uid；没有展示名时 accountId 用 uid 尾号", async () => {
  const account = await importLocalAccount(
    stubReaders(entryFixture({ uid: "" }), {
      ...sessionFixture(),
      user: { uid: UID, displayName: "", nickname: "" },
    }),
  )
  assert.equal(account.uid, UID)
  assert.equal(account.accountId, "小艺Work 5621")
})

test("没有登录态 → sign_in_required，message 告诉用户去登录小艺Work", async () => {
  await assert.rejects(
    () => importLocalAccount(stubReaders(null, null)),
    (err) => {
      assert.equal(err.code, "sign_in_required")
      assert.equal(err.status, 401)
      assert.match(err.message, /小艺Work/)
      assert.match(err.message, /登录/)
      return true
    },
  )
})

test("缺 refreshToken / 凭据已过期 → session_expired（导入后没法续期）", async () => {
  const expired = entryFixture({ validTimeSec: Math.floor((Date.now() - 60_000) / 1000) })
  const cases = [
    [stubReaders(entryFixture(), { ...sessionFixture(), refreshToken: "" }), /登录/],
    [stubReaders(entryFixture(), null), /登录/],
    [stubReaders(expired, sessionFixture()), /过期/],
  ]

  for (const [readers, expectedMessage] of cases) {
    await assert.rejects(
      () => importLocalAccount(readers),
      (err) => {
        assert.equal(err.code, "session_expired")
        assert.match(err.message, expectedMessage)
        return true
      },
    )
  }
})

test("本机登录态缺有效期字段 → 直接拒绝，不产生'导入成功但续期必失败'的假成功", async () => {
  for (const missing of [{ validTimeSec: 0 }, { createdAt: 0 }]) {
    await assert.rejects(
      () => importLocalAccount(stubReaders(entryFixture(missing), sessionFixture())),
      (err) => {
        assert.equal(err.code, "session_expired")
        assert.match(err.message, /有效期/)
        return true
      },
    )
  }
})

test("读取器抛未预期错误 → 归一成 sign_in_required，并保留 cause（不静默吞）", async () => {
  const boom = new Error("reg.exe 不见了")
  await assert.rejects(
    () =>
      importLocalAccount({
        readBusinessCredential: () => {
          throw boom
        },
        readAuthSession: () => sessionFixture(),
        deviceIdFor: () => `${MACHINE}_${UID}`,
      }),
    (err) => {
      assert.equal(err.code, "sign_in_required")
      assert.equal(err.cause, boom)
      assert.match(err.message, /reg\.exe 不见了/)
      return true
    },
  )
})

test("toAccount 缺设备号时不会偷偷去读注册表（明确报错）", () => {
  assert.throws(
    () => _test.toAccount({ entry: entryFixture(), session: sessionFixture(), deviceId: "" }),
    (err) => err.code === "sign_in_required",
  )
})


const PHONE_TYPE = createHash("sha256").update("83K9").digest("hex").slice(0, 32)

const TERMINAL_KEYS = [
  "agentId",
  "brand",
  "countryCode",
  "deviceType",
  "language",
  "locale",
  "manufacturer",
  "osType",
  "phoneType",
  "prdVer",
  "privacyOption",
  "sysVer",
  "ohosApiVersion",
]

function stubFetch(reply) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    const body = typeof reply === "function" ? reply(String(url)) : reply
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }
  return {
    calls,
    restore() {
      globalThis.fetch = real
    },
  }
}

test("phoneTypeOf = sha256hex(SystemProductName) 的前 32 位（原样哈希，不转小写）", () => {
  const expected = createHash("sha256").update("83K9").digest("hex").slice(0, 32)
  assert.equal(phoneTypeOf("83K9"), expected)
  assert.equal(phoneTypeOf("83K9").length, 32)
  assert.match(phoneTypeOf("83K9"), /^[0-9a-f]{32}$/)
  assert.notEqual(phoneTypeOf("83K9"), phoneTypeOf("83k9"))
  assert.equal(phoneTypeOf("  83K9  "), expected)
  for (const empty of ["", "   ", null, undefined]) assert.equal(phoneTypeOf(empty), "")
})

test("目录请求带 terminalInfo.phoneType（位置照抄客户端：osType 与 prdVer 之间）", async (t) => {
  const fetchStub = stubFetch({ contents: [] })
  const hooksBefore = desktopTest.hooks
  desktopTest.hooks = { marketPhoneType: () => PHONE_TYPE }
  t.after(() => {
    fetchStub.restore()
    desktopTest.hooks = hooksBefore
  })

  await fetchRemoteModels({ credential: CREDENTIAL, uid: UID, deviceId: MACHINE })

  assert.equal(fetchStub.calls.length, 1)
  const { url, init } = fetchStub.calls[0]
  assert.match(url, /\/user-ability-gallery\/v1\/agent\/user\/query$/)
  assert.equal(url.includes(CREDENTIAL), false, "凭据只进请求头，不进 URL")

  const body = JSON.parse(init.body)
  assert.deepEqual(Object.keys(body), ["type", "terminalInfo", "pagination"], "body 顶层顺序保持稳定")
  assert.equal(body.terminalInfo.phoneType, PHONE_TYPE)
  assert.equal(body.terminalInfo.agentId, "agent208b6760552b4fa0b395e5165d0d771e")
  assert.equal(body.terminalInfo.prdVer, "1.0.7.7")
  assert.deepEqual(Object.keys(body.terminalInfo), TERMINAL_KEYS)
  assert.equal(init.headers["x-prd-pkg-name"], "com.huawei.hmos.vassistant")
  assert.equal(init.headers.businessCredential, CREDENTIAL)
})

test("读不到系统型号（空串）时省略 phoneType，不发空字段", async (t) => {
  const fetchStub = stubFetch({ contents: [] })
  const hooksBefore = desktopTest.hooks
  desktopTest.hooks = { marketPhoneType: () => "" }
  t.after(() => {
    fetchStub.restore()
    desktopTest.hooks = hooksBefore
  })

  await fetchRemoteModels({ credential: CREDENTIAL, uid: UID, deviceId: MACHINE })

  const body = JSON.parse(fetchStub.calls[0].init.body)
  assert.equal("phoneType" in body.terminalInfo, false)
  assert.deepEqual(Object.keys(body.terminalInfo), TERMINAL_KEYS.filter((k) => k !== "phoneType"))
})

test("phoneType 只进目录请求：refresh / create / billing 都不带", async (t) => {
  let hookCalls = 0
  const fetchStub = stubFetch((url) => {
    if (url.includes("/xiaoyiwork/refresh-token")) return { token: "fake-new-access-token" }
    if (url.includes("/business-credential/create")) {
      return { credentialResult: { businessCredential: "fake-new-credential", validTime: 1_893_456_000 } }
    }
    if (url.includes("/privilege/query")) {
      return { celiaPremiumPrivilege: { aiPoints: { totalPoints: 0 }, membership: {}, subscription: {} } }
    }
    return { contents: [] }
  })
  const hooksBefore = desktopTest.hooks
  desktopTest.hooks = {
    marketPhoneType: () => {
      hookCalls += 1
      return PHONE_TYPE
    },
  }
  t.after(() => {
    fetchStub.restore()
    desktopTest.hooks = hooksBefore
  })

  await refreshAccessToken({ credential: CREDENTIAL, uid: UID, deviceId: MACHINE, refreshToken: REFRESH })
  await createBusinessCredential({ accessToken: "fake-huawei-at", uid: UID, deviceId: MACHINE })
  await fetchBilling({ credential: CREDENTIAL, uid: UID, deviceId: MACHINE })
  assert.equal(hookCalls, 0, "非目录接口不该解析 phoneType")

  await fetchRemoteModels({ credential: CREDENTIAL, uid: UID, deviceId: MACHINE })
  assert.equal(hookCalls, 1, "每次目录请求解析一次（缓存由 marketPhoneType 负责）")

  const bodies = fetchStub.calls.map((c) => c.init.body)
  for (const body of bodies.slice(0, 3)) {
    assert.equal(body.includes("phoneType"), false, "refresh / create / billing 的请求体里不该出现 phoneType")
  }
  assert.equal(JSON.parse(bodies[3]).terminalInfo.phoneType, PHONE_TYPE)
})

test("fetchPointLedger：不带 mediaIds，pageSize 100，searchType all，头与计费调用一致", async (t) => {
  const fetchStub = stubFetch({
    errorCode: "0",
    errorMessage: "Success",
    detail: {
      total: 1,
      currentPage: 1,
      pageSize: 100,
      records: [
        {
          change: "+200.00",
          type: 3,
          bizId: "4ace8e97051a4d349a457177ec7611b6",
          bizTitle: "体验版会员新增",
          bizDescription: "有效期至：2026/11/30",
          createTime: "2026-11-01 00:00",
        },
      ],
    },
  })
  t.after(() => fetchStub.restore())

  const ledger = await fetchPointLedger({
    credential: CREDENTIAL,
    uid: UID,
    deviceId: MACHINE,
  })

  assert.deepEqual(ledger, [
    {
      change: 200,
      type: 3,
      bizId: "4ace8e97051a4d349a457177ec7611b6",
      bizTitle: "体验版会员新增",
      bizDescription: "有效期至：2026/11/30",
      createTime: "2026-11-01 00:00",
    },
  ])

  assert.equal(fetchStub.calls.length, 1)
  const { url, init } = fetchStub.calls[0]
  assert.match(url, /\/ability-billing\/v1\/agent-purchases-client\/order\/operate$/)
  assert.equal(url.includes(CREDENTIAL), false, "凭据只进请求头，不进 URL")

  const body = JSON.parse(init.body)
  assert.deepEqual(body, {
    operateType: "AI_POINT_DETAIL_QUERY",
    operateInfo: { pageNo: 1, pageSize: 100, searchType: "all" },
    endpoint: { device: { brand: "HUAWEI", deviceId: MACHINE, prdVer: "1.0.7.7" } },
  })
  assert.equal("mediaIds" in body.operateInfo, false)
  assert.equal(init.body.includes("mediaIds"), false)

  assert.equal(init.headers.businessCredential, CREDENTIAL)
  assert.equal(init.headers["x-uid"], UID)
  assert.equal(init.headers["x-device-id"], MACHINE)
  assert.equal(init.headers["x-prd-pkg-name"], "com.huawei.hmos.vassistant")
  assert.match(init.headers["x-hag-trace-id"], /^[0-9a-f]{32}$/)
  assert.match(init.headers["user-agent"], /^Mozilla\/5\.0 .*XiaoyiWork\/0\.7\.7/)
})

test("fetchPointLedger：上游 errorCode 非 0 → 走既有 ApiError 路径（调用方可降级）", async (t) => {
  const fetchStub = stubFetch({ errorCode: "500", errorMessage: "points ledger unavailable" })
  t.after(() => fetchStub.restore())

  await assert.rejects(
    () => fetchPointLedger({ credential: CREDENTIAL, uid: UID, deviceId: MACHINE }),
    (err) => {
      assert.equal(err.name, "ApiError")
      assert.equal(err.status, 502)
      assert.equal(err.code, "upstream_error")
      assert.match(err.message, /points ledger unavailable/)
      return true
    },
  )
})

test("fetchPointLedger：非 2xx → 既有 ApiError 路径（调用方 catch 后降级）", async (t) => {
  const real = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ errorCode: "500", errorMessage: "ledger down" }), {
      status: 500,
      headers: { "content-type": "application/json" },
    })
  t.after(() => {
    globalThis.fetch = real
  })

  await assert.rejects(
    () => fetchPointLedger({ credential: CREDENTIAL, uid: UID, deviceId: MACHINE }),
    (err) => {
      assert.equal(err.name, "ApiError")
      assert.equal(err.status, 500)
      assert.equal(err.code, "upstream_unavailable")
      return true
    },
  )
})
