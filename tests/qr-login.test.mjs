import test, { afterEach } from "node:test"
import assert from "node:assert/strict"

import { beginQrLogin, QR_INSTRUCTIONS, _test } from "../src/qr-login.mjs"

afterEach(() => {
  _test.hooks = { beginBrowserLogin: undefined }
})

function fakeFlow(overrides = {}) {
  return {
    url: "https://oauth-login.cloud.huawei.com/oauth2/v3/authorize?state=s1",
    method: "auto",
    opened: false,
    instructions: "magpie 会打开下面的登录链接",
    async callback() {
      return { type: "success", access: "bc", uid: "u", metadata: { deviceId: "d" } }
    },
    ...overrides,
  }
}

test("扫码登录：替换为扫码引导文案，URL / method / callback 原样透传", async () => {
  const seen = []
  _test.hooks.beginBrowserLogin = async (opts) => {
    seen.push(opts)
    return fakeFlow()
  }
  const flow = await beginQrLogin({ signal: "sig" })
  assert.deepEqual(seen, [{ signal: "sig" }])
  assert.equal(flow.instructions, QR_INSTRUCTIONS)
  assert.match(flow.instructions, /扫一扫/)
  assert.match(flow.instructions, /左侧/)
  assert.doesNotMatch(flow.instructions, /点「扫码登录」/, "授权页本来就显示二维码，不能再让用户找按钮");
  assert.match(flow.instructions, /华为云 App 的扫一扫进的是华为云控制台/, "必须点明华为云 App 扫的不是这个码")
  assert.equal(flow.method, "auto")
  assert.match(flow.url, /oauth-login\.cloud\.huawei\.com/)
  assert.deepEqual(await flow.callback(), { type: "success", access: "bc", uid: "u", metadata: { deviceId: "d" } })
})

test("扫码登录：回调端口被占用时进入粘贴链接模式，引导文案仍是扫码", async () => {
  _test.hooks.beginBrowserLogin = async () =>
    fakeFlow({
      method: "code",
      instructions: "端口 17355 被小艺Work 客户端占用…",
      async callback(value) {
        return { type: "success", code: value }
      },
    })
  const flow = await beginQrLogin()
  assert.equal(flow.method, "code")
  // 端口占用时没有本机回调服务：必须保留"粘贴回调链接"提示，不能再谎称自动跳回。
  assert.match(flow.instructions, /粘贴回调链接/)
  assert.match(flow.instructions, /华为账号二维码/)
  assert.doesNotMatch(flow.instructions, /自动跳回 Magpie/)
  assert.deepEqual(await flow.callback("the-code"), { type: "success", code: "the-code" })
})

test("扫码登录：底层直接失败时原样透传，不套扫码文案", async () => {
  _test.hooks.beginBrowserLogin = async () => ({ type: "failed", error: "端口 17355 被占用" })
  const flow = await beginQrLogin()
  assert.equal(flow.type, "failed")
  assert.equal(flow.error, "端口 17355 被占用")
  assert.equal(flow.instructions, undefined)
})

test("扫码登录：底层抛错时向上抛出（由上层统一转 failed）", async () => {
  _test.hooks.beginBrowserLogin = async () => {
    throw new Error("回调服务启动失败")
  }
  await assert.rejects(() => beginQrLogin(), /回调服务启动失败/)
})
