import test, { after } from "node:test"
import assert from "node:assert/strict"

import { startPanelServer } from "../src/panel-server.mjs"

const fakeManager = {
  closes: 0,
  loginModes: [],
  async state() {
    return { version: "1.0.0", accounts: [{ id: "a1", name: "小艺Work 200****5621" }], models: [], checkin: { outcome: "inactive", message: "无活动" }, history: [], jobs: [] }
  },
  async details(id) {
    if (id === "boom") throw new Error("bc-secret-credential 上游返回 401")
    return { account: { id }, benefits: [], ledger: [], warnings: [] }
  },
  async check(id) {
    return this.details(id)
  },
  async importLocal() {
    return { id: "a1" }
  },
  async importJson() {
    return { id: "a1" }
  },
  async refresh() {
    return { id: "a1" }
  },
  async startLogin(mode) {
    fakeManager.loginModes.push(mode)
    return { id: "j1", status: "waiting", method: "code", url: "https://oauth.example/x", instructions: "扫码引导" }
  },
  async callback() {
    return { id: "j1", status: "done" }
  },
  cancelLogin() {
    return { status: "cancelled" }
  },
  close() {
    fakeManager.closes += 1
  },
}

const server = await startPanelServer({ manager: fakeManager, port: 0 })
const base = server.address
after(() => server.close())

function tokenOf(html) {
  const hit = /const WORKSPACE_TOKEN="([0-9a-f]{64})"/.exec(html)
  assert.ok(hit, "页面必须内联一次性工作台令牌")
  return hit[1]
}

test("工作台只监听本机，返回插件身份", async () => {
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/)
  const res = await fetch(`${base}/api/hello`)
  assert.equal(res.status, 200)
  assert.equal((await res.json()).plugin, "magpie-xiaoyiwork-unified")
})

test("页面：带 CSP、内联样式与一次性令牌，且不留模板占位符", async () => {
  const res = await fetch(`${base}/`)
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-security-policy"), /default-src 'none'/)
  assert.match(res.headers.get("content-security-policy"), /connect-src 'self'/)
  const html = await res.text()
  assert.equal(html.includes("/*APP_CSS*/"), false)
  assert.equal(html.includes("/*APP_JS*/"), false)
  assert.match(html, /小艺Work/)
  assert.match(tokenOf(html), /^[0-9a-f]{64}$/)
})

test("API 必须带页面令牌：没有或错误的令牌一律 403", async () => {
  const none = await fetch(`${base}/api/state`)
  assert.equal(none.status, 403)
  const wrong = await fetch(`${base}/api/state`, { headers: { "X-Xiaoyi-Token": "0".repeat(64) } })
  assert.equal(wrong.status, 403)
})

test("带正确令牌可以读取工作台状态，但不回传凭据", async () => {
  const token = tokenOf(await (await fetch(`${base}/`)).text())
  const res = await fetch(`${base}/api/state`, { headers: { "X-Xiaoyi-Token": token } })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.accounts[0].id, "a1")
  assert.equal(JSON.stringify(body).includes("bc-"), false)
})

test("Host 头不匹配时拒绝，防 DNS rebinding", async () => {
  const { request } = await import("node:http")
  const status = await new Promise((resolve, reject) => {
    const port = new URL(base).port
    const req = request(
      { host: "127.0.0.1", port, path: "/api/hello", headers: { Host: "evil.example:80" } },
      (res) => {
        res.resume()
        resolve(res.statusCode)
      },
    )
    req.on("error", reject)
    req.end()
  })
  assert.equal(status, 403)
})

test("跨站 Origin 被拒绝；沙箱页面的 null Origin 允许并回显", async () => {
  const token = tokenOf(await (await fetch(`${base}/`)).text())
  const cross = await fetch(`${base}/api/state`, { headers: { "X-Xiaoyi-Token": token, Origin: "https://evil.example" } })
  assert.equal(cross.status, 403)
  const nullOrigin = await fetch(`${base}/api/state`, { headers: { "X-Xiaoyi-Token": token, Origin: "null" } })
  assert.equal(nullOrigin.status, 200)
  assert.equal(nullOrigin.headers.get("access-control-allow-origin"), "null")
})

test("接口错误不回显上游细节与凭据", async () => {
  const token = tokenOf(await (await fetch(`${base}/`)).text())
  const res = await fetch(`${base}/api/details`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Xiaoyi-Token": token },
    body: JSON.stringify({ id: "boom" }),
  })
  assert.equal(res.status, 400)
  const body = await res.json()
  assert.equal(body.error, "操作未完成，请检查登录状态、输入内容或连接后重试")
  assert.equal(JSON.stringify(body).includes("bc-secret"), false)
})

test("导入内容只接受 JSON，且限制体积", async () => {
  const token = tokenOf(await (await fetch(`${base}/`)).text())
  const wrongType = await fetch(`${base}/api/import/json`, {
    method: "POST",
    headers: { "Content-Type": "text/plain", "X-Xiaoyi-Token": token },
    body: "{}",
  })
  assert.equal(wrongType.status, 415)

  const tooBig = await fetch(`${base}/api/import/json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Xiaoyi-Token": token },
    body: JSON.stringify({ account: "x".repeat(200 * 1024) }),
  })
  assert.equal(tooBig.status, 413)
})

test("未知接口 404，方法不对 405", async () => {
  const token = tokenOf(await (await fetch(`${base}/`)).text())
  const unknown = await fetch(`${base}/api/nope`, { method: "POST", headers: { "Content-Type": "application/json", "X-Xiaoyi-Token": token }, body: "{}" })
  assert.equal(unknown.status, 404)
  const wrongMethod = await fetch(`${base}/api/details`, { headers: { "X-Xiaoyi-Token": token } })
  assert.equal(wrongMethod.status, 405)
})

test("关闭工作台会同时通知 manager 收尾", async () => {
  const extra = await startPanelServer({ manager: fakeManager, port: 0 })
  await extra.close()
  assert.ok(fakeManager.closes >= 1)
})

test("登录入口：mode=qr 走扫码流程，缺省走浏览器流程", async () => {
  const token = tokenOf(await (await fetch(`${base}/`)).text())
  const post = (body) =>
    fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Xiaoyi-Token": token },
      body: JSON.stringify(body),
    })
  assert.equal((await post({ mode: "qr" })).status, 200)
  assert.equal((await post({})).status, 200)
  assert.deepEqual(fakeManager.loginModes.slice(-2), ["qr", "browser"])
})

test("多个宿主抢同一端口：占用者是本插件时复用，不报错也不重复绑定", async () => {
  const { createServer } = await import("node:http")
  // 模拟另一个 magpie 宿主已经把工作台绑在该端口上
  const other = createServer((req, res) => {
    if (req.url === "/api/hello") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ plugin: "magpie-xiaoyiwork-unified", version: "test" }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve))
  const port = other.address().port
  try {
    const reused = await startPanelServer({ manager: fakeManager, port })
    assert.equal(reused.reused, true, "占用者是本插件时应复用")
    assert.equal(reused.address, `http://127.0.0.1:${port}`)
    await reused.close()
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/hello`)).status, 200, "复用的句柄关闭不应停掉原实例")
  } finally {
    await new Promise((resolve) => other.close(resolve))
  }
})

test("端口被别的程序占用：明确报错，不冒充就绪", async () => {
  const { createServer } = await import("node:http")
  const other = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ plugin: "someone-else" }))
  })
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve))
  const port = other.address().port
  try {
    await assert.rejects(() => startPanelServer({ manager: fakeManager, port }), (err) => err.code === "EADDRINUSE")
  } finally {
    await new Promise((resolve) => other.close(resolve))
  }
})

test("/api/hello 报 package.json 的真实版本", async () => {
  const body = await (await fetch(`${base}/api/hello`)).json()
  const pkg = JSON.parse(await (await import("node:fs/promises")).readFile(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(body.version, pkg.version)
})
