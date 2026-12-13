import { CODES, upstreamError } from "./errors.mjs"
const record = v => v !== null && typeof v === "object" && !Array.isArray(v)
const schemaError = message => upstreamError(`工具参数定义需要调整：${message}`, 400, { code: CODES.invalidRequest })
function typeOf(v) { return v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v === "number" ? "number" : typeof v === "object" ? "object" : typeof v }

// 纯注释类关键字：可以安全地覆盖到 $ref 目标上，不需要 allOf 合取。
const ANNOTATION_KEYS = new Set([
  "description",
  "title",
  "default",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
  "$comment",
])

export function normalizeSchema(root) {
  let visited = 0
  function resolve(ref) {
    if (!ref.startsWith("#/")) throw schemaError("仅支持同一 schema 内部的 $ref")
    let value = root
    for (const p of ref.slice(2).split("/").map(s => s.replaceAll("~1", "/").replaceAll("~0", "~"))) {
      if (!record(value) || !Object.hasOwn(value, p)) throw schemaError(`找不到引用 ${ref}`)
      value = value[p]
    }
    return value
  }
  function walk(node, stack = [], depth = 0) {
    if (typeof node === "boolean") return node
    if (!record(node)) return node
    if (++visited > 20000 || depth > 64) throw schemaError("schema 嵌套或引用展开过大")
    if (typeof node.$ref === "string") {
      const ref = node.$ref
      if (stack.includes(ref)) throw schemaError(`存在循环引用 ${ref}，请将递归结构展开为有限层级`)
      const target = walk(resolve(ref), [...stack, ref], depth + 1)
      const { $ref, ...siblings } = node
      if (Object.keys(siblings).length === 0) return target
      const walked = walk(siblings, stack, depth + 1)
      // 只有注释 / 默认值这类兄弟键时直接覆盖到目标上：既没有 allOf，
      // 也不会出现「目标 additionalProperties:false 与兄弟 required 互相打架」的死局。
      const keys = Object.keys(walked)
      if (keys.every(key => ANNOTATION_KEYS.has(key))) return { ...target, ...walked }
      // 其余兄弟键走 allOf 合取，但要先摘掉成员里的 additionalProperties:false ——
      // 每个分支只看得见自己那份 properties，留着必然拒掉别的分支声明的键。
      const stripClosed = schema => {
        if (!record(schema)) return schema
        const { additionalProperties, ...rest } = schema
        return additionalProperties === false ? rest : schema
      }
      const siblingAllOf = Array.isArray(walked.allOf) ? walked.allOf : []
      const rest = { ...walked }
      delete rest.allOf
      const merged = { ...rest, allOf: [...siblingAllOf.map(stripClosed), stripClosed(target)] }
      if (rest.additionalProperties === false) delete merged.additionalProperties
      return merged
    }
    const out = {}
    for (const [key, value] of Object.entries(node)) {
      if (key === "$defs" || key === "definitions") continue
      if (["properties", "patternProperties", "dependentSchemas"].includes(key) && record(value)) {
        out[key] = Object.fromEntries(Object.entries(value).map(([k,v]) => [k, walk(v, stack, depth + 1)]))
      } else if (["allOf", "anyOf", "oneOf", "prefixItems"].includes(key) && Array.isArray(value)) {
        out[key] = value.map(v => walk(v, stack, depth + 1))
      } else if (["items", "additionalProperties", "unevaluatedProperties", "contains", "not", "if", "then", "else", "propertyNames"].includes(key)) {
        out[key] = Array.isArray(value) ? value.map(v => walk(v, stack, depth + 1)) : walk(value, stack, depth + 1)
      } else out[key] = value
    }
    if (!out.type) {
      const values = Array.isArray(out.enum) && out.enum.length ? out.enum : Object.hasOwn(out, "const") ? [out.const] : []
      const types = [...new Set(values.map(typeOf))]
      if (types.every(t => ["string", "integer", "number", "boolean", "null", "object", "array"].includes(t))) {
        if (types.length === 1) out.type = types[0]
        else if (types.length && types.every(t => t === "integer" || t === "number")) out.type = "number"
      }
      if (!out.type && out.properties) out.type = "object"
    }
    return out
  }
  return walk(root)
}

// —— 工具名规范化（AL1）——
// 上游普遍只接受 ^[A-Za-z0-9_-]{1,64}$。非 ASCII 名字要可逆编码，且必须能还原回
// 原名，否则模型回的 tool_calls 到宿主那里对不上。
const SAFE_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/
const SAFE_CHAR = /[A-Za-z0-9_-]/

function fnv1a(text) {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, "0")
}

export function encodeToolName(name) {
  const text = String(name ?? "")
  if (SAFE_TOOL_NAME.test(text)) return text
  let out = "t_"
  for (const ch of text) {
    const code = ch.codePointAt(0)
    if (code < 0x80 && SAFE_CHAR.test(ch)) out += ch
    else if (code <= 0xffff) out += `_u${code.toString(16).padStart(4, "0")}_`
    else out += `_U${code.toString(16).padStart(6, "0")}_`
  }
  if (out.length > 64) out = `${out.slice(0, 55)}_h${fnv1a(text)}`
  return out
}

export function decodeToolName(name, table) {
  const text = String(name ?? "")
  if (!record(table) && !(table instanceof Map)) return text
  return table.has(text) ? table.get(text) : text
}

export function normalizeTools(tools, nameTable) {
  if (!Array.isArray(tools)) return tools
  return tools.map(t => {
    if (t?.type !== "function" || !record(t.function)) return t
    const original = String(t.function.name ?? "")
    const encoded = encodeToolName(original)
    if (encoded !== original && nameTable instanceof Map) nameTable.set(encoded, original)
    const fn = encoded === original ? { ...t.function } : { ...t.function, name: encoded }
    if (record(t.function.parameters)) fn.parameters = normalizeSchema(t.function.parameters)
    return { ...t, function: fn }
  })
}
