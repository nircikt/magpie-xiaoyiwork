
import test from "node:test"
import assert from "node:assert/strict"

import { GATEWAY_ORIGIN } from "../src/config.mjs"
import { CODES, upstreamError } from "../src/errors.mjs"
import { _test, importFromClient, refreshAccount, isAuthCode, refreshLockKey } from "../src/auth.mjs"

const UID = "2008123456785621"
const NOW = 1_800_000_000_000
const SEC = (ms) => Math.floor(ms / 1000)

function useHooks(overrides = {}) {
  _test.hooks = {
    importLocalAccount: async () => {
      throw new Error("测试没有提供 importLocalAccount")
    },
    readBusinessCredential: async () => {
      throw new Error("测试不应读注册表")
    },
    readAuthSession: async () => {
      throw new Error("测试不应读注册表")
    },
    refreshAccessToken: async () => {
      throw new Error("测试不应发网络请求")
    },
    createBusinessCredential: async () => {
      throw new Error("测试不应发网络请求")
    },
    writeBusinessCredential: async () => {
      throw new Error("测试不应写注册表")
    },
    fetchRemoteModels: async () => {
      throw new Error("测试不应发网络请求")
    },
    now: () => NOW,
    ...overrides,
  }
}

test("importFromClient：读不到 / 返回 null → 同一条 sign_in_required + 可行动中文提示", async () => {
  const importers = [
    async () => {
      throw Object.assign(new Error("registry missing"), { code: CODES.sessionExpired })
    },
    async () => null,
  ]

  for (const importLocalAccount of importers) {
    useHooks({ importLocalAccount })
    await assert.rejects(importFromClient(), (err) => {
      assert.equal(err.code, "sign_in_required")
      assert.equal(err.status, 401)
      assert.equal(
        err.message,
        "没有读到小艺Work的登录态：请先打开小艺Work 桌面端登录一次，再回来点『从本地导入』。",
      )
      return true
    })
  }
})

test("importFromClient：把 client-store 的账号形状补上 type:success 后原样交给宿主", async () => {
  useHooks({
    importLocalAccount: async () => ({
      access: "bc-fake",
      refresh: "rt-fake",
      expires: NOW + 3600_000,
      uid: UID,
      accountId: "小艺Work 5621",
      metadata: { deviceId: "dev", credentialCreatedAt: NOW - 1, gateway: GATEWAY_ORIGIN },
    }),
  })

  const result = await importFromClient()
  assert.equal(result.type, "success")
  assert.equal(result.access, "bc-fake")
  assert.equal(result.refresh, "rt-fake")
  assert.equal(result.expires, NOW + 3600_000)
  assert.equal(result.uid, UID)
  assert.deepEqual(result.metadata, {
    deviceId: "dev",
    credentialCreatedAt: NOW - 1,
    gateway: GATEWAY_ORIGIN,
  })
})

test("importFromClient：client-store 的 expires=0（上游没给 validTime）→ 用 createdAt 按 7 天估", async () => {
  const createdAt = NOW - 1000
  useHooks({
    importLocalAccount: async () => ({
      access: "bc-fake",
      refresh: "rt-fake",
      expires: 0,
      uid: UID,
      accountId: "小艺Work 5621",
      metadata: { deviceId: "dev", credentialCreatedAt: createdAt, gateway: GATEWAY_ORIGIN },
    }),
  })

  const result = await importFromClient()
  assert.equal(result.expires, createdAt + 7 * 24 * 3600 * 1000)
})

test("refreshAccount：本机客户端换了更新的票 → 零网络采纳", async () => {
  const newerCreated = NOW - 1000
  const newerValidSec = SEC(NOW) + 3600
  useHooks({
    readBusinessCredential: async () => ({
      credential: "bc-new",
      uid: UID,
      createdAt: newerCreated,
      validTimeSec: newerValidSec,
    }),
    readAuthSession: async () => ({ uid: UID, refreshToken: "rt-new" }),
  })

  const auth = {
    access: "bc-old",
    refresh: "rt-old",
    expires: NOW + 3600_000,
    uid: UID,
    metadata: { deviceId: "dev-1", credentialCreatedAt: NOW - 2000 },
  }
  const renewed = await refreshAccount(auth)

  assert.equal(renewed.access, "bc-new")
  assert.equal(renewed.refresh, "rt-new")
  assert.equal(renewed.expires, newerValidSec * 1000)
  assert.equal(renewed.metadata.credentialCreatedAt, newerCreated)
  assert.equal(renewed.metadata.deviceId, "dev-1")
})

test("refreshAccount：正常续期 = refresh-token → create → 新凭据（RT 沿用）+ 写回客户端", async () => {
  const validSec = SEC(NOW) + 86400
  let sawRefresh = null
  let sawCreate = null
  let wroteBack = null
  useHooks({
    readBusinessCredential: async () => null,
    readAuthSession: async () => ({ uid: UID, refreshToken: "rt-registry" }),
    refreshAccessToken: async (args) => {
      sawRefresh = args
      return { token: "at-new" }
    },
    createBusinessCredential: async (args) => {
      sawCreate = args
      return { businessCredential: "bc-new", validTime: validSec }
    },
    writeBusinessCredential: async (entry) => {
      wroteBack = entry
      return { written: true }
    },
  })

  const auth = {
    access: "bc-old",
    refresh: "rt-old",
    expires: NOW + 1000,
    uid: UID,
    metadata: { deviceId: "dev-1", credentialCreatedAt: NOW - 5000 },
  }
  const renewed = await refreshAccount(auth)

  assert.deepEqual(sawRefresh, {
    credential: "bc-old",
    uid: UID,
    deviceId: "dev-1",
    refreshToken: "rt-registry",
  })
  assert.deepEqual(sawCreate, { accessToken: "at-new", uid: UID, deviceId: "dev-1" })

  assert.equal(renewed.access, "bc-new")
  assert.equal(renewed.refresh, "rt-registry")
  assert.equal(renewed.expires, validSec * 1000)
  assert.equal(renewed.metadata.credentialCreatedAt, NOW)
  assert.equal(renewed.metadata.deviceId, "dev-1")

  assert.deepEqual(wroteBack, {
    credential: "bc-new",
    uid: UID,
    createdAt: NOW,
    validTimeSec: validSec,
  })
  assert.equal(JSON.stringify(wroteBack).includes("rt-old"), false)
  assert.equal(renewed.metadata.credentialWriteBack, true)
  assert.equal("credentialWriteBackError" in renewed.metadata, false)
})

test("refreshAccount：写回失败不连累续期（仍返回新票，metadata 标记 false + 短原因）", async () => {
  const validSec = SEC(NOW) + 3600
  useHooks({
    readBusinessCredential: async () => null,
    readAuthSession: async () => ({ refreshToken: "rt" }),
    refreshAccessToken: async () => ({ token: "at-new" }),
    createBusinessCredential: async () => ({ businessCredential: "bc-new", validTime: validSec }),
    writeBusinessCredential: async () => {
      throw new Error("注册表写入被系统拒绝（1）")
    },
  })

  const renewed = await refreshAccount({
    access: "bc-old",
    refresh: "rt",
    expires: NOW + 1000,
    uid: UID,
    metadata: { deviceId: "dev", credentialCreatedAt: NOW - 1000 },
  })

  assert.equal(renewed.access, "bc-new")
  assert.equal(renewed.expires, validSec * 1000)
  assert.equal(renewed.metadata.credentialWriteBack, false)
  assert.match(renewed.metadata.credentialWriteBackError, /注册表写入被系统拒绝/)
  assert.equal(String(renewed.metadata.credentialWriteBackError).includes("bc-new"), false)
})

test("refreshAccount：账号已过期 → signIn:expired，且不发任何网络/读盘", async () => {
  let touched = false
  useHooks({
    readBusinessCredential: async () => {
      touched = true
      return null
    },
    readAuthSession: async () => {
      touched = true
      return null
    },
  })

  for (const expires of [0, NOW, NOW - 1, Number.NaN]) {
    await assert.rejects(
      refreshAccount({ access: "bc", refresh: "rt", expires, uid: UID }),
      (err) => {
        assert.equal(err.signIn, "expired")
        assert.equal(err.code, CODES.sessionExpired)
        return true
      },
    )
  }
  assert.equal(touched, false)
})

test("refreshAccount：create 401/403 且本机没有更新的票 → signIn:expired", async () => {
  useHooks({
    readBusinessCredential: async () => null,
    readAuthSession: async () => ({ refreshToken: "rt" }),
    refreshAccessToken: async () => ({ token: "at-new" }),
    createBusinessCredential: async () => {
      throw upstreamError("旧 AT 不认了", 401, { code: CODES.sessionExpired })
    },
  })

  await assert.rejects(
    refreshAccount({
      access: "bc-old",
      refresh: "rt",
      expires: NOW + 1000,
      uid: UID,
      metadata: { deviceId: "dev", credentialCreatedAt: NOW - 1000 },
    }),
    (err) => {
      assert.equal(err.signIn, "expired")
      assert.match(err.message, /请重新从小艺Work 导入/)
      return true
    },
  )
})

test("refreshAccount：create 401 但客户端已换新票 → 采纳新票，不判失效", async () => {
  useHooks({
    readBusinessCredential: (() => {
      let calls = 0
      return async () => {
        calls += 1
        return calls === 1
          ? null
          : { credential: "bc-newer", uid: UID, createdAt: NOW - 10, validTimeSec: SEC(NOW) + 7200 }
      }
    })(),
    readAuthSession: async () => ({ refreshToken: "rt" }),
    refreshAccessToken: async () => ({ token: "at-new" }),
    createBusinessCredential: async () => {
      throw upstreamError("旧 AT 不认了", 401, { code: CODES.sessionExpired })
    },
  })

  const renewed = await refreshAccount({
    access: "bc-old",
    refresh: "rt",
    expires: NOW + 1000,
    uid: UID,
    metadata: { deviceId: "dev", credentialCreatedAt: NOW - 1000 },
  })

  assert.equal(renewed.access, "bc-newer")
  assert.equal(renewed.expires, (SEC(NOW) + 7200) * 1000)
})

test("refreshAccount：refresh-token 401 = 厂商已作废旧票 → signIn:expired（不是 503 退避）", async () => {
  let registryReads = 0
  useHooks({
    readBusinessCredential: async () => {
      registryReads += 1
      return null
    },
    readAuthSession: async () => ({ refreshToken: "rt" }),
    refreshAccessToken: async () => {
      throw upstreamError("Permission denied with the request resource", 401, {
        code: CODES.sessionExpired,
      })
    },
  })

  await assert.rejects(
    refreshAccount({
      access: "bc-old",
      refresh: "rt",
      expires: NOW + 1000,
      uid: UID,
      metadata: { deviceId: "dev", credentialCreatedAt: NOW - 1000 },
    }),
    (err) => {
      assert.equal(err.signIn, "expired")
      assert.equal(err.status, 401)
      assert.equal(err.code, CODES.sessionExpired)
      assert.match(err.message, /厂商作废/)
      assert.match(err.message, /重新登录/)
      return true
    },
  )
  assert.equal(registryReads, 2)
})

test("importFromClient：凭据已被作废（目录 401）→ signIn:expired，不报导入成功", async () => {
  let seen = null
  useHooks({
    importLocalAccount: async () => ({
      access: "bc-dead",
      refresh: "rt-dead",
      expires: NOW + 3600_000,
      uid: UID,
      accountId: "小艺Work 5621",
      metadata: { deviceId: "dev", credentialCreatedAt: NOW - 1, gateway: GATEWAY_ORIGIN },
    }),
    fetchRemoteModels: async (args) => {
      seen = args
      throw upstreamError("Permission denied with the request resource", 401, {
        code: CODES.sessionExpired,
      })
    },
  })

  await assert.rejects(
    importFromClient(),
    (err) => {
      assert.equal(err.signIn, "expired")
      assert.equal(err.status, 401)
      assert.equal(err.code, CODES.sessionExpired)
      assert.match(err.message, /已被作废/)
      assert.match(err.message, /重新登录/)
      return true
    },
  )

  assert.equal(seen.credential, "bc-dead")
  assert.equal(seen.uid, UID)
  assert.equal(seen.deviceId, "dev")
  assert.equal(typeof seen.signal?.aborted, "boolean")
})

test("importFromClient：存活校验遇到离线/5xx/超时 → 照常导入（不挡有效登录）", async () => {
  const failures = [
    Object.assign(new Error("fetch failed"), { status: 0 }),
    Object.assign(new Error("The operation was aborted due to timeout"), {
      name: "TimeoutError",
      status: 0,
    }),
    upstreamError("网关 502", 502, { code: CODES.upstreamUnavailable }),
  ]

  for (const failure of failures) {
    useHooks({
      importLocalAccount: async () => ({
        access: "bc-fake",
        refresh: "rt-fake",
        expires: NOW + 3600_000,
        uid: UID,
        accountId: "小艺Work 5621",
        metadata: { deviceId: "dev", credentialCreatedAt: NOW - 1, gateway: GATEWAY_ORIGIN },
      }),
      fetchRemoteModels: async () => {
        throw failure
      },
    })

    const result = await importFromClient()
    assert.equal(result.type, "success")
    assert.equal(result.access, "bc-fake")
  }
})

test("importFromClient：403 也判死（与 401 同样的凭据问题）", async () => {
  useHooks({
    importLocalAccount: async () => ({
      access: "bc-dead",
      refresh: "rt",
      expires: NOW + 3600_000,
      uid: UID,
      accountId: "小艺Work 5621",
      metadata: { deviceId: "dev", credentialCreatedAt: NOW - 1, gateway: GATEWAY_ORIGIN },
    }),
    fetchRemoteModels: async () => {
      throw upstreamError("forbidden", 403, { code: CODES.sessionExpired })
    },
  })

  await assert.rejects(importFromClient(), (err) => err.signIn === "expired")
})

test("refreshAccount：注册表 RT 属于另一个账号时不串用（客户端切号后的短暂不同步）", async () => {
  let sawRefresh = null
  useHooks({
    readBusinessCredential: async () => null,
    readAuthSession: async () => ({ refreshToken: "rt-other-account", uid: "9999999999999999" }),
    refreshAccessToken: async (args) => {
      sawRefresh = args
      return { token: "at-new" }
    },
    createBusinessCredential: async () => ({ businessCredential: "bc-new", validTime: SEC(NOW) + 3600 }),
  })

  await refreshAccount({
    access: "bc-old",
    refresh: "rt-mine",
    expires: NOW + 1000,
    uid: UID,
    metadata: { deviceId: "dev", credentialCreatedAt: NOW - 1000 },
  })

  assert.equal(sawRefresh.refreshToken, "rt-mine")
})

test("refreshAccount：没有 refreshToken 且本机没有更新的票 → 只能让用户重新导入", async () => {
  useHooks({
    readBusinessCredential: async () => null,
    readAuthSession: async () => null,
  })

  await assert.rejects(
    refreshAccount({
      access: "bc-old",
      refresh: "",
      expires: NOW + 1000,
      uid: UID,
      metadata: { deviceId: "dev", credentialCreatedAt: NOW - 1000 },
    }),
    (err) => err.signIn === "expired",
  )
})
test("认证判据：只把明确的 AUTH_UNAUTHORIZED / 401 / 403 当失效", () => {
  assert.equal(isAuthCode({ status: 401 }), true)
  assert.equal(isAuthCode({ status: 403 }), true)
  assert.equal(isAuthCode({ code: "AUTH_UNAUTHORIZED" }), true)
  assert.equal(isAuthCode({ body: { code: "AUTH_UNAUTHORIZED" } }), false, "信封要由调用方解包")
  assert.equal(isAuthCode({ status: 500 }), false)
  assert.equal(isAuthCode({ status: 429 }), false)
  assert.equal(isAuthCode({ code: "RATE_LIMITED" }), false)
})

test("refresh 单飞键按 refresh_token 分桶，不按 uid 粗分", () => {
  const a = { uid: "u1", refresh: "rt-A" }
  const b = { uid: "u1", refresh: "rt-B" }
  assert.equal(refreshLockKey(a), refreshLockKey({ ...a }))
  assert.notEqual(refreshLockKey(a), refreshLockKey(b))
  assert.equal(refreshLockKey({ uid: "u1", refresh: "" }), "", "无令牌不共用锁")
})

test("refreshAccount：同 uid 并发续期只发一次 refresh/create（单飞）", async () => {
  let refreshCalls = 0
  let createCalls = 0
  useHooks({
    readBusinessCredential: async () => null,
    readAuthSession: async () => ({ refreshToken: "rt" }),
    refreshAccessToken: async () => {
      refreshCalls += 1
      await new Promise((resolve) => setTimeout(resolve, 5))
      return { token: "at-new" }
    },
    createBusinessCredential: async () => {
      createCalls += 1
      return { businessCredential: "bc-new", validTime: SEC(NOW) + 7200, createdAt: NOW }
    },
    writeBusinessCredential: async () => {},
  })

  const auth = {
    access: "bc-old",
    refresh: "rt",
    expires: NOW + 3600_000,
    uid: UID,
    metadata: { deviceId: "dev", credentialCreatedAt: NOW - 1000 },
  }
  const [first, second] = await Promise.all([refreshAccount(auth), refreshAccount(auth)])

  assert.equal(refreshCalls, 1, "同 uid 并发只允许一次 refresh-token")
  assert.equal(createCalls, 1, "同 uid 并发只允许一次 create（每次 mint 都会作废上一张）")
  assert.deepEqual(first, second, "两个调用必须拿到同一份续期结果")
  assert.equal(first.access, "bc-new")
})
