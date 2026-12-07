import { beginBrowserLogin } from "./browser-login.mjs"

// 华为云扫码登录 = 官方登录页自带的「华为云 App 扫码」能力：
// 用户在华为账号授权页选择「扫码登录」，用华为云 App（或华为账号 App）扫
// 页面二维码并在手机上确认，PC 浏览器随后自动跳回本机回调，插件收到 code。
// 授权流程与「浏览器登录」完全同一条 PKCE 链路，这里只替换入口文案与引导。
export const QR_INSTRUCTIONS =
  "授权页左侧就是登录二维码：用手机的「控制中心 > 扫一扫」，或「设置 > 华为账号 > 扫一扫」扫描它，" +
  "在手机上确认后，页面会自动跳回 Magpie 完成登录。扫不了码时，直接在右侧输入手机号/账号和密码登录也行。"

export const _test = { hooks: { beginBrowserLogin } }

function flowOf() {
  const hook = _test.hooks?.beginBrowserLogin
  return typeof hook === "function" ? hook : beginBrowserLogin
}

export async function beginQrLogin({ signal } = {}) {
  const flow = await flowOf()({ signal })
  if (flow?.type === "failed") return flow
  return {
    ...flow,
    instructions: QR_INSTRUCTIONS,
  }
}
