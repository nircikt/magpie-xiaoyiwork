
import test from "node:test"
import assert from "node:assert/strict"

import { buildUsage, mergeUsage, normalizeUsage, usageError } from "../src/usage.mjs"
import { normalizeBillingResponse, normalizePointLedger } from "../src/desktop-api.mjs"

const NOW = new Date()

function monthOf(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`
}

function stamp(date, hhmm = "00:00") {
  return `${monthOf(date)}-${String(date.getDate()).padStart(2, "0")} ${hhmm}`
}

function slashDate(date) {
  return `${date.getFullYear()}/${String(date.getMonth() + 1).padStart(2, "0")}/${String(
    date.getDate(),
  ).padStart(2, "0")}`
}

function thisMonth(day = 1) {
  return new Date(NOW.getFullYear(), NOW.getMonth(), day)
}

function lastMonth(day = 1) {
  return new Date(NOW.getFullYear(), NOW.getMonth() - 1, day)
}

function nextMonth(day = 1) {
  return new Date(NOW.getFullYear(), NOW.getMonth() + 1, day)
}

function grant(change, { when = thisMonth(1), description = "体验版会员新增" } = {}) {
  return {
    change,
    type: 3,
    bizId: "4ace8e97051a4d349a457177ec7611b6",
    bizTitle: "体验版会员新增",
    bizDescription: description,
    createTime: stamp(when),
  }
}

function freeSnapshot(overrides = {}) {
  return { points: 200, membershipName: "小艺体验版", ...overrides }
}

test("当前月 +200 发放、余额 200 → 真实进度条 0/200，且不发顶层 balance", () => {
  const usage = buildUsage(freeSnapshot(), {
    accountId: "178******97",
    ledger: [grant(200, { description: `有效期至：${slashDate(nextMonth(0))}` })],
  })

  assert.deepEqual(usage, {
    plan: "小艺体验版",
    user: "178******97",
    windows: [
      {
        name: "点数",
        unit: "点数",
        used: 0,
        amount: 0,
        limit: 200,
        display: "已用 0 / 200 点数",
      },
    ],
  })
  assert.equal("balance" in usage, false)
})

test("已消耗：发放 200、余额 150 → used 25%（amount 50）/ limit 200", () => {
  const usage = buildUsage(freeSnapshot({ points: 150 }), { ledger: [grant(200)] })
  assert.deepEqual(usage.windows, [
    {
      name: "点数",
      unit: "点数",
      used: 25,
      amount: 50,
      limit: 200,
      display: "已用 50 / 200 点数",
    },
  ])
})

test("没有可作分母的账本 → 钱包型窗口，不编分母、不设 resetsAt", () => {
  const cases = [
    [undefined, 200],
    [null, 200],
    [[], 200],
    [[grant(-2.06), { change: 0, createTime: stamp(thisMonth(2)) }], 200],
    [undefined, 0],
  ]
  for (const [ledger, points] of cases) {
    const usage = buildUsage(freeSnapshot({ points }), { accountId: "小艺Work 5621", ledger })
    assert.deepEqual(usage, {
      plan: "小艺体验版",
      user: "小艺Work 5621",
      windows: [{ name: "点数", unit: "点数", balance: points }],
    })
    assert.equal("balance" in usage, false)
    assert.equal(JSON.stringify(usage).includes("resetsAt"), false)
  }
})

test("同月两笔发放 → 分母求和（200 + 50）", () => {
  const usage = buildUsage(freeSnapshot(), {
    ledger: [grant(200, { when: thisMonth(1) }), grant(50, { when: thisMonth(2) })],
  })
  assert.equal(usage.windows[0].limit, 250)
  assert.equal(usage.windows[0].used, 20)
  assert.equal(usage.windows[0].amount, 50)
  assert.equal(usage.windows[0].display, "已用 50 / 250 点数")
})

test("当前月没有发放 → 取「有效期至」仍未到期的上期发放当分母", () => {
  const usage = buildUsage(freeSnapshot(), {
    ledger: [
      grant(300, {
        when: lastMonth(1),
        description: `有效期至：${slashDate(nextMonth(0))}`,
      }),
    ],
  })
  assert.equal(usage.windows[0].limit, 300)
  assert.equal(usage.windows[0].used, 33.33)
  assert.equal(usage.windows[0].amount, 100)
  assert.equal(usage.windows[0].display, "已用 100 / 300 点数")
})

test("上期发放全部过期 → 不再拿过期发放当分母，余额走展示窗口（不画进度条）", () => {
  const usage = buildUsage(freeSnapshot({ points: 50 }), {
    ledger: [
      grant(40, { when: lastMonth(1), description: "有效期至：2020/01/01" }),
      grant(80, { when: lastMonth(5), description: "有效期至：2020/02/01" }),
    ],
  })
  assert.deepEqual(usage.windows, [{ name: "点数", unit: "点数", balance: 50 }])
})

test("余额 > 本期发放（购买 / 结余）→ limit 取余额，已用 0，绝不出现负数", () => {
  const usage = buildUsage(freeSnapshot({ points: 520 }), {
    ledger: [grant(100), grant(-2.06)],
  })
  assert.deepEqual(usage.windows, [
    {
      name: "点数",
      unit: "点数",
      used: 0,
      amount: 0,
      limit: 520,
      display: "已用 0 / 520 点数",
    },
  ])
})

test("小数账本：两位小数展示、负数不参与分母、运算不出现浮点尾巴", () => {
  const zero = buildUsage(freeSnapshot({ points: 2.06 }), {
    ledger: [grant(2.06), grant(-2.06)],
  })
  assert.equal(zero.windows[0].limit, 2.06)
  assert.equal(zero.windows[0].used, 0)
  assert.equal(zero.windows[0].display, "已用 0 / 2.06 点数")

  const partiallyUsed = buildUsage(freeSnapshot({ points: 1 }), { ledger: [grant(2.06)] })
  assert.equal(partiallyUsed.windows[0].used, 51.46)
  assert.equal(partiallyUsed.windows[0].amount, 1.06)
  assert.equal(partiallyUsed.windows[0].display, "已用 1.06 / 2.06 点数")

  const mostlyUsed = buildUsage(freeSnapshot({ points: 0.1 }), { ledger: [grant(0.3)] })
  assert.equal(mostlyUsed.windows[0].used, 66.67)
  assert.equal(mostlyUsed.windows[0].amount, 0.2)
  assert.equal(mostlyUsed.windows[0].limit, 0.3)
})

test("0 点 + 有发放 → used 100%（amount 等于发放额，0 点无账本已在钱包用例覆盖）", () => {
  const spent = buildUsage(freeSnapshot({ points: 0 }), { ledger: [grant(200)] })
  assert.equal(spent.windows[0].used, 100)
  assert.equal(spent.windows[0].amount, 200)
  assert.equal(spent.windows[0].limit, 200)
  assert.equal(spent.windows[0].display, "已用 200 / 200 点数")
})

test("没给 accountId 时不带 user 字段", () => {
  const usage = buildUsage(freeSnapshot(), { ledger: [grant(200)] })
  assert.equal("user" in usage, false)
  assert.equal(usage.plan, "小艺体验版")
})

test("真实账本响应（points-usage §3.2）→ 归一 → 0/200 进度条", () => {
  const createTime = stamp(thisMonth(1))
  const description = `有效期至：${slashDate(nextMonth(0))}`
  const ledgerBody = {
    errorCode: "0",
    errorMessage: "Success",
    detail: {
      total: 1,
      currentPage: 1,
      pageSize: 100,
      records: [
        {
          change: "+200.00",
          type: 3,
          bizId: "4ace8e97051a4d349a457177ec7611b6",
          bizTitle: "体验版会员新增",
          bizDescription: description,
          mediaIcon: null,
          createTime,
          subType: "",
          mergeDetailList: null,
        },
      ],
    },
  }

  const ledger = normalizePointLedger(ledgerBody)
  assert.deepEqual(ledger, [
    {
      change: 200,
      type: 3,
      bizId: "4ace8e97051a4d349a457177ec7611b6",
      bizTitle: "体验版会员新增",
      bizDescription: description,
      createTime,
    },
  ])

  const usage = buildUsage(freeSnapshot(), { ledger })
  assert.equal(usage.windows[0].used, 0)
  assert.equal(usage.windows[0].limit, 200)
  assert.equal(usage.windows[0].display, "已用 0 / 200 点数")
})

test("normalizePointLedger：吃三种空形状，change 带符号字符串转 number", () => {
  assert.deepEqual(normalizePointLedger({}), [])
  assert.deepEqual(normalizePointLedger({ detail: null }), [])
  assert.deepEqual(normalizePointLedger({ detail: { records: null } }), [])
  assert.deepEqual(normalizePointLedger({ detail: { records: [] } }), [])

  const parsed = normalizePointLedger({
    detail: {
      records: [
        { change: "+200.00", type: 3, createTime: "2026-11-01 00:00" },
        { change: "-2.06", type: 12, createTime: "2026-11-02 10:30" },
        { change: 5, type: "3" },
        { change: "" },
        null,
        "not-an-object",
      ],
    },
  })
  assert.deepEqual(
    parsed.map((r) => r.change),
    [200, -2.06, 5, 0],
  )
  assert.equal(parsed[0].bizId, "")
  assert.equal(parsed[1].type, 12)
  assert.equal(parsed[2].type, "3")
  assert.equal(parsed[3].createTime, "")
})

test("真实免费档响应（models-quota §3.1）→ 快照 → 卡片，两层之间不丢字段", () => {
  const body = {
    errorCode: "0",
    errorMessage: "Success",
    celiaPremiumPrivilege: {
      membership: {
        skuGroupId: "xy_free_benefit",
        skuGroupName: "小艺体验版",
        hasEverPaidCeliaMember: false,
        premiumMember: false,
      },
      aiPoints: {
        memberPoints: 0,
        purchasedPoints: 0,
        freePoints: 200,
        compstPoints: 0,
        giftPoints: 0,
        totalPoints: 200,
      },
    },
  }

  const snapshot = normalizeBillingResponse(body)
  assert.deepEqual(snapshot, { points: 200, membershipName: "小艺体验版" })

  const usage = buildUsage(snapshot, { ledger: [grant(200)] })
  assert.equal(usage.plan, "小艺体验版")
  assert.equal(usage.windows[0].limit, 200)
})

test("normalizeUsage：布尔、数组、负数、脏字符串不参与数值转换", () => {
  assert.deepEqual(
    normalizeUsage({
      prompt_tokens: true,
      completion_tokens: ["5"],
      total_tokens: -1,
      input_tokens: "12",
      output_tokens: "3.5",
    }),
    { prompt_tokens: 12, completion_tokens: 3.5, total_tokens: 15.5 },
  )

  assert.equal(normalizeUsage({ prompt_tokens: true }), null)
  assert.equal(normalizeUsage({ prompt_tokens: [1] }), null)
  assert.equal(normalizeUsage({ completion_tokens: { value: 1 } }), null)
  assert.equal(normalizeUsage({ total_tokens: -3 }), null)
  assert.equal(normalizeUsage({ total_tokens: "1e3" }), null)
  assert.equal(normalizeUsage({ total_tokens: "-5" }), null)
  assert.equal(normalizeUsage({ total_tokens: " " }), null)
})

test("normalizeUsage：接受 0 与小数，细节字段同样只认有限非负", () => {
  assert.deepEqual(
    normalizeUsage({
      prompt_tokens: 0,
      completion_tokens: "2.5",
      total_tokens: "2.5",
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: "1.2" },
    }),
    {
      prompt_tokens: 0,
      completion_tokens: 2.5,
      total_tokens: 2.5,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 1.2 },
    },
  )

  assert.deepEqual(
    normalizeUsage({
      prompt_tokens: 3,
      prompt_tokens_details: { cached_tokens: -1 },
      completion_tokens_details: { reasoning_tokens: true },
    }),
    { prompt_tokens: 3 },
  )

  assert.equal(normalizeUsage(), null)
  assert.equal(normalizeUsage([]), null)
  assert.equal(normalizeUsage({}), null)
})

test("mergeUsage：partial usage 逐字段合并，不覆盖先前完整值", () => {
  const first = normalizeUsage({
    prompt_tokens: 10,
    completion_tokens: 2,
    total_tokens: 12,
    prompt_tokens_details: { cached_tokens: 4 },
  })
  const completionOnly = normalizeUsage({ completion_tokens: 5 })
  assert.deepEqual(mergeUsage(first, completionOnly), {
    prompt_tokens: 10,
    completion_tokens: 5,
    total_tokens: 15,
    prompt_tokens_details: { cached_tokens: 4 },
  })

  const withDetails = normalizeUsage({
    completion_tokens: 6,
    completion_tokens_details: { reasoning_tokens: 3 },
  })
  assert.deepEqual(mergeUsage(first, withDetails), {
    prompt_tokens: 10,
    completion_tokens: 6,
    total_tokens: 16,
    prompt_tokens_details: { cached_tokens: 4 },
    completion_tokens_details: { reasoning_tokens: 3 },
  })

  const fullTail = normalizeUsage({ prompt_tokens: 10, completion_tokens: 7, total_tokens: 17 })
  assert.equal(mergeUsage(first, fullTail).total_tokens, 17)
  assert.equal(mergeUsage(null, fullTail), fullTail)
  assert.equal(mergeUsage(first, null), first)
})

test("mergeUsage：后到 completion 补全时重算派生 total", () => {
  const first = normalizeUsage({ prompt_tokens: 8, completion_tokens: 1 })
  const tail = normalizeUsage({ completion_tokens: 43 })
  assert.deepEqual(mergeUsage(first, tail), {
    prompt_tokens: 8,
    completion_tokens: 43,
    total_tokens: 51,
  })
})

test("normalizeBillingResponse：缺 aiPoints 或点数形状变化 → null，不补 0", () => {
  assert.equal(normalizeBillingResponse({}), null)
  assert.equal(normalizeBillingResponse({ celiaPremiumPrivilege: { membership: {} } }), null)
  assert.equal(normalizeBillingResponse({ celiaPremiumPrivilege: { aiPoints: null } }), null)
  assert.equal(normalizeBillingResponse({ celiaPremiumPrivilege: { aiPoints: [] } }), null)
  assert.equal(normalizeBillingResponse({ celiaPremiumPrivilege: { aiPoints: {} } }), null)
  assert.equal(
    normalizeBillingResponse({
      celiaPremiumPrivilege: { aiPoints: { unknownPoints: 200 } },
    }),
    null,
  )
})

test("normalizeBillingResponse：非法点数字段 → null；合法 0 仍保留", () => {
  const wrap = (aiPoints) => ({ celiaPremiumPrivilege: { aiPoints, membership: { skuGroupName: "x" } } })

  assert.equal(normalizeBillingResponse(wrap({ totalPoints: true })), null)
  assert.equal(normalizeBillingResponse(wrap({ totalPoints: [200] })), null)
  assert.equal(normalizeBillingResponse(wrap({ totalPoints: -1 })), null)
  assert.equal(normalizeBillingResponse(wrap({ freePoints: -1 })), null)
  assert.equal(normalizeBillingResponse(wrap({ freePoints: true })), null)
  assert.equal(normalizeBillingResponse(wrap({ memberPoints: 10, freePoints: "bad" })), null)

  assert.deepEqual(normalizeBillingResponse(wrap({ totalPoints: 0 })), {
    points: 0,
    membershipName: "x",
  })
  assert.deepEqual(normalizeBillingResponse(wrap({ memberPoints: "10", freePoints: 5 })), {
    points: 15,
    membershipName: "x",
  })
})

test("usageError：只有 error + windows: []，signIn 只透传冻结值", () => {
  assert.deepEqual(usageError("读取额度失败：上游 503"), {
    error: "读取额度失败：上游 503",
    windows: [],
  })

  assert.deepEqual(usageError("凭据过期了", { signIn: "expired" }), {
    error: "凭据过期了",
    windows: [],
    signIn: "expired",
  })

  assert.deepEqual(usageError("x", { signIn: "whatever" }), { error: "x", windows: [] })

  assert.equal(usageError().error, "读取额度失败")
  assert.equal(usageError(undefined).error, "读取额度失败")
})
