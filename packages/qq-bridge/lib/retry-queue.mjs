import { numberOr } from './util.mjs'
import { DEFAULT_CONFIG } from './defaults.mjs'

/**
 * 多条待回合并成一条（task-14 §D）：去重、换行连接、按 maxReplyChars 截断。
 * 避免逐条补发像刷屏。
 *
 * @param {string[]} texts
 * @param {number} [maxChars]
 * @returns {string}
 */
export function mergeQueuedTexts(texts = [], maxChars = 1800) {
  const seen = new Set()
  const lines = []
  for (const raw of Array.isArray(texts) ? texts : []) {
    const text = String(raw ?? '').trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    lines.push(text)
  }
  const merged = lines.join('\n')
  const max = Math.max(100, numberOr(maxChars, 1800))
  return merged.length > max ? merged.slice(0, max) : merged
}

/**
 * 多问一答的**分批**（task-15 §2）：一次只合并前 N 条、且不超过字数预算，
 * 剩下的留给下一轮（不丢）。这就是 GroupChattingContext 说的"多问一答"：
 * 群里连着说三句，人是一次性回一段，不是回三条，也不该一条一条补发刷屏。
 *
 * @param {object[]} items 待回条目（时间顺序）
 * @param {{maxItems?: number, maxChars?: number}} [options]
 * @returns {{batch: object[], rest: object[]}}
 */
export function pickMergeBatch(items = [], options = {}) {
  const list = Array.isArray(items) ? items.filter(Boolean) : []
  const maxItems = Math.max(1, Math.round(numberOr(options?.maxItems, DEFAULT_CONFIG.rateLimit.mergeMaxItems)))
  const maxChars = Math.max(0, Math.round(numberOr(options?.maxChars, DEFAULT_CONFIG.rateLimit.mergeMaxChars)))

  const batch = []
  let chars = 0
  for (const item of list) {
    if (batch.length >= maxItems) break
    const len = String(item.text ?? '').trim().length
    // 已经有一条了、再放就超字数 → 剩下的留队列（免得一次回一大坨）
    if (batch.length > 0 && maxChars > 0 && chars + len > maxChars) break
    batch.push(item)
    chars += len
  }
  return { batch, rest: list.slice(batch.length) }
}

/**
 * 超配额待回队列（task-14 §D）。
 *
 * decideSpeak 判 `quota:perMinute` 时不再直接静默：把**已经生成好**的回复挂在这里，
 * `queueMs` 后重走一次发言闸（用当时的最新配额状态）；多条合并成一条发。
 *
 * 定时器与时钟都可注入（setTimer/clearTimer/now）——测试用假定时器 + 假时钟，
 * 不必真等 60 秒。`stop()` 清空所有定时器与待回。
 */
export class QuotaRetryQueue {
  constructor(options = {}) {
    const {
      queueMs = 60_000,
      ttlGraceMs = 60_000,
      perSessionMax = 3,
      globalMax = 20,
      now = Date.now,
      setTimer = setTimeout,
      clearTimer = clearTimeout,
      logger = () => {},
    } = options ?? {}
    this.queueMs = Math.max(0, numberOr(queueMs, 60_000))
    this.ttlGraceMs = Math.max(1_000, numberOr(ttlGraceMs, 60_000))
    this.perSessionMax = Math.max(1, Math.round(numberOr(perSessionMax, 3)))
    this.globalMax = Math.max(1, Math.round(numberOr(globalMax, 20)))
    this.now = typeof now === 'function' ? now : Date.now
    this.setTimer = typeof setTimer === 'function' ? setTimer : setTimeout
    this.clearTimer = typeof clearTimer === 'function' ? clearTimer : clearTimeout
    this.logger = typeof logger === 'function' ? logger : () => {}
    /** @type {Map<string, object[]>} 会话键 → 待回条目 */
    this.items = new Map()
    /** @type {Map<string, any>} 会话键 → 一次性定时器 */
    this.timers = new Map()
  }

  total() {
    let sum = 0
    for (const list of this.items.values()) sum += list.length
    return sum
  }

  size(key) {
    return (this.items.get(String(key ?? '')) ?? []).length
  }

  /**
   * 入队。每会话 / 全局满了就拒绝（调用方按"丢弃但留痕"处理）。
   * @returns {{ok: boolean, reason?: string, size: number, total: number}}
   */
  push(key, item) {
    const k = String(key ?? '')
    if (!item) return { ok: false, reason: 'no_item', size: 0, total: this.total() }
    let list = this.items.get(k)
    if (!list) {
      list = []
      this.items.set(k, list)
    }
    if (list.length >= this.perSessionMax) {
      return { ok: false, reason: 'session_full', size: list.length, total: this.total() }
    }
    if (this.total() >= this.globalMax) {
      return { ok: false, reason: 'global_full', size: list.length, total: this.total() }
    }
    list.push({ ...item, queuedAt: numberOr(item.queuedAt, this.now()) })
    return { ok: true, size: list.length, total: this.total() }
  }

  /**
   * 取走一个会话的待回（超 TTL 的顺手丢掉）。
   *
   * task-15 §2：可以只取前 `maxItems` 条（多问一答单次合并上限 4 条），
   * 剩下的用 `restore()` 放回队列，下一轮再发。
   *
   * @param {string} key
   * @param {{maxItems?: number}} [options] maxItems ≤0 或不传 → 全取走（老行为）
   * @returns {{items: object[], dropped: number, rest: object[]}}
   */
  take(key, options = {}) {
    const k = String(key ?? '')
    const list = this.items.get(k) ?? []
    this.items.delete(k)
    const now = this.now()
    const items = []
    const rest = []
    const droppedItems = []
    let dropped = 0
    for (const item of list) {
      // 给足等锁宽限（ttlGraceMs，默认 60s）：避免前面恰好有一轮 LLM 占着会话锁 3–15 秒就把待回误杀丢弃
      if (now - numberOr(item.queuedAt, now) > this.queueMs + this.ttlGraceMs) {
        dropped += 1
        droppedItems.push(item)
        continue
      }
      items.push(item)
    }
    const maxItems = Math.floor(numberOr(options?.maxItems, 0))
    if (maxItems <= 0 || items.length <= maxItems) return { items, dropped, droppedItems, rest }
    const batch = items.slice(0, maxItems)
    rest.push(...items.slice(maxItems))
    return { items: batch, dropped, droppedItems, rest }
  }

  /**
   * 取走但没发的那几条放回队列头部（保持原 queuedAt，别刷新它们的 TTL）。
   * @param {string} key
   * @param {object[]} items
   */
  restore(key, items) {
    const k = String(key ?? '')
    const list = Array.isArray(items) ? items.filter(Boolean) : []
    if (list.length === 0) return 0
    const current = this.items.get(k) ?? []
    // 放回前面：先到的先发
    this.items.set(k, [...list, ...current])
    return list.length
  }

  /** 给一个会话挂一次性定时器（已挂过就不重复挂）。 */
  schedule(key, onDue) {
    const k = String(key ?? '')
    if (this.timers.has(k)) return false
    const timer = this.setTimer(() => {
      this.timers.delete(k)
      // 把 Promise 返回出去：测试里 await 定时器回调就能等到补发真正完成
      try {
        return Promise.resolve(onDue()).catch((error) => {
          this.logger(`[quota] 补发回调失败: ${error?.message ?? error}`)
        })
      } catch (error) {
        this.logger(`[quota] 补发回调同步失败: ${error?.message ?? error}`)
        return undefined
      }
    }, this.queueMs)
    // 真定时器 unref：待回窗口不该拖住 DSH 退出
    if (timer && typeof timer.unref === 'function') timer.unref()
    this.timers.set(k, timer)
    return true
  }

  hasTimer(key) {
    return this.timers.has(String(key ?? ''))
  }

  cancel(key) {
    const k = String(key ?? '')
    const timer = this.timers.get(k)
    if (timer !== undefined) {
      try {
        this.clearTimer(timer)
      } catch {
        /* 清理失败不影响主流程 */
      }
      this.timers.delete(k)
    }
  }

  /** stop()/插件卸载：清掉所有定时器与待回（返回被丢弃的条数）。 */
  stop() {
    for (const timer of this.timers.values()) {
      try {
        this.clearTimer(timer)
      } catch {
        /* 清理失败不影响主流程 */
      }
    }
    this.timers.clear()
    const dropped = this.total()
    this.items.clear()
    return dropped
  }

  stats() {
    const sessions = []
    for (const [key, list] of this.items.entries()) {
      sessions.push({ key, size: list.length })
    }
    return {
      pending: this.total(),
      sessions: sessions.length,
      per_session_max: this.perSessionMax,
      global_max: this.globalMax,
      queue_ms: this.queueMs,
      by_session: sessions.slice(0, 10),
    }
  }
}

/* ---------------------------------------- 引用解析 + 旁听上下文（task-13） */

