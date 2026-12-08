// 影响度模型（impact v2）：决定一件事"记多久、忘多慢"
//
// 甲方口径（2026-11-28，两轮修正后）：
//   ① 「取决于影响程度。思考越多、影响越大、越重要，忘得越慢；没放在心上就容易淡忘。
//       整体算记性还不错的人。」
//   ② 「不是负面额外加权，是**状态极端的时候记得更牢**；负面确实比正面深刻一点，但不是主因。」
//   ③ 「**说者无意，听者有心**」——主观的主体性：同一句话，说话人觉得没什么，她可能记一辈子。
//
// 于是 v2 把三个输入分开（这是关键改动，v1 把"负面"当主因是错的）：
//
//   A. 极端程度 excursion：她的状态偏离多远（arousal 高 或 |valence| 大，**不分正负**）
//      —— 这是主因（权重 0.35）
//   B. 结构影响 stake：关系/承诺/底线/涉及甲方（权重 0.25）
//   C. 主观重要性 importance：她/整理调用认为的重要（权重 0.15）
//   负面只拿一点点额外（0.05）——"确实更深刻一些"，但不主导。
//
//   而"说者无意、听者有心"**不能靠文本判断**，只能靠她的事后反应回填：
//     她后来提起过 / 她的行为变了 / 她写进了自述 → impact 上调（subjectiveAdjust）
//     说话人语气再重，她没当回事（没提过、行为没变）→ impact 不会被抬高
//
//   之后"思考越多越难忘"用累积项（reinforceImpact）表达；
//   保留时长 = base(kind) × (0.35 + 6.15·impact^1.5)，λ = ln2 / T_half。
//
// 三条边界：relation 永不衰减；反刍只加深记忆、不加深情绪；所有入参防御，绝不 NaN。

export const clamp01 = (x) => {
  const v = Number(x)
  if (!Number.isFinite(v)) return 0
  return v < 0 ? 0 : v > 1 ? 1 : v
}

/** 各类型的"基准半衰期"（天）。2026-11-28 按甲方手感**整体减半**。 */
export const BASE_HALFLIFE_DAYS = {
  plan: 69.5, // 约定/计划（原 139，减半）
  relation: Infinity, // 谁是谁：永不衰减
  preference: 17.5, // 偏好（原 35）
  event: 10.5, // 事件（原 21）
  other: 34.5, // 兜底（原 69）
}

/** 时间放大倍数：impact=0 → 0.35×；impact=1 → 6.5×；指数 1.5（低端忘得快、高端拉得长） */
export const SCALE_MIN = 0.35
export const SCALE_MAX = 6.5
export const IMPACT_EXPONENT = 1.5

export const IMPACT_WEIGHTS = {
  baseline: 0.1,
  excursion: 0.35, // 主因：她当时的状态有多极端
  stake: 0.25, // 结构影响：关系/承诺/底线
  importance: 0.15, // 主观重要性
  negativeBias: 0.05, // 负面只多一点点
}

/** 主观回填的权重（说者无意听者有心） */
export const SUBJECTIVE_WEIGHTS = {
  mentioned: 0.1, // 每被她自己提起 1 次
  mentionedCap: 3, // 最多算 3 次
  behaviorChanged: 0.35, // 她的行为真的因此变了（比"只是提起几次"更重）
  inSelfNarrative: 0.2, // 她把它写进了自述
}

/**
 * A. 极端程度：不分正负。取 arousal 与 |valence| 的较大者，
 * 并给"两者都高"一点点额外（又激动又强烈 = 更极端）。
 * 也接受"变化量"（deltaArousal / deltaValence）：被戳到时，波动比绝对值更能说明问题。
 */
export function extremityOf({ arousal = 0, valence = 0, deltaArousal = 0, deltaValence = 0 } = {}) {
  const a = clamp01(arousal)
  const v = clamp01(Math.abs(Number.isFinite(Number(valence)) ? Number(valence) : 0))
  const da = clamp01(Math.abs(Number.isFinite(Number(deltaArousal)) ? Number(deltaArousal) : 0))
  const dv = clamp01(Math.abs(Number.isFinite(Number(deltaValence)) ? Number(deltaValence) : 0))
  const level = Math.max(a, v, da, dv)
  const bothHigh = Math.min(Math.max(a, da), Math.max(v, dv)) // 两个维度的较小者
  return clamp01(level + 0.1 * bothHigh)
}

/**
 * 编码时算 impact（只看"她那边的状态 + 结构影响"，不读文本语气）。
 * @param {{arousal?:number, valence?:number, deltaArousal?:number, deltaValence?:number,
 *          stake?:number, importance?:number}} input
 */
export function impactAtEncode({ arousal = 0, valence = 0, deltaArousal = 0, deltaValence = 0, stake = 0, importance = 0.5 } = {}) {
  const w = IMPACT_WEIGHTS
  const exc = extremityOf({ arousal, valence, deltaArousal, deltaValence })
  const s = clamp01(stake)
  const imp = clamp01(importance)
  const val = Number.isFinite(Number(valence)) ? Math.max(-1, Math.min(1, Number(valence))) : 0
  const neg = val < 0 ? Math.abs(val) : 0
  const raw = w.baseline + w.excursion * exc + w.stake * s + w.importance * imp + w.negativeBias * neg
  return clamp01(raw)
}

/**
 * C. 主观回填见文件后半（关系敏感度版）。此处保留的唯一一句话：
 * 它只看"她的事后行为"，不看"说话人语气"。
 */

/** "思考越多记越久"：每次被想起/被琢磨，impact 向 1 靠近（边际递减）。 */
export function reinforceImpact(impact, n = 0, k = 0.35) {
  const base = clamp01(impact)
  const times = Math.max(0, Math.floor(Number(n) || 0))
  if (times === 0) return base
  const kk = Number.isFinite(Number(k)) && Number(k) > 0 ? Number(k) : 0.35
  return clamp01(1 - (1 - base) * Math.exp(-kk * times))
}

/** 由 kind + impact 算半衰期（天）。relation → Infinity。 */
export function halfLifeDaysFor(kind, impact) {
  const base = BASE_HALFLIFE_DAYS[kind] ?? BASE_HALFLIFE_DAYS.other
  if (!Number.isFinite(base)) return Infinity
  const x = clamp01(impact)
  return base * (SCALE_MIN + (SCALE_MAX - SCALE_MIN) * Math.pow(x, IMPACT_EXPONENT))
}

/** 由半衰期算 λ；非有限值 → 0（永不衰减） */
export function lambdaFromHalfLife(halfLifeDays) {
  const t = Number(halfLifeDays)
  if (!Number.isFinite(t) || t <= 0) return 0
  return Math.LN2 / t
}

/** 一步到位：kind + impact → λ */
export function lambdaForImpact(kind, impact) {
  return lambdaFromHalfLife(halfLifeDaysFor(kind, impact))
}

/**
 * B. 结构影响分量：关系/承诺/底线/是否涉及甲方。
 * 说话人的分量**不是按"甲方/路人"两档拍**，而是由**关系**给：
 * 同一句话，陌生人说和关系近的人说，对她的分量完全不同。
 */
export const RELATION_TIERS = [
  { id: 'owner', label: '主人', weight: 1.0 },
  { id: 'close', label: '很亲近的人', weight: 0.85 },
  { id: 'friend', label: '熟人', weight: 0.6 },
  { id: 'group', label: '同群的人', weight: 0.35 },
  { id: 'stranger', label: '陌生人', weight: 0.15 },
]

/** 接受档位名或 0..1 的连续值（关系是会长的，所以也允许连续） */
export function relationshipWeight(relationship) {
  if (typeof relationship === 'string') {
    const tier = RELATION_TIERS.find((t) => t.id === relationship)
    return tier ? tier.weight : 0.35
  }
  return clamp01(relationship ?? 0)
}

/** 由连续的"熟悉度"给档位（0 = 陌生，1 = 主人） */
export function relationshipTier(score) {
  const s = clamp01(score)
  if (s >= 0.95) return 'owner'
  if (s >= 0.75) return 'close'
  if (s >= 0.5) return 'friend'
  if (s >= 0.25) return 'group'
  return 'stranger'
}

export function stakeOf({ kind = 'other', aboutOwner = false, isPromise = false, touchesRedline = false, speakerWeight = 0, relationship = undefined } = {}) {
  let s = 0
  if (kind === 'relation') s += 0.35
  if (kind === 'plan') s += 0.25
  if (aboutOwner) s += 0.25
  if (isPromise) s += 0.3
  if (touchesRedline) s += 0.4
  // 说话人分量：关系越近越重（关系可以是档位名，也可以是 0..1 的状态量）。
  // 系数 0.45 是 2026-11-28 调的——0.25 时"主人说的"和"陌生人说的"几乎没差别，不符合"取决于关系"。
  const rel = relationship === undefined ? clamp01(speakerWeight) : relationshipWeight(relationship)
  s += 0.45 * rel
  return clamp01(s)
}

/**
 * C. 主观回填——"说者无意，听者有心"的唯一正确来源：**她的事后行为**。
 * 关系越近，同样一句"被记住"的可能性越大 → 敏感度随关系上升。
 * @param {number} impact
 * @param {{mentioned?:number, behaviorChanged?:boolean, inSelfNarrative?:boolean, relationship?:string|number}} signals
 */
export function subjectiveAdjust(impact, signals = {}) {
  const base = clamp01(impact)
  const sw = SUBJECTIVE_WEIGHTS
  const mentioned = Math.max(0, Math.min(sw.mentionedCap, Math.floor(Number(signals?.mentioned) || 0)))
  const rel = signals?.relationship === undefined ? 0.35 : relationshipWeight(signals.relationship)
  const sensitivity = 0.5 + 0.5 * rel // 0.5 ~ 1.0
  let add = sw.mentioned * mentioned
  if (signals?.behaviorChanged === true) add += sw.behaviorChanged
  if (signals?.inSelfNarrative === true) add += sw.inSelfNarrative
  return clamp01(base + add * sensitivity)
}

// ── 遗忘曲线 ────────────────────────────────────────────────────────────────
// 真实遗忘曲线三件事：① 单条是"陡降 + 长尾"；② 每回想一次，下一次衰减变慢（间隔效应）；
// ③ 不同记忆衰减速度不同，叠在一起才是那条漂亮曲线。
//
// 我们的做法：单条用指数（可解释），**回想次数拉伸半衰期**（间隔重复），
// 整体曲线=一堆不同速度的记忆叠加（所以形状自然有陡降+长尾，不靠一个怪公式）。

export const SPACING = { mult: 1.8, cap: 6.5 }

/** 间隔效应：被想起 n 次后，半衰期放大多少倍（有上限，防止无限膨胀） */
export function spacingFactor(recalls = 0) {
  const n = Math.max(0, Math.floor(Number(recalls) || 0))
  if (n === 0) return 1
  return Math.min(SPACING.cap, Math.pow(SPACING.mult, n))
}

/** 有效半衰期 = 影响度决定的半衰期 × 间隔效应 */
export function effectiveHalfLife({ kind = 'other', impact = 0, recalls = 0 } = {}) {
  const base = halfLifeDaysFor(kind, impact)
  if (!Number.isFinite(base)) return Infinity
  return base * spacingFactor(recalls)
}

/** 遗忘曲线：经过 elapsedDays 后还剩多少（1 = 全记得，0.5 = 只剩一半） */
export function retention({ kind = 'other', impact = 0, recalls = 0, elapsedDays = 0 } = {}) {
  const t = effectiveHalfLife({ kind, impact, recalls })
  if (!Number.isFinite(t)) return 1
  const d = Math.max(0, Number(elapsedDays) || 0)
  return Math.pow(2, -d / t)
}

/** 曲线的斜率感：多久之后剩 30%（方便"模糊"和"忘记"的分界） */
export function daysUntilRetention(level, { kind = 'other', impact = 0, recalls = 0 } = {}) {
  const want = Math.min(0.999, Math.max(0.001, Number(level) || 0.3))
  const t = effectiveHalfLife({ kind, impact, recalls })
  if (!Number.isFinite(t)) return Infinity
  return (-Math.log2(want)) * t
}

/** 给甲方看的"手感"：这条预计记多久 */
export function describeRetention({ kind = 'other', impact = 0 } = {}) {
  const t = halfLifeDaysFor(kind, impact)
  const i = Number(clamp01(impact).toFixed(2))
  if (!Number.isFinite(t)) {
    return { impact: i, halfLifeDays: null, human: '不会淡忘（关系类：谁是谁永远记得）' }
  }
  const days = Math.round(t)
  let human
  if (days <= 3) human = `几乎转头就忘（≈${days} 天减半）`
  else if (days <= 7) human = `一周内就模糊了（≈${days} 天减半）`
  else if (days <= 14) human = `大约一两周还清楚，之后淡下去（≈${days} 天减半）`
  else if (days <= 45) human = `一个月上下还记得，之后掉细节（≈${days} 天减半）`
  else if (days <= 180) human = `几个月内都清楚（≈${days} 天减半）`
  else if (days <= 730) human = `一两年内都记得（≈${days} 天减半）`
  else human = `很久都不会忘（≈${days} 天减半）`
  return { impact: i, halfLifeDays: days, human }
}

/** 打一张手感表 */
export function retentionTable(kind = 'event', steps = [0, 0.2, 0.4, 0.6, 0.8, 1]) {
  return steps.map((impact) => ({ kind, impact, ...describeRetention({ kind, impact }) }))
}
