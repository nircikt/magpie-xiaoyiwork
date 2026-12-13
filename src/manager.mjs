import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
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
export function createManager({ client, accounts = readAccounts, login = beginBrowserLogin, qrLogin = beginQrLogin, localImport = importFromClient, renew = refreshAccount, billing = fetchBilling, ledger = fetchPointLedger, benefits = fetchBenefits, now = () => Date.now() } = {}) {
  const cache = new Map(), pending = new Map(), epochs = new Map(), lastGood = new Map(), jobs = new Map(), history = []
  let activeLogin = null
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
  const cancelledValue = (entry, reason) => ({
    account: publicAccount(entry, now()),
    usage: null,
    ledger: [],
    benefits: null,
    checkin: dailyCheckin(),
    warnings: [],
    cancelled: true,
    reason: String(reason || "调用方已取消"),
    checkedAt: new Date(now()).toISOString(),
  })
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
    if (!refresh && hit && hit.owner === owner && hit.epoch === epoch && now() - hit.at < 60_000) return hit.value

    const active = pending.get(id)
    if (active && active.owner === owner && active.epoch === epoch) {
      attachSignal(active, signal)
      return active.work
    }

    const controller = new AbortController()
    const active2 = { owner, epoch, controller, signals: new Map(), work: null }
    attachSignal(active2, signal)
    const sources = [controller.signal, ...active2.signals.keys()]
    const combined = AbortSignal.any(sources)
    let abortWake = () => {}
    const aborted = new Promise(resolve => {
      abortWake = resolve
      combined.addEventListener("abort", resolve, { once: true })
    })

    active2.work = (async () => {
      try {
        const creds = {
          credential: credentialOf(entry.auth, "access"),
          uid: uidOf(entry.auth),
          deviceId: deviceIdOf(entry.auth),
          signal: combined,
        }
        const settled = await Promise.race([
          Promise.allSettled([billing(creds), ledger(creds), benefits(entry.auth, { signal: combined })]),
          aborted.then(() => null),
        ])
        combined.removeEventListener("abort", abortWake)
        if (settled === null || combined.aborted) return cancelledValue(entry, "账号信息读取已取消")
        const ok = i => settled[i].status === "fulfilled"
        const okCount = [0, 1, 2].filter(ok).length
        const warnings = []
        if (!ok(0)) warnings.push("会员积分查询失败，请检查登录状态或稍后重试")
        if (!ok(1)) warnings.push("积分流水暂未读取到")
        if (!ok(2)) warnings.push("活动权益查询失败，当前状态未知")
        const value = {
          account: publicAccount(entry, now()),
          usage: ok(0) ? buildUsage(settled[0].value, { accountId: safeName(entry.auth), ledger: ok(1) ? settled[1].value : [] }) : null,
          ledger: ok(1) ? settled[1].value : [],
          benefits: ok(2) ? settled[2].value : null,
          checkin: dailyCheckin(),
          warnings,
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
              checkedAt: new Date(now()).toISOString(),
            }
          }
          return value
        }
        if (combined.aborted) return cancelledValue(entry, "账号信息读取已取消")
        const at = now()
        cache.set(id, { at, owner, epoch, value })
        lastGood.set(slot, { at, value })
        while (lastGood.size > 64) lastGood.delete(lastGood.keys().next().value)
        return value
      } finally {
        detachSignals(active2)
        if (pending.get(id) === active2) pending.delete(id)
      }
    })()
    pending.set(id, active2)
    return active2.work
  }
  async function check(id, options = {}) {
    const value = await details(id, { ...options, refresh: true })
    if (value?.cancelled) return value
    record({ action: "daily-check", account: value.account.name, outcome: value.warnings.length ? "partial" : "checked", message: value.checkin.message })
    return value
  }
  async function importLocal(signal) { return save(await localImport({ signal })) }
  async function importJson(input) { return save(parseAccountImport(input, now())) }
  async function refresh(id) {
    const entry = await find(id)
    const next = await renew(entry.auth)
    if (!next?.access) throw new Error("尚未取得续期凭据，请重新登录")
    const live = await find(id)
    if (live.auth.access !== entry.auth.access) throw new Error("账号状态已更新，请刷新工作台后重试")
    return save({ ...entry.auth, ...next, uid: entry.auth.uid }, entry)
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
  function close() { for(const job of jobs.values()) { clearTimeout(job.timer); job.controller.abort() } activeLogin = null }
  return { state, details, check, importLocal, importJson, refresh, startLogin, callback, cancelLogin, close }
}
