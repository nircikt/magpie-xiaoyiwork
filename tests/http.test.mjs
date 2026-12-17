import test from "node:test"
import assert from "node:assert/strict"

import { ApiError, CODES } from "../src/errors.mjs"
import { apiFetch } from "../src/http.mjs"
import { resetFetch, setFetch } from "../src/runtime.mjs"

const encoder = new TextEncoder()

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function stalledResponse(cancelFlag) {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('{"half":true'))
    },
    cancel() {
      cancelFlag.cancelled = true
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "application/json" } })
}

async function withFetch(impl, fn) {
  setFetch(impl)
  try {
    return await fn()
  } finally {
    resetFetch()
  }
}

test("apiFetch：正常 JSON 按 UTF-8 解码返回对象", async () => {
  await withFetch(async () => jsonResponse({ text: "中文", ok: true }), async () => {
    const body = await apiFetch("https://example.test/api", { json: {} })
    assert.deepEqual(body, { text: "中文", ok: true })
  })
})

test("apiFetch：200 之后 stream reset 保留 network 真因", async () => {
  const reset = new TypeError("terminated")
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('{"partial":'))
      controller.error(reset)
    },
  })

  await withFetch(
    async () => new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
    async () => {
      await assert.rejects(
        apiFetch("https://example.test/api", { json: {} }),
        (err) => {
          assert.ok(err instanceof ApiError)
          assert.equal(err.code, CODES.upstreamUnavailable)
          assert.equal(err.status, 503)
          assert.equal(err.kind, "network")
          assert.equal(err.cause, reset)
          return true
        },
      )
    },
  )
})

test("apiFetch：调用方 abort 时取消 reader 并保留 aborted", async () => {
  const flag = { cancelled: false }
  const ac = new AbortController()

  await withFetch(
    async () => stalledResponse(flag),
    async () => {
      const pending = apiFetch("https://example.test/api", { json: {}, signal: ac.signal })
      setTimeout(() => ac.abort(), 20)
      await assert.rejects(pending, (err) => {
        assert.ok(err instanceof ApiError)
        assert.equal(err.code, CODES.aborted)
        assert.equal(err.status, 499)
        assert.equal(err.kind, "aborted")
        return true
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      assert.equal(flag.cancelled, true, "abort 后必须 cancel reader")
    },
  )
})

test("apiFetch：错误响应正文读取中 abort 不再伪装成上游状态", async () => {
  const flag = { cancelled: false }
  const ac = new AbortController()

  await withFetch(
    async () => {
      const stalled = stalledResponse(flag)
      return new Response(stalled.body, {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "1" },
      })
    },
    async () => {
      const pending = apiFetch("https://example.test/api", { json: {}, signal: ac.signal })
      setTimeout(() => ac.abort(), 20)
      await assert.rejects(pending, (err) => {
        assert.ok(err instanceof ApiError)
        assert.equal(err.code, CODES.aborted)
        assert.equal(err.status, 499)
        assert.equal(err.kind, "aborted")
        return true
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      assert.equal(flag.cancelled, true)
    },
  )
})

test("apiFetch：错误体读取超时仍保留原 429 与 Retry-After", async () => {
  const flag = { cancelled: false }
  await withFetch(
    async () => {
      const stalled = stalledResponse(flag)
      return new Response(stalled.body, {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "7" },
      })
    },
    async () => {
      const started = Date.now()
      await assert.rejects(
        apiFetch("https://example.test/api", { json: {}, timeoutMs: 20 }),
        (err) => {
          assert.equal(err.status, 429)
          assert.equal(err.code, CODES.rateLimited)
          assert.equal(err.retryAfter, 7)
          return true
        },
      )
      assert.ok(Date.now() - started < 3_000)
    },
  )
})

test("apiFetch：正文上限按 UTF-8 字节计算，超限 cancel reader", async () => {
  // 每个字符 3 字节；总字符数远小于 4 MiB，但总字节数超过 4 MiB。
  // 若仍按 JS 字符数限流，这个响应会被错误地当成合法正文。
  const chunk = encoder.encode("中".repeat(9000))
  // 多留 5 个 chunk，确保超限时流仍处于打开状态，能观测到 source.cancel。
  const chunks = Math.ceil((4 * 1024 * 1024 + 1) / chunk.byteLength) + 5
  const flag = { cancelled: false }
  let sent = 0

  const stream = new ReadableStream({
    pull(controller) {
      if (sent >= chunks) {
        controller.close()
        return
      }
      sent += 1
      controller.enqueue(chunk)
    },
    cancel() {
      flag.cancelled = true
    },
  })

  await withFetch(
    async () => new Response(stream, { status: 200, headers: { "content-type": "application/json" } }),
    async () => {
      await assert.rejects(apiFetch("https://example.test/api", { json: {} }), (err) => {
        assert.ok(err instanceof ApiError)
        assert.equal(err.status, 502)
        assert.equal(err.code, CODES.upstreamError)
        assert.equal(err.kind, "body_too_large")
        assert.match(err.message, /4194304 字节上限/)
        return true
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      assert.equal(flag.cancelled, true, "超限后必须 cancel reader")
    },
  )
})
