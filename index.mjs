import { readFileSync } from "node:fs"

import {
  PROVIDER,
  PROVIDER_NAME,
  SDK,
  API_BASE,
  USER_AGENT,
  ICON,
} from "./src/config.mjs"
import { staticModelTable, providerModelTable } from "./src/models.mjs"
import { forwardChat, modelsResponse, fresherCredential } from "./src/gateway.mjs"
import { importFromClient, refreshAccount } from "./src/auth.mjs"
import { beginBrowserLogin } from "./src/browser-login.mjs"
import { beginQrLogin } from "./src/qr-login.mjs"
import { READERS } from "./src/client-store.mjs"
import { fetchBilling, fetchPointLedger } from "./src/desktop-api.mjs"
import { buildUsage, usageError } from "./src/usage.mjs"
import { CODES, upstreamError, errorResponseOf } from "./src/errors.mjs"
import { credentialOf, uidOf, deviceIdOf } from "./src/identity.mjs"
import { withTimeout } from "./src/http.mjs"
import { setFetch } from "./src/runtime.mjs"

import { createManager } from "./src/manager.mjs"
import { startPanelServer } from "./src/panel-server.mjs"
import { dailyCheckin } from "./src/benefits.mjs"

const LEDGER_TIMEOUT_MS = 4000

function usageErrorFrom(error) {
  const status = Number(error?.status) || 0
  if (Number(error?.upstreamStatus) === 403 || status === 403) {
    const said = String(error?.message ?? "").trim() || "上游没有给出原因"
    return usageError(`小艺Work 拒绝了额度查询（权益/权限不足，HTTP 403）：${said}`)
  }
  if (status === 401) {
    return usageError("小艺Work 登录已过期，请重新登录一次", { signIn: "expired" })
  }
  return usageError(String(error?.message ?? error))
}

const LOCAL_IDENTITY_TTL_MS = 5 * 60_000
const LOCAL_IDENTITY_FAILURE_TTL_MS = 30_000
const LOCAL_IDENTITY_FAILURE_LIMIT = 64

const USAGE_TTL_MS = 60_000
const USAGE_FAILURE_TTL_MS = 5_000
const usageCache = new Map()
const usageInflight = new Map()

// 调用方自己的 signal 只作用于它自己：共享任务照跑，等不及的那个调用方立刻拿取消结果。
function raceCaller(promise, signal, failureOf) {
  if (!signal) return promise
  if (signal.aborted) return Promise.resolve(failureOf("调用方已取消额度查询"))
  return Promise.race([
    promise,
    new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve(failureOf("调用方已取消额度查询")), {
        once: true,
      })
    }),
  ])
}
let nextUsageInstance = 0
function usageKeyOf(instance, uid, credential) {
  return `${instance}:${uid}:${credential.slice(-16)}`
}

async function readUsage({ auth, uid, key, opts, getAuth, localReaders }) {
  const deviceId = deviceIdOf(auth)
  const billingOf = (snapshot) =>
    fetchBilling({
      credential: credentialOf(snapshot, "access"),
      uid: uidOf(snapshot),
      deviceId: deviceIdOf(snapshot),
      signal: opts?.signal,
    })
  let value
  try {
    const [billing, ledgerOutcome] = await Promise.allSettled([
      billingOf(auth),
      fetchPointLedger({
        credential: credentialOf(auth, "access"),
        uid,
        deviceId,
        signal: withTimeout(opts?.signal, LEDGER_TIMEOUT_MS),
      }),
    ])

    const entitlement403 = (err) => Number(err?.upstreamStatus) === 403
    let used = auth
    let outcome = billing
    if (
      billing.status === "rejected" &&
      Number(billing.reason?.status) === 401 &&
      !entitlement403(billing.reason)
    ) {
      const fresher = await fresherCredential(
        auth,
        getAuth,
        localReaders.readBusinessCredential,
      )
      if (fresher) {
        used = fresher
        outcome = (await Promise.allSettled([billingOf(fresher)]))[0]
      }
    }

    if (outcome.status === "rejected") {
      value = usageErrorFrom(outcome.reason)
    } else {
      const ledger = ledgerOutcome.status === "fulfilled" ? ledgerOutcome.value : null
      value = buildUsage(outcome.value, {
        accountId: used?.accountId ?? auth?.accountId,
        ledger,
      })
    }
  } catch (e) {
    value = usageErrorFrom(e)
  }
  usageCache.set(key, {
    until: Date.now() + (value?.error ? USAGE_FAILURE_TTL_MS : USAGE_TTL_MS),
    value,
  })
  return value
}

const localUidOf = async (readers = READERS) => {
  for (const read of [readers?.readBusinessCredential, readers?.readAuthSession]) {
    if (typeof read !== "function") continue
    try {
      const found = await read()
      const uid = String(found?.uid || found?.user?.uid || "").trim()
      if (uid) return uid
    } catch {
    }
  }
  return ""
}

const localDeviceIdOf = async (uid, readers = READERS) => {
  const id = String(uid ?? "").trim()
  if (!id) return ""
  try {
    if (typeof readers?.deviceIdFor !== "function") return ""
    return String((await readers.deviceIdFor(id)) || "").trim()
  } catch {
    return ""
  }
}

const createLocalIdentityStore = () => {
  let memo = null
  let now = () => Date.now()
  const failures = new Map()

  const cachedLocalIdentity = (knownUid, wantDevice, owner) => {
    if (!memo) return null
    if (now() - memo.at >= LOCAL_IDENTITY_TTL_MS) return null
    if (wantDevice && !memo.deviceId) return null
    if (knownUid && memo.uid && memo.uid !== knownUid) return null
    if (owner && memo.owner && memo.owner !== owner) return null
    return memo
  }

  const rememberFailure = (failureKey, at) => {
    failures.delete(failureKey)
    failures.set(failureKey, at)
    while (failures.size > LOCAL_IDENTITY_FAILURE_LIMIT) {
      failures.delete(failures.keys().next().value)
    }
  }

  const readLocalIdentity = async (knownUid, readers, wantDevice, owner) => {
    const hit = cachedLocalIdentity(knownUid, wantDevice, owner)
    if (hit) return hit
    const at = now()
    const failureKey = String(owner || knownUid || "unknown")
    const failedAt = failures.get(failureKey)
    if (failedAt && at - failedAt < LOCAL_IDENTITY_FAILURE_TTL_MS) {
      return null
    }

    const uid = String(knownUid ?? "").trim() || (await localUidOf(readers))
    const deviceId = wantDevice && uid ? await localDeviceIdOf(uid, readers) : ""
    if (uid && (!wantDevice || deviceId)) {
      memo = { uid, deviceId, at, owner }
      failures.delete(failureKey)
      return memo
    }
    memo = null
    rememberFailure(failureKey, at)
    return uid ? { uid, deviceId } : null
  }

  const withLocalIdentity = async (auth, readers = READERS) => {
    const base = auth && typeof auth === "object" ? auth : {}
    const storedUid = base.uid
    const hasUid = typeof storedUid === "string" ? storedUid.trim() !== "" : Boolean(storedUid)
    const access = typeof base.access === "string" ? base.access.trim() : base.access
    const key = typeof base.key === "string" ? base.key.trim() : base.key
    const hasCredential = Boolean(access || key)

    const storedDeviceId = base.metadata?.deviceId
    const hasDeviceId =
      typeof storedDeviceId === "string" ? storedDeviceId.trim() !== "" : Boolean(storedDeviceId)

    const metadata =
      base.metadata && typeof base.metadata === "object" ? base.metadata : {}

    if ((hasUid && hasDeviceId) || !hasCredential) {
      return {
        ...base,
        ...(hasUid ? { uid: storedUid } : {}),
        metadata: {
          ...metadata,
          ...(hasDeviceId ? { deviceId: storedDeviceId } : {}),
        },
      }
    }

    const wantDevice = !hasDeviceId
    const knownUid = hasUid ? String(storedUid).trim() : ""
    const owner = hasUid ? String(storedUid) : String(key || access || "")
    const identity = await readLocalIdentity(knownUid, readers, wantDevice, owner)
    const uid = hasUid ? storedUid : identity?.uid || ""
    const deviceId = hasDeviceId ? storedDeviceId : identity?.deviceId || ""

    return {
      ...base,
      ...(hasUid || uid ? { uid } : {}),
      metadata: {
        ...metadata,
        ...(hasDeviceId || deviceId ? { deviceId } : {}),
      },
    }
  }

  return {
    withLocalIdentity,
    cache: Object.freeze({
      clear() {
        memo = null
        failures.clear()
      },
      setClock(clock) {
        now = typeof clock === "function" ? clock : () => Date.now()
      },
      seed(entry) {
        memo = entry && typeof entry === "object" ? { ...entry } : null
        failures.clear()
      },
      peek() {
        return memo
      },
    }),
  }
}

const defaultLocalIdentityStore = createLocalIdentityStore()

const DEFAULT_MAX_CONCURRENCY = 4

export const XiaoyiWorkPlugin = async (_ctx = {}, options = {}) => {
  // 宿主可注入 fetch（代理/沙箱/超时策略）；不注入就退回全局 fetch。
  setFetch(options?.fetch)
  const usageInstance = ++nextUsageInstance
  const asked = Number(options?.maxConcurrency)
  const maxConcurrency =
    Number.isInteger(asked) && asked > 0 ? Math.min(asked, 1000) : DEFAULT_MAX_CONCURRENCY

  const localReaders = {
    ...READERS,
    ...(options?.__localReaders && typeof options.__localReaders === "object"
      ? options.__localReaders
      : {}),
  }
  const localIdentityStore = createLocalIdentityStore()
  const manager = createManager({ client: _ctx.client })
  if (_ctx.client?.auth && options.panel !== false) {
    const askedPort = Number(options.panelPort)
    const port = Number.isInteger(askedPort) && askedPort >= 1024 && askedPort <= 65535 ? askedPort : 17356
    void startPanelServer({ manager, port })
      .then((handle) => {
        if (handle?.fallbackFrom) {
          void _ctx.client?.app?.log?.({ body: { service: "xiaoyiwork", level: "warn", message: `工作台端口 ${handle.fallbackFrom} 被占用，已在 ${handle.port} 监听；模型服务继续可用。` } })
        }
      })
      .catch((error) => {
        void _ctx.client?.app?.log?.({ body: { service: "xiaoyiwork", level: "warn", message: `工作台端口未就绪（${String(error?.code || error?.message || "未知原因")}）；模型服务继续可用。` } })
      })
  }

  return {
    config: async (cfg) => {
      // 宿主偶尔会传非对象配置或冻结对象：静默降级，不让插件装配把整个宿主拖崩。
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg) || Object.isFrozen(cfg)) return cfg
      if (cfg.provider !== undefined && (!cfg.provider || typeof cfg.provider !== "object" || Array.isArray(cfg.provider))) {
        cfg.provider = {}
      }
      cfg.provider ??= {}
      try {
        const PROVIDER_WEBSITE = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).magpie.providers.xiaoyiwork.website
        const own = cfg.provider[PROVIDER] ?? {}
        cfg.provider[PROVIDER] = {
          ...own,
          name: own.name ?? PROVIDER_NAME,
          npm: own.npm ?? SDK,
          api: own.api ?? API_BASE,
          models: { ...staticModelTable(), ...(own.models ?? {}) },
          searches: own.searches ?? false,
          website: own.website ?? PROVIDER_WEBSITE,
        }
      } catch {
        // package.json 读不到或 provider 不可写时，保持宿主原配置。
      }
      return cfg
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency,
      refreshLead: 24 * 3600_000,
      keepAlive: true,
      same(a, b) {
        const left = uidOf(a), right = uidOf(b)
        return left && right ? left === right : undefined
      },
      async checkin() { return dailyCheckin() },

      methods: [
        {
          type: "oauth",
          label: "浏览器登录",
          labels: { en: "Sign in with a browser" },
          async authorize(_inputs, opts = {}) {
            try {
              return await beginBrowserLogin({ signal: opts?.signal })
            } catch (e) {
              return { type: "failed", error: String(e?.message ?? e) }
            }
          },
        },

        {
          type: "oauth",
          label: "扫码登录（华为账号）",
          labels: { en: "Scan with a phone" },
          async authorize(_inputs, opts = {}) {
            try {
              return await beginQrLogin({ signal: opts?.signal })
            } catch (e) {
              return { type: "failed", error: String(e?.message ?? e) }
            }
          },
        },

        {
          type: "api",
          keyless: true,
          label: "从本机导入",
          labels: { en: "Import from this computer" },
          async authorize(_inputs, opts = {}) {
            try {
              return await importFromClient({ signal: opts?.signal })
            } catch (e) {
              return { type: "failed", error: String(e?.message ?? e) }
            }
          },
        },
      ],

      async refresh(auth, _provider) {
        const next = await refreshAccount(auth)
        if (!next) return next
        // 宿主按返回对象合并回原账号；这里保留身份字段，避免「refresh 成功但账号消失」。
        return {
          type: "oauth",
          ...(auth && typeof auth === "object" ? auth : {}),
          ...next,
          uid: next.uid ?? auth?.uid,
          accountId: next.accountId ?? auth?.accountId,
          metadata: { ...(auth?.metadata ?? {}), ...(next.metadata ?? {}) },
        }
      },

      async loader(getAuth, _provider) {
        return {
          baseURL: API_BASE,
          apiKey: "",
          headers: { "user-agent": USER_AGENT },

          async fetch(input, init) {
            const url =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input?.url ?? ""
            const request = input instanceof Request ? input : null
            const method = String(init?.method ?? request?.method ?? "GET").toUpperCase()

            let path = url
            try {
              path = new URL(url, "https://placeholder.invalid").pathname
            } catch {
              path = url.split("?")[0]
            }

            if (method === "GET" && /(?:^|\/)models\/?$/.test(path)) {
              return modelsResponse(providerModelTable())
            }

            if (!(method === "POST" && /\/chat\/completions\/?$/.test(path))) {
              const err = upstreamError(
                `该端点没有实现：${method} ${url}。本插件只提供 /chat/completions 与 /models。`,
                501,
                { code: CODES.notImplemented },
              )
              return errorResponseOf(err)
            }

            try {
              let body = init?.body ?? (request ? await request.text() : undefined)
              if (body instanceof Uint8Array) body = new TextDecoder().decode(body)
              if (body && typeof body === "object" && !(body instanceof Uint8Array)) {
                if (typeof body.getReader === "function") body = await new Response(body).text()
                else if (!(body instanceof ArrayBuffer) && typeof body !== "string") {
                  body = JSON.stringify(body)
                }
              }

              const auth = await localIdentityStore.withLocalIdentity(await getAuth(), localReaders)
              if (auth?.key && (!auth?.uid || !auth?.metadata?.deviceId)) {
                return errorResponseOf(
                  upstreamError("本机身份读取失败：请打开小艺Work 客户端后再试", 401, {
                    code: CODES.signInRequired,
                    signIn: "kept",
                  }),
                )
              }
              return await forwardChat({
                body,
                auth,
                getAuth,
                signal: init?.signal ?? request?.signal,
                stream: undefined,
                readLocalCredential: localReaders.readBusinessCredential,
              })
            } catch (e) {
              return errorResponseOf(e)
            }
          },
        }
      },

      async usage(getAuth, _provider, opts = {}) {
        const auth = await localIdentityStore.withLocalIdentity(await getAuth(), localReaders)
        const credential = credentialOf(auth, "access")
        const uid = uidOf(auth)
        if (!credential || !uid) return usageError("小艺Work 未登录")

        // 宿主会同时点额度卡片和工具，可能并发问同一个账号：成功结果缓存 60s、
        // 失败缓存 5s，并对同一 key 单飞，避免 3 个调用者打出 6 个 POST。
        const key = usageKeyOf(usageInstance, uid, credential)
        const hit = usageCache.get(key)
        if (hit && hit.until > Date.now()) return hit.value
        if (hit && hit.value?.error) usageCache.delete(key)

        const running = usageInflight.get(key)
        if (running) return raceCaller(running, opts?.signal, usageError)
        if (opts?.signal?.aborted) return usageError("调用方已取消额度查询")

        // 共享任务不接任何单个调用方的 signal：一个调用方取消不能连坐其他调用方，
        // 更不能把「已取消」当成账号读取失败写进缓存（否则 5s 内所有人都拿到同一份失败）。
        const task = readUsage({
          auth,
          uid,
          key,
          opts: {},
          getAuth,
          localReaders,
        }).finally(() => {
          if (usageInflight.get(key) === task) usageInflight.delete(key)
        })
        usageInflight.set(key, task)
        return raceCaller(task, opts?.signal, usageError)
      },

    },

    tool: {
      status: {
        description: "查看小艺Work已连接账号、模型目录与每日签到状态；不返回凭据。",
        args: { type: "object", properties: {}, additionalProperties: false },
        async execute() { return await manager.state() },
      },
      benefits: {
        description: "读取指定小艺Work账号的会员积分、活动权益包与积分流水。先用status获取账号id。",
        args: { type: "object", properties: { id: { type: "string", description: "status返回的账号id" } }, required: ["id"], additionalProperties: false },
        async execute(args = {}, ctx = {}) {
          const id = String(args?.id ?? "").trim()
          if (!id) throw new Error("invalid_arguments: 请先调用 status 拿到账号 id，并作为 id 传入")
          return await manager.details(id, { signal: ctx.abort })
        },
      },
      daily_check: {
        description: "回读小艺Work账号权益和签到状态。当前无已核验的每日领奖活动时返回inactive。",
        args: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
        async execute(args = {}, ctx = {}) {
          const id = String(args?.id ?? "").trim()
          if (!id) throw new Error("invalid_arguments: 请先调用 status 拿到账号 id，并作为 id 传入")
          return await manager.check(id, { signal: ctx.abort })
        },
      },
    },

    provider: {
      id: PROVIDER,

      async models() {
        return providerModelTable()
      },
    },

  }
}

export const _internal = Object.freeze({
  withLocalIdentity: defaultLocalIdentityStore.withLocalIdentity,
  localIdentityCache: defaultLocalIdentityStore.cache,
})