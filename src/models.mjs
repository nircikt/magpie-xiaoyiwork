
import { API_BASE, SDK } from "./config.mjs"

const THINK_OFF_ON = Object.freeze({
  none: Object.freeze({ reasoningEffort: "none" }),
  high: Object.freeze({ reasoningEffort: "high" }),
})
export const THINKING_TOGGLE_MODELS = new Set(["DeepSeek_V4.1_Flash_VE"])
export function hasThinkingToggle(id) {
  return THINKING_TOGGLE_MODELS.has(String(id ?? ""))
}

export const CATALOG = [
  {
    id: "Auto-Model",
    name: "Auto-Model",
    rate: 0,
    description: "根据任务自动选择模型",
    limit: { context: 200_000, output: 131_072 },
    image: false,
  },
  {
    id: "LLM_DeepSeekV4_Think",
    name: "DeepSeek-V4-Flash",
    rate: 1,
    description: "快速高效响应 | 正式版",
    limit: { context: 500_000, output: 393_216 },
    image: false,
  },
  {
    id: "DeepSeek_V4.1_Flash_VE",
    name: "DeepSeek-V4.1-Flash",
    rate: 1,
    description: "复杂任务出众",
    limit: { context: 1_000_000, output: 393_216 },
    variants: THINK_OFF_ON,
    image: true,
  },
  {
    id: "OpenPanguV2-Pro",
    name: "openPangu-2.1-Pro",
    rate: 1,
    description: "鸿蒙任务增强",
    limit: { context: 500_000, output: 131_072 },
    image: false,
  },
  {
    id: "LLM_GLM5.3",
    name: "GLM-5.3",
    rate: 8,
    description: "长任务编程旗舰",
    limit: { context: 500_000, output: 131_072 },
    image: false,
  },
  {
    id: "GLM_5.3_FLASH_VE",
    name: "GLM-5.3-Flash",
    rate: 0.8,
    description: "多模态高效编码",
    limit: { context: 700_000, output: 131_072 },
    image: true,
  },
  {
    id: "MiniMax_M3.1_Flash",
    name: "MiniMax M3.1 Flash",
    rate: 1,
    description: "兼顾速度&成本",
    limit: { context: 900_000, output: 524_288 },
    image: true,
  },
  {
    id: "Kimi_K3.1_Pro_VE",
    name: "Kimi K3.1 Pro",
    rate: 13,
    description: "复杂任务表现强劲",
    limit: { context: 700_000, output: 1_048_576 },
    image: true,
  },
]

export const DEFAULT_MODEL_ID = "Auto-Model"

const squash = (s) => String(s ?? "").toLowerCase().replace(/[\s_]+/g, "-")

const LOOKUP = new Map()
for (const m of CATALOG) {
  for (const key of [m.id, m.name]) {
    LOOKUP.set(key.toLowerCase(), m.id)
    LOOKUP.set(squash(key), m.id)
  }
}
LOOKUP.set("auto", DEFAULT_MODEL_ID)
LOOKUP.set("default", DEFAULT_MODEL_ID)

export function resolveModelId(raw) {
  const key = String(raw ?? "").trim()
  if (!key) return DEFAULT_MODEL_ID
  return LOOKUP.get(key.toLowerCase()) ?? LOOKUP.get(squash(key)) ?? key
}

function toModelEntry(m) {
  const capsIn = { text: true, image: m.image, audio: false, video: false, pdf: false }
  const capsOut = { text: true, image: false, audio: false, video: false, pdf: false }
  const modalitiesIn = m.image ? ["text", "image"] : ["text"]
  const reasoning = true
  return {
    id: m.id,
    name: m.name,
    status: "active",
    rate: m.rate,
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: m.limit.context, output: m.limit.output },
    ...(m.variants ? { variants: m.variants } : {}),

    reasoning,
    attachment: m.image,
    tool_call: true,
    temperature: false,
    modalities: { input: modalitiesIn, output: ["text"] },

    api: { id: m.id, url: API_BASE, npm: SDK },
    capabilities: {
      temperature: false,
      reasoning,
      attachment: m.image,
      toolcall: true,
      input: capsIn,
      output: capsOut,
      interleaved: false,
    },
  }
}

export function staticModelTable() {
  const out = {}
  for (const m of CATALOG) out[m.id] = toModelEntry(m)
  return out
}

export function providerModelTable() {
  return staticModelTable()
}
