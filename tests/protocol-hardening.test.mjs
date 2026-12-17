import test, { afterEach } from "node:test"
import assert from "node:assert/strict"

import { XiaoyiWorkPlugin } from "../index.mjs"
import { _test } from "../src/gateway.mjs"
import { resetFetch } from "../src/runtime.mjs"
import { parseSseChunk } from "../src/sse.mjs"

const CHAT_URL = "https://hag-drcn.op.dbankcloud.com/celia/v1/sse-api/chat/completions"
const AUTH = {
  type: "oauth",
  access: "cred-test",
  uid: "uid-12345",
  metadata: { deviceId: "dev_uid-12345" },
}

afterEach(() => resetFetch())

function stubFetch(responseFactory) {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    return responseFactory(url, init)
  }
  return calls
}

async function loader() {
  const hooks = await XiaoyiWorkPlugin({}, {})
  return hooks.auth.loader(async () => AUTH, {})
}

function chunksOf(text) {
  return String(text)
    .split("\n\n")
    .map((frame) => frame.trim())
    .filter(Boolean)
    .map((frame) => frame.split("\n").find((line) => line.startsWith("data:")))
    .filter(Boolean)
    .map((line) => line.slice(5).trim())
    .filter((data) => data && data !== "[DONE]")
    .map((data) => JSON.parse(data))
}

test("SSE 状态机接受 BOM、event/retry/id 与空白 data", () => {
  const frames = parseSseChunk(
    '\uFEFFevent: message\nretry: 50\nid: 9\ndata: {"ok":true}\n\n' +
      "data:\n\n" +
      "data: [DONE]\n\n",
  )
  assert.equal(frames.length, 2)
  assert.deepEqual(frames[0].json, { ok: true })
  assert.equal(frames[0].id, 9)
  assert.equal(frames[1].data.trim(), "[DONE]")
})

test("响应头后首帧持续 heartbeat → 504，而不是永久挂起", async () => {
  const encoder = new TextEncoder()
  let timer
  const stream = new ReadableStream({
    start(controller) {
      timer = setInterval(() => controller.enqueue(encoder.encode(": ping\n\n")), 5)
    },
    cancel() {
      clearInterval(timer)
    },
  })
  const response = new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })

  await assert.rejects(
    _test.peekFirstFrame(response, { timeoutMs: 30 }),
    (error) => error?.status === 504 && error?.code === "upstream_timeout",
  )
})

test("首帧后的纯 keepalive 不续 idle 看门狗", async () => {
  const encoder = new TextEncoder()
  let timer
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({ id: "k", choices: [{ delta: { content: "A" } }] })}\n\n`,
        ),
      )
      timer = setInterval(() => controller.enqueue(encoder.encode(": ping\n\n")), 5)
    },
    cancel() {
      clearInterval(timer)
    },
  })
  const response = new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
  const peeked = await _test.peekFirstFrame(response, { timeoutMs: 100 })
  const translated = _test.translateStream({
    ...peeked,
    model: "Auto-Model",
    id: "chatcmpl-k",
    created: Math.floor(Date.now() / 1000),
    idleMs: 35,
    drainMs: 20,
  })
  const text = await new Response(translated).text()
  assert.match(text, /upstream_timeout/)
  assert.match(text, /没有真实数据/)
})

test("流式 n>1：相同 tool index 按 choice 隔离，不串参数", async () => {
  const sse = [
    {
      id: "n2",
      choices: [
        {
          index: 0,
          finish_reason: "tool_calls",
          delta: {
            tool_calls: [
              { index: 0, id: "a", type: "function", function: { name: "alpha", arguments: '{"a":1}' } },
            ],
          },
        },
      ],
    },
    {
      id: "n2",
      choices: [
        {
          index: 1,
          finish_reason: "tool_calls",
          delta: {
            tool_calls: [
              { index: 0, id: "b", type: "function", function: { name: "beta", arguments: '{"b":2}' } },
            ],
          },
        },
      ],
    },
    { id: "n2", choices: [] },
  ]
    .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
    .join("") + "data: [DONE]\n\n"

  stubFetch(
    () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const hooks = await loader()
  const response = await hooks.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [], stream: true }),
  })
  const chunks = chunksOf(await response.text())
  const calls = chunks.flatMap((chunk) =>
    (chunk.choices ?? []).flatMap((choice) =>
      (choice.delta?.tool_calls ?? []).map((call) => ({
        choice: choice.index,
        ...call,
      })),
    ),
  )
  assert.equal(calls.length, 2)
  assert.deepEqual(
    calls.map((call) => [call.choice, call.function.name, call.function.arguments]),
    [
      [0, "alpha", '{"a":1}'],
      [1, "beta", '{"b":2}'],
    ],
  )
  assert.equal(new Set(calls.map((call) => call.id)).size, 2)
})

test("中间坏 SSE JSON 不静默丢内容，返回 upstream_error", async () => {
  const sse =
    `data: ${JSON.stringify({ id: "bad", choices: [{ delta: { content: "A" } }] })}\n\n` +
    "data: {broken-json\n\n" +
    `data: ${JSON.stringify({ id: "bad", choices: [{ delta: { content: "C" }, finish_reason: "stop" }] })}\n\n` +
    "data: [DONE]\n\n"
  stubFetch(
    () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const hooks = await loader()
  const response = await hooks.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [], stream: true }),
  })
  const text = await response.text()
  assert.match(text, /upstream_error/)
  assert.match(text, /无法解析的 SSE 数据/)
  assert.equal(text.includes('"content":"C"'), false)
})

test("200 JSON choices:[] 的流式请求不得假成功", async () => {
  stubFetch(
    () =>
      new Response(JSON.stringify({ id: "empty", choices: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  )
  const hooks = await loader()
  const response = await hooks.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [], stream: true }),
  })
  assert.equal(response.status, 502)
  const body = await response.json()
  assert.equal(body.error.code, "upstream_error")
})

test("tool_call 后直接 [DONE]：先冲刷工具调用，再补 stop", async () => {
  const sse =
    `data: ${JSON.stringify({
      id: "done-tool",
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: "call_1", type: "function", function: { name: "ping", arguments: "{}" } },
            ],
          },
        },
      ],
    })}\n\n` + "data: [DONE]\n\n"
  stubFetch(
    () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const hooks = await loader()
  const response = await hooks.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [], stream: true }),
  })
  const chunks = chunksOf(await response.text())
  const call = chunks.find((chunk) => chunk.choices?.[0]?.delta?.tool_calls)
  assert.equal(call.choices[0].delta.tool_calls[0].function.name, "ping")
  const finish = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason)
  assert.equal(finish.choices[0].finish_reason, "stop")
})

test("错误体读取期间调用方取消 → 499 aborted，不返回截断 429", async () => {
  const encoder = new TextEncoder()
  stubFetch(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('{"message":"still reading'))
          },
        }),
        { status: 429, headers: { "content-type": "application/json" } },
      ),
  )
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 20)
  const hooks = await loader()
  const response = await hooks.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [], stream: true }),
    signal: controller.signal,
  })
  assert.equal(response.status, 499)
  const body = await response.json()
  assert.equal(body.error.code, "aborted")
})

test("非流式：正文 + [DONE] 但没有 finish_reason → 按 stop 收口", async () => {
  const sse =
    `data: ${JSON.stringify({ id: "done-only", choices: [{ delta: { content: "ok" } }] })}\n\n` +
    "data: [DONE]\n\n"
  stubFetch(
    () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const hooks = await loader()
  const response = await hooks.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [], stream: false }),
  })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.choices[0].message.content, "ok")
  assert.equal(body.choices[0].finish_reason, "stop")
})

test("流式首帧就是 [DONE] → HTTP 502，不伪装 200 空流", async () => {
  stubFetch(
    () =>
      new Response("data: [DONE]\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
  )
  const hooks = await loader()
  const response = await hooks.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [], stream: true }),
  })
  assert.equal(response.status, 502)
  const body = await response.json()
  assert.equal(body.error.code, "upstream_error")
})

test("fallback framesToSse：finish 状态按 choice 独立补齐", () => {
  const frames = [
    { json: { id: "c", choices: [{ index: 0, finish_reason: "stop", delta: { content: "A" } }] } },
    { json: { id: "c", choices: [{ index: 1, delta: { content: "B" } }] } },
    { data: "[DONE]", json: null, parseError: null },
  ]
  const rendered = _test.framesToSse(frames, "Auto-Model", (name) => name)
  assert.equal(rendered.error, undefined)
  const chunks = chunksOf(rendered.text)
  const finish = chunks.find((chunk) => chunk.choices?.[0]?.index === 1 && chunk.choices[0].finish_reason)
  assert.equal(finish.choices[0].finish_reason, "stop")
})

test("工具调用与 finish 同帧：每个 choice 只出现一次 role", async () => {
  const sse =
    `data: ${JSON.stringify({
      id: "role-once",
      choices: [
        {
          finish_reason: "tool_calls",
          delta: {
            role: "assistant",
            tool_calls: [
              { index: 0, id: "c1", type: "function", function: { name: "ping", arguments: "{}" } },
            ],
          },
        },
      ],
    })}\n\n` + "data: [DONE]\n\n"
  stubFetch(
    () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const hooks = await loader()
  const response = await hooks.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [], stream: true }),
  })
  const chunks = chunksOf(await response.text())
  const roles = chunks
    .filter((chunk) => chunk.choices?.[0]?.index === 0)
    .filter((chunk) => chunk.choices[0].delta?.role === "assistant")
  assert.equal(roles.length, 1)
})

test("请求 n=2 时，5 秒 drain 不截断晚到的第二个 choice", async () => {
  const encoder = new TextEncoder()
  const frames = [
    { id: "late", choices: [{ index: 0, finish_reason: "stop", delta: { content: "A" } }] },
    { id: "late", choices: [{ index: 1, finish_reason: "stop", delta: { content: "B" } }] },
    { id: "late", choices: [] },
  ]
  const timers = []
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(frames[0])}\n\n`))
      timers.push(
        setTimeout(() => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(frames[1])}\n\n`))
          controller.enqueue(encoder.encode("data: [DONE]\n\n"))
        }, 120),
      )
    },
    cancel() {
      for (const timer of timers) clearTimeout(timer)
    },
  })
  const response = new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
  const peeked = await _test.peekFirstFrame(response, { timeoutMs: 100 })
  const translated = _test.translateStream({
    ...peeked,
    model: "Auto-Model",
    id: "chatcmpl-late",
    created: Math.floor(Date.now() / 1000),
    expectedChoices: 2,
    idleMs: 1_000,
    drainMs: 50,
  })
  const chunks = chunksOf(await new Response(translated).text())
  const second = chunks.find(
    (chunk) => chunk.choices?.[0]?.index === 1 && chunk.choices[0].delta?.content === "B",
  )
  assert.ok(second, "第二个 choice 不能被第一个 choice 的 drain 截断")
})
