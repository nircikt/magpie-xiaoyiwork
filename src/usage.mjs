
const POINT_NAME = "点数"
const POINT_UNIT = "点数"

const EXPIRY_RE = /有效期至[:：]\s*(\d{4})[/\-.](\d{1,2})[/\-.](\d{1,2})/
const DECIMAL_RE = /^(?:\d+\.?\d*|\.\d+)$/

function finiteNonNegative(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : null
  }
  if (typeof value === "string") {
    const text = value.trim()
    if (!DECIMAL_RE.test(text)) return null
    const number = Number(text)
    return Number.isFinite(number) && number >= 0 ? number : null
  }
  return null
}

function firstFiniteNonNegative(...values) {
  for (const value of values) {
    const number = finiteNonNegative(value)
    if (number !== null) return number
  }
  return null
}

// usage 字段只接受有限非负数。布尔、数组、对象、负数和脏字符串一律视为缺失，
// 避免 Number(true) / Number([]) / Number("-5") 这类隐式转换污染计费统计。
export function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null

  const prompt = firstFiniteNonNegative(usage.prompt_tokens, usage.input_tokens)
  const completion = firstFiniteNonNegative(usage.completion_tokens, usage.output_tokens)
  let total = firstFiniteNonNegative(usage.total_tokens)
  if (total === null && prompt !== null && completion !== null) total = prompt + completion

  const out = {}
  if (prompt !== null) out.prompt_tokens = prompt
  if (completion !== null) out.completion_tokens = completion
  if (total !== null) out.total_tokens = total
  if (!Object.keys(out).length) return null

  const details = usage.prompt_tokens_details
  if (details && typeof details === "object" && !Array.isArray(details)) {
    const cached = finiteNonNegative(details.cached_tokens)
    if (cached !== null) out.prompt_tokens_details = { cached_tokens: cached }
  }
  const completionDetails = usage.completion_tokens_details
  if (completionDetails && typeof completionDetails === "object" && !Array.isArray(completionDetails)) {
    const reasoning = finiteNonNegative(completionDetails.reasoning_tokens)
    if (reasoning !== null) out.completion_tokens_details = { reasoning_tokens: reasoning }
  }
  return out
}

// 上游的 usage 常在前几帧不完整，后帧只补部分字段。逐字段合并，不能整块覆盖，
// 否则先到的 prompt_tokens 会被只有 completion_tokens 的尾帧抹掉。
export function mergeUsage(previous, next) {
  if (!previous) return next ?? null
  if (!next) return previous

  const merged = { ...previous }
  for (const key of ["prompt_tokens", "completion_tokens", "total_tokens"]) {
    if (next[key] !== null && next[key] !== undefined) merged[key] = next[key]
  }
  // total 是 prompt+completion 的派生值时，后到帧补全一侧后必须重算；
  // 否则会得到 prompt=8、completion=43、total=9 这类污染 usage.jsonl 的结果。
  if (
    next.total_tokens === null ||
    next.total_tokens === undefined
  ) {
    if (merged.prompt_tokens !== null && merged.prompt_tokens !== undefined &&
        merged.completion_tokens !== null && merged.completion_tokens !== undefined) {
      merged.total_tokens = merged.prompt_tokens + merged.completion_tokens
    }
  }
  if (
    next.prompt_tokens_details &&
    typeof next.prompt_tokens_details === "object" &&
    !Array.isArray(next.prompt_tokens_details)
  ) {
    merged.prompt_tokens_details = {
      ...(previous.prompt_tokens_details || {}),
      ...next.prompt_tokens_details,
    }
  }
  if (
    next.completion_tokens_details &&
    typeof next.completion_tokens_details === "object" &&
    !Array.isArray(next.completion_tokens_details)
  ) {
    merged.completion_tokens_details = {
      ...(previous.completion_tokens_details || {}),
      ...next.completion_tokens_details,
    }
  }
  return merged
}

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
