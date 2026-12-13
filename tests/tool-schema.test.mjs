import test from "node:test"
import assert from "node:assert/strict"

import { normalizeSchema, normalizeTools } from "../src/tool-schema.mjs"

test("$ref 内联到本地 $defs，保留兄弟约束", () => {
  const out = normalizeSchema({
    $defs: { point: { type: "object", properties: { x: { type: "number" } } } },
    type: "object",
    properties: {
      at: { $ref: "#/$defs/point" },
      tagged: { $ref: "#/$defs/point", description: "带说明的引用" },
    },
  })
  assert.equal(out.$defs, undefined)
  assert.deepEqual(out.properties.at, { type: "object", properties: { x: { type: "number" } } })
  // 纯注释类兄弟键直接覆盖到目标上：不需要 allOf（AL3 的可满足性坑）。
  assert.deepEqual(out.properties.tagged, {
    type: "object",
    properties: { x: { type: "number" } },
    description: "带说明的引用",
  })
  assert.equal(out.properties.tagged.allOf, undefined)
})

test("$ref 兄弟里有非注释约束时才走 allOf，且不留下不可满足的 additionalProperties:false", () => {
  const out = normalizeSchema({
    $defs: { closed: { type: "object", properties: { a: { type: "string" } }, additionalProperties: false } },
    type: "object",
    properties: {
      both: { $ref: "#/$defs/closed", required: ["a"] },
    },
  })
  const both = out.properties.both
  assert.equal(both.required[0], "a")
  assert.equal(both.allOf.length, 1)
  // 目标分支照样保留 properties，但必须摘掉 additionalProperties:false，
  // 否则 allOf 两条分支各自只认自己那份 properties，schema 永远无法满足。
  assert.equal(both.allOf[0].additionalProperties, undefined)
  assert.deepEqual(both.allOf[0].properties, { a: { type: "string" } })
})

test("JSON Pointer 转义 ~0 / ~1 按规范还原", () => {
  const out = normalizeSchema({
    definitions: { "a/b": { type: "string" }, "c~d": { type: "integer" } },
    type: "object",
    properties: { s: { $ref: "#/definitions/a~1b" }, n: { $ref: "#/definitions/c~0d" } },
  })
  assert.deepEqual(out.properties.s, { type: "string" })
  assert.deepEqual(out.properties.n, { type: "integer" })
})

test("enum / const 缺 type 时补上类型；混合数值枚举归一为 number", () => {
  const out = normalizeSchema({
    type: "object",
    properties: {
      mode: { enum: ["fast", "safe"] },
      level: { enum: [1, 2, 3] },
      ratio: { enum: [1, 2.5] },
      kind: { const: "fixed" },
      truthy: { enum: [true, false] },
      mixed: { enum: ["a", 1] },
    },
  })
  assert.equal(out.properties.mode.type, "string")
  assert.equal(out.properties.level.type, "integer")
  assert.equal(out.properties.ratio.type, "number")
  assert.equal(out.properties.kind.type, "string")
  assert.equal(out.properties.truthy.type, "boolean")
  assert.equal(out.properties.mixed.type, undefined)
})

test("有 properties 无 type 时补 object；已有 type 不动", () => {
  const out = normalizeSchema({ properties: { a: { type: "string" } } })
  assert.equal(out.type, "object")
  assert.deepEqual(normalizeSchema({ type: "array", items: { type: "string" } }), {
    type: "array",
    items: { type: "string" },
  })
})

test("嵌套结构：items / anyOf / additionalProperties 都被遍历", () => {
  const out = normalizeSchema({
    $defs: { id: { type: "string", format: "uuid" } },
    type: "object",
    properties: {
      list: { type: "array", items: { $ref: "#/$defs/id" } },
      choice: { anyOf: [{ $ref: "#/$defs/id" }, { type: "null" }] },
      map: { type: "object", additionalProperties: { $ref: "#/$defs/id" } },
    },
  })
  assert.deepEqual(out.properties.list.items, { type: "string", format: "uuid" })
  assert.deepEqual(out.properties.choice.anyOf[0], { type: "string", format: "uuid" })
  assert.deepEqual(out.properties.map.additionalProperties, { type: "string", format: "uuid" })
})

test("自递归 schema 明确报错，不静默截断成空对象", () => {
  assert.throws(
    () =>
      normalizeSchema({
        $defs: { node: { type: "object", properties: { next: { $ref: "#/$defs/node" } } } },
        $ref: "#/$defs/node",
      }),
    /循环引用/,
  )
})

test("悬空 $ref 报错，错误信息带引用名", () => {
  assert.throws(() => normalizeSchema({ type: "object", properties: { a: { $ref: "#/$defs/none" } } }), /\$defs\/none/)
})

test("布尔 schema 原样保留", () => {
  assert.equal(normalizeSchema(true), true)
  assert.equal(normalizeSchema(false), false)
})

test("normalizeTools：只改 function.parameters，其它字段逐字保留", () => {
  const tools = [
    { type: "function", function: { name: "read", description: "读", parameters: { $defs: { p: { type: "string" } }, type: "object", properties: { a: { $ref: "#/$defs/p" } } } } },
    { type: "function", function: { name: "free", parameters: true } },
    { type: "computer_use_preview", name: "x" },
    { type: "function", function: { name: "none" } },
  ]
  const out = normalizeTools(tools)
  assert.deepEqual(out[0].function.parameters.properties.a, { type: "string" })
  assert.equal(out[0].function.description, "读")
  assert.equal(out[1].function.parameters, true)
  assert.deepEqual(out[2], tools[2])
  assert.equal(out[3].function.parameters, undefined)
})

test("normalizeTools：非数组原样返回", () => {
  assert.equal(normalizeTools(undefined), undefined)
  assert.equal(normalizeTools(null), null)
})
