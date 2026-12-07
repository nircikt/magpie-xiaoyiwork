// 用演示数据在本机预览工作台，不需要登录、不碰真实账号。
import { startPanelServer } from "../src/panel-server.mjs"
import { staticModelTable } from "../src/models.mjs"
import { dailyCheckin } from "../src/benefits.mjs"

const models = Object.values(staticModelTable()).map((m) => ({
  id: m.id,
  name: m.name,
  rate: m.rate,
  attachment: m.attachment,
}))

const accounts = [
  { id: "demo-1", name: "小艺Work 200****5621", expires: new Date(Date.now() + 5 * 86400_000).toISOString(), status: "valid", renewable: true },
  { id: "demo-2", name: "小艺Work 备用账号", expires: new Date(Date.now() - 3600_000).toISOString(), status: "expired", renewable: false },
]

const detailsOf = (id) => ({
  account: accounts.find((a) => a.id === id),
  usage: {
    plan: "小艺体验版",
    windows: [
      { name: "会员积分（小艺体验版）", display: "剩余 200 / 总计 200 点（免费 200）", used: 0, amount: 0, limit: 200, unit: "点" },
      { name: "首月权益包", display: "剩余 1000 / 总计 1000 点 · 2026-12-16 23:59 到期", used: 0, amount: 0, limit: 1000, unit: "点", runsOutAt: "2026-12-16T15:59:00.000Z" },
    ],
  },
  benefits: [
    { id: "p1", name: "首月权益包", detail: "首月体验权益 · 剩余积分：1000", remaining: 1000, expires: "2026-12-16T15:59:00.000Z", status: "available" },
    { id: "p2", name: "鸿蒙有礼 · 标准版体验", detail: "剩余积分：1000", remaining: 1000, expires: "2027-02-28T15:59:59.000Z", status: "available" },
    { id: "p3", name: "双十一活动加赠", detail: "剩余积分：200", remaining: 200, expires: "2026-11-30T15:59:59.000Z", status: "expired" },
  ],
  ledger: [
    { change: 200, type: 3, bizTitle: "体验版会员新增", bizDescription: "有效期至：2026/12/31", createTime: "2026-12-01 00:00" },
    { change: -2.06, type: 12, bizTitle: "AI 对话消耗", bizDescription: "GLM-5.3-Flash", createTime: "2026-12-06 14:22" },
  ],
  checkin: dailyCheckin(),
  warnings: [],
  checkedAt: new Date().toISOString(),
})

const manager = {
  async state() {
    return {
      version: "1.0.0",
      accounts,
      models,
      checkin: dailyCheckin(),
      history: [
        { at: new Date().toISOString(), action: "login", account: accounts[0].name, outcome: "saved" },
        { at: new Date().toISOString(), action: "daily-check", account: accounts[0].name, outcome: "checked" },
      ],
      jobs: [],
    }
  },
  async details(id) {
    return detailsOf(id)
  },
  async check(id) {
    return detailsOf(id)
  },
  async importLocal() {
    return accounts[0]
  },
  async importJson() {
    return accounts[0]
  },
  async refresh() {
    return accounts[0]
  },
  async startLogin() {
    throw new Error("演示模式不发起真实登录")
  },
  async callback() {
    throw new Error("演示模式不发起真实登录")
  },
  cancelLogin() {
    return { status: "missing" }
  },
  close() {},
}

const server = await startPanelServer({ manager, port: 17399 })
console.log(`工作台预览：${server.address}`)
console.log("按 Ctrl+C 结束预览。")
// 预览模式保持事件循环存活（工作台服务本身是 unref 的，不拖住宿主进程）。
const keepAlive = setInterval(() => {}, 1 << 30)
process.on("SIGINT", async () => {
  clearInterval(keepAlive)
  await server.close()
  process.exit(0)
})
