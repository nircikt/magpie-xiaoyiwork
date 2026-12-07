
import test, { beforeEach } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { createHash } from "node:crypto"

import { CLIENT_ID, GATEWAY_ORIGIN, USER_AGENT } from "../src/config.mjs"
import { CODES, upstreamError } from "../src/errors.mjs"
import { apiFetch } from "../src/http.mjs"
import {
  _test as browserTest,
  AUTHORIZE_URL,
  TOKEN_URL,
  UID_URL,
  REDIRECT_URI,
  CALLBACK_PORT,
  SCOPE,
  base64url,
  newPkce,
  buildAuthorizeUrl,
  decodeIdToken,
  exchangeCodeForToken,
  fetchUid,
  startCallbackServer,
  parseCallbackInput,
  completeBrowserLogin,
  beginBrowserLogin,
} from "../src/browser-login.mjs"

const UID = "2008123456785621"
const NOW = 1_800_000_000_000
const VALID_SEC = Math.floor(NOW / 1000) + 86400

function offlineHooks(overrides = {}) {
  const refuse = (what) => async () => {
    throw new Error(`测试不应${what}`)
  }
  return {
    apiFetch: refuse("发网络请求"),
    exchangeCodeForToken: refuse("发网络请求"),
    fetchUid: refuse("发网络请求"),
    createBusinessCredential: refuse("发网络请求"),
    readBusinessCredential: refuse("读注册表"),
    writeBusinessCredential: refuse("写注册表"),
    deviceIdFor: refuse("读机器标识"),
    startCallbackServer: refuse("监听端口"),
    completeBrowserLogin: refuse("完成登录"),
    now: () => NOW,
    ...overrides,
  }
}

beforeEach(() => {
  browserTest.hooks = offlineHooks()
})

function jwtOf(payload) {
  const header = base64url(Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })))
  const body = base64url(Buffer.from(JSON.stringify(payload)))
  return `${header}.${body}.fake-signature`
}

function httpGet(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path, agent: false }, (res) => {
      let body = ""
      res.setEncoding("utf8")
      res.on("data", (chunk) => {
        body += chunk
      })
      res.on("end", () => resolve({ status: res.statusCode, body }))
    })
    req.on("error", reject)
  })
}


test("PKCE：verifier 43 字符、字符集合规，challenge = base64url(sha256(verifier, ascii))", () => {
  for (let i = 0; i < 20; i += 1) {
    const { verifier, challenge, state } = newPkce()
    assert.equal(verifier.length, 43)
    assert.match(verifier, /^[A-Za-z0-9\-._~]{43}$/)
    assert.equal(challenge, createHash("sha256").update(verifier, "ascii").digest("base64url"))
    assert.match(challenge, /^[A-Za-z0-9_-]{43}$/)
    assert.match(state, /^[0-9a-f]{32}$/)
  }
})

test("base64url：无 padding、URL-safe 字母表", () => {
  assert.equal(base64url(Buffer.from("hello")), "aGVsbG8")
  assert.equal(base64url(Buffer.from([0xfb, 0xff])), "-_8")
  assert.equal(base64url(Buffer.from([0xfb, 0xff])).includes("="), false)
})

test("buildAuthorizeUrl：参数逐项与客户端 0.7.7 一致（auth.md §2.1）", () => {
  const url = buildAuthorizeUrl({ challenge: "CHALLENGE_43", state: "STATE_32" })
  const parsed = new URL(url)

  assert.equal(`${parsed.origin}${parsed.pathname}`, AUTHORIZE_URL)
  const query = parsed.searchParams
  assert.equal(query.get("response_type"), "code")
  assert.equal(query.get("access_type"), "offline")
  assert.equal(query.get("client_id"), CLIENT_ID)
  assert.equal(query.get("client_id"), "6917612679526496902")
  assert.equal(query.get("redirect_uri"), REDIRECT_URI)
  assert.equal(query.get("redirect_uri"), "http://127.0.0.1:17355/auth/callback")
  assert.equal(query.get("scope"), SCOPE)
  assert.equal(
    query.get("scope"),
    "openid profile https://www.huawei.com/auth/drive https://www.huawei.com/auth/drive.xiaoyiwork",
  )
  assert.equal(query.get("code_challenge"), "CHALLENGE_43")
  assert.equal(query.get("code_challenge_method"), "S256")
  assert.equal(query.get("state"), "STATE_32")
  assert.equal(query.get("display"), "page")

  assert.deepEqual([...query.keys()].sort(), [
    "access_type",
    "client_id",
    "code_challenge",
    "code_challenge_method",
    "display",
    "redirect_uri",
    "response_type",
    "scope",
    "state",
  ])

  assert.match(url, /redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A17355%2Fauth%2Fcallback/)
})

test("buildAuthorizeUrl：缺 challenge / state → internal_error（不拼半条 URL）", () => {
  assert.throws(
    () => buildAuthorizeUrl({ challenge: "", state: "s" }),
    (err) => err.code === CODES.internalError,
  )
  assert.throws(
    () => buildAuthorizeUrl({ challenge: "c" }),
    (err) => err.code === CODES.internalError,
  )
})


test("decodeIdToken：手工 JWT 的 payload 原样返回", () => {
  const payload = {
    openid: "AQB-openid",
    sub: "MDF-union",
    display_name: "178******97",
    nickname: "178******97",
    uid: UID,
  }
  assert.deepEqual(decodeIdToken(jwtOf(payload)), payload)
})

test("decodeIdToken：非 JWT / 坏 payload → invalid_request", () => {
  const bad = [
    "",
    "not-a-jwt",
    "a.b",
    "a.b.c.d",
    `${base64url(Buffer.from("{}"))}.${base64url(Buffer.from("not json"))}.sig`,
  ]
  for (const jwt of bad) {
    assert.throws(
      () => decodeIdToken(jwt),
      (err) => err.code === CODES.invalidRequest,
      `应拒绝 ${JSON.stringify(jwt)}`,
    )
  }
})


test("parseCallbackInput：完整本机回调链接 → code + state + stateMatch", () => {
  const parsed = parseCallbackInput(
    "http://127.0.0.1:17355/auth/callback?code=the-code&state=the-state",
    { expectedState: "the-state" },
  )
  assert.deepEqual(parsed, {
    code: "the-code",
    state: "the-state",
    fromUrl: true,
    stateMatch: true,
  })

  const mismatch = parseCallbackInput(
    "http://127.0.0.1:17355/auth/callback?code=the-code&state=other",
    { expectedState: "the-state" },
  )
  assert.equal(mismatch.code, "the-code")
  assert.equal(mismatch.stateMatch, false)

  const unchecked = parseCallbackInput(
    "http://127.0.0.1:17355/auth/callback?code=c&state=s",
  )
  assert.equal(unchecked.stateMatch, null)
})

test("parseCallbackInput：裸 code 可用（state 无法核对，但 PKCE 仍把 code 绑定在本次登录上）", () => {
  assert.deepEqual(parseCallbackInput("  abc_123-XYZ  "), {
    code: "abc_123-XYZ",
    state: "",
    fromUrl: false,
    stateMatch: null,
  })
})

test("parseCallbackInput：about:blank / chrome:// / 普通 https / 空串一律拒绝，绝不当成裸 code", () => {
  for (const bad of [
    "",
    "   ",
    "about:blank",
    "chrome://settings",
    "file:///C:/tmp/cb.html",
    "javascript:alert(1)",
    "https://evil.example/auth/callback?code=x&state=y",
    "http://127.0.0.1:17355/not-the-callback?code=x",
    "http://127.0.0.1:17355/auth/callback?state=x",
  ]) {
    assert.throws(
      () => parseCallbackInput(bad),
      (err) => err.code === CODES.invalidRequest,
      `应拒绝 ${JSON.stringify(bad)}`,
    )
  }
})

test("parseCallbackInput：上游回 error（用户取消授权）→ sign_in_required，不把 error 当 code", () => {
  assert.throws(
    () =>
      parseCallbackInput(
        "http://127.0.0.1:17355/auth/callback?error=access_denied&error_description=user%20cancelled",
      ),
    (err) => {
      assert.equal(err.code, CODES.signInRequired)
      assert.match(err.message, /user cancelled/)
      return true
    },
  )
})


test("startCallbackServer：state 一致 → 200 页面 + resolve(code)，并关闭端口", async () => {
  const server = await startCallbackServer({ port: 0, state: "st" })
  try {
    assert.equal(typeof server.port, "number")
    assert.notEqual(server.port, 0)

    const request = httpGet(server.port, "/auth/callback?code=the-code&state=st")
    assert.equal(await server.codePromise, "the-code")
    const response = await request
    assert.equal(response.status, 200)
    assert.match(response.body, /登录成功/)

    await assert.rejects(httpGet(server.port, "/auth/callback?code=x&state=st"))
  } finally {
    server.close()
  }
})

test("startCallbackServer：state 不一致 → 400 且不结算，正确回调仍可完成登录", async () => {
  const server = await startCallbackServer({ port: 0, state: "expected" })
  try {
    const rejected = await httpGet(server.port, "/auth/callback?code=stolen&state=wrong")
    assert.equal(rejected.status, 400)

    const settled = server.codePromise.then(
      (code) => ({ ok: true, code }),
      (error) => ({ ok: false, error }),
    )
    assert.equal(await Promise.race([settled, Promise.resolve("pending")]), "pending")

    const response = await httpGet(server.port, "/auth/callback?code=the-code&state=expected")
    assert.equal(response.status, 200)
    assert.deepEqual(await settled, { ok: true, code: "the-code" })
  } finally {
    server.close()
  }
})

test("startCallbackServer：超时 → upstream_timeout，且端口被关掉", async () => {
  const server = await startCallbackServer({ port: 0, state: "st", timeoutMs: 30 })
  await assert.rejects(server.codePromise, (err) => {
    assert.equal(err.code, CODES.upstreamTimeout)
    assert.match(err.message, /超时/)
    return true
  })
  await assert.rejects(httpGet(server.port, "/auth/callback?code=x&state=st"))
})

test("startCallbackServer：abort → 关闭服务并 reject（不让等待永远挂着）", async () => {
  const controller = new AbortController()
  const server = await startCallbackServer({
    port: 0,
    state: "st",
    signal: controller.signal,
  })
  const rejection = assert.rejects(server.codePromise, (err) => {
    assert.equal(err.code, CODES.upstreamTimeout)
    assert.match(err.message, /取消/)
    return true
  })
  controller.abort()
  await rejection
  await assert.rejects(httpGet(server.port, "/auth/callback?code=x&state=st"))
})

test("startCallbackServer：端口被占 → concurrency_conflict + 可行动的贴链接提示", async () => {
  const first = await startCallbackServer({ port: 0, state: "one" })
  try {
    await assert.rejects(
      startCallbackServer({ port: first.port, state: "two" }),
      (err) => {
        assert.equal(err.code, CODES.concurrencyConflict)
        assert.equal(err.status, 409)
        assert.match(err.message, new RegExp(`端口 ${first.port} 被小艺Work 客户端占用`))
        assert.match(err.message, /粘贴回调链接/)
        return true
      },
    )
  } finally {
    first.close()
  }
})


test("exchangeCodeForToken：POST 表单、无 client_secret、字段与客户端一致", async () => {
  let seen = null
  browserTest.hooks = offlineHooks({
    apiFetch: async (url, options) => {
      seen = { url, options }
      return {
        scope: SCOPE,
        access_token: "at-124",
        refresh_token: "rt-124",
        token_type: "Bearer",
        expires_in: "1200",
        id_token: "id-956",
      }
    },
  })

  const verifier = "v".repeat(43)
  const token = await exchangeCodeForToken({ code: "the-code", verifier })

  assert.equal(seen.url, TOKEN_URL)
  assert.equal(seen.options.method, "POST")
  assert.deepEqual(seen.options.form, {
    grant_type: "authorization_code",
    code: "the-code",
    client_id: "6917612679526496902",
    code_verifier: verifier,
    redirect_uri: "http://127.0.0.1:17355/auth/callback",
  })
  assert.equal("client_secret" in seen.options.form, false)
  assert.deepEqual(token, {
    accessToken: "at-124",
    refreshToken: "rt-124",
    idToken: "id-956",
    expiresIn: 1200,
  })
})

test("exchangeCodeForToken：缺 access_token → upstream_error（不静默继续）", async () => {
  browserTest.hooks = offlineHooks({ apiFetch: async () => ({ refresh_token: "rt" }) })
  await assert.rejects(
    exchangeCodeForToken({ code: "c", verifier: "v" }),
    (err) => err.code === CODES.upstreamError,
  )
})

test("exchangeCodeForToken：真实 apiFetch 发出 form-urlencoded + 官方 UA（不联网，打桩 global.fetch）", async () => {
  const originalFetch = globalThis.fetch
  let seen = null
  globalThis.fetch = async (url, init = {}) => {
    seen = { url: String(url), init, headers: new Headers(init.headers) }
    return new Response(
      JSON.stringify({ access_token: "at", refresh_token: "rt", id_token: "jwt", expires_in: 3600 }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }

  try {
    browserTest.hooks = offlineHooks({ apiFetch })
    const token = await exchangeCodeForToken({ code: "the-code", verifier: "v".repeat(43) })

    assert.equal(token.accessToken, "at")
    assert.equal(seen.url, TOKEN_URL)
    assert.equal(seen.init.method, "POST")
    assert.equal(seen.headers.get("content-type"), "application/x-www-form-urlencoded")
    assert.equal(seen.headers.get("user-agent"), USER_AGENT)
    const body = String(seen.init.body)
    assert.match(body, /grant_type=authorization_code/)
    assert.match(body, /code=the-code/)
    assert.match(body, /client_id=6917612679526496902/)
    assert.match(body, /code_verifier=v{43}/)
    assert.match(body, /redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A17355%2Fauth%2Fcallback/)
    assert.equal(body.includes("client_secret"), false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("fetchUid：nsp_svc=huawei.oauth2.user.getTokenInfo 表单，uid 数字/字符串都归一成字符串", async () => {
  let seen = null
  browserTest.hooks = offlineHooks({
    apiFetch: async (url, options) => {
      seen = { url, options }
      return { uid: 2008123456785621 }
    },
  })

  const uid = await fetchUid({ openId: "openid-1", accessToken: "at-1" })
  assert.equal(uid, String(2008123456785621))
  assert.equal(seen.url, UID_URL)
  assert.equal(seen.options.method, "POST")
  assert.deepEqual(seen.options.form, {
    nsp_svc: "huawei.oauth2.user.getTokenInfo",
    open_id: "openid-1",
    access_token: "at-1",
  })
})


function loginHooks(overrides = {}) {
  return offlineHooks({
    exchangeCodeForToken: async () => ({
      accessToken: "at-1",
      refreshToken: "rt-1",
      idToken: jwtOf({ openid: "openid-1", display_name: "178******97" }),
      expiresIn: 3600,
    }),
    fetchUid: async () => UID,
    deviceIdFor: async (uid) => `machine_${uid}`,
    createBusinessCredential: async () => ({
      businessCredential: "bc-new",
      validTime: VALID_SEC,
    }),
    readBusinessCredential: async () => null,
    writeBusinessCredential: async () => ({ written: true }),
    ...overrides,
  })
}

test("completeBrowserLogin：返回宿主 oauth 账号形状；同 uid 才把新票写回客户端", async () => {
  const seen = {}
  browserTest.hooks = loginHooks({
    exchangeCodeForToken: async (args) => {
      seen.exchange = args
      return {
        accessToken: "at-1",
        refreshToken: "rt-1",
        idToken: jwtOf({ openid: "openid-1", display_name: "178******97" }),
        expiresIn: 3600,
      }
    },
    fetchUid: async (args) => {
      seen.uid = args
      return UID
    },
    createBusinessCredential: async (args) => {
      seen.create = args
      return { businessCredential: "bc-new", validTime: VALID_SEC }
    },
    readBusinessCredential: async () => ({
      credential: "bc-old",
      uid: UID,
      createdAt: 1,
      validTimeSec: 2,
    }),
    writeBusinessCredential: async (args) => {
      seen.write = args
      return { written: true }
    },
  })

  const signal = AbortSignal.timeout(5000)
  const result = await completeBrowserLogin({ code: "the-code", verifier: "v".repeat(43), signal })

  assert.deepEqual(result, {
    type: "success",
    access: "bc-new",
    refresh: "rt-1",
    expires: VALID_SEC * 1000,
    accountId: "178******97",
    uid: UID,
    metadata: {
      deviceId: `machine_${UID}`,
      credentialCreatedAt: NOW,
      gateway: GATEWAY_ORIGIN,
    },
  })

  assert.equal(seen.exchange.code, "the-code")
  assert.equal(seen.exchange.verifier, "v".repeat(43))
  assert.equal(seen.exchange.signal, signal)
  assert.deepEqual(seen.uid, { openId: "openid-1", accessToken: "at-1", signal })
  assert.deepEqual(seen.create, {
    accessToken: "at-1",
    uid: UID,
    deviceId: `machine_${UID}`,
    signal,
  })
  assert.deepEqual(seen.write, {
    credential: "bc-new",
    uid: UID,
    createdAt: NOW,
    validTimeSec: VALID_SEC,
  })
  assert.equal(JSON.stringify(seen.write).includes("rt-1"), false)
})

test("completeBrowserLogin：本机存的是另一个 uid → 跳过写回（绝不跨账号覆盖）", async () => {
  let wrote = false
  browserTest.hooks = loginHooks({
    readBusinessCredential: async () => ({ credential: "bc-other", uid: "9999999999999999" }),
    writeBusinessCredential: async () => {
      wrote = true
    },
  })

  const result = await completeBrowserLogin({ code: "c", verifier: "v" })
  assert.equal(result.type, "success")
  assert.equal(wrote, false)
})

test("completeBrowserLogin：客户端没装 / 读注册表失败，都安静跳过写回（登录仍成功）", async () => {
  for (const read of [
    async () => null,
    async () => {
      throw new Error("no client")
    },
  ]) {
    let wrote = false
    browserTest.hooks = loginHooks({
      readBusinessCredential: read,
      writeBusinessCredential: async () => {
        wrote = true
      },
    })
    const result = await completeBrowserLogin({ code: "c", verifier: "v" })
    assert.equal(result.type, "success")
    assert.equal(result.access, "bc-new")
    assert.equal(wrote, false)
  }
})

test("completeBrowserLogin：写回失败不连累登录（新票照常返回）", async () => {
  browserTest.hooks = loginHooks({
    readBusinessCredential: async () => ({ credential: "bc-old", uid: UID }),
    writeBusinessCredential: async () => {
      throw new Error("注册表写入被系统拒绝")
    },
  })

  const result = await completeBrowserLogin({ code: "c", verifier: "v" })
  assert.equal(result.type, "success")
  assert.equal(result.access, "bc-new")
})

test("completeBrowserLogin：账号名回退 nickname；没有 refresh_token 时 refresh 是空串（宿主仍能存 oauth）", async () => {
  browserTest.hooks = loginHooks({
    exchangeCodeForToken: async () => ({
      accessToken: "at",
      refreshToken: "",
      idToken: jwtOf({ openid: "o", nickname: "nick" }),
      expiresIn: 3600,
    }),
    createBusinessCredential: async () => ({
      businessCredential: "bc",
    }),
  })

  const result = await completeBrowserLogin({ code: "c", verifier: "v" })
  assert.equal("refresh" in result, true)
  assert.equal(result.refresh, "")
  assert.equal(result.accountId, "nick")
  assert.equal(result.expires, NOW + 7 * 24 * 3600 * 1000)
})

test("completeBrowserLogin：id_token 缺 openid → upstream_error", async () => {
  browserTest.hooks = loginHooks({
    exchangeCodeForToken: async () => ({
      accessToken: "at",
      refreshToken: "rt",
      idToken: jwtOf({ display_name: "x" }),
      expiresIn: 3600,
    }),
  })
  await assert.rejects(
    completeBrowserLogin({ code: "c", verifier: "v" }),
    (err) => err.code === CODES.upstreamError,
  )
})


test("beginBrowserLogin：端口可用 → method auto，authorize 立即返回，code 在 callback 里换", async () => {
  browserTest.hooks = offlineHooks({
    startCallbackServer: async () => ({
      codePromise: Promise.resolve("the-code"),
      port: 17355,
      close() {},
    }),
    completeBrowserLogin: async (args) => ({
      type: "success",
      access: "bc",
      refresh: "rt",
      expires: 1,
      accountId: "a",
      uid: "u",
      metadata: {},
      sawCode: args.code,
      sawVerifier: args.verifier,
    }),
  })

  const authorization = await beginBrowserLogin()
  assert.equal(authorization.method, "auto")
  assert.equal(authorization.opened, false)
  assert.equal(typeof authorization.callback, "function")
  assert.match(authorization.instructions, /magpie 会打开下面的登录链接/)
  assert.match(authorization.url, /oauth-login\.cloud\.huawei\.com\/oauth2\/v3\/authorize/)

  const result = await authorization.callback(undefined, {})
  assert.equal(result.type, "success")
  assert.equal(result.sawCode, "the-code")
  assert.match(result.sawVerifier, /^[A-Za-z0-9\-._~]{43}$/)
})

test("beginBrowserLogin：端口被占 → method code，贴回的回调链接要过 state 校验", async () => {
  browserTest.hooks = offlineHooks({
    startCallbackServer: async () => {
      throw upstreamError(
        `端口 ${CALLBACK_PORT} 被小艺Work 客户端占用，请关闭客户端或改用「粘贴回调链接」`,
        409,
        { code: CODES.concurrencyConflict },
      )
    },
    completeBrowserLogin: async (args) => ({
      type: "success",
      access: "bc",
      refresh: "rt",
      expires: 1,
      accountId: "a",
      uid: "u",
      metadata: {},
      code: args.code,
    }),
  })

  const authorization = await beginBrowserLogin()
  assert.equal(authorization.method, "code")
  assert.equal(authorization.opened, false)
  assert.match(authorization.instructions, /端口 17355/)
  assert.match(authorization.url, /oauth-login\.cloud\.huawei\.com\/oauth2\/v3\/authorize/)

  const state = new URL(authorization.url).searchParams.get("state")
  const success = await authorization.callback(
    `http://127.0.0.1:17355/auth/callback?code=the-code&state=${state}`,
  )
  assert.equal(success.type, "success")
  assert.equal(success.code, "the-code")

  const stale = await authorization.callback(
    "http://127.0.0.1:17355/auth/callback?code=the-code&state=wrong",
  )
  assert.equal(stale.type, "failed")
  assert.match(stale.error, /state/)

  const repeated = await authorization.callback("the-code")
  assert.equal(repeated, success, "同一个登录流程只换票一次")
  const anotherAuthorization = await beginBrowserLogin()
  const bare = await anotherAuthorization.callback("bare-code_123")
  assert.equal(bare.type, "success")
  assert.equal(bare.code, "bare-code_123")
})

test("beginBrowserLogin：回调等待失败（超时 / abort）→ {type:failed,error} 而不是抛栈", async () => {
  const codePromise = Promise.reject(
    upstreamError("等待浏览器登录回调超时（5 分钟），请重新点「从浏览器登录」", 504, {
      code: CODES.upstreamTimeout,
    }),
  )
  codePromise.catch(() => {})
  browserTest.hooks = offlineHooks({
    startCallbackServer: async () => ({ codePromise, port: CALLBACK_PORT, close() {} }),
  })

  const authorization = await beginBrowserLogin()
  const result = await authorization.callback(undefined, {})
  assert.equal(result.type, "failed")
  assert.match(result.error, /超时/)
})

test("beginBrowserLogin：取消 callback 的 signal → 关闭监听并返回 failed（不用等 5 分钟）", async () => {
  let rejectCode = () => {}
  const codePromise = new Promise((_resolve, reject) => {
    rejectCode = reject
  })
  codePromise.catch(() => {})
  let closed = 0
  browserTest.hooks = offlineHooks({
    startCallbackServer: async () => ({
      codePromise,
      port: CALLBACK_PORT,
      close() {
        closed += 1
        rejectCode(
          upstreamError("请求 127.0.0.1 已被取消", 504, { code: CODES.upstreamTimeout }),
        )
      },
    }),
  })

  const authorization = await beginBrowserLogin()
  const controller = new AbortController()
  const pending = authorization.callback(undefined, { signal: controller.signal })
  controller.abort()
  const result = await pending
  assert.equal(result.type, "failed")
  assert.match(result.error, /取消/)
  assert.ok(closed >= 1, "取消后必须把监听关掉（否则端口会占到超时）")
})