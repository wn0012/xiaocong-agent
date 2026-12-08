// lib/debounce.mjs —— 连发合批防抖（group-readiness）
//
// 同一个会话里同一人在短时间内连发多条消息（如“在吗” / “帮我看下” / “这个报错”）：
//   - windowMs 内继续收到同人消息 → 重置窗口并合并 text / atTargets / 最高优先级唤醒与引用字段；
//   - 总等待不超过 maxWaitMs，或累计条数达到 maxMessages → 立即 flush；
//   - 被合批的前置调用立即返回 { batched: true }，由最后一条 flush 时带合并结果走一次主处理链；
//   - stop() 清空所有 pending timer 并唤醒挂起的 Promise，绝不泄漏定时器或悬空 Promise。

export const DEFAULT_DEBOUNCE = {
  enabled: false,
  windowMs: 4000,
  maxWaitMs: 8000,
  maxMessages: 6,
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/**
 * 防抖配置归一化（缺项补默认、坏值回落，永不抛错）。
 *
 * @param {object} [input]
 */
export function normalizeDebounceConfig(input = {}) {
  const base = DEFAULT_DEBOUNCE
  const source = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  return {
    enabled: source.enabled === true,
    windowMs: Math.round(clampNumber(source.windowMs, base.windowMs, 0, 120_000)),
    maxWaitMs: Math.round(clampNumber(source.maxWaitMs, base.maxWaitMs, 0, 300_000)),
    maxMessages: Math.max(1, Math.round(clampNumber(source.maxMessages, base.maxMessages, 1, 50))),
  }
}

function hasSelfAtWithoutVeto(msg, selfId) {
  if (!selfId || !msg) return false
  const atTargets = Array.isArray(msg.atTargets) ? msg.atTargets.map(String) : []
  if (!atTargets.includes(selfId)) return false
  const first = Array.isArray(msg.segments) ? msg.segments[0] : null
  if (first?.type === 'at' && String(first.data?.qq ?? '') !== selfId) return false
  return true
}

/**
 * 合并同一批 { msg, envelope }：
 *   - text 用 `\n` 拼接非空文本；
 *   - atTargets 去重合并；
 *   - 保留最高优先级的唤醒/引用字段（任意一条 @她 / 喊名 / 引用均保持有效）。
 *
 * @param {Array<{ msg: object, envelope: object }>} items
 * @param {{ selfId?: string, isBotMessage?: (id: string) => boolean }} [options]
 */
export function mergeDebouncedItems(items, options = {}) {
  if (!Array.isArray(items) || items.length === 0) return null
  if (items.length === 1) {
    return {
      msg: items[0].msg,
      envelope: items[0].envelope,
      batchedCount: 1,
    }
  }

  const selfId = String(options.selfId ?? '')
  const isBotMessage = typeof options.isBotMessage === 'function' ? options.isBotMessage : null
  const last = items[items.length - 1]

  const mergedText = items
    .map((it) => String(it?.msg?.text ?? ''))
    .filter((t) => t.length > 0)
    .join('\n')

  const atSet = new Set()
  for (const it of items) {
    for (const target of it?.msg?.atTargets ?? []) {
      const s = String(target ?? '').trim()
      if (s) atSet.add(s)
    }
  }
  const atTargets = [...atSet]

  // 引用优先级：指向机器人消息的 replyToId > 任意带引用的消息（同优先级取最新）
  let replyToId = null
  let hasReply = false
  let replyText = ''
  let replyName = ''
  let replyUin = ''
  let replyIsBot = false
  for (const it of items) {
    const src = it?.msg ?? it?.envelope ?? {}
    const env = it?.envelope ?? {}
    const rid = src.replyToId ?? env.replyToId ?? null
    const itemHasReply = Boolean(src.hasReply ?? env.hasReply ?? rid)
    if (!itemHasReply && !rid) continue
    const ridStr = rid != null ? String(rid) : ''
    const isBot = Boolean(ridStr && isBotMessage && isBotMessage(ridStr))
    if (isBot || !replyIsBot) {
      replyToId = ridStr || null
      hasReply = itemHasReply
      replyText = String(src.replyText ?? env.replyText ?? '')
      replyName = String(src.replyName ?? env.replyName ?? '')
      const rawUin = String(src.replyUin ?? env.replyUin ?? '').trim()
      replyUin = /^\d+$/.test(rawUin) ? rawUin : ''
      if (isBot) replyIsBot = true
    }
  }

  const anySelfAt = items.some((it) => hasSelfAtWithoutVeto(it?.msg, selfId))
  const segments = []
  if (replyToId || hasReply) {
    const replyData = { id: replyToId ?? '', text: replyText, name: replyName }
    if (replyUin) replyData.qq = replyUin
    segments.push({ type: 'reply', data: replyData })
  }
  if (anySelfAt) {
    // 放在首位（reply 之后、或最前），确保 evaluateWakeup 不会被前一条的 @别人 否决
    segments.unshift({ type: 'at', data: { qq: selfId } })
  } else {
    // 若没有任何 @她，保留首条原本的首位 @别人（若存在）以维持 first_at_not_self 语义
    const firstSeg = items[0]?.msg?.segments?.[0]
    if (firstSeg?.type === 'at') {
      segments.unshift({ type: 'at', data: { qq: String(firstSeg.data?.qq ?? '') } })
    }
  }
  segments.push({ type: 'text', data: { text: mergedText } })

  const imageRefs = []
  const seenImages = new Set()
  for (const it of items) {
    const list = it?.msg?.images ?? it?.envelope?.images ?? []
    for (const img of list) {
      if (!img) continue
      const key = String(img.file || img.url || '').trim()
      if (!key || seenImages.has(key)) continue
      seenImages.add(key)
      imageRefs.push(img)
      if (imageRefs.length >= 4) break
    }
    if (imageRefs.length >= 4) break
  }

  const forwardIds = []
  const seenForwards = new Set()
  for (const it of items) {
    const list = it?.msg?.forwardIds ?? it?.envelope?.forwardIds ?? []
    for (const fid of list) {
      const s = String(fid ?? '').trim()
      if (!s || seenForwards.has(s)) continue
      seenForwards.add(s)
      forwardIds.push(s)
      if (forwardIds.length >= 2) break
    }
    if (forwardIds.length >= 2) break
  }

  const mergeList = (getter, keyFn, cap) => {
    const out = []
    const seen = new Set()
    for (const it of items) {
      for (const el of getter(it) || []) {
        const k = keyFn(el)
        if (!k || seen.has(k)) continue
        seen.add(k)
        out.push(el)
        if (out.length >= cap) return out
      }
    }
    return out
  }
  const records = mergeList((it) => it?.msg?.records ?? it?.envelope?.records, (r) => String(r?.file || r?.path || r?.url || '').trim(), 2)
  const videos = mergeList((it) => it?.msg?.videos ?? it?.envelope?.videos, (v) => String(v?.file || v?.path || v?.url || '').trim(), 2)
  const cards = mergeList((it) => it?.msg?.cards ?? it?.envelope?.cards, (c) => String(c?.url || c?.title || '').trim(), 2)

  const claimsSet = new Set()
  const flagsSet = new Set()
  for (const it of items) {
    for (const c of it?.envelope?.claims ?? []) claimsSet.add(c)
    for (const f of it?.envelope?.flags ?? []) flagsSet.add(f)
  }

  const msg = {
    ...last.msg,
    text: mergedText,
    images: imageRefs,
    forwardIds,
    records,
    videos,
    cards,
    atTargets,
    replyToId,
    hasReply,
    replyText,
    replyName,
    replyUin,
    segments,
  }

  const envelope = {
    ...last.envelope,
    text: mergedText,
    images: imageRefs,
    forwardIds,
    records,
    videos,
    cards,
    atTargets,
    replyToId,
    hasReply,
    replyText,
    replyName,
    replyUin,
    claims: [...claimsSet],
    flags: [...flagsSet],
  }

  return {
    msg,
    envelope,
    batchedCount: items.length,
  }
}

export class MessageDebouncer {
  /**
   * @param {{
   *   enabled?: boolean,
   *   windowMs?: number,
   *   maxWaitMs?: number,
   *   maxMessages?: number,
   *   selfId?: string,
   *   isBotMessage?: (id: string) => boolean,
   *   now?: () => number,
   * }} [options]
   */
  constructor(options = {}) {
    const cfg = normalizeDebounceConfig(options)
    this.enabled = cfg.enabled
    this.windowMs = cfg.windowMs
    this.maxWaitMs = cfg.maxWaitMs
    this.maxMessages = cfg.maxMessages
    this.selfId = String(options.selfId ?? '')
    this.isBotMessage = typeof options.isBotMessage === 'function' ? options.isBotMessage : null
    this.now = typeof options.now === 'function' ? options.now : Date.now

    /** @type {Map<string, { items: Array<any>, firstAt: number, timer: any, resolve: Function }>} */
    this.pending = new Map()
    this.mergedCount = 0
    this.flushedBatches = 0
  }

  /**
   * 推入一条待防抖消息。
   * - 若后续在窗口内又有同 key 消息到达，本次返回的 Promise 会立即 resolve 为 `{ batched: true, batchedCount }`；
   * - 若窗口到期 / 达 maxWaitMs / 达 maxMessages，则最后一次调用的 Promise resolve 为 `{ batched: false, item: merged, batchedCount }`。
   *
   * @param {string} key
   * @param {{ msg: object, envelope: object }} item
   * @returns {Promise<{ batched: boolean, item?: { msg: object, envelope: object, batchedCount: number }, batchedCount: number, stopped?: boolean }>}
   */
  push(key, item) {
    const bucketKey = String(key ?? '')
    if (!this.enabled || this.maxMessages <= 1 || (this.windowMs <= 0 && this.maxWaitMs <= 0)) {
      return Promise.resolve({
        batched: false,
        item: { msg: item.msg, envelope: item.envelope, batchedCount: 1 },
        batchedCount: 1,
      })
    }

    return new Promise((resolve) => {
      let entry = this.pending.get(bucketKey)
      const now = this.now()
      if (entry) {
        if (entry.timer) {
          clearTimeout(entry.timer)
          entry.timer = null
        }
        const prevResolve = entry.resolve
        entry.items.push(item)
        entry.resolve = resolve
        prevResolve({ batched: true, batchedCount: entry.items.length })
      } else {
        entry = {
          items: [item],
          firstAt: now,
          timer: null,
          resolve,
        }
        this.pending.set(bucketKey, entry)
      }

      const elapsed = Math.max(0, now - entry.firstAt)
      const remainingMaxWait = Math.max(0, this.maxWaitMs - elapsed)
      const delay = Math.min(this.windowMs, remainingMaxWait)

      if (entry.items.length >= this.maxMessages || delay <= 0) {
        this.#flush(bucketKey)
        return
      }

      entry.timer = setTimeout(() => {
        this.#flush(bucketKey)
      }, delay)
    })
  }

  #flush(bucketKey) {
    const entry = this.pending.get(bucketKey)
    if (!entry) return
    this.pending.delete(bucketKey)
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    const merged = mergeDebouncedItems(entry.items, {
      selfId: this.selfId,
      isBotMessage: this.isBotMessage,
    })
    this.flushedBatches += 1
    this.mergedCount += Math.max(0, entry.items.length - 1)
    entry.resolve({
      batched: false,
      item: merged,
      batchedCount: entry.items.length,
    })
  }

  stop() {
    let cleared = 0
    for (const entry of this.pending.values()) {
      if (entry.timer) {
        clearTimeout(entry.timer)
        entry.timer = null
      }
      cleared += entry.items.length
      entry.resolve({ batched: true, stopped: true, batchedCount: entry.items.length })
    }
    this.pending.clear()
    return cleared
  }

  stats() {
    return {
      enabled: this.enabled,
      window_ms: this.windowMs,
      max_wait_ms: this.maxWaitMs,
      max_messages: this.maxMessages,
      pending_keys: this.pending.size,
      merged_count: this.mergedCount,
      flushed_batches: this.flushedBatches,
    }
  }
}

export default MessageDebouncer
