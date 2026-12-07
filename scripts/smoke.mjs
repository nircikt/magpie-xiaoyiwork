import { XiaoyiWorkPlugin } from "../index.mjs"
import { staticModelTable } from "../src/models.mjs"

const hooks = await XiaoyiWorkPlugin({}, { panel: false })
if (typeof hooks.config !== "function" || !hooks.auth || !hooks.provider) throw new Error("装配失败：缺少钩子")
const cfg = {}
await hooks.config(cfg)
const provider = cfg.provider.xiaoyiwork
if (!provider || provider.name !== "小艺Work" || !provider.api) throw new Error("装配失败：provider 未注册")

const models = await hooks.provider.models()
const ids = Object.keys(models)
const staticIds = Object.keys(staticModelTable())
if (ids.length !== 8 || ids.join() !== staticIds.join()) throw new Error("模型目录与静态表不一致")

const loader = await hooks.auth.loader(async () => ({}), { id: "xiaoyiwork" })
const list = new Response(JSON.stringify({ object: "list", data: ids.map((id) => ({ id })) }))
const modelsRes = await loader.fetch("https://hag-drcn.op.dbankcloud.com/celia/v1/sse-api/models")
if (modelsRes.status !== 200) throw new Error("loader /models 路由失败")
if ((await modelsRes.json()).data.length !== 8) throw new Error("loader /models 条数不对")

const unsupported = await loader.fetch("https://hag-drcn.op.dbankcloud.com/celia/v1/sse-api/embeddings", { method: "POST", body: "{}" })
if (unsupported.status !== 501) throw new Error("非聊天端点必须 501")

if (typeof hooks.auth.checkin !== "function") throw new Error("缺少每日签到钩子")
if (typeof hooks.tool?.status?.execute !== "function") throw new Error("缺少工作台工具")
void list

console.log(
  JSON.stringify({
    ok: true,
    provider: provider.id,
    models: ids.length,
    checkin: (await hooks.auth.checkin(async () => ({}), { id: "xiaoyiwork" })).outcome,
    tools: Object.keys(hooks.tool),
  }),
)
