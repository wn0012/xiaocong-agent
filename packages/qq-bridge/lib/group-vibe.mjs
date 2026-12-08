#!/usr/bin/env node
/**
 * 群氛围自动学习（task-18 §1）—— 不再靠人工配 `groupPrompts`。
 *
 * 观察一个群里**怎么说**，压成一段 ≤120 字的 `[群氛围] …`，放 prompt 最末尾，
 * 跟现有手动 `groupPrompts` 共存（手动配了就用手动的，没配用自动的）。
 *
 * 设计约束（任务书原文）：
 *   · **确定性**：同一份样本、同一份配置 → 逐字节相同的一段话（阈值化描述，不抽签、不取随机数）；
 *   · 样本 < `minSamples`（默认 30）**不生成**（别瞎猜）；
 *   · 每 `rebuildEveryMsgs` 条（50）或 `rebuildEveryMs`（10 分钟）重算一次，其余时候用缓存；
 *   · 内存画像 + 落盘 `dataDir/group-vibe.json`，重启不丢；
 *   · 坏输入一律不抛错（空串/缺字段/坏 JSON 都当"没观察到"）。
 *
 * 画像口径（最近 `windowSize` = 200 条）：
 *   · 消息长度中位数          → 说话很短 / 不长 / 正常长度 / 爱说长句
 *   · 常用语气词（草/啊/哈/？/！/嗯/欸）→ 「常用"草""啊"」；都没有 → 「很少用语气词」
 *   · 连发率（同一人、间隔 ≤ burstGapMs）→ 「爱一句一条连着发」/「很少连发」
 *   · 有人 @ 她的频率          → 「常有人叫她」/「很少叫她」
 *   · 活跃时段（按本地小时的时段直方图，占比 ≥ 45% 才算"明确峰值"）→ 「夜里比较活跃」/「随时都有人聊」
 *   · 最近 200 条的说话人数     → 「就几个人在说话」/「十来个人说话」/「人挺多」
 *
 * 纯函数 `buildGroupVibeLine(samples, config)` + 薄状态 `GroupVibe`：
 *   - 纯函数可单测（同一份 samples 两次调用结果必须逐字节相同）；
 *   - 状态只管"窗口 / 计数 / 缓存 / 落盘"，不碰网络、不碰 DSH。
 */
import fs from 'node:fs/promises'
import path from 'node:path'

/** 段头（与 index.js 的 GROUP_AMBIENCE_PREFIX 同形；本模块自带一份，避免循环依赖）。 */
export const GROUP_VIBE_PREFIX = '[群氛围] '

/** 结尾固定句（"跟着这个节奏"是任务书 §1 的示例口径）。 */
export const GROUP_VIBE_TAIL = '。跟着这个节奏。'

/** 默认配置（任务书 §1 的 YAML 原样搬过来 + 三个内部参数）。 */
export const GROUP_VIBE_DEFAULTS = {
  enabled: true,
  minSamples: 30,
  rebuildEveryMsgs: 50,
  rebuildEveryMs: 600_000,
  maxChars: 120,
  // —— 以下是实现需要、任务书没列的（都可配，缺省按这里）——
  windowSize: 200, // 画像只看最近 200 条（任务书：最近 200 条的说话人数）
  burstGapMs: 20_000, // 同一人 20s 内又发一条 → 算"连发"
  maxGroups: 200, // 落盘最多留几个群（超了丢最久没说话的）
}

/** 语气词候选：**顺序即显示顺序**（确定性的一部分，别按出现次数重排显示）。 */
export const VIBE_PARTICLES = ['草', '啊', '哈', '？', '！', '嗯', '欸']

/** 活跃时段（本地小时；右开区间）：`to` 独占。 */
const PERIODS = [
  { from: 0, to: 5, text: '凌晨比较活跃' },
  { from: 5, to: 9, text: '早上比较活跃' },
  { from: 9, to: 12, text: '上午比较活跃' },
  { from: 12, to: 18, text: '下午比较活跃' },
  { from: 18, to: 24, text: '夜里比较活跃' },
]

function numberOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 群氛围配置归一化（缺项补默认、坏值回落，**永不抛错**）。
 * @param {object} [input]
 */
export function normalizeGroupVibeConfig(input = {}) {
  const src = isPlainObject(input) ? input : {}
  const base = GROUP_VIBE_DEFAULTS
  return {
    enabled: src.enabled !== false,
    // minSamples 至少 2：否则"一条消息就下结论"，跟"别瞎猜"冲突（默认 30）
    minSamples: Math.max(2, Math.round(numberOr(src.minSamples, base.minSamples))),
    rebuildEveryMsgs: Math.max(1, Math.round(numberOr(src.rebuildEveryMsgs, base.rebuildEveryMsgs))),
    rebuildEveryMs: Math.max(1_000, numberOr(src.rebuildEveryMs, base.rebuildEveryMs)),
    maxChars: Math.max(20, Math.round(numberOr(src.maxChars, base.maxChars))),
    windowSize: Math.max(10, Math.round(numberOr(src.windowSize, base.windowSize))),
    burstGapMs: Math.max(0, numberOr(src.burstGapMs, base.burstGapMs)),
    maxGroups: Math.max(1, Math.round(numberOr(src.maxGroups, base.maxGroups))),
  }
}

/**
 * 一条消息里出现了哪些语气词（固定顺序返回，便于确定性与落盘）。
 * @param {string} text
 * @returns {string[]}
 */
export function detectVibeParticles(text) {
  const body = String(text ?? '')
  if (!body) return []
  const out = []
  for (const particle of VIBE_PARTICLES) {
    if (body.includes(particle)) out.push(particle)
  }
  return out
}

/** 中位数（偶数个取偏上的那个；确定性优先于统计优雅）。 */
function medianOf(values) {
  if (!Array.isArray(values) || values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function lengthText(median) {
  if (median <= 8) return '说话很短'
  if (median <= 20) return '说话不长'
  if (median <= 40) return '说话长度正常'
  return '爱说长句'
}

function peopleText(distinct) {
  if (distinct <= 6) return '就几个人在说话'
  if (distinct <= 15) return '十来个人说话'
  if (distinct <= 40) return '人挺多'
  return '人很多'
}

/**
 * 纯函数：样本 → `[群氛围] …` 一段话（≤ maxChars，含段头）。
 *
 * 同一份 samples（顺序、字段都一样）两次调用**逐字节相同**：
 * 不用随机数、不用 Date.now()（时间只从 sample.at 读）、不用 Set 迭代顺序做输出。
 *
 * @param {Array<{len?: number, text?: string, at?: number, uin?: string|number, atSelf?: boolean, particles?: string[]}>} samples
 * @param {object} [config]
 * @returns {string} 样本不足 → `''`
 */
export function buildGroupVibeLine(samples, config = {}) {
  const cfg = normalizeGroupVibeConfig(config)
  const list = (Array.isArray(samples) ? samples : []).filter((s) => s && typeof s === 'object')
  if (list.length < cfg.minSamples) return ''

  // 消息长度：只算有正文的（纯表情/图片消息 len=0 混进来会把中位数压到 0）
  const lengths = list.map((s) => Math.max(0, Math.round(numberOr(s.len, String(s.text ?? '').length)))).filter((n) => n > 0)
  const lengthClause = lengthText(medianOf(lengths))

  // 语气词：出现率 ≥ max(3 次, 15%) 才算"常用"；取前两名，按固定候选顺序显示
  const counts = new Map()
  for (const sample of list) {
    const particles = Array.isArray(sample.particles) ? sample.particles : detectVibeParticles(sample.text)
    for (const particle of particles) counts.set(particle, (counts.get(particle) ?? 0) + 1)
  }
  const threshold = Math.max(3, Math.ceil(list.length * 0.15))
  const picked = VIBE_PARTICLES.filter((particle) => (counts.get(particle) ?? 0) >= threshold)
    .sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0))
    .slice(0, 2)
    .sort((a, b) => VIBE_PARTICLES.indexOf(a) - VIBE_PARTICLES.indexOf(b))
  const particleClause = picked.length > 0
    ? `，常用${picked.map((p) => `"${p}"`).join('')}`
    : '，很少用语气词'

  // 连发率：同一人、间隔 0..burstGapMs 的相邻对占比
  let burst = 0
  for (let i = 1; i < list.length; i += 1) {
    const prev = list[i - 1]
    const cur = list[i]
    const gap = numberOr(cur.at, 0) - numberOr(prev.at, 0)
    if (String(cur.uin ?? '') === String(prev.uin ?? '') && gap >= 0 && gap <= cfg.burstGapMs) burst += 1
  }
  const burstRate = list.length > 1 ? burst / (list.length - 1) : 0
  const burstClause = burstRate >= 0.35 ? '，爱一句一条连着发' : burstRate <= 0.08 ? '，很少连发' : ''

  // 有人 @ 她的频率
  const atSelfRate = list.filter((s) => s.atSelf === true).length / list.length
  const atClause = atSelfRate >= 0.15 ? '有人常叫她' : atSelfRate <= 0.04 ? '很少叫她' : ''

  // 活跃时段：时段直方图，占比 ≥ 45% 才算明确峰值；否则"随时都有人聊"
  const periodCounts = PERIODS.map(() => 0)
  for (const sample of list) {
    const at = numberOr(sample.at, 0)
    const hour = new Date(at).getHours()
    const index = PERIODS.findIndex((period) => hour >= period.from && hour < period.to)
    if (index >= 0) periodCounts[index] += 1
  }
  let peakIndex = -1
  let peakCount = 0
  for (let i = 0; i < periodCounts.length; i += 1) {
    if (periodCounts[i] > peakCount) {
      peakCount = periodCounts[i]
      peakIndex = i
    }
  }
  const timeClause = peakIndex >= 0 && peakCount / list.length >= 0.45 ? PERIODS[peakIndex].text : '随时都有人聊'

  const distinct = new Set(list.map((s) => String(s.uin ?? ''))).size
  const peopleClause = `，${peopleText(distinct)}`

  // 组装：必需项（长度）+ 可选项（数组顺序 = 显示顺序；dropOrder = 超长时的丢弃顺序）
  const required = `这个群${lengthClause}`
  const segments = [
    { id: 'particles', text: particleClause },
    { id: 'burst', text: burstClause },
    { id: 'people', text: peopleClause },
    { id: 'time', text: `；${atClause ? `${atClause}，` : ''}${timeClause}` },
  ].filter((item) => item.text)
  const compose = (items) => `${GROUP_VIBE_PREFIX}${required}${items.map((item) => item.text).join('')}${GROUP_VIBE_TAIL}`
  let items = segments
  let line = compose(items)
  // 超长 → 从"最可丢"的开始丢，直到放得下；全丢完还超长才硬截（正常配置下走不到）
  for (const id of ['time', 'people', 'burst', 'particles']) {
    if (line.length <= cfg.maxChars) break
    items = items.filter((item) => item.id !== id)
    line = compose(items)
  }
  if (line.length > cfg.maxChars) {
    const room = Math.max(0, cfg.maxChars - GROUP_VIBE_PREFIX.length - GROUP_VIBE_TAIL.length)
    line = `${GROUP_VIBE_PREFIX}${required.slice(0, room)}${GROUP_VIBE_TAIL}`.slice(0, cfg.maxChars)
  }
  return line
}

/** 空画像（落盘/内存共用同一形状）。 */
function newProfile() {
  return { line: '', builtAt: 0, sinceRebuild: 0, recent: [] }
}

/**
 * 薄状态：每个群一份画像 + 缓存行 + 落盘。
 *
 * 只做四件事：`observe()` 记一条 → 到点了 `rebuildIfDue()` → `lineFor()` 给 prompt 用 →
 * `save()/load()` 让重启不丢。**任何失败只告警，不抛**（prompt 拼装不能被它拖垮）。
 */
export class GroupVibe {
  constructor({ config = {}, filePath = '', logger = () => {}, clock = Date.now } = {}) {
    this.config = normalizeGroupVibeConfig(config)
    this.filePath = String(filePath ?? '')
    this.clock = typeof clock === 'function' ? clock : Date.now
    this.logger = typeof logger === 'function' ? logger : () => {}
    /** @type {Map<string, ReturnType<typeof newProfile>>} */
    this.groups = new Map()
    this.observed = 0
    this.generated = 0
    this.injected = 0
    this.loaded = false
    this.savePromise = null
    this._warnedSave = false
  }

  warn(message) {
    try {
      this.logger(message)
    } catch {
      /* 日志坏了也不能影响主链路 */
    }
  }

  /** 记一条观察（非空正文才记；返回当前缓存行，便于测试直接看）。 */
  observe(sample = {}) {
    if (!this.config.enabled) return ''
    const key = String(sample?.key ?? '').trim()
    if (!key) return ''
    const text = String(sample?.text ?? '')
    if (!text) return ''
    const at = Number.isFinite(Number(sample?.at)) ? Number(sample.at) : this.clock()

    let profile = this.groups.get(key)
    if (!profile) {
      profile = newProfile()
      this.groups.set(key, profile)
      // 上限保护：Map 插入序 → 删最老的群（不会删刚建的这个）
      while (this.groups.size > this.config.maxGroups) {
        const oldest = this.groups.keys().next().value
        if (oldest === key) break
        this.groups.delete(oldest)
      }
    }
    profile.recent.push({
      len: text.length,
      at,
      uin: String(sample?.senderUin ?? ''),
      atSelf: sample?.atSelf === true,
      particles: detectVibeParticles(text),
    })
    while (profile.recent.length > this.config.windowSize) profile.recent.shift()
    profile.sinceRebuild += 1
    this.observed += 1
    return this.rebuildIfDue(key, at)
  }

  /** 到点就重算（样本不足 → 保持原样，不生成）。 */
  rebuildIfDue(key, now = this.clock()) {
    const profile = this.groups.get(String(key ?? ''))
    if (!profile) return ''
    if (profile.recent.length < this.config.minSamples) return profile.line
    const due =
      profile.line === '' ||
      profile.sinceRebuild >= this.config.rebuildEveryMsgs ||
      now - profile.builtAt >= this.config.rebuildEveryMs
    if (!due) return profile.line
    const line = buildGroupVibeLine(profile.recent, this.config)
    if (!line) return profile.line
    profile.line = line
    profile.builtAt = now
    profile.sinceRebuild = 0
    this.generated += 1
    this.save()
    return line
  }

  /** 该群当前缓存行（没到样本量 → `''`，调用方不注入）。 */
  lineFor(key) {
    if (!this.config.enabled) return ''
    return this.groups.get(String(key ?? ''))?.line ?? ''
  }

  /** 落盘（临时文件 + rename；失败只告警一次，绝不抛）。 */
  save() {
    if (!this.filePath || !this.config.enabled) return Promise.resolve(false)
    const groups = {}
    for (const [key, profile] of this.groups) {
      groups[key] = {
        line: profile.line,
        builtAt: profile.builtAt,
        sinceRebuild: profile.sinceRebuild,
        recent: profile.recent.map((item) => [
          item.len,
          item.at,
          item.uin,
          item.atSelf ? 1 : 0,
          (item.particles ?? []).join(','),
        ]),
      }
    }
    let payload
    try {
      payload = JSON.stringify({ version: 1, savedAt: this.clock(), groups })
    } catch (error) {
      this.warnOnceSave(`group-vibe 序列化失败: ${error?.message ?? error}`)
      return Promise.resolve(false)
    }
    const run = async () => {
      try {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true })
        const tmp = `${this.filePath}.${process.pid}.tmp`
        await fs.writeFile(tmp, payload, 'utf8')
        await fs.rename(tmp, this.filePath)
        return true
      } catch (error) {
        this.warnOnceSave(`group-vibe 落盘失败（不影响回复）: ${error?.message ?? error}`)
        return false
      }
    }
    this.savePromise = (this.savePromise ?? Promise.resolve()).then(run, run)
    return this.savePromise
  }

  warnOnceSave(message) {
    if (this._warnedSave) return
    this._warnedSave = true
    this.warn(message)
  }

  /** 等落盘刷完（测试/退出用）。 */
  flush() {
    return (this.savePromise ?? Promise.resolve(true)).then(() => undefined)
  }

  /** 读回落盘画像（坏 JSON / 缺字段一律当"没读到"）。 */
  async load() {
    if (!this.filePath) return false
    let raw
    try {
      raw = await fs.readFile(this.filePath, 'utf8')
    } catch {
      return false
    }
    let data
    try {
      data = JSON.parse(raw)
    } catch {
      this.warn(`group-vibe 画像文件损坏，按空画像启动: ${this.filePath}`)
      return false
    }
    const groups = isPlainObject(data?.groups) ? data.groups : {}
    for (const [key, value] of Object.entries(groups)) {
      // 读盘是异步的：如果这期间已经有新观察进来，以内存里的为准（不拿旧画像盖新样本）
      if (this.groups.has(key)) continue
      if (!this.groups.has(key) && this.groups.size >= this.config.maxGroups) break
      if (!isPlainObject(value)) continue
      const profile = newProfile()
      profile.line = typeof value.line === 'string' ? value.line : ''
      profile.builtAt = numberOr(value.builtAt, 0)
      profile.sinceRebuild = Math.max(0, Math.round(numberOr(value.sinceRebuild, 0)))
      const recent = Array.isArray(value.recent) ? value.recent : []
      for (const item of recent) {
        if (!Array.isArray(item) || item.length < 4) continue
        const [len, at, uin, atSelf, particles] = item
        profile.recent.push({
          len: Math.max(0, Math.round(numberOr(len, 0))),
          at: numberOr(at, 0),
          uin: String(uin ?? ''),
          atSelf: atSelf === 1 || atSelf === true,
          particles: typeof particles === 'string' ? particles.split(',').filter(Boolean) : [],
        })
      }
      while (profile.recent.length > this.config.windowSize) profile.recent.shift()
      this.groups.set(key, profile)
    }
    this.loaded = true
    return true
  }

  /** 运维/状态用快照。 */
  stats() {
    return {
      enabled: this.config.enabled,
      groups: this.groups.size,
      observed: this.observed,
      generated: this.generated,
      injected: this.injected,
      min_samples: this.config.minSamples,
      max_chars: this.config.maxChars,
      file: this.filePath || null,
    }
  }

  clear() {
    this.groups.clear()
  }
}
