// 时间演化：evolve(state, toTime) —— 纯函数。
//
// 判据：
//   总纲 §2.1「停机后数值必须对齐真实时间」「时钟倒流按 0 处理并记一条告警」
//   总纲 §2.3「随时间回落/累积，昼夜节律影响，每 tick 限幅」
//   实现决策 D2「解析解一次算到 now；这次跃迁允许超过常规平滑限幅」
//   实现决策 D4「状态演化写成纯函数，fake clock 回放」
//
// 三件事，只有三件：
//   ① 每维按自己的时间常数回落/累积（闭式解，不是数值积分）；
//   ② 疲劳/精力按本地整点切段，吃昼夜节律的目标值（见 circadian.mjs）；
//   ③ 常规 tick（跨度 ≤ 30 分钟）按**时间归一化**的速率限幅：单次调用允许的
//      单维变化 ≤ min(1.0, 0.6/小时 × 本次时长)（S1a 补丁 M2）；对齐（align: true）不限幅。
//
// 长跨度（elapsedMs > MAX_TICK_MS）且没传 align 时**抛错**（S1a 补丁 M3）：
// 静默按 tick 限幅会得到"停机 12 小时只动 0.15"这种荒谬结果，必须强迫调用方
// 显式选择对齐（merge/commit/materialize 通路本来就是对齐的，不受影响）。
//
// 不读时钟、不读文件、不发消息；时间只从参数进来。

import {
  BASELINE,
  MAX_TICK_MS,
  NUMERIC_KEYS,
  TAU_SECONDS,
  assertTime,
  clamp01,
  clampP,
  maxStepFor,
  normalizeState,
} from './model.mjs'
import { energyTarget, fatigueTarget, hourSegments, localHour } from './circadian.mjs'

/** 指数回落闭式解：x(dt) = target + (x0 - target) * e^(-dt/τ)。 */
export function decayToward(x, target, tauSeconds, dtSeconds) {
  if (dtSeconds <= 0) return x
  const next = target + (x - target) * Math.exp(-dtSeconds / tauSeconds)
  // L1：指数趋近永远到不了 target，93 天后 P 会落进次正规数（1.976e-323）。
  // 距目标 < 1e-9 直接归位，避免下游 Math.log / === 0 之类的判断出怪。
  return Math.abs(next - target) < 1e-9 ? target : next
}

/**
 * 单维限幅：把本次变化截到预算上（预算由 maxStepFor(本次时长) 给）。
 * 导出是为了能被单测直接钉住——按时间归一化后，自然衰减本身永远到不了限幅，
 * 只有直接对限幅器下测才能证明"限幅仍然有效，不是 pass-through"。
 */
export function limitChange(from, to, budget, key, clamped) {
  const delta = to - from
  const limit = Math.max(0, Number(budget) || 0)
  if (Math.abs(delta) > limit + 1e-12) {
    clamped.push(key)
    return from + Math.sign(delta) * limit
  }
  return to
}

/**
 * 把状态从 state.lastTickAt 演化到 toTime。
 *
 * @param {object} state 状态（归一化由本函数做，不改传入对象）
 * @param {number} toTime 目标真实毫秒时间戳（由调用方给，绝不读钟）
 * @param {{align?: boolean}} [options]
 *        align: true —— 停机对齐/长跨度（D2）：跳过速率限幅，允许大幅一次到位
 *        默认 false —— 常规 tick：单维变化 ≤ min(1.0, 0.6/小时 × 时长)
 *        默认 false 且 elapsedMs > MAX_TICK_MS 时**抛错**（code='LONG_GAP_REQUIRES_ALIGN'）
 * @returns {{state: object, warnings: Array, clamped: string[], aligned: boolean, elapsedMs: number}}
 *          warnings 里 CLOCK_BACKWARDS = 倒流告警；LONG_GAP_LIMITED = 对齐通路跳过了限幅。
 */
export function evolve(state, toTime, options = {}) {
  if (!state || typeof state !== 'object' || !Number.isFinite(Number(state.lastTickAt))) {
    throw new TypeError('evolve 需要 state.lastTickAt（先用 createInitialState 把状态锚在一个真实时刻上）')
  }
  const s = normalizeState(state)
  const to = assertTime(toTime, 'toTime')
  const from = s.lastTickAt
  const warnings = []
  const clamped = []

  // 时钟防护：校时/回拨。按 0 处理（不产生负演化），并记一条告警。
  if (to < from) {
    warnings.push({
      code: 'CLOCK_BACKWARDS',
      message: '目标时刻早于 lastTickAt（校时/回拨），按 0 处理，不倒退计算',
      lastTickAt: from,
      toTime: to,
      skewMs: from - to,
    })
    return { state: s, warnings, clamped, aligned: false, elapsedMs: 0 }
  }

  if (to === from) {
    return { state: { ...s, lastTickAt: to }, warnings, clamped, aligned: false, elapsedMs: 0 }
  }

  const elapsedMs = to - from
  const align = options.align === true
  if (!align && elapsedMs > MAX_TICK_MS) {
    // S1a 补丁 M3：长跨度不再"只告警然后慢爬"。强迫调用方显式选择对齐：
    // 停机恢复走 merge/commit/materialize（它们本来就会按 D2 对齐），
    // 若确实要按 tick 限幅跨越长 gap，也得自己写清楚 align:false 的语义——目前不允许。
    const error = new RangeError(
      `evolve 拒绝在未对齐的情况下跨越 ${Math.round(elapsedMs / 60_000)} 分钟` +
        `（常规采样上限 ${MAX_TICK_MS / 60_000} 分钟）：长跨度必须显式传 { align: true }` +
        `（merge/commit/materialize 通路已自动对齐）`,
    )
    error.code = 'LONG_GAP_REQUIRES_ALIGN'
    error.elapsedMs = elapsedMs
    error.maxTickMs = MAX_TICK_MS
    throw error
  }
  if (align && elapsedMs > MAX_TICK_MS) {
    // 对齐通路保留这个告警语义：表示"这一次跳过了速率限幅"（不是错误）。
    warnings.push({
      code: 'LONG_GAP_LIMITED',
      message: `跨度超过常规采样上限（${MAX_TICK_MS / 60_000} 分钟），按对齐通路演化：本次跳过速率限幅`,
      elapsedMs,
      aligned: true,
    })
  }
  // 时间归一化的限幅预算：0.6/小时 × 本次时长，上限 1.0（见 model.mjs M2 注）。
  const stepBudget = maxStepFor(elapsedMs)

  let P = s.P
  let A = s.A
  let D = s.D
  let fatigue = s.fatigue
  let energy = s.energy

  const fatigueTau = s.asleep ? TAU_SECONDS.fatigueAsleep : TAU_SECONDS.fatigueAwake
  const energyTau = s.asleep ? TAU_SECONDS.energyAsleep : TAU_SECONDS.energyAwake

  // 按本地整点切段，逐段闭式推进。段边界固定，所以「一次算」与「分 tick 算」等价。
  for (const [segStart, segEnd] of hourSegments(from, to)) {
    const dt = (segEnd - segStart) / 1000
    if (dt <= 0) continue
    const hour = localHour(segStart)
    P = decayToward(P, BASELINE.P, TAU_SECONDS.P, dt)
    A = decayToward(A, BASELINE.A, TAU_SECONDS.A, dt)
    D = decayToward(D, BASELINE.D, TAU_SECONDS.D, dt)
    fatigue = decayToward(fatigue, fatigueTarget(hour, s.asleep), fatigueTau, dt)
    energy = decayToward(energy, energyTarget(hour, s.asleep), energyTau, dt)
  }

  if (!align) {
    P = limitChange(s.P, P, stepBudget, 'P', clamped)
    A = limitChange(s.A, A, stepBudget, 'A', clamped)
    D = limitChange(s.D, D, stepBudget, 'D', clamped)
    fatigue = limitChange(s.fatigue, fatigue, stepBudget, 'fatigue', clamped)
    energy = limitChange(s.energy, energy, stepBudget, 'energy', clamped)
  }

  const next = {
    ...s,
    P: clampP(P),
    A: clamp01(A),
    D: clamp01(D),
    fatigue: clamp01(fatigue),
    energy: clamp01(energy),
    lastTickAt: to,
  }
  return { state: next, warnings, clamped, aligned: align, elapsedMs }
}

/** 便捷包装：只要状态，不要 meta（丢掉告警的调用点应该自己知道代价）。 */
export function evolveState(state, toTime, options = {}) {
  return evolve(state, toTime, options).state
}

// 显式暴露给测试/回放用，确认没有维度被漏掉。
export const EVOLVED_KEYS = NUMERIC_KEYS
