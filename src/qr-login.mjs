import { beginBrowserLogin } from "./browser-login.mjs"

// 华为云扫码登录 = 官方登录页自带的「华为云 App 扫码」能力：
// 用户在华为账号授权页选择「扫码登录」，用华为云 App（或华为账号 App）扫
// 页面二维码并在手机上确认，PC 浏览器随后自动跳回本机回调，插件收到 code。
// 授权流程与「浏览器登录」完全同一条 PKCE 链路，这里只替换入口文案与引导。
export const QR_INSTRUCTIONS =
  "授权页左侧就是华为账号（HUAWEI ID）二维码：用手机「控制中心 > 扫一扫」，或「设置 > 华为账号 > 扫一扫」扫描，" +
  "在手机上确认后自动跳回 Magpie。注意：华为云 App 的扫一扫进的是华为云控制台，不是这里。\n" +
  "如果提示「绑定手机号」，说明该华为账号还没绑定：按提示绑定一次即可继续，之后授权不再要求；" +
  "等待期间不要关闭本窗口，绑定完成后会自动回到 Magpie。"

export const _test = { hooks: { beginBrowserLogin } }

function flowOf() {
  const hook = _test.hooks?.beginBrowserLogin
  return typeof hook === "function" ? hook : beginBrowserLogin
}

export async function beginQrLogin({ signal } = {}) {
  const flow = await flowOf()({ signal })
  if (flow?.type === "failed") return flow
  // 端口被占用时浏览器登录会退化成「粘贴回调链接」；此时必须保留原来的
  // instructions，否则用户会被误导成"授权后自动跳回"，而根本没有本机回调服务。
  const fallback = flow?.method === "code"
  if (fallback) {
    const base = String(flow.instructions ?? "").trim()
    return {
      ...flow,
      instructions: base
        ? `${base}\n\n扫码入口说明：授权页左侧就是华为账号二维码，用手机扫一扫确认；本机回调端口被占用，确认后请按提示粘贴回调链接。`
        : QR_INSTRUCTIONS,
    }
  }
  return {
    ...flow,
    instructions: QR_INSTRUCTIONS,
  }
}
