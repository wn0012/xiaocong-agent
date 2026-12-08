// xiaocong-state 包内单测 —— 自洽：只 import 本包 ../index.js 与 ../lib，不依赖 lab 路径、不连 DSH/服务器。
//
//   node test/run-tests.mjs
//
// 覆盖验收要求的 8 项（T1–T8），外加合并器/存储/回放的补充用例（E1–E8）。
// 断言写性质，不写"某个魔数"（除了边界与限幅这种规格常量）。

import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
  BASE_IMPULSE,
  BASELINE,
  EVENT_TYPES,
  MAX_IMPULSE,
  MAX_STEP,
  MAX_STEP_PER_HOUR,
  MAX_TICK_MS,
  TAU_SECONDS,
  clampP,
  createInitialState,
  decayToward,
  evolve,
  hourSegments,
  impulseOf,
  inject,
  injectState,
  limitChange,
  localHour,
  materialize,
  maxStepFor,
  merge,
  normalizeState,
  project,
  readEvents,
  recover,
  snapshotOf,
  writeSnapshot,
  loadSnapshot,
  appendEvents,
  commit,
  pathsFor,
} from '../index.js'
import { crashEvents } from './crash-child.mjs'
import { runReplay, formatTable } from '../scripts/replay-24h.mjs'

const DIR = path.dirname(fileURLToPath(import.meta.url))
const PKG = path.resolve(DIR, '..')
const TMP = []

let pass = 0
let fail = 0
const failures = []

async function t(name, fn) {
  try {
    await fn()
    pass += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    fail += 1
    failures.push({ name, message: String((error && error.message) || error) })
    console.log(`FAIL  ${name}\n      ${(error && error.message) || error}`)
  }
}

const HOUR = 3600_000
const MIN = 60_000
const NUMERIC = ['P', 'A', 'D', 'fatigue', 'energy']

const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol
const eq = (a, b, msg = '') => {
  if (a !== b) throw new Error(`${msg} expected=${JSON.stringify(b)} got=${JSON.stringify(a)}`)
}
const ok = (v, msg = 'truthy') => {
  if (!v) throw new Error(msg)
}
const inBounds = (s) =>
  s.P >= -1 && s.P <= 1 && [s.A, s.D, s.fatigue, s.energy].every((v) => v >= 0 && v <= 1) &&
  NUMERIC.every((k) => Number.isFinite(s[k]))

function nearState(a, b, tol = 1e-9, msg = '') {
  for (const key of NUMERIC) {
    if (!near(a[key], b[key], tol)) throw new Error(`${msg} ${key}: ${a[key]} vs ${b[key]}（差 ${a[key] - b[key]}）`)
  }
  eq(a.place, b.place, `${msg} place`)
  eq(a.doing, b.doing, `${msg} doing`)
  eq(Boolean(a.asleep), Boolean(b.asleep), `${msg} asleep`)
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const item of Object.values(value)) deepFreeze(item)
  }
  return value
}

// 静态检查只看代码，不看注释（否则"本文件不调用 Date.now()"这种说明会被自己误报）。
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n')
}

function tmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `xc-state-${prefix}-`))
  TMP.push(dir)
  return dir
}

const T0 = Date.parse('2026-12-01T09:00:00+08:00')

// ===========================================================================
// T1 τ 回落：无事件长时间演化，各维单调趋近基线且不越界
// ===========================================================================
await t('T1 τ回落：无事件 288 次 tick（72h），P/A/D 单调趋近基线且不越界', () => {
  let s = createInitialState(T0, { P: 0.9, A: 0.95, D: 0.05, fatigue: 0.2, energy: 0.8 })
  const start = { ...s }
  let prev = { ...s }
  for (let i = 0; i < 288; i += 1) {
    const r = evolve(s, s.lastTickAt + 15 * MIN)
    s = r.state
    ok(inBounds(s), `第 ${i} 步越界：${JSON.stringify(s)}`)
    // P、A 高于基线 → 单调不增；D 低于基线 → 单调不减
    ok(s.P <= prev.P + 1e-12, `P 应单调回落：${prev.P} → ${s.P}`)
    ok(s.A <= prev.A + 1e-12, `A 应单调回落：${prev.A} → ${s.A}`)
    ok(s.D >= prev.D - 1e-12, `D 应单调回升：${prev.D} → ${s.D}`)
    prev = s
  }
  ok(Math.abs(s.P - BASELINE.P) < 0.01, `72h 后 P 应贴近基线，实际 ${s.P}`)
  ok(Math.abs(s.A - BASELINE.A) < 0.01, `72h 后 A 应贴近基线，实际 ${s.A}`)
  ok(Math.abs(s.D - BASELINE.D) < 0.01, `72h 后 D 应贴近基线，实际 ${s.D}`)
  ok(start.P > s.P && start.A > s.A && start.D < s.D, '起点到终点应朝基线走')
})

await t('T1b τ回落（睡眠段）：睡着 8 小时 fatigue 单调降、energy 单调升且不越界', () => {
  let s = createInitialState(T0, { fatigue: 0.8, energy: 0.2, asleep: true })
  let prev = { ...s }
  for (let i = 0; i < 32; i += 1) {
    const r = evolve(s, s.lastTickAt + 15 * MIN)
    s = r.state
    ok(inBounds(s), `第 ${i} 步越界`)
    ok(s.fatigue <= prev.fatigue + 1e-12, `fatigue 应单调降：${prev.fatigue} → ${s.fatigue}`)
    ok(s.energy >= prev.energy - 1e-12, `energy 应单调升：${prev.energy} → ${s.energy}`)
    prev = s
  }
  ok(s.fatigue < 0.35, `睡 8h 后 fatigue 应明显下降，实际 ${s.fatigue}`)
  ok(s.energy > 0.9, `睡 8h 后 energy 应接近满，实际 ${s.energy}`)
})

// ===========================================================================
// T2 平滑限幅：按时间归一化（单次变化 ≤ min(1.0, 0.6/h × 时长)），自然衰减不被截断
// ===========================================================================
await t('T2 限幅（按时间归一化）：常规 tick 单维变化不超上限，且自然衰减永不被截断', () => {
  const cases = [
    { s: createInitialState(T0, { P: -1, A: 1, D: 0, fatigue: 0, energy: 0 }), dt: 30 * MIN },
    { s: createInitialState(T0, { P: 1, A: 0, D: 1, fatigue: 1, energy: 1 }), dt: 30 * MIN },
    { s: createInitialState(T0, { P: 0.9, A: 0.9, D: 0.1, fatigue: 0.9, energy: 0.1 }), dt: 15 * MIN },
    { s: createInitialState(T0, { P: 0.5, A: 0.5, D: 0.5, fatigue: 0.5, energy: 0.5 }), dt: 5 * MIN },
    { s: createInitialState(T0, { P: -0.8, A: 0.9, D: 0.2, fatigue: 0.1, energy: 0.9 }), dt: 1 * MIN },
  ]
  for (const [i, item] of cases.entries()) {
    const r = evolve(item.s, item.s.lastTickAt + item.dt)
    const budget = maxStepFor(item.dt)
    eq(r.clamped.length, 0, `case ${i}：常规 tick 的自然衰减不应被限幅截断（budget=${budget}）`)
    for (const key of NUMERIC) {
      const delta = Math.abs(r.state[key] - item.s[key])
      ok(delta <= budget + 1e-9, `case ${i} ${key} 单次变化 ${delta} 超过时间归一化上限 ${budget}`)
    }
  }
  // 超过 30 分钟的 gap 不再"只告警然后慢爬"：必须显式对齐（M3）
  const big = createInitialState(T0, { P: -0.8, A: 0.9, D: 0.2, fatigue: 0.1, energy: 0.9 })
  assert.throws(() => evolve(big, big.lastTickAt + 6 * HOUR), /align/, '>30min 且未对齐应抛错')
  // 限幅器本身仍然有效（时间归一化后自然衰减永远到不了限幅，
  // 所以必须直接对限幅函数下测，否则"限幅是不是还在"根本看不出来）
  const clamped = []
  eq(limitChange(0.9, -0.9, maxStepFor(15 * MIN), 'P', clamped), 0.75, '超预算应截到预算上')
  eq(limitChange(0, -1, maxStepFor(30 * MIN), 'P', clamped), -0.3, '30 分钟预算 = 0.3')
  eq(limitChange(0, 0.1, maxStepFor(30 * MIN), 'P', clamped), 0.1, '未超预算不应改写')
  assert.deepEqual(clamped, ['P', 'P'], '只有真正被截的那两维进 clamped')
})

// ===========================================================================
// T3 边界：P 夹在 [-1,1]、其余夹在 [0,1]
// ===========================================================================
await t('T3 边界：P 夹在 [-1,1]、其余夹在 [0,1]（超量注入/长演化/脏输入都不越界）', () => {
  // 连续 50 次极端负向事件 → P 触底但不出界
  let s = createInitialState(T0, { P: 0.5, A: 0.5, D: 0.5, fatigue: 0.5, energy: 0.5 })
  for (let i = 0; i < 50; i += 1) {
    s = injectState(s, { type: 'interrupted', goalEffect: -1, intensity: 1, control: 0 })
    ok(inBounds(s), `负向注入第 ${i} 次越界`)
  }
  ok(near(s.P, -1), `P 应顶到 -1，实际 ${s.P}`)
  // 连续 80 次极端正向事件 → P 顶到 1，A/D/fatigue/energy 都在 [0,1]
  for (let i = 0; i < 80; i += 1) {
    s = injectState(s, { type: 'action_success', goalEffect: 1, intensity: 1, control: 1 })
    ok(inBounds(s), `正向注入第 ${i} 次越界`)
  }
  ok(near(s.P, 1), `P 应顶到 1，实际 ${s.P}`)
  // 长跨度对齐也不越界
  const long = evolve(s, s.lastTickAt + 200 * HOUR, { align: true })
  ok(inBounds(long.state), '200 小时对齐后越界')
  // 脏输入归一化
  const dirty = normalizeState({ P: 9, A: -3, D: 2, fatigue: -1, energy: 5, place: 7, doing: 42, asleep: 'yes' })
  ok(inBounds(dirty), '脏输入归一化后越界')
  eq(dirty.place, '服务器', '非字符串 place 应回退默认')
  eq(dirty.doing, null, '非字符串 doing 应回退 null')
  const nan = normalizeState({ P: NaN, A: 'x', D: undefined, fatigue: Infinity, energy: null })
  ok(inBounds(nan), 'NaN/Infinity 归一化后越界')
})

// ===========================================================================
// T4 不可交换性：先吵架后睡觉 ≠ 先睡觉后吵架（D10 核心）
// ===========================================================================
await t('T4 不可交换性：先吵架后睡觉 ≠ 先睡觉后吵架（同一 now，末态显著不同）', () => {
  const base = Date.parse('2026-12-01T21:00:00+08:00')
  const now = base + 11 * HOUR // 次日 08:00
  const anchor = snapshotOf(
    createInitialState(base, { P: 0.2, A: 0.4, D: 0.5, fatigue: 0.3, energy: 0.7, asleep: false }),
  )
  const fight = { seq: 1, at: base + 0.5 * HOUR, type: 'interrupted', goalEffect: -1, intensity: 1, control: 0 }
  const bed = { seq: 2, at: base + 1 * HOUR, type: 'sleep_start' }

  // 例 A：先吵架（21:30），再睡觉（22:00），睡到次日 08:00
  const caseA = merge(anchor, [fight, bed], now)
  // 例 B：先睡觉（22:00），夜里没事，次日 06:30 才吵架，08:00 收尾
  const lateFight = { seq: 2, at: base + 9.5 * HOUR, type: 'interrupted', goalEffect: -1, intensity: 1, control: 0 }
  const caseB = merge(anchor, [bed, lateFight], now)

  ok(Math.abs(caseA.state.P - caseB.state.P) > 0.05, `两种顺序末态应显著不同，实际 A=${caseA.state.P} B=${caseB.state.P}`)
  ok(caseA.state.P > -0.02, `先吵后睡：那口气应已落回去（P≈0），实际 ${caseA.state.P}`)
  ok(caseB.state.P < -0.03, `先睡后吵：那口气应还在（P<0），实际 ${caseB.state.P}`)

  // 反证：把"时间变化值"与"事件冲量"直接相加的朴素模型与两者都不同 → merge 不是加法
  const decayed = evolve(anchor.state, now, { align: true }).state
  const naiveP =
    decayed.P +
    impulseOf(fight).P +
    impulseOf(bed).P // 一次性把两个冲量加在末态上
  ok(Math.abs(naiveP - caseA.state.P) > 0.02, `朴素相加应不同于 A：naive=${naiveP} A=${caseA.state.P}`)
  ok(Math.abs(naiveP - caseB.state.P) > 0.02, `朴素相加应不同于 B：naive=${naiveP} B=${caseB.state.P}`)
})

// ===========================================================================
// T5 崩溃恢复：快照落后若干事件，恢复结果与"一路连续算下来"完全一致
// ===========================================================================
const SCENARIO_BASE = Date.parse('2026-12-02T10:00:00+08:00')
const SCENARIO_EVENTS = [
  { seq: 1, at: SCENARIO_BASE + 0.5 * HOUR, type: 'spoken_to', goalEffect: 0.6, intensity: 0.8, target: '主人' },
  { seq: 2, at: SCENARIO_BASE + 1.5 * HOUR, type: 'action_success', goalEffect: 0.7, intensity: 0.8, doing: '写代码' },
  { seq: 3, at: SCENARIO_BASE + 2.5 * HOUR, type: 'action_failure', goalEffect: -0.5, intensity: 0.7, doing: '修 bug' },
  { seq: 4, at: SCENARIO_BASE + 4.5 * HOUR, type: 'interrupted', goalEffect: -0.8, intensity: 0.9 },
  { seq: 5, at: SCENARIO_BASE + 5.5 * HOUR, type: 'spoken_to', goalEffect: 0.9, intensity: 0.6, target: '主人' },
  { seq: 6, at: SCENARIO_BASE + 7 * HOUR, type: 'sleep_start' },
]
const SCENARIO_ANCHOR = snapshotOf(
  createInitialState(SCENARIO_BASE, { P: 0.1, A: 0.45, D: 0.5, fatigue: 0.3, energy: 0.7 }),
)

await t('T5 崩溃恢复：快照落后 3 条事件，恢复结果与一路连续算下来完全一致', () => {
  const now = SCENARIO_BASE + 8 * HOUR
  const continuous = merge(SCENARIO_ANCHOR, SCENARIO_EVENTS, now)

  // 快照停在 3 小时（已合并 seq=3），之后进程被杀；剩下 3 条事件只在日志里。
  const mid = merge(SCENARIO_ANCHOR, SCENARIO_EVENTS.slice(0, 3), SCENARIO_BASE + 3 * HOUR)
  eq(mid.state.mergedSeq, 3, '中途快照应合并到 seq=3')
  const midAnchor = snapshotOf(mid.state)
  const recovered = recover(midAnchor, SCENARIO_EVENTS.slice(3), now)

  nearState(recovered.state, continuous.state, 1e-12, '恢复 vs 连续')
  eq(recovered.state.mergedSeq, 6, '恢复后已合并序号应为 6')
  eq(recovered.replayed, 3, '应重放 3 条事件')
  eq(recovered.anchor.seq, 3, '恢复应记录从 seq=3 的锚点起算')
})

await t('T5b 先落盘后合并：事件先写日志、快照没跟上，重启重放后与连续一致', () => {
  const dir = tmpDir('crash')
  const now = SCENARIO_BASE + 8 * HOUR
  writeSnapshot(dir, SCENARIO_ANCHOR.state) // 旧锚点（seq=0）已在盘上
  // 事件先落盘（这步就 fsync 了），随后"进程被杀"——用新实例 materialize 模拟重启
  appendEvents(dir, SCENARIO_EVENTS)
  eq(readEvents(dir).events.length, 6, '事件日志应有 6 条')

  // 模拟"快照落后"：先在 3 小时处物化一次，快照 seq 只到 3
  const mid = materialize(dir, SCENARIO_BASE + 3 * HOUR)
  eq(mid.state.mergedSeq, 3, '3 小时处快照只应合并到 seq=3')
  eq(mid.deferred.length, 3, '未来事件应被推迟，不提前合并')

  // 再"重启"一次，物化到 8 小时：从 seq=3 快照 + 3 条事件恢复
  const restarted = materialize(dir, now)
  const continuous = merge(SCENARIO_ANCHOR, SCENARIO_EVENTS, now)
  nearState(restarted.state, continuous.state, 1e-12, '重启 vs 连续')
  eq(restarted.state.mergedSeq, 6)
  eq(restarted.source, 'snapshot')
})

await t('T5c 子进程真崩溃：append 后直接 exit，快照没写，重启仍算回正确的她', () => {
  const dir = tmpDir('sigkill')
  const base = Date.parse('2026-12-03T12:00:00+08:00')
  const initial = createInitialState(base, { P: 0.15, A: 0.5, D: 0.55, fatigue: 0.35, energy: 0.65 })
  writeSnapshot(dir, initial) // 崩溃前已有的锚点（seq=0）

  const child = path.join(PKG, 'test', 'crash-child.mjs')
  const spawned = spawnSync(process.execPath, [child, dir, String(base)], { encoding: 'utf8' })
  eq(spawned.status, 0, `子进程应正常退出（模拟崩溃前已 fsync），stderr=${spawned.stderr}`)

  // 子进程死了：快照还停在 seq=0，事件已在日志里
  eq(loadSnapshot(dir).anchor.seq, 0, '崩溃后快照不应前进')
  eq(readEvents(dir).events.length, 3, '崩溃后事件应还在日志里')

  const now = base + 4 * HOUR
  const restarted = materialize(dir, now)
  const expected = merge(snapshotOf(initial), crashEvents(base), now)
  nearState(restarted.state, expected.state, 1e-12, '真崩溃恢复 vs 连续')
  eq(restarted.state.mergedSeq, 3)
})

// ===========================================================================
// T6 重启接续：停机 12 小时，一次对齐 = 逐 tick 算 12 小时
// ===========================================================================
await t('T6 重启接续：停机 12 小时，一次对齐 == 逐 tick 算 12 小时（无跳变、不越界）', () => {
  const base = T0
  const twelve = 12 * HOUR
  const initial = createInitialState(base, { P: 0.6, A: 0.8, D: 0.2, fatigue: 0.3, energy: 0.7, asleep: false })

  let ticked = initial
  let maxDelta = 0
  let anyClamped = false
  for (let i = 0; i < 48; i += 1) {
    const r = evolve(ticked, ticked.lastTickAt + 15 * MIN)
    for (const key of NUMERIC) maxDelta = Math.max(maxDelta, Math.abs(r.state[key] - ticked[key]))
    anyClamped = anyClamped || r.clamped.length > 0
    ticked = r.state
    ok(inBounds(ticked), `第 ${i} 个 tick 越界`)
  }
  ok(maxDelta <= MAX_STEP + 1e-12, `逐 tick 最大变化 ${maxDelta} 应 ≤ ${MAX_STEP}`)
  ok(!anyClamped, '正常 15 分钟 tick 不应触发限幅（否则说明时间常数/限幅配错了）')

  const oneShot = evolve(initial, base + twelve, { align: true })
  nearState(oneShot.state, ticked, 1e-9, '一次对齐 vs 逐 tick')
  ok(inBounds(oneShot.state), '对齐结果越界')
  ok(Number.isFinite(oneShot.state.P), '对齐结果出现 NaN')

  // 对照：不显式对齐（按 tick 限幅）算 12 小时现在会**直接抛错**——
  // 证明 D2 的"允许超过限幅"是必要的，也证明"静默爬行"这条路已被堵死（M3）。
  assert.throws(
    () => evolve(initial, base + twelve),
    (error) => error.code === 'LONG_GAP_REQUIRES_ALIGN',
    '未对齐的长 gap 应抛 LONG_GAP_REQUIRES_ALIGN',
  )
  // 若真按"每次截 0.15"爬行，12 小时也只有 0.15 的变化，与对齐结果明显不同
  const crawlProxy = clampP(initial.P - MAX_STEP)
  ok(
    Math.abs(crawlProxy - oneShot.state.P) > 0.05,
    `按每次截 ${MAX_STEP} 爬行 12h 应明显不真实：crawlProxy=${crawlProxy} aligned=${oneShot.state.P}`,
  )
})

await t('T6b 合并器等价性：merge 的折叠 == 手工逐 tick（事件中点注入）', () => {
  const base = T0
  const anchor = snapshotOf(
    createInitialState(base, { P: 0.2, A: 0.5, D: 0.5, fatigue: 0.4, energy: 0.6, asleep: false }),
  )
  const event = { seq: 1, at: base + 6 * HOUR, type: 'action_success', goalEffect: 0.8, intensity: 0.9 }
  const merged = merge(anchor, [event], base + 12 * HOUR)

  let manual = normalizeState(anchor.state)
  for (let i = 0; i < 24; i += 1) manual = evolve(manual, manual.lastTickAt + 15 * MIN).state
  manual = { ...injectState(manual, event), mergedSeq: 1 }
  for (let i = 0; i < 24; i += 1) manual = evolve(manual, manual.lastTickAt + 15 * MIN).state

  nearState(manual, merged.state, 1e-9, 'merge vs 手工 tick')
  eq(merged.state.mergedSeq, 1)
})

// ===========================================================================
// T7 时钟倒流：lastTickAt > now 按 0 处理并告警，不倒着算
// ===========================================================================
await t('T7 时钟倒流：lastTickAt > now 不产生负演化，记一条告警', () => {
  const state = createInitialState(T0, { P: 0.3, A: 0.5, D: 0.5, fatigue: 0.4, energy: 0.6 })
  const back = evolve(state, T0 - 3 * HOUR)
  for (const key of NUMERIC) eq(back.state[key], state[key], `倒流时 ${key} 不应变`)
  eq(back.state.lastTickAt, state.lastTickAt, '倒流时 lastTickAt 不应变')
  eq(back.elapsedMs, 0, '倒流时演化时长按 0')
  ok(back.warnings.some((w) => w.code === 'CLOCK_BACKWARDS'), '应记一条 CLOCK_BACKWARDS 告警')

  // 合并时 now 早于锚点：不倒退、不丢事件（推迟到下次）
  const anchor = snapshotOf(state)
  const merged = merge(anchor, [{ seq: 1, at: T0 + 1 * HOUR, type: 'spoken_to' }], T0 - 1 * HOUR)
  eq(merged.applied, 0, '倒流时不应合并事件')
  eq(merged.state.P, state.P, '倒流时状态不应变')
  ok(merged.warnings.some((w) => w.code === 'CLOCK_BACKWARDS'))
  eq(merged.deferred.length, 1, '事件应推迟而不是丢弃')

  // 落盘侧：倒流时不把快照锚回过去，并且告警写进 warnings.jsonl
  const dir = tmpDir('backwards')
  writeSnapshot(dir, state)
  const before = JSON.parse(fs.readFileSync(pathsFor(dir).snapshotPath, 'utf8'))
  const r = materialize(dir, T0 - 2 * HOUR)
  eq(r.backwards, true, 'materialize 应识别倒流')
  eq(r.saved, null, '倒流时不应写快照')
  const after = JSON.parse(fs.readFileSync(pathsFor(dir).snapshotPath, 'utf8'))
  eq(after.anchor.at, before.anchor.at, '倒流后快照锚点时刻不应改变')
  const warningLines = fs
    .readFileSync(pathsFor(dir).warningsPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  ok(warningLines.some((w) => w.code === 'CLOCK_BACKWARDS'), '倒流告警应落盘可查')
})

// ===========================================================================
// T8 纯函数性：同输入同输出、不改输入、无 Date.now / 读文件 / 网络
// ===========================================================================
const PURE_FILES = ['model.mjs', 'circadian.mjs', 'evolve.mjs', 'inject.mjs', 'merge.mjs']
const PURE_FORBIDDEN = [
  [/Date\.now\s*\(/, 'Date.now()'],
  [/new\s+Date\s*\(\s*\)/, 'new Date()（无参 = 读时钟）'],
  [/performance\.now\s*\(/, 'performance.now()'],
  [/Math\.random\s*\(/, 'Math.random()'],
  [/node:fs/, 'node:fs'],
  [/require\(\s*['"]fs['"]\s*\)/, "require('fs')"],
  [/from\s+['"]fs['"]/, "from 'fs'"],
  [/readFile(Sync)?\s*\(/, 'readFile'],
  [/writeFile(Sync)?\s*\(/, 'writeFile'],
  [/\bfetch\s*\(/, 'fetch()'],
  [/node:https?/, 'node:http(s)'],
  [/node:net/, 'node:net'],
  [/\bspawn(Sync)?\s*\(/, 'spawn'],
  [/exec(Sync)?\s*\(/, 'exec'],
  [/process\.env/, 'process.env'],
]

await t('T8 纯函数性：两次调用结果相同、不改输入、纯内核无 Date.now/IO/网络', () => {
  const state = deepFreeze(createInitialState(T0, { P: 0.4, A: 0.6, D: 0.4, fatigue: 0.5, energy: 0.6 }))
  const snapshot = JSON.stringify(state)

  const e1 = evolve(state, T0 + 2 * HOUR, { align: true }) // M3：2h > MAX_TICK_MS，必须显式对齐
  const e2 = evolve(state, T0 + 2 * HOUR, { align: true })
  assert.deepEqual(e1, e2, 'evolve 同输入两次结果应相同')
  eq(JSON.stringify(state), snapshot, 'evolve 不应改输入')

  const event = deepFreeze({ seq: 1, at: T0 + 1 * HOUR, type: 'interrupted', goalEffect: -0.8, intensity: 0.9 })
  const i1 = inject(state, event)
  const i2 = inject(state, event)
  assert.deepEqual(i1, i2, 'inject 同输入两次结果应相同')
  eq(JSON.stringify(event), JSON.stringify({ seq: 1, at: T0 + 1 * HOUR, type: 'interrupted', goalEffect: -0.8, intensity: 0.9 }))
  eq(JSON.stringify(state), snapshot, 'inject 不应改输入')

  const anchor = deepFreeze(snapshotOf(state))
  const events = deepFreeze([
    { seq: 1, at: T0 + 1 * HOUR, type: 'spoken_to', goalEffect: 0.5, intensity: 0.7 },
    { seq: 2, at: T0 + 3 * HOUR, type: 'action_success', goalEffect: 0.8, intensity: 0.8 },
  ])
  const m1 = merge(anchor, events, T0 + 5 * HOUR)
  const m2 = merge(anchor, events, T0 + 5 * HOUR)
  assert.deepEqual(m1, m2, 'merge 同输入两次结果应相同')
  eq(anchor.seq, 0, 'merge 不应改锚点')
  eq(events[0].at, T0 + 1 * HOUR, 'merge 不应改事件数组')

  // 静态检查：纯内核 5 个文件里不允许出现时钟/IO/网络/随机
  const offenders = []
  for (const file of PURE_FILES) {
    const text = stripComments(fs.readFileSync(path.join(PKG, 'lib', file), 'utf8'))
    for (const [re, label] of PURE_FORBIDDEN) {
      if (re.test(text)) offenders.push(`${file}: ${label}`)
    }
  }
  eq(offenders.length, 0, `纯内核出现禁止项：${offenders.join('; ')}`)

  // 全包（含 IO 边界 store.mjs）也不允许读时钟/网络/随机
  const globalForbidden = [
    [/Date\.now\s*\(/, 'Date.now()'],
    [/new\s+Date\s*\(\s*\)/, 'new Date()'],
    [/Math\.random\s*\(/, 'Math.random()'],
    [/\bfetch\s*\(/, 'fetch()'],
    [/node:https?/, 'node:http(s)'],
    [/node:net/, 'node:net'],
  ]
  const globalOffenders = []
  for (const file of fs.readdirSync(path.join(PKG, 'lib')).filter((f) => f.endsWith('.mjs'))) {
    const text = stripComments(fs.readFileSync(path.join(PKG, 'lib', file), 'utf8'))
    for (const [re, label] of globalForbidden) {
      if (re.test(text)) globalOffenders.push(`${file}: ${label}`)
    }
  }
  eq(globalOffenders.length, 0, `全包出现禁止项：${globalOffenders.join('; ')}`)

  console.log(`      （静态检查：纯内核 ${PURE_FILES.length} 个文件、lib 共 ${fs.readdirSync(path.join(PKG, 'lib')).filter((f) => f.endsWith('.mjs')).length} 个文件，0 处 Date.now/读文件/网络/随机）`)
})

// ===========================================================================
// E 组：语义 / 排序 / 存储可靠性 / 回放
// ===========================================================================
await t('E1 事件语义：四类事件 PAD 冲量方向正确，goalEffect 促进/阻碍可区分', () => {
  const spoken = impulseOf({ type: 'spoken_to', goalEffect: 0.5 })
  ok(spoken.P > 0 && spoken.A > 0, '被说话：愉悦升、唤醒升')
  const interrupted = impulseOf({ type: 'interrupted', goalEffect: -0.5 })
  ok(interrupted.P < 0 && interrupted.A > 0 && interrupted.D < 0, '被打断：愉悦降、唤醒升、支配降')
  const success = impulseOf({ type: 'action_success', goalEffect: 0.5 })
  ok(success.P > 0 && success.D > 0, '行动成功：愉悦升、支配升')
  const failure = impulseOf({ type: 'action_failure', goalEffect: -0.5 })
  ok(failure.P < 0 && failure.D < 0, '行动失败：愉悦降、支配降')

  // 同一类事件，因"对目标促进/阻碍"不同而方向不同（不是按类型硬编码）
  const promote = impulseOf({ type: 'interrupted', goalEffect: 1, intensity: 1 })
  const obstruct = impulseOf({ type: 'interrupted', goalEffect: -1, intensity: 1 })
  ok(promote.P > obstruct.P, `goalEffect 应可分辨：promote=${promote.P} obstruct=${obstruct.P}`)

  // 控制感影响支配
  ok(impulseOf({ type: 'interrupted', control: 1 }).D > impulseOf({ type: 'interrupted', control: 0 }).D, '能控制 → 支配更高')

  // 单条事件单维冲量不超过上限
  for (const type of EVENT_TYPES) {
    const impulse = impulseOf({ type, goalEffect: 1, intensity: 1, control: 1 })
    for (const key of ['P', 'A', 'D']) ok(Math.abs(impulse[key]) <= MAX_IMPULSE + 1e-12, `${type}.${key} 冲量 ${impulse[key]} 超过 ${MAX_IMPULSE}`)
  }
  ok(Object.keys(BASE_IMPULSE).length >= 4, '至少四类事件')
})

await t('E2 全序折叠：事件乱序输入结果一致；同一时刻按 seq 定序', () => {
  const anchor = snapshotOf(createInitialState(T0, { P: 0.1, A: 0.4, D: 0.5, fatigue: 0.3, energy: 0.7 }))
  const events = [
    { seq: 1, at: T0 + 1 * HOUR, type: 'spoken_to', goalEffect: 0.6, intensity: 0.8 },
    { seq: 2, at: T0 + 2 * HOUR, type: 'action_success', goalEffect: 0.7, intensity: 0.8 },
    { seq: 3, at: T0 + 3 * HOUR, type: 'interrupted', goalEffect: -0.8, intensity: 0.9 },
  ]
  const now = T0 + 5 * HOUR
  const forward = merge(anchor, events, now)
  const reversed = merge(anchor, [...events].reverse(), now)
  nearState(reversed.state, forward.state, 1e-12, '乱序输入 vs 顺序输入')

  // 同一时刻的两条事件：注入本身是加性的，不碰边界时先加谁后加谁结果相同；
  // 但 seq 必须决定应用次序（不然"全序"是假的）。用贴近边界的初值让饱和先发生，
  // 后一条冲量就会被边界截断 → 顺序真的改变结果。
  const at = T0
  const boundaryAnchor = snapshotOf(createInitialState(T0, { P: 0.9 }))
  const up = { seq: 1, at, type: 'action_success', goalEffect: 1, intensity: 1 }
  const down = { seq: 2, at, type: 'interrupted', goalEffect: -1, intensity: 1, control: 0 }
  const upThenDown = merge(boundaryAnchor, [up, down], at)
  const downThenUp = merge(boundaryAnchor, [{ ...down, seq: 1 }, { ...up, seq: 2 }], at)
  ok(Math.abs(upThenDown.state.P - downThenUp.state.P) > 0.02, `同刻按 seq 定序应改变结果（饱和截断）：up→down=${upThenDown.state.P} down→up=${downThenUp.state.P}`)
  // 数组顺序不影响（排序靠 seq，不靠入参顺序）
  nearState(merge(boundaryAnchor, [up, down], at).state, upThenDown.state, 1e-12, '入参顺序')
})

await t('E3 未来事件不提前合并（deferred），已合并序号不越过它们', () => {
  const anchor = snapshotOf(createInitialState(T0))
  const future = { seq: 1, at: T0 + 2 * HOUR, type: 'spoken_to' }
  const r = merge(anchor, [future], T0 + 1 * HOUR)
  eq(r.applied, 0, '未来事件不应被合并')
  eq(r.deferred.length, 1, '未来事件应被推迟')
  eq(r.state.mergedSeq, 0, '已合并序号不应前进')
})

await t('E4 早于游标的事件：告警且不倒退（顺序近似，但不丢事件）', () => {
  const anchor0 = snapshotOf(createInitialState(T0, { P: 0.2 }))
  const current = merge(anchor0, [], T0 + 2 * HOUR).state
  const anchor = snapshotOf(current)
  const late = { seq: 1, at: T0 + 0.5 * HOUR, type: 'interrupted', goalEffect: -1, intensity: 1 }
  const r = merge(anchor, [late], T0 + 3 * HOUR)
  ok(r.warnings.some((w) => w.code === 'EVENT_BEFORE_CURSOR'), '应记 EVENT_BEFORE_CURSOR 告警')
  eq(r.applied, 1, '事件不应被丢掉')
  eq(r.state.mergedSeq, 1, '序号应前进')
  ok(r.state.lastTickAt >= anchor.at, '不应倒退演化')
  ok(r.state.P < current.P, '冲量应仍然生效（P 下降）')
})

await t('E5 快照损坏：回退 last-good；都坏则冷启动（不抛错，空/坏可区分）', () => {
  const dir = tmpDir('lastgood')
  const s1 = createInitialState(T0, { P: 0.2, fatigue: 0.4 })
  writeSnapshot(dir, s1)
  const s2 = evolve(s1, T0 + 1 * HOUR, { align: true }).state
  writeSnapshot(dir, s2) // 第二写会把上一份好的复制到 last-good

  // 主快照写坏
  fs.writeFileSync(pathsFor(dir).snapshotPath, '{ 这不是 JSON', 'utf8')
  const loaded = loadSnapshot(dir)
  eq(loaded.source, 'last-good', '主快照坏了应回退 last-good')
  eq(loaded.anchor.at, s1.lastTickAt, 'last-good 应是上一份快照')
  ok(loaded.warnings.some((w) => w.code === 'SNAPSHOT_FALLBACK_LAST_GOOD'))

  // 主快照与 last-good 都不存在 → 冷启动来源，不抛错（"坏"仍要能看出来）
  const dir2 = tmpDir('cold')
  writeSnapshot(dir2, s1)
  fs.writeFileSync(pathsFor(dir2).snapshotPath, 'garbage', 'utf8')
  const cold = materialize(dir2, T0 + 5 * HOUR)
  eq(cold.source, 'corrupt', '主快照坏且无 last-good 时，来源应标为 corrupt（不是悄悄当空）')
  ok(inBounds(cold.state), '冷启动状态应合法')
  eq(cold.state.lastTickAt, T0 + 5 * HOUR, '冷启动锚在 now')
  ok(cold.warnings.some((w) => w.code === 'SNAPSHOT_CORRUPT'), '应报告快照损坏')
})

await t('E6 commit 顺序：事件先落盘，再合并写快照；序号连续', () => {
  const dir = tmpDir('commit')
  const now = T0 + 2 * HOUR
  writeSnapshot(dir, createInitialState(T0, { P: 0.1 }))
  const first = [
    { at: T0 + 0.5 * HOUR, type: 'spoken_to', goalEffect: 0.5, intensity: 0.8 },
    { at: T0 + 1 * HOUR, type: 'action_success', goalEffect: 0.6, intensity: 0.8 },
  ]
  const r1 = commit(dir, { events: first, now })
  eq(r1.appended.length, 2)
  eq(r1.state.mergedSeq, 2)
  eq(readEvents(dir).events.length, 2, '事件应先落盘')
  eq(JSON.parse(fs.readFileSync(pathsFor(dir).snapshotPath, 'utf8')).anchor.seq, 2, '快照已合并序号应为 2')

  const r2 = commit(dir, { events: [{ at: T0 + 1.5 * HOUR, type: 'action_failure', goalEffect: -0.4 }], now: T0 + 3 * HOUR })
  eq(r2.appended[0].seq, 3, '新事件序号应接续')
  eq(r2.state.mergedSeq, 3)
})

await t('E7 24h 回放示例：每小时曲线可通过全部断言', () => {
  const replay = runReplay()
  const failed = Object.entries(replay.checks).filter(([, value]) => !value).map(([key]) => key)
  eq(failed.length, 0, `回放断言失败：${failed.join(',')}`)
  eq(replay.rows.length, 25, '应有 25 个整点采样')
  eq(replay.rows[0].hour, 0)
  eq(replay.rows[24].hour, 24)
  ok(replay.rows.every(inBounds), '回放全程不越界')
  if (process.env.SHOW_REPLAY === '1') console.log('\n' + formatTable(replay.rows) + '\n')
})

await t('E8 处境原样保留；纯函数不擅自改 place/doing', () => {
  const s = createInitialState(T0, { place: '服务器', doing: '写代码' })
  const moved = injectState(s, { type: 'spoken_to', place: '咖啡馆', doing: '发呆' })
  eq(moved.place, '咖啡馆')
  eq(moved.doing, '发呆')
  const evolved = evolve(moved, T0 + 1 * HOUR, { align: true }).state // M3：1h > MAX_TICK_MS
  eq(evolved.place, '咖啡馆', 'evolve 不应改处境')
  eq(evolved.doing, '发呆', 'evolve 不应改处境')
  const p = project(evolved)
  ok(typeof p.P === 'number' && p.at === T0 + 1 * HOUR && p.seq === 0, '投影应带数值与时刻')
  // 本地时间函数（纯算术）
  eq(localHour(Date.parse('2026-12-01T09:00:00+08:00')), 9)
  ok(hourSegments(T0, T0 + 2.5 * HOUR).length === 3, '2.5 小时应切 3 个本地整点段')
})

// ===========================================================================
// M 组（S1a 补丁）：M1 seq 落后不静默 / M2 限幅按时间归一化 / M3 长 gap 必须对齐 / M4 半行
// ===========================================================================
await t('M1a 重复 seq 晚到：merge 记 EVENT_SEQ_BEHIND 并计数，不重复应用也不静默', () => {
  const base = T0
  const anchor0 = snapshotOf(createInitialState(base, { P: 0.2 }))
  const first = { seq: 1, at: base + 1 * HOUR, type: 'spoken_to', goalEffect: 0.6, intensity: 0.8 }
  const r1 = merge(anchor0, [first], base + 2 * HOUR)
  eq(r1.state.mergedSeq, 1, '正常合并应到 seq=1')
  eq(r1.seqBehind, 0, '正常合并不应有 seq 落后计数')

  // 同一个 seq=1 又来一次，但时间戳在锚点之后（晚到 / 序号复用，不是重放）
  const dupLate = { seq: 1, at: base + 2.5 * HOUR, type: 'spoken_to', goalEffect: 0.6, intensity: 0.8 }
  const r2 = merge(snapshotOf(r1.state), [dupLate], base + 3 * HOUR)
  eq(r2.applied, 0, 'seq 已合并过的事件不应重复应用')
  eq(r2.seqBehind, 1, '应计数 1 条 seq 落后事件')
  const w = r2.warnings.find((x) => x.code === 'EVENT_SEQ_BEHIND')
  ok(w, '应记 EVENT_SEQ_BEHIND 告警（不许静默丢弃）')
  eq(w.count, 1, '告警里应带条数')
  eq(w.anchorSeq, 1, '告警里应带已合并序号')
  eq(w.anchorAt, r1.state.lastTickAt, '告警里应带锚点时刻')
  // 同一批里既有落后事件又有新事件：新事件照常合并，落后的一条单独计数
  const r3 = merge(snapshotOf(r1.state), [dupLate, { seq: 2, at: base + 2.8 * HOUR, type: 'action_success', goalEffect: 0.5 }], base + 3 * HOUR)
  eq(r3.applied, 1, '新事件应照常合并')
  eq(r3.seqBehind, 1, '落后事件应继续被计数')
  eq(r3.state.mergedSeq, 2)
})

await t('M1b seq 空洞晚到：materialize 记 EVENT_SEQ_BEHIND、落 warnings.jsonl，日志不删不静默', () => {
  const dir = tmpDir('seqhole')
  const base = T0
  writeSnapshot(dir, createInitialState(base, { P: 0.1 }))
  const logPath = pathsFor(dir).eventLogPath
  // 另一个生产者直接写日志：先有 seq=1、seq=3（seq=2 是空洞）
  const e1 = { seq: 1, at: base + 1 * HOUR, type: 'spoken_to', goalEffect: 0.5, intensity: 0.7 }
  const e3 = { seq: 3, at: base + 2 * HOUR, type: 'action_success', goalEffect: 0.5, intensity: 0.7 }
  fs.appendFileSync(logPath, `${JSON.stringify(e1)}\n${JSON.stringify(e3)}\n`, 'utf8')
  const first = materialize(dir, base + 3 * HOUR)
  eq(first.state.mergedSeq, 3, '第一轮应合并到 seq=3')
  eq(first.seqBehind, 0, '第一轮没有落后事件')
  ok(!first.warnings.some((x) => x.code === 'EVENT_SEQ_BEHIND'), '第一轮不应有落后告警')

  // 空洞里的 seq=2 晚到补写，时间戳在锚点之后（不是重放，是晚到）
  const late = { seq: 2, at: base + 3.5 * HOUR, type: 'interrupted', goalEffect: -0.8, intensity: 0.9 }
  fs.appendFileSync(logPath, `${JSON.stringify(late)}\n`, 'utf8')
  const r = materialize(dir, base + 4 * HOUR)
  ok(r.warnings.some((x) => x.code === 'EVENT_SEQ_BEHIND'), 'materialize 应报 EVENT_SEQ_BEHIND')
  eq(r.seqBehind, 1, 'materialize 应带回落后计数')
  eq(r.applied, 0, '落后的 seq=2 不应被重复应用（快照已到 seq=3）')
  const log = readEvents(dir)
  eq(log.total, 3, '三条事件都还在日志里（没有删掉）')
  eq(log.events.length, 3, '不带 afterSeq 时应读到全部三条')
  const warnLines = fs
    .readFileSync(pathsFor(dir).warningsPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  ok(warnLines.some((x) => x.code === 'EVENT_SEQ_BEHIND'), '落后告警应落 warnings.jsonl 可查')
})

await t('M1c appendEvents：显式重复/回退 seq 直接抛错；不传 seq 仍自动接续', () => {
  const dir = tmpDir('appenddup')
  const first = appendEvents(dir, [{ at: T0 + 1 * HOUR, type: 'spoken_to', seq: 1 }])
  eq(first.events[0].seq, 1)
  assert.throws(
    () => appendEvents(dir, [{ at: T0 + 2 * HOUR, type: 'spoken_to', seq: 1 }]),
    /重复/,
    '显式重复 seq 应抛错',
  )
  assert.throws(
    () => appendEvents(dir, [{ at: T0 + 2 * HOUR, type: 'spoken_to', seq: 0 }]),
    /回退/,
    '显式回退 seq 应抛错',
  )
  assert.throws(
    () =>
      appendEvents(dir, [
        { at: T0 + 2 * HOUR, type: 'spoken_to', seq: 2 },
        { at: T0 + 2.5 * HOUR, type: 'spoken_to', seq: 2 },
      ]),
    /重复/,
    '同一批里重复 seq 应抛错',
  )
  assert.throws(
    () => appendEvents(dir, [{ at: T0 + 2 * HOUR, type: 'spoken_to', seq: 1.9 }]),
    /重复/,
    '小数 seq 取整后撞号也应抛错',
  )
  eq(readEvents(dir).events.length, 1, '抛错时不应写入任何事件（不会写半批）')
  const auto = appendEvents(dir, [{ at: T0 + 3 * HOUR, type: 'spoken_to' }])
  eq(auto.events[0].seq, 2, '不传 seq 时仍自动发 lastSeq+1')
})

await t('M2a 限幅归一化：budget = min(1.0, 0.6/h × 时长)，越界真的会被截断', () => {
  ok(near(MAX_STEP_PER_HOUR, 0.6, 1e-12), `速率上限应为 0.15/15min = 0.6/小时，实际 ${MAX_STEP_PER_HOUR}`)
  for (const [minutes, expected] of [[5, 0.05], [15, 0.15], [30, 0.3], [60, 0.6], [200, 1.0], [600, 1.0]]) {
    ok(near(maxStepFor(minutes * MIN), expected, 1e-12), `maxStepFor(${minutes}min) 应为 ${expected}，实际 ${maxStepFor(minutes * MIN)}`)
  }
  eq(maxStepFor(0), 0, '零时长没有可动预算')
  eq(maxStepFor(-1), 0, '负时长没有可动预算')
  ok(near(maxStepFor(10 * MIN), 0.1, 1e-12), '10 分钟 → 0.1')
  // 限幅器仍有效：超预算的跳跃被截到预算上（不是 pass-through）
  const clamped = []
  eq(limitChange(0, 1, maxStepFor(30 * MIN), 'P', clamped), 0.3, '超预算应截到 0.3')
  eq(limitChange(0, -1, maxStepFor(30 * MIN), 'P', clamped), -0.3, '正负对称')
  eq(limitChange(0.2, 0.25, maxStepFor(30 * MIN), 'A', clamped), 0.25, '未超预算不改写')
  eq(limitChange(0.5, 0.9, 1.0, 'D', clamped), 0.9, '1.0 上限时 0.4 的变化允许')
  assert.deepEqual(clamped, ['P', 'P'], '只有真正被截的那两维进 clamped')
})

await t('M2b 限幅归一化数值验证：5/15/30/60min × P0=0.5/0.9，4h 末值与闭式解误差 <1e-3', () => {
  const tau = TAU_SECONDS.P
  const closed = (P0) => P0 * Math.exp(-((4 * HOUR) / 1000) / tau)
  // 补丁前的口径：每次调用都截 0.15（这就是 M2 的 bug），用来做对照
  const oldStyle = (P0, tickMs) => {
    let P = P0
    for (let t = 0; t < 4 * HOUR; t += tickMs) {
      const next = P * Math.exp(-tickMs / 1000 / tau)
      const d = next - P
      P = Math.abs(d) > MAX_STEP ? P + Math.sign(d) * MAX_STEP : next
    }
    return P
  }
  const table = []
  for (const minutes of [5, 15, 30, 60]) {
    for (const P0 of [0.5, 0.9]) {
      const tickMs = minutes * MIN
      let s = createInitialState(T0, { P: P0, A: BASELINE.A, D: BASELINE.D, fatigue: 0.5, energy: 0.5 })
      let clampedCount = 0
      for (let t = 0; t < 4 * HOUR; t += tickMs) {
        // 60 分钟一档已超过常规采样上限，按 M3 必须显式对齐（对齐通路不限幅）
        const r = evolve(s, s.lastTickAt + tickMs, { align: minutes > 30 })
        clampedCount += r.clamped.length
        s = r.state
        ok(inBounds(s), `tick=${minutes}min P0=${P0} 中途越界`)
      }
      const err = s.P - closed(P0)
      table.push({ tick: minutes, P0, got: s.P, expected: closed(P0), err, clampedCount })
      ok(Math.abs(err) < 1e-3, `tick=${minutes}min P0=${P0}：4h 末值 ${s.P} 与闭式解 ${closed(P0)} 误差 ${err} 应 <1e-3`)
    }
  }
  // 核心：30 分钟档 + P0=0.9 不再被截断（补丁前 4h 误差约 +0.01208，被限幅 2/8 tick）
  const hot = table.find((row) => row.tick === 30 && row.P0 === 0.9)
  eq(hot.clampedCount, 0, '30min + P0=0.9 不应再触发限幅')
  ok(Math.abs(hot.err) < 1e-9, `30min + P0=0.9 应精确贴合闭式解，实际误差 ${hot.err}`)
  ok(Math.abs(oldStyle(0.9, 30 * MIN) - closed(0.9)) > 1e-2, '补丁前的"每次截 0.15"口径应明显偏离闭式解（对照）')
  if (process.env.SHOW_M2 === '1') {
    console.log('      tick(min) P0      归一化限幅末值   闭式解            误差            限幅次数')
    for (const row of table) {
      console.log(
        `      ${String(row.tick).padStart(7)}  ${String(row.P0).padEnd(5)}  ${row.got.toFixed(10)}  ${row.expected.toFixed(10)}  ${row.err.toExponential(2).padStart(10)}  ${row.clampedCount}`,
      )
    }
  }
})

await t('M3a evolve 遇 elapsedMs>30min 且未 align：直接抛错，不再只告警后慢爬', () => {
  const s = createInitialState(T0, { P: 0.9 })
  for (const minutes of [31, 45, 12 * 60]) {
    assert.throws(
      () => evolve(s, s.lastTickAt + minutes * MIN),
      (error) => {
        eq(error.code, 'LONG_GAP_REQUIRES_ALIGN', `${minutes}min 应抛 LONG_GAP_REQUIRES_ALIGN`)
        eq(error.elapsedMs, minutes * MIN, '错误应带 elapsedMs')
        eq(error.maxTickMs, MAX_TICK_MS, '错误应带 maxTickMs')
        ok(error.message.includes('align'), '错误信息应指明要传 align')
        return true
      },
      `${minutes}min 未对齐应抛错`,
    )
  }
  // 边界：正好 30 分钟（常规采样上限）仍然允许，且不告警
  const atLimit = evolve(s, s.lastTickAt + MAX_TICK_MS)
  eq(atLimit.aligned, false)
  ok(!atLimit.warnings.some((w) => w.code === 'LONG_GAP_REQUIRES_ALIGN'), '30 分钟整不应报错')
  eq(atLimit.clamped.length, 0, '30 分钟的自然衰减不应被限幅截断')
  // 29 分钟也允许
  eq(evolve(s, s.lastTickAt + 29 * MIN).aligned, false)
})

await t('M3b 对齐通路不受影响：align 长 gap 只提示 LONG_GAP_LIMITED；merge/commit/materialize 照常', () => {
  const base = T0
  const initial = createInitialState(base, { P: 0.6, A: 0.8, D: 0.2, fatigue: 0.3, energy: 0.7 })
  const aligned = evolve(initial, base + 12 * HOUR, { align: true })
  eq(aligned.aligned, true)
  ok(aligned.warnings.some((w) => w.code === 'LONG_GAP_LIMITED'), '对齐通路应提示"这次跳过了限幅"')
  ok(Math.abs(aligned.state.P - 0.6 * Math.exp(-12 / 2)) < 1e-9, `对齐结果应贴合闭式解，实际 ${aligned.state.P}`)

  // merge：事件间隙 >30min 自动按 D2 对齐，不抛错
  const anchor = snapshotOf(initial)
  const merged = merge(
    anchor,
    [{ seq: 1, at: base + 6 * HOUR, type: 'spoken_to', goalEffect: 0.5, intensity: 0.7 }],
    base + 12 * HOUR,
  )
  eq(merged.applied, 1, 'merge 应照常合并')
  ok(inBounds(merged.state), 'merge 结果应合法')
  ok(!merged.warnings.some((w) => w.code === 'LONG_GAP_REQUIRES_ALIGN'), 'merge 通路不应抛/报未对齐')

  // commit / materialize：停机长 gap 照常（这是常驻进程真正会走的通路）
  const dir = tmpDir('longgap')
  writeSnapshot(dir, initial)
  const c = commit(dir, { events: [{ at: base + 1 * HOUR, type: 'spoken_to', goalEffect: 0.4 }], now: base + 10 * HOUR })
  eq(c.applied, 1, 'commit 应照常合并')
  ok(inBounds(c.state), 'commit 结果应合法')
  const m = materialize(dir, base + 30 * HOUR)
  ok(inBounds(m.state), 'materialize 停机 20h 后应合法')
  ok(m.state.lastTickAt === base + 30 * HOUR, 'materialize 应对齐到 now')
})

await t('M4a 事件日志半行：corrupt=1 + EVENT_LOG_CORRUPT_LINE，正常事件照常合并', () => {
  const base = T0
  const initial = createInitialState(base, { P: 0.15, A: 0.45, D: 0.5, fatigue: 0.3, energy: 0.65 })
  const valid = { seq: 1, at: base + 1 * HOUR, type: 'spoken_to', goalEffect: 0.6, intensity: 0.8 }

  const dirty = tmpDir('halfline')
  writeSnapshot(dirty, initial)
  appendEvents(dirty, [valid])
  // 崩在写一半：末尾留下不完整的 JSON 行
  fs.appendFileSync(pathsFor(dirty).eventLogPath, '{"seq":2,"at":', 'utf8')

  const read = readEvents(dirty)
  eq(read.corrupt, 1, '半行应计 1 条损坏')
  eq(read.total, 1, '正常事件仍应被读到')
  eq(read.events.length, 1, '正常事件仍应返回')
  ok(read.warnings.some((w) => w.code === 'EVENT_LOG_CORRUPT_LINE'), '应记 EVENT_LOG_CORRUPT_LINE')

  const now = base + 3 * HOUR
  const got = materialize(dirty, now)
  ok(got.warnings.some((w) => w.code === 'EVENT_LOG_CORRUPT_LINE'), 'materialize 应把半行告警带出来')
  eq(got.applied, 1, '正常事件照常合并')

  // 与"根本没有那半行"的干净副本对比：结果一致
  const clean = tmpDir('halfline-clean')
  writeSnapshot(clean, initial)
  appendEvents(clean, [valid])
  const expected = materialize(clean, now)
  nearState(got.state, expected.state, 1e-12, '半行 vs 干净副本')
  eq(got.state.mergedSeq, expected.state.mergedSeq, '序号应一致')
})

await t('M4b 事件日志坏记录：JSON 合法但不是事件 → EVENT_LOG_BAD_RECORD', () => {
  const dir = tmpDir('badrecord')
  writeSnapshot(dir, createInitialState(T0, { P: 0.2 }))
  fs.appendFileSync(
    pathsFor(dir).eventLogPath,
    `${JSON.stringify({ seq: 1, type: 'spoken_to' })}\n"just-a-string"\n${JSON.stringify({ at: T0 + 1 * HOUR })}\n`,
    'utf8',
  ) // 分别缺 at / 不是对象 / 缺 type（但仍算合法事件：readEvents 只要求 at）
  const read = readEvents(dir)
  eq(read.corrupt, 2, '两条坏记录应各计一次')
  eq(
    read.warnings.filter((w) => w.code === 'EVENT_LOG_BAD_RECORD').length,
    2,
    '每条坏记录都应记 EVENT_LOG_BAD_RECORD',
  )
  eq(read.total, 1, '只要求 at，缺 type 的那条仍算"可读事件"（语义校验交给 merge/inject）')
  ok(materialize(dir, T0 + 2 * HOUR).warnings.some((w) => w.code === 'EVENT_LOG_BAD_RECORD'), 'materialize 应带出该告警')
})

await t('M4c 事件日志不可读：EVENT_LOG_UNREADABLE（用目录构造 EISDIR），不崩不吞', () => {
  const dir = tmpDir('unreadable')
  writeSnapshot(dir, createInitialState(T0, { P: 0.2, fatigue: 0.4 }))
  fs.mkdirSync(pathsFor(dir).eventLogPath) // events.jsonl 变成目录 → readFileSync 抛 EISDIR
  const read = readEvents(dir)
  eq(read.events.length, 0, '不可读时没有事件可用')
  eq(read.corrupt, 0, '"不可读"不是"半行"')
  ok(read.warnings.some((w) => w.code === 'EVENT_LOG_UNREADABLE'), '应记 EVENT_LOG_UNREADABLE')
  const m = materialize(dir, T0 + 1 * HOUR)
  ok(m.warnings.some((w) => w.code === 'EVENT_LOG_UNREADABLE'), 'materialize 应带出该告警')
  eq(m.applied, 0, '不可读时没有事件可合并')
  ok(inBounds(m.state), '不可读时仍应能演化出合法状态，不崩')
  eq(m.state.lastTickAt, T0 + 1 * HOUR, '仍然对齐到 now')
})

// ===========================================================================
// L 组：L1 长时回落落进次正规数
// ===========================================================================
await t('L1 长时回落归位：|x-target|<1e-9 直接落到 target，93 天后 P 不再是次正规数', () => {
  eq(decayToward(1e-10, 0, TAU_SECONDS.P, 900), 0, '距目标 <1e-9 应直接归位')
  eq(decayToward(1 - 1e-10, 1, TAU_SECONDS.P, 900), 1, '趋近 1 也一样')
  eq(decayToward(1e-9, 0, TAU_SECONDS.P, 900), 0, '一 tick 后落进阈值，也应归位')
  ok(decayToward(1.5e-9, 0, TAU_SECONDS.P, 0) === 1.5e-9, '零时长应原样返回（不偷偷归位）')
  ok(Math.abs(decayToward(0.5, 0, TAU_SECONDS.P, 900) - 0.5 * Math.exp(-900 / TAU_SECONDS.P)) < 1e-15, '远离目标时仍是正常闭式解')

  let s = createInitialState(T0, { P: 0.9, A: 0.95, D: 0.05 })
  for (let i = 0; i < 9000; i += 1) s = evolve(s, s.lastTickAt + 15 * MIN).state // 93.75 天
  eq(s.P, 0, '93.75 天后 P 应精确等于基线 0')
  eq(s.A, BASELINE.A, '93.75 天后 A 应精确归位到基线')
  eq(s.D, BASELINE.D, '93.75 天后 D 应精确归位到基线')
  ok(!(Math.abs(s.P) > 0 && Math.abs(s.P) < 2.2250738585072014e-308), 'P 不应落在次正规数区间')
  ok(Number.isFinite(s.P) && inBounds(s), '归位后仍是合法有限值')
})

// ===========================================================================
// 汇总
// ===========================================================================
for (const dir of TMP) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* 临时目录清不掉不影响结论 */
  }
}

console.log(`\nTOTAL ${pass + fail}  PASS ${pass}  FAIL ${fail}`)
if (fail > 0) {
  for (const f of failures) console.log(`  - ${f.name}: ${f.message}`)
  process.exit(1)
}
