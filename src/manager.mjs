import { readFileSync } from "node:fs"
import { mkdir, open, readFile, unlink } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { beginBrowserLogin } from "./browser-login.mjs"
import { beginQrLogin } from "./qr-login.mjs"
import { importFromClient, refreshAccount } from "./auth.mjs"
import { fetchBilling, fetchPointLedger } from "./desktop-api.mjs"
import { fetchBenefits, dailyCheckin } from "./benefits.mjs"
import { credentialOf, uidOf, deviceIdOf } from "./identity.mjs"
import { buildUsage } from "./usage.mjs"
import { providerModelTable } from "./models.mjs"

const PACKAGE_VERSION = (() => {
  try {
    return String(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version || "1.0.0")
  } catch {
    return "1.0.0"
  }
})()

// Date#toISOString() throws outside this range; persisted garbage otherwise crashes every read.
const MAX_DATE_MS = 8.64e15
const validDateMs = (value) => Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS

const digest = text => createHash("sha256").update(text).digest("hex").slice(0, 16)
export function authFilePath() { return join(process.env.MAGPIE_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie"), "plugin-auth.json") }
export async function readAccounts(file = authFilePath()) {
  let all
  try { all = JSON.parse(await readFile(file, "utf8")) } catch (e) { if (e.code === "ENOENT") return []; throw new Error("账号库读取失败，请检查 Magpie 的数据目录") }
  if (!all || typeof all !== "object" || Array.isArray(all)) throw new Error("Magpie 账号库格式需要检查")
  return Object.entries(all).filter(([k,v]) => (k === "xiaoyiwork" || k.startsWith("xiaoyiwork#")) && v && typeof v === "object").map(([key,auth]) => ({ key, auth, id: digest(key) }))
}
function safeName(auth) {
  const name = String(auth.accountId || "小艺Work 账号")
  return name.replace(/\d{7,}/g, n => `${n.slice(0,3)}****${n.slice(-4)}`).slice(0,80)
}
export function publicAccount(entry, nowMs = Date.now()) {
  const expires = Number(entry.auth.expires)
  return {
    id: entry.id,
    name: safeName(entry.auth),
    expires: validDateMs(expires) && expires > 0 ? new Date(expires).toISOString() : null,
    status: validDateMs(expires) && expires > nowMs ? "valid" : "expired",
    renewable: Boolean(entry.auth.refresh),
  }
}
export function parseAccountImport(input, nowMs = Date.now()) {
  const value = typeof input === "string" ? JSON.parse(input) : input
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("请导入单个账号 JSON 对象")
  const access = String(value.access || value.businessCredential || value.credential || value.key || "").trim()
  const uid = String(value.uid || "").trim()
  const deviceId = String(value.metadata?.deviceId || value.deviceId || "").trim()
  const expires = Number(value.expires || (Number(value.validTimeSec || value.validTime) * 1000))
  if (!access || !uid || !deviceId || !validDateMs(expires) || expires <= nowMs) throw new Error("账号 JSON 需要有效的 access、uid、deviceId、expires（毫秒时间戳）")
  return { type: "oauth", access, uid, refresh: String(value.refresh || value.refreshToken || ""), expires, accountId: safeName(value), metadata: { deviceId, credentialCreatedAt: Number(value.metadata?.credentialCreatedAt || value.createdAt) || nowMs } }
}
export function createManager({ client, accounts = readAccounts, login = beginBrowserLogin, qrLogin = beginQrLogin, localImport = importFromClient, renew = refreshAccount, billing = fetchBilling, ledger = fetchPointLedger, benefits = fetchBenefits, refreshTimeoutMs = 60_000, refreshLockWaitMs = 10_000, lockRoot = process.env.MAGPIE_XIAOYIWORK_LOCK_DIR || join(tmpdir(), "magpie-xiaoyiwork-refresh-locks"), now = () => Date.now() } = {}) {
  const cache = new Map(), pending = new Map(), epochs = new Map(), lastGood = new Map(), jobs = new Map(), history = []
  // 单飞任务自身也必须有上限，且每一轮带序号：被 refresh 顶掉的旧轮不许写缓存。
  const DETAILS_DEADLINE_MS = 45_000
  const REFRESH_DEADLINE_MS =
    Number.isFinite(Number(refreshTimeoutMs)) && Number(refreshTimeoutMs) > 0
      ? Number(refreshTimeoutMs)
      : 60_000
  const REFRESH_LOCK_WAIT_MS =
    Number.isFinite(Number(refreshLockWaitMs)) && Number(refreshLockWaitMs) >= 0
      ? Number(refreshLockWaitMs)
      : 10_000
  const latestSeq = new Map()
  const refreshFlights = new Map()
  const refreshBlocked = new Map()
  let activeLogin = null
  let closed = false
  const record = row => { history.unshift({ at: new Date(now()).toISOString(), ...row }); history.splice(100) }
  const bumpEpoch = (id) => {
    const next = (epochs.get(id) || 0) + 1
    epochs.set(id, next)
    return next
  }
  const attachSignal = (entry, signal) => {
    if (!signal) return
    if (signal.aborted) {
      entry.controller.abort()
      return
    }
    if (entry.signals.has(signal)) return
    const onAbort = () => entry.controller.abort()
    entry.signals.set(signal, onAbort)
    signal.addEventListener("abort", onAbort, { once: true })
  }
  const detachSignals = (entry) => {
    for (const [signal, onAbort] of entry.signals) signal.removeEventListener("abort", onAbort)
    entry.signals.clear()
  }
  // 取消/超时不能渲染成「无签到活动」：那会让用户以为今天没有奖励可领。
  const checkinUnknown = () => ({
    outcome: "unknown",
    message: "本次没有取到签到状态，请在工作台重新检查",
    degraded: true,
  })
  const cancelledValue = (entry, reason, code = "cancelled") => ({
    account: publicAccount(entry, now()),
    usage: null,
    ledger: [],
    benefits: null,
    checkin: checkinUnknown(),
    warnings: [],
    cancelled: true,
    degraded: true,
    timed_out: code === "timeout",
    errors: [code],
    reason: String(reason || "调用方已取消"),
    checkedAt: new Date(now()).toISOString(),
  })
  // 单个调用方的取消只作用于它自己：共享任务照跑，等不及的那个立刻拿取消结果。
  function ride(entry, signal, task) {
    if (!signal) return task.work
    if (signal.aborted) return Promise.resolve(cancelledValue(entry, "调用方已取消"))
    const inner = new Promise((resolve) => {
      const onAbort = () => resolve(cancelledValue(entry, "调用方已取消"))
      signal.addEventListener("abort", onAbort, { once: true })
      const done = () => signal.removeEventListener("abort", onAbort)
      task.work.then(done, done)
    })
    return Promise.race([task.work, inner])
  }
  async function find(id) {
    const list = await accounts()
    const found = list.find(e => e.id === id)
    if (!found) throw new Error("请选择仍然存在的小艺Work 账号")
    return found
  }
  async function save(raw, existing) {
    if (raw?.type === "failed" || !raw?.access || !raw?.uid || !raw?.metadata?.deviceId) throw new Error(raw?.error || "登录信息尚未完整，请重新登录")
    if (typeof client?.auth?.set !== "function") throw new Error("此环境未连接 Magpie 的账号保存接口，请从 Magpie 打开插件")
    const list = await accounts()
    const same = list.find(e => String(e.auth.uid) === String(raw.uid))
    const key = existing?.key || same?.key || (!list.length ? "xiaoyiwork" : `xiaoyiwork#${digest(String(raw.uid))}`)
    const body = { ...(existing?.auth || same?.auth || {}), ...raw, type: "oauth" }
    delete body.error
    const result = await client.auth.set({ path: { id: key }, body })
    if (result?.error) throw new Error("账号保存失败，请在 Magpie 重新登录")
    const id = digest(key)
    cache.delete(id)
    bumpEpoch(id)
    for (const slot of [...lastGood.keys()]) if (slot.startsWith(`${id}\u0000`)) lastGood.delete(slot)
    record({ action: "login", account: safeName(body), outcome: "saved" })
    return publicAccount({ id, auth: body }, now())
  }
  async function state() {
    const list = await accounts()
    return { version: PACKAGE_VERSION, accounts: list.map(e => publicAccount(e, now())), models: Object.values(providerModelTable()), checkin: dailyCheckin(), history: history.slice(), jobs: [...jobs.values()].map(({flow, controller, timer, running, ...j}) => j) }
  }
  async function details(id, { refresh = false, signal } = {}) {
    const entry = await find(id), owner = digest(credentialOf(entry.auth) || "")
    const slot = `${id}\u0000${owner}`
    const epoch = epochs.get(id) || 0
    const hit = cache.get(id)
    if (!refresh && hit && hit.owner === owner && hit.epoch === epoch && now() - hit.at < 60_000) {
      return hit.value
    }

    const active = pending.get(id)
    // refresh:true 必须回源，不能搭在途的普通读取上（否则「每日检查」读的是点击前的旧数据）。
    if (active && active.owner === owner && active.epoch === epoch && !(refresh && !active.refresh)) {
      return ride(entry, signal, active)
    }

    const controller = new AbortController()
    const seq = (latestSeq.get(id) || 0) + 1
    latestSeq.set(id, seq)
    const deadline = setTimeout(
      () => controller.abort(new DOMException("账号信息读取超时", "TimeoutError")),
      DETAILS_DEADLINE_MS,
    )
    deadline.unref?.()
    const task = { owner, epoch, controller, refresh, seq, work: null }
    const timeoutReason = () => controller.signal.reason?.name === "TimeoutError"

    task.work = (async () => {
      try {
        const creds = {
          credential: credentialOf(entry.auth, "access"),
          uid: uidOf(entry.auth),
          deviceId: deviceIdOf(entry.auth),
          signal: controller.signal,
        }
        let abortWake = () => {}
        const aborted = new Promise((resolve) => {
          abortWake = resolve
          controller.signal.addEventListener("abort", resolve, { once: true })
        })
        const settled = await Promise.race([
          Promise.allSettled([billing(creds), ledger(creds), benefits(entry.auth, { signal: controller.signal })]),
          aborted.then(() => null),
        ])
        controller.signal.removeEventListener("abort", abortWake)
        if (settled === null || controller.signal.aborted) {
          return timeoutReason()
            ? cancelledValue(entry, "账号信息读取超时", "timeout")
            : cancelledValue(entry, "账号信息读取已取消")
        }
        const ok = (i) => settled[i].status === "fulfilled"
        const okCount = [0, 1, 2].filter(ok).length
        const warnings = []
        const errors = []
        if (!ok(0)) {
          warnings.push("会员积分查询失败，请检查登录状态或稍后重试")
          errors.push("usage_failed")
        }
        if (!ok(1)) {
          warnings.push("积分流水暂未读取到")
          errors.push("ledger_failed")
        }
        if (!ok(2)) {
          warnings.push("活动权益查询失败，当前状态未知")
          errors.push("benefits_failed")
        }
        const flags = { degraded: okCount < 3, errors, timed_out: false }
        const value = {
          account: publicAccount(entry, now()),
          usage: ok(0) ? buildUsage(settled[0].value, { accountId: safeName(entry.auth), ledger: ok(1) ? settled[1].value : [] }) : null,
          ledger: ok(1) ? settled[1].value : [],
          benefits: ok(2) ? settled[2].value : null,
          checkin: ok(2) ? dailyCheckin() : { ...checkinUnknown(), errors: ["benefits_failed"] },
          warnings,
          ...flags,
          checkedAt: new Date(now()).toISOString(),
        }
        if (!okCount) {
          const stale = lastGood.get(slot)
          if (stale) {
            const readAt = new Date(stale.at).toISOString()
            return {
              ...stale.value,
              account: publicAccount(entry, now()),
              warnings: [...(stale.value.warnings || []), `本次读取失败，显示上次成功结果（读取时间 ${readAt}）`],
              stale: true,
              staleAt: readAt,
              degraded: true,
              errors,
              timed_out: false,
              checkedAt: new Date(now()).toISOString(),
            }
          }
          return value
        }
        if (controller.signal.aborted) {
          return timeoutReason()
            ? cancelledValue(entry, "账号信息读取超时", "timeout")
            : cancelledValue(entry, "账号信息读取已取消")
        }
        // 只有最新一轮能写缓存：被 refresh 顶掉的旧任务不许覆盖新结果。
        const at = now()
        if (latestSeq.get(id) === seq) {
          cache.set(id, { at, owner, epoch, value })
          lastGood.set(slot, { at, value })
          while (lastGood.size > 64) lastGood.delete(lastGood.keys().next().value)
        }
        return value
      } finally {
        clearTimeout(deadline)
        if (pending.get(id) === task) pending.delete(id)
      }
    })()
    pending.set(id, task)
    return ride(entry, signal, task)
  }
  async function check(id, options = {}) {
    const value = await details(id, { ...options, refresh: true })
    if (value?.cancelled) return value
    record({ action: "daily-check", account: value.account.name, outcome: value.warnings.length ? "partial" : "checked", message: value.checkin.message })
    return value
  }
  async function importLocal(signal) { return save(await localImport({ signal })) }
  async function importJson(input) { return save(parseAccountImport(input, now())) }
  const refreshCancelled = (code, error) => ({
    ambiguous: true,
    do_not_retry: true,
    code,
    error,
  })
  function rideRefresh(flight, signal) {
    if (!signal) return flight.visible
    if (signal.aborted) {
      return Promise.resolve(refreshCancelled("refresh_cancelled", "续期请求已取消"))
    }
    return Promise.race([
      flight.visible,
      new Promise((resolve) => {
        const onAbort = () => resolve(refreshCancelled("refresh_cancelled", "续期请求已取消"))
        signal.addEventListener("abort", onAbort, { once: true })
        const done = () => signal.removeEventListener("abort", onAbort)
        flight.visible.then(done, done)
      }),
    ])
  }
  const pidAlive = (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return error?.code === "EPERM"
    }
  }
  const lockPathOf = (claim) => join(lockRoot, `${digest(claim)}.lock`)
  async function acquireRefreshLock(claim, signal) {
    await mkdir(lockRoot, { recursive: true, mode: 0o700 })
    const file = lockPathOf(claim)
    const deadline = Date.now() + REFRESH_LOCK_WAIT_MS
    for (;;) {
      if (signal?.aborted) return { cancelled: true }
      try {
        const handle = await open(file, "wx", 0o600)
        try {
          await handle.writeFile(
            JSON.stringify({ pid: process.pid, claim, at: Date.now() }),
            "utf8",
          )
        } finally {
          await handle.close()
        }
        return { file }
      } catch (error) {
        if (error?.code !== "EEXIST") throw error
        let holder = null
        try {
          holder = JSON.parse(await readFile(file, "utf8"))
        } catch {
        }
        const stale =
          !holder ||
          !pidAlive(Number(holder.pid)) ||
          !Number.isFinite(Number(holder.at)) ||
          Date.now() - Number(holder.at) > REFRESH_DEADLINE_MS * 2
        if (stale) {
          await unlink(file).catch(() => {})
          continue
        }
        if (Date.now() >= deadline) return null
        await new Promise((resolve) => {
          let finished = false
          const finish = () => {
            if (finished) return
            finished = true
            clearTimeout(timer)
            signal?.removeEventListener("abort", finish)
            resolve()
          }
          const timer = setTimeout(finish, 100)
          timer.unref?.()
          signal?.addEventListener("abort", finish, { once: true })
        })
      }
    }
  }
  async function releaseRefreshLock(lock) {
    if (lock?.file) await unlink(lock.file).catch(() => {})
  }
  async function refresh(id, options = {}) {
    const entry = await find(id)
    const token = String(entry.auth.refresh ?? "")
    if (!token) throw Object.assign(new Error("这个账号没有可用的续期凭据，请重新登录"), { code: "no_refresh_token" })
    // 幂等键用 refresh_token 而不是 uid：同一账号换了令牌就是另一笔写入。
    const claim = `${id}:${digest(token)}`
    const signal = options?.signal
    const active = refreshFlights.get(claim)
    if (active) return rideRefresh(active, signal)
    const blocked = refreshBlocked.get(claim)
    if (blocked && blocked.until > now()) return blocked.value
    if (blocked) refreshBlocked.delete(claim)
    if (signal?.aborted) return refreshCancelled("refresh_cancelled", "续期请求已取消")

    const crossLock = await acquireRefreshLock(claim, signal)
    if (crossLock?.cancelled) return refreshCancelled("refresh_cancelled", "续期请求已取消")
    if (!crossLock) {
      return refreshCancelled(
        "refresh_in_flight",
        "另一个 Magpie 进程正在续期这个账号；请稍后刷新，不要重复点续期",
      )
    }
    try {
      const current = await find(id)
      if (current.auth.access !== entry.auth.access) {
        await releaseRefreshLock(crossLock)
        return publicAccount(current, now())
      }
    } catch (error) {
      await releaseRefreshLock(crossLock)
      throw error
    }

    const controller = new AbortController()
    const deadline = setTimeout(
      () => controller.abort(new DOMException("账号续期超时", "TimeoutError")),
      REFRESH_DEADLINE_MS,
    )
    deadline.unref?.()
    const abortValue = () =>
      controller.signal.reason?.name === "TimeoutError"
        ? refreshCancelled("refresh_timeout", "续期超时；refresh_token 可能已经轮换，请重新登录")
        : refreshCancelled("refresh_cancelled", "续期已取消；refresh_token 可能已经轮换，请重新登录")
    const flight = { claim, controller, work: null, visible: null }
    let resolveAborted
    const onControllerAbort = () => {
      const value = abortValue()
      if (controller.signal.reason?.name === "TimeoutError") {
        refreshBlocked.set(claim, { until: now() + REFRESH_DEADLINE_MS, value })
        if (refreshFlights.get(claim) === flight) refreshFlights.delete(claim)
      }
      resolveAborted?.(value)
    }
    const aborted = new Promise((resolve) => {
      resolveAborted = resolve
      controller.signal.addEventListener("abort", onControllerAbort, { once: true })
    })

    const work = Promise.resolve().then(async () => {
      try {
        if (controller.signal.aborted) return abortValue()
        let dispatched = false
        let next
        try {
          dispatched = true
          next = await renew(entry.auth, { signal: controller.signal })
        } catch (e) {
          if (controller.signal.aborted) return abortValue()
          const status = Number(e?.upstreamStatus || e?.status || 0)
          const definite = status === 400 || status === 401 || status === 403
          // 已发出的轮换请求失败：上游可能已经把 refresh_token 换掉了，
          // 再点一次就是拿废令牌打上游，所以必须给机器可读的 do_not_retry。
          throw Object.assign(
            new Error(
              definite
                ? "续期凭据已失效，请在工作台重新登录"
                : "续期结果未知，refresh_token 可能已经轮换；请重新登录，不要重复点续期",
            ),
            {
              code: definite ? "refresh_rejected" : "refresh_ambiguous",
              ambiguous: !definite,
              do_not_retry: true,
            },
          )
        }
        if (closed) return abortValue()
        if (!next?.access) throw new Error("尚未取得续期凭据，请重新登录")
        const live = await find(id)
        if (live.auth.access !== entry.auth.access) throw new Error("账号状态已更新，请刷新工作台后重试")
        const saved = await save({ ...entry.auth, ...next, uid: entry.auth.uid }, entry)
        // 请求已发出后取消：上游的一次性 token 可能已经轮换，迟到的成功结果仍要落盘，
        // 否则本地拿着旧 token 再点一次才是真正的重复轮换。
        return controller.signal.aborted && dispatched ? abortValue() : saved
      } finally {
        clearTimeout(deadline)
        controller.signal.removeEventListener("abort", onControllerAbort)
        await releaseRefreshLock(crossLock)
        // 只有真正发起轮换的这一轮能释放 claim；调用方先取消时仍保留到 renew 落地，
        // 避免同一实例马上拿旧 refresh_token 再转一次。
        if (refreshFlights.get(claim) === flight) refreshFlights.delete(claim)
      }
    })
    flight.work = work
    flight.visible = Promise.race([work, aborted])
    refreshFlights.set(claim, flight)
    return rideRefresh(flight, signal)
  }
  async function finish(job, value) {
    if (job.running) throw new Error("登录正在完成，请稍候")
    job.running = true
    try {
      const result = await job.flow.callback(value, { signal: job.controller.signal })
      if (job.controller.signal.aborted) throw new Error("登录已取消或已过期")
      await save(result)
      job.status = "done"; record({ action: "browser-login", outcome: "done" })
    } catch { job.status = "failed"; job.error = "登录未完成，请重新发起华为登录" }
    finally { job.running = false; clearTimeout(job.timer); if (activeLogin === job.id) activeLogin = null; delete job.flow; delete job.url }
    return { id: job.id, status: job.status, error: job.error }
  }
  async function startLogin(mode = "browser") {
    if (activeLogin) throw new Error("已有登录流程等待完成，请完成或取消后再试")
    const id = randomUUID(), controller = new AbortController()
    activeLogin = id
    let flow
    try {
      flow = await (mode === "qr" ? qrLogin : login)({ signal: controller.signal })
    } catch (e) { activeLogin = null; controller.abort(); throw e }
    const job = { id, status: "waiting", method: flow.method, url: flow.url, flow, controller, instructions: flow.instructions }
    job.timer = setTimeout(() => { controller.abort(); job.status = "expired"; delete job.flow; delete job.url; if(activeLogin === id) activeLogin = null }, 10 * 60_000)
    job.timer.unref?.()
    jobs.set(id, job)
    while (jobs.size > 20) { const key = [...jobs.keys()].find(k => k !== activeLogin); if(!key) break; jobs.delete(key) }
    if (flow.method === "auto") void finish(job)
    return { id, status: job.status, method: flow.method, url: flow.url, instructions: flow.instructions }
  }
  async function callback(id, value) {
    const job = jobs.get(id)
    if (!job || job.status !== "waiting" || !job.flow) throw new Error("登录流程已经结束，请重新发起")
    if (job.method !== "code") throw new Error("该登录流程由浏览器自动回调，请稍候")
    return finish(job, value)
  }
  function cancelLogin(id) {
    const job = jobs.get(id)
    if (job?.status === "waiting") { job.controller.abort(); clearTimeout(job.timer); job.status = "cancelled"; delete job.flow; delete job.url; if(activeLogin === id) activeLogin = null }
    return { status: job?.status || "missing" }
  }
  function close() {
    closed = true
    for (const job of jobs.values()) {
      clearTimeout(job.timer)
      job.controller.abort()
    }
    for (const flight of refreshFlights.values()) {
      flight.controller.abort(new DOMException("工作台已关闭", "AbortError"))
    }
    refreshFlights.clear()
    refreshBlocked.clear()
    activeLogin = null
  }
  return { state, details, check, importLocal, importJson, refresh, startLogin, callback, cancelLogin, close }
}
