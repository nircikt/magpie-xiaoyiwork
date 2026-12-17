import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  createManager,
  parseAccountImport,
  publicAccount,
  authFilePath,
} from "../src/manager.mjs"

const NOW = Date.parse("2026-12-07T12:00:00+08:00")
const UID = "2008123456785621"

function account(overrides = {}) {
  return {
    type: "oauth",
    access: "bc-1",
    refresh: "rt-1",
    expires: NOW + 86400_000,
    accountId: "小艺Work 2008123456785621",
    uid: UID,
    metadata: { deviceId: "dev-1", credentialCreatedAt: NOW - 1000 },
    ...overrides,
  }
}

function setup({ list = [account()], billing, ledger, benefits, renew, login, qrLogin, localImport } = {}) {
  const saved = [...list]
  const calls = { set: [], billing: 0, ledger: 0, benefits: 0, renew: 0 }
  const client = {
    auth: {
      async set({ path, body }) {
        calls.set.push({ id: path.id, body })
        const at = saved.findIndex((a) => String(a.uid) === String(body.uid))
        if (at >= 0) saved[at] = body
        else saved.push(body)
      },
    },
  }
  const manager = createManager({
    client,
    accounts: async () => saved.map((auth, i) => ({ key: auth.__key || (i === 0 ? "xiaoyiwork" : `xiaoyiwork#${auth.uid}`), auth })),
    billing: async () => (calls.billing++, billing ? billing() : { points: 200, membershipName: "小艺体验版" }),
    ledger: async () => (calls.ledger++, ledger ? ledger() : [{ change: 200, createTime: "2026-12-01 00:00", bizTitle: "体验版会员新增", bizDescription: "有效期至：2026/12/31" }]),
    benefits: async () => (calls.benefits++, benefits ? benefits() : [{ id: "p1", name: "首月权益包", detail: "剩余积分：1000", remaining: 1000, expires: "2026-12-16T15:59:00.000Z", status: "available" }]),
    renew: async (auth) => (calls.renew++, renew ? renew(auth) : { access: "bc-2", refresh: "rt-2", expires: NOW + 7 * 86400_000 }),
    login: login || (async () => ({ method: "code", url: "https://oauth.example/authorize?state=s1", instructions: "登录后粘贴回调链接" })),
    qrLogin: qrLogin || (async () => ({ method: "code", url: "https://oauth.example/authorize?state=qr", instructions: "扫码引导", async callback(value) { return value } })),
    localImport: localImport || (async () => account({ access: "bc-local" })),
    now: () => NOW,
  })
  return { manager, saved, calls }
}

test("publicAccount：长数字打码、有效期状态与续期能力", () => {
  const out = publicAccount({ id: "abc", auth: account() }, NOW)
  assert.equal(out.id, "abc")
  assert.match(out.name, /200\*{4}5621/)
  assert.equal(out.status, "valid")
  assert.equal(out.renewable, true)
  assert.equal(out.expires, new Date(NOW + 86400_000).toISOString())

  const expired = publicAccount({ id: "x", auth: account({ expires: NOW - 1 }) }, NOW)
  assert.equal(expired.status, "expired")
  assert.equal(publicAccount({ id: "y", auth: account({ refresh: "" }) }, NOW).renewable, false)
  assert.equal(publicAccount({ id: "z", auth: account({ expires: undefined }) }, NOW).expires, null)
  assert.equal(JSON.stringify(out).includes("bc-1"), false, "公开账号不改出凭据")
})

test("parseAccountImport：接受常见字段名并归一", () => {
  const parsed = parseAccountImport(
    JSON.stringify({ businessCredential: "bc", uid: UID, deviceId: "dev", validTimeSec: Math.floor((Date.now() + 3600_000) / 1000), refreshToken: "rt" }),
    NOW,
  )
  assert.equal(parsed.type, "oauth")
  assert.equal(parsed.access, "bc")
  assert.equal(parsed.refresh, "rt")
  assert.equal(parsed.metadata.deviceId, "dev")
  assert.ok(parsed.expires > NOW)
})

test("parseAccountImport：缺字段 / 已过期 / 非对象都拒绝并说明要什么", () => {
  assert.throws(() => parseAccountImport("{}"), /access、uid、deviceId、expires/)
  assert.throws(() => parseAccountImport([{}]), /单个账号 JSON/)
  assert.throws(
    () => parseAccountImport({ access: "bc", uid: UID, deviceId: "dev", expires: NOW - 1 }),
    /有效的 access、uid、deviceId、expires/,
  )
  assert.throws(() => parseAccountImport("{not json"), SyntaxError)
})

test("authFilePath：优先 MAGPIE_CONFIG_DIR，其次 XDG，最后 ~/.config/magpie", () => {
  const before = { cfg: process.env.MAGPIE_CONFIG_DIR, xdg: process.env.XDG_CONFIG_HOME }
  try {
    process.env.MAGPIE_CONFIG_DIR = "C:\\tmp\\magpie"
    assert.match(authFilePath(), /magpie[\\/]plugin-auth\.json$/)
    delete process.env.MAGPIE_CONFIG_DIR
    process.env.XDG_CONFIG_HOME = "/tmp/xdg"
    assert.match(authFilePath(), /xdg[\\/]magpie[\\/]plugin-auth\.json$/)
  } finally {
    if (before.cfg === undefined) delete process.env.MAGPIE_CONFIG_DIR
    else process.env.MAGPIE_CONFIG_DIR = before.cfg
    if (before.xdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = before.xdg
  }
})

test("state：只暴露账号摘要、模型表与签到状态，不含凭据", async () => {
  const { manager } = setup()
  const state = await manager.state()
  assert.equal(state.accounts.length, 1)
  assert.equal(state.models.length, 8)
  assert.equal(state.checkin.outcome, "inactive")
  const text = JSON.stringify(state)
  for (const secret of ["bc-1", "rt-1", "dev-1"]) assert.equal(text.includes(secret), false, `state 不许带 ${secret}`)
})

test("details：合并积分、流水与活动权益，并在 60 秒内复用缓存", async () => {
  const { manager, calls } = setup()
  const id = (await manager.state()).accounts[0].id
  const one = await manager.details(id)
  const two = await manager.details(id)
  assert.equal(one, two, "缓存命中返回同一对象")
  assert.equal(calls.billing, 1)
  assert.equal(calls.ledger, 1)
  assert.equal(calls.benefits, 1)
  assert.equal(one.benefits.length, 1)
  assert.deepEqual(one.warnings, [])
  assert.ok(one.usage.windows.length >= 1)
})

test("details：凭据变化后不再复用旧缓存", async () => {
  const { manager, saved } = setup()
  const id = (await manager.state()).accounts[0].id
  await manager.details(id)
  saved[0] = account({ access: "bc-rotated" })
  await manager.details(id)
  assert.equal((await manager.details(id)).account.id, id)
})

test("details：部分接口失败只降级，明确写出哪一项没拿到", async () => {
  const { manager } = setup({
    billing: () => {
      throw new Error("网络超时")
    },
  })
  const id = (await manager.state()).accounts[0].id
  const out = await manager.details(id)
  assert.equal(out.usage, null)
  assert.equal(out.benefits.length, 1)
  assert.match(out.warnings.join(), /会员积分查询失败/)
})

test("details：不存在的账号给出可行动提示", async () => {
  const { manager } = setup()
  await assert.rejects(() => manager.details("nope"), /仍然存在/)
})

test("check：强制刷新并写入操作记录", async () => {
  const { manager, calls } = setup()
  const id = (await manager.state()).accounts[0].id
  await manager.details(id)
  const out = await manager.check(id)
  assert.equal(calls.billing, 2, "check 必须强制刷新")
  assert.equal(out.checkin.outcome, "inactive")
  const state = await manager.state()
  assert.equal(state.history[0].action, "daily-check")
  assert.equal(state.history[0].outcome, "checked")
})

test("importLocal：读取本机登录态后交给 client.auth.set，并刷新账号列表", async () => {
  const { manager, calls } = setup({ list: [], localImport: async () => account({ access: "bc-local" }) })
  const saved = await manager.importLocal()
  assert.match(saved.name, /200\*{4}5621/)
  assert.equal(calls.set.length, 1)
  assert.equal(calls.set[0].id, "xiaoyiwork")
  assert.equal(calls.set[0].body.access, "bc-local")
  assert.equal((await manager.state()).accounts.length, 1)
})

test("importJson：第二个账号用带后缀的键，同一 uid 更新原条目", async () => {
  const { manager, calls } = setup({ list: [account()] })
  const other = account({ access: "bc-other", uid: "2008000000000002", accountId: "小艺二号" })
  await manager.importJson(JSON.stringify(other))
  assert.match(calls.set[0].id, /^xiaoyiwork#/)

  await manager.importJson(JSON.stringify(account({ access: "bc-updated" })))
  assert.equal(calls.set[1].id, "xiaoyiwork", "同 uid 覆盖原条目")
  assert.equal((await manager.state()).accounts.length, 2)
})

test("save：环境没有 client.auth.set 时明确提示从 Magpie 打开", async () => {
  const manager = createManager({ accounts: async () => [], localImport: async () => account(), now: () => NOW })
  await assert.rejects(() => manager.importLocal(), /未连接 Magpie/)
})

test("save：登录结果不完整时不写入账号", async () => {
  const { manager, calls } = setup({ list: [], localImport: async () => ({ type: "failed", error: "授权被取消" }) })
  await assert.rejects(() => manager.importLocal(), /授权被取消/)
  assert.equal(calls.set.length, 0)
})

test("refresh：续期结果写回账号并保留 uid", async () => {
  const { manager, calls, saved } = setup()
  const id = (await manager.state()).accounts[0].id
  await manager.refresh(id)
  assert.equal(calls.renew, 1)
  assert.equal(calls.set.length, 1)
  assert.equal(calls.set[0].body.access, "bc-2")
  assert.equal(calls.set[0].body.uid, UID)
  assert.equal(saved[0].access, "bc-2")
})

test("refresh：续期期间账号已被替换 → 不覆盖新状态", async () => {
  const { manager, saved } = setup({
    renew: async () => {
      saved[0] = account({ access: "bc-changed" })
      return { access: "bc-2", expires: NOW + 1000 }
    },
  })
  const id = (await manager.state()).accounts[0].id
  await assert.rejects(() => manager.refresh(id), /已更新/)
  assert.equal(saved[0].access, "bc-changed")
})

test("浏览器登录：code 流程回调后保存；重复回调被拒绝", async () => {
  const { manager, calls } = setup({ list: [], login: async () => ({ method: "code", url: "https://oauth.example/authorize?state=s1", instructions: "粘贴回调", async callback(value) { return value } }) })
  const job = await manager.startLogin()
  assert.equal(job.method, "code")
  assert.match(job.url, /oauth\.example/)
  const done = await manager.callback(job.id, account({ access: "bc-browser" }))
  assert.equal(done.status, "done")
  assert.equal(calls.set[0].body.access, "bc-browser")
  await assert.rejects(() => manager.callback(job.id, account()), /已经结束/)
})

test("浏览器登录：同一时间只允许一个流程；取消后可以重新发起", async () => {
  const { manager } = setup({ list: [] })
  const job = await manager.startLogin()
  await assert.rejects(() => manager.startLogin(), /已有登录流程/)
  assert.equal(manager.cancelLogin(job.id).status, "cancelled")
  const again = await manager.startLogin()
  assert.equal(again.status, "waiting")
  manager.close()
})

test("华为云扫码登录：mode=qr 走扫码流程，带扫码引导文案", async () => {
  const qrFlows = []
  const { manager } = setup({
    list: [],
    qrLogin: async (opts) => {
      qrFlows.push(opts)
      return {
        method: "code",
        url: "https://oauth-login.cloud.huawei.com/oauth2/v3/authorize?state=qr1",
        instructions: "扫码引导文案",
        async callback(value) {
          return { access: "bc-qr", uid: UID, metadata: { deviceId: "dev-1" } }
        },
      }
    },
  })
  const job = await manager.startLogin("qr")
  assert.equal(qrFlows.length, 1)
  assert.equal(job.instructions, "扫码引导文案")
  const done = await manager.callback(job.id, "the-code")
  assert.equal(done.status, "done")
  manager.close()
})

test("华为云扫码登录：mode=browser 仍走普通浏览器流程", async () => {
  const browserFlows = []
  const { manager } = setup({
    list: [],
    login: async () => {
      browserFlows.push(1)
      return { method: "auto", url: "https://oauth.example/a", instructions: "普通浏览器登录", async callback() { return { access: "bc-b", uid: UID, metadata: { deviceId: "d" } } } }
    },
  })
  await manager.startLogin("browser")
  assert.equal(browserFlows.length, 1)
  manager.close()
})

test("浏览器登录：auto 流程失败时状态为 failed 且不保存", async () => {
  const { manager, calls } = setup({
    list: [],
    login: async () => ({
      method: "auto",
      url: "https://oauth.example/a",
      instructions: "等待浏览器回调",
      async callback() {
        throw new Error("等待回调超时")
      },
    }),
  })
  const job = await manager.startLogin()
  await new Promise((r) => setTimeout(r, 20))
  const state = await manager.state()
  assert.equal(state.jobs.find((j) => j.id === job.id).status, "failed")
  assert.equal(calls.set.length, 0)
  assert.equal(state.jobs.find((j) => j.id === job.id).url, undefined, "失败后不再暴露授权链接")
  manager.close()
})

test("publicAccount / parseAccountImport：拒绝超出 Date 合法范围的 expires", () => {
  const out = publicAccount({ id: "x", auth: account({ expires: 1e100 }) }, NOW)
  assert.equal(out.expires, null)
  assert.equal(out.status, "expired")
  assert.throws(
    () => parseAccountImport({ access: "bc", uid: UID, deviceId: "dev", expires: 1e100 }, NOW),
    /access、uid、deviceId、expires/,
  )
})

test("state：version 从 package.json 动态读取", async () => {
  const { manager } = setup()
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal((await manager.state()).version, pkg.version)
})

function pendingSetup(onBilling) {
  const calls = { billing: 0 }
  const manager = createManager({
    client: { auth: { async set() {} } },
    accounts: async () => [{ key: "xiaoyiwork", id: "acct1", auth: account() }],
    billing: async (creds) => {
      calls.billing++
      return onBilling(creds)
    },
    ledger: async () => [],
    benefits: async () => [],
    now: () => NOW,
  })
  return { manager, calls }
}

test("details：首调用方取消 → 只有它自己拿 cancelled，搭车方照常拿结果", async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const { manager, calls } = pendingSetup(async (creds) => {
    await gate
    creds.signal?.throwIfAborted()
    return { points: 200 }
  })
  const leader = new AbortController()
  const follower = new AbortController()
  const one = manager.details("acct1", { signal: leader.signal })
  const two = manager.details("acct1", { signal: follower.signal })
  await new Promise((r) => setTimeout(r, 10))
  leader.abort()
  release()
  const a = await one
  const b = await two
  // 取消是每个调用方各自的：一个人点掉自己的请求不能毁掉别人的结果。
  assert.equal(a.cancelled, true)
  assert.match(a.reason, /取消/)
  assert.equal(a.timed_out, false)
  assert.equal(b.cancelled, undefined, "搭车方不该被别人的取消连坐")
  assert.equal(b.usage.windows[0].balance, 200)
  assert.equal(b.degraded, false)
  assert.equal(calls.billing, 1, "仍应只打一次上游")
  assert.equal((await manager.details("acct1")).usage.windows[0].balance, 200, "成功轮进入 60 秒缓存")
  assert.equal(calls.billing, 1)
  assert.equal((await manager.state()).history.length, 0, "取消不得记为 daily-check partial")
})

test("details：搭车方取消不影响发起方", async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const { manager } = pendingSetup(async (creds) => {
    await gate
    creds.signal?.throwIfAborted()
    return { points: 200 }
  })
  const leader = new AbortController()
  const follower = new AbortController()
  const one = manager.details("acct1", { signal: leader.signal })
  const two = manager.details("acct1", { signal: follower.signal })
  await new Promise((r) => setTimeout(r, 10))
  follower.abort()
  release()
  assert.equal((await one).cancelled, undefined)
  assert.equal((await one).usage.windows[0].balance, 200)
  assert.equal((await two).cancelled, true)
})

test("details：取消结果带机器标记，签到状态不再假称 inactive", async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const { manager } = pendingSetup(async (creds) => {
    await gate
    creds.signal?.throwIfAborted()
    return { points: 200 }
  })
  const ac = new AbortController()
  const p = manager.details("acct1", { signal: ac.signal })
  await new Promise((r) => setTimeout(r, 10))
  ac.abort()
  release()
  const out = await p
  assert.equal(out.cancelled, true)
  assert.equal(out.degraded, true)
  assert.equal(out.timed_out, false)
  assert.deepEqual(out.errors, ["cancelled"])
  assert.equal(out.checkin.outcome, "unknown", "取消不能展示成没有签到活动")
})

test("refresh：同实例并发续期共享一次轮换，不重复使用 refresh_token", async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const auth = account()
  const { manager, calls } = (() => {
    const calls = { renew: 0, set: 0 }
    const client = { auth: { async set() { calls.set += 1 } } }
    return {
      calls,
      manager: createManager({
        client,
        accounts: async () => [{ key: "xiaoyiwork", id: "acct1", auth }],
        billing: async () => ({ points: 1 }),
        ledger: async () => [],
        benefits: async () => [],
        renew: async () => {
          calls.renew += 1
          await gate
          return { access: "bc-3", refresh: "rt-3", expires: NOW + 1000 }
        },
        now: () => NOW,
      }),
    }
  })()
  const one = manager.refresh("acct1")
  await new Promise((r) => setTimeout(r, 10))
  const two = manager.refresh("acct1")
  release()
  const [a, b] = await Promise.all([one, two])
  assert.equal(a.access, undefined, "返回公开账号摘要而不是凭据")
  assert.equal(a, b, "共享同一次续期结果")
  assert.equal(calls.renew, 1)
  assert.equal(calls.set, 1)
})

test("refresh：调用方取消后立即收口；已发出的轮换仍落盘；在途 claim 阻止再次轮换", async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const calls = { renew: 0, set: 0 }
  let seenSignal
  const manager = createManager({
    client: { auth: { async set() { calls.set += 1 } } },
    accounts: async () => [{ key: "xiaoyiwork", id: "acct1", auth: account() }],
    billing: async () => ({ points: 1 }),
    ledger: async () => [],
    benefits: async () => [],
    renew: async (_auth, opts) => {
      calls.renew += 1
      seenSignal = opts?.signal
      await gate
      return { access: "bc-3", refresh: "rt-3", expires: NOW + 1000 }
    },
    now: () => NOW,
  })
  const ac = new AbortController()
  const first = manager.refresh("acct1", { signal: ac.signal })
  await new Promise((r) => setTimeout(r, 10))
  ac.abort()
  const out = await first
  assert.equal(out.code, "refresh_cancelled")
  assert.equal(out.do_not_retry, true)
  assert.equal(seenSignal.aborted, false, "一个调用方取消不能中断共享轮换")

  const secondPromise = manager.refresh("acct1")
  assert.equal(calls.renew, 1)
  release()
  const second = await secondPromise
  assert.notEqual(second.code, "refresh_cancelled")
  assert.ok(second.account || second.id, "后加入的无 signal 调用方应拿到共享成功结果")
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(calls.set, 1, "已发出的轮换结果必须落盘，避免旧 refresh_token 再次轮换")
})

test("refresh：取消发生在发请求前 → 不触碰上游", async () => {
  const calls = { renew: 0 }
  const manager = createManager({
    client: { auth: { async set() {} } },
    accounts: async () => [{ key: "xiaoyiwork", id: "acct1", auth: account() }],
    billing: async () => ({ points: 1 }),
    ledger: async () => [],
    benefits: async () => [],
    renew: async () => {
      calls.renew += 1
      return { access: "bc-3", refresh: "rt-3", expires: NOW + 1000 }
    },
    now: () => NOW,
  })
  const ac = new AbortController()
  const pending = manager.refresh("acct1", { signal: ac.signal })
  ac.abort()
  const out = await pending
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(out.code, "refresh_cancelled")
  assert.equal(calls.renew, 0)
})

test("refresh：截止时间到点返回 timeout，迟到成功仍落盘", async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const calls = { renew: 0, set: 0 }
  const manager = createManager({
    client: { auth: { async set() { calls.set += 1 } } },
    accounts: async () => [{ key: "xiaoyiwork", id: "acct1", auth: account() }],
    billing: async () => ({ points: 1 }),
    ledger: async () => [],
    benefits: async () => [],
    refreshTimeoutMs: 20,
    renew: async () => {
      calls.renew += 1
      await gate
      return { access: "bc-3", refresh: "rt-3", expires: NOW + 1000 }
    },
    now: () => NOW,
  })
  const out = await manager.refresh("acct1")
  assert.equal(out.code, "refresh_timeout")
  assert.equal(out.ambiguous, true)
  assert.equal(out.do_not_retry, true)
  const again = await manager.refresh("acct1")
  assert.equal(again.code, "refresh_timeout", "超时后短窗口内不能永久占住 claim，也不能立刻重发")
  assert.equal(calls.renew, 1)
  release()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(calls.renew, 1)
  assert.equal(calls.set, 1)
})

test("refresh：跨 manager/进程锁阻止同一 refresh_token 重复轮换", async () => {
  const lockRoot = await mkdtemp(join(tmpdir(), "xyw-lock-"))
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let renews = 0
  const make = () =>
    createManager({
      client: { auth: { async set() {} } },
      accounts: async () => [{ key: "xiaoyiwork", id: "acct1", auth: account() }],
      billing: async () => ({ points: 1 }),
      ledger: async () => [],
      benefits: async () => [],
      lockRoot,
      refreshLockWaitMs: 20,
      renew: async () => {
        renews += 1
        await gate
        return { access: "bc-2", refresh: "rt-2", expires: NOW + 1000 }
      },
      now: () => NOW,
    })
  const firstManager = make()
  const secondManager = make()
  try {
    const first = firstManager.refresh("acct1")
    await new Promise((resolve) => setTimeout(resolve, 10))
    const second = await secondManager.refresh("acct1")
    assert.equal(second.code, "refresh_in_flight")
    assert.equal(second.do_not_retry, true)
    assert.equal(renews, 1)
    release()
    await first
    assert.deepEqual(await readdir(lockRoot), [])
  } finally {
    release()
    firstManager.close()
    secondManager.close()
    await rm(lockRoot, { recursive: true, force: true })
  }
})

test("refresh：明确的 401 判为 refresh_rejected 且 do_not_retry", async () => {
  const auth = account()
  const manager = createManager({
    client: { auth: { async set() {} } },
    accounts: async () => [{ key: "xiaoyiwork", id: "acct1", auth }],
    billing: async () => ({ points: 1 }),
    ledger: async () => [],
    benefits: async () => [],
    renew: async () => {
      const e = new Error("AUTH_UNAUTHORIZED")
      e.status = 401
      throw e
    },
    now: () => NOW,
  })
  await assert.rejects(
    () => manager.refresh("acct1"),
    (err) => err.code === "refresh_rejected" && err.do_not_retry === true && err.ambiguous === false,
  )
})

test("save：新凭据作废在途任务，refresh:true 不搭旧 epoch", async () => {
  let auth = account()
  let release
  const gate = new Promise((r) => { release = r })
  const calls = { billing: 0 }
  const manager = createManager({
    client: { auth: { async set({ body }) { auth = body } } },
    accounts: async () => [{ key: "xiaoyiwork", id: "acct1", auth }],
    billing: async (creds) => {
      calls.billing++
      if (creds.credential === "bc-1") await gate
      return { points: creds.credential === "bc-1" ? 1 : 2 }
    },
    ledger: async () => [],
    benefits: async () => [],
    now: () => NOW,
  })
  const oldRead = manager.details("acct1")
  await new Promise((r) => setTimeout(r, 10))
  await manager.importJson(JSON.stringify(account({ access: "bc-2" })))
  const freshRead = manager.details("acct1", { refresh: true })
  release()
  assert.equal((await oldRead).usage.windows[0].balance, 1)
  assert.equal((await freshRead).usage.windows[0].balance, 2)
  assert.equal(calls.billing, 2)
})

test("details：全失败且无历史时如实返回 null", async () => {
  const manager = createManager({
    accounts: async () => [{ key: "xiaoyiwork", id: "acct1", auth: account() }],
    billing: async () => { throw new Error("网络超时") },
    ledger: async () => { throw new Error("网络超时") },
    benefits: async () => { throw new Error("网络超时") },
    now: () => NOW,
  })
  const out = await manager.details("acct1")
  assert.equal(out.usage, null)
  assert.equal(out.benefits, null)
  assert.equal(out.stale, undefined)
  assert.match(out.warnings.join(" "), /会员积分查询失败/)
})

test("details：本轮全失败时回落上次成功结果并注明读取时间", async () => {
  let fail = false
  const manager = createManager({
    accounts: async () => [{ key: "xiaoyiwork", id: "acct1", auth: account() }],
    billing: async () => {
      if (fail) throw new Error("网络超时")
      return { points: 200, membershipName: "会员" }
    },
    ledger: async () => {
      if (fail) throw new Error("网络超时")
      return [{ change: 200, createTime: "2026-12-01 00:00" }]
    },
    benefits: async () => {
      if (fail) throw new Error("网络超时")
      return []
    },
    now: () => NOW,
  })
  const first = await manager.details("acct1")
  assert.equal(first.usage.windows[0].limit, 200)
  fail = true
  const second = await manager.details("acct1", { refresh: true })
  assert.equal(second.stale, true)
  assert.equal(second.staleAt, new Date(NOW).toISOString())
  assert.match(second.warnings.join(" "), /上次成功结果/)
  assert.equal(second.usage.windows[0].limit, 200)
})
