import test from "node:test"
import assert from "node:assert/strict"

import {
  CHECKIN_MESSAGE,
  dailyCheckin,
  normalizeBenefits,
  benefitWindows,
  vendorTime,
  fetchBenefits,
} from "../src/benefits.mjs"

test("每日签到无已核验活动：inactive 且说明原因", () => {
  const out = dailyCheckin()
  assert.equal(out.outcome, "inactive")
  assert.equal(out.message, CHECKIN_MESSAGE)
  assert.doesNotMatch(out.message, /成功|已领取|获得/)
})

test("vendorTime：无时区的时间按北京时间解释，不按服务器时区", () => {
  assert.equal(vendorTime("2026/12/16 23:59"), "2026-12-16T15:59:00.000Z")
  assert.equal(vendorTime("2026-12-16 23:59:59"), "2026-12-16T15:59:59.000Z")
  assert.equal(vendorTime("2026-12-16"), "2026-12-16T15:59:59.000Z")
  assert.equal(vendorTime("20261216235959"), "2026-12-16T15:59:59.000Z")
  assert.equal(vendorTime("2026-12-16T15:59:59.000Z"), "2026-12-16T15:59:59.000Z")
  assert.equal(vendorTime("2026-12-16T23:59:59+08:00"), "2026-12-16T15:59:59.000Z")
  assert.equal(vendorTime(1765872000000), new Date(1765872000000).toISOString())
  assert.equal(vendorTime(1765872000), new Date(1765872000000).toISOString())
})

test("vendorTime：空值与无法解析的值返回 null，不抛栈", () => {
  assert.equal(vendorTime(null), null)
  assert.equal(vendorTime(""), null)
  assert.equal(vendorTime(undefined), null)
  assert.equal(vendorTime("not-a-date"), null)
  assert.equal(vendorTime(0), null)
})

test("normalizeBenefits：从 privilegeDetail 读剩余点数与到期时间", () => {
  const now = Date.parse("2026-12-01T00:00:00+08:00")
  const out = normalizeBenefits(
    {
      privilegeList: [
        {
          privilegeId: "p1",
          privilegeName: "首月权益包",
          privilegeDetail: ["首月权益包", "剩余积分：1000"],
          expireTime: "2026/12/16 23:59",
        },
        {
          privilegeName: "节日活动",
          privilegeDetail: "剩余 250 点",
          expireTime: "2026/11/20 00:00",
        },
      ],
    },
    now,
  )
  assert.equal(out.length, 2)
  assert.equal(out[0].name, "首月权益包")
  assert.equal(out[0].remaining, 1000)
  assert.equal(out[0].expires, "2026-12-16T15:59:00.000Z")
  assert.equal(out[0].status, "available")
  assert.equal(out[1].remaining, 250)
  assert.equal(out[1].status, "expired")
})

test("normalizeBenefits：没有余额字段时 remaining 为 null，不编造 0", () => {
  const [pack] = normalizeBenefits({ privilegeList: [{ privilegeName: "内测资格", privilegeDetail: "已解锁" }] })
  assert.equal(pack.remaining, null)
  assert.equal(pack.expires, null)
  assert.equal(pack.status, "available")
  assert.equal(pack.name, "内测资格")
})

test("normalizeBenefits：响应形状变化时明确报错，不当成「没有活动」", () => {
  assert.throws(() => normalizeBenefits({}), /privilegeList/)
  assert.throws(() => normalizeBenefits(null), /privilegeList/)
  assert.throws(() => normalizeBenefits({ privilegeList: {} }), /privilegeList/)
})

test("benefitWindows：权益包只展示，不参与路由（aside）", () => {
  const windows = benefitWindows(
    normalizeBenefits({
      privilegeList: [{ privilegeName: "首月权益包", privilegeDetail: "剩余积分：800", expireTime: "2026/12/16 23:59" }],
    }),
  )
  assert.equal(windows.length, 1)
  assert.equal(windows[0].aside, true)
  assert.equal("used" in windows[0], false)
  assert.equal("amount" in windows[0], false)
  assert.equal("limit" in windows[0], false)
  assert.match(windows[0].display, /800/)
  assert.equal(windows[0].runsOutAt, "2026-12-16T15:59:00.000Z")
})

test("fetchBenefits：未登录时直接提示登录，不发请求", async () => {
  let called = 0
  await assert.rejects(
    () => fetchBenefits({}, { fetcher: async () => (called++, {}) }),
    /请先登录/,
  )
  assert.equal(called, 0)
})

test("fetchBenefits：使用账号凭据与平台 agentId 查询，返回归一结果", async () => {
  let seen = null
  const out = await fetchBenefits(
    { access: "bc-1", uid: "2008123456785621", metadata: { deviceId: "dev-1" } },
    {
      fetcher: async (url, init) => {
        seen = { url, init }
        return { privilegeList: [{ privilegeName: "活动包", privilegeDetail: "剩余 5 点" }] }
      },
    },
  )
  assert.match(seen.url, /agent-purchases-client\/privilege\/query$/)
  assert.equal(seen.init.method, "POST")
  assert.equal(seen.init.headers.businessCredential, "bc-1")
  assert.equal(seen.init.headers["x-uid"], "2008123456785621")
  assert.equal(seen.init.headers["x-device-id"], "dev-1")
  assert.equal(seen.init.json.accountType, "HW_UID")
  assert.equal(seen.init.json.agentId, "agent208b6760552b4fa0b395e5165d0d771e")
  assert.equal(out[0].remaining, 5)
})

test("fetchBenefits：上游业务错误码转为可读错误，不回显响应正文", async () => {
  await assert.rejects(
    () => fetchBenefits(
      { access: "bc", uid: "1", metadata: { deviceId: "d" } },
      { fetcher: async () => ({ code: "authFailed", desc: "secret internals" }) },
    ),
    (err) => {
      assert.match(err.message, /活动权益查询未成功/)
      assert.doesNotMatch(err.message, /secret internals/)
      return true
    },
  )
})
