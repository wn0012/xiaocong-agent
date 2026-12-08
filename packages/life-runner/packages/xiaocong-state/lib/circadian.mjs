// 昼夜节律：疲劳累积目标 / 精力恢复目标 / 本地小时切段。
// 纯函数：输入毫秒时间戳，输出节律参数；不读时钟、不读文件。
//
// 判据：总纲 §2.3「昼夜节律影响」（疲劳按时段累积、精力按睡眠段恢复）
//       实现决策 D2「昼夜疲劳按时段积分」、D8「内在节律与身体状态推进状态」
//
// 做法：把时间轴切成「本地整点」段，每段内目标值与时间常数都是常量，
// 用闭式解逐段推进。这样：
//   ① 一次算 12 小时 = 48 次 15 分钟 tick 的结果（同一段、同样的闭式解，结果一致）；
//   ② 成本是 O(小时数) 而不是 O(tick 数)，停机对齐不会卡住；
//   ③ 不是数值积分，没有步长误差。

import { HOUR_MS, TZ_OFFSET_MS, TZ_OFFSET_MINUTES } from './model.mjs'

/** 本地时间的小时（0–23）。纯算术，不依赖宿主时区。 */
export function localHour(ms) {
  const shifted = ms + TZ_OFFSET_MS
  return Math.floor((((shifted % (24 * HOUR_MS)) + 24 * HOUR_MS) % (24 * HOUR_MS)) / HOUR_MS)
}

/** 本地时间的小时内比例（0–1），给需要连续曲线的地方留口子。 */
export function localHourFraction(ms) {
  const shifted = ms + TZ_OFFSET_MS
  const within = ((shifted % HOUR_MS) + HOUR_MS) % HOUR_MS
  return within / HOUR_MS
}

/** 夜间/白天判定（仅用于节律曲线，不用于开关睡眠——睡没睡以状态里的 asleep 为准）。 */
export function isNightHour(hour) {
  return hour < 7 || hour >= 23
}

/**
 * 清醒时的疲劳目标值：
 *   07:00 → 0.15（刚醒，很精神）
 *   23:00 → 0.90（该困了）
 *   23:00–07:00 仍醒着 → 0.90（熬夜就是累）
 */
export function fatigueTarget(hour, asleep = false) {
  if (asleep) return 0.08
  if (hour >= 7 && hour < 23) return 0.15 + (0.75 * (hour - 7)) / 16
  return 0.9
}

/**
 * 精力目标值（与疲劳互补，但时间常数不同）：
 *   07:00 → 0.90；23:00 → 0.35；夜间仍醒着 → 0.30；
 *   睡着 → 1.00（睡眠在恢复精力）。
 */
export function energyTarget(hour, asleep = false) {
  if (asleep) return 1.0
  if (hour >= 7 && hour < 23) return 0.9 - (0.55 * (hour - 7)) / 16
  return 0.3
}

/**
 * 把 [fromMs, toMs) 切成若干「同一本地小时」的段，返回 [[start, end], ...]。
 * 段边界固定在本地整点，所以一次算与分 tick 算走的是同一组段。
 */
export function hourSegments(fromMs, toMs) {
  const segments = []
  let t = fromMs
  let guard = 0
  while (t < toMs) {
    if (++guard > 24 * 400) {
      // 超过约 400 天：不支持（真需要这么长应先滚动日志/重锚）。
      throw new RangeError('演化跨度超过 400 天，请先滚动日志并重锚')
    }
    const shifted = t + TZ_OFFSET_MS
    const next = (Math.floor(shifted / HOUR_MS) + 1) * HOUR_MS - TZ_OFFSET_MS
    const end = Math.min(toMs, next)
    if (end <= t) break
    segments.push([t, end])
    t = end
  }
  return segments
}

/** 当前时刻的本地时间描述（给日志/回放摘要用，纯函数）。 */
export function describeLocalTime(ms) {
  const shifted = ms + TZ_OFFSET_MS
  const day = Math.floor(shifted / (24 * HOUR_MS))
  const hour = localHour(ms)
  const minute = Math.floor(localHourFraction(ms) * 60)
  const hh = String(hour).padStart(2, '0')
  const mm = String(minute).padStart(2, '0')
  return { day, hour, minute, hhmm: `${hh}:${mm}`, tzOffsetMinutes: TZ_OFFSET_MINUTES }
}
