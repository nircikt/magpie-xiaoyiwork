import test, { after } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"

import { startPanelServer, panelIdentity } from "../src/panel-server.mjs"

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

test("工作台：CSP 禁止嵌套、Origin 白名单放行、OPTIONS 带 ACAO", async () => {
  const res = await fetch(`${base}/`, { headers: { Origin: `http://localhost:${new URL(base).port}` } })
  assert.match(res.headers.get("content-security-policy"), /frame-ancestors 'none'/)
  assert.equal(res.headers.get("x-frame-options"), "DENY")
  const pre = await fetch(`${base}/api/hello`, {
    method: "OPTIONS",
    headers: {
      Origin: `http://localhost:${new URL(base).port}`,
      "Access-Control-Request-Method": "POST",
    },
  })
  assert.ok(pre.headers.get("access-control-allow-origin")?.length)
  assert.match((pre.headers.get("vary") || "").toLowerCase(), /origin/)
})

test("页面卸载主动释放令牌，不等 6 小时 TTL", async () => {
  const before = server.stats().tokens
  const page = await fetch(`${base}/`)
  const token = tokenOf(await page.text())
  assert.equal(server.stats().tokens, before + 1)

  const released = await fetch(`${base}/api/token/release`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Xiaoyi-Token": token },
    body: "{}",
  })
  assert.equal(released.status, 200)
  assert.equal(server.stats().tokens, before)

  const denied = await fetch(`${base}/api/state`, { headers: { "X-Xiaoyi-Token": token } })
  assert.equal(denied.status, 403)
})

test("fallback 端口释放后，下一次启动自动迁回请求端口", async () => {
  const blocker = createServer((_req, res) => res.end("busy"))
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve))
  const requested = blocker.address().port
  const manager = { ...fakeManager }
  try {
    const first = await startPanelServer({ manager, port: requested })
    assert.notEqual(first.port, requested)

    await new Promise((resolve) => blocker.close(resolve))
    const second = await startPanelServer({ manager, port: requested })
    assert.equal(second.port, requested)
    await second.close()
  } finally {
    try {
      blocker.close()
    } catch {
    }
  }
})

test("工作台：嵌入型请求不给页面令牌，防远程 no-cors 灌满令牌池", async () => {
  const res = await fetch(`${base}/`, {
    headers: { "Sec-Fetch-Dest": "image", "Sec-Fetch-Site": "cross-site" },
  })
  assert.equal(res.status, 403)
  const body = await res.json()
  assert.equal(body.code, "not_document")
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

test("跨站 Origin 与 null Origin 一律拒绝，且不回 ACAO", async () => {
  const token = tokenOf(await (await fetch(`${base}/`)).text())
  for (const origin of ["https://evil.example", "null", "http://localhost:17356"]) {
    const res = await fetch(`${base}/api/state`, { headers: { "X-Xiaoyi-Token": token, Origin: origin } })
    assert.equal(res.status, 403, `Origin ${origin} 必须拒绝`)
    assert.equal(res.headers.get("access-control-allow-origin"), null)
  }
  const missing = await fetch(`${base}/api/state`, { headers: { "X-Xiaoyi-Token": token } })
  assert.equal(missing.status, 200, "同源顶文档无 Origin 必须可用")
})

test("页面令牌每页独立，旧页面仍可用", async () => {
  const html1 = await (await fetch(`${base}/`)).text()
  const html2 = await (await fetch(`${base}/`)).text()
  const t1 = tokenOf(html1)
  const t2 = tokenOf(html2)
  assert.notEqual(t1, t2)
  for (const token of [t1, t2]) {
    const res = await fetch(`${base}/api/state`, { headers: { "X-Xiaoyi-Token": token } })
    assert.equal(res.status, 200)
  }
})

test("页脚版本跟随 package.json", async () => {
  const html = await (await fetch(`${base}/`)).text()
  const pkg = JSON.parse(await (await import("node:fs/promises")).readFile(new URL("../package.json", import.meta.url), "utf8"))
  const hit = /<span id="app-version">([^<]+)<\/span>/.exec(html)
  assert.ok(hit, "页脚要有 #app-version")
  assert.equal(hit[1], `v${pkg.version}`)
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

test("同一 manager 同一端口幂等启动：返回同一监听，不新增端口", async () => {
  const { createServer } = await import("node:http")
  const probe = createServer()
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  const manager = { ...fakeManager, closes: 0 }
  const first = await startPanelServer({ manager, port })
  const second = await startPanelServer({ manager, port })
  assert.equal(second, first)
  assert.equal((await fetch(`${first.address}/api/hello`)).status, 200)
  await first.close()
})

test("热重载：新 manager 接管同一端口，旧本地监听被关闭", async () => {
  const { createServer } = await import("node:http")
  const probe = createServer()
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  const oldManager = {
    ...fakeManager,
    closes: 0,
    close() { this.closes += 1 },
  }
  const newManager = {
    ...fakeManager,
    closes: 0,
    async state() {
      return { ...(await fakeManager.state()), accounts: [{ id: "new" }] }
    },
  }
  const first = await startPanelServer({ manager: oldManager, port })
  const second = await startPanelServer({ manager: newManager, port })
  assert.notEqual(second, first)
  assert.equal(first.closed, true)
  assert.equal(second.port, port)
  assert.equal(oldManager.closes, 1)
  const token = tokenOf(await (await fetch(`${second.address}/`)).text())
  const state = await (await fetch(`${second.address}/api/state`, { headers: { "X-Xiaoyi-Token": token } })).json()
  assert.equal(state.accounts[0].id, "new")
  await second.close()
})

test("模块重载后仍能接管旧监听，不退回端口顺延", async () => {
  const { createServer } = await import("node:http")
  const probe = createServer()
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  const reloaded = await import(`../src/panel-server.mjs?reload=${Date.now()}`)
  const first = await startPanelServer({ manager: { ...fakeManager }, port })
  const second = await reloaded.startPanelServer({ manager: { ...fakeManager }, port })
  assert.equal(second.port, port)
  assert.equal(second.fallbackFrom, null)
  assert.equal(first.closed, true)
  await second.close()
})

test("fallback 后重复启动同一 manager：复用原 fallback 端口，不再向后累积", async () => {
  const { createServer } = await import("node:http")
  const other = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ plugin: "someone-else" }))
  })
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve))
  const port = other.address().port
  const manager = { ...fakeManager, closes: 0 }
  try {
    const first = await startPanelServer({ manager, port })
    assert.equal(first.fallbackFrom, port)
    const second = await startPanelServer({ manager, port })
    assert.equal(second, first)
    assert.equal(second.port, first.port)
    await first.close()
  } finally {
    other.closeAllConnections?.()
    await new Promise((resolve) => other.close(resolve))
  }
})

test("dispose 幂等关闭监听；浏览器断开时取消经理续期", async () => {
  let seenSignal
  let abortedResolve
  const aborted = new Promise((resolve) => { abortedResolve = resolve })
  const manager = {
    ...fakeManager,
    closes: 0,
    async refresh(_id, opts) {
      seenSignal = opts.signal
      return new Promise((resolve) => {
        opts.signal.addEventListener("abort", () => {
          abortedResolve()
          resolve({ cancelled: true })
        }, { once: true })
      })
    },
  }
  const handle = await startPanelServer({ manager, port: 0 })
  const token = tokenOf(await (await fetch(`${handle.address}/`)).text())
  const ac = new AbortController()
  const pending = fetch(`${handle.address}/api/` + "refresh", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Xiaoyi-Token": token },
    body: JSON.stringify({ id: "a1" }),
    signal: ac.signal,
  }).catch(() => null)
  setTimeout(() => ac.abort(), 20)
  await pending
  await aborted
  assert.equal(seenSignal.aborted, true)
  await handle.dispose()
  await handle.dispose()
  assert.equal(handle.closed, true)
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

test("多个宿主抢同一端口：同插件+同版本+同存储身份才复用", async () => {
  const { createServer } = await import("node:http")
  const identity = await panelIdentity()
  const other = createServer((req, res) => {
    if (req.url === "/api/hello") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(identity))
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
    other.closeAllConnections?.()
    await new Promise((resolve) => other.close(resolve))
  }
})

test("端口被同插件但版本/存储身份不符者占用：不复用，顺延到下一个端口就绪", async () => {
  const { createServer } = await import("node:http")
  const identity = await panelIdentity()
  const other = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ...identity, version: "0.0.0", storage: "alien" }))
  })
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve))
  const port = other.address().port
  try {
    const handle = await startPanelServer({ manager: fakeManager, port })
    assert.equal(handle.reused, false, "身份不符的占用者不能被复用")
    assert.equal(handle.fallbackFrom, port)
    assert.notEqual(handle.port, port, "必须在别的端口真正监听，不能假装就绪")
    assert.equal((await fetch(`http://127.0.0.1:${handle.port}/api/hello`)).status, 200)
    await handle.close()
  } finally {
    other.closeAllConnections?.()
    await new Promise((resolve) => other.close(resolve))
  }
})

test("占用者退出后不再返回缓存的死 follower", async () => {
  const { createServer } = await import("node:http")
  const identity = await panelIdentity()
  const other = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify(identity))
  })
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve))
  const port = other.address().port
  const follower = await startPanelServer({ manager: fakeManager, port })
  assert.equal(follower.reused, true)
  other.closeAllConnections?.()
  await new Promise((resolve) => other.close(resolve))
  const fresh = await startPanelServer({ manager: fakeManager, port })
  assert.notEqual(fresh, follower)
  assert.equal(fresh.reused, false)
  assert.equal((await fetch(`${fresh.address}/api/hello`)).status, 200)
  await fresh.close()
})

test("端口被别的程序占用：顺延端口但不冒充就绪", async () => {
  const { createServer } = await import("node:http")
  const other = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ plugin: "someone-else" }))
  })
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve))
  const port = other.address().port
  try {
    const handle = await startPanelServer({ manager: fakeManager, port })
    assert.equal(handle.reused, false)
    assert.equal(handle.fallbackFrom, port)
    assert.notEqual(handle.port, port)
    assert.equal((await fetch(`http://127.0.0.1:${handle.port}/api/hello`)).status, 200)
    await handle.close()
  } finally {
    other.closeAllConnections?.()
    await new Promise((resolve) => other.close(resolve))
  }
})

test("/api/hello 报 package.json 的真实版本", async () => {
  const body = await (await fetch(`${base}/api/hello`)).json()
  const pkg = JSON.parse(await (await import("node:fs/promises")).readFile(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(body.version, pkg.version)
})
