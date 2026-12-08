// 情绪进 p：把"心情差可以不理人"变成可执行的规则（纯函数，零依赖）
//
// 甲方口径（2026-11-28）：情绪应该进 p，因为心情差确实可以不理人，
// 但要看差到什么程度。
//
// 所以这里不是一个"加性 bonus"，而是三段：
//   1) 分档：m ∈ [0,1]（0 = 正常/好，1 = 极差）切成 calm / low / bad / bottom 四档
//   2) 系数：只在"差"的方向作用（e ≤ 1），**永不加成**
//   3) 阈值：只有底档且持续够久，才允许把 @ 也降权 —— "差到什么程度"就是这个门槛
//
// 三条护栏（防"她整天装死"）：
//   - 单日因情绪漏掉的 @ 有上限（默认 3 条）
//   - 连续 2 次因情绪不理 @ → 强制恢复一次
//   - p 的下限是 e=0.35，永远不归零
//
// 抽签用 hash64(message_id + 当日 salt)，保证同一条消息结果稳定、跨天不"重摇"。

/** 把 m 夹到 [0,1]，非数字按"正常"处理（fail-open：宁可让她回，也不要因为坏数据装死）。 */
export function clampMood(m) {
  const v = Number(m)
  if (!Number.isFinite(v)) return 0
  return Math.min(1, Math.max(0, v))
}

export const BANDS = [
  { id: 'calm', max: 0.4 },
  { id: 'low', max: 0.7 },
  { id: 'bad', max: 0.9 },
  { id: 'bottom', max: 1.0 },
]

export function moodBand(m) {
  const v = clampMood(m)
  for (const b of BANDS) if (v <= b.max) return b.id
  return 'bottom'
}

const lerp = (x, x0, x1, y0, y1) => y0 + ((x - x0) / (x1 - x0)) * (y1 - y0)

/**
 * 情绪系数 e ∈ [0.35, 1.00]，单调不增。
 *   0.00–0.40 → 1.00          正常/尚可，完全按原逻辑
 *   0.40–0.70 → 1.00 → 0.75   有点低，稍微少说一点
 *   0.70–0.90 → 0.75 → 0.45   明显差，明显少说
 *   0.90–1.00 → 0.35          触底，最容易不理人
 */
export function moodFactor(m) {
  const v = clampMood(m)
  if (v <= 0.4) return 1
  if (v <= 0.7) return lerp(v, 0.4, 0.7, 1, 0.75)
  if (v <= 0.9) return lerp(v, 0.7, 0.9, 0.75, 0.45)
  return 0.35
}

export const MUST_HARD_MOOD = 0.85 // 低于这个：@ 一律必回，情绪不夺权
export const MUST_HARD_DWELL_H = 2 // 且要"持续这么久"才夺权
export const MUST_LOW_FLOOR = 0.6 // 夺权后 @ 的 p（≈ 四成不理）

/**
 * @ 的基线 p。默认 1；只有"情绪触底且持续"才降。
 * 这就是"差到什么程度"的正式定义：m ≥ 0.85 且 dwellHours ≥ 2。
 */
export function mustFloor(mood, dwellHours = 0) {
  const m = clampMood(mood)
  if (m < MUST_HARD_MOOD) return 1
  return Number(dwellHours) >= MUST_HARD_DWELL_H ? MUST_LOW_FLOOR : 1
}

/**
 * 计算一条消息的 p。
 * @param {{s:number,nEff:number,mood?:number,dwellHours?:number,must?:boolean}} input
 * @returns {{p:number,base:number,e:number,band:string,must:boolean,moodCapped:boolean}}
 */
export function computeP({ s, nEff, mood = 0, dwellHours = 0, must = false } = {}) {
  const sv = Number.isFinite(Number(s)) ? Number(s) : 0
  const nv = Number.isFinite(Number(nEff)) ? Number(nEff) : 0
  const base = Math.min(0.95, Math.max(0, sv) * Math.max(0, nv))
  const e = moodFactor(mood)
  const band = moodBand(mood)
  if (must) {
    const floor = mustFloor(mood, dwellHours)
    return { p: floor, base: 1, e, band, must: true, moodCapped: floor < 1 }
  }
  return { p: Math.min(0.95, base * e), base, e, band, must: false, moodCapped: e < 1 }
}

export const DEFAULT_MAX_MOOD_MISS_PER_DAY = 3
export const DEFAULT_MAX_CONSECUTIVE_MOOD_MISS = 2

/**
 * 护栏：把 p 拉回 1 的三种情形。
 *  - 单日因情绪漏掉 @ 已达上限
 *  - 连续因情绪不理 @ 已达上限（"别连续装死"）
 *  - p 非法
 * @returns {{p:number, guard:'none'|'daily_cap'|'consecutive_cap'|'invalid'}}
 */
export function applyGuards(p, { missedToday = 0, consecutiveMiss = 0, maxMissPerDay = DEFAULT_MAX_MOOD_MISS_PER_DAY, maxConsecutive = DEFAULT_MAX_CONSECUTIVE_MOOD_MISS } = {}) {
  const v = Number(p)
  if (!Number.isFinite(v) || v < 0 || v > 1) return { p: 1, guard: 'invalid' }
  if (missedToday >= maxMissPerDay) return { p: 1, guard: 'daily_cap' }
  if (consecutiveMiss >= maxConsecutive) return { p: 1, guard: 'consecutive_cap' }
  return { p: v, guard: 'none' }
}

/** FNV-1a 64 位 → [0,1)。同一条消息 + 同一天 → 同一个数。 */
export function hash64Unit(text) {
  const s = String(text ?? '')
  let h = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  const mask = 0xffffffffffffffffn
  for (let i = 0; i < s.length; i++) {
    h ^= BigInt(s.charCodeAt(i))
    h = (h * prime) & mask
  }
  return Number(h >> 11n) / 2 ** 53
}

/**
 * 抽签：p 是概率，不是结论。同一条消息永远同一结果。
 * @returns {{speak:boolean, draw:number}}
 */
export function drawSpeak(messageId, p, daySalt = '') {
  const draw = hash64Unit(`${messageId}|${daySalt}`)
  return { speak: draw < Number(p), draw }
}

/** 给 decisions.jsonl 用的可解释快照（审计那一列）。 */
export function explain(input, result, guard) {
  return {
    mood: clampMood(input?.mood ?? 0),
    band: result.band,
    e: Number(result.e.toFixed(3)),
    base: Number(result.base.toFixed(3)),
    must: Boolean(result.must),
    dwell_hours: Number(input?.dwellHours ?? 0),
    p: Number(result.p.toFixed(3)),
    guard: guard?.guard ?? 'none',
  }
}
