// 事件注入：inject(state, event) —— 纯函数。
//
// 判据：
//   总纲 §2.2「外部事件也改状态」、§2.3「由事件注入」
//   总纲 §6 / 实现决策 D8「事件 = 注入冲量，不制造时间」
//   施工图 M1/M2「事件带『对目标的促进/阻碍』语义 → 转成 PAD 冲量（不按事件类型硬编码）」
//
// 语义：事件本身只描述「发生了什么 + 对目标促进还是阻碍 + 强度 + 我能不能控制」，
// 冲量由本模块的规则翻译。所以同一类事件可以因为 goalEffect / control 不同
// 产生不同方向的情绪——不是"消息 +1、吵架 -1"的硬编码。
//
// 不读时钟、不读文件、不发消息、不用随机数。

import {
  MAX_IMPULSE,
  clamp,
  clamp01,
  clampP,
  normalizeState,
} from './model.mjs'

// 最少支持的四类事件（施工图 M1）；后两类用于睡眠段（D2/D8）。
export const EVENT_TYPES = Object.freeze([
  'spoken_to', // 被说话
  'interrupted', // 被打断
  'action_success', // 行动成功
  'action_failure', // 行动失败
  'sleep_start', // 入睡（把 asleep 置真；不制造时间）
  'wake', // 醒来（把 asleep 置假）
])

// 每类事件的基底冲量（不含目标语义的调制）。数量级 ≤ MAX_IMPULSE，方便叠加。
export const BASE_IMPULSE = Object.freeze({
  spoken_to: { P: 0.06, A: 0.1, D: 0.04 },
  interrupted: { P: -0.1, A: 0.12, D: -0.1 },
  action_success: { P: 0.1, A: 0.06, D: 0.1 },
  action_failure: { P: -0.08, A: 0.04, D: -0.1 },
  sleep_start: { P: 0.02, A: -0.06, D: 0 },
  wake: { P: 0.02, A: 0.08, D: 0.02 },
})

// 目标语义的权重：促进目标 → 愉悦升；阻碍目标 → 愉悦降。
export const GOAL_WEIGHT_P = 0.12
// 控制感权重：能控制 → 支配升；控制不了 → 支配降。
export const CONTROL_WEIGHT_D = 0.1

const finiteOr = (value, fallback) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

const clampImpulse = (x) => clamp(x, -MAX_IMPULSE, MAX_IMPULSE)

/** 事件 → 原始冲量（未夹取）。导出便于单测与审计。 */
export function impulseOf(event = {}) {
  const type = event.type
  const base = BASE_IMPULSE[type]
  if (!base) return null
  const intensity = clamp01(finiteOr(event.intensity, 1))
  const goalEffect = clamp(finiteOr(event.goalEffect, 0), -1, 1)
  const control = clamp01(finiteOr(event.control, 0.5))
  return {
    P: clampImpulse((base.P + GOAL_WEIGHT_P * goalEffect) * intensity),
    A: clampImpulse(base.A * intensity),
    D: clampImpulse((base.D + CONTROL_WEIGHT_D * (control - 0.5) * 2) * intensity),
  }
}

/**
 * 把一条事件注入状态。
 *
 * @param {object} state 状态（不改传入对象）
 * @param {object} event {type, at, goalEffect?, intensity?, control?, target?, place?, doing?}
 * @returns {{state: object, warnings: Array, applied: boolean, impulse: object|null}}
 */
export function inject(state, event) {
  const s = normalizeState(state)
  const warnings = []
  if (!event || typeof event !== 'object') {
    warnings.push({ code: 'BAD_EVENT', message: '事件不是对象，已忽略' })
    return { state: s, warnings, applied: false, impulse: null }
  }
  const type = event.type
  const impulse = impulseOf(event)
  if (!impulse) {
    warnings.push({
      code: 'UNKNOWN_EVENT',
      message: `不认识的事件类型 ${JSON.stringify(type)}，已忽略（不改状态）`,
      type,
    })
    return { state: s, warnings, applied: false, impulse: null }
  }

  const next = {
    ...s,
    P: clampP(s.P + impulse.P),
    A: clamp01(s.A + impulse.A),
    D: clamp01(s.D + impulse.D),
  }

  // 睡眠开关：事件只翻标志，时间仍然交给真实时钟（不制造时间）。
  if (type === 'sleep_start') next.asleep = true
  if (type === 'wake') next.asleep = false

  // 处境由事件透传（S1 只负责存，不负责推进；推进是行动系统的事）。
  if (typeof event.place === 'string') next.place = event.place
  if (typeof event.doing === 'string' || event.doing === null) next.doing = event.doing

  return { state: next, warnings, applied: true, impulse }
}

/** 便捷包装：只要状态。 */
export function injectState(state, event) {
  return inject(state, event).state
}
