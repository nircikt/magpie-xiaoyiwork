import test from "node:test"
import assert from "node:assert/strict"

import { fetchPointLedger } from "../src/desktop-api.mjs"

const CREDENTIAL = "bc-test"
const UID = "2008123456785621"
const DEVICE = "device-1"
const REAL_FETCH = globalThis.fetch

function records(start, count) {
  return Array.from({ length: count }, (_, index) => ({
    change: String(start + index),
    type: 3,
    bizId: `biz-${start + index}`,
    bizTitle: "发放",
    bizDescription: "有效期至：2027/01/01",
    createTime: "2026-12-01 00:00",
  }))
}

function ledgerPage({ pageNo, pageSize, total, rows }) {
  return {
    errorCode: "0",
    errorMessage: "Success",
    detail: { total, currentPage: pageNo, pageSize, records: rows },
  }
}

function stubLedger(t, handler) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, body, signal: init.signal })
    const result = await handler(body.operateInfo, calls.length)
    if (result instanceof Response) return result
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }
  t.after(() => {
    globalThis.fetch = REAL_FETCH
  })
  return calls
}

test("fetchPointLedger：按 detail.total 翻页并合并全部流水", async (t) => {
  const calls = stubLedger(t, ({ pageNo }) => {
    if (pageNo === 1) return ledgerPage({ pageNo, pageSize: 100, total: 250, rows: records(1, 100) })
    if (pageNo === 2) return ledgerPage({ pageNo, pageSize: 100, total: 250, rows: records(101, 100) })
    return ledgerPage({ pageNo, pageSize: 100, total: 250, rows: records(201, 50) })
  })

  const ledger = await fetchPointLedger({ credential: CREDENTIAL, uid: UID, deviceId: DEVICE })

  assert.equal(calls.length, 3)
  assert.deepEqual(calls.map((call) => call.body.operateInfo.pageNo), [1, 2, 3])
  for (const call of calls) {
    assert.deepEqual(call.body, {
      operateType: "AI_POINT_DETAIL_QUERY",
      operateInfo: { pageNo: call.body.operateInfo.pageNo, pageSize: 100, searchType: "all" },
      endpoint: { device: { brand: "HUAWEI", deviceId: DEVICE, prdVer: "1.0.7.7" } },
    })
  }
  assert.equal(ledger.length, 250)
  assert.equal(ledger[0].change, 1)
  assert.equal(ledger[249].change, 250)
})

test("fetchPointLedger：上游忽略 pageNo、重复返回同一页时停止，不重复入账", async (t) => {
  const calls = stubLedger(t, () =>
    ledgerPage({ pageNo: 1, pageSize: 100, total: 250, rows: records(1, 100) }),
  )
  const ledger = await fetchPointLedger({ credential: CREDENTIAL, uid: UID, deviceId: DEVICE })
  assert.equal(calls.length, 2)
  assert.equal(ledger.length, 100)
})

test("fetchPointLedger：尊重上游返回的 pageSize，不按请求的 100 误判短页", async (t) => {
  const calls = stubLedger(t, ({ pageNo }) =>
    ledgerPage({ pageNo, pageSize: 20, total: 60, rows: records((pageNo - 1) * 20 + 1, 20) }),
  )

  const ledger = await fetchPointLedger({ credential: CREDENTIAL, uid: UID, deviceId: DEVICE })

  assert.equal(calls.length, 3)
  assert.equal(ledger.length, 60)
  assert.equal(ledger[59].change, 60)
})

test("fetchPointLedger：翻页有 20 页 / 2000 条上限", async (t) => {
  const calls = stubLedger(t, ({ pageNo }) =>
    ledgerPage({ pageNo, pageSize: 100, total: 5000, rows: records((pageNo - 1) * 100 + 1, 100) }),
  )

  const ledger = await fetchPointLedger({ credential: CREDENTIAL, uid: UID, deviceId: DEVICE })

  assert.equal(calls.length, 20)
  assert.equal(ledger.length, 2000)
  assert.equal(ledger[1999].change, 2000)
})

test("fetchPointLedger：total 缺失或首页不足一页时只请求一次", async (t) => {
  const bodies = [
    ledgerPage({ pageNo: 1, pageSize: 100, total: undefined, rows: records(1, 100) }),
    ledgerPage({ pageNo: 1, pageSize: 100, total: 250, rows: records(1, 50) }),
  ]
  let index = 0
  const calls = stubLedger(t, () => bodies[index++])

  await fetchPointLedger({ credential: CREDENTIAL, uid: UID, deviceId: DEVICE })
  await fetchPointLedger({ credential: CREDENTIAL, uid: UID, deviceId: DEVICE })

  assert.equal(calls.length, 2)
})

test("fetchPointLedger：取消信号在请求前与翻页间都生效", async (t) => {
  const before = new AbortController()
  before.abort(new Error("stop-before"))
  const noCalls = stubLedger(t, () => ledgerPage({ pageNo: 1, pageSize: 100, total: 250, rows: records(1, 100) }))

  await assert.rejects(
    () => fetchPointLedger({ credential: CREDENTIAL, uid: UID, deviceId: DEVICE, signal: before.signal }),
    /stop-before/,
  )
  assert.equal(noCalls.length, 0)

  const between = new AbortController()
  const calls = stubLedger(t, ({ pageNo }) => {
    if (pageNo === 2) {
      between.abort(new Error("stop-between"))
      throw between.signal.reason
    }
    return ledgerPage({ pageNo, pageSize: 100, total: 250, rows: records(1, 100) })
  })

  await assert.rejects(
    () => fetchPointLedger({ credential: CREDENTIAL, uid: UID, deviceId: DEVICE, signal: between.signal }),
    (err) => {
      assert.match(err.message, /已被取消/)
      assert.equal(err.cause?.message, "stop-between")
      return true
    },
  )
  assert.equal(calls.length, 2)
})
