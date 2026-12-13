import { createServer } from "node:http"
import { createHash, randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

const PLUGIN = "magpie-xiaoyiwork-unified"
const servers = new Map()

// 账号库位置是本机侧存储身份；只暴露短哈希，不把路径写进 hello 响应。
export function storageIdentity() {
  const base = String(process.env.MAGPIE_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie"))
  return createHash("sha256").update(base).digest("hex").slice(0, 16)
}

async function packageVersion() {
  try {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
    return String(pkg.version || "1.0.0")
  } catch {
    return "1.0.0"
  }
}

export async function panelIdentity() {
  return { plugin: PLUGIN, version: await packageVersion(), storage: storageIdentity() }
}

async function oursOn(port, identity) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/hello`, { signal: AbortSignal.timeout(1500) })
    if (!res.ok) return false
    const body = await res.json()
    return body?.plugin === identity.plugin && body?.version === identity.version && body?.storage === identity.storage
  } catch {
    return false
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
  const identity = await panelIdentity()
  if (port && servers.has(port)) {
    const cached = servers.get(port)
    // 缓存句柄只有在占用者仍是同版本、同账号库的本插件工作台时才有效。
    if (await oursOn(port, identity)) return cached
    if (servers.get(port) === cached) servers.delete(port)
  }
  const [template, js, css] = await Promise.all(["app.html", "app.js", "style.css"].map(f => readFile(new URL(`../page/${f}`, import.meta.url), "utf8")))
  const pageTemplate = template
    .replace(/(<span id="app-version">)v[^<]*(<\/span>)/, `$1v${identity.version}$2`)
    .replace(/小艺Work · v[^<]*/, `小艺Work · v${identity.version}`)
  // 每页独立令牌：没有跨页面共享的会话密钥；页面关闭即自然失效。
  const tokens = new Set()
  const issueToken = () => {
    const token = randomBytes(32).toString("hex")
    tokens.add(token)
    while (tokens.size > 128) tokens.delete(tokens.values().next().value)
    return token
  }
  let actualPort = port
  const server = createServer(async (req,res) => {
    const expected = `127.0.0.1:${actualPort}`
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Referrer-Policy", "no-referrer")
    res.setHeader("Cache-Control", "no-store")
    const json = (status, data) => { res.writeHead(status, {"content-type":"application/json; charset=utf-8"}); res.end(JSON.stringify(data)) }
    if (req.headers.host !== expected) return json(403, {error:"请通过工作台本机地址访问"})
    // 只有同源（含无 Origin 的本机顶文档）可通过；null / 外部 Origin 一律拒绝，且不回 ACAO。
    const origin = req.headers.origin
    if (origin && origin !== `http://${expected}`) return json(403, {error:"请求来源不匹配"})
    if (req.method === "OPTIONS") {
      res.writeHead(204, {"Access-Control-Allow-Methods":"GET,POST", "Access-Control-Allow-Headers":"Content-Type,X-Xiaoyi-Token"}); res.end(); return
    }
    let path
    try { path = new URL(req.url, `http://${expected}`).pathname } catch { return json(400, {error:"地址格式需要检查"}) }
    if (req.method === "GET" && (path === "/" || path.endsWith("/index.html"))) {
      const token = issueToken()
      res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' http://${expected}; img-src data:; base-uri 'none'; form-action 'none'`)
      res.writeHead(200, {"content-type":"text/html; charset=utf-8"})
      res.end(pageTemplate.replace("/*APP_CSS*/",css).replace("/*APP_JS*/", `const WORKSPACE_TOKEN=${JSON.stringify(token)};\n`+js)); return
    }
    if (path === "/api/hello" && req.method === "GET") return json(200, identity)
    if (!tokens.has(String(req.headers["x-xiaoyi-token"] || ""))) return json(403, {error:"工作台会话需要刷新"})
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
    // 多宿主抢端口：仅当占用者确认为同版本、同账号库的本插件工作台时复用。
    if (error?.code !== "EADDRINUSE" || !port || !(await oursOn(port, identity))) throw error
    reused = true
  }
  if (reused) {
    const handle = { port, address:`http://${host}:${port}`, reused: true, close: async () => { if (servers.get(port) === handle) servers.delete(port) } }
    servers.set(port,handle)
    return handle
  }
  actualPort=server.address()?.port ?? port
  server.unref()
  const handle = { port: actualPort, address:`http://${host}:${actualPort}`, reused: false, close: async () => { manager.close(); if (servers.get(actualPort) === handle) servers.delete(actualPort); server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)) } }
  servers.set(actualPort,handle)
  server.on("error",()=>{})
  return handle
}
