
import test from "node:test"
import assert from "node:assert/strict"

import { buildUsage, usageError } from "../src/usage.mjs"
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

test("上期发放全部过期 → 仍取 createTime 最新的一笔正数记录（不硬造 0 分母）", () => {
  const usage = buildUsage(freeSnapshot({ points: 50 }), {
    ledger: [
      grant(40, { when: lastMonth(1), description: "有效期至：2020/01/01" }),
      grant(80, { when: lastMonth(5), description: "上个周期的体验版点数" }),
    ],
  })
  assert.equal(usage.windows[0].limit, 80)
  assert.equal(usage.windows[0].used, 37.5)
  assert.equal(usage.windows[0].amount, 30)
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
