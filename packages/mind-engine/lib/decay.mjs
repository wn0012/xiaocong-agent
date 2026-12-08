// 记忆衰减（对照回响 §20.5 的 λ / 三态 / 巩固），纯函数，零依赖
//
// 三条刻意的取舍（与回响不同，写在最前面）：
//   1) **读时计算，不写回**：effective strength 由 (strength_at, λ, 天数) 现算。
//      理由：写回会造成写放大 + 与并发/事务打架，而"强度"本来就是时间函数。
//      唯一的写是 `last_access`（真被 recall 过才更新）。
//   2) **不自动删除**：回响的 simplified + 45 天 → 删除是不可逆的；
//      我们只把它标成 `simplified`（可读、可恢复），删除必须由整理调用 + 人确认。
//      这也是我们比回响更安全的地方（它是"会自动失忆的系统"）。
//   3) **巩固用"补回差距的百分比"**：S' = S + (1-S)*w。
//      回响原文是"被问到 .85 > 主动 .7"，那两个数字是保留率口径；
//      换成补差距的写法单调、有界、不会超过 1，便于测试。**这是口径差异，不是抄错。**
//
// λ 取值直接抄回响（它是按 type 实验出来的）：
//   agreement 0.005 → 半衰期 ≈139 天
//   fact      0.008 → ≈87 天
//   feeling   0.02  → ≈35 天
//   event     0.03  → ≈23 天
// 我们的 kind 只有 5 类，映射见下（这是**我们的决定**，不是回响的）。

/** 我们的 kind → λ。映射理由写在注释里。 */
export const LAMBDA_BY_KIND = {
  plan: 0.005, // 「约定/计划」= 回响的 agreement，最长寿
  relation: 0, // 「谁是谁」**永不衰减**（设计 §4.2：防"忘了甲方是谁"）。λ=0 ⇒ 半衰期 ∞
  preference: 0.02, // 「偏好」= feeling
  event: 0.03, // 「某天发生了某事」= event，最短
  other: 0.01, // 兜底
}

export const ACTIVE_FLOOR = 0.35
export const DORMANT_FLOOR = 0.1
export const SIMPLIFY_DAYS = 21 // 掉出 active 且这么久没被想起 → simplified
export const DELETE_DAYS = 45 // 仅用于"建议删除"，不自动删
export const IMPORTANCE_SLOWDOWN = 0.3 // importance=1 时 λ 降 30%

export const KIND_CN = { plan: '计划/约定', relation: '关系/事实', preference: '偏好', event: '事件', other: '其他' }

export function lambdaFor(kind, importance = 0.5) {
  const base = LAMBDA_BY_KIND[kind] ?? LAMBDA_BY_KIND.other
  const imp = Math.min(1, Math.max(0, Number(importance) || 0))
  return base * (1 - IMPORTANCE_SLOWDOWN * imp)
}

/** 半衰期（天）= ln2 / λ_eff */
export function halfLifeDays(kind, importance = 0.5) {
  return Math.LN2 / lambdaFor(kind, importance)
}

/**
 * 现算强度。
 * @param {{strengthAt?:number, days?:number, kind?:string, importance?:number}} input
 * @returns {number} 0..1
 */
export function strength({ strengthAt = 1, days = 0, kind = 'other', importance = 0.5 } = {}) {
  const s0 = Math.min(1, Math.max(0, Number(strengthAt) || 0))
  const d = Math.max(0, Number(days) || 0)
  const lam = lambdaFor(kind, importance)
  return Math.min(1, Math.max(0, s0 * Math.exp(-lam * d)))
}

/**
 * 三态。回响是"落盘状态机"，我们是"读时判定"。
 * @param {{strength:number, daysSinceAccess?:number, allowDelete?:boolean}} input
 * @returns {'active'|'dormant'|'simplified'|'deletable'}
 */
export function stateOf({ strength: s, daysSinceAccess = 0, allowDelete = false } = {}) {
  const v = Number(s) || 0
  const d = Math.max(0, Number(daysSinceAccess) || 0)
  if (v >= ACTIVE_FLOOR) return 'active'
  if (v >= DORMANT_FLOOR) return 'dormant'
  // 低于 dormant：先看"多久没被想起"
  if (d >= SIMPLIFY_DAYS) {
    if (allowDelete && d >= DELETE_DAYS) return 'deletable'
    return 'simplified'
  }
  return 'dormant'
}

/** 巩固：把差距按比例补回来。asked（被问到）补得多，proactive（她主动想起）补得少。 */
export function consolidate(s, kind = 'asked') {
  const v = Math.min(1, Math.max(0, Number(s) || 0))
  const w = kind === 'asked' ? 0.3 : 0.15
  return Math.min(1, v + (1 - v) * w)
}

/**
 * 排序键：强度 × 相关度。用于"检索结果怎么排"。
 * relevance 由检索端给（0..1），这里只管相乘 + 保证 0..1。
 */
export function rankScore(strengthValue, relevance = 1) {
  const s = Math.min(1, Math.max(0, Number(strengthValue) || 0))
  const r = Math.min(1, Math.max(0, Number(relevance) || 0))
  return s * r
}

/**
 * 反老化：**建议式**，不是硬注入。
 * 回响的做法是"每轮额外捞最久没被访问的 k 条塞进上下文"；
 * 我们改成"整理调用时给出候选"，因为我们的红线是"自动改内容要人确认"。
 * @returns {{due:boolean, reason:string}}
 */
export function reviewDue({ daysSinceAccess = 0, strength: s = 1, minDays = 30, maxStrength = 0.5 } = {}) {
  const d = Math.max(0, Number(daysSinceAccess) || 0)
  const v = Number(s) || 0
  if (d >= minDays && v <= maxStrength) return { due: true, reason: '久未想起且强度已低' }
  if (d >= minDays) return { due: true, reason: '久未想起' }
  return { due: false, reason: '' }
}
