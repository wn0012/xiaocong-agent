/**
 * fastlane.mjs —— 快车道的"薄壳"。
 *
 * 纯函数（classify / pickPhrase / canFastReply / shouldEscalate / isSafePhrase）
 * 来自 persona-v2/lib/fast-lane.mjs（本包 lib/fast-lane.mjs 原样拷贝，零改动）。
 * 这里只补三样东西：
 *
 *   1) 配置化：maxRestChars / perPersonCooldownMin / perGroupHourCap / enabled /
 *      escalateWindowMin 都从插件 config 传进来（纯函数里是常量）；
 *   2) 状态：同一人上次快答时间、单群最近一小时的快答时间戳（内存态，重启清零）；
 *   3) 兜底：pickPhrase 万一返回不安全短语（含承诺/宣告/事实），换成最中性的「在」。
 *
 * 三层闸（与 fast-lane.mjs 的设计一致）：
 *   ① 唤醒了（@ / 名字整词 / 回复她 / 私聊）—— 由 bridge 传给 addressed；
 *   ② 只是招呼：去掉名字后 ≤ maxRestChars 字、在招呼白名单里、不含问句/请求；
 *   ③ 冷却：同一人 perPersonCooldownMin 分钟内只快答一次；单群 perGroupHourCap 条/小时。
 * 另加升级规则：快答之后 escalateWindowMin 分钟内同一个人又说话 → 强制走 LLM。
 */

import {
  FAST,
  allowInWindow,
  canFastReply,
  classify,
  isSafePhrase,
  pickPhrase,
  shouldEscalate,
  stripBotName,
} from './fast-lane.mjs'

export { FAST, allowInWindow, classify, isSafePhrase, pickPhrase, stripBotName }

/** 把 uin 之类的字符串折成一个稳定的小整数（同一人每次选到同一句短语）。 */
export function stableSeed(value) {
  const text = String(value ?? '')
  let sum = 0
  for (const ch of text) sum += ch.codePointAt(0) ?? 0
  return sum
}

/** 兜底短语：不含事实、不含承诺、不含宣告。 */
const FALLBACK_PHRASE = '在'

export class FastLane {
  /**
   * @param {{
   *   enabled?: boolean,
   *   maxRestChars?: number,
   *   perPersonCooldownMin?: number,
   *   perGroupHourCap?: number,
   *   escalateWindowMin?: number,
   *   now?: () => number,
   *   logger?: (...args: any[]) => void,
   * }} [options]
   */
  constructor(options = {}) {
    const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback)

    this.enabled = options.enabled !== false
    this.maxRestChars = Math.max(0, num(options.maxRestChars, FAST.maxRestChars))
    this.perPersonCooldownMin = Math.max(0, num(options.perPersonCooldownMin, FAST.perPersonCooldownMin))
    this.perPersonWindowMin = Math.max(1, num(options.perPersonWindowMin, FAST.perPersonWindowMin))
    this.perPersonWindowCap = Math.max(1, num(options.perPersonWindowCap, FAST.perPersonWindowCap))
    this.perGroupHourCap = Math.max(1, num(options.perGroupHourCap, FAST.perGroupHourCap))
    this.escalateWindowMin = Math.max(0, num(options.escalateWindowMin, FAST.escalateWindowMin))
    // 被配额挡住时的策略：'silent'（默认，不烧 token）| 'llm'（改走 LLM）
    this.blockPolicy = options.blockPolicy === 'llm' ? 'llm' : 'silent'
    this.seedMode = options.seedMode === 'rotate' ? 'rotate' : 'stable'
    this.now = typeof options.now === 'function' ? options.now : Date.now
    this.logger = typeof options.logger === 'function' ? options.logger : () => {}

    /** @type {Map<string, number>} senderUin → 上次快答时间 */
    this.lastFastBySender = new Map()
    /** @type {Map<string, number>} senderUin → 递增计数（seedMode='rotate' 用） */
    this.seedCountBySender = new Map()
    /** @type {Map<string, number[]>} senderUin → 最近窗口内的快答时间戳 */
    this.fastStampsBySender = new Map()
    /** @type {Map<string, number[]>} conversationKey → 最近一小时的快答时间戳 */
    this.fastStampsByConversation = new Map()
  }

  /** 按 seedMode 计算短语抽选 seed（'stable' 恒定；'rotate' 按发送者递增计数 + 分钟桶滚动）。 */
  seedFor(senderUin = '', now = this.now()) {
    const senderKey = String(senderUin ?? '')
    const base = stableSeed(senderKey)
    if (this.seedMode !== 'rotate') return base
    const count = this.seedCountBySender.get(senderKey) ?? 0
    const minuteBucket = Math.floor((Number.isFinite(Number(now)) ? Number(now) : 0) / 60_000)
    return base + count + minuteBucket
  }

  /** 同一人在窗口内的快答时间戳（顺带剪掉过期戳） */
  #senderStamps(senderKey, now) {
    let stamps = this.fastStampsBySender.get(senderKey)
    if (!stamps) {
      stamps = []
      this.fastStampsBySender.set(senderKey, stamps)
    }
    const cutoff = now - Math.max(1, this.perPersonWindowMin) * 60_000
    let drop = 0
    while (drop < stamps.length && stamps[drop] < cutoff) drop += 1
    if (drop > 0) stamps.splice(0, drop)
    return stamps
  }

  #stamps(conversationKey) {
    let stamps = this.fastStampsByConversation.get(conversationKey)
    if (!stamps) {
      stamps = []
      this.fastStampsByConversation.set(conversationKey, stamps)
    }
    return stamps
  }

  /** 该会话最近一小时快答了几条（顺带剪掉过期戳）。 */
  repliesThisHour(conversationKey, now = this.now()) {
    const stamps = this.#stamps(conversationKey)
    const cutoff = now - 3_600_000
    let drop = 0
    while (drop < stamps.length && stamps[drop] < cutoff) drop += 1
    if (drop > 0) stamps.splice(0, drop)
    return stamps.length
  }

  /**
   * 判这一条唤醒消息走哪条路。不产生副作用（只有调用 recordFast 才记冷却）。
   *
   * @param {{
   *   text: string,
   *   names?: string[],
   *   addressed?: boolean,
   *   senderUin?: string,
   *   conversationKey?: string,
   *   isOwner?: boolean,
   *   now?: number,
   *   hour?: number,
   * }} input
   * @returns {{lane: 'fast'|'llm', reason: string, rest: string, phrase?: string, waitMs?: number}}
   */
  decide({
    text,
    names = [],
    addressed = false,
    senderUin = '',
    conversationKey = '',
    isOwner = false,
    now = this.now(),
    hour,
  } = {}) {
    if (!this.enabled) return { lane: 'llm', reason: 'fast_lane_disabled', rest: '' }

    const c = classify({ text, names, addressed })
    if (c.lane !== 'fast') return { lane: 'llm', reason: c.reason, rest: c.rest }

    // 配置化的长度闸：纯函数里 maxRestChars 只影响"理由"，这里让它真的起作用。
    if (c.rest.length > this.maxRestChars) {
      return { lane: 'llm', reason: 'too_long', rest: c.rest }
    }

    const senderKey = String(senderUin)
    const lastFastAt = this.lastFastBySender.get(senderKey) ?? 0

    // 闸③-a：同一人窗口配额（甲方口径「2/5」= 5 分钟最多 2 次快答）
    const personWin = allowInWindow({
      stamps: this.#senderStamps(senderKey, now),
      now,
      windowMin: this.perPersonWindowMin,
      cap: this.perPersonWindowCap,
    })

    // 闸③-b：单群小时配额（甲方口径「5/1」= 每小时 5 次）
    const groupWin = allowInWindow({
      stamps: this.#stamps(conversationKey),
      now,
      windowMin: 60,
      cap: this.perGroupHourCap,
    })

    if (!personWin.ok || !groupWin.ok) {
      const quotaReason = !personWin.ok ? 'person_window_cap' : 'group_hour_cap'
      // 配额用完，但还在"升级窗口"里 → 走 LLM 接着聊（不沉默、也不刷快答）
      const escalate = shouldEscalate({ now, lastFastAt, windowMin: this.escalateWindowMin })
      if (escalate.escalate) {
        return { lane: 'llm', reason: 'escalate_after_quota', detail: quotaReason, rest: c.rest }
      }
      if (this.blockPolicy === 'llm') return { lane: 'llm', reason: quotaReason, rest: c.rest }
      return { lane: 'silent', reason: quotaReason, rest: c.rest }
    }

    const h = Number.isFinite(Number(hour)) ? Number(hour) : new Date(now).getHours()
    const relationship = isOwner ? 'owner' : 'group'
    let phrase = pickPhrase({
      hour: h,
      relationship,
      moodBand: 'calm',
      seed: this.seedFor(senderKey, now),
    })
    if (!isSafePhrase(phrase)) {
      this.logger(`[fastlane] 短语不安全，改用兜底: ${JSON.stringify(phrase)}`)
      phrase = FALLBACK_PHRASE
    }
    return { lane: 'fast', reason: c.reason, rest: c.rest, phrase }
  }

  /** 只有真正把快答发出去之后才记冷却。 */
  recordFast({ senderUin = '', conversationKey = '', now = this.now() } = {}) {
    const senderKey = String(senderUin)
    this.lastFastBySender.set(senderKey, now)
    if (this.seedMode === 'rotate') {
      this.seedCountBySender.set(senderKey, (this.seedCountBySender.get(senderKey) ?? 0) + 1)
    }
    this.#senderStamps(senderKey, now).push(now)
    this.#stamps(conversationKey).push(now)
    // 内存不无限长：超过 5000 个发送人就丢掉最旧的（Map 保序）。
    while (this.lastFastBySender.size > 5000) {
      const oldest = this.lastFastBySender.keys().next().value
      this.lastFastBySender.delete(oldest)
      this.fastStampsBySender.delete(oldest)
      this.seedCountBySender.delete(oldest)
    }
  }

  /** 给 qq_bridge_status 看的最小状态。 */
  stats(now = this.now()) {
    let repliesThisHour = 0
    for (const key of this.fastStampsByConversation.keys()) {
      repliesThisHour += this.repliesThisHour(key, now)
    }
    return {
      enabled: this.enabled,
      max_rest_chars: this.maxRestChars,
      per_person_window: `${this.perPersonWindowCap}/${this.perPersonWindowMin}min`,
      per_group_hour_cap: this.perGroupHourCap,
      escalate_window_min: this.escalateWindowMin,
      block_policy: this.blockPolicy,
      seed_mode: this.seedMode,
      senders_tracked: this.lastFastBySender.size,
      conversations: this.fastStampsByConversation.size,
      replies_this_hour: repliesThisHour,
    }
  }
}
