// 极简归一化情绪层：关系加权评价 + 情绪余味窗口 + 心情读数派生。
// 零随机数、零 12 宫格独立账本、零近义词抽签池。

import fs from 'node:fs'
import path from 'node:path'

export const TRACE_FILENAME = 'emotion-traces.json'
export const TRACE_MAX_COUNT = 5
export const TRACE_RENDER_MAX = 2
export const TRACE_TTL_MS = 6 * 3600 * 1000
export const TRACE_DECAY_TAU_MS = 5400 * 1000 // 1.5 小时特征衰减时间，6 小时后 e^-4 ≈ 0.018
export const TRACE_MIN_ACTIVE_STRENGTH = 0.03

const BASE_WEIGHT_BY_TIER = Object.freeze({
  owner: 1.35,
  close: 1.15,
  friend: 1.0,
  group: 0.85,
  stranger: 0.55,
  none: 0.55,
})

const REFERENCE_SCORE_BY_TIER = Object.freeze({
  owner: 0.75,
  close: 0.75,
  friend: 0.5,
  group: 0.35,
  stranger: 0.15,
  none: 0.15,
})

const MOOD_BANDS = Object.freeze([
  { id: 'calm', max: 0.4, factor: 1 },
  { id: 'low', max: 0.7, factor: 0.75 },
  { id: 'bad', max: 0.9, factor: 0.45 },
  { id: 'bottom', max: 1.0, factor: 0.35 },
])

function finiteOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min
  if (value < min) return min
  if (value > max) return max
  return value
}

function clamp01(value) {
  return clamp(finiteOr(value, 0), 0, 1)
}

function inferTierFromScore(score) {
  const s = clamp01(score)
  if (s >= 0.75) return 'close'
  if (s >= 0.5) return 'friend'
  if (s >= 0.25) return 'group'
  return 'stranger'
}

/**
 * 把关系映射为情绪权重：
 * owner≈1.35、close≈1.15、friend≈1.00、group≈0.85、stranger/none≈0.55，支持 score 连续微调。
 */
export function relationWeightFor({ tier, isOwner = false, score } = {}) {
  let resolvedTier = 'stranger'
  if (isOwner) {
    resolvedTier = 'owner'
  } else if (typeof tier === 'string' && tier.trim()) {
    const t = tier.trim().toLowerCase()
    resolvedTier = Object.prototype.hasOwnProperty.call(BASE_WEIGHT_BY_TIER, t) ? t : 'stranger'
  } else if (Number.isFinite(Number(score))) {
    resolvedTier = inferTierFromScore(Number(score))
  }

  const base = BASE_WEIGHT_BY_TIER[resolvedTier] ?? BASE_WEIGHT_BY_TIER.stranger
  if (!Number.isFinite(Number(score))) {
    return base
  }

  const s = clamp01(Number(score))
  const ref = REFERENCE_SCORE_BY_TIER[resolvedTier] ?? 0.35
  const delta = clamp((s - ref) * 0.2, -0.1, 0.1)
  return Number(clamp(base + delta, 0.4, 1.5).toFixed(4))
}

/**
 * 将交互评价与关系权重归一化为送进 xiaocong-state 的标准事件，保留 meta 供余味记录。
 */
export function evaluateInteraction({
  type = 'spoken_to',
  goalEffect = 0,
  control = 0.5,
  intensity = 0.5,
  relationWeight = 1,
  actor = '',
  reason = '',
  tone = '',
  at,
  place,
  doing,
} = {}) {
  const rawType = typeof type === 'string' && type.trim() ? type.trim() : 'spoken_to'
  const rawGoal = clamp(finiteOr(goalEffect, 0), -1, 1)
  const rawControl = clamp01(finiteOr(control, 0.5))
  const rawIntensity = clamp01(finiteOr(intensity, 0.5))
  const weight = clamp(finiteOr(relationWeight, 1), 0.2, 2.0)

  const weightedIntensity = clamp01(rawIntensity * weight)
  const weightedGoal = clamp(rawGoal * weight, -1, 1)

  // xiaocong-state 中 spoken_to 自带 base.P = +0.06；只要是负向评价，统一走负向内核事件类型，避免基底跳变。
  let effectiveType = rawType
  if (rawType === 'spoken_to' && rawGoal < 0) {
    effectiveType = rawControl < 0.45 ? 'action_failure' : 'interrupted'
  }

  const event = {
    type: effectiveType,
    goalEffect: Number(weightedGoal.toFixed(4)),
    control: Number(rawControl.toFixed(4)),
    intensity: Number(weightedIntensity.toFixed(4)),
    meta: {
      rawType,
      actor: typeof actor === 'string' ? actor.trim() : '',
      reason: typeof reason === 'string' ? reason.trim() : '',
      tone: typeof tone === 'string' ? tone.trim() : '',
      relationWeight: Number(weight.toFixed(4)),
      goalEffect: Number(rawGoal.toFixed(4)),
      control: Number(rawControl.toFixed(4)),
      intensity: Number(rawIntensity.toFixed(4)),
    },
  }

  if (at !== undefined) event.at = at
  if (typeof place === 'string') event.place = place
  if (typeof doing === 'string' || doing === null) event.doing = doing

  return event
}

/**
 * 从状态 P ∈ [-1, 1] 导出桥接兼容的归一化心情视图：
 * moodScore ∈ [0, 1]（0 = 平静/好，1 = 极差），兼容 calm / low / bad / bottom 四档乘数。
 */
export function deriveMoodView(state) {
  const p = clamp(finiteOr(state?.P, 0), -1, 1)
  const moodScore = p >= 0
    ? clamp01(0.2 * (1 - p))
    : clamp01(0.2 + (-p) * 0.8)
  const rounded = Number(moodScore.toFixed(4))

  let matched = MOOD_BANDS[MOOD_BANDS.length - 1]
  for (const band of MOOD_BANDS) {
    if (rounded <= band.max) {
      matched = band
      break
    }
  }

  return {
    moodScore: rounded,
    moodBand: matched.id,
    factor: matched.factor,
  }
}

/**
 * 计算单条余味在 now 时刻的当前活跃强度；超 6 小时或过弱返回 0（自动淡出）。
 */
export function traceActiveStrength(trace, now) {
  if (!trace || typeof trace !== 'object') return 0
  const at = Number(trace.at)
  const nowMs = Number(now)
  if (!Number.isFinite(at) || !Number.isFinite(nowMs)) return 0

  const elapsedMs = nowMs - at
  if (elapsedMs < 0 || elapsedMs >= TRACE_TTL_MS) return 0

  const baseStrength = clamp01(finiteOr(trace.strength, 0))
  if (baseStrength <= 0) return 0

  const decayed = baseStrength * Math.exp(-elapsedMs / TRACE_DECAY_TAU_MS)
  return decayed >= TRACE_MIN_ACTIVE_STRENGTH ? decayed : 0
}

/**
 * 过滤并按时间倒序返回最近 limit 条未淡出的活跃余味。
 */
export function filterActiveTraces(traces, now, limit = TRACE_RENDER_MAX) {
  if (!Array.isArray(traces) || traces.length === 0) return []
  const nowMs = Number(now)
  if (!Number.isFinite(nowMs)) return []

  const active = []
  for (const item of traces) {
    const activeStrength = traceActiveStrength(item, nowMs)
    if (activeStrength > 0) {
      active.push({
        ...item,
        activeStrength: Number(activeStrength.toFixed(4)),
      })
    }
  }

  active.sort((a, b) => Number(b.at) - Number(a.at))
  return active.slice(0, Math.max(0, Math.trunc(limit)))
}

export function tracesFilePath(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    throw new TypeError('stateDir 必须是非空路径字符串')
  }
  return path.join(path.resolve(stateDir), TRACE_FILENAME)
}

export function readEmotionTraces(stateDir) {
  const filePath = tracesFilePath(stateDir)
  if (!fs.existsSync(filePath)) return []
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim()
    if (!raw) return []
    const parsed = JSON.parse(raw)
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.traces) ? parsed.traces : []
    return list.filter((t) => t && typeof t === 'object' && Number.isFinite(Number(t.at)))
  } catch {
    return []
  }
}

function writeAtomicUtf8(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}`
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeFileSync(fd, text, 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, filePath)
}

export function writeEmotionTraces(stateDir, traces) {
  const filePath = tracesFilePath(stateDir)
  const payload = `${JSON.stringify({ version: 1, traces }, null, 2)}\n`
  writeAtomicUtf8(filePath, payload)
  return filePath
}

/**
 * 追加一条新的情绪余味，自动裁剪过期/过弱项并只保留最近 TRACE_MAX_COUNT(5) 条。
 */
export function appendEmotionTrace(stateDir, entry, now) {
  const nowMs = Number(now ?? entry?.at)
  const existing = readEmotionTraces(stateDir)
  const alive = existing.filter((t) => traceActiveStrength(t, nowMs) > 0)

  const deltaP = finiteOr(entry?.deltaP, 0)
  const deltaA = finiteOr(entry?.deltaA, 0)
  const deltaD = finiteOr(entry?.deltaD, 0)
  const computedStrength = clamp01(
    finiteOr(entry?.strength, Math.hypot(deltaP, deltaA * 0.5, deltaD * 0.5) * 4),
  )

  const record = {
    at: Number.isFinite(Number(entry?.at)) ? Number(entry.at) : nowMs,
    actor: typeof entry?.actor === 'string' ? entry.actor.trim() : '',
    reason: typeof entry?.reason === 'string' ? entry.reason.trim() : '',
    tone: typeof entry?.tone === 'string' ? entry.tone.trim() : '',
    relationWeight: Number(finiteOr(entry?.relationWeight, 1).toFixed(4)),
    deltaP: Number(deltaP.toFixed(4)),
    deltaA: Number(deltaA.toFixed(4)),
    deltaD: Number(deltaD.toFixed(4)),
    strength: Number(computedStrength.toFixed(4)),
  }

  // 仅当有明显情绪波动或明确事由时才记入余味窗口
  const nextList = (record.strength >= TRACE_MIN_ACTIVE_STRENGTH || record.reason)
    ? [...alive, record]
    : alive

  nextList.sort((a, b) => Number(b.at) - Number(a.at))
  const trimmed = nextList.slice(0, TRACE_MAX_COUNT)
  writeEmotionTraces(stateDir, trimmed)
  return trimmed
}
