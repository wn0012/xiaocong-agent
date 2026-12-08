// 状态模型：数值字段、边界、基线、默认值、归一化、锚点。
// 纯模块：不读时钟、不读文件、不发消息、不用随机数。所有时间都由参数传入。
//
// 判据：
//   总纲 §2.3（PAD + 困 + 精力 + 处境；平滑/回落/昼夜/事件注入）
//   总纲 §2.1（状态对齐真实时间；倒流按 0 处理）
//   实现决策 D2（一次算到 now；对齐允许超限幅；倒流按 0 并告警）
//   实现决策 D5（唯一写者：本包不写，store 才是唯一写者）/ D10（锚点 + 已合并序号）
//
// 状态（一把尺子）：
//   P ∈ [-1,1]  愉悦
//   A ∈ [0,1]   唤醒
//   D ∈ [0,1]   支配
//   fatigue ∈ [0,1]  困
//   energy ∈ [0,1]   精力
//   place / doing    处境（字符串，本层不推进）
//   asleep           睡没睡（由 sleep_start / wake 事件改，evolve 只读）
//   lastTickAt       数值对应的真实毫秒时刻（= 锚点时刻）
//   mergedSeq        已合并到的事件序号（0 = 还没有事件）

export const STATE_SCHEMA = 'xiaocong-state/1'

export const HOUR_MS = 3600_000
// 昼夜节律按 UTC+8 本地时间算。时区是常量（不是读环境），保证纯函数可复现。
export const TZ_OFFSET_MINUTES = 480
export const TZ_OFFSET_MS = TZ_OFFSET_MINUTES * 60_000

// 常规采样上限：心跳最长 30 分钟（D8.1 / 总纲 §6）。超过这个跨度的演化属于
// "停机对齐"或"稀疏事件间隙"，不是 tick，合并器会显式按 D2 对齐（见 merge.mjs）。
export const MAX_TICK_MS = 30 * 60_000
// 平滑限幅是"速率上限"，不是"每次调用上限"（S1a 补丁 M2）。
// 心跳周期是 5–30 分钟可变的，若每次调用都截 0.15，30 分钟档的自然衰减
// （P 的 τ=2h，上限 1-e^{-0.25}=0.2212）会被截成"慢爬"。所以单次调用允许的
// 单维变化上限 = min(1.0, 0.6/小时 × 本次时长)；0.6/小时 = 0.15/15 分钟，
// 与总纲 §2.3 的原始口径等价。越界仍由边界夹紧兜底。
export const MAX_STEP = 0.15
export const MAX_STEP_WINDOW_MS = 15 * 60_000
export const MAX_STEP_PER_HOUR = MAX_STEP * (HOUR_MS / MAX_STEP_WINDOW_MS) // = 0.6
export const MAX_STEP_CEILING = 1.0

/** 单次演化（elapsedMs 时长）允许的单维变化上限；时间归一化的限幅预算。 */
export function maxStepFor(elapsedMs) {
  const ms = Number(elapsedMs)
  const hours = Number.isFinite(ms) && ms > 0 ? ms / HOUR_MS : 0
  return Math.min(MAX_STEP_CEILING, MAX_STEP_PER_HOUR * hours)
}

// 单条事件单维冲量上限：防止一次注入把状态打爆；与限幅是两件事，只是同量级。
export const MAX_IMPULSE = 0.15

// 基线（长期均值）：P 平静、A 一般清醒、D 中等支配。
export const BASELINE = Object.freeze({ P: 0, A: 0.3, D: 0.5 })

// 时间常数（秒）。情绪分钟级/小时级回落；疲劳与精力按昼夜目标值积分。
export const TAU_SECONDS = Object.freeze({
  P: 2 * 3600,
  A: 1.5 * 3600,
  D: 2.5 * 3600,
  fatigueAwake: 3 * 3600,
  fatigueAsleep: 2 * 3600,
  energyAwake: 4 * 3600,
  energyAsleep: 3 * 3600,
})

export const DEFAULT_STATE = Object.freeze({
  P: 0,
  A: 0.3,
  D: 0.5,
  fatigue: 0.2,
  energy: 0.8,
  place: '服务器',
  doing: null,
  asleep: false,
})

export const NUMERIC_KEYS = Object.freeze(['P', 'A', 'D', 'fatigue', 'energy'])

export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x))
export const clamp01 = (x) => clamp(x, 0, 1)
export const clampP = (x) => clamp(x, -1, 1)

const finite = (value, fallback) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 时间必须是有限毫秒时间戳；不是就抛，不让 NaN 静默传下去。 */
export function assertTime(value, label = 'time') {
  const n = Number(value)
  if (!Number.isFinite(n)) {
    throw new TypeError(`${label} 必须是有限毫秒时间戳，收到 ${String(value)}`)
  }
  return n
}

/**
 * 归一化状态：补默认值、夹边界、只保留 schema 内字段。
 * 坏输入 fail-soft（坏值退回默认），但时间不合法要抛（时间错 = 算错）。
 */
export function normalizeState(input) {
  const s = input && typeof input === 'object' ? input : {}
  return {
    schema: STATE_SCHEMA,
    P: clampP(finite(s.P, DEFAULT_STATE.P)),
    A: clamp01(finite(s.A, DEFAULT_STATE.A)),
    D: clamp01(finite(s.D, DEFAULT_STATE.D)),
    fatigue: clamp01(finite(s.fatigue, DEFAULT_STATE.fatigue)),
    energy: clamp01(finite(s.energy, DEFAULT_STATE.energy)),
    place: typeof s.place === 'string' ? s.place : DEFAULT_STATE.place,
    doing: typeof s.doing === 'string' ? s.doing : null,
    asleep: Boolean(s.asleep),
    lastTickAt: finite(s.lastTickAt, 0),
    mergedSeq: Math.max(0, Math.floor(finite(s.mergedSeq, 0))),
  }
}

/** 冷启动状态：锚在 `at`，此后由时间/事件推进。 */
export function createInitialState(at, overrides = {}) {
  const atMs = assertTime(at, 'at')
  const state = normalizeState({
    ...DEFAULT_STATE,
    ...overrides,
    lastTickAt: atMs,
    mergedSeq: finite(overrides.mergedSeq, 0),
  })
  return state
}

/**
 * 锚点：快照里存的东西（D10 = {锚点状态, 锚点时刻, 已合并事件序号}）。
 * anchor = { at, seq, state }
 *
 * 注意：state 是一份**完整状态**（带 lastTickAt / mergedSeq，且与 at/seq 一致），
 * 不是"去掉时间的值"。这样 anchor.state 可以直接丢给 evolve/merge，
 * 不会出现"拿着没有时刻的状态去演化"的脚枪。
 */
export function snapshotOf(state) {
  const s = normalizeState(state)
  return { at: s.lastTickAt, seq: s.mergedSeq, state: s }
}

/** 锚点归一化：接受 {at,seq,state}，也接受一个裸状态对象（少量便利，不为模糊）。 */
export function normalizeAnchor(input) {
  if (!input || typeof input !== 'object') return null
  if (input.state && typeof input.state === 'object') {
    const st = normalizeState({
      ...input.state,
      lastTickAt: finite(input.at, 0),
      mergedSeq: finite(input.seq, 0),
    })
    return { at: st.lastTickAt, seq: st.mergedSeq, state: st }
  }
  const st = normalizeState(input)
  return { at: st.lastTickAt, seq: st.mergedSeq, state: st }
}

/** 只读投影：给渲染层（S1 之后的 S2/S4）用的干净快照，不含 schema 内部字段。 */
export function project(state) {
  const s = normalizeState(state)
  return {
    P: s.P,
    A: s.A,
    D: s.D,
    fatigue: s.fatigue,
    energy: s.energy,
    place: s.place,
    doing: s.doing,
    asleep: s.asleep,
    at: s.lastTickAt,
    seq: s.mergedSeq,
  }
}
