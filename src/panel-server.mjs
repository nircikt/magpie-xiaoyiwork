import { createServer } from "node:http"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

const PLUGIN = "magpie-xiaoyiwork-unified"
const servers = new Map()

// 端口交接：探针要区分「确认是别人」和「还没探出来」，不能把一次网络抖动当成对方不存在。
const PROBE_TIMEOUT_MS = 1200
const PROBE_ATTEMPTS = 3
const PROBE_BACKOFF_MS = 150
// 请求端口被无关进程占着时，往后顺延尝试，避免「插件显示 on 但工作台零监听」。
const PORT_SCAN = 8
const TOKEN_TTL_MS = 6 * 60 * 60 * 1000
const TOKEN_LIMIT = 128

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.())

// 返回 match / alien / unknown 三态。unknown 表示三次探针都没给出答案，
// 调用方既不能据此复用，也不能据此断定端口可用。
export async function probePanel(port, identity, host = "127.0.0.1") {
  const authority = host === "::1" ? `[::1]:${port}` : `${host}:${port}`
  for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt += 1) {
    try {
      const res = await fetch(`http://${authority}/api/hello`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      })
      if (!res.ok) return "alien"
      const body = await res.json().catch(() => null)
      if (!body || typeof body !== "object") return "alien"
      return body.plugin === identity.plugin &&
        body.version === identity.version &&
        body.storage === identity.storage
        ? "match"
        : "alien"
    } catch {
      if (attempt + 1 < PROBE_ATTEMPTS) await sleep(PROBE_BACKOFF_MS * (attempt + 1))
    }
  }
  return "unknown"
}

async function jsonBody(req) {
  if (!String(req.headers["content-type"] || "").startsWith("application/json")) {
    throw Object.assign(new Error("请使用 JSON 请求"), { status: 415, code: "content_type_required" })
  }
  const chunks = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > 128 * 1024) {
      throw Object.assign(new Error("导入内容超过 128 KiB"), { status: 413, code: "payload_too_large" })
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")
  } catch {
    throw Object.assign(new Error("JSON 格式需要检查"), { status: 400, code: "invalid_json" })
  }
}

function authorityOf(host, port) {
  return host === "::1" ? `[::1]:${port}` : `${host}:${port}`
}

export function allowedAuthorities(port) {
  return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]
}

export function allowedOrigins(port) {
  return [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`]
}

function sameSecret(a, b) {
  const x = Buffer.from(String(a), "utf8")
  const y = Buffer.from(String(b), "utf8")
  if (x.length !== y.length) return false
  return timingSafeEqual(x, y)
}

// 发令牌前的入口闸门：跨站嵌入的请求一律不给令牌。
// 少了这道闸，任意网站的 <img src="http://127.0.0.1:port/"> 都能 no-cors 刷满 128 槽把用户会话踢掉。
const EMBEDDED_DESTS = new Set([
  "image",
  "iframe",
  "frame",
  "embed",
  "object",
  "script",
  "style",
  "font",
  "audio",
  "video",
  "track",
  "manifest",
  "worker",
  "sharedworker",
  "serviceworker",
  "prefetch",
  "xslt",
])
export function isDocumentRequest(req) {
  const dest = String(req.headers["sec-fetch-dest"] ?? "").trim().toLowerCase()
  const site = String(req.headers["sec-fetch-site"] ?? "").trim().toLowerCase()
  // 老浏览器（或本机 curl）不发 Sec-Fetch-*：只能放行。
  if (dest && EMBEDDED_DESTS.has(dest)) return false
  if (site === "cross-site" || site === "same-site") return false
  return true
}

async function listen(host, port, handler) {
  const server = createServer(handler)
  await new Promise((resolve, reject) => {
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      server.removeListener("listening", ok)
      try {
        server.close()
      } catch {
      }
      reject(error)
    }
    const ok = () => {
      if (settled) return
      settled = true
      server.removeListener("error", fail)
      resolve()
    }
    server.once("error", fail)
    server.once("listening", ok)
    try {
      server.listen(port, host)
    } catch (error) {
      fail(error)
    }
  })
  return server
}

export async function startPanelServer({ manager, port = 17356, host = "127.0.0.1" } = {}) {
  if (host !== "127.0.0.1" && host !== "localhost") throw new Error("工作台仅监听本机环回地址")
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("工作台端口需要是 0–65535 的整数")
  const identity = await panelIdentity()

  // 缓存句柄只有在原实例仍活着、且占用者仍是同版本同账号库的本插件工作台时才有效。
  if (port && servers.has(port)) {
    const cached = servers.get(port)
    if (cached.closed) servers.delete(port)
    else if ((await probePanel(port, identity)) === "match") return cached
    else if (servers.get(port) === cached) servers.delete(port)
  }

  const [template, js, css] = await Promise.all(
    ["app.html", "app.js", "style.css"].map((file) =>
      readFile(new URL(`../page/${file}`, import.meta.url), "utf8"),
    ),
  )
  const pageTemplate = template
    .replace(/(<span id="app-version">)v[^<]*(<\/span>)/, `$1v${identity.version}$2`)
    .replace(/小艺Work · v[^<]*/, `小艺Work · v${identity.version}`)

  // 每页独立令牌：没有跨页面共享的会话密钥；页面关闭即自然失效。
  const tokens = new Map()
  let rejectedIssues = 0
  const issueToken = () => {
    const now = Date.now()
    for (const [token, born] of tokens) if (now - born > TOKEN_TTL_MS) tokens.delete(token)
    // 满了就不发也不驱逐：驱逐等于让任意站把在线页面踢下线。
    if (tokens.size >= TOKEN_LIMIT) {
      rejectedIssues += 1
      return null
    }
    const token = randomBytes(32).toString("hex")
    tokens.set(token, now)
    return token
  }
  // 恒时比较：命中也不提前结束循环，避免按响应时间猜令牌。
  const matchToken = (provided) => {
    const text = String(provided ?? "")
    if (!text) return false
    const now = Date.now()
    let hit = false
    for (const [token, born] of tokens) {
      if (now - born > TOKEN_TTL_MS) {
        tokens.delete(token)
        continue
      }
      if (sameSecret(token, text)) hit = true
    }
    return hit
  }

  let actualPort = port
  const extraServers = []
  let closed = false

  const handleRequest = async (req, res) => {
    const authorities = allowedAuthorities(actualPort)
    const origins = allowedOrigins(actualPort)
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Referrer-Policy", "no-referrer")
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("X-Frame-Options", "DENY")
    const json = (status, data) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" })
      res.end(JSON.stringify(data))
    }
    const hostHeader = String(req.headers.host ?? "")
    if (!authorities.includes(hostHeader)) {
      return json(403, { code: "bad_host", error: "请通过工作台本机地址访问" })
    }
    // 只有同源（含无 Origin 的本机顶文档）可通过；null / 外部 Origin 一律拒绝，且不回 ACAO。
    const origin = req.headers.origin
    if (origin && !origins.includes(String(origin))) {
      return json(403, { code: "bad_origin", error: "请求来源不匹配" })
    }
    if (req.method === "OPTIONS") {
      // 预检只要放行就得带 ACAO，否则浏览器一律按跨域失败处理。
      res.writeHead(204, {
        ...(origin ? { "Access-Control-Allow-Origin": String(origin), Vary: "Origin" } : {}),
        "Access-Control-Allow-Methods": "GET,POST",
        "Access-Control-Allow-Headers": "Content-Type,X-Xiaoyi-Token",
      })
      res.end()
      return
    }
    let path
    try {
      path = new URL(req.url, `http://${authorityOf(host, actualPort)}`).pathname
    } catch {
      return json(400, { code: "bad_url", error: "地址格式需要检查" })
    }
    if (req.method === "GET" && (path === "/" || path.endsWith("/index.html"))) {
      if (!isDocumentRequest(req)) {
        return json(403, { code: "not_document", error: "工作台页面只能在本机浏览器里直接打开" })
      }
      const token = issueToken()
      if (!token) {
        return json(429, { code: "panel_busy", error: "工作台打开的页面过多，请关掉一些标签页再试" })
      }
      res.setHeader(
        "Content-Security-Policy",
        [
          "default-src 'none'",
          "script-src 'unsafe-inline'",
          "style-src 'unsafe-inline'",
          `connect-src 'self' ${origins.join(" ")}`,
          "img-src data:",
          "base-uri 'none'",
          "form-action 'none'",
          "frame-ancestors 'none'",
        ].join("; "),
      )
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.end(
        pageTemplate
          .replace("/*APP_CSS*/", css)
          .replace("/*APP_JS*/", `const WORKSPACE_TOKEN=${JSON.stringify(token)};\n${js}`),
      )
      return
    }
    if (path === "/api/hello" && req.method === "GET") return json(200, identity)
    if (!matchToken(req.headers["x-xiaoyi-token"])) {
      return json(403, { code: "token_required", error: "工作台会话需要刷新" })
    }
    try {
      if (path === "/api/state" && req.method === "GET") return json(200, await manager.state())
      if (req.method !== "POST") return json(405, { code: "method_not_allowed", error: "请使用 POST 执行操作" })
      const body = await jsonBody(req)
      // 每次调用各自的取消域：浏览器断开连接才算取消，45s 是这一次任务的上限。
      const controller = new AbortController()
      const deadline = setTimeout(
        () => controller.abort(new DOMException("工作台操作超时", "TimeoutError")),
        45_000,
      )
      deadline.unref?.()
      const onAbort = () => controller.abort(new DOMException("浏览器已断开", "AbortError"))
      res.once("close", onAbort)
      const signal = controller.signal
      const routes = {
        "/api/details": () => manager.details(body.id, { refresh: body.refresh === true, signal }),
        "/api/check": () => manager.check(body.id, { signal }),
        "/api/import/local": () => manager.importLocal(signal),
        "/api/import/json": () => manager.importJson(body.account),
        "/api/refresh": () => manager.refresh(body.id),
        "/api/login": () => manager.startLogin(body.mode === "qr" ? "qr" : "browser"),
        "/api/login/callback": () => manager.callback(body.id, body.value),
        "/api/login/cancel": () => manager.cancelLogin(body.id),
      }
      if (!Object.hasOwn(routes, path)) return json(404, { code: "no_route", error: "没有这个工作台操作" })
      try {
        json(200, await routes[path]())
      } finally {
        clearTimeout(deadline)
        res.off("close", onAbort)
      }
    } catch (e) {
      // Never reflect upstream bodies or imported credentials in an HTTP response.
      const messages = [
        "请选择仍然存在的小艺Work 账号",
        "已有登录流程等待完成，请完成或取消后再试",
        "账号 JSON 需要有效的 access、uid、deviceId、expires（毫秒时间戳）",
        "此环境未连接 Magpie 的账号保存接口，请从 Magpie 打开插件",
      ]
      json(Number(e.status) || 400, {
        code: String(e.code || "operation_failed"),
        error: messages.includes(e.message) ? e.message : "操作未完成，请检查登录状态、输入内容或连接后重试",
      })
    }
  }

  // 端口交接：先按请求端口试；被无关进程占着就顺延，最终把真实端口报回去，
  // 而不是「插件显示 on、工作台零监听」。
  const candidates = []
  if (port === 0) {
    candidates.push(0)
  } else {
    for (let i = 0; i < PORT_SCAN; i += 1) {
      const candidate = port + i
      if (candidate >= 0 && candidate <= 65535) candidates.push(candidate)
    }
    // 特权端口起手时不要一路撞到 1023，直接补一个常规端口兜底。
    if (port < 1024) candidates.push(17356)
  }

  let server = null
  let bindError = null
  let fallbackFrom = null
  for (const candidate of candidates) {
    try {
      const created = await listen(host, candidate, handleRequest)
      actualPort = created.address()?.port ?? candidate
      server = created
      if (candidate !== port) fallbackFrom = port
      break
    } catch (error) {
      bindError = error
      if (error?.code === "EADDRINUSE") {
        // 只有确认「是同一个本插件、同版本、同账号库」才接管；三态 unknown 也走顺延。
        const state = await probePanel(candidate, identity)
        if (state === "match" && candidate === port) {
          const handle = {
            port: candidate,
            address: `http://${host}:${candidate}`,
            reused: true,
            follower: true,
            closed: false,
            close: async () => {
              handle.closed = true
              if (servers.get(candidate) === handle) servers.delete(candidate)
            },
            dispose: async () => {
              await handle.close()
            },
          }
          servers.set(candidate, handle)
          return handle
        }
        continue
      }
      if (error?.code !== "EACCES" && error?.code !== "EADDRNOTAVAIL") break
    }
  }
  if (!server) throw bindError ?? new Error("工作台端口未就绪")
  // 双栈尽力而为：localhost 解析到 ::1 的机器上也能打开。
  try {
    const six = await listen("::1", actualPort, handleRequest)
    six.unref()
    extraServers.push(six)
  } catch {
    // 没有 IPv6 环回可用时忽略。
  }

  server.unref()
  const handle = {
    port: actualPort,
    address: `http://${host}:${actualPort}`,
    reused: false,
    fallbackFrom,
    closed: false,
    async close() {
      if (handle.closed) return
      handle.closed = true
      tokens.clear()
      if (servers.get(actualPort) === handle) servers.delete(actualPort)
      try {
        manager.close?.()
      } catch {
      }
      for (const extra of extraServers) {
        extra.closeAllConnections?.()
        try {
          extra.close()
        } catch {
        }
      }
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
    dispose: async () => handle.close(),
    stats: () => ({ tokens: tokens.size, rejectedIssues, extraServers: extraServers.length }),
  }
  servers.set(actualPort, handle)
  server.on("error", () => {})
  return handle
}
