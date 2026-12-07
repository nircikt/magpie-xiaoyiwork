
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { XiaoyiWorkPlugin, _internal } from "../index.mjs"
import { staticModelTable } from "../src/models.mjs"
import { _test as browserTest } from "../src/browser-login.mjs"
import { CODES, upstreamError } from "../src/errors.mjs"

const PROVIDER = "xiaoyiwork"
const EXPECTED_MODELS = [
  "Auto-Model",
  "LLM_DeepSeekV4_Think",
  "DeepSeek_V4.1_Flash_VE",
  "OpenPanguV2-Pro",
  "LLM_GLM5.3",
  "GLM_5.3_FLASH_VE",
  "MiniMax_M3.1_Flash",
  "Kimi_K3.1_Pro_VE",
]

async function hooksOf(options = {}) {
  return await XiaoyiWorkPlugin({}, options)
}

test("钩子集合：config / auth / provider 存在，chat.headers 不存在", async () => {
  const hooks = await hooksOf()
  assert.equal(typeof hooks.config, "function")
  assert.ok(hooks.auth && typeof hooks.auth === "object")
  assert.ok(hooks.provider && typeof hooks.provider === "object")
  assert.equal("chat.headers" in hooks, false)
  assert.equal(hooks.provider.id, PROVIDER)
  assert.equal(hooks.auth.provider, PROVIDER)
  assert.equal(typeof hooks.provider.models, "function")
})

test("每日签到钩子：没有已核验活动时如实返回 inactive，不谎报 claimed", async () => {
  const hooks = await hooksOf()
  assert.equal(typeof hooks.auth.checkin, "function")
  const out = await hooks.auth.checkin(async () => ({ access: "bc", uid: "1", metadata: { deviceId: "d" } }), { id: PROVIDER })
  assert.equal(out.outcome, "inactive")
  assert.match(out.message, /权益包/)
  assert.equal("credit" in out, false, "没有到账就不许报 credit")
})

test("auth.same：同 uid 视为同一账号，不同 uid false，缺 uid 交给宿主判断", async () => {
  const hooks = await hooksOf()
  assert.equal(typeof hooks.auth.same, "function")
  assert.equal(hooks.auth.same({ uid: "1" }, { uid: "1" }), true)
  assert.equal(hooks.auth.same({ uid: "1" }, { uid: "2" }), false)
  assert.equal(hooks.auth.same({}, { uid: "2" }), undefined)
})

test("工具：status / benefits / daily_check 都有 schema 与 execute，描述不承诺未验证的领取", async () => {
  const hooks = await hooksOf()
  assert.ok(hooks.tool && typeof hooks.tool === "object")
  for (const name of ["status", "benefits", "daily_check"]) {
    const tool = hooks.tool[name]
    assert.ok(tool, `缺少工具 ${name}`)
    assert.equal(typeof tool.execute, "function")
    assert.equal(tool.args.type, "object")
    assert.ok(tool.description.length > 4)
  }
  assert.match(hooks.tool.daily_check.description, /inactive/)
})

test("插件清单：工作台页面、服务端口与 provider 声明齐全", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(pkg.name, "magpie-xiaoyiwork-unified")
  assert.equal(pkg.magpie.name, "小艺Work")
  assert.equal(pkg.magpie.page.file, "page/index.html")
  assert.equal(pkg.magpie.page.service.port, 17356)
  assert.equal(pkg.magpie.page.service.option, "panelPort")
  assert.equal(pkg.magpie.providers.xiaoyiwork.id, PROVIDER)
  const page = readFileSync(new URL("../page/index.html", import.meta.url), "utf8")
  assert.match(page, /_magpie\/bridge\.js/)
  assert.match(page, /magpie\.options\.get\(\)/)
  assert.match(page, /magpie\.service/)
  for (const file of ["app.html", "app.js", "style.css", "icon.svg"]) {
    assert.ok(readFileSync(new URL(`../page/${file}`, import.meta.url), "utf8").length > 20, `${file} 不能是空文件`)
  }
})

test("registry-entry：包名与 package.json 一致，来源指向发布仓库", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  const entry = JSON.parse(readFileSync(new URL("../registry-entry.json", import.meta.url), "utf8"))
  assert.equal(entry.package, pkg.name)
  assert.equal(entry.source, "github:nircikt/magpie-xiaoyiwork")
  assert.equal(entry.name, pkg.magpie.name)
  assert.equal(entry.icon, pkg.magpie.icon)
  assert.doesNotMatch(`${entry.description}`, /fork|分支|对比|区别/i)
})

test("config：空配置也会补齐 name/npm/api/models/searches", async () => {
  const hooks = await hooksOf()
  const cfg = {}
  await hooks.config(cfg)

  const provider = cfg.provider?.[PROVIDER]
  assert.ok(provider)
  assert.equal(provider.name, "小艺Work")
  assert.equal(provider.npm, "@ai-sdk/openai-compatible")
  assert.equal(provider.api, "https://hag-drcn.op.dbankcloud.com/celia/v1/sse-api")
  assert.equal(provider.searches, false)
  assert.equal(Object.keys(provider.models).length, EXPECTED_MODELS.length)
  for (const id of EXPECTED_MODELS) assert.ok(provider.models[id], `缺少模型 ${id}`)
})

test("config：保留用户自己的条目与 own.models 覆盖（用户优先）", async () => {
  const hooks = await hooksOf()
  const cfg = {
    provider: {
      [PROVIDER]: {
        name: "我的小艺",
        api: "https://my-proxy.example/v1",
        npm: "@ai-sdk/openai",
        models: {
          "LLM_GLM5.3": {
            id: "LLM_GLM5.3",
            name: "我自己改的名字",
            api: { id: "LLM_GLM5.3", npm: "@ai-sdk/openai" },
          },
        },
      },
    },
  }
  await hooks.config(cfg)

  const provider = cfg.provider[PROVIDER]
  assert.equal(provider.name, "我的小艺")
  assert.equal(provider.api, "https://my-proxy.example/v1")
  assert.equal(provider.npm, "@ai-sdk/openai")
  assert.equal(provider.models["LLM_GLM5.3"].name, "我自己改的名字")
  assert.equal(Object.keys(provider.models).length, EXPECTED_MODELS.length)
  assert.equal(provider.models["Kimi_K3.1_Pro_VE"].name, "Kimi K3.1 Pro")
})

test("config 路径：limit / reasoning / variants 与静态模型表同源", async () => {
  const hooks = await hooksOf()
  const cfg = {}
  await hooks.config(cfg)
  const models = cfg.provider[PROVIDER].models
  const expected = staticModelTable()

  for (const id of EXPECTED_MODELS) {
    assert.deepEqual(models[id].limit, expected[id].limit, `${id}: limit 与静态表一致`)
    assert.equal(models[id].reasoning, expected[id].reasoning, `${id}: 顶层 reasoning`)
    assert.equal(
      models[id].capabilities.reasoning,
      expected[id].capabilities.reasoning,
      `${id}: capabilities.reasoning`,
    )
    const expectedVariants = id === "DeepSeek_V4.1_Flash_VE"
    assert.equal("variants" in models[id], expectedVariants, `${id}: variants 与静态表一致`)
  }
  assert.equal(models["MiniMax_M3.1_Flash"].reasoning, true)
})

test("auth.methods：三条 —— 浏览器登录、华为云扫码登录（oauth）+ 从本机导入（api keyless）", async () => {
  const hooks = await hooksOf()
  const methods = hooks.auth.methods

  assert.ok(Array.isArray(methods), "auth.methods 必须是静态数组（宿主直接 .map()）")
  assert.equal(methods.length, 3, "三条登录方式")
  assert.equal(hooks.auth.refreshLead, 24 * 3600_000)
  assert.equal(hooks.auth.keepAlive, true)

  const browser = methods[0]
  assert.equal(browser.type, "oauth")
  assert.equal(browser.label, "浏览器登录")
  assert.equal(browser.labels.en, "Sign in with a browser")
  assert.equal("placeholder" in browser, false, "oauth 上的 placeholder 宿主会丢掉（等于白写）")
  assert.equal(typeof browser.authorize, "function")

  const qr = methods[1]
  assert.equal(qr.type, "oauth")
  assert.equal(qr.label, "华为云扫码登录")
  assert.equal(qr.labels.en, "Sign in with Huawei Cloud QR")
  assert.equal(typeof qr.authorize, "function")

  const local = methods[2]
  assert.equal(local.type, "api")
  assert.equal(local.keyless, true)
  assert.equal(local.label, "从本机导入")
  assert.equal(local.labels.en, "Import from this computer")
  assert.equal("placeholder" in local, false)
  assert.equal(typeof local.authorize, "function")

  const described = JSON.stringify(
    methods.map((m) => ({
      type: m.type,
      label: m.label,
      labels: m.labels,
      keyless: m.keyless,
      placeholder: m.placeholder,
    })),
  )
  assert.equal(/businessCredential|粘贴|paste/i.test(described), false)
})

test("浏览器登录：authorize 返回华为 authorize URL + 17355 回调，且只绑端口不等待", async () => {
  const hooks = await hooksOf()
  const originalHooks = browserTest.hooks
  let bindArgs = null

  browserTest.hooks = {
    ...originalHooks,
    startCallbackServer: async (args) => {
      bindArgs = args
      return {
        codePromise: Promise.resolve("the-code"),
        port: 17355,
        close() {},
      }
    },
  }

  try {
    const authorization = await hooks.auth.methods[0].authorize()

    assert.ok(authorization && typeof authorization === "object")
    assert.equal(authorization.type, undefined, "authorize 成功时返回描述对象，不是 {type:success}")
    assert.equal(authorization.method, "auto")
    assert.equal(authorization.opened, false, "插件不自开浏览器，交给 magpie 打开")
    assert.equal(typeof authorization.callback, "function", "等待必须在 callback 里")
    assert.match(authorization.instructions, /magpie 会打开下面的登录链接/)

    assert.match(authorization.url, /^https:\/\/oauth-login\.cloud\.huawei\.com\/oauth2\/v3\/authorize\?/)

    const url = new URL(authorization.url)
    assert.equal(bindArgs.port, 17355)
    assert.equal(bindArgs.path, "/auth/callback")
    assert.equal(bindArgs.state, url.searchParams.get("state"))
  } finally {
    browserTest.hooks = originalHooks
  }
})

test("浏览器登录：17355 被客户端占用 → method code（贴回调链接）", async () => {
  const hooks = await hooksOf()
  const originalHooks = browserTest.hooks

  browserTest.hooks = {
    ...originalHooks,
    startCallbackServer: async () => {
      throw upstreamError(
        "端口 17355 被小艺Work 客户端占用，请关闭客户端或改用「粘贴回调链接」",
        409,
        { code: CODES.concurrencyConflict },
      )
    },
  }

  try {
    const authorization = await hooks.auth.methods[0].authorize()
    assert.equal(authorization.method, "code")
    assert.equal(authorization.opened, false, "插件不自开浏览器，交给 magpie 打开")
    assert.match(authorization.instructions, /端口 17355 被小艺Work 客户端占用/)
    assert.match(authorization.instructions, /贴进来|粘贴/)
    assert.equal(typeof authorization.callback, "function")
    assert.match(authorization.url, /oauth-login\.cloud\.huawei\.com\/oauth2\/v3\/authorize/)
  } finally {
    browserTest.hooks = originalHooks
  }
})

test("浏览器登录：启动失败 → {type:failed,error}（界面不显示栈）", async () => {
  const hooks = await hooksOf()
  const originalHooks = browserTest.hooks

  browserTest.hooks = {
    ...originalHooks,
    startCallbackServer: async () => {
      throw new Error("本机回调服务起不来")
    },
  }

  try {
    const result = await hooks.auth.methods[0].authorize()
    assert.equal(result.type, "failed")
    assert.equal(result.error, "本机回调服务起不来")
  } finally {
    browserTest.hooks = originalHooks
  }
})

test("auth.maxConcurrency：默认 = 插件保守配置 4，合法 options 覆盖，非法值回退默认", async () => {
  const MEASURED_DEFAULT = 4
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(pkg.magpie.maxConcurrency, MEASURED_DEFAULT, "package.json 与工厂默认值必须一致")

  const bare = await XiaoyiWorkPlugin({}, {})
  assert.equal(bare.auth.maxConcurrency, MEASURED_DEFAULT)

  const asked = await XiaoyiWorkPlugin({}, { maxConcurrency: 7 })
  assert.equal(asked.auth.maxConcurrency, 7)

  const asString = await XiaoyiWorkPlugin({}, { maxConcurrency: "9" })
  assert.equal(asString.auth.maxConcurrency, 9)

  for (const bad of ["x", "", 0, -1, 3.5, NaN, null, undefined]) {
    const hooks = await XiaoyiWorkPlugin({}, { maxConcurrency: bad })
    assert.equal(
      hooks.auth.maxConcurrency,
      MEASURED_DEFAULT,
      `options.maxConcurrency=${String(bad)} 应回退默认值`,
    )
  }

  const huge = await XiaoyiWorkPlugin({}, { maxConcurrency: 2000 })
  assert.equal(huge.auth.maxConcurrency, 1000)
})

test("usage：未登录返回 {error, windows:[]}，不抛栈", async () => {
  const hooks = await hooksOf()
  const usage = await hooks.auth.usage(async () => ({}), {}, {})
  assert.equal(typeof usage, "object")
  assert.equal(typeof usage.error, "string")
  assert.ok(usage.error.length > 0)
  assert.deepEqual(usage.windows, [])
})

test("provider.models：不发网络，登录/未登录都返回完整 8 条（gray 模型也暴露）", async () => {
  const hooks = await hooksOf()
  const originalFetch = globalThis.fetch
  let fetched = 0
  globalThis.fetch = async () => {
    fetched += 1
    throw new Error("provider.models 不应发网络请求")
  }

  try {
    const anon = await hooks.provider.models({}, {})
    const authed = await hooks.provider.models(
      {},
      {
        auth: {
          access: "bc-fake",
          uid: "20080000000005621",
          metadata: { deviceId: "machine_uid" },
        },
        signal: AbortSignal.timeout(50),
      },
    )

    for (const table of [anon, authed]) {
      assert.equal(Object.keys(table).length, EXPECTED_MODELS.length)
      for (const id of EXPECTED_MODELS) assert.ok(table[id], `缺少模型 ${id}`)
    }
    assert.ok(authed["LLM_GLM5.3"])
    assert.ok(anon["LLM_GLM5.3"])
    assert.equal(fetched, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("_internal：是对象，且没有会被宿主误认的 server / config 键", async () => {
  assert.equal(typeof _internal, "object")
  assert.equal(Array.isArray(_internal), false)
  assert.equal("server" in _internal, false)
  assert.equal("config" in _internal, false)
})

test("粘贴 api 账号：loader 用本机 uid/deviceId 补齐 x-uid / x-device-id（不碰注册表）", async () => {
  const originalFetch = globalThis.fetch
  let sentHeaders = null
  globalThis.fetch = async (_url, init = {}) => {
    sentHeaders = new Headers(init.headers)
    return new Response(
      'id: 0\ndata: {"id":"t","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2},"choices":[{"finish_reason":"stop","delta":{"role":"assistant","content":"ok"}}]}\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } },
    )
  }

  try {
    const hooks = await XiaoyiWorkPlugin({}, {
      __localReaders: {
        readBusinessCredential: () => ({ uid: "local-uid-999" }),
        readAuthSession: () => ({}),
        deviceIdFor: (uid) => `machine_${uid}`,
      },
    })
    const loader = await hooks.auth.loader(
      async () => ({ type: "api", key: "pasted-credential" }),
      {},
    )
    const response = await loader.fetch(
      "https://hag-drcn.op.dbankcloud.com/celia/v1/sse-api/chat/completions",
      {
        method: "POST",
        body: JSON.stringify({
          model: "Auto-Model",
          messages: [{ role: "user", content: "hi" }],
          stream: true,
        }),
      },
    )
    await response.text()

    assert.equal(sentHeaders.get("businessCredential"), "pasted-credential")
    assert.equal(sentHeaders.get("x-uid"), "local-uid-999")
    assert.equal(sentHeaders.get("x-device-id"), "machine_local-uid-999")
  } finally {
    globalThis.fetch = originalFetch
  }
})


const USAGE_AUTH = {
  access: "bc-fake",
  uid: "20080000000005621",
  accountId: "小艺Work 5621",
  metadata: { deviceId: "machine_uid" },
}

const BILLING_OK = {
  errorCode: "0",
  errorMessage: "Success",
  celiaPremiumPrivilege: {
    membership: { skuGroupId: "xy_free_benefit", skuGroupName: "小艺体验版" },
    aiPoints: { freePoints: 200, totalPoints: 200 },
  },
}

const jsonOk = (body) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test("usage：billing 与 ledger 并发发出（总耗时是 max 而不是 sum）", async () => {
  const hooks = await hooksOf()
  const originalFetch = globalThis.fetch
  const began = Date.now()
  let billingCalls = 0
  let ledgerCalls = 0
  let ledgerStartedAt = -1
  let billingEndedAt = -1

  globalThis.fetch = async (url) => {
    const target = String(url)
    const at = Date.now() - began
    if (target.includes("/order/operate")) {
      ledgerCalls += 1
      ledgerStartedAt = at
      await delay(40)
      return jsonOk({ errorCode: "0", errorMessage: "Success", detail: { records: [] } })
    }
    billingCalls += 1
    await delay(120)
    billingEndedAt = Date.now() - began
    return jsonOk(BILLING_OK)
  }

  try {
    const usage = await hooks.auth.usage(async () => USAGE_AUTH, {}, {})

    assert.equal(billingCalls, 1)
    assert.equal(ledgerCalls, 1)
    assert.ok(
      ledgerStartedAt >= 0 && ledgerStartedAt < billingEndedAt,
      `ledger 应在 billing 结束前开始（ledger=${ledgerStartedAt}ms, billingEnd=${billingEndedAt}ms）`,
    )
    assert.deepEqual(usage.windows, [{ name: "点数", unit: "点数", balance: 200 }])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("usage：billing 401 + 本机同 uid 更新的票 → 采纳新票重试一次，不标账号过期", async () => {
  const cachedAt = 1_000
  const auth = {
    ...USAGE_AUTH,
    metadata: { deviceId: "machine_uid", credentialCreatedAt: cachedAt },
  }
  const hooks = await hooksOf({
    __localReaders: {
      readBusinessCredential: async () => ({
        credential: "bc-fresh",
        uid: USAGE_AUTH.uid,
        createdAt: cachedAt + 1,
        validTimeSec: Math.floor(Date.now() / 1000) + 3600,
      }),
      readAuthSession: async () => ({}),
      deviceIdFor: () => "machine_uid",
    },
  })
  const originalFetch = globalThis.fetch
  let billingCalls = 0

  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.includes("/order/operate")) {
      return jsonOk({ errorCode: "0", errorMessage: "Success", detail: { records: [] } })
    }
    billingCalls += 1
    if (billingCalls === 1) {
      return new Response(
        JSON.stringify({ code: "authFailed", desc: "Permission denied with the request resource" }),
        { status: 401, headers: { "content-type": "application/json" } },
      )
    }
    return jsonOk(BILLING_OK)
  }

  try {
    const usage = await hooks.auth.usage(async () => auth, {}, {})
    assert.equal(billingCalls, 2, "401 后必须用新票重试恰好一次")
    assert.equal(usage.error, undefined, "重试成功就不是登录失效")
    assert.deepEqual(usage.windows, [{ name: "点数", unit: "点数", balance: 200 }])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("usage：billing 403（权益）→ 不标账号过期，也不去读本机新票", async () => {
  let localReads = 0
  const hooks = await hooksOf({
    __localReaders: {
      readBusinessCredential: async () => {
        localReads += 1
        return null
      },
      readAuthSession: async () => ({}),
      deviceIdFor: () => "machine_uid",
    },
  })
  const originalFetch = globalThis.fetch

  globalThis.fetch = async (url) => {
    if (String(url).includes("/order/operate")) {
      return jsonOk({ errorCode: "0", errorMessage: "Success", detail: { records: [] } })
    }
    return new Response(JSON.stringify({ code: "forbidden", desc: "no privilege" }), {
      status: 403,
      headers: { "content-type": "application/json" },
    })
  }

  try {
    const usage = await hooks.auth.usage(async () => USAGE_AUTH, {}, {})
    assert.equal(localReads, 0, "403 是权益问题，换票也救不回来，不该读本机新票")
    assert.equal(usage.signIn, undefined, "不能把账号标成待重新登录")
    assert.match(usage.error, /403/)
    assert.deepEqual(usage.windows, [])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("usage：ledger 失败只降级 —— billing 卡片照常返回钱包窗口", async () => {
  const hooks = await hooksOf()
  const originalFetch = globalThis.fetch
  let ledgerCalls = 0

  globalThis.fetch = async (url) => {
    if (String(url).includes("/order/operate")) {
      ledgerCalls += 1
      throw new Error("ledger down")
    }
    return jsonOk(BILLING_OK)
  }

  try {
    const usage = await hooks.auth.usage(async () => USAGE_AUTH, {}, {})
    assert.equal(ledgerCalls, 1, "ledger 仍会被调用（只是失败不致命）")
    assert.deepEqual(usage, {
      plan: "小艺体验版",
      user: "小艺Work 5621",
      windows: [{ name: "点数", unit: "点数", balance: 200 }],
    })
    assert.equal("balance" in usage, false, "有窗口时不再发顶层 balance（避免重复一行）")
    assert.equal("error" in usage, false)
  } finally {
    globalThis.fetch = originalFetch
  }
})
