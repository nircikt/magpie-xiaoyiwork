
const POINT_NAME = "点数"
const POINT_UNIT = "点数"

const EXPIRY_RE = /有效期至[:：]\s*(\d{4})[/\-.](\d{1,2})[/\-.](\d{1,2})/

function roundPoints(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  return Math.round(number * 100) / 100
}

function fmt(value) {
  return roundPoints(value).toLocaleString("zh-CN", { maximumFractionDigits: 2 })
}

function monthKeyOf(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`
}

function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate())
}

function expiryDateOf(description) {
  const match = EXPIRY_RE.exec(String(description ?? ""))
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(year, month - 1, day)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null
  }
  return date
}

function latestByCreateTime(records) {
  let latest = null
  for (const record of records) {
    if (!latest || String(record?.createTime ?? "") > String(latest?.createTime ?? "")) latest = record
  }
  return latest
}

function currentPeriodGrant(grants, now) {
  if (!grants.length) return 0

  const month = monthKeyOf(now)
  const sameMonth = grants.filter((record) => String(record?.createTime ?? "").slice(0, 7) === month)
  if (sameMonth.length) {
    return roundPoints(sameMonth.reduce((sum, record) => sum + roundPoints(record.change), 0))
  }

  const today = startOfDay(now)
  const stillValid = grants.filter((record) => {
    const expiry = expiryDateOf(record?.bizDescription)
    return expiry !== null && expiry.getTime() >= today.getTime()
  })
  // 没有本月发放时，只能认仍有效的历史发放；若发放记录都已过期，就返回 0，
  // 不能用一条 2020 年的过期发放画进度条（会把余额误报成"已用 75%"）。
  const chosen = latestByCreateTime(stillValid)
  return chosen ? roundPoints(chosen.change) : 0
}

export function buildUsage(snapshot, { accountId, ledger } = {}) {
  const raw = Number(snapshot?.points)
  const balance = Number.isFinite(raw) ? roundPoints(raw) : 0
  const membershipName =
    typeof snapshot?.membershipName === "string" ? snapshot.membershipName.trim() : ""

  const grants = Array.isArray(ledger)
    ? ledger.filter((record) => roundPoints(record?.change) > 0)
    : []
  const limit0 = currentPeriodGrant(grants, new Date())

  const plan = membershipName || "小艺Work"
  const user = accountId ? { user: String(accountId) } : {}

  if (limit0 > 0) {
    const limit = Math.max(limit0, balance)
    const amount = roundPoints(Math.min(Math.max(limit - balance, 0), limit))
    const used = limit > 0 ? Math.round((amount / limit) * 10000) / 100 : 0
    return {
      plan,
      ...user,
      windows: [
        {
          name: POINT_NAME,
          unit: POINT_UNIT,
          used,
          amount,
          limit,
          display: `已用 ${fmt(amount)} / ${fmt(limit)} ${POINT_UNIT}`,
        },
      ],
    }
  }

  return {
    plan,
    ...user,
    windows: [{ name: POINT_NAME, unit: POINT_UNIT, balance }],
  }
}

export function usageError(message, { signIn } = {}) {
  return {
    error: String(message ?? "读取额度失败"),
    windows: [],
    ...(signIn === "expired" || signIn === "kept" || signIn === "renewed" ? { signIn } : {}),
  }
}
