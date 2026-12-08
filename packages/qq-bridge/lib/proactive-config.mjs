import { isPlainObject, merge, numberOr } from './util.mjs'

/**
 * 主动开话题默认值（task-21 §B）。字段与任务书 YAML 一一对应。
 *
 * 多出来的 `checkIntervalMs` 是桥侧运维项：任务书只写"每 5 分钟检查一次"，
 * 做成可配是为了测试能注入更短的间隔（也可以直接调 `bridge.proactiveTick(now)`）。
 */
export const PROACTIVE_DEFAULTS = Object.freeze({
  enabled: true,
  silenceMin: 45, // 最近多久没人说话才算"冷场"
  minRecentMsgs: 20, // 过去 24h 有多少条才算"活跃群"（死群不主动）
  dailyCap: 2, // 每群每天最多主动几次
  quietHours: [23, 7], // 静默时段 [起, 止)：23:00–07:00 不主动
  checkIntervalMs: 5 * 60_000, // 多久检查一次
})

/** 主动开话题看多长的活跃窗口（24h）。 */
export const ACTIVITY_WINDOW_MS = 24 * 60 * 60_000

/** 主动开话题 prompt 的段头（与任务书 §B 的 `[主动]` 一致）。 */
export const PROACTIVE_PREFIX = '[主动]'

/**
 * 主动开场里**明确不许出现**的话（任务书 §B："不要问'有人吗''大家在吗'"）。
 * 这类话是"凑人气"，不是"人自己起个话头"，命中整句删；全删光就这一轮不发。
 */
export const PROACTIVE_BANNED_RE = /有人吗|有人在吗|大家在吗|都有人在吗|还有人在吗|在不在/

/**
 * 静默时段归一化：`[起, 止)` 两小时的本地时间，坏值回落默认 `[23, 7]`。
 * 支持跨零点（23 → 7）；两值相同视为"没有静默时段"。
 */
export function normalizeQuietHours(input) {
  const base = PROACTIVE_DEFAULTS.quietHours
  if (!Array.isArray(input) || input.length < 2) return [...base]
  const from = Number(input[0])
  const to = Number(input[1])
  if (!Number.isFinite(from) || !Number.isFinite(to)) return [...base]
  const wrap = (hour) => ((Math.round(hour) % 24) + 24) % 24
  return [wrap(from), wrap(to)]
}

/**
 * 这个整点是不是静默时段（本地时间，`[起, 止)`，支持跨零点）。
 *
 * 坏 hour（NaN/非数字）按**静默**处理：时钟都坏了就别让她半夜冒出来说话，
 * 这是 fail-closed 的一侧（宁可少主动一次）。
 *
 * @param {number} hour 0–23 的本地整点
 * @param {number[]} [quietHours]
 * @returns {boolean}
 */
export function isQuietHour(hour, quietHours = PROACTIVE_DEFAULTS.quietHours) {
  const [from, to] = normalizeQuietHours(quietHours)
  const h = Number(hour)
  if (!Number.isFinite(h)) return true
  const value = ((Math.round(h) % 24) + 24) % 24
  if (from === to) return false
  if (from < to) return value >= from && value < to
  return value >= from || value < to
}

/** 本地日期键（`YYYY-MM-DD`）：每日计数按**本地自然日**翻篇，不是 UTC。 */
export function localDayKey(ts = Date.now()) {
  const n = Number(ts)
  const d = new Date(Number.isFinite(n) ? n : 0)
  if (Number.isNaN(d.getTime())) return '1970-01-01'
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/**
 * 主动开话题配置归一化（缺项补默认、坏值回落，**永不抛错**）。
 * @param {object} [input]
 */
export function normalizeProactiveConfig(input = {}) {
  const base = PROACTIVE_DEFAULTS
  const merged = merge(base, isPlainObject(input) ? input : {})
  return {
    enabled: merged.enabled !== false,
    silenceMin: Math.max(1, numberOr(merged.silenceMin, base.silenceMin)),
    minRecentMsgs: Math.max(0, Math.round(numberOr(merged.minRecentMsgs, base.minRecentMsgs))),
    dailyCap: Math.max(0, Math.round(numberOr(merged.dailyCap, base.dailyCap))),
    quietHours: normalizeQuietHours(merged.quietHours),
    checkIntervalMs: Math.max(1_000, numberOr(merged.checkIntervalMs, base.checkIntervalMs)),
  }
}

/**
 * 主动开话题的触发判定（**纯函数**，任务书 §B 五条全满足才算）。
 *
 * @param {{
 *   config?: object, now?: number, lastActivityAt?: number, recentCount?: number,
 *   usedToday?: number, hour?: number, observing?: boolean,
 * }} [input]
 * @returns {{ok: boolean, reason: string, silenceMin?: number, recent?: number, used?: number, hour?: number}}
 *          reason ∈ disabled | observe_mode | no_history | not_silent_enough |
 *                   not_active_group | daily_cap | quiet_hours | ok
 */
export function shouldStartProactive(input = {}) {
  const config = normalizeProactiveConfig(input.config ?? input)
  if (!config.enabled) return { ok: false, reason: 'disabled' }
  if (input.observing === true) return { ok: false, reason: 'observe_mode' }

  const now = numberOr(input.now, 0)
  const lastActivityAt = numberOr(input.lastActivityAt, 0)
  if (!(lastActivityAt > 0)) return { ok: false, reason: 'no_history' }

  const silenceMs = Math.max(0, now - lastActivityAt)
  const silenceMin = Math.round(silenceMs / 60_000)
  if (silenceMs < config.silenceMin * 60_000) {
    return { ok: false, reason: 'not_silent_enough', silenceMin }
  }

  const recent = Math.max(0, Math.round(numberOr(input.recentCount, 0)))
  if (recent < config.minRecentMsgs) return { ok: false, reason: 'not_active_group', recent }

  const used = Math.max(0, Math.round(numberOr(input.usedToday, 0)))
  if (used >= config.dailyCap) return { ok: false, reason: 'daily_cap', used }

  const hour = Number.isFinite(Number(input.hour))
    ? ((Math.round(Number(input.hour)) % 24) + 24) % 24
    : new Date(now).getHours()
  if (isQuietHour(hour, config.quietHours)) return { ok: false, reason: 'quiet_hours', hour }

  return { ok: true, reason: 'ok', silenceMin, recent, used, hour }
}

/**
 * 主动开话题的 prompt 段（任务书 §B 的骨架；关键词/主体为空就少列一项，不写空括号）。
 *
 * @param {{silenceMin?: number, keywords?: string[], subjects?: string[]}} [input]
 * @returns {string}
 */
export function buildProactivePrompt(input = {}) {
  const silenceMin = Math.max(1, Math.round(numberOr(input.silenceMin, PROACTIVE_DEFAULTS.silenceMin)))
  const clean = (list, max) =>
    (Array.isArray(list) ? list : [])
      .map((item) => String(item ?? '').trim())
      .filter(Boolean)
      .slice(0, max)
  const keywords = clean(input.keywords, 3)
  const subjects = clean(input.subjects, 3)

  const picks = []
  if (keywords.length > 0) picks.push(`你们最近聊过的（${keywords.join('、')}）`)
  if (subjects.length > 0) picks.push(`和记忆有关的人或事（${subjects.join('、')}）`)
  picks.push('或者就是一句很自然的生活念头')

  return [
    `${PROACTIVE_PREFIX} 群里已经 ${silenceMin} 分钟没人说话了。你可以主动说一句。`,
    `可以从这些里挑一个：${picks.join('、')}。`,
    '要求：一句到两句，不要问"有人吗""大家在吗"，不要总结，不要说教。',
  ].join('\n')
}


