// 关系状态量（relation）：会涨、会掉、会因冷落而淡
//
// 甲方口径（2026-11-28）：
//   「关系也应该有增减，是一个状态量，但是**主人的减弱会慢，增加会快**（特殊设计）。」
//
// 三条设计要点：
//   1) 关系是**状态**，不是档位：每个人一个 0..1 的分数，随互动涨落；档位只是它的"读数"。
//   2) **涨跌不对称**：越往上越难涨（× (1-r)），越熟时掉得越疼（× r）；
//      这样不会"一次互动就满分"，也不会"一次冲突就归零"。
//   3) **主人特殊**：上涨系数大、下跌系数小、冷落衰减极慢、且有地板（不会掉到陌生人水平）。
//
// 四条边界：
//   - 分数恒在 [floor, 1]；带 NaN 防御；
//   - 冷落衰减向 floor 收敛，永不跌破 floor；
//   - "涨得快/掉得慢"只对主人开，其他人按各自速率；
//   - 关系分数最终喂给 impact 模型（stake + 主观敏感度），不直接改行为。

import { clamp01 } from './impact.mjs'

/** 各角色的速率。up/down 是单次互动的最大幅度，decayPerDay 是冷落时的每日衰减率。 */
export const ROLE_RATES = {
  owner: { up: 0.35, down: 0.08, decayPerDay: 0.002, floor: 0.75, label: '主人' },
  close: { up: 0.22, down: 0.14, decayPerDay: 0.006, floor: 0.15, label: '很亲近的人' },
  friend: { up: 0.18, down: 0.16, decayPerDay: 0.01, floor: 0.1, label: '熟人' },
  group: { up: 0.14, down: 0.18, decayPerDay: 0.014, floor: 0.05, label: '同群的人' },
  stranger: { up: 0.1, down: 0.2, decayPerDay: 0.02, floor: 0, label: '陌生人' },
}

export const DEFAULT_ROLE = 'group'
export const DEFAULT_SCORE = 0.35

export function ratesOf(role) {
  return ROLE_RATES[role] ?? ROLE_RATES[DEFAULT_ROLE]
}

/** 分数 → 读数字（档位）。阈值与 impact.relationshipTier 保持一致。 */
export function tierOfScore(score) {
  const s = clamp01(score)
  if (s >= 0.95) return 'owner'
  if (s >= 0.75) return 'close'
  if (s >= 0.5) return 'friend'
  if (s >= 0.25) return 'group'
  return 'stranger'
}

/**
 * 一次互动带来的关系变化。
 * @param {number} score 当前分数
 * @param {{kind?:'positive'|'negative'|'neutral', weight?:number, role?:string}} input
 *        weight 0..1：这次互动有多重（一句谢谢 vs 一次深谈）
 * @returns {number} 新分数
 */
export function nudgeRelation(score, { kind = 'neutral', weight = 1, role = DEFAULT_ROLE } = {}) {
  const r = ratesOf(role)
  let s = clamp01(score)
  const w = clamp01(weight)
  if (kind === 'neutral' || w === 0) return Math.max(r.floor, s)

  if (kind === 'positive') {
    // 越往上越难涨：每次最多补 "剩余空间的一半"
    s = s + r.up * w * (1 - s)
  } else if (kind === 'negative') {
    // 越亲的时候掉得越疼：按当前分数比例掉，但不会一次归零
    s = s - r.down * w * s
  }
  return Math.min(1, Math.max(r.floor, s))
}

/**
 * 冷落衰减：长时间没互动，关系向 floor 收敛（**永不跌破 floor**）。
 * @param {number} score
 * @param {{daysIdle?:number, role?:string}} input
 */
export function decayRelation(score, { daysIdle = 0, role = DEFAULT_ROLE } = {}) {
  const r = ratesOf(role)
  const s = Math.max(r.floor, clamp01(score))
  const d = Math.max(0, Number(daysIdle) || 0)
  if (d === 0) return s
  const lam = r.decayPerDay
  const next = r.floor + (s - r.floor) * Math.exp(-lam * d)
  return Math.min(1, Math.max(r.floor, next))
}

/**
 * 主人的特殊设计，单独给一个可读的说明（给文档/验收用）。
 * 主人：涨得快（up 0.35 vs 同群 0.14）、掉得慢（down 0.08 vs 同群 0.18）、
 *       冷落衰减极慢（0.002/天 ≈ 346 天减半 vs 同群 ≈ 49 天）、地板 0.6。
 */
export function describeRole(role) {
  const r = ratesOf(role)
  const halfLife = r.decayPerDay > 0 ? Math.LN2 / r.decayPerDay : Infinity
  return {
    role,
    label: r.label,
    up: r.up,
    down: r.down,
    floor: r.floor,
    idleHalfLifeDays: Number.isFinite(halfLife) ? Math.round(halfLife) : null,
    riseVsFall: Number((r.up / Math.max(1e-9, r.down)).toFixed(1)),
  }
}

/** 关系读数：给日志/面板用的一句话 */
export function describeRelation(score, role = DEFAULT_ROLE) {
  const s = clamp01(score)
  const tier = tierOfScore(s)
  const label = ratesOf(tier).label
  return { score: Number(s.toFixed(2)), tier, label, human: `关系 ${s.toFixed(2) || '0'}（${label}）` }
}

// ── 维度划分：关系属于"人"，不属于"群" ─────────────────────────────────────
// 甲方口径（2026-11-28）：
//   「对个人的关系可以不用区分群聊还是私聊，本身就是看 ID 识别的。
//     群聊只是单独分了一个「群聊印象」和「流入率」。
//     群聊只有聊过的人建档关系。关系可以被淡化遗忘。」
//
// 所以：**关系的键只有 uin，不带 route**。同一个人在群里和私聊里是同一份关系。
// 群那一层是另外两个东西（都不在关系表里）：
//   · 群聊印象：她对这个群的主观印象（属于群，会更新）
//   · 流入率：这个群的消息有多少进模型（工程参数，属进入闸）

/** 关系键：只认 uin，归一化成字符串（数字/字符串同一个键） */
export function relationKey(uin) {
  if (uin === null || uin === undefined) return null
  const s = String(uin).trim()
  return s.length === 0 ? null : `u:${s}`
}

/**
 * 建档规则：**只有聊过的人才建档**。
 * 群里几百人，不能人人一份关系记录；有互动（≥1 次）才建。
 * @param {{interactions?:number}} input
 */
export function shouldCreateRelation({ interactions = 0 } = {}) {
  return Math.floor(Number(interactions) || 0) >= 1
}

/**
 * 两级生命周期（甲方 2026-11-28 定）：
 *   · **60 天**没互动且分数淡到底 → **归档**（不参与，可唤醒）
 *   · **180 天**没互动且分数淡到底 → **可删除**（"可以删除"，但仍要显式确认，不自动删）
 */
export const ARCHIVE_POLICY = {
  minScore: 0.08,
  minIdleDays: 60,
}

export const DELETE_POLICY = {
  minIdleDays: 180,
}

/**
 * 淡化 + 判断归档/可删除。
 * 主人**永不归档、永不删除**；没建过档的人不参与；
 * "可删除"只是标记，真正删除要 `confirmDelete()`（符合"不可逆动作要人确认"）。
 * @param {{score:number, daysIdle?:number, role?:string, minted?:boolean}} input
 */
export function fadeAndArchive({ score, daysIdle = 0, role = DEFAULT_ROLE, minted = false } = {}) {
  const faded = decayRelation(score, { daysIdle, role })
  const d = Math.max(0, Number(daysIdle) || 0)
  const tier = tierOfScore(faded)
  const low = faded < ARCHIVE_POLICY.minScore

  if (role === 'owner') {
    return { score: faded, archive: false, deletable: false, reason: 'owner_never_archived', human: '主人：永不归档、永不删除' }
  }
  if (!minted) {
    return { score: faded, archive: false, deletable: false, reason: 'never_chatted', human: '没聊过：本来就没建档' }
  }

  const canDelete = low && d >= DELETE_POLICY.minIdleDays
  const canArchive = low && d >= ARCHIVE_POLICY.minIdleDays

  let reason
  if (canDelete) reason = 'deletable'
  else if (canArchive) reason = 'archived'
  else if (low) reason = 'faded_but_recent'
  else reason = 'above_threshold'

  const human = canDelete
    ? `已淡到 ${faded.toFixed(2)} 且 ${d} 天没互动 → 归档满期，可删除（需确认）`
    : canArchive
      ? `已淡到 ${faded.toFixed(2)} 且 ${d} 天没互动 → 归档（${DELETE_POLICY.minIdleDays} 天后可删除；期间被叫到就能唤醒）`
      : low
        ? `分数低（${faded.toFixed(2)}）但才 ${d} 天没互动 → 暂不归档`
        : `保留（${faded.toFixed(2)}，${tier}）`

  return { score: faded, archive: canArchive, deletable: canDelete, reason, human }
}

/**
 * 真正删除的闸：只有"可删除" + 显式确认才放行。
 * 调用方（整理调用/维护脚本）必须自己先备份，再传 confirmed:true。
 */
export function confirmDelete({ deletable = false, confirmed = false } = {}) {
  if (!deletable) return { delete: false, reason: 'not_deletable' }
  if (confirmed !== true) return { delete: false, reason: 'needs_confirmation' }
  return { delete: true, reason: 'confirmed' }
}

/** 被再次互动唤醒：归档的关系重新激活，分数从 floor 往上抬一格 */
export function reviveRelation(score, { role = DEFAULT_ROLE } = {}) {
  const r = ratesOf(role)
  const s = Math.max(r.floor, clamp01(score))
  return { score: nudgeRelation(s, { kind: 'positive', weight: 0.5, role }), revived: true }
}
