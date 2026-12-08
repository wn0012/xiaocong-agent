// 专注窗口 + 话题衰减（重构阶段 3：由 index.js 机械搬出，逻辑一字未改）
import { judgeFocusRelevance } from './focus-config.mjs'
import { isTooShortForUnsolicited } from './group-addressing.mjs'
import { decideSpeak } from './speak.mjs'
import { hasContinuationCue } from './topic.mjs'
import { isPlainObject, numberOr } from './util.mjs'

export function createFocusTopic({
  config,
  focus,
  focusConfig,
  topicWindows,
  topicConfig,
  interestConfig,
  interestCooldowns,
  explicitWakeEnvelopes,
  rng,
  clock,
  stats,
  logger,
  onError,
  quota,
  sendChunks,
  relationTierFor,
  moodNow,
}) {
  // 接话门用的"最近发言"小历史（会话键 → 最近若干条 {senderUin, text, at}）。
  // 不依赖 lib/wakeup.mjs 的 RingBuffer：那个只收"没被唤醒"的消息，
  // 而这里要拿**窗口主人刚 @ 过的那句**当上下文（不然紧跟着的接话永远算不出重叠）。
  // 容量留宽一点（≥50）：群里别人刷屏时，主人最近 3 轮不能被挤掉。
  const focusHistory = new Map()
  const focusHistoryLimit = () => Math.max(50, focusConfig.lookback * 10)

  /** 记一条发言进小历史（每个会话最多 focusHistoryLimit 条）。 */
  function rememberFocusTurn(envelope) {
    const key = envelope.conversationKey
    const list = focusHistory.get(key) ?? []
    list.push({ senderUin: String(envelope.senderUin), text: String(envelope.text ?? '').slice(0, 500), at: clock() })
    while (list.length > focusHistoryLimit()) list.shift()
    focusHistory.set(key, list)
  }

  /** 取该会话里"窗口主人"（=当前发送者）最近 lookback 轮说的话，供重叠判定。 */
  function recentOwnerTexts(envelope) {
    const list = focusHistory.get(envelope.conversationKey) ?? []
    const texts = []
    for (let i = list.length - 1; i >= 0 && texts.length < focusConfig.lookback; i -= 1) {
      if (list[i].senderUin === String(envelope.senderUin)) texts.push(list[i].text)
    }
    return texts
  }

  /** 接话门：窗口免 @ 的这条要不要真接（纯函数判定 + 本会话最近发言）。 */
  function relevanceFor(envelope) {
    if (!focusConfig.relevanceGate) return null
    return judgeFocusRelevance({
      text: envelope.text,
      recentTexts: recentOwnerTexts(envelope),
      minOverlap: focusConfig.minOverlap,
    })
  }

  // 关闭原因分布 + 最近关闭记录（qq_bridge_status 的 focus 段用）
  const focusClosures = { total: 0, counts: {}, recent: [] }

  /* -------------------------------------------------- 专注窗口（task-9 接线） */

  /** 额度可能是 Infinity（主人不限）——JSON 里用 null 表示"不限"。 */
  function quotaValue(value) {
    if (value === Infinity) return null
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }

  /** 关窗计数 + 日志（tick 与收尾共用）。不够格的 entry 直接忽略。 */
  function recordFocusClose(entry, via) {
    if (!entry) return null
    const reason = String(entry.reason ?? 'unknown')
    stats.focusCloses += 1
    focusClosures.total += 1
    focusClosures.counts[reason] = (focusClosures.counts[reason] ?? 0) + 1
    focusClosures.recent.push({
      thread: entry.thread ?? null,
      tier: entry.tier ?? null,
      reason,
      quota_left: quotaValue(entry.quotaLeft),
      ttl_left_s: Math.max(0, Math.round(numberOr(entry.ttlLeftMs, 0) / 1000)),
      via,
      at: new Date(clock()).toISOString(),
    })
    while (focusClosures.recent.length > 10) focusClosures.recent.shift()
    logger(`[focus] closed ${entry.thread ?? '?'} reason=${reason} via=${via}`)
    return entry
  }

  /** 查一条消息对应窗口的状态（状态机防御性很好，这里再兜一层）。 */
  function focusViewFor(envelope, now = clock()) {
    try {
      return focus.check({
        conversationKey: envelope.conversationKey,
        senderUin: envelope.senderUin,
        now,
      })
    } catch (error) {
      onError(`focus.check 失败: ${error?.message ?? error}`)
      return {
        thread: null,
        open: false,
        active: false,
        state: 'invalid',
        tier: null,
        ttlLeftMs: 0,
        quotaLeft: 0,
        closeHint: null,
        reason: 'check_failed',
      }
    }
  }

  /**
   * 唤醒门的前半段：窗口内免 @（只对窗口主人生效，因为 state 机按人绑窗口）。
   * 注意：`first_at_not_self` 否决优先于免 @ —— 那句是在跟别人说话，
   * 有窗口也不该插话（设计稿"免 @ 不免抢话"）。
   */
  function focusGateFor(envelope, wake) {
    if (!focusConfig.enabled) {
      return { addressed: Boolean(wake.wake), gate: wake.wake ? 'wake' : 'not_addressed', view: null, windowAddressed: false }
    }
    const view = focusViewFor(envelope)
    const windowAddressed = Boolean(view.active && view.tier && view.tier !== 'none')
    const addressed = Boolean(wake.wake || (windowAddressed && wake.veto !== 'first_at_not_self'))
    const gate = wake.wake ? 'wake' : addressed ? 'focus_window' : 'not_addressed'
    return { addressed, gate, view, windowAddressed }
  }

  /** 主人开口：把同会话里别人的**活跃**窗口挂起（不关，10 分钟内可恢复）。 */
  function suspendOtherWindows(envelope) {
    const suspended = []
    try {
      for (const snapshot of focus.threads({ conversationKey: envelope.conversationKey })) {
        if (snapshot.senderUin === envelope.senderUin) continue
        if (snapshot.state !== 'active') continue
        const result = focus.suspend({ thread: snapshot.thread, now: clock() })
        if (result.ok) {
          suspended.push({ thread: snapshot.thread, tier: snapshot.tier })
          logger(`[focus] owner_interrupt suspend ${snapshot.thread} tier=${snapshot.tier} recover=${Math.round(numberOr(result.recoverInMs, 0) / 1000)}s`)
        }
      }
    } catch (error) {
      onError(`focus.suspend 失败: ${error?.message ?? error}`)
    }
    return suspended
  }

  /** 开窗 / 恢复：真正被唤醒但还没有可用窗口时调用。 */
  function ensureFocusWindow(envelope, view) {
    if (view?.active) return view
    const input = { conversationKey: envelope.conversationKey, senderUin: envelope.senderUin, now: clock() }

    // 挂起的窗口（主人打断）或被抢的窗口（10 分钟内）优先恢复，不新开一个
    const resumable =
      view?.state === 'suspended' ||
      (view?.state === 'closed' && view?.reason === 'superseded' && numberOr(view?.resumableInMs, 0) > 0)
    if (resumable) {
      const resumed = focus.resume(input)
      if (resumed.ok) {
        logger(`[focus] resume-on-wake ${resumed.thread} tier=${resumed.tier} quotaLeft=${quotaValue(resumed.quotaLeft) ?? '∞'}`)
        return focusViewFor(envelope)
      }
    }

    const opened = focus.open({ ...input, tier: relationTierFor(envelope) })
    if (opened.ok) {
      stats.focusOpen += 1
      logger(
        `[focus] open-on-wake ${opened.thread} tier=${opened.tier} ttl=${Math.round(numberOr(opened.ttlMs, 0) / 1000)}s ` +
          `quota=${quotaValue(opened.quota) ?? '∞'}${opened.superseded?.length ? ` superseded=${opened.superseded.join(',')}` : ''}`,
      )
    } else {
      logger(`[focus] open 被拒 ${envelope.conversationKey}#${envelope.senderUin}: ${opened.reason}`)
    }
    return focusViewFor(envelope)
  }

  /**
   * 关窗。收尾提示（closeHint）里 `quota_exhausted` 是合法关闭原因；
   * `ttl_expiring` 只是"将尽"提示，落日志时记成 `ttl_expired`（原因枚举里没有 expiring）。
   */
  function closeFocusWindow(thread, hint, via) {
    if (!thread) return null
    const reason = hint === 'ttl_expiring' ? 'ttl_expired' : hint
    try {
      const closed = focus.close({ thread, now: clock(), reason })
      if (!closed?.closed) return null
      closed.hint = hint ?? null
      return recordFocusClose(closed, via)
    } catch (error) {
      onError(`focus.close 失败: ${error?.message ?? error}`)
      return null
    }
  }

  /** 发一次后用掉线程额度（consume 已顺带续期，不再重复 touch）。 */
  function noteFocusSent(envelope) {
    if (!focusConfig.enabled) return null
    try {
      const used = focus.consume({
        conversationKey: envelope.conversationKey,
        senderUin: envelope.senderUin,
        now: clock(),
      })
      if (used?.ok) {
        stats.focusConsumed += 1
        logger(
          `[focus] consume ${used.thread} quotaLeft=${quotaValue(used.quotaLeft) ?? '∞'} ` +
            `ttlLeft=${Math.round(numberOr(used.ttlLeftMs, 0) / 1000)}s${used.closeHint ? ` hint=${used.closeHint}` : ''}`,
        )
      } else if (used?.reason && used.reason !== 'no_window') {
        logger(`[focus] consume 未扣（${used.reason}）${envelope.conversationKey}#${envelope.senderUin}`)
      }
      return used
    } catch (error) {
      onError(`focus.consume 失败: ${error?.message ?? error}`)
      return null
    }
  }

  /** 被叫醒但没回（[SILENT] / 快车道配额 / 回合失败）→ 只续期，不扣额度。 */
  function noteFocusTouch(envelope) {
    if (!focusConfig.enabled) return null
    try {
      return focus.touch({
        conversationKey: envelope.conversationKey,
        senderUin: envelope.senderUin,
        now: clock(),
      })
    } catch (error) {
      onError(`focus.touch 失败: ${error?.message ?? error}`)
      return null
    }
  }

  /* ---------------------------------------------- 话题衰减（task-15 §1 接线） */

  /**
   * 抽一次签（可复现：rng 可注入）。
   * @returns {{roll: number, hit: boolean}}
   */
  function drawTopic(rate) {
    let roll = NaN
    try {
      roll = Number(rng())
    } catch (error) {
      onError(`topic.rng 抛错（按没抽中处理）: ${error?.message ?? error}`)
      roll = NaN
    }
    const safeRate = Number.isFinite(Number(rate)) ? Math.min(1, Math.max(0, Number(rate))) : 0
    // rate=1 时 roll<1 必中；rate=0 永远不中；坏 roll 当"没抽中"
    const hit = Number.isFinite(roll) && roll >= 0 && roll < 1 ? roll < safeRate : false
    return { roll: Number.isFinite(roll) ? roll : null, hit }
  }

  /**
   * 非显式唤醒的消息 → 话题衰减判定（纯判定 + 记账；命中与否由调用方决定走哪条路）。
   *
   * 顺序（设计稿 §三）：
   *   1. 冷却中 → 不抽签，只旁听（reason=topic_cooldown）；
   *   2. 话题内（30s / 同一人 / 有接话迹象）→ 按轮次抽 100/80/50；没中 → 关话题 + 冷却；
   *   3. 没话题（超时 / 换人 / 没接话迹象）→ 冷启动 5%；没中**不进**冷却。
   *
   * task-20 §C：**概率乘上情绪系数 e**（calm 1.0 / low .75 / bad .45 / bottom .35）。
   *   "心情差就少说话"落在抽签概率上，不是另外加一道闸；e 一并写进 decisions.topic.e。
   *
   * @param {{mode:string, band:string, e:number}|null} [mood] 本轮情绪快照（缺省按 calm）
   * @returns {{mode: string, rate: number, baseRate: number, e: number, moodBand: string, turn: number, roll: number|null, hit: boolean, missReason: string|null, cooldownLeftMs: number, cooldownStarted: boolean}}
   */
  function topicGateFor(envelope, mood = null, interestMatch = null) {
    const key = envelope.conversationKey
    const senderUin = String(envelope.senderUin)
    const now = clock()
    const preview = topicWindows.inspect({ conversationKey: key, senderUin, text: envelope.text, now })
    // 情绪系数 e：只在"差"的方向作用（0.35..1.0），坏值按 1（fail-open）
    const rawFactor = Number(mood?.e)
    const e = Number.isFinite(rawFactor) ? Math.min(1, Math.max(0, rawFactor)) : 1
    const moodBand = typeof mood?.band === 'string' && mood.band ? mood.band : 'calm'

    if (preview.mode === 'cooldown') {
      stats.topicCooldownListened += 1
      return {
        mode: 'cooldown',
        rate: 0,
        baseRate: 0,
        e,
        moodBand,
        turn: 0,
        roll: null,
        hit: false,
        missReason: 'topic_cooldown',
        cooldownLeftMs: Math.max(0, Math.round(numberOr(preview.cooldownLeftMs, 0))),
        cooldownStarted: false,
        interestBoosted: false,
        interestTerms: [],
        interestKind: null,
      }
    }

    let baseRate = Math.max(0, Math.min(1, numberOr(preview.rate, 0)))
    const interestBoosted = preview.mode === 'cold' && interestMatch?.matched === true
    if (preview.mode === 'cold' && !interestBoosted && isTooShortForUnsolicited(envelope.text, 'cold')) {
      return {
        mode: 'cold',
        rate: 0,
        baseRate: 0,
        e,
        moodBand,
        turn: preview.turn,
        roll: null,
        hit: false,
        missReason: 'too_short_cold',
        cooldownLeftMs: 0,
        cooldownStarted: false,
        interestBoosted: false,
        interestTerms: [],
        interestKind: null,
      }
    }
    if (preview.mode === 'continue' && preview.otherSender && isTooShortForUnsolicited(envelope.text, 'other_continue')) {
      return {
        mode: 'continue',
        rate: 0,
        baseRate: 0,
        e,
        moodBand,
        turn: preview.turn,
        roll: null,
        hit: false,
        missReason: 'too_short_other_continue',
        cooldownLeftMs: 0,
        cooldownStarted: false,
        interestBoosted: false,
        interestTerms: [],
        interestKind: null,
      }
    }
    const interestTerms = interestBoosted && Array.isArray(interestMatch.matchedTerms)
      ? [...interestMatch.matchedTerms]
      : []
    const interestKind = interestBoosted ? (interestMatch.signal?.kind ?? null) : null
    if (interestBoosted) {
      const boosted = Math.max(0, Math.min(1, numberOr(interestMatch.boostRate, 0)))
      baseRate = Math.max(baseRate, boosted)
    }
    const rate = Math.max(0, Math.min(1, baseRate * e))
    const { roll, hit } = drawTopic(rate)
    if (hit) {
      if (preview.mode === 'continue') stats.topicContinued += 1
      else stats.coldStartHit += 1
      logger(
        `[topic] 抽中 ${preview.mode}${interestBoosted ? '+interest' : ''} turn=${preview.turn} rate=${rate}${e < 1 ? ` (base=${baseRate} × e=${e} ${moodBand})` : ''} roll=${roll} ${key}#${senderUin}`,
      )
      return {
        mode: preview.mode,
        rate,
        baseRate,
        e,
        moodBand,
        turn: preview.turn,
        roll,
        hit: true,
        missReason: null,
        cooldownLeftMs: 0,
        cooldownStarted: false,
        reason: preview.reason ?? null,
        interestBoosted,
        interestTerms,
        interestKind,
      }
    }

    if (preview.mode === 'continue') {
      // 话题内没接着 → 关话题 + 90s 冷却（"她不想继续聊这个话头了"）
      const decayed = topicWindows.decay({ conversationKey: key, now, reason: 'draw_miss' })
      stats.topicDecayed += 1
      logger(
        `[topic] 没接（turn=${preview.turn} rate=${rate}${e < 1 ? ` (base=${baseRate} × e=${e} ${moodBand})` : ''} roll=${roll}）→ 关话题 + 冷却 ${Math.round(
          numberOr(decayed.cooldownLeftMs, 0) / 1000,
        )}s ${key}#${senderUin}`,
      )
      return {
        mode: 'continue',
        rate,
        baseRate,
        e,
        moodBand,
        turn: preview.turn,
        roll,
        hit: false,
        missReason: 'topic_decayed',
        cooldownLeftMs: Math.max(0, Math.round(numberOr(decayed.cooldownLeftMs, 0))),
        cooldownStarted: true,
        interestBoosted: false,
        interestTerms: [],
        interestKind: null,
      }
    }

    // 冷启动没中：只旁听，**不进冷却**（否则她就再也不会主动搭话了）
    stats.coldStartMiss += 1
    return {
      mode: preview.mode,
      rate,
      baseRate,
      e,
      moodBand,
      turn: preview.turn,
      roll,
      hit: false,
      missReason: 'cold_start_miss',
      cooldownLeftMs: 0,
      cooldownStarted: false,
      reason: preview.reason ?? null,
      interestBoosted,
      interestTerms,
      interestKind,
    }
  }

  /**
   * 她**真发出去**一条之后：开话题 / 推进轮次 / 满 3 轮关话题。
   * 显式唤醒的那条 → 刷新话题（turn 归 0、清冷却）。
   */
  function noteTopicSent(envelope, replyText) {
    if (!topicConfig.enabled) return null
    const explicit = explicitWakeEnvelopes.has(envelope)
    const result = topicWindows.noteReply({
      conversationKey: envelope.conversationKey,
      senderUin: String(envelope.senderUin ?? ''),
      text: envelope.text,
      replyText,
      now: clock(),
      explicit,
    })
    if (result.ok && (result.action === 'opened' || result.action === 'refreshed')) {
      logger(`[topic] ${result.action} ${envelope.conversationKey}#${envelope.senderUin}${explicit ? ' (explicit)' : ''}`)
    } else if (result.action === 'advanced') {
      logger(`[topic] 推进到第 ${numberOr(result.turn, 0) + 1} 轮 ${envelope.conversationKey}#${envelope.senderUin}`)
    } else if (result.action === 'closed') {
      logger(`[topic] 满 ${topicConfig.maxTurns} 轮 → 关话题 + 冷却 ${Math.round(numberOr(result.cooldownLeftMs, 0) / 1000)}s`)
    }
    return result
  }

  /** 步骤 3.5：收尾（额度耗尽 / TTL 将尽）—— 先道别再关窗。 */
  async function runFocusCloseOut(envelope, view, wake) {
    const startedAt = clock()
    const hint = view.closeHint
    const decision = decideSpeak({
      raw: focusConfig.closeLine,
      config,
      quota,
      now: clock(),
      key: envelope.conversationKey,
      owner: envelope.isOwner,
    })
    const base = { lane: 'none', laneReason: 'focus_close', wake, closeHint: hint }

    if (!decision.speak) {
      // 被发言门（每分钟/每小时）挡住：不说，但照样关窗（否则窗口永远挂着）
      stats.silent += 1
      const closed = closeFocusWindow(view.thread, hint, 'close_out_blocked')
      return { verdict: 'silent', reason: decision.reason, ...base, focusClose: closed, latencyMs: clock() - startedAt }
    }

    try {
      const { sentIds, truncated, pieces, gapsMs } = await sendChunks(envelope, decision.chunks)
      if (sentIds.length === 0) {
        stats.silent += 1
        const closed = closeFocusWindow(view.thread, hint, 'close_out_blocked')
        return { verdict: 'silent', reason: 'quota:perMinute', ...base, focusClose: closed, latencyMs: clock() - startedAt }
      }
      const closed = closeFocusWindow(view.thread, hint, 'close_out')
      return {
        verdict: 'sent',
        reason: `focus_close:${hint}`,
        ...base,
        focusClose: closed,
        sentIds,
        chars: decision.text.length,
        chunks: decision.chunks.length,
        burstSent: pieces,
        burstGapsMs: gapsMs,
        truncated,
        latencyMs: clock() - startedAt,
      }
    } catch (error) {
      stats.errors += 1
      const message = String(error?.message ?? error)
      onError(`收尾句发送失败: ${message}`)
      const closed = closeFocusWindow(view.thread, hint, 'close_out_send_error')
      return {
        verdict: 'send_error',
        reason: message,
        ...base,
        focusClose: closed,
        sentIds: error?.sentIds ?? [],
        latencyMs: clock() - startedAt,
      }
    }
  }

  /**
   * 走进一个"被唤醒"的回合之前先处理窗口：
   *   收尾（quota_exhausted / ttl_expiring）→ 主人打断挂起 → 开窗 / 恢复。
   * @returns {Promise<{finished: boolean, view: object|null, result?: object}>}
   */
  async function beginFocusTurn(envelope, wake) {
    if (!focusConfig.enabled) return { finished: false, view: null }
    const view = focusViewFor(envelope)

    // 3) 收尾：先道别再关窗（只有本轮被唤醒时才发，旁听不打扰）
    if (view.active && (view.closeHint === 'quota_exhausted' || view.closeHint === 'ttl_expiring')) {
      return { finished: true, view, result: await runFocusCloseOut(envelope, view, wake) }
    }

    // 4) 主人打断：别人的活跃窗口挂起（不关窗，10 分钟内可恢复），然后给主人开窗
    if (envelope.isOwner) suspendOtherWindows(envelope)

    // 2) 开窗 / 恢复
    return { finished: false, view: ensureFocusWindow(envelope, view) }
  }

  /**
   * decisions.jsonl 的 focus 字段（设计稿 §六 + 任务书 gate 三值）。
   * task-10：窗口内过了接话门的，再挂一个 `relevance: {gate, overlap, listened_only}`。
   */
  function buildFocusField(envelope, result) {
    const gate = result.focusGate === 'wake' || result.focusGate === 'focus_window' ? result.focusGate : 'not_addressed'
    const rawRelevance = isPlainObject(result.relevance) ? result.relevance : null
    const relevance = rawRelevance
      ? {
          gate: String(rawRelevance.gate ?? 'not_relevant'),
          overlap: Math.max(0, Math.round(numberOr(rawRelevance.overlap, 0))),
          listened_only: rawRelevance.listened_only === true,
        }
      : null
    const withRelevance = (field) => (relevance ? { ...field, relevance } : { ...field })
    const closed = result.focusClose
    if (closed) {
      return withRelevance({
        active: false,
        thread: closed.thread ?? null,
        tier: closed.tier ?? null,
        ttl_left_s: 0,
        quota_left: quotaValue(closed.quotaLeft),
        gate,
        close_hint: closed.hint ?? (closed.reason === 'quota_exhausted' ? 'quota_exhausted' : closed.reason === 'ttl_expired' ? 'ttl_expiring' : null),
      })
    }
    if (!focusConfig.enabled) {
      return withRelevance({ active: false, thread: null, tier: null, ttl_left_s: 0, quota_left: 0, gate, close_hint: null })
    }
    const view = focusViewFor(envelope)
    return withRelevance({
      active: Boolean(view.active),
      thread: view.thread ?? null,
      tier: view.tier ?? null,
      ttl_left_s: Math.max(0, Math.round(numberOr(view.ttlLeftMs, 0) / 1000)),
      quota_left: quotaValue(view.quotaLeft),
      gate,
      close_hint: view.closeHint ?? null,
    })
  }

  /** 定时回收：被关的窗口写日志 + 计数（apply 里的 20s interval 调它）。 */
  function focusTick(now = clock()) {
    if (!focusConfig.enabled) return []
    let closed = []
    try {
      closed = focus.tick({ now })
    } catch (error) {
      onError(`focus.tick 失败: ${error?.message ?? error}`)
      return []
    }
    for (const entry of closed) recordFocusClose(entry, 'tick')
    if (closed.length > 0) {
      logger(`[focus] tick 回收 ${closed.length} 个窗口: ${closed.map((entry) => `${entry.thread}:${entry.reason}`).join(', ')}`)
    }
    return closed
  }

  /** qq_bridge_status 的 focus 段：活跃窗口数 / 各 tier 计数 / 最近关闭原因分布。 */
  function focusStats() {
    const tiers = { owner: 0, close: 0, friend: 0, group: 0, none: 0 }
    const threads = []
    let snapshot = { windows: 0, active: 0, suspended: 0, expired: 0, graveyard: 0 }
    if (focusConfig.enabled) {
      try {
        snapshot = focus.stats()
        for (const item of focus.threads({})) {
          if (Object.prototype.hasOwnProperty.call(tiers, item.tier)) tiers[item.tier] += 1
          threads.push({
            thread: item.thread,
            conversation_key: item.conversationKey,
            sender_uin: item.senderUin,
            tier: item.tier,
            state: item.state,
            quota_left: quotaValue(item.quotaLeft),
            ttl_left_s: Math.max(0, Math.round(numberOr(item.ttlLeftMs, 0) / 1000)),
          })
        }
      } catch (error) {
        onError(`focus.stats 失败: ${error?.message ?? error}`)
      }
    }
    return {
      enabled: focusConfig.enabled,
      active: snapshot.active ?? 0,
      suspended: snapshot.suspended ?? 0,
      windows: snapshot.windows ?? 0,
      graveyard: snapshot.graveyard ?? 0,
      max_concurrent: focusConfig.maxConcurrent,
      close_line: focusConfig.closeLine,
      // 接话门（task-10）：窗口内相关性闸的状态与命中计数
      relevance: {
        enabled: focusConfig.relevanceGate,
        min_overlap: focusConfig.minOverlap,
        lookback: focusConfig.lookback,
        listened: stats.focusRelevanceListened,
      },
      tiers,
      closed: { total: focusClosures.total, by_reason: { ...focusClosures.counts } },
      recent_closed: focusClosures.recent.slice(-5),
      threads,
    }
  }

  return {
    rememberFocusTurn,
    recentOwnerTexts,
    relevanceFor,
    quotaValue,
    recordFocusClose,
    focusViewFor,
    focusGateFor,
    suspendOtherWindows,
    ensureFocusWindow,
    closeFocusWindow,
    noteFocusSent,
    noteFocusTouch,
    drawTopic,
    topicGateFor,
    noteTopicSent,
    runFocusCloseOut,
    beginFocusTurn,
    buildFocusField,
    focusTick,
    focusStats,
  }
}
