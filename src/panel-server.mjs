import { createServer } from "node:http"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { readFile } from "node:fs/promises"

const servers = new Map()
const equal = (a,b) => { const x=Buffer.from(String(a || "")), y=Buffer.from(b); return x.length === y.length && timingSafeEqual(x,y) }

// 是否已经有一个本插件的工作台占着该端口（其它宿主实例绑的）。
async function oursOn(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/hello`, { signal: AbortSignal.timeout(1500) })
    if (!res.ok) return false
    const body = await res.json()
    return body?.plugin === "magpie-xiaoyiwork-unified"
  } catch {
    return false
  }
}

async function packageVersion() {
  try {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
    return String(pkg.version || "1.0.0")
  } catch {
    return "1.0.0"
  }
}
async function jsonBody(req) {
  if (!String(req.headers["content-type"] || "").startsWith("application/json")) throw Object.assign(new Error("请使用 JSON 请求"), { status: 415 })
  const chunks = []; let length = 0
  for await (const chunk of req) { length += chunk.length; if (length > 128 * 1024) throw Object.assign(new Error("导入内容超过 128 KiB"), { status: 413 }); chunks.push(chunk) }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") } catch { throw Object.assign(new Error("JSON 格式需要检查"), {status:400}) }
}
export async function startPanelServer({ manager, port = 17356, host = "127.0.0.1" } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535 || host !== "127.0.0.1") throw new Error("工作台仅监听本机有效端口")
  if (port && servers.has(port)) return servers.get(port)
  const token = randomBytes(32).toString("hex")
  const [template, js, css] = await Promise.all(["app.html", "app.js", "style.css"].map(f => readFile(new URL(`../page/${f}`, import.meta.url), "utf8")))
  let actualPort = port
  const server = createServer(async (req,res) => {
    const expected = `127.0.0.1:${actualPort}`
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Referrer-Policy", "no-referrer")
    res.setHeader("Cache-Control", "no-store")
    const json = (status, data) => { res.writeHead(status, {"content-type":"application/json; charset=utf-8"}); res.end(JSON.stringify(data)) }
    if (req.headers.host !== expected) return json(403, {error:"请通过工作台本机地址访问"})
    const origin=req.headers.origin
    if (origin && origin !== "null" && origin !== `http://${expected}`) return json(403, {error:"请求来源不匹配"})
    if (origin === "null") { res.setHeader("Access-Control-Allow-Origin", "null"); res.setHeader("Vary", "Origin") }
    if (req.method === "OPTIONS") {
      res.writeHead(204, {"Access-Control-Allow-Methods":"GET,POST", "Access-Control-Allow-Headers":"Content-Type,X-Xiaoyi-Token"}); res.end(); return
    }
    let path
    try { path = new URL(req.url, `http://${expected}`).pathname } catch { return json(400, {error:"地址格式需要检查"}) }
    if (req.method === "GET" && (path === "/" || path.endsWith("/index.html"))) {
      res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' http://${expected}; img-src data:; base-uri 'none'; form-action 'none'`)
      res.writeHead(200, {"content-type":"text/html; charset=utf-8"})
      res.end(template.replace("/*APP_CSS*/",css).replace("/*APP_JS*/", `const WORKSPACE_TOKEN=${JSON.stringify(token)};\n`+js)); return
    }
    if (path === "/api/hello" && req.method === "GET") return json(200, {plugin:"magpie-xiaoyiwork-unified",version:await packageVersion()})
    if (!equal(req.headers["x-xiaoyi-token"],token)) return json(403, {error:"工作台会话需要刷新"})
    try {
      if (path === "/api/state" && req.method === "GET") return json(200, await manager.state())
      if (req.method !== "POST") return json(405, {error:"请使用 POST 执行操作"})
      const body = await jsonBody(req)
      const signal = AbortSignal.timeout(45_000)
      const routes = {
        "/api/details": () => manager.details(body.id, {refresh: body.refresh === true, signal}),
        "/api/check": () => manager.check(body.id, {signal}),
        "/api/import/local": () => manager.importLocal(signal),
        "/api/import/json": () => manager.importJson(body.account),
        "/api/refresh": () => manager.refresh(body.id),
        "/api/login": () => manager.startLogin(body.mode === "qr" ? "qr" : "browser"),
        "/api/login/callback": () => manager.callback(body.id, body.value),
        "/api/login/cancel": () => manager.cancelLogin(body.id),
      }
      if (!Object.hasOwn(routes,path)) return json(404, {error:"没有这个工作台操作"})
      json(200, await routes[path]())
    } catch (e) {
      // Never reflect upstream bodies or imported credentials in an HTTP response.
      const messages = ["请选择仍然存在的小艺Work 账号","已有登录流程等待完成，请完成或取消后再试","账号 JSON 需要有效的 access、uid、deviceId、expires（毫秒时间戳）","此环境未连接 Magpie 的账号保存接口，请从 Magpie 打开插件"]
      json(Number(e.status) || 400, {error: messages.includes(e.message) ? e.message : "操作未完成，请检查登录状态、输入内容或连接后重试"})
    }
  })
  let reused = false
  try {
    await new Promise((resolve,reject) => { server.once("error",reject); server.listen(port,host,resolve) })
  } catch (error) {
    try { server.close() } catch {}
    // magpie 会起多个插件宿主；只有一个能绑端口。若占用者就是我们的工作台，
    // 直接复用（页面照常可用），不把它当成故障。
    if (error?.code !== "EADDRINUSE" || !port || !(await oursOn(port))) throw error
    reused = true
  }
  if (reused) {
    const handle = { port, address:`http://${host}:${port}`, reused: true, close: async () => {} }
    servers.set(port,handle)
    return handle
  }
  actualPort=server.address()?.port ?? port
  server.unref()
  const handle = { port: actualPort, address:`http://${host}:${actualPort}`, reused: false, close: async () => { manager.close(); servers.delete(actualPort); server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)) } }
  servers.set(actualPort,handle)
  server.on("error",()=>{})
  return handle
}
