import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  CATALOG,
  DEFAULT_MODEL_ID,
  providerModelTable,
  resolveModelId,
  staticModelTable,
} from "../src/models.mjs"
import { API_BASE, ICON, PROVIDER_NAME, SDK, USER_AGENT } from "../src/config.mjs"

const EXPECTED_IDS = [
  "Auto-Model",
  "LLM_DeepSeekV4_Think",
  "DeepSeek_V4.1_Flash_VE",
  "OpenPanguV2-Pro",
  "LLM_GLM5.3",
  "GLM_5.3_FLASH_VE",
  "MiniMax_M3.1_Flash",
  "Kimi_K3.1_Pro_VE",
]

const EXPECTED_NAMES = [
  "Auto-Model",
  "DeepSeek-V4-Flash",
  "DeepSeek-V4.1-Flash",
  "openPangu-2.1-Pro",
  "GLM-5.3",
  "GLM-5.3-Flash",
  "MiniMax M3.1 Flash",
  "Kimi K3.1 Pro",
]

const MODALITIES = ["text", "image", "audio", "video", "pdf"]

test("目录就是那 8 条，id / 显示名与上游一致", () => {
  assert.equal(CATALOG.length, 8)
  assert.deepEqual(CATALOG.map((m) => m.id), EXPECTED_IDS)
  assert.deepEqual(CATALOG.map((m) => m.name), EXPECTED_NAMES)
  assert.equal(DEFAULT_MODEL_ID, "Auto-Model")
})

test("每条模型都同时有两套形状：顶层平字段 + api/capabilities", () => {
  const table = staticModelTable()
  assert.deepEqual(Object.keys(table), EXPECTED_IDS)

  for (const [id, m] of Object.entries(table)) {
    assert.equal(m.id, id, `${id}: key 与 id 必须一致（网关按 id 路由）`)
    assert.equal(m.status, "active")
    assert.equal(typeof m.rate, "number", `${id}: rate 必须是数字倍率`)
    assert.ok(m.cost && typeof m.cost.cache?.read === "number", `${id}: cost 形状`)

    assert.equal(typeof m.reasoning, "boolean", `${id}: reasoning 要在顶层`)
    assert.equal(typeof m.attachment, "boolean", `${id}: attachment 要在顶层`)
    assert.equal(typeof m.tool_call, "boolean", `${id}: tool_call 是 config 路径的拼写`)
    assert.ok(Array.isArray(m.modalities?.input), `${id}: modalities.input 要在顶层`)
    assert.ok(Array.isArray(m.modalities?.output))

    assert.equal(m.api?.id, id, `${id}: api.id 必须等于上游 id`)
    assert.equal(m.api?.url, API_BASE, `${id}: api.url 指向网关 base`)
    assert.equal(m.api?.npm, SDK, `${id}: api.npm 要写清 SDK`)
    assert.match(String(m.api?.npm), /^@ai-sdk\//)
    for (const key of ["temperature", "reasoning", "attachment", "toolcall", "interleaved"]) {
      assert.equal(typeof m.capabilities?.[key], "boolean", `${id}: capabilities.${key} 必须是布尔`)
    }
    for (const direction of ["input", "output"]) {
      for (const modality of MODALITIES) {
        assert.equal(
          typeof m.capabilities[direction][modality],
          "boolean",
          `${id}: capabilities.${direction}.${modality} 必须是显式布尔（省略会被 models.dev 误判）`,
        )
      }
    }
    assert.equal(m.tool_call, m.capabilities.toolcall)
  }
})

const IMAGE_MODEL_IDS = [
  "DeepSeek_V4.1_Flash_VE",
  "GLM_5.3_FLASH_VE",
  "MiniMax_M3.1_Flash",
  "Kimi_K3.1_Pro_VE",
]

test("图片能力按实网探测：4 个 true、其余 false；audio/video/pdf 一律 false", () => {
  const modelTable = staticModelTable()
  const seesImage = new Set(IMAGE_MODEL_IDS)
  assert.deepEqual(
    EXPECTED_IDS.filter((id) => seesImage.has(id)),
    IMAGE_MODEL_IDS,
    "图片模型清单必须都在目录里",
  )

  for (const [id, m] of Object.entries(modelTable)) {
    const expected = seesImage.has(id)
    assert.equal(m.capabilities.input.image, expected, `${id}: 图片能力只认实测结果`)
    assert.equal(m.attachment, expected, `${id}: attachment 与图片能力同源`)
    assert.equal(m.capabilities.attachment, expected, `${id}`)
    assert.deepEqual(m.modalities.input, expected ? ["text", "image"] : ["text"], `${id}`)
    assert.deepEqual(m.modalities.output, ["text"], `${id}: 没有图片输出证据`)

    for (const modality of ["audio", "video", "pdf"]) {
      assert.equal(m.capabilities.input[modality], false, `${id}: input.${modality} 没有实测证据`)
      assert.equal(m.capabilities.output[modality], false, `${id}: output.${modality} 没有实测证据`)
    }
  }
})

test("context/output 按官网规格 + 本机实测可用值固定", () => {
  const modelTable = staticModelTable()
  const expected = {
    "Auto-Model": { context: 200_000, output: 131_072 },
    LLM_DeepSeekV4_Think: { context: 500_000, output: 393_216 },
    "DeepSeek_V4.1_Flash_VE": { context: 1_000_000, output: 393_216 },
    "OpenPanguV2-Pro": { context: 500_000, output: 131_072 },
    "LLM_GLM5.3": { context: 500_000, output: 131_072 },
    "GLM_5.3_FLASH_VE": { context: 700_000, output: 131_072 },
    "MiniMax_M3.1_Flash": { context: 900_000, output: 524_288 },
    "Kimi_K3.1_Pro_VE": { context: 700_000, output: 1_048_576 },
  }
  for (const [id, m] of Object.entries(modelTable)) {
    assert.deepEqual(m.limit, expected[id], `${id}: limit`)
  }
})

test("reasoning：官方思考模型全部 true；只有 DeepSeek-V4.1 有真实档位", () => {
  const table = staticModelTable()
  for (const id of EXPECTED_IDS) {
    assert.equal(table[id].reasoning, true, `${id}: 顶层 reasoning`)
    assert.equal(table[id].capabilities.reasoning, true, `${id}: capabilities.reasoning`)
  }
  for (const id of EXPECTED_IDS) {
    const expected = id === "DeepSeek_V4.1_Flash_VE"
    assert.equal("variants" in table[id], expected, `${id}: variants`)
  }
  for (const m of CATALOG) {
    const expected = m.id === "DeepSeek_V4.1_Flash_VE"
    assert.equal("variants" in m, expected, `${m.id}: CATALOG variants`)
  }
})

test("档位名必须落在宿主 reasoning level 词表内（否则宿主静默丢弃）", () => {
  const HOST_VOCAB = new Set([
    "none", "min", "minimal", "low", "medium", "high", "xhigh", "max", "fast", "priority",
  ])
  const modelTable = staticModelTable()
  const deepSeekVariants = modelTable["DeepSeek_V4.1_Flash_VE"].variants
  assert.ok(deepSeekVariants && typeof deepSeekVariants === "object", "必须声明 variants")
  const levels = Object.keys(deepSeekVariants)
  assert.deepEqual(levels, ["none", "high"], "档位名应为 none/high")
  for (const level of levels) {
    assert.ok(HOST_VOCAB.has(level), `档位 ${level} 必须在宿主词表内`)
    const effort = deepSeekVariants[level]?.reasoningEffort
    assert.ok(HOST_VOCAB.has(String(effort)), `${level}.reasoningEffort 也必须是词表内的词`)
  }
  for (const bad of ["off", "on", "disabled", "enabled"]) {
    assert.equal(bad in deepSeekVariants, false, `档位不应使用宿主不认的 ${bad}`)
  }
})

test("倍率 = 厂商「消耗Nx」里的数字；Auto-Model 没给就是 0，不是免费", () => {
  const modelTable = staticModelTable()
  assert.equal(modelTable["Auto-Model"].rate, 0)
  assert.equal(modelTable["LLM_DeepSeekV4_Think"].rate, 1)
  assert.equal(modelTable["DeepSeek_V4.1_Flash_VE"].rate, 1)
  assert.equal(modelTable["OpenPanguV2-Pro"].rate, 1)
  assert.equal(modelTable["LLM_GLM5.3"].rate, 8)
  assert.equal(modelTable["GLM_5.3_FLASH_VE"].rate, 0.8)
  assert.equal(modelTable["MiniMax_M3.1_Flash"].rate, 1)
  assert.equal(modelTable["Kimi_K3.1_Pro_VE"].rate, 13)
  for (const m of Object.values(modelTable)) assert.equal("free" in m, false)
})

test("别名收敛到上游 id；认不出的 id 原样返回", () => {
  assert.equal(resolveModelId("auto"), "Auto-Model")
  assert.equal(resolveModelId("Auto-Model"), "Auto-Model")
  assert.equal(resolveModelId("AUTO-MODEL"), "Auto-Model")
  assert.equal(resolveModelId("deepseek-v4-flash"), "LLM_DeepSeekV4_Think")
  assert.equal(resolveModelId("DeepSeek-V4-Flash"), "LLM_DeepSeekV4_Think")
  assert.equal(resolveModelId("glm-5.3"), "LLM_GLM5.3")
  assert.equal(resolveModelId("GLM-5.3-Flash"), "GLM_5.3_FLASH_VE")
  assert.equal(resolveModelId("minimax m3.1 flash"), "MiniMax_M3.1_Flash")
  assert.equal(resolveModelId("kimi-k3.1-pro"), "Kimi_K3.1_Pro_VE")
  assert.equal(resolveModelId(""), "Auto-Model")
  assert.equal(resolveModelId(undefined), "Auto-Model")
  assert.equal(resolveModelId("NoSuchModel_xyz"), "NoSuchModel_xyz")
})

test("staticModelTable 每次都是深拷贝：改返回值不会污染目录", () => {
  const first = staticModelTable()
  first["Auto-Model"].capabilities.input.text = false
  first["Auto-Model"].modalities.input.push("image")
  first["Auto-Model"].limit.context = 1

  const second = staticModelTable()
  assert.equal(second["Auto-Model"].capabilities.input.text, true)
  assert.deepEqual(second["Auto-Model"].modalities.input, ["text"])
  assert.ok(second["Auto-Model"].limit.context > 1)
  assert.notEqual(second["Auto-Model"], first["Auto-Model"])

  const provider = providerModelTable()
  assert.deepEqual(Object.keys(provider), EXPECTED_IDS)
  assert.notEqual(provider["Auto-Model"], second["Auto-Model"])
})

test("config 常量与 package.json / registry-entry.json / 官方 UA 形态一致（防漂移）", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  const registry = JSON.parse(readFileSync(new URL("../registry-entry.json", import.meta.url), "utf8"))

  assert.equal(ICON, pkg.magpie.icon, "config.ICON 必须与 package.json.magpie.icon 逐字相同")
  assert.equal(ICON, registry.icon, "registry-entry.json 的 icon 必须与 config.ICON 逐字相同")
  assert.match(ICON, /^data:image\/svg\+xml,/, "使用插件自绘 SVG 图标")
  assert.ok(ICON.length <= (3 << 19), "超过宿主 1.5 MB 限制会被丢掉")

  assert.equal(PROVIDER_NAME, "小艺Work")
  assert.equal(PROVIDER_NAME, pkg.magpie.name)
  assert.equal(PROVIDER_NAME, registry.name)

  assert.match(USER_AGENT, /^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\)/)
  assert.match(USER_AGENT, /AppleWebKit\/537\.36 \(KHTML, like Gecko\)/)
  assert.match(USER_AGENT, /Chrome\/152\.\d+\.\d+\.\d+ Electron\/44\.7\.0 Safari\/537\.36$/)
  assert.doesNotMatch(USER_AGENT, /magpie/i)
  assert.doesNotMatch(USER_AGENT, /^(node|bun\/)/i, "不能是运行时默认 UA")

  for (const file of ["../src/http.mjs", "../src/gateway.mjs", "../src/desktop-api.mjs", "../index.mjs"]) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8")
    assert.match(src, /"user-agent":\s*USER_AGENT|set\("user-agent",\s*USER_AGENT\)/, `${file}: 必须显式带官方 UA`)
  }

  assert.equal(SDK, "@ai-sdk/openai-compatible")
  assert.equal(API_BASE, "https://hag-drcn.op.dbankcloud.com/celia/v1/sse-api")
})