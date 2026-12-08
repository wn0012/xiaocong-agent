// xiaocong-state —— 小丛状态层的纯内核（S1a）。
// 只做：数值状态模型 + 时间演化 + 事件注入 + 事件缓冲合并 + 事件日志/快照恢复 + 时钟防护。
// 不做：心跳进程、IPC、渲染成人话、行动判定、念头/惦记（这些在后续 S1b/其他模块）。
//
// 分层：
//   纯内核（零 IO、零时钟）：model / circadian / evolve / inject / merge
//   持久化边界（唯一碰文件）：store
//
// 判据来源：总体设计稿 §2.1/§2.2/§2.3/§6；实现决策记录 D2/D4/D5/D8/D10/D11；
//           差距审计 P4-01/P4-02（推翻了字符串 state + 假心跳，保留原子写/last-good/WAL）。

export {
  STATE_SCHEMA,
  HOUR_MS,
  TZ_OFFSET_MINUTES,
  TZ_OFFSET_MS,
  MAX_TICK_MS,
  MAX_STEP,
  MAX_STEP_WINDOW_MS,
  MAX_STEP_PER_HOUR,
  MAX_STEP_CEILING,
  maxStepFor,
  MAX_IMPULSE,
  BASELINE,
  TAU_SECONDS,
  DEFAULT_STATE,
  NUMERIC_KEYS,
  clamp,
  clamp01,
  clampP,
  assertTime,
  normalizeState,
  createInitialState,
  snapshotOf,
  normalizeAnchor,
  project,
} from './lib/model.mjs'

export {
  localHour,
  localHourFraction,
  isNightHour,
  fatigueTarget,
  energyTarget,
  hourSegments,
  describeLocalTime,
} from './lib/circadian.mjs'

export { decayToward, limitChange, evolve, evolveState, EVOLVED_KEYS } from './lib/evolve.mjs'

export { EVENT_TYPES, BASE_IMPULSE, GOAL_WEIGHT_P, CONTROL_WEIGHT_D, impulseOf, inject, injectState } from './lib/inject.mjs'

export { merge, recover } from './lib/merge.mjs'

export {
  SNAPSHOT_SCHEMA,
  pathsFor,
  appendEvents,
  readEvents,
  loadSnapshot,
  writeSnapshot,
  recordWarnings,
  materialize,
  commit,
  readSnapshot,
} from './lib/store.mjs'
