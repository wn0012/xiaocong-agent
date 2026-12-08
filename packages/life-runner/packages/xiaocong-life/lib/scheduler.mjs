// 连续心跳调度曲线（纯函数，无阈值开关、防自我共振、单次变动限幅）。

import { HOUR_MS, clamp } from '../../xiaocong-state/index.js'

export const MIN_INTERVAL_MS = 5 * 60_000
export const MAX_INTERVAL_MS = 30 * 60_000
export const BASE_INTERVAL_MS = 15 * 60_000
export const SLEEP_INTERVAL_MS = 30 * 60_000
export const MAX_INTERVAL_DELTA_MS = 5 * 60_000

// 半衰速率常数：当 ratePerHour = 0.6/h（中等变化）时，rawInterval ≈ 15 分钟。
const RATE_FOR_BASE = 0.6
const HALF_RATE = RATE_FOR_BASE / ((MAX_INTERVAL_MS - BASE_INTERVAL_MS) / (BASE_INTERVAL_MS - MIN_INTERVAL_MS))

/**
 * 计算单位时间（每小时）的综合状态变化速率。
 * 严禁使用未除以时间的单次 tick 变化量，防止“间隔越长变化越多 -> 间隔变短”或自我共振。
 * elapsedMs <= 0 返回 0。
 */
export function computeChangeRatePerHour(prevState, nextState, elapsedMs) {
  const dt = Number(elapsedMs)
  if (!prevState || !nextState || !Number.isFinite(dt) || dt <= 0) {
    return 0
  }
  const hours = dt / HOUR_MS
  if (hours <= 0) return 0

  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
  // P 区间为 [-1, 1]（跨度 2），其余四维为 [0, 1]（跨度 1），统一归一化到单位尺度。
  const dP = (num(nextState.P) - num(prevState.P)) / 2
  const dA = num(nextState.A) - num(prevState.A)
  const dD = num(nextState.D) - num(prevState.D)
  const dFatigue = num(nextState.fatigue) - num(prevState.fatigue)
  const dEnergy = num(nextState.energy) - num(prevState.energy)
  const sleepFlip = Boolean(prevState.asleep) !== Boolean(nextState.asleep) ? 0.25 : 0

  const magnitude = Math.sqrt(dP * dP + dA * dA + dD * dD + dFatigue * dFatigue + dEnergy * dEnergy + sleepFlip * sleepFlip)
  return magnitude / hours
}

/**
 * 连续单调递减有界心跳曲线：
 * - 睡着固定返回 SLEEP_INTERVAL_MS（30min）
 * - 清醒时无阈值开关：平静 rate=0 -> 30min；中等变化 (~0.6/h) -> 15min；剧烈变化 -> 逼近 5min
 * - 始终落在 [MIN_INTERVAL_MS, MAX_INTERVAL_MS]
 */
export function rawIntervalForRate(ratePerHour, asleep = false) {
  if (asleep) return SLEEP_INTERVAL_MS
  const r = Number(ratePerHour)
  if (!Number.isFinite(r) || r <= 0) return MAX_INTERVAL_MS
  const span = MAX_INTERVAL_MS - MIN_INTERVAL_MS
  const raw = MIN_INTERVAL_MS + span / (1 + r / HALF_RATE)
  return clamp(Math.round(raw), MIN_INTERVAL_MS, MAX_INTERVAL_MS)
}

/**
 * 计算下一次心跳间隔：对间隔本身做平滑限幅（单次变动 <= MAX_INTERVAL_DELTA_MS），
 * 再 clamp 到 [MIN_INTERVAL_MS, MAX_INTERVAL_MS]。
 */
export function nextIntervalMs({ prevState, nextState, elapsedMs, prevIntervalMs } = {}) {
  const rate = computeChangeRatePerHour(prevState, nextState, elapsedMs)
  const raw = rawIntervalForRate(rate, Boolean(nextState?.asleep))

  const prev = Number(prevIntervalMs)
  if (!Number.isFinite(prev) || prev <= 0) {
    return clamp(Math.round(raw), MIN_INTERVAL_MS, MAX_INTERVAL_MS)
  }

  const clampedPrev = clamp(prev, MIN_INTERVAL_MS, MAX_INTERVAL_MS)
  const delta = clamp(raw - clampedPrev, -MAX_INTERVAL_DELTA_MS, MAX_INTERVAL_DELTA_MS)
  return clamp(Math.round(clampedPrev + delta), MIN_INTERVAL_MS, MAX_INTERVAL_MS)
}
