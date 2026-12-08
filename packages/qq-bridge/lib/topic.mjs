// lib/topic.mjs —— 话题衰减（task-15）
//
// 借鉴 **astrbot_plugin_chat_decay**（Hyperfish0917/astrbot_plugin_chat_decay）的
//"对话衰减"思路，配上设计稿《群聊接话机制-对照与改造-v1》§一/§三 的概率表：
//
//   显式唤醒（@她 / 喊名字 / 引用她 / 私聊）              → 100%（**不抽签**）
//   她刚发过一条之后 30 秒内，同一人接着说"带接话语气"的话  → 第1轮 100% / 第2轮 80% / 第3轮 50%（最多 3 轮）
//   跟进未命中（抽签输了）或满 3 轮                        → 关话题 + 90 秒冷却
//   没有话题（超 30 秒 / 换人 / 没接话语气）               → 冷启动 5%（未命中**不进**冷却）
//   冷却中                                              → 普通消息不参与抽签；显式唤醒永远放行并清冷却
//
// 一句话：人不是"看到就回"，而是"被叫必回、话题内高概率接、冷却中不说话"。
// 这就是甲方说的"太人机"的对症药：原来窗口内 100% 全回（话痨），窗口外 0%（不叫不理）。
//
// 纯状态机：不碰网络、不读磁盘、零外部依赖；now 与 rng 都可注入，坏输入不抛错。
// 状态全在内存（按 conversationKey 隔离），stop()/clear() 清空。

/** 默认参数（DEFAULT_CONFIG.topicDecay 引用它的一份拷贝）。 */
export const DEFAULT_TOPIC_DECAY = {
  enabled: true,
  /** 话题活跃窗口：她说过话之后多少毫秒内还算"同一个话题"（设计稿：30 秒） */
  activeWindowMs: 30_000,
  /** 抽签未命中后的冷却（设计稿：90 秒） */
  cooldownMs: 90_000,
  /** 第 1/2/3 轮的接话概率（chat_decay 的 100% → 80% → 50%） */
  rates: [1, 0.8, 0.5],
  /** 最多几轮（满 3 轮 → 关话题 + 冷却） */
  maxTurns: 3,
  /** 冷启动插话概率（AstrBot 是 20%，小群更保守：5%） */
  coldStartRate: 0.05,
  /** 是否允许同群其他人顺嘴接茬（默认 false 保持旧行为） */
  allowOtherSenders: false,
  /** 其他人接茬时的概率折扣系数（默认 0.7） */
  otherSenderRateFactor: 0.7,
  /** 满 maxTurns 后是否改为最后一档平滑衰减（默认 false 保持旧行为：硬关话题+冷却） */
  softTail: false,
}

/**
 * "接话语气"启发式（照 chat_decay 的判据）：命中即认为这句话是在接上文。
 * 另有"与上一条有词重叠"作补充判据（见 `hasContinuationCue`）。
 */
export const CONTINUATION_CUE_RE = /那|所以|怎么|为什么|呢|？|\?/

/** 话题正文留存上限（只为算重叠，不为展示；够用即可）。 */
const TEXT_CLIP = 200

function clipText(value) {
  return String(value ?? '').slice(0, TEXT_CLIP)
}

function numberOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/**
 * 兜底分词器（只在没注入 tokenize 时用）：英文按词、数字原样、中文 2-gram。
 * 桥里会注入 index.js 的 `tokenizeFocusText`（与接话门共用一套分词，口径一致）。
 *
 * @param {string} text
 * @returns {Set<string>}
 */
export function defaultTokenize(text = '') {
  const cleaned = String(text ?? '').toLowerCase()
  const tokens = new Set()
  for (const match of cleaned.matchAll(/[a-z][a-z0-9_]+/g)) tokens.add(match[0])
  for (const match of cleaned.matchAll(/\d+/g)) tokens.add(match[0])
  for (const match of cleaned.matchAll(/[\u3400-\u4dbf\u4e00-\u9fff]+/g)) {
    const run = match[0]
    if (run.length === 1) {
      tokens.add(run)
      continue
    }
    for (let i = 0; i + 2 <= run.length; i += 1) tokens.add(run.slice(i, i + 2))
  }
  return tokens
}

/**
 * 这条消息像不像"在接上文"？（纯函数，可直接单测）
 *
 * 判据（**任一**命中就算）：
 *   1. 含接话词：那 / 所以 / 怎么 / 为什么 / 呢 / ？ / ?
 *   2. 与 `prevTexts`（她这条话题里"上一来一回"的两句）有 ≥1 个词重叠
 *
 * @param {string} text 当前这条
 * @param {string[]|string} [prevTexts] 上一条（可传多句，如 [对方上句, 她自己的回话]）
 * @param {(text: string) => Set<string>} [tokenize]
 * @returns {boolean}
 */
export function hasContinuationCue(text, prevTexts = [], tokenize = defaultTokenize, options = {}) {
  const body = String(text ?? '')
  if (!body.trim()) return false
  const requireOverlap = options?.requireOverlap === true
  if (!requireOverlap && CONTINUATION_CUE_RE.test(body)) return true

  const useTokenize = typeof tokenize === 'function' ? tokenize : defaultTokenize
  let tokens
  try {
    tokens = useTokenize(body)
  } catch {
    return false
  }
  if (!tokens || typeof tokens.has !== 'function' || tokens.size === 0) return false

  const list = Array.isArray(prevTexts) ? prevTexts : [prevTexts]
  for (const raw of list) {
    const prev = String(raw ?? '')
    if (!prev) continue
    let prevTokens
    try {
      prevTokens = useTokenize(prev)
    } catch {
      continue
    }
    if (!prevTokens || typeof prevTokens.has !== 'function') continue
    for (const token of tokens) {
      if (prevTokens.has(token)) return true
    }
  }
  return false
}

/**
 * 话题衰减配置归一化（缺项补默认、坏值回落，**永不抛错**）。
 * `rng` 是函数（测试注入用），原样保留；其它类型一律忽略。
 *
 * @param {object} [input]
 */
export function normalizeTopicConfig(input = {}) {
  const base = DEFAULT_TOPIC_DECAY
  const source = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const out = {}

  out.enabled = source.enabled !== false
  out.activeWindowMs = Math.round(
    clampNumber(source.activeWindowMs, base.activeWindowMs, 1, 24 * 60 * 60_000),
  )
  out.cooldownMs = Math.round(clampNumber(source.cooldownMs, base.cooldownMs, 0, 24 * 60 * 60_000))

  const rates = []
  for (const raw of Array.isArray(source.rates) ? source.rates : base.rates) {
    const n = Number(raw)
    // 概率必须落在 [0,1]；坏值跳过，别把 1.5 当成"必回"
    if (Number.isFinite(n) && n >= 0 && n <= 1) rates.push(n)
  }
  out.rates = rates.length > 0 ? rates : [...base.rates]

  out.maxTurns = Math.max(1, Math.round(clampNumber(source.maxTurns, base.maxTurns, 1, 50)))
  out.coldStartRate = clampNumber(source.coldStartRate, base.coldStartRate, 0, 1)
  out.allowOtherSenders = source.allowOtherSenders === true
  out.otherSenderRateFactor = clampNumber(
    source.otherSenderRateFactor,
    base.otherSenderRateFactor,
    0,
    1,
  )
  out.softTail = source.softTail === true
  out.rng = typeof source.rng === 'function' ? source.rng : null
  return out
}

/**
 * 话题状态机（按 conversationKey 隔离，全内存）。
 *
 * - `noteReply()`：她**真发出去**一条后调用 → 开话题 / 推进轮次 / 满 3 轮就关话题+冷却；
 * - `inspect()`：判定这条要不要抽签、抽多少（只读，不推进状态）；
 * - `decay()`：抽签没中 → 关话题 + 冷却；
 * - `clear()`：stop() 时清空。
 */
export class TopicWindows {
  constructor(options = {}) {
    const config = normalizeTopicConfig(options)
    this.enabled = config.enabled
    this.activeWindowMs = config.activeWindowMs
    this.cooldownMs = config.cooldownMs
    this.rates = config.rates
    this.maxTurns = config.maxTurns
    this.coldStartRate = config.coldStartRate
    this.allowOtherSenders = config.allowOtherSenders
    this.otherSenderRateFactor = config.otherSenderRateFactor
    this.softTail = config.softTail

    this.now = typeof options?.now === 'function' ? options.now : Date.now
    this.tokenize = typeof options?.tokenize === 'function' ? options.tokenize : defaultTokenize
    this.logger = typeof options?.logger === 'function' ? options.logger : () => {}

    /** @type {Map<string, {senderUin: string, openedAt: number, lastReplyAt: number, turn: number, lastText: string, lastReplyText: string}>} */
    this.topics = new Map()
    /** @type {Map<string, number>} 会话键 → 冷却到什么时候（毫秒时间戳） */
    this.cooldowns = new Map()
    this.counters = { opened: 0, advanced: 0, closed: 0, cooled: 0, expired: 0 }
  }

  /** 该轮次的接话概率（越界时取最后一档，绝不超过 1）。 */
  rateForTurn(turn) {
    const index = Math.min(Math.max(0, Math.round(numberOr(turn, 0))), this.rates.length - 1)
    const rate = Number(this.rates[index])
    return Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : this.coldStartRate
  }

  cooldownLeft(conversationKey, now = this.now()) {
    const key = String(conversationKey ?? '')
    const until = this.cooldowns.get(key)
    const at = numberOr(now, this.now())
    if (until === undefined) return 0
    if (at >= until) {
      this.cooldowns.delete(key)
      return 0
    }
    return until - at
  }

  /**
   * 判定：这条消息该按哪一档抽签（**不推进轮次**；顺手懒回收过期话题/过期冷却）。
   *
   * @param {{conversationKey?: string, senderUin?: string|number, text?: string, now?: number}} [input]
   * @returns {{
   *   mode: 'cooldown'|'continue'|'cold',
   *   rate: number,
   *   turn: number,
   *   active: boolean,
   *   cooldownLeftMs: number,
   *   senderUin: string|null,
   *   reason?: string,
   * }}
   */
  inspect(input = {}) {
    const key = String(input?.conversationKey ?? '')
    const at = numberOr(input?.now, this.now())
    const sender = String(input?.senderUin ?? '')
    const text = String(input?.text ?? '')

    const left = this.cooldownLeft(key, at)
    if (left > 0) {
      return { mode: 'cooldown', rate: 0, turn: 0, active: false, cooldownLeftMs: left, senderUin: null, reason: 'cooling' }
    }

    const topic = this.topics.get(key)
    if (!topic) {
      return { mode: 'cold', rate: this.coldStartRate, turn: 0, active: false, cooldownLeftMs: 0, senderUin: null, reason: 'no_topic' }
    }

    // 超过活跃窗口 → 话题失效（**不进**冷却：这不是"她不想聊"，是"话头过去了"）
    if (!(at - numberOr(topic.lastReplyAt, at) <= this.activeWindowMs)) {
      this.topics.delete(key)
      this.counters.expired += 1
      return { mode: 'cold', rate: this.coldStartRate, turn: 0, active: false, cooldownLeftMs: 0, senderUin: topic.senderUin ?? null, reason: 'expired' }
    }

    // 换人 → 默认不继承高概率（回到冷启动）；allowOtherSenders=true 时允许同群其他人顺嘴接茬
    const isSameSender = String(topic.senderUin ?? '') === sender
    if (!isSameSender && !this.allowOtherSenders) {
      return { mode: 'cold', rate: this.coldStartRate, turn: 0, active: true, cooldownLeftMs: 0, senderUin: topic.senderUin ?? null, reason: 'sender_changed' }
    }

    // 没有接话迹象 → 也回到冷启动（"在吗""哈哈哈"这种不是在接话）
    const cue = hasContinuationCue(
      text,
      [topic.lastText, topic.lastReplyText],
      this.tokenize,
      !isSameSender && this.allowOtherSenders ? { requireOverlap: true } : undefined,
    )
    if (!cue) {
      return {
        mode: 'cold',
        rate: this.coldStartRate,
        turn: numberOr(topic.turn, 0),
        active: true,
        cooldownLeftMs: 0,
        senderUin: topic.senderUin ?? null,
        reason: isSameSender ? 'no_cue' : 'sender_changed_no_cue',
      }
    }

    const turn = Math.min(numberOr(topic.turn, 0), Math.max(0, this.maxTurns - 1))
    const baseRate = this.rateForTurn(turn)
    const rate = isSameSender
      ? baseRate
      : Math.max(0, Math.min(1, baseRate * this.otherSenderRateFactor))
    return {
      mode: 'continue',
      rate,
      turn,
      active: true,
      cooldownLeftMs: 0,
      senderUin: topic.senderUin ?? null,
      otherSender: !isSameSender,
    }
  }

  /**
   * 她**真发出去**一条之后调用。
   *
   * `explicit: true`（显式唤醒后的那条回复）→ 刷新话题：turn 归 0、清冷却。
   * 否则：同一人且话题还活着 → 推进一轮；不同人/过期 → 开新话题（turn=0）；
   *       推进后满 `maxTurns` → 关话题 + 冷却。
   *
   * @param {{conversationKey?: string, senderUin?: string|number, text?: string, replyText?: string, now?: number, explicit?: boolean}} [input]
   * @returns {{ok: boolean, action: 'refreshed'|'opened'|'advanced'|'closed'|'skipped', turn?: number, cooldownLeftMs?: number}}
   */
  noteReply(input = {}) {
    const key = String(input?.conversationKey ?? '')
    if (!key) return { ok: false, action: 'skipped' }
    const at = numberOr(input?.now, this.now())
    const sender = String(input?.senderUin ?? '')
    const lastText = clipText(input?.text)
    const lastReplyText = clipText(input?.replyText)

    // 显式唤醒 = 话题刷新（必回的那条不该把轮次往前推）
    if (input?.explicit === true) {
      this.cooldowns.delete(key)
      this.topics.set(key, { senderUin: sender, openedAt: at, lastReplyAt: at, turn: 0, lastText, lastReplyText })
      this.counters.opened += 1
      return { ok: true, action: 'refreshed', turn: 0 }
    }

    const topic = this.topics.get(key)
    const withinWindow = Boolean(topic && at - numberOr(topic.lastReplyAt, at) <= this.activeWindowMs)
    const sameSender = Boolean(topic && String(topic.senderUin ?? '') === sender)
    const alive = Boolean(withinWindow && (sameSender || this.allowOtherSenders))

    if (!alive) {
      this.topics.set(key, { senderUin: sender, openedAt: at, lastReplyAt: at, turn: 0, lastText, lastReplyText })
      this.counters.opened += 1
      return { ok: true, action: 'opened', turn: 0 }
    }

    const nextTurn = numberOr(topic.turn, 0) + 1
    if (nextTurn >= this.maxTurns) {
      if (this.softTail) {
        // softTail: 不硬关话题+强制冷却，保持在最后一档低概率平滑衰减，仅抽签未中时才自然收尾
        const clampedTurn = Math.max(0, this.maxTurns - 1)
        topic.turn = clampedTurn
        topic.senderUin = sender
        topic.lastReplyAt = at
        topic.lastText = lastText
        topic.lastReplyText = lastReplyText
        this.counters.advanced += 1
        return { ok: true, action: 'advanced', turn: clampedTurn }
      }
      // 满 maxTurns 轮 → 关话题 + 冷却（人聊到一个话头也会自然收住）
      const closed = this.decay({ conversationKey: key, now: at, reason: 'max_turns' })
      return { ok: true, action: 'closed', turn: this.maxTurns, cooldownLeftMs: closed.cooldownLeftMs }
    }

    topic.turn = nextTurn
    topic.senderUin = sender
    topic.lastReplyAt = at
    topic.lastText = lastText
    topic.lastReplyText = lastReplyText
    this.counters.advanced += 1
    return { ok: true, action: 'advanced', turn: nextTurn }
  }

  /**
   * 抽签没中 / 满轮次 → 关话题 + 冷却。
   * @param {{conversationKey?: string, now?: number, reason?: string}} [input]
   */
  decay(input = {}) {
    const key = String(input?.conversationKey ?? '')
    if (!key) return { ok: false, closed: false, cooldownLeftMs: 0 }
    const at = numberOr(input?.now, this.now())
    const had = this.topics.delete(key)
    let cooldownLeftMs = 0
    if (this.cooldownMs > 0) {
      this.cooldowns.set(key, at + this.cooldownMs)
      cooldownLeftMs = this.cooldownMs
      this.counters.cooled += 1
    }
    if (had) this.counters.closed += 1
    return { ok: true, closed: had, reason: String(input?.reason ?? 'decay'), cooldownLeftMs }
  }

  /** 显式唤醒放行 → 顺手把冷却清掉（"叫了必回"，冷却不该拦她）。 */
  clearCooldown(conversationKey) {
    return this.cooldowns.delete(String(conversationKey ?? ''))
  }

  /** 该会话当前快照（status / 测试用；只读，不推进状态）。 */
  state(conversationKey, now = this.now()) {
    const key = String(conversationKey ?? '')
    const at = numberOr(now, this.now())
    const topic = this.topics.get(key)
    const cooldownLeftMs = this.cooldownLeft(key, at)
    const active = Boolean(topic && at - numberOr(topic.lastReplyAt, at) <= this.activeWindowMs)
    return {
      conversation_key: key,
      has_topic: Boolean(topic) && active,
      sender_uin: topic?.senderUin ?? null,
      turn: numberOr(topic?.turn, 0),
      age_ms: topic ? Math.max(0, at - numberOr(topic.lastReplyAt, at)) : 0,
      cooldown_left_ms: cooldownLeftMs,
    }
  }

  /** stop()/插件卸载：清空话题与冷却（返回清掉的会话数）。 */
  clear() {
    const n = this.topics.size + this.cooldowns.size
    this.topics.clear()
    this.cooldowns.clear()
    return n
  }

  stats() {
    return {
      enabled: this.enabled,
      active_topics: this.topics.size,
      cooling_sessions: this.cooldowns.size,
      active_window_ms: this.activeWindowMs,
      cooldown_ms: this.cooldownMs,
      rates: [...this.rates],
      max_turns: this.maxTurns,
      cold_start_rate: this.coldStartRate,
      allow_other_senders: this.allowOtherSenders,
      other_sender_rate_factor: this.otherSenderRateFactor,
      soft_tail: this.softTail,
      opened: this.counters.opened,
      advanced: this.counters.advanced,
      closed: this.counters.closed,
      cooled: this.counters.cooled,
      expired: this.counters.expired,
    }
  }
}

export default TopicWindows
