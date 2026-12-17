import { CODES, upstreamError } from "./errors.mjs"

export const SSE_CARRY_LIMIT = 1024 * 1024

export const normalizeBreaks = (text) =>
  String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n")

const stripBom = (text) => (text.startsWith("\uFEFF") ? text.slice(1) : text)

function parseFrameBlock(raw, baseId = null) {
  const frames = []
  let id = baseId
  let dataLines = []

  const flush = () => {
    if (!dataLines.length) return
    const data = dataLines.join("\n")
    dataLines = []
    if (!data.trim()) return

    let json = null
    let parseError = null
    if (data.trim() !== "[DONE]") {
      try {
        json = JSON.parse(data)
      } catch (error) {
        parseError = String(error?.message ?? error)
      }
    }
    frames.push({ id, data, json, parseError })
  }

  for (const line of stripBom(raw).split("\n")) {
    if (!line) continue
    if (line.startsWith(":")) continue

    const colon = line.indexOf(":")
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? "" : line.slice(colon + 1)
    if (value.startsWith(" ")) value = value.slice(1)

    if (field === "data") {
      dataLines.push(value)
      continue
    }
    if (field === "id") {
      const n = Number(value.trim())
      if (Number.isFinite(n)) id = n
      continue
    }
    // event/retry and unknown fields belong to the same event; dispatch happens
    // only on the blank line handled by parseSseChunk/takeFrames.
  }

  flush()
  return frames
}

export function parseSseChunk(text) {
  const frames = []
  const normalized = stripBom(normalizeBreaks(text))
  for (const raw of normalized.split("\n\n")) {
    if (!raw.trim()) continue
    frames.push(...parseFrameBlock(raw))
  }
  return frames
}

export function takeFrames(buffer) {
  const frames = []
  let rest = stripBom(normalizeBreaks(buffer))
  let at = rest.indexOf("\n\n")
  while (at >= 0) {
    const raw = rest.slice(0, at)
    rest = rest.slice(at + 2)
    if (raw.trim()) frames.push(...parseFrameBlock(raw))
    at = rest.indexOf("\n\n")
  }
  return { frames, rest }
}

export function assertCarryBound(buffer) {
  if (String(buffer ?? "").length <= SSE_CARRY_LIMIT) return
  throw upstreamError("上游 SSE 事件超过 1MiB 仍未结束（已中止，避免无限缓冲）", 502, {
    code: CODES.upstreamError,
  })
}

export function malformedFrameError(frame) {
  const detail = String(frame?.parseError ?? "").trim()
  return upstreamError(
    `小艺Work 上游返回了无法解析的 SSE 数据${detail ? `：${detail}` : ""}`,
    502,
    { code: CODES.upstreamError },
  )
}
