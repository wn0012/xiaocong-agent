import fs from 'node:fs/promises'
import path from 'node:path'
import { isPlainObject, numberOr } from './util.mjs'
import { DEFAULT_CONFIG } from './defaults.mjs'
import { ACTIVITY_WINDOW_MS, localDayKey, shouldStartProactive } from './proactive-config.mjs'

/**
 * 消息缓存（task-13 §A）：引用解析与旁听上下文共用的数据源。
 *
 * 只放"看得见的东西"：正文、说话人、是否她自己、时间、群/私聊、会话键。
 * 容量上限 FIFO（Map 保留插入顺序 → 删最旧的那个 key）；**不**为解析引用去调
 * OneBot 的 `get_msg`（多一次网络往返、还可能失败）——查不到就标 unresolved。
 */
export class MessageCache {
  constructor(max = DEFAULT_CONFIG.messageCacheMax) {
    this.max = Math.max(1, Math.round(numberOr(max, DEFAULT_CONFIG.messageCacheMax)))
    this.map = new Map()
  }

  set(id, entry) {
    const key = String(id ?? '')
    if (!key || !entry) return false
    // 同 id 重投（OneBot 重连）→ 挪到最新位，不重复占位
    if (this.map.has(key)) this.map.delete(key)
    this.map.set(key, entry)
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value)
    return true
  }

  get(id) {
    return this.map.get(String(id ?? '')) ?? null
  }

  has(id) {
    return this.map.has(String(id ?? ''))
  }

  /** 时间顺序（旧 → 新）的全部条目快照。 */
  toArray() {
    return [...this.map.values()]
  }

  get size() {
    return this.map.size
  }
}

/* ------------------------- task-21 §B：主动开话题的两个薄状态（活跃度 + 每日计数） */

/**
 * 每组"多久没人说话 / 24h 有多少条"的内存统计（task-21 §B 判据 1、2）。
 *
 * 只记**事实**（时间 / 谁 / 说了什么），不含任何策略：判不判由 `shouldStartProactive` 决定。
 * 24h 之外的条目不参与计数（每次读都剪一遍）；每组最多留 `maxEntriesPerGroup` 条，
 * 免得一个刷屏群把内存吃掉。**不落盘**：重启后活跃度从 0 重新积累（宁可少主动一次，
 * 也不拿一份可能过时的活跃度在重启后立刻冒出来说话）。
 */
export class GroupActivity {
  constructor({ clock = Date.now, windowMs = ACTIVITY_WINDOW_MS, maxEntriesPerGroup = 2000, maxGroups = 500 } = {}) {
    this.clock = typeof clock === 'function' ? clock : Date.now
    this.windowMs = Math.max(60_000, numberOr(windowMs, ACTIVITY_WINDOW_MS))
    this.maxEntriesPerGroup = Math.max(10, Math.round(numberOr(maxEntriesPerGroup, 2000)))
    this.maxGroups = Math.max(1, Math.round(numberOr(maxGroups, 500)))
    /** @type {Map<string, {lastAt: number, entries: Array<{at:number,uin:string,name:string,text:string,self:boolean}>}>} */
    this.groups = new Map()
  }

  /**
   * 记一条消息（入站与她自己发出的都算"有人说话"）。
   * @param {{key?: string, at?: number, uin?: string|number, name?: string, text?: string, self?: boolean}} [input]
   * @returns {{lastAt: number, recentCount: number}}
   */
  note(input = {}) {
    const key = String(input.key ?? input.conversationKey ?? '').trim()
    if (!key) return { lastAt: 0, recentCount: 0 }
    const at = numberOr(input.at, this.clock())
    let profile = this.groups.get(key)
    if (profile) {
      // 挪到 Map 末尾 = 最近活跃；群太多时从头删，删掉的正好是最久没动态的
      this.groups.delete(key)
      this.groups.set(key, profile)
    } else {
      profile = { lastAt: 0, entries: [] }
      this.groups.set(key, profile)
      // 群太多时丢最久没动态的那个（Map 保序 + 每次 note 把该群挪到末尾）
      while (this.groups.size > this.maxGroups) this.groups.delete(this.groups.keys().next().value)
    }
    profile.entries.push({
      at,
      uin: String(input.uin ?? ''),
      name: String(input.name ?? '').slice(0, 40),
      text: String(input.text ?? '').slice(0, 200),
      self: input.self === true,
    })
    profile.lastAt = Math.max(profile.lastAt, at)
    while (profile.entries.length > this.maxEntriesPerGroup) profile.entries.shift()
    return this.stats(key, at)
  }

  /**
   * 该组当前读数：最近一条时间、24h 条数、最近 3 个说话人、最近 3 句话。
   *
   * @param {string} key 会话键
   * @param {number} [now]
   * @returns {{lastAt: number, recentCount: number, silentMs: number,
   *   speakers: string[], recentTexts: string[], lastAtByOthers: number}}
   */
  stats(key, now = this.clock()) {
    const id = String(key ?? '').trim()
    const profile = this.groups.get(id)
    if (!profile) return { lastAt: 0, recentCount: 0, silentMs: 0, speakers: [], recentTexts: [], lastAtByOthers: 0 }
    const cutoff = now - this.windowMs
    const fresh = profile.entries.filter((entry) => entry.at >= cutoff)
    // 顺手把过期的扔掉（省内存；最近一条的时间不能因为剪枝丢，lastAt 单独留着）
    if (fresh.length !== profile.entries.length) profile.entries = fresh

    const speakers = []
    const recentTexts = []
    let lastAtByOthers = 0
    for (let i = fresh.length - 1; i >= 0; i -= 1) {
      const entry = fresh[i]
      if (entry.self) continue
      if (entry.at > lastAtByOthers) lastAtByOthers = entry.at
      if (entry.name && !speakers.includes(entry.name) && speakers.length < 3) speakers.push(entry.name)
      if (entry.text && recentTexts.length < 3) recentTexts.push(entry.text)
    }
    return {
      lastAt: Math.max(0, profile.lastAt),
      recentCount: fresh.length,
      silentMs: Math.max(0, now - profile.lastAt),
      speakers,
      recentTexts,
      lastAtByOthers,
    }
  }

  /** 有动态的会话键（主动开话题按它遍历）。 */
  keys() {
    return [...this.groups.keys()]
  }

  clear() {
    this.groups.clear()
  }
}

/**
 * 主动开话题的每日计数（task-21 §B：`dataDir/proactive.json`）。
 *
 * 形状：`{version:1, day:'YYYY-MM-DD', counts:{ 'qq:g123': 2 }, savedAt}`。
 * 按**本地自然日**翻篇：跨天第一次读就当 0（旧的 day 不参与判断），第一次写时重置。
 * 落盘是异步链（临时文件 + rename）；失败只告警一次，**绝不影响发言**。
 */
export class ProactiveLedger {
  constructor({ filePath = '', clock = Date.now, logger = () => {} } = {}) {
    this.filePath = String(filePath ?? '')
    this.clock = typeof clock === 'function' ? clock : Date.now
    this.logger = typeof logger === 'function' ? logger : () => {}
    this.day = ''
    this.counts = {}
    this.recorded = 0
    this.savePromise = null
    this._warned = false
  }

  warn(message) {
    if (this._warned) return
    this._warned = true
    try {
      this.logger(message)
    } catch {
      /* 日志坏了也不能影响发言 */
    }
  }

  /** 当天已用次数（跨天 → 0；坏 key 也是 0）。 */
  used(key, now = this.clock()) {
    if (!this.day || this.day !== localDayKey(now)) return 0
    return Math.max(0, Math.round(numberOr(this.counts[String(key ?? '')], 0)))
  }

  /** 记一次 → 返回新计数；异步落盘（不 await）。 */
  record(key, now = this.clock()) {
    const day = localDayKey(now)
    if (this.day !== day) {
      this.day = day
      this.counts = {}
    }
    const id = String(key ?? '').trim()
    if (!id) return 0
    const next = this.used(id, now) + 1
    this.counts[id] = next
    this.recorded += 1
    this.save()
    return next
  }

  /** 读回计数（坏文件/坏结构一律当"今天还没主动过"，并告警一次）。 */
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
    } catch (error) {
      this.warn(`主动开话题计数文件损坏，按"今天还没主动过"处理: ${this.filePath} (${error?.message ?? error})`)
      return false
    }
    if (!isPlainObject(data) || !isPlainObject(data.counts)) return false
    this.day = typeof data.day === 'string' ? data.day : ''
    this.counts = { ...data.counts }
    return true
  }

  /** 落盘（临时文件 + rename；串行化，失败只告警一次）。 */
  save() {
    if (!this.filePath) return Promise.resolve(false)
    const payload = JSON.stringify({
      version: 1,
      day: this.day,
      counts: this.counts,
      savedAt: this.clock(),
    })
    const run = async () => {
      try {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true })
        const tmp = `${this.filePath}.${process.pid}.tmp`
        await fs.writeFile(tmp, payload, 'utf8')
        await fs.rename(tmp, this.filePath)
        return true
      } catch (error) {
        this.warn(`主动开话题计数落盘失败（不影响发言）: ${error?.message ?? error}`)
        return false
      }
    }
    this.savePromise = (this.savePromise ?? Promise.resolve(true)).then(run, run)
    return this.savePromise
  }

  /** 等落盘刷完（测试/退出用）。 */
  flush() {
    return (this.savePromise ?? Promise.resolve(true)).then(() => undefined)
  }

  /** 运维/状态快照（只读，不碰盘）。 */
  snapshot() {
    const total = Object.values(this.counts).reduce((sum, value) => sum + Math.max(0, numberOr(value, 0)), 0)
    return {
      day: this.day || null,
      total,
      groups: { ...this.counts },
      recorded: this.recorded,
      file: this.filePath || null,
    }
  }
}

