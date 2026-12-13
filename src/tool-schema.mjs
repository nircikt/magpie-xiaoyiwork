import { CODES, upstreamError } from "./errors.mjs"
const record = v => v !== null && typeof v === "object" && !Array.isArray(v)
const schemaError = message => upstreamError(`工具参数定义需要调整：${message}`, 400, { code: CODES.invalidRequest })
function typeOf(v) { return v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v === "number" ? "number" : typeof v === "object" ? "object" : typeof v }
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
      // 兄弟键留在顶层（$ref 同级的 description 等要能被模型看到），
      // 引用的目标放进 allOf：两者都要满足，且不覆盖任何一边的约束。
      const walked = walk(siblings, stack, depth + 1)
      const siblingAllOf = Array.isArray(walked.allOf) ? walked.allOf : []
      const rest = { ...walked }
      delete rest.allOf
      return { ...rest, allOf: [...siblingAllOf, target] }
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
export function normalizeTools(tools) {
  if (!Array.isArray(tools)) return tools
  return tools.map(t => {
    if (t?.type !== "function" || !record(t.function?.parameters)) return t
    return { ...t, function: { ...t.function, parameters: normalizeSchema(t.function.parameters) } }
  })
}
