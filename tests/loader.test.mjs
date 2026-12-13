
import test, { afterEach } from "node:test"
import assert from "node:assert/strict"

import { XiaoyiWorkPlugin, _internal } from "../index.mjs"
import { mapErrorFrame, mapUpstreamError } from "../src/gateway.mjs"
import { resetFetch } from "../src/runtime.mjs"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
  resetFetch()
})

const CHAT_URL = "https://hag-drcn.op.dbankcloud.com/celia/v1/sse-api/chat/completions"
const MODELS_URL = "https://hag-drcn.op.dbankcloud.com/celia/v1/sse-api/models"

const AUTH = {
  type: "oauth",
  access: "cred-test",
  refresh: "refresh-test",
  uid: "uid-12345",
  accountId: "小艺Work 2345",
  metadata: {
    deviceId: "dev_uid-12345",
    credentialCreatedAt: Number.MAX_SAFE_INTEGER,
  },
}

const STREAM_SSE = String.raw`id: 0
data: {"id":"probe-pipe-claw-model-v1chat","usage":{"input_tokens":8,"output_tokens":1,"total_tokens":9,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":1},"choices":[{"delta":{"role":"assistant","reasoning_content":"We"}}]}

id: 1
data: {"id":"probe-pipe-claw-model-v1chat","usage":{"input_tokens":8,"output_tokens":2,"total_tokens":10,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":2},"choices":[{"delta":{"role":"assistant","reasoning_content":" need"}}]}

id: 2
data: {"id":"probe-pipe-claw-model-v1chat","usage":{"input_tokens":8,"output_tokens":4,"total_tokens":12,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":4},"choices":[{"delta":{"role":"assistant","reasoning_content":" answer user"}}]}

id: 3
data: {"id":"probe-pipe-claw-model-v1chat","usage":{"input_tokens":8,"output_tokens":6,"total_tokens":14,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":6},"choices":[{"delta":{"role":"assistant","reasoning_content":" asks "}}]}

id: 4
data: {"id":"probe-pipe-claw-model-v1chat","usage":{"input_tokens":8,"output_tokens":10,"total_tokens":18,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":10},"choices":[{"delta":{"role":"assistant","reasoning_content":"1+1=?"}}]}

id: 5
data: {"id":"probe-pipe-claw-model-v1chat","usage":{"input_tokens":8,"output_tokens":11,"total_tokens":19,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":11},"choices":[{"delta":{"role":"assistant","reasoning_content":" Tr"}}]}

id: 6
data: {"id":"probe-pipe-claw-model-v1chat","usage":{"input_tokens":8,"output_tokens":15,"total_tokens":23,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":15},"choices":[{"delta":{"role":"assistant","reasoning_content":"ivial. Need respond"}}]}

id: 7
data: {"id":"probe-pipe-claw-model-v1chat","usage":{"input_tokens":8,"output_tokens":16,"total_tokens":24,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":16},"choices":[{"delta":{"role":"assistant","reasoning_content":" probably"}}]}

id: 8
data: {"id":"probe-pipe-claw-model-v1chat","usage":{"input_tokens":8,"output_tokens":22,"total_tokens":30,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":22},"choices":[{"delta":{"role":"assistant","reasoning_content":" 2. But maybe consider"}}]}

id: 9
data: {"id":"probe-pipe-claw-model-v1chat","usage":{"input_tokens":8,"output_tokens":23,"total_tokens":31,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":23},"choices":[{"delta":{"role":"assistant","reasoning_content":" if"}}]}

id: 10
data: {"id":"probe-pipe-claw-model-v1chat","usage":{"input_tokens":8,"output_tokens":26,"total_tokens":34,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":26},"choices":[{"delta":{"role":"assistant","reasoning_content":" trick? \""}}]}

id: 11
data: {"id":"probe-pipe-claw-model-v1chat","usage":{"input_tokens":8,"output_tokens":32,"total_tokens":40,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":32},"choices":[{"delta":{"role":"assistant","reasoning_content":"1+1=?\" Standard"}}]}

id: 12
data: {"id":"probe-pipe-claw-model-v1chat","usage":{"input_tokens":8,"output_tokens":33,"total_tokens":41,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":33},"choices":[{"delta":{"role":"assistant","reasoning_content":" arithmetic"}}]}

id: 13
data: {"id":"probe-pipe-claw-model-v1chat","usage":{"input_tokens":8,"output_tokens":34,"total_tokens":42,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":34},"choices":[{"delta":{"role":"assistant","reasoning_content":" ="}}]}

id: 14
data: {"id":"probe-pipe-claw-model-v1chat","usage":{"input_tokens":8,"output_tokens":35,"total_tokens":43,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":35},"choices":[{"delta":{"role":"assistant","reasoning_content":"2"}}]}

id: 15
data: {"id":"probe-pipe-claw-model-v1chat","usage":{"input_tokens":8,"output_tokens":38,"total_tokens":46,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":38},"choices":[{"delta":{"role":"assistant","reasoning_content":". Need maybe"}}]}

id: 16
data: {"id":"probe-pipe-claw-model-v1chat","usage":{"input_tokens":8,"output_tokens":43,"total_tokens":51,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":43},"choices":[{"delta":{"role":"assistant","content":"2"}}]}

id: 17
data: {"id":"probe-pipe-claw-model-v1chat","usage":{"input_tokens":8,"output_tokens":43,"total_tokens":51,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":43},"choices":[{"finish_reason":"stop","delta":{"role":"assistant","content":""}}]}

`

const NONSTREAM_SSE = String.raw`id: 0
data: {"id":"probe2-nonstream","usage":{"input_tokens":8,"output_tokens":1,"total_tokens":9,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":1},"choices":[{"message":{"role":"assistant","reasoning_token_text":"We"}}]}

id: 1
data: {"id":"probe2-nonstream","usage":{"input_tokens":8,"output_tokens":2,"total_tokens":10,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":2},"choices":[{"message":{"role":"assistant","reasoning_token_text":" need"}}]}

id: 2
data: {"id":"probe2-nonstream","usage":{"input_tokens":8,"output_tokens":4,"total_tokens":12,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":4},"choices":[{"message":{"role":"assistant","reasoning_token_text":" answer simple"}}]}

id: 3
data: {"id":"probe2-nonstream","usage":{"input_tokens":8,"output_tokens":10,"total_tokens":18,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":10},"choices":[{"message":{"role":"assistant","reasoning_token_text":". User asks \"1+"}}]}

id: 4
data: {"id":"probe2-nonstream","usage":{"input_tokens":8,"output_tokens":16,"total_tokens":24,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":16},"choices":[{"message":{"role":"assistant","reasoning_token_text":"1=?\" Need answer probably"}}]}

id: 5
data: {"id":"probe2-nonstream","usage":{"input_tokens":8,"output_tokens":20,"total_tokens":28,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":20},"choices":[{"message":{"role":"assistant","reasoning_token_text":" 2. But"}}]}

id: 6
data: {"id":"probe2-nonstream","usage":{"input_tokens":8,"output_tokens":21,"total_tokens":29,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":21},"choices":[{"message":{"role":"assistant","reasoning_token_text":" must"}}]}

id: 7
data: {"id":"probe2-nonstream","usage":{"input_tokens":8,"output_tokens":24,"total_tokens":32,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":24},"choices":[{"message":{"role":"assistant","reasoning_token_text":" be careful?"}}]}

id: 8
data: {"id":"probe2-nonstream","usage":{"input_tokens":8,"output_tokens":25,"total_tokens":33,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":25},"choices":[{"message":{"role":"assistant","reasoning_token_text":" Just"}}]}

id: 9
data: {"id":"probe2-nonstream","usage":{"input_tokens":8,"output_tokens":30,"total_tokens":38,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":30},"choices":[{"message":{"role":"assistant","token_text":"2"}}]}

id: 10
data: {"id":"probe2-nonstream","usage":{"input_tokens":8,"output_tokens":30,"total_tokens":38,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":8,"completion_tokens":30},"choices":[{"finish_reason":"stop","message":{"role":"assistant","token_text":""}}]}

`

const TOOLCALL_FRAGMENTED_SSE = String.raw`id: 0
data: {"id":"tc-frag","choices":[{"delta":{"role":"assistant","content":""}}]}

id: 1
data: {"id":"tc-frag","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_00_frag","type":"function","function":{"name":"get_weather","arguments":""}}]}}]}

id: 2
data: {"id":"tc-frag","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\""}}]}}]}

id: 3
data: {"id":"tc-frag","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"city"}}]}}]}

id: 4
data: {"id":"tc-frag","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\": "}}]}}]}

id: 5
data: {"id":"tc-frag","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\""}}]}}]}

id: 6
data: {"id":"tc-frag","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"北京"}}]}}]}

id: 7
data: {"id":"tc-frag","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\""}}]}}]}

id: 8
data: {"id":"tc-frag","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"}"}}]}}]}

id: 9
data: {"id":"tc-frag","usage":{"input_tokens":299,"output_tokens":56,"total_tokens":355,"prompt_tokens":299,"completion_tokens":56},"choices":[{"finish_reason":"tool_calls","delta":{"role":"assistant","content":""}}]}

`

const TOOLCALL_SSE = String.raw`id: 12
data: {"id":"probe3-toolcall-stream","usage":{"input_tokens":292,"output_tokens":61,"total_tokens":353,"prompt_tokens_details":{"cached_tokens":0},"prompt_tokens":292,"completion_tokens":61},"choices":[{"finish_reason":"tool_calls","delta":{"role":"assistant","tool_calls":[{"type":"function","name":"get_weather","value":"{\"city\":\"Beijing\"}","extend_value":"","json_value":{"city":"Beijing"},"function":{"name":"get_weather","arguments":"{\"city\":\"Beijing\"}"},"id":"call_77494600021f4a41922a6eaeb5c918ea","index":0}]}}]}

`

const ERROR_SSE = String.raw`id: 0
data: {"error":{"code":"11115","message":"server inner"}}

`

const MID_STREAM_ERROR_SSE = String.raw`id: 0
data: {"id":"probe-mid-error","usage":{"input_tokens":8,"output_tokens":1,"total_tokens":9},"choices":[{"delta":{"role":"assistant","content":"半"}}]}

id: 1
data: {"error":{"code":"11115","message":"server inner"}}

`

const TRUNCATED_SSE = String.raw`id: 0
data: {"id":"probe-truncated","usage":{"input_tokens":8,"output_tokens":1,"total_tokens":9},"choices":[{"delta":{"role":"assistant","reasoning_content":"Hello"}}]}

id: 1
data: {"id":"probe-truncated","usage":{"input_tokens":8,"output_tokens":2,"total_tokens":10},"choices":[{"delta":{"role":"assistant","content":" world"}}]}

`

const USAGE_DETAILS_SSE = String.raw`id: 0
data: {"id":"probe-usage-details","usage":{"prompt_tokens":12,"completion_tokens":30,"total_tokens":42,"prompt_tokens_details":{"cached_tokens":8},"completion_tokens_details":{"reasoning_tokens":21}},"choices":[{"delta":{"role":"assistant","reasoning_content":"think"}}]}

id: 1
data: {"id":"probe-usage-details","usage":{"prompt_tokens":12,"completion_tokens":34,"total_tokens":46,"prompt_tokens_details":{"cached_tokens":8},"completion_tokens_details":{"reasoning_tokens":21}},"choices":[{"finish_reason":"stop","delta":{"content":"ok"}}]}

`

async function makeLoader(auth = AUTH, getAuth) {
  const hooks = await XiaoyiWorkPlugin({}, {})
  return hooks.auth.loader(getAuth ?? (async () => auth), {})
}

async function makeLoaderWith(auth, options = {}) {
  const hooks = await XiaoyiWorkPlugin({}, options)
  return hooks.auth.loader(async () => auth, {})
}

function stubFetch(responseFactory) {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    return responseFactory(url, init)
  }
  return calls
}

function ssePayloads(text) {
  return String(text ?? "")
    .split("\n\n")
    .map((frame) => frame.trim())
    .filter(Boolean)
    .map((frame) => frame.split("\n").find((line) => line.startsWith("data:")))
    .filter(Boolean)
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
}

function chunksOf(text) {
  return ssePayloads(text)
    .filter((payload) => payload !== "[DONE]")
    .map((payload) => JSON.parse(payload))
}

test("GET /models → 200 OpenAI list（8 条，不触发上游 fetch）", async () => {
  const calls = stubFetch(() => {
    throw new Error("GET /models 不应打上游")
  })
  const loader = await makeLoader()
  const res = await loader.fetch(MODELS_URL, { method: "GET" })

  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.object, "list")
  assert.equal(body.data.length, 8)
  for (const model of body.data) {
    assert.equal(model.object, "model")
    assert.equal(model.owned_by, "xiaoyiwork")
    assert.equal(typeof model.id, "string")
    assert.equal(typeof model.name, "string")
  }
  assert.equal(calls.length, 0)
})

test("不支持的端点 → 501 not_implemented（不是 404）", async () => {
  const calls = stubFetch(() => {
    throw new Error("不支持的端点不应打上游")
  })
  const loader = await makeLoader()
  const res = await loader.fetch(
    "https://hag-drcn.op.dbankcloud.com/celia/v1/sse-api/embeddings",
    { method: "POST", body: "{}" },
  )

  assert.equal(res.status, 501)
  const body = await res.json()
  assert.equal(body.error.code, "not_implemented")
  assert.equal(body.error.status, 501)
  assert.equal(body.error.type, "upstream_error")
  assert.equal(calls.length, 0)
})

test("非法 JSON → 400 invalid_request（本地拦截，不打上游）", async () => {
  const calls = stubFetch(() => {
    throw new Error("非法 JSON 不应打上游")
  })
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: '{"model":',
  })

  assert.equal(res.status, 400)
  const body = await res.json()
  assert.equal(body.error.code, "invalid_request")
  assert.equal(body.error.status, 400)
  assert.equal(calls.length, 0)
})

test("流式：§4.1 原始帧 → 标准 chunk / reasoning / content / finish / usage / [DONE]", async () => {
  const calls = stubFetch(
    () => new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "LLM_DeepSeekV4_Think",
      messages: [{ role: "user", content: "1+1=?" }],
      stream: true,
      temperature: 0.3,
      top_p: 0.9,
    }),
    headers: { "user-agent": "magpie/0.0.0", authorization: "Bearer host-key" },
  })

  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /text\/event-stream/)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, CHAT_URL)
  assert.equal(calls[0].init.method, "POST")
  const upstream = JSON.parse(calls[0].init.body)
  assert.equal(upstream.stream, true)
  assert.equal(upstream.model, "LLM_DeepSeekV4_Think")
  assert.equal("temperature" in upstream, false)
  assert.equal("top_p" in upstream, false)
  assert.deepEqual(upstream.messages, [{ role: "user", content: "1+1=?" }])

  const headers = new Headers(calls[0].init.headers)
  assert.equal(headers.get("businessCredential"), "cred-test")
  assert.equal(headers.get("x-uid"), "uid-12345")
  assert.equal(headers.get("x-device-id"), "dev_uid-12345")
  assert.equal(headers.get("x-request-from"), "xiaoyiWork")
  assert.equal(headers.get("x-businessId"), "WINPC_XIAOYI_WORK")
  assert.equal(headers.get("accept-encoding"), "identity")
  assert.match(headers.get("user-agent"), /XiaoyiWork\/0\.7\.7/)
  assert.match(headers.get("x-hag-trace-id"), /^[0-9a-f]{32}$/)
  assert.equal(headers.has("authorization"), false, "不能透传宿主的 Authorization")
  assert.equal(headers.has("x-prd-pkg-name"), false, "模型网关不认这个头")

  const text = await res.text()
  const payloads = ssePayloads(text)
  assert.equal(payloads.at(-1), "[DONE]")
  const chunks = chunksOf(text)
  assert.ok(chunks.length > 0)

  for (const chunk of chunks) {
    assert.equal(chunk.object, "chat.completion.chunk")
    assert.match(chunk.id, /^chatcmpl-/)
    assert.equal(chunk.model, "LLM_DeepSeekV4_Think")
    assert.ok(Array.isArray(chunk.choices))
  }

  const reasoning = chunks
    .map((chunk) => chunk.choices[0]?.delta?.reasoning_content ?? "")
    .join("")
  assert.match(reasoning, /We need answer user/)
  assert.match(reasoning, /Standard arithmetic =2/)
  assert.match(reasoning, /Need maybe/)

  const content = chunks.map((chunk) => chunk.choices[0]?.delta?.content ?? "").join("")
  assert.equal(content, "2")

  assert.equal(
    chunks.filter((chunk) => chunk.choices[0]?.delta?.role === "assistant").length,
    1,
    "role 只在第一个有内容的 chunk 出现",
  )
  for (const chunk of chunks) {
    const delta = chunk.choices[0]?.delta ?? {}
    if (delta.role && !delta.content && !delta.reasoning_content && !delta.tool_calls) {
      assert.ok(chunk.choices[0]?.finish_reason, "只有 role 的空 delta 必须丢弃（finish 帧除外）")
    }
  }

  const finished = chunks.filter((chunk) => chunk.choices[0]?.finish_reason)
  assert.equal(finished.length, 1)
  assert.equal(finished[0].choices[0].finish_reason, "stop")

  const usageChunk = chunks.find((chunk) => chunk.choices.length === 0)
  assert.ok(usageChunk, "必须补一个 choices:[] 的 usage 尾帧")
  assert.equal(usageChunk.usage.prompt_tokens, 8)
  assert.equal(usageChunk.usage.completion_tokens, 43)
  assert.equal(usageChunk.usage.total_tokens, 51)
  assert.equal(usageChunk.usage.prompt_tokens_details.cached_tokens, 0)
})

test("非流式：§4.3 message.token_text 帧聚合成一个 chat.completion", async () => {
  const calls = stubFetch(
    () => new Response(NONSTREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "LLM_DeepSeekV4_Think",
      messages: [{ role: "user", content: "1+1=?" }],
      stream: false,
    }),
  })

  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type"), /application\/json/)
  assert.equal(JSON.parse(calls[0].init.body).stream, true, "上游永远用 stream:true")

  const body = await res.json()
  assert.equal(body.object, "chat.completion")
  assert.equal(body.model, "LLM_DeepSeekV4_Think")
  assert.equal(body.choices.length, 1)
  assert.equal(body.choices[0].message.role, "assistant")
  assert.equal(body.choices[0].message.content, "2")
  assert.match(body.choices[0].message.reasoning_content, /We need answer/)
  assert.equal(body.choices[0].finish_reason, "stop")
  assert.equal(body.usage.prompt_tokens, 8)
  assert.equal(body.usage.completion_tokens, 30)
  assert.equal(body.usage.total_tokens, 38)
  assert.equal(body.usage.prompt_tokens_details.cached_tokens, 0)
})

test("usage 详情：流式尾帧与非流式聚合都保留 completion_tokens_details.reasoning_tokens", async () => {
  stubFetch(
    () => new Response(USAGE_DETAILS_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()

  const streamed = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "DeepSeek_V4.1_Flash_VE",
      messages: [{ role: "user", content: "1+1=?" }],
      stream: true,
    }),
  })
  const usageChunk = chunksOf(await streamed.text()).find((chunk) => chunk.choices.length === 0)
  assert.ok(usageChunk, "必须有 usage 尾帧")
  assert.deepEqual(usageChunk.usage.completion_tokens_details, { reasoning_tokens: 21 })
  assert.deepEqual(usageChunk.usage.prompt_tokens_details, { cached_tokens: 8 })

  const aggregated = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "DeepSeek_V4.1_Flash_VE",
      messages: [{ role: "user", content: "1+1=?" }],
      stream: false,
    }),
  })
  const body = await aggregated.json()
  assert.equal(body.usage.completion_tokens, 34)
  assert.deepEqual(body.usage.completion_tokens_details, { reasoning_tokens: 21 })
  assert.deepEqual(body.usage.prompt_tokens_details, { cached_tokens: 8 })
})

test("usage 详情：上游没给 completion_tokens_details 时不许凭空造字段（GLM 形态）", async () => {
  stubFetch(
    () => new Response(NONSTREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "LLM_GLM5.3",
      messages: [{ role: "user", content: "hi" }],
      stream: false,
    }),
  })

  const body = await res.json()
  assert.equal(res.status, 200)
  assert.ok(body.usage)
  assert.equal("completion_tokens_details" in body.usage, false)
  assert.deepEqual(body.usage.prompt_tokens_details, { cached_tokens: 0 })
})

test("工具调用：§4.4 末帧 → delta.tool_calls + finish_reason tool_calls", async () => {
  stubFetch(
    () => new Response(TOOLCALL_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "LLM_DeepSeekV4_Think",
      messages: [{ role: "user", content: "What is the weather in Beijing right now?" }],
      stream: true,
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Get current weather for a city.",
            parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
          },
        },
      ],
      tool_choice: "auto",
    }),
  })

  const text = await res.text()
  const chunks = chunksOf(text)
  assert.equal(ssePayloads(text).at(-1), "[DONE]")

  const callChunk = chunks.find((chunk) => chunk.choices[0]?.delta?.tool_calls)
  assert.ok(callChunk, "必须输出 delta.tool_calls")
  const calls = callChunk.choices[0].delta.tool_calls
  assert.equal(calls.length, 1)
  assert.equal(calls[0].index, 0)
  assert.equal(calls[0].id, "call_77494600021f4a41922a6eaeb5c918ea")
  assert.equal(calls[0].type, "function")
  assert.equal(calls[0].function.name, "get_weather")
  assert.equal(calls[0].function.arguments, '{"city":"Beijing"}')
  assert.equal(callChunk.choices[0].finish_reason, null, "工具分片帧单独下发")

  const finishChunk = chunks.find((chunk) => chunk.choices[0]?.finish_reason)
  assert.equal(finishChunk.choices[0].finish_reason, "tool_calls")

  const usageChunk = chunks.find((chunk) => chunk.choices.length === 0)
  assert.equal(usageChunk.usage.completion_tokens, 61)
  assert.equal(usageChunk.usage.total_tokens, 353)
})

test("工具调用：增量分片（stream:false）必须按 index 拼接，不能整块覆盖", async () => {
  stubFetch(
    () =>
      new Response(TOOLCALL_FRAGMENTED_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "DeepSeek_V4.1_Flash_VE",
      messages: [{ role: "user", content: "北京天气" }],
      stream: false,
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Get current weather for a city.",
            parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
          },
        },
      ],
      tool_choice: "auto",
    }),
  })

  const body = await res.json()
  const calls = body.choices[0].message.tool_calls
  assert.ok(Array.isArray(calls), "必须输出 tool_calls")
  assert.equal(calls.length, 1, "9 个分片属于同一个 index 0，不能变成 9 条调用")
  assert.equal(calls[0].id, "call_00_frag", "id 取首片")
  assert.equal(calls[0].function.name, "get_weather", "name 取首片")
  assert.equal(calls[0].function.arguments, '{"city": "北京"}')
  assert.doesNotThrow(() => JSON.parse(calls[0].function.arguments))
})

test("工具调用：增量分片（stream:true）攒完再发，宿主拿到的是完整 JSON", async () => {
  stubFetch(
    () =>
      new Response(TOOLCALL_FRAGMENTED_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "DeepSeek_V4.1_Flash_VE",
      messages: [{ role: "user", content: "北京天气" }],
      stream: true,
    }),
  })

  const text = await res.text()
  assert.equal(text.includes("\uFFFD"), false)
  const byIndex = new Map()
  for (const chunk of chunksOf(text)) {
    for (const call of chunk.choices?.[0]?.delta?.tool_calls ?? []) {
      const prev = byIndex.get(call.index) ?? { id: "", name: "", args: "" }
      byIndex.set(call.index, {
        id: call.id || prev.id,
        name: call.function?.name || prev.name,
        args: prev.args + (call.function?.arguments ?? ""),
      })
    }
  }
  assert.equal(byIndex.size, 1)
  const merged = byIndex.get(0)
  assert.equal(merged.id, "call_00_frag")
  assert.equal(merged.name, "get_weather")
  assert.equal(merged.args, '{"city": "北京"}')
  assert.doesNotThrow(() => JSON.parse(merged.args))

  for (const chunk of chunksOf(text)) {
    for (const call of chunk.choices?.[0]?.delta?.tool_calls ?? []) {
      assert.doesNotThrow(
        () => JSON.parse(call.function.arguments),
        "流式下发的 arguments 必须一次就是完整 JSON",
      )
    }
  }
})

test("工具调用：流式无参数调用 → 单帧 arguments 为 {}（不再把空串交给宿主）", async () => {
  const sse = String.raw`id: 1
data: {"id":"tc-noarg","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_n","type":"function","function":{"name":"ping","arguments":""}}]}}]}

id: 2
data: {"id":"tc-noarg","choices":[{"finish_reason":"tool_calls","delta":{"role":"assistant","content":""}}]}

`
  stubFetch(
    () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "DeepSeek_V4.1_Flash_VE",
      messages: [{ role: "user", content: "ping" }],
      stream: true,
    }),
  })

  const calls = chunksOf(await res.text()).flatMap(
    (chunk) => chunk.choices?.[0]?.delta?.tool_calls ?? [],
  )
  assert.equal(calls.length, 1, "分片必须攒成一帧再发")
  assert.equal(calls[0].id, "call_n")
  assert.equal(calls[0].function.name, "ping")
  assert.equal(calls[0].function.arguments, "{}")
  assert.doesNotThrow(() => JSON.parse(calls[0].function.arguments))
})

const TWO_CALL_INTERLEAVED_SSE = String.raw`id: 1
data: {"id":"tc-two","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"alpha","arguments":""}}]}}]}

id: 2
data: {"id":"tc-two","choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_b","type":"function","function":{"name":"beta","arguments":""}}]}}]}

id: 3
data: {"id":"tc-two","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"x\":1}"}}]}}]}

id: 4
data: {"id":"tc-two","choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"{\"y\":2}"}}]}}]}

id: 5
data: {"id":"tc-two","usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15},"choices":[{"finish_reason":"tool_calls","delta":{"role":"assistant","content":""}}]}

`

test("工具调用：两个 index 交错分片 → 按 index 分别拼接并按 index 排序", async () => {
  stubFetch(
    () =>
      new Response(TWO_CALL_INTERLEAVED_SSE, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "DeepSeek_V4.1_Flash_VE",
      messages: [{ role: "user", content: "两个工具" }],
      stream: false,
      tools: [
        { type: "function", function: { name: "alpha", parameters: { type: "object" } } },
        { type: "function", function: { name: "beta", parameters: { type: "object" } } },
      ],
    }),
  })

  const body = await res.json()
  const calls = body.choices[0].message.tool_calls
  assert.equal(calls.length, 2)
  assert.deepEqual(
    calls.map((call) => [call.id, call.function.name, JSON.parse(call.function.arguments)]),
    [
      ["call_a", "alpha", { x: 1 }],
      ["call_b", "beta", { y: 2 }],
    ],
  )
})

test("工具调用：无参数调用（一片 arguments 都没收到）→ 对外仍是 {} 而不是空串", async () => {
  const sse = String.raw`id: 1
data: {"id":"tc-noarg","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_n","type":"function","function":{"name":"ping","arguments":""}}]}}]}

id: 2
data: {"id":"tc-noarg","choices":[{"finish_reason":"tool_calls","delta":{"role":"assistant","content":""}}]}

`
  stubFetch(
    () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "DeepSeek_V4.1_Flash_VE",
      messages: [{ role: "user", content: "ping" }],
      stream: false,
      tools: [{ type: "function", function: { name: "ping", parameters: { type: "object" } } }],
    }),
  })
  const body = await res.json()
  const call = body.choices[0].message.tool_calls[0]
  assert.equal(call.function.arguments, "{}")
  assert.doesNotThrow(() => JSON.parse(call.function.arguments))
})

test("上游在返回任何 SSE 帧之前 EOF → 504 upstream_timeout", async () => {
  const calls = stubFetch(
    () => new Response("", { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "LLM_DeepSeekV4_Think",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }),
  })
  assert.equal(calls.length, 1)
  assert.equal(res.status, 504)
  const body = await res.json()
  assert.equal(body.error.code, "upstream_timeout")
})

test("没有凭据 → 401 sign_in_required，且不打上游（不拿空 token 打网关）", async () => {
  const calls = stubFetch(() => {
    throw new Error("没有凭据时不应打上游")
  })
  const loader = await makeLoader({ type: "oauth", uid: "uid-1", metadata: {} })
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "LLM_DeepSeekV4_Think",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }),
  })
  assert.equal(calls.length, 0)
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), null, "从未登录：没有账号可标")
  const body = await res.json()
  assert.equal(body.error.code, "sign_in_required")
  assert.equal(body.error.status, 401)
})

test("上游 401 authFailed → 401 session_expired + x-magpie-sign-in: expired", async () => {
  stubFetch(
    () =>
      new Response(
        JSON.stringify({ code: "authFailed", desc: "Permission denied with the request resource" }),
        { status: 401, headers: { "content-type": "application/json" } },
      ),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "LLM_DeepSeekV4_Think",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }),
  })

  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  const body = await res.json()
  assert.equal(body.error.code, "session_expired")
  assert.equal(body.error.status, 401)
  assert.equal(body.error.message, "Permission denied with the request resource")
})

test("上游 408（首字节前超时）→ 重试一次拿到 200 SSE，fetch 恰好两次", async () => {
  let attempt = 0
  const calls = stubFetch(() => {
    attempt += 1
    if (attempt === 1) {
      return new Response('{"message":"Request Timeout."}', {
        status: 408,
        headers: { "content-type": "application/json" },
      })
    }
    return new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } })
  })
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "LLM_DeepSeekV4_Think",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }),
  })

  assert.equal(res.status, 200)
  assert.equal(calls.length, 2, "408 后必须重试一次")
  const retried = JSON.parse(calls[1].init.body)
  assert.equal(retried.model, "LLM_DeepSeekV4_Think")
  const headers = new Headers(calls[1].init.headers)
  assert.equal(headers.get("businessCredential"), "cred-test")

  const text = await res.text()
  const payloads = ssePayloads(text)
  assert.equal(payloads.at(-1), "[DONE]")
  assert.equal(
    chunksOf(text)
      .map((chunk) => chunk.choices?.[0]?.delta?.content ?? "")
      .join(""),
    "2",
  )
})

test("连续 4 次 408 → 504 upstream_timeout，保留厂商原文并带重试次数", async () => {
  const calls = stubFetch(
    () =>
      new Response('{"message":"Request Timeout."}', {
        status: 408,
        headers: { "content-type": "application/json" },
      }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "LLM_DeepSeekV4_Think",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }),
  })

  assert.equal(calls.length, 4, "408 最多 4 次总尝试（首试 + 3 次重试）")
  assert.equal(res.status, 504)
  const body = await res.json()
  assert.equal(body.error.code, "upstream_timeout")
  assert.equal(body.error.status, 504)
  assert.equal(body.error.type, "upstream_error")
  assert.match(body.error.message, /Request Timeout\./)
  assert.match(body.error.message, /已重试 3 次/)
})

test("408 退避期间调用方取消 → 立即 499 aborted，不再打上游", async () => {
  const calls = stubFetch(
    () =>
      new Response('{"message":"Request Timeout."}', {
        status: 408,
        headers: { "content-type": "application/json" },
      }),
  )
  const loader = await makeLoader()
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 60)
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "LLM_DeepSeekV4_Think",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }),
    signal: controller.signal,
  })

  assert.equal(calls.length, 1, "取消后不许再发下一次尝试")
  assert.equal(res.status, 499)
  const body = await res.json()
  assert.equal(body.error.code, "aborted")
  assert.equal(body.error.status, 499)
  assert.match(body.error.message, /取消/)
})

test("只有 408 重试：200 流开始后与其它状态码都只打一次上游", async () => {
  const okCalls = stubFetch(
    () => new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const ok = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "LLM_DeepSeekV4_Think",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }),
  })
  await ok.text()
  assert.equal(okCalls.length, 1, "200 流一旦开始就不能重试")

  const failCalls = stubFetch(
    () => new Response("{}", { status: 500, headers: { "content-type": "application/json" } }),
  )
  const failed = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "LLM_DeepSeekV4_Think",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }),
  })
  assert.equal(failed.status, 503)
  assert.equal(failCalls.length, 1, "非 408 状态码不重试")
})

test("HTTP 200 + SSE error 首帧 → 502 JSON 错误信封（不再伪装成功流）", async () => {
  stubFetch(
    () => new Response(ERROR_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "LLM_DeepSeekV4_Think",
      messages: [],
      stream: true,
    }),
  })

  assert.equal(res.status, 502)
  const body = await res.json()
  assert.equal(body.error.message, "server inner")
  assert.equal(body.error.type, "upstream_error")
  assert.equal(body.error.code, "upstream_error")
  assert.equal(body.error.status, 502)
})

test("流中 SSE error（已发正文后）→ 错误帧后关闭，不补 [DONE]", async () => {
  stubFetch(
    () =>
      new Response(MID_STREAM_ERROR_SSE, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "LLM_DeepSeekV4_Think",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }),
  })

  const payloads = ssePayloads(await res.text())
  assert.equal(payloads.includes("[DONE]"), false, "错误帧之后不许补正常的 [DONE]")

  const last = JSON.parse(payloads.at(-1))
  assert.equal(last.error.code, "upstream_error")
  assert.equal(last.error.status, 502)
  assert.equal(last.error.message, "server inner")

  const content = payloads
    .map((payload) => JSON.parse(payload))
    .map((chunk) => chunk.choices?.[0]?.delta?.content ?? "")
    .join("")
  assert.equal(content, "半")
})

test("上游无 finish_reason 就 EOF → 504 upstream_timeout 错误帧", async () => {
  stubFetch(
    () => new Response(TRUNCATED_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "LLM_DeepSeekV4_Think",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }),
  })

  const payloads = ssePayloads(await res.text())
  assert.equal(payloads.includes("[DONE]"), false)
  const last = JSON.parse(payloads.at(-1))
  assert.equal(last.error.code, "upstream_timeout")
  assert.equal(last.error.status, 504)
  assert.equal(last.error.type, "upstream_error")

  const normal = payloads
    .filter((payload) => payload !== "[DONE]")
    .map((payload) => JSON.parse(payload))
    .filter((chunk) => chunk.choices?.length)
  assert.match(
    normal.map((chunk) => chunk.choices[0]?.delta?.reasoning_content ?? "").join(""),
    /Hello/,
  )
  assert.match(
    normal.map((chunk) => chunk.choices[0]?.delta?.content ?? "").join(""),
    /world/,
  )
})

test("错误映射：HTTP status / 厂商 error.code → 冻结词表", () => {
  const httpCases = [
    [400, '{"message":"Parameter is not valid. Parameter is [req]."}', 400, "invalid_request"],
    [401, '{"code":"authFailed","desc":"Permission denied with the request resource"}', 401, "session_expired"],
    [402, "{}", 402, "insufficient_quota"],
    [429, "{}", 429, "rate_limited"],
    [429, '{"message":"当前积分不足，无法完成本次请求"}', 402, "insufficient_quota"],
    [429, '{"message":"点数不足，请稍后再试"}', 402, "insufficient_quota"],
    [429, '{"message":"Too many requests, please retry later."}', 429, "rate_limited"],
    [500, "{}", 503, "upstream_unavailable"],
    [503, "{}", 503, "upstream_unavailable"],
    [404, '{"message":"Not Found"}', 404, "model_not_found"],
    [408, '{"message":"Request Timeout."}', 504, "upstream_timeout"],
    // O16/T1：网关自身超时是 504，不能被压成 503 触发换号+指数退避。
    [504, "{}", 504, "upstream_timeout"],
    // X5：409 是可预期的并发撞车，落 502 会让宿主对同账号继续重试。
    [409, "{}", 409, "concurrency_conflict"],
    [422, '{"message":"bad field"}', 400, "invalid_request"],
    [405, "{}", 501, "not_implemented"],
  ]
  for (const [status, body, expectedStatus, expectedCode] of httpCases) {
    const mapped = mapUpstreamError(status, body)
    assert.equal(mapped.status, expectedStatus, `HTTP ${status} 的映射状态`)
    assert.equal(mapped.code, expectedCode, `HTTP ${status} 的映射码`)
    assert.equal(typeof mapped.message, "string")
    assert.ok(mapped.message.length > 0)
  }

  // U6：账号级能力 403 不是欠费也不是掉登录，转成 429 + 1s 短退避。
  const forbidden = mapUpstreamError(403, '{"message":"model not enabled for this account"}')
  assert.equal(forbidden.status, 429)
  assert.equal(forbidden.code, "rate_limited")
  assert.equal(forbidden.retryAfter, 1)

  const frameCases = [
    [{ code: "111110", message: "用户权益校验失败" }, 402, "insufficient_quota"],
    [{ code: "11115", message: "server inner" }, 502, "upstream_error"],
    [{ code: "server_error", message: "现在访问有点拥挤" }, 503, "upstream_unavailable"],
    [{ code: "model_unavailable", message: "model is unavailable" }, 404, "model_not_found"],
    // 数字码/数字串业务码必须升格到 HTTP 语义，不能一律 502。
    [{ code: 401, message: "login expired" }, 401, "session_expired"],
    [{ code: "quota_exhausted", message: "no quota left" }, 402, "insufficient_quota"],
    [{ code: "rate_limited", message: "slow down" }, 429, "rate_limited"],
  ]
  for (const [error, expectedStatus, expectedCode] of frameCases) {
    const mapped = mapErrorFrame(error)
    assert.equal(mapped.status, expectedStatus)
    assert.equal(mapped.code, expectedCode)
    assert.equal(mapped.message, error.message)
  }
})

test("并发流：半截 UTF-8 不串流（TextDecoder 必须每流独立）", async () => {
  const enc = new TextEncoder()
  const frameOf = (content, finish = false) =>
    `data: ${JSON.stringify({
      id: "t",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      choices: [
        {
          ...(finish ? { finish_reason: "stop" } : {}),
          delta: { role: "assistant", content },
        },
      ],
    })}\n\n`

  const aBytes = enc.encode(frameOf("数据") + frameOf("", true))
  const cut = Buffer.from(frameOf("数据")).indexOf(Buffer.from("数")) + 1
  assert.ok(cut > 1 && cut < enc.encode(frameOf("数据")).length, "切点必须落在「数」中间")
  const chunksA = [aBytes.slice(0, cut), aBytes.slice(cut)]
  const bBytes = enc.encode(frameOf("ok") + frameOf("", true))

  let releaseA
  const aGate = new Promise((resolve) => {
    releaseA = resolve
  })
  const streamOf = (chunks, gate) => {
    let chunkIndex = 0
    return new ReadableStream({
      async pull(controller) {
        if (gate && chunkIndex === 1) await gate
        if (chunkIndex >= chunks.length) {
          controller.close()
          return
        }
        controller.enqueue(chunks[chunkIndex++])
      },
    })
  }

  globalThis.fetch = async (_url, init = {}) => {
    const model = JSON.parse(init.body ?? "{}").model
    const body = model === "model-a" ? streamOf(chunksA, aGate) : streamOf([bBytes])
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  }

  const loader = await makeLoader()
  const call = (model) =>
    loader.fetch(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], stream: true }),
    })

  const pendingA = call("model-a")
  const pendingB = call("model-b")
  setTimeout(releaseA, 0)
  const [resA, resB] = await Promise.all([pendingA, pendingB])
  const [textA, textB] = await Promise.all([resA.text(), resB.text()])

  const contentOf = (text) =>
    chunksOf(text)
      .map((chunk) => chunk.choices?.[0]?.delta?.content ?? "")
      .join("")

  assert.equal(contentOf(textA), "数据")
  assert.equal(contentOf(textB), "ok")
  assert.equal(textA.includes("\uFFFD"), false, "流 A 出现替换字符 = 被另一个流污染")
  assert.equal(textB.includes("\uFFFD"), false, "流 B 出现替换字符 = 被另一个流污染")
})

test("首帧窥探与流式翻译必须共用一个 TextDecoder（首块末尾切在多字节字符中间）", async () => {
  const enc = new TextEncoder()
  const frameA = `data: ${JSON.stringify({
    id: "d",
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    choices: [{ delta: { role: "assistant", content: "" } }],
  })}\n\n`
  const frameB = `data: ${JSON.stringify({ id: "d", choices: [{ delta: { content: "中" } }] })}\n\n`
  const frameC = `data: ${JSON.stringify({ id: "d", choices: [{ finish_reason: "stop", delta: {} }] })}\n\n`

  const head = enc.encode(frameA + frameB.slice(0, frameB.indexOf("中")))
  const all = enc.encode(frameA + frameB + frameC)
  const cut = head.length + 1
  assert.ok(head.length > 0 && cut < all.length, "切点必须落在「中」的字节中间")

  const chunks = [all.slice(0, cut), all.slice(cut)]
  let chunkIndex = 0
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          if (chunkIndex >= chunks.length) {
            controller.close()
            return
          }
          controller.enqueue(chunks[chunkIndex++])
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    )

  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [{ role: "user", content: "hi" }], stream: true }),
  })
  const text = await res.text()

  assert.equal(text.includes("\uFFFD"), false, "首帧边界处的半截多字节字符被丢了")
  const content = chunksOf(text)
    .map((chunk) => chunk.choices?.[0]?.delta?.content ?? "")
    .join("")
  assert.equal(content, "中")
})


test("旧 api 账号：两个请求只读一次本机身份（第二次命中 memo）", async () => {
  const cache = _internal.localIdentityCache
  cache.clear()
  const seen = { credential: 0, session: 0, device: 0 }
  const calls = stubFetch(
    () => new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoaderWith(
    { type: "api", key: "pasted-credential" },
    {
      __localReaders: {
        readBusinessCredential: () => {
          seen.credential += 1
          return { uid: "local-uid-777" }
        },
        readAuthSession: () => {
          seen.session += 1
          return {}
        },
        deviceIdFor: (uid) => {
          seen.device += 1
          return `machine_${uid}`
        },
      },
    },
  )

  try {
    const body = JSON.stringify({
      model: "LLM_DeepSeekV4_Think",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    })
    for (let i = 0; i < 2; i += 1) {
      const res = await loader.fetch(CHAT_URL, { method: "POST", body })
      await res.text()
    }

    assert.equal(seen.credential, 1, "business-credential 只读一次")
    assert.equal(seen.session, 0, "business-credential 已给 uid，不该再读 auth-session")
    assert.equal(seen.device, 1, "deviceIdFor 只算一次")
    assert.equal(calls.length, 2)
    for (const call of calls) {
      const headers = new Headers(call.init.headers)
      assert.equal(headers.get("x-uid"), "local-uid-777")
      assert.equal(headers.get("x-device-id"), "machine_local-uid-777")
    }
  } finally {
    cache.clear()
  }
})

test("旧 api 账号：本机读取失败 30 秒内不重试，TTL 过后才重读", async () => {
  const cache = _internal.localIdentityCache
  cache.clear()
  let now = 1_000_000
  let reads = 0
  cache.setClock(() => now)
  const readers = {
    readBusinessCredential: () => {
      reads += 1
      throw new Error("no client")
    },
    readAuthSession: () => {
      reads += 1
      throw new Error("no session")
    },
    deviceIdFor: () => {
      reads += 1
      return ""
    },
  }

  try {
    const auth = { type: "api", key: "pasted-credential" }
    const first = await _internal.withLocalIdentity(auth, readers)
    assert.equal(first.uid, undefined)
    assert.equal(reads, 2, "两路 uid 读取各失败一次")

    const second = await _internal.withLocalIdentity(auth, readers)
    assert.equal(second.uid, undefined)
    assert.equal(reads, 2, "负缓存窗口内不许再 spawn")

    now += 30_001
    await _internal.withLocalIdentity(auth, readers)
    assert.equal(reads, 4, "负缓存 TTL 过后才允许重试")
  } finally {
    cache.setClock(null)
    cache.clear()
  }
})

test("已有 uid + metadata.deviceId：一次本机读取都不做，也不写 memo", async () => {
  const cache = _internal.localIdentityCache
  cache.clear()
  let reads = 0
  const readers = {
    readBusinessCredential: () => {
      reads += 1
      return { uid: "wrong-uid" }
    },
    readAuthSession: () => {
      reads += 1
      return {}
    },
    deviceIdFor: () => {
      reads += 1
      return "wrong-device"
    },
  }

  try {
    const bound = await _internal.withLocalIdentity(
      { type: "oauth", access: "cred", uid: "bound-uid", metadata: { deviceId: "bound-device" } },
      readers,
    )
    assert.equal(bound.uid, "bound-uid")
    assert.equal(bound.metadata.deviceId, "bound-device")
    assert.equal(reads, 0, "已有完整身份时不允许读本机")
    assert.equal(cache.peek(), null, "也不许把完整身份写进缓存")
  } finally {
    cache.clear()
  }
})


test("两个插件实例：本机身份 memo 与失败负缓存都不共享", async () => {
  const calls = stubFetch(
    () => new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const sharedAuth = { type: "api", key: "shared-pasted-credential" }
  const requestBody = JSON.stringify({
    model: "LLM_DeepSeekV4_Think",
    messages: [{ role: "user", content: "hi" }],
    stream: true,
  })
  const readersFor = (uid) => ({
    readBusinessCredential: () => ({ uid }),
    readAuthSession: () => ({}),
    deviceIdFor: (value) => `machine_${value}`,
  })

  const loaderA = await makeLoaderWith(sharedAuth, { __localReaders: readersFor("local-uid-A") })
  const loaderB = await makeLoaderWith(sharedAuth, { __localReaders: readersFor("local-uid-B") })

  await (await loaderA.fetch(CHAT_URL, { method: "POST", body: requestBody })).text()
  await (await loaderB.fetch(CHAT_URL, { method: "POST", body: requestBody })).text()

  const headersA = new Headers(calls[0].init.headers)
  const headersB = new Headers(calls[1].init.headers)
  assert.equal(headersA.get("x-uid"), "local-uid-A")
  assert.equal(headersA.get("x-device-id"), "machine_local-uid-A")
  assert.equal(headersB.get("x-uid"), "local-uid-B", "实例 B 不许复用实例 A 的 memo")
  assert.equal(headersB.get("x-device-id"), "machine_local-uid-B")

  const failingReaders = {
    readBusinessCredential: () => {
      throw new Error("no client")
    },
    readAuthSession: () => {
      throw new Error("no session")
    },
    deviceIdFor: () => "",
  }
  const loaderFailed = await makeLoaderWith(sharedAuth, { __localReaders: failingReaders })
  const failedResponse = await loaderFailed.fetch(CHAT_URL, { method: "POST", body: requestBody })
  await failedResponse.text()
  assert.equal(failedResponse.status, 401, "实例 A/B 的成功 memo 不许掩盖本实例的读取失败")

  const loaderFresh = await makeLoaderWith(sharedAuth, { __localReaders: readersFor("local-uid-D") })
  const freshResponse = await loaderFresh.fetch(CHAT_URL, { method: "POST", body: requestBody })
  await freshResponse.text()
  assert.equal(freshResponse.status, 200, "别的实例的失败负缓存不许挡住本实例")
  assert.equal(new Headers(calls.at(-1).init.headers).get("x-uid"), "local-uid-D")
  assert.equal(calls.length, 3)
})

test("本机身份失败负缓存最多 64 条，最旧的先淘汰", async () => {
  const cache = _internal.localIdentityCache
  cache.clear()
  let now = 2_000_000
  cache.setClock(() => now)
  let reads = 0
  const readers = {
    readBusinessCredential: () => {
      reads += 1
      throw new Error("no client")
    },
    readAuthSession: () => {
      reads += 1
      throw new Error("no session")
    },
    deviceIdFor: () => "",
  }

  try {
    for (let i = 0; i < 65; i += 1) {
      await _internal.withLocalIdentity({ type: "api", key: `cred-${i}` }, readers)
    }
    assert.equal(reads, 130)

    const beforeRecent = reads
    await _internal.withLocalIdentity({ type: "api", key: "cred-64" }, readers)
    assert.equal(reads, beforeRecent, "最近 64 条失败仍在负缓存窗口内")

    const beforeOldest = reads
    await _internal.withLocalIdentity({ type: "api", key: "cred-0" }, readers)
    assert.equal(reads, beforeOldest + 2, "第 65 条失败记录挤掉了最旧的 cred-0")
  } finally {
    cache.setClock(null)
    cache.clear()
  }
})

test("body 快速路径：模型无需改写且已是 stream:true → 复用原始字符串（不重排 JSON）", async () => {
  const calls = stubFetch(
    () => new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const body =
    '{"messages": [{"role":"user","content":"hi"}], "model":"LLM_DeepSeekV4_Think", "stream":true}'
  const res = await loader.fetch(CHAT_URL, { method: "POST", body })
  await res.text()

  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.body, body, "上游 body 必须复用宿主原文，不再 JSON.stringify")
})

test("body 重排路径：有 temperature/top_p 或模型别名时仍然重写", async () => {
  const calls = stubFetch(
    () => new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const body = JSON.stringify({
    model: "auto",
    messages: [{ role: "user", content: "hi" }],
    stream: true,
    temperature: 0.2,
    top_p: 0.9,
  })
  const res = await loader.fetch(CHAT_URL, { method: "POST", body })
  await res.text()

  assert.notEqual(calls[0].init.body, body, "删字段 + 改 model 必须重排")
  const upstream = JSON.parse(calls[0].init.body)
  assert.equal(upstream.model, "Auto-Model")
  assert.equal(upstream.stream, true)
  assert.equal("temperature" in upstream, false)
  assert.equal("top_p" in upstream, false)
})

test("DeepSeek thinking 开关：reasoning_effort 翻译成 thinking.type，不留下假 effort", async () => {
  const calls = stubFetch(
    () => new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const request = async (reasoning_effort) => {
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({
        model: "DeepSeek_V4.1_Flash_VE",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
        reasoning_effort,
      }),
    })
    await res.text()
    return JSON.parse(calls.at(-1).init.body)
  }

  const off = await request("none")
  assert.deepEqual(off.thinking, { type: "disabled" })
  assert.equal("reasoning_effort" in off, false)

  const on = await request("high")
  assert.deepEqual(on.thinking, { type: "enabled" })
  assert.equal("reasoning_effort" in on, false)

  const camel = await (async () => {
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({
        model: "DeepSeek_V4.1_Flash_VE",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
        reasoningEffort: "none",
      }),
    })
    await res.text()
    return JSON.parse(calls.at(-1).init.body)
  })()
  assert.deepEqual(camel.thinking, { type: "disabled" })
  assert.equal("reasoningEffort" in camel, false)
})

test("thinking 开关：宿主词表里的每个 effort 词都翻对（none/min/minimal 关，其余开）", async () => {
  const calls = stubFetch(
    () => new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const request = async (reasoning_effort) => {
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({
        model: "DeepSeek_V4.1_Flash_VE",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
        reasoning_effort,
      }),
    })
    await res.text()
    return JSON.parse(calls.at(-1).init.body)
  }

  for (const effort of ["none", "min", "minimal", "off", "disabled"]) {
    const got = await request(effort)
    assert.deepEqual(got.thinking, { type: "disabled" }, `${effort} → disabled`)
    assert.equal("reasoning_effort" in got, false, `${effort}: effort 必须删掉`)
  }
  for (const effort of ["low", "medium", "high", "xhigh", "max", "fast", "priority"]) {
    const got = await request(effort)
    assert.deepEqual(got.thinking, { type: "enabled" }, `${effort} → enabled`)
    assert.equal("reasoning_effort" in got, false, `${effort}: effort 必须删掉`)
  }
  const upper = await request("NONE")
  assert.deepEqual(upper.thinking, { type: "disabled" }, "大小写不敏感")
})

test("不注入系统提示词：重排请求时 messages 也逐字透传，不添加 system", async () => {
  const calls = stubFetch(
    () => new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const messages = [
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
    { role: "user", content: "再次回答" },
  ]
  const body = JSON.stringify({ model: "auto", messages, stream: true, max_tokens: 64 })
  const res = await loader.fetch(CHAT_URL, { method: "POST", body })
  await res.text()

  const upstream = JSON.parse(calls[0].init.body)
  assert.deepEqual(upstream.messages, messages, "插件只翻译帧，不许改 messages")
  assert.equal(upstream.messages.some((message) => message.role === "system"), false, "不许添加 system")
})


const RETRY_AUTH = {
  type: "oauth",
  access: "stale-cred",
  uid: "uid-12345",
  metadata: { deviceId: "dev_uid-12345", credentialCreatedAt: 1_000 },
}

const UNAUTHORIZED_BODY = JSON.stringify({
  code: "authFailed",
  desc: "Permission denied with the request resource",
})

async function loaderWithLocalCredential(local, auth = RETRY_AUTH) {
  return await makeLoaderWith(auth, {
    __localReaders: {
      readBusinessCredential: () => local,
      readAuthSession: () => ({}),
      deviceIdFor: () => "dev_uid-12345",
    },
  })
}

test("401 + 本机同 uid 更新的票 → 重试一次并成功，不带 x-magpie-sign-in", async () => {
  let attempt = 0
  const calls = stubFetch(() => {
    attempt += 1
    if (attempt === 1) {
      return new Response(UNAUTHORIZED_BODY, {
        status: 401,
        headers: { "content-type": "application/json" },
      })
    }
    return new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } })
  })
  const loader = await loaderWithLocalCredential({
    credential: "fresh-cred",
    uid: "uid-12345",
    createdAt: 2_000,
    deviceId: "dev_uid-12345",
  })

  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "LLM_DeepSeekV4_Think",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }),
  })

  assert.equal(calls.length, 2, "401 后必须重试恰好一次")
  assert.equal(new Headers(calls[1].init.headers).get("businessCredential"), "fresh-cred")
  assert.equal(new Headers(calls[1].init.headers).get("x-uid"), "uid-12345")
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("x-magpie-sign-in"), null, "重试成功后不是登录失效")

  const text = await res.text()
  assert.equal(
    chunksOf(text)
      .map((chunk) => chunk.choices?.[0]?.delta?.content ?? "")
      .join(""),
    "2",
  )
})

test("401：不同 uid / 旧票 / createdAt 相同都不重试，401 与厂商原文保留", async () => {
  const cases = [
    { name: "不同 uid", local: { credential: "other-cred", uid: "uid-other", createdAt: 2_000 } },
    { name: "createdAt 更旧", local: { credential: "older-cred", uid: "uid-12345", createdAt: 900 } },
    { name: "createdAt 相同", local: { credential: "same-cred", uid: "uid-12345", createdAt: 1_000 } },
  ]

  for (const { name, local } of cases) {
    let attempts = 0
    const calls = stubFetch(() => {
      attempts += 1
      return new Response(UNAUTHORIZED_BODY, {
        status: 401,
        headers: { "content-type": "application/json" },
      })
    })
    const loader = await loaderWithLocalCredential(local)
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({
        model: "LLM_DeepSeekV4_Think",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    })

    assert.equal(attempts, 1, `${name}：不许重试`)
    assert.equal(calls.length, 1, `${name}：只打一次上游`)
    assert.equal(res.status, 401, `${name}：401 必须原样交给宿主`)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired", `${name}：登录失效语义`)
    const body = await res.json()
    assert.equal(body.error.code, "session_expired")
    assert.equal(body.error.message, "Permission denied with the request resource")
  }
})


test("max_tokens 原样转发（per-model 生效/忽略，但插件不许删/改）", async () => {
  const calls = stubFetch(
    () => new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "LLM_DeepSeekV4_Think",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      max_tokens: 1234,
    }),
  })
  await res.text()

  assert.equal(calls.length, 1)
  assert.equal(JSON.parse(calls[0].init.body).max_tokens, 1234)
})

const TOOLS_WITH_REF = {
  type: "function",
  function: {
    name: "lookup",
    description: "查询",
    parameters: {
      $defs: { id: { type: "string", format: "uuid" } },
      type: "object",
      properties: { id: { $ref: "#/$defs/id" }, mode: { enum: ["fast", "safe"] } },
      required: ["id"],
    },
  },
}

test("tools：发给上游前把 $ref/$defs 展开、给 enum 补 type，messages 逐字不变", async () => {
  const calls = stubFetch(
    () => new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const messages = [{ role: "user", content: "hi" }]
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Kimi_K3.1_Pro_VE", messages, stream: true, tools: [TOOLS_WITH_REF] }),
  })
  await res.text()

  assert.equal(calls.length, 1)
  const upstream = JSON.parse(calls[0].init.body)
  assert.deepEqual(upstream.messages, messages, "messages 不许因为工具归一被改写")
  assert.equal(upstream.tools[0].function.parameters.$defs, undefined)
  assert.deepEqual(upstream.tools[0].function.parameters.properties.id, { type: "string", format: "uuid" })
  assert.equal(upstream.tools[0].function.parameters.properties.mode.type, "string")
})

test("Kimi 具名 tool_choice → 只留指定工具并把 tool_choice 规整成 required", async () => {
  const calls = stubFetch(
    () => new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const other = { type: "function", function: { name: "other", parameters: { type: "object", properties: {} } } }
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "Kimi_K3.1_Pro_VE",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      tools: [TOOLS_WITH_REF, other],
      tool_choice: { type: "function", function: { name: "lookup" } },
    }),
  })
  await res.text()

  const upstream = JSON.parse(calls[0].init.body)
  assert.equal(upstream.tool_choice, "required")
  assert.equal(upstream.tools.length, 1)
  assert.equal(upstream.tools[0].function.name, "lookup")
})

test("Kimi 具名 tool_choice 指向未定义工具 → 本地 400，不打上游", async () => {
  const calls = stubFetch(
    () => new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "Kimi_K3.1_Pro_VE",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      tools: [TOOLS_WITH_REF],
      tool_choice: { type: "function", function: { name: "missing" } },
    }),
  })
  assert.equal(calls.length, 0, "参数错误不许打上游")
  assert.equal(res.status, 400)
  const body = await res.json()
  assert.equal(body.error.code, "invalid_request")
  assert.match(body.error.message, /missing/)
})

test("工具 schema 自递归 → 本地 400 并说明原因，不打上游", async () => {
  const calls = stubFetch(
    () => new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "LLM_DeepSeekV4_Think",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      tools: [
        {
          type: "function",
          function: {
            name: "tree",
            parameters: {
              $defs: { node: { type: "object", properties: { next: { $ref: "#/$defs/node" } } } },
              $ref: "#/$defs/node",
            },
          },
        },
      ],
    }),
  })
  assert.equal(calls.length, 0)
  assert.equal(res.status, 400)
  assert.match((await res.json()).error.message, /循环引用/)
})

test("宿主带的 provider 前缀模型名发给上游前被剥掉", async () => {
  const calls = stubFetch(
    () => new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({
      model: "xiaoyiwork/DeepSeek_V4.1_Flash_VE",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }),
  })
  await res.text()

  assert.equal(JSON.parse(calls[0].init.body).model, "DeepSeek_V4.1_Flash_VE")
})

// ---------------------------------------------------------------------------
// 传输层回归（对应 2026-12-14 审计 relay 组）
// ---------------------------------------------------------------------------

test("200 + JSON 业务错误信封（content-type application/json）→ 402，两路径同口径", async () => {
  for (const stream of [true, false]) {
    const calls = stubFetch(
      () =>
        new Response(JSON.stringify({ error: { code: "111110", message: "积分不足" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    )
    const loader = await makeLoader()
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({
        model: "LLM_DeepSeekV4_Think",
        messages: [{ role: "user", content: "hi" }],
        stream,
      }),
    })
    assert.equal(calls.length, 1)
    assert.equal(res.status, 402, `stream=${stream} 必须按业务码归一`)
    const body = await res.json()
    assert.equal(body.error.code, "insufficient_quota")
    assert.equal(body.error.status, 402)
    assert.match(body.error.message, /积分不足/)
  }
})

test("200 + JSON 正常补全（非 SSE）→ 非流式归一成 chat.completion", async () => {
  stubFetch(
    () =>
      new Response(
        JSON.stringify({
          id: "json-1",
          model: "Auto-Model",
          choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [], stream: false }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.object, "chat.completion")
  assert.equal(body.choices[0].message.content, "hi")
})

test("408 重试链每次尝试都换 x-magpie-req-id 与 trace（X6）", async () => {
  const calls = stubFetch(
    () => new Response('{"message":"Request Timeout."}', { status: 408 }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "LLM_DeepSeekV4_Think", messages: [], stream: true }),
  })
  assert.equal(res.status, 504)
  assert.equal(calls.length, 4)
  const ids = calls.map((call) => new Headers(call.init.headers).get("x-magpie-req-id"))
  assert.equal(new Set(ids).size, 4, "每次 attempt 必须重生成 request-id，复用会被上游幂等去重换回旧响应")
  assert.ok(ids.every(Boolean))
  const traces = calls.map((call) => new Headers(call.init.headers).get("x-hag-trace-id"))
  assert.equal(new Set(traces).size, 4, "每次尝试仍要有独立 trace")
})

test("SSE 多行 data: 事件按规范拼接后解析", async () => {
  const multi =
    'data: {"id":"multi",\ndata: "choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'
  stubFetch(() => new Response(multi, { status: 200, headers: { "content-type": "text/event-stream" } }))
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [], stream: true }),
  })
  const text = await res.text()
  assert.equal(res.status, 200)
  assert.match(text, /"content":"ok"/)
  assert.equal(text.includes("upstream_timeout"), false)
})

test("CR-only（\\r\\r）分隔的事件与 CRLF 等价", async () => {
  const cr =
    `data: ${JSON.stringify({ id: "cr", choices: [{ delta: { content: "A" } }] })}\r\r` +
    `data: ${JSON.stringify({ id: "cr", choices: [{ delta: { content: "B" }, finish_reason: "stop" }] })}\r\r`
  stubFetch(() => new Response(cr, { status: 200, headers: { "content-type": "text/event-stream" } }))
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [], stream: true }),
  })
  const text = await res.text()
  assert.match(text, /"content":"A"/)
  assert.match(text, /"content":"B"/)
  assert.equal(text.includes("upstream_timeout"), false)
})

test("[DONE] 立即结束流，不等 transport EOF", async () => {
  let upstream
  stubFetch(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            upstream = controller
            controller.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ id: "done", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
              ),
            )
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [], stream: true }),
  })
  const text = await Promise.race([
    res.text(),
    new Promise((resolve) => setTimeout(() => resolve("__DEADLINE__"), 500)),
  ])
  if (upstream) {
    try {
      upstream.close()
    } catch {
    }
  }
  assert.notEqual(text, "__DEADLINE__", "收到 [DONE] 后必须自己收口")
  assert.equal(text.trim().endsWith("data: [DONE]"), true)
})

test("无终止符的 carry 超过 1MiB → 502，明确报错而不是无限缓冲", async () => {
  let upstream
  stubFetch(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            upstream = controller
            controller.enqueue(new TextEncoder().encode("data: " + "x".repeat(1024 * 1024 + 16)))
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
  )
  const loader = await makeLoader()
  const res = await Promise.race([
    loader.fetch(CHAT_URL, {
      method: "POST",
      body: JSON.stringify({ model: "Auto-Model", messages: [], stream: true }),
    }),
    new Promise((resolve) => setTimeout(() => resolve("__DEADLINE__"), 2000)),
  ])
  assert.notEqual(res, "__DEADLINE__")
  if (upstream) {
    try {
      upstream.close()
    } catch {
    }
  }
  assert.equal(res.status, 502)
  assert.match((await res.json()).error.message, /1MiB/)
})

test("ArrayBuffer 请求体与 Uint8Array 一样被接受", async () => {
  const calls = stubFetch(
    () => new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const buffer = new TextEncoder().encode(
    JSON.stringify({ model: "Auto-Model", messages: [{ role: "user", content: "hi" }], stream: true }),
  ).buffer
  const res = await loader.fetch(CHAT_URL, { method: "POST", body: buffer })
  assert.equal(res.status, 200)
  await res.text()
  assert.equal(calls.length, 1)
  assert.equal(JSON.parse(calls[0].init.body).model, "Auto-Model")
})

test("宿主注入 options.fetch：网关与桌面 API 都走注入出口", async () => {
  let injected = 0
  const hooks = await XiaoyiWorkPlugin({}, {
    fetch: async () => {
      injected += 1
      return new Response(STREAM_SSE, { status: 200, headers: { "content-type": "text/event-stream" } })
    },
  })
  const loader = await hooks.auth.loader(async () => AUTH, {})
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [], stream: true }),
  })
  await res.text()
  assert.equal(injected, 1)
})

test("交回 Response 后调用方 abort → 流内取消错误帧 + 真正 cancel 上游", async () => {
  let upstreamCancelled = 0
  const controller = new AbortController()
  stubFetch(
    (_url, init) =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ id: "abort", choices: [{ delta: { content: "A" } }] })}\n\n`,
              ),
            )
            init.signal.addEventListener(
              "abort",
              () => c.error(new DOMException("cancel", "AbortError")),
              { once: true },
            )
          },
          cancel() {
            upstreamCancelled += 1
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [], stream: true }),
    signal: controller.signal,
  })
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const parts = [decoder.decode((await reader.read()).value)]
  controller.abort()
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    parts.push(decoder.decode(chunk.value, { stream: true }))
  }
  parts.push(decoder.decode())
  const text = parts.join("")
  assert.equal(res.status, 200)
  assert.match(text, /"status":499/)
  assert.match(text, /aborted/)
  assert.ok(upstreamCancelled >= 1, "必须把取消传回上游 reader")
})

test("无名 tool_call 不下发：流式与非流式都丢弃，晚到名字仍回填", async () => {
  const fragmented = [
    {
      id: "tool",
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"c' } }] } }],
    },
    {
      id: "tool",
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: "call_1", function: { name: "get_weather", arguments: 'ity":"bj"}' } },
            ],
          },
        },
      ],
    },
    { id: "tool", choices: [{ finish_reason: "tool_calls", delta: { content: "" } }] },
  ]
    .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
    .join("")
  const nameless = [
    { id: "tool2", choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "{}" } }] } }] },
    { id: "tool2", choices: [{ finish_reason: "tool_calls", delta: { content: "" } }] },
  ]
    .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
    .join("")

  const calls = stubFetch(
    () => new Response(fragmented, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const loader = await makeLoader()
  const streamed = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [], stream: true }),
  })
  const streamText = await streamed.text()
  assert.match(streamText, /get_weather/)
  assert.match(streamText, /city/)
  assert.equal(calls.length, 1)

  const nonStreamCalls = stubFetch(
    () => new Response(fragmented, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const nonStream = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [], stream: false }),
  })
  const body = await nonStream.json()
  assert.equal(nonStreamCalls.length, 1)
  assert.equal(body.choices[0].message.tool_calls[0].id, "call_1")
  assert.equal(body.choices[0].message.tool_calls[0].function.name, "get_weather")

  stubFetch(
    () => new Response(nameless, { status: 200, headers: { "content-type": "text/event-stream" } }),
  )
  const dropped = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [], stream: false }),
  })
  // AG1：全部槽位都没有名字 = 零可用产出，不能发 200 空成功包。
  assert.equal(dropped.status, 502)
  const droppedBody = await dropped.json()
  assert.equal(droppedBody.error.code, "upstream_error")
})

test("请求前取消 → 499 aborted（不是 504 超时）", async () => {
  const controller = new AbortController()
  stubFetch(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          "abort",
          () => reject(new DOMException("cancel", "AbortError")),
          { once: true },
        )
        setTimeout(() => controller.abort(), 10)
      }),
  )
  const loader = await makeLoader()
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    body: JSON.stringify({ model: "Auto-Model", messages: [], stream: true }),
    signal: controller.signal,
  })
  assert.equal(res.status, 499)
  const body = await res.json()
  assert.equal(body.error.code, "aborted")
  assert.equal(body.error.status, 499)
})