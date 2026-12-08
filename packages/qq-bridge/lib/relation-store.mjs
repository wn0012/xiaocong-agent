/**
 * relation-store.mjs —— **关系档案**：把"关系分"从设计稿变成可读写的状态量。
 *
 * 甲方口径（2026-11-28）：「关系也应该有增减，是一个状态量，但是**主人的减弱会慢、
 * 增加会快**（特殊设计）。」「只有聊过的人才建档。关系可以被淡化遗忘。」
 *
 * 三件事：
 *   1) **一张表**：`uin → {score, name, lastSeenAt, lastUpAt, lastDownAt, interactions}`，
 *      落盘 `dataDir/relations.json`（重启不丢；坏文件不崩、改名留证后用空表重建）。
 *   2) **读数**：`tierOf(score)` 把 0..1 的分数读成 owner/close/friend/group/none，
 *      阈值与 focus.mjs 的 `tierFromScore` / 任务书 §A 完全一致。
 *   3) **涨落**：`record()` 涨/跌，`decay()` 冷落衰减；主人恒 owner 且永不掉到 0.75 以下。
 *
 * ── 与 lab 里 `persona-v2/lib/relation.mjs` 的关系（重要） ──────────────────
 * 桥是**独立部署的插件包**（服务器上是 `C:\xiaocong\plugins\xiaocong-bridge`），
 * 包里不能出现 `../../lib/...` 这类跨包依赖（这个仓库里从来没有过，task-10 也明确
 * "不要 import mind 包"）。所以本模块里放的是 relation.mjs 那几条公式的**逐项等价实现**：
 *
 *   | 项目            | relation.mjs                       | 这里                        |
 *   | --------------- | ---------------------------------- | --------------------------- |
 *   | 主人档速率      | ROLE_RATES.owner  up .35 down .08   | RATES.owner 同值             |
 *   |                 | decayPerDay .002 floor .75          | 同值                        |
 *   | 群友档速率      | ROLE_RATES.group  up .14 down .18   | RATES.group 同值             |
 *   |                 | decayPerDay .014 floor .05          | 同值                        |
 *   | 正向            | s + up·w·(1-s)                      | nudgeScore 同式              |
 *   | 负向            | s - down·w·s                        | nudgeScore 同式              |
 *   | 冷落            | floor + (s-floor)·e^(-λ·days)       | decayScore 同式              |
 *   | 分档            | tierOfScore（≥.95 owner / .75 close | tierOf（owner 由角色决定，   |
 *   |                 | / .5 friend / .25 group / else）     | 其余阈值相同；stranger→none） |
 *
 * 有意的差异（都在报告里写过）：
 *   · 只用两档速率（主人 / 群友），其余档位本轮不接；
 *   · 'stranger' 在本包里叫 `'none'`（对齐 focus.mjs 与任务书 §A）；
 *   · 主人**恒为 owner**、且地板 0.75 —— 分数不允许把他读成 group；
 *   · 落盘 / 500 条上限 / 坏文件重建 / 防膨胀这些"状态"逻辑是纯函数库里没有的。
 *
 * 零外部依赖（只用 node:fs / node:path），任何坏输入都不抛错。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

const DAY_MS = 86_400_000

/** 两档速率（数值逐项等于 persona-v2/lib/relation.mjs 的 ROLE_RATES.owner / .group）。 */
export const RATES = {
  owner: { up: 0.35, down: 0.08, decayPerDay: 0.002, floor: 0.75 },
  group: { up: 0.14, down: 0.18, decayPerDay: 0.014, floor: 0.05 },
}

/** 初始分：主人 0.75；非主人 0.35（群里首互动 = 同群档）；私聊首互动 0.15（= 无档）。 */
export const INITIAL_SCORE = { owner: 0.75, group: 0.35, private: 0.15 }

/** 分档阈值（任务书 §A / focus.mjs tierFromScore）。 */
export const TIER_THRESHOLDS = [
  { tier: 'close', min: 0.75 },
  { tier: 'friend', min: 0.5 },
  { tier: 'group', min: 0.25 },
]
export const TIERS = ['owner', 'close', 'friend', 'group', 'none']

/** 防膨胀：最多 500 条，超出丢最久未见的。 */
export const RELATION_MAX_ENTRIES = 500
/** 落盘版本号（将来加字段时用来迁移；读不懂的版本按空表重建）。 */
export const RELATION_FILE_VERSION = 1

const clamp01 = (value) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return n < 0 ? 0 : n > 1 ? 1 : n
}

const numOr = (value, fallback) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 主人 / 群友两档速率。 */
export function ratesFor(isOwner) {
  return isOwner ? RATES.owner : RATES.group
}

/**
 * 分数 → 档位读数（**主人恒 owner**）。
 * 0.24→none、0.25→group、0.49→group、0.50→friend、0.74→friend、0.75→close。
 */
export function tierOf(score, { owner = false } = {}) {
  if (owner) return 'owner'
  const s = clamp01(score)
  for (const row of TIER_THRESHOLDS) {
    if (s >= row.min) return row.tier
  }
  return 'none'
}

/** 一次互动的分数变化（等价于 relation.mjs 的 nudgeRelation，weight 固定 1）。 */
export function nudgeScore(score, { positive = true, isOwner = false } = {}) {
  const rates = ratesFor(isOwner)
  // 与 relation.mjs 一致：先按 0..1 夹，算完再往 floor 夹（低分起步的人一步就回到 floor）
  const s = clamp01(score)
  const next = positive ? s + rates.up * (1 - s) : s - rates.down * s
  return Math.min(1, Math.max(rates.floor, next))
}

/** 冷落衰减（等价于 relation.mjs 的 decayRelation）：向 floor 收敛，永不跌破 floor。 */
export function decayScore(score, { daysIdle = 0, isOwner = false } = {}) {
  const rates = ratesFor(isOwner)
  const s = Math.max(rates.floor, clamp01(score))
  const days = Math.max(0, numOr(daysIdle, 0))
  if (days === 0) return s
  const next = rates.floor + (s - rates.floor) * Math.exp(-rates.decayPerDay * days)
  return Math.min(1, Math.max(rates.floor, next))
}

/** 首次建档的分数：主人 0.75 / 群里 0.35 / 私聊 0.15。 */
export function initialScore({ isOwner = false, scene = 'group' } = {}) {
  if (isOwner) return INITIAL_SCORE.owner
  const raw = String(scene ?? '').toLowerCase()
  return raw === 'private' ? INITIAL_SCORE.private : INITIAL_SCORE.group
}

/** uin 归一化：数字与字符串同一个键；空值 → null（不建档）。 */
export function relationKey(uin) {
  if (uin === null || uin === undefined) return null
  const key = String(uin).trim()
  return key.length === 0 ? null : key
}

function cleanName(name) {
  const text = typeof name === 'string' ? name.trim() : ''
  return text ? text.slice(0, 40) : ''
}

/** 一条档案的对外形状（深拷贝，调用方改不动内部状态）。 */
function cloneEntry(entry) {
  if (!entry) return null
  return {
    uin: entry.uin,
    name: entry.name,
    score: entry.score,
    lastSeenAt: entry.lastSeenAt,
    lastUpAt: entry.lastUpAt,
    lastDownAt: entry.lastDownAt,
    lastDecayedAt: entry.lastDecayedAt,
    interactions: entry.interactions,
    owner: entry.owner,
    note: entry.note ?? undefined,
  }
}

/**
 * 关系档案（内存 Map + 落盘 JSON）。
 *
 * 用法：
 *   const store = new RelationStore({ filePath, ownerUins, logger, now })
 *   await store.load()                                  // 读回落盘（不存在/坏了都只是空表）
 *   store.record({ uin, name, isOwner, positive: true }) // 涨/跌
 *   store.tierFor({ uin, isOwner })                      // → 'owner'|'close'|...|null
 *   store.decay(now)                                     // 冷落衰减
 *   store.snapshot()                                     // 给 qq_bridge_status
 *
 * 所有方法对坏输入（null/NaN/未知 uin）都不抛错：
 * 该返回 null 的返回 null，该跳过的跳过。
 */
export class RelationStore {
  constructor({
    filePath = '',
    ownerUins = [],
    maxEntries = RELATION_MAX_ENTRIES,
    enabled = true,
    now = Date.now,
    logger = () => {},
  } = {}) {
    this.filePath = typeof filePath === 'string' && filePath.trim() ? path.resolve(filePath) : ''
    this.maxEntries = Math.max(1, Math.round(numOr(maxEntries, RELATION_MAX_ENTRIES)))
    this.enabled = enabled !== false
    this.now = typeof now === 'function' ? now : Date.now
    this.logger = typeof logger === 'function' ? logger : () => {}
    this.ownerUins = new Set(
      (Array.isArray(ownerUins) ? ownerUins : ownerUins == null ? [] : [ownerUins])
        .map((uin) => String(uin ?? '').trim())
        .filter(Boolean),
    )
    /** @type {Map<string, object>} uin → entry */
    this.entries = new Map()
    this.initPromise = null
    this.writeChain = Promise.resolve()
    this.mutations = 0
    this.warnedOnce = new Set()
  }

  /* ------------------------------------------------------------- 读盘 */

  /** 读回落盘（幂等；只在第一次真读）。坏文件：改名留证 → 空表重建，绝不抛错。 */
  load() {
    if (!this.initPromise) this.initPromise = this.#load()
    return this.initPromise
  }

  async #load() {
    if (!this.filePath) return this
    let raw
    try {
      raw = await fs.readFile(this.filePath, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') this.#warnOnce('load', `[relation] 读不到档案，按空表开始: ${error?.message ?? error}`)
      return this
    }
    let data = null
    try {
      data = JSON.parse(raw)
    } catch {
      data = null
    }
    const rows = Array.isArray(data?.relations)
      ? data.relations
      : data?.relations && typeof data.relations === 'object'
        ? Object.values(data.relations)
        : null
    if (!rows) {
      // 坏 JSON / 认不出的形状：改名留证（不删用户文件），再用空表继续。
      const backupPath = `${this.filePath}.corrupt-${Date.now()}`
      try {
        await fs.rename(this.filePath, backupPath)
        this.logger(`[relation] 档案损坏，已改名留证: ${backupPath}`)
      } catch (error) {
        this.logger(`[relation] 档案损坏且无法改名: ${error?.message ?? error}`)
      }
      return this
    }
    for (const row of rows) {
      const key = relationKey(row?.uin)
      if (!key) continue
      const isOwner = row?.owner === true || this.ownerUins.has(key)
      this.entries.set(key, {
        uin: key,
        name: cleanName(row?.name),
        score: clamp01(row?.score ?? initialScore({ isOwner, scene: row?.scene })),
        lastSeenAt: numOr(row?.lastSeenAt, 0),
        lastUpAt: numOr(row?.lastUpAt, 0),
        lastDownAt: numOr(row?.lastDownAt, 0),
        lastDecayedAt: numOr(row?.lastDecayedAt, 0),
        interactions: Math.max(0, Math.round(numOr(row?.interactions, 0))),
        owner: isOwner,
        note: typeof row?.note === 'string' ? row.note.slice(0, 200) : undefined,
      })
    }
    this.#trim()
    return this
  }

  /* ------------------------------------------------------------- 写盘 */

  #warnOnce(tag, message) {
    if (this.warnedOnce.has(tag)) return
    this.warnedOnce.add(tag)
    this.logger(message)
  }

  /** 落盘（串行、原子：先写 .tmp 再 rename；失败只告警一次，不影响回复）。 */
  #persist() {
    if (!this.filePath) return this.writeChain
    const payload = JSON.stringify(
      {
        version: RELATION_FILE_VERSION,
        updatedAt: new Date(numOr(this.now(), Date.now())).toISOString(),
        relations: [...this.entries.values()].map((entry) => cloneEntry(entry)),
      },
      null,
      2,
    )
    this.writeChain = this.writeChain
      .catch(() => {})
      .then(async () => {
        const dir = path.dirname(this.filePath)
        const tmp = `${this.filePath}.${process.pid}.tmp`
        try {
          await fs.mkdir(dir, { recursive: true })
          await fs.writeFile(tmp, payload, 'utf8')
          await fs.rename(tmp, this.filePath)
        } catch (error) {
          this.#warnOnce('persist', `[relation] 落盘失败（不影响回复）: ${error?.message ?? error}`)
          try {
            await fs.rm(tmp, { force: true })
          } catch {
            /* 删不掉临时文件也无所谓 */
          }
        }
      })
    return this.writeChain
  }

  /** 等落盘刷完（测试/退出用）。 */
  flush() {
    return this.writeChain.then(() => undefined).catch(() => undefined)
  }

  /* ------------------------------------------------------------- 状态 */

  get size() {
    return this.entries.size
  }

  get(uin) {
    const key = relationKey(uin)
    if (!key) return null
    return cloneEntry(this.entries.get(key))
  }

  /** 超出上限：丢最久未见（lastSeenAt 最小）的。 */
  #trim() {
    if (this.entries.size <= this.maxEntries) return
    const rows = [...this.entries.values()].sort((a, b) => a.lastSeenAt - b.lastSeenAt)
    const drop = this.entries.size - this.maxEntries
    for (let i = 0; i < drop; i += 1) this.entries.delete(rows[i].uin)
  }

  /**
   * 记一次互动。
   *   positive: true  → 涨（up）
   *   positive: false → 跌（down）
   *   positive 缺省   → 只更新 lastSeenAt / name（不计分）
   * 第一次见到这个人 → 先按初始分建档（主人 .75 / 群里 .35 / 私聊 .15），再算这次互动。
   *
   * @returns {object|null} 该人的档案（拷贝）；uin 非法或档案关闭 → null
   */
  record({ uin, name, isOwner, positive, now, scene, note } = {}) {
    if (!this.enabled) return null
    const key = relationKey(uin)
    if (!key) return null
    const at = numOr(now, numOr(this.now(), Date.now()))
    const owner = isOwner === true || this.ownerUins.has(key)

    let entry = this.entries.get(key)
    if (!entry) {
      entry = {
        uin: key,
        name: '',
        score: initialScore({ isOwner: owner, scene }),
        lastSeenAt: at,
        lastUpAt: 0,
        lastDownAt: 0,
        lastDecayedAt: 0,
        interactions: 0,
        owner,
      }
      this.entries.set(key, entry)
    }
    // 主人身份以"当前配置"为准（ownerUins 变了也能纠正过来）
    entry.owner = owner
    const cleaned = cleanName(name)
    if (cleaned) entry.name = cleaned
    if (typeof note === 'string' && note.trim()) entry.note = note.trim().slice(0, 200)
    entry.lastSeenAt = at

    if (positive === true) {
      entry.score = nudgeScore(entry.score, { positive: true, isOwner: owner })
      entry.lastUpAt = at
      entry.interactions += 1
    } else if (positive === false) {
      entry.score = nudgeScore(entry.score, { positive: false, isOwner: owner })
      entry.lastDownAt = at
      entry.interactions += 1
    }

    this.mutations += 1
    this.#trim()
    this.#persist()
    return cloneEntry(entry)
  }

  /**
   * 冷落衰减：按 `max(lastSeenAt, 上次衰减时间) → now` 的 idle 天数衰减（指数，向 floor 收敛）。
   * **幂等**：同一个 now 反复调用不会二次衰减（只衰减"上次之后新增的天数"）。
   * @returns {{decayed:number, changed:number}}
   */
  decay(now) {
    if (!this.enabled) return { decayed: 0, changed: 0 }
    const at = numOr(now, numOr(this.now(), Date.now()))
    let changed = 0
    for (const entry of this.entries.values()) {
      const from = Math.max(numOr(entry.lastSeenAt, 0), numOr(entry.lastDecayedAt, 0))
      const days = Math.max(0, (at - from) / DAY_MS)
      if (days <= 0) continue
      const next = decayScore(entry.score, { daysIdle: days, isOwner: entry.owner === true })
      entry.lastDecayedAt = at
      if (Math.abs(next - entry.score) > 1e-12) {
        entry.score = next
        changed += 1
      }
    }
    if (changed > 0) {
      this.mutations += 1
      this.#persist()
    }
    return { decayed: this.entries.size, changed }
  }

  /**
   * 档位读数。
   * **没建过档 → null**（交给专注窗口的 `tier:'auto'` 按场景推断，
   * 这样私聊第一次就说话的人不会被凭空升成"同群档"）。
   * 主人恒 owner。
   */
  tierFor({ uin, isOwner, scene } = {}) {
    const key = relationKey(uin)
    if (isOwner === true || (key && this.ownerUins.has(key))) return 'owner'
    if (!key) return null
    const entry = this.entries.get(key)
    if (!entry) return null
    return tierOf(entry.score, { owner: entry.owner === true })
  }

  /** 给 `qq_bridge_status` 的快照：条数、各档计数、top3。 */
  snapshot() {
    const byTier = { owner: 0, close: 0, friend: 0, group: 0, none: 0 }
    const rows = []
    for (const entry of this.entries.values()) {
      const tier = tierOf(entry.score, { owner: entry.owner === true })
      if (byTier[tier] === undefined) byTier[tier] = 0
      byTier[tier] += 1
      rows.push({
        uin: entry.uin,
        name: entry.name,
        score: Number(entry.score.toFixed(3)),
        tier,
        interactions: entry.interactions,
        last_seen_at: entry.lastSeenAt ? new Date(entry.lastSeenAt).toISOString() : null,
      })
    }
    rows.sort((a, b) => b.score - a.score || b.interactions - a.interactions)
    return {
      enabled: this.enabled,
      count: rows.length,
      max_entries: this.maxEntries,
      by_tier: byTier,
      top3: rows.slice(0, 3),
      file: this.filePath || null,
      mutations: this.mutations,
    }
  }
}

/** 配置归一化（缺项补默认、坏值回落，**永不抛错**）。 */
export function normalizeRelationConfig(input = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  return {
    enabled: src.enabled !== false,
    maxEntries: Math.max(1, Math.round(numOr(src.maxEntries, RELATION_MAX_ENTRIES))),
    filePath: typeof src.filePath === 'string' ? src.filePath.trim() : '',
    followUpMin: Math.max(1, numOr(src.followUpMin, 10)),
  }
}
