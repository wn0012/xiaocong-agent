// 只读旁观 + 主动开话题（重构阶段 2：由 index.js 机械搬出，逻辑一字未改）
import { IDENTITY_RULE, toolPolicyFor } from './identity.mjs'
import { decideSpeak } from './speak.mjs'
import { buildProactivePrompt, shouldStartProactive } from './proactive-config.mjs'
import { ABILITY_RULE, guardProactiveText } from './scrub.mjs'
import { GROUP_AMBIENCE_PREFIX, INTERNAL_TOOL_RULE, prepareInjectedText } from './prompt-text.mjs'
import { CONTEXT_FOOTER, CONTEXT_HEADER_GROUP, buildGroupAmbienceLine } from './prompt-config.mjs'
import { tokenizeFocusText } from './focus-config.mjs'
import { isPlainObject, numberOr } from './util.mjs'

export function createProactiveRunner({
  config,
  dsh,
  sessionMap,
  quota,
  proactiveConfig,
  proactiveLedger,
  activity,
  episodesConfig,
  episodeStore,
  behaviorConfig,
  expressionConfig,
  groupPromptMap,
  groupVibeConfig,
  groupVibe,
  stats,
  audit,
  decisions,
  clock,
  logger,
  onError,
  setIntervalTimer,
  clearIntervalTimer,
  getObserveRule,
  getAllowRule,
  selfDisplayName,
  sceneLineFor,
  safeAppend,
  sendChunks,
}) {
  // 旁观名单 / 白名单会被 runtime-config 热重载替换，这里每次读都取最新值
  const observeRuleRef = { get current() { return getObserveRule() } }
  const allowRuleRef = { get current() { return getAllowRule() } }
  /** 旁观日志节流：每 100 条提示一次"当前处于旁观模式"。 */
  let observeSinceLog = 0
  let proactiveLedgerLoaded = false
  function ensureProactiveLedgerLoaded() {
    if (proactiveLedgerLoaded) return
    proactiveLedgerLoaded = true
    Promise.resolve()
      .then(() => proactiveLedger.load())
      .catch((error) => logger(`[proactive] 计数文件读取失败（今天从 0 算）: ${error?.message ?? error}`))
  }

  /**
   * 主动开话题的定时器（task-21 §B）：每 `checkIntervalMs`（默认 5 分钟）扫一遍有动态的群。
   *
   * · 用 **interval**（不是 one-shot）：冷场检查是持续性的，每 5 分钟都该看一眼；
   * · `unref()`：不许拖住进程退出；`stop()` 里 clear（任务书明确要求）；
   * · tick 里的一切异常都吞掉只记日志 —— 主动开话题失败绝不能影响正常回复。
   */
  let proactiveTimer = null
  function startProactiveTimer() {
    if (proactiveTimer) return
    ensureProactiveLedgerLoaded()
    try {
      proactiveTimer = setIntervalTimer(() => {
        Promise.resolve()
          .then(() => proactiveTick(clock()))
          .catch((error) => logger(`[proactive] 定时检查失败（已吞掉）: ${error?.message ?? error}`))
      }, proactiveConfig.checkIntervalMs)
      proactiveTimer?.unref?.()
      logger(
        `[proactive] 主动开话题已启用（silence=${proactiveConfig.silenceMin}min, ` +
          `minRecent=${proactiveConfig.minRecentMsgs}, cap=${proactiveConfig.dailyCap}/天, ` +
          `quiet=${proactiveConfig.quietHours.join('-')}, every=${Math.round(proactiveConfig.checkIntervalMs / 1000)}s）`,
      )
    } catch (error) {
      proactiveTimer = null
      logger(`[proactive] 定时器创建失败（只能手动 proactiveTick）: ${error?.message ?? error}`)
    }
  }
  function stopProactiveTimer() {
    if (!proactiveTimer) return
    try {
      clearIntervalTimer(proactiveTimer)
    } catch {
      /* 清不掉也不影响：unref 过，不拖住退出 */
    }
    proactiveTimer = null
    logger('[proactive] 主动开话题已关闭')
  }

  /** `qq:g123456` → `'123456'`；不是群会话 → `''`。 */
  function groupIdOfConversation(key) {
    const match = /^qq:g(\d+)$/.exec(String(key ?? '').trim())
    return match ? match[1] : ''
  }

  /**
   * 这条消息是不是落在"只读旁观"名单里。
   * 名单只按**群**：私聊不存在"旁观"这回事（一个人跟你说话不能装没看见）。
   */
  function observeModeOn(envelope) {
    if (observeRuleRef.current.size === 0) return false
    if (envelope?.messageType !== 'group') return false
    return observeRuleRef.current.has(String(envelope.groupId ?? '').trim())
  }

  /** 记一条群消息的活跃度（入站 / 她自己发出的都算"有人说话"）。私聊不计。 */
  function noteGroupMessage(envelope, { self = false } = {}) {
    if (envelope?.messageType !== 'group') return null
    try {
      return activity.note({
        key: envelope.conversationKey,
        at: clock(),
        uin: self ? String(config.selfId ?? '') : envelope.senderUin,
        name: self ? selfDisplayName() : envelope.displayName,
        text: envelope.text,
        self,
      })
    } catch (error) {
      logger(`[proactive] 活跃度记录失败（不影响回复）: ${error?.message ?? error}`)
      return null
    }
  }

  /** 旁观日志节流：任务书 §A 要求"每 100 条提示一次当前处于旁观模式"。 */
  function logObserve(envelope) {
    stats.observed += 1
    observeSinceLog += 1
    if (observeSinceLog < 100) return
    observeSinceLog = 0
    logger(
      `[observe] 当前处于旁观模式（群 ${envelope.groupId}）：只记不发言，已观察 ${stats.observed} 条（被 @ 也不回）`,
    )
  }

  /**
   * 只读旁观群里的"这一轮"（task-21 §A：照常写 episodes，但不回）。
   *
   * 写几行：她**听到的**那句话 1 行；如果这一条本来会回（被 @ / 喊名字 / 引用她），
   * 再补 1 行**空正文**的 assistant 行（meta 标 `observe:true`）—— 这样"这一轮发生过"
   * 在经历层是完整的，同时经历层里绝不会出现任何她没说过的话（蒸馏会跳过空文本）。
   *
   * @returns {Promise<number>} 真写进去的行数
   */
  async function recordObservedTurn(envelope, wake) {
    if (!episodesConfig.enabled) return 0
    const at = clock()
    const addressed = wake?.wake === true
    const meta = {
      lane: 'none',
      verdict: 'observed',
      wake: (wake?.reasons ?? []).map(String),
      observe: true,
    }
    const conversationKey = String(envelope.conversationKey ?? '')
    const rows = [
      {
        role: 'user',
        speakerUin: String(envelope.senderUin ?? ''),
        speakerName: String(envelope.displayName ?? ''),
        text: String(envelope.text ?? ''),
      },
    ]
    if (addressed) {
      rows.push({
        role: 'assistant',
        speakerUin: String(config.selfId ?? ''),
        speakerName: selfDisplayName(),
        text: '',
      })
    }
    let written = 0
    for (const row of rows) {
      try {
        const ok = await episodeStore.write({
          sessionKey: conversationKey,
          conversationKey,
          role: row.role,
          speakerUin: row.speakerUin,
          speakerName: row.speakerName,
          text: row.text,
          at,
          messageId: envelope.messageId ?? null,
          meta,
        })
        if (ok) written += 1
      } catch (error) {
        logger(`[episodes] 旁观写入失败（不影响观察）: ${error?.message ?? error}`)
      }
    }
    return written
  }

  /** 主动开场的话题关键词：从最近几句话里抽（复用接话门的分词，口径一致；纯函数）。 */
  function proactiveKeywordsFrom(texts = []) {
    const counts = new Map()
    for (const text of Array.isArray(texts) ? texts : []) {
      for (const token of tokenizeFocusText(text)) {
        if (token.length < 2) continue
        counts.set(token, (counts.get(token) ?? 0) + 1)
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
      .map(([token]) => token)
      .slice(0, 3)
  }

  /**
   * 主动开话题的 prompt（任务书 §B）：场合 + `[行为]` + `[表达]` + 最近背景 + `[主动]` 段 + `[群氛围]`。
   *
   * `[行为]` / `[表达]` 与普通回合**同一份配置**（任务书："结果过 [行为] 规范"），
   * 只是没有"本条是谁说的"那一行 —— 因为这一句不是谁说的话，是她自己起的话头。
   */
  async function buildProactivePromptFor(envelope, { silenceMin, keywords, subjects, recentTexts } = {}) {
    const parts = []
    const scene = await sceneLineFor(envelope)
    if (scene) parts.push(scene)
    if (behaviorConfig.enabled && behaviorConfig.text) {
      parts.push(behaviorConfig.text)
      stats.behaviorInjected += 1
    }
    if (expressionConfig.enabled && expressionConfig.text) {
      parts.push(expressionConfig.text)
      stats.expressionInjected += 1
    }
    const contextItems = []
    for (const text of (Array.isArray(recentTexts) ? recentTexts : []).slice(-3)) {
      const prepared = prepareInjectedText(text, { maxChars: 120 })
      if (prepared.text) contextItems.push(prepared.text)
    }
    if (contextItems.length > 0) {
      parts.push(CONTEXT_HEADER_GROUP)
      parts.push(contextItems.join('\n'))
      parts.push(CONTEXT_FOOTER)
    }
    parts.push(buildProactivePrompt({ silenceMin, keywords, subjects }))
    parts.push(ABILITY_RULE)
    parts.push(INTERNAL_TOOL_RULE)
    // 群氛围：手动配置优先，没配就用自动学到的（与普通回合完全一致）
    const ambience = buildGroupAmbienceLine({ groupPrompts: groupPromptMap }, envelope)
    let ambienceLine = ''
    if (ambience.line) {
      ambienceLine = ambience.line
    } else if (groupVibeConfig.enabled) {
      const auto = groupVibe.lineFor(envelope.conversationKey)
      if (auto) {
        const prepared = prepareInjectedText(auto.replace(/^\[群氛围\]\s*/, ''), {
          maxChars: Math.max(20, groupVibeConfig.maxChars - GROUP_AMBIENCE_PREFIX.length),
        })
        if (prepared.text) ambienceLine = `${GROUP_AMBIENCE_PREFIX}${prepared.text}`
      }
    }
    if (ambienceLine) parts.push(ambienceLine)
    return parts.join('\n')
  }

  /**
   * 主动回合的 audit / decisions 留痕：
   *   audit 记 `kind:'proactive'`；decisions 记 `lane:'llm', lane_reason:'proactive'`（任务书 §B）。
   */
  async function recordProactive(envelope, result = {}) {
    const at = new Date(clock()).toISOString()
    const field = isPlainObject(result.proactive) ? result.proactive : {}
    await safeAppend(audit, {
      kind: 'proactive',
      conversation_key: envelope.conversationKey,
      group_id: envelope.groupId,
      sender_uin: null,
      lane: result.lane ?? 'llm',
      lane_reason: result.laneReason ?? 'proactive',
      verdict: result.verdict,
      reason: result.reason ?? null,
      sent_ids: result.sentIds ?? [],
      chars: result.chars ?? field.chars ?? 0,
      proactive: field,
      at,
    })
    await safeAppend(decisions, {
      key: envelope.conversationKey,
      message_id: null,
      sender_uin: null,
      is_owner: false,
      lane: result.lane ?? 'llm',
      lane_reason: result.laneReason ?? 'proactive',
      verdict: result.verdict,
      reason: result.reason ?? null,
      latency_ms: Math.max(0, numberOr(field.latency_ms, 0)),
      ...(result.sentIds !== undefined ? { sent_ids: result.sentIds } : {}),
      ...(result.chars !== undefined ? { chars: result.chars } : {}),
      ...(result.chunks !== undefined ? { chunks: result.chunks } : {}),
      ...(result.burstSent !== undefined ? { burst_sent: result.burstSent } : {}),
      ...(result.burstGapsMs !== undefined ? { burst_gaps_ms: result.burstGapsMs } : {}),
      ...(result.truncated !== undefined ? { truncated: result.truncated } : {}),
      proactive: field,
      at,
    })
  }

  /**
   * 主动发起一轮（任务书 §B 的执行段）：
   *   一次 DSH 回合 → 行为规范已在 prompt 里 → 出口清洗（含"有人吗/大家在吗"禁令）→ 发言闸 → 发出。
   *
   * 只有**真发出去**才计当天的主动次数（工具书："该群今天主动次数 < dailyCap"）。
   */
  async function startProactiveTurn(key, groupId, snapshot, verdict) {
    const startedAt = clock()
    // 合成 envelope：只用来"往这个群发"与拼场合/背景（不是某个人说的话）
    const envelope = {
      messageType: 'group',
      groupId,
      conversationKey: key,
      senderUin: '',
      displayName: '',
      text: '',
      isOwner: false,
      messageId: null,
      atTargets: [],
      replyToId: null,
      identitySource: 'proactive',
      flags: [],
      claims: [],
    }
    const keywords = proactiveKeywordsFrom(snapshot?.recentTexts)
    const subjects = (Array.isArray(snapshot?.speakers) ? snapshot.speakers : []).slice(0, 3)
    const promptText = await buildProactivePromptFor(envelope, {
      silenceMin: verdict.silenceMin,
      keywords,
      subjects,
      recentTexts: snapshot?.recentTexts,
    })
    const field = {
      silence_min: verdict.silenceMin,
      recent_24h: verdict.recent,
      keywords,
      subjects,
    }

    const session = await sessionMap.getOrCreate({ messageType: 'group', groupId, userUin: '' })
    const request = {
      session_key: session.key,
      session_id: session.sessionId,
      text: promptText,
      identity: {
        sender_uin: '',
        display_name: '',
        is_owner: false,
        message_type: 'group',
        group_id: groupId,
        message_id: null,
        source: 'proactive',
        at_targets: [],
        reply_to_id: null,
        flags: [],
        claims: [],
      },
      tool_policy: toolPolicyFor(envelope, config),
      system_rule: IDENTITY_RULE,
      message_id: null,
      wake_reasons: ['proactive'],
    }

    let reply = ''
    try {
      const result = await dsh.turn(request)
      stats.dshCalls += 1
      reply = String(result?.reply ?? '')
    } catch (error) {
      stats.dshErrors += 1
      stats.errors += 1
      stats.proactiveSkipped += 1
      const message = String(error?.message ?? error)
      onError(`主动开话题的 DSH 回合失败: ${message}`)
      await recordProactive(envelope, {
        verdict: 'error',
        reason: message,
        proactive: { ...field, latency_ms: Math.max(0, clock() - startedAt) },
      })
      return { verdict: 'error', reason: message, proactive: field }
    }

    // 出口清洗（硬兜底）：内部话整句删 + "有人吗/大家在吗"整句删；全删光就这次不说。
    const guard = guardProactiveText(reply)
    if (guard.removed > 0 || guard.banned > 0) {
      stats.scrubbedSentences += guard.removed
      logger(
        `[proactive] 出口清洗：删 ${guard.removed} 句内部话 / ${guard.banned} 句凑人气开场` +
          `${guard.text ? '' : '，整条清空 → 这次不主动'}`,
      )
    }
    const base = {
      ...field,
      removed: guard.removed,
      banned: guard.banned,
      latency_ms: Math.max(0, clock() - startedAt),
    }

    if (!guard.text) {
      stats.silent += 1
      stats.proactiveSkipped += 1
      const reason = guard.banned > 0 ? 'proactive_unsafe' : guard.removed > 0 ? 'scrubbed_internal' : 'empty'
      logger(`[proactive] 这次不说（${reason}）${key}`)
      await recordProactive(envelope, {
        verdict: 'silent',
        reason,
        lane: 'llm',
        laneReason: 'proactive',
        proactive: { ...base, chars: 0 },
      })
      return { verdict: 'silent', reason, proactive: base }
    }

    const decision = decideSpeak({ raw: guard.text, config, quota, now: clock(), key, owner: false })
    if (!decision.speak) {
      stats.silent += 1
      stats.proactiveSkipped += 1
      // 被发言闸挡住 → **不挂待回队列**：她不是被谁叫的，60 秒后突然冒出来更怪；
      // 下一次冷场再试（dailyCap 只在真发出去时消耗）。
      logger(`[proactive] 发言闸挡住（${decision.reason}），这次不主动 ${key}`)
      await recordProactive(envelope, {
        verdict: 'silent',
        reason: decision.reason,
        lane: 'llm',
        laneReason: 'proactive',
        proactive: base,
      })
      return { verdict: 'silent', reason: decision.reason, proactive: base }
    }

    try {
      // 走正常发送链路（分条/条间节奏/配额都照旧），只是不推进话题、不记"对方追问"
      const { sentIds, truncated, pieces, gapsMs } = await sendChunks(envelope, decision.chunks, {
        proactive: true,
      })
      if (sentIds.length === 0) {
        stats.silent += 1
        stats.proactiveSkipped += 1
        logger(`[proactive] 真正发送时又被配额挡住，这次不主动 ${key}`)
        await recordProactive(envelope, {
          verdict: 'silent',
          reason: 'quota:perMinute',
          lane: 'llm',
          laneReason: 'proactive',
          proactive: base,
        })
        return { verdict: 'silent', reason: 'quota:perMinute', proactive: base }
      }
      // 真发出去了 → 计当天次数（落盘），这也是"每天上限 2 次"的唯一扣减点
      proactiveLedger.record(key, clock())
      stats.proactiveSent += 1
      const sentField = {
        ...base,
        chars: decision.text.length,
        chunks: decision.chunks.length,
        burst_sent: pieces,
        burst_gaps_ms: gapsMs,
      }
      logger(
        `[proactive] 主动说了一句（静默 ${verdict.silenceMin} 分钟 / 24h ${verdict.recent} 条 / ` +
          `今天第 ${proactiveLedger.used(key, clock())} 次）${key} chars=${decision.text.length}`,
      )
      await recordProactive(envelope, {
        verdict: 'sent',
        reason: 'proactive',
        lane: 'llm',
        laneReason: 'proactive',
        sentIds,
        chars: decision.text.length,
        chunks: decision.chunks.length,
        burstSent: pieces,
        burstGapsMs: gapsMs,
        truncated,
        proactive: sentField,
      })
      // 计数落盘刷完再返回（重启后"今天已用几次"必须对得上）
      await proactiveLedger.flush()
      return { verdict: 'sent', reason: 'proactive', proactive: sentField, sentIds, texts: decision.chunks }
    } catch (error) {
      stats.errors += 1
      stats.proactiveSkipped += 1
      const message = String(error?.message ?? error)
      onError(`主动开话题发送失败: ${message}`)
      await recordProactive(envelope, {
        verdict: 'send_error',
        reason: message,
        lane: 'llm',
        laneReason: 'proactive',
        sentIds: error?.sentIds ?? [],
        proactive: base,
      })
      return { verdict: 'send_error', reason: message, proactive: base }
    }
  }

  /**
   * 扫一遍"有动态的群"，对满足全部判据（任务书 §B 五条）的群主动说一句。
   *
   * 定时器每 `checkIntervalMs` 调一次；测试/运维也可以直接调（可传注入的 `now`）。
   *
   * @param {number} [now]
   * @returns {Promise<object[]>} 每个"真的尝试过"的群一条结果（判据不满足的群不占位）
   */
  async function proactiveTick(now = clock()) {
    if (!proactiveConfig.enabled) return []
    stats.proactiveChecks += 1
    const hour = new Date(now).getHours()
    const results = []
    for (const key of activity.keys()) {
      const groupId = groupIdOfConversation(key)
      if (!groupId) continue // 主动开话题只按群（私聊不冷场）
      if (allowRuleRef.current !== null && !allowRuleRef.current.has(groupId)) continue // 非白名单群跳过主动开话题
      const snapshot = activity.stats(key, now)
      const verdict = shouldStartProactive({
        config: proactiveConfig,
        now,
        lastActivityAt: snapshot.lastAt,
        recentCount: snapshot.recentCount,
        usedToday: proactiveLedger.used(key, now),
        hour,
        observing: observeRuleRef.current.has(groupId),
      })
      if (!verdict.ok) {
        stats.proactiveSkipped += 1
        continue
      }
      try {
        results.push(await startProactiveTurn(key, groupId, snapshot, verdict))
      } catch (error) {
        stats.errors += 1
        stats.proactiveSkipped += 1
        onError(`主动开话题失败（${key}）: ${String(error?.stack ?? error?.message ?? error)}`)
      }
    }
    return results
  }

  /** `qq_bridge_status` 的主动开话题段（开关 / 判据参数 / 今天各群已用次数）。 */
  function proactiveStats() {
    return {
      enabled: proactiveConfig.enabled,
      silence_min: proactiveConfig.silenceMin,
      min_recent_msgs: proactiveConfig.minRecentMsgs,
      daily_cap: proactiveConfig.dailyCap,
      quiet_hours: [...proactiveConfig.quietHours],
      check_interval_ms: proactiveConfig.checkIntervalMs,
      timer: Boolean(proactiveTimer),
      groups_tracked: activity.keys().length,
      checks: stats.proactiveChecks,
      sent: stats.proactiveSent,
      skipped: stats.proactiveSkipped,
      ledger: proactiveLedger.snapshot(),
    }
  }

  /** bridge.stop() 用：静默清掉主动开话题的 interval（不打"已关闭"日志）。 */
  function clearTimerSilent() {
    if (proactiveTimer) {
      try {
        clearIntervalTimer(proactiveTimer)
      } catch {
        /* 清不掉也不影响：unref 过，不拖住退出 */
      }
      proactiveTimer = null
    }
  }

  if (proactiveConfig.enabled) {
    ensureProactiveLedgerLoaded()
    startProactiveTimer()
  }

  return {
    ensureProactiveLedgerLoaded,
    startProactiveTimer,
    stopProactiveTimer,
    clearTimerSilent,
    groupIdOfConversation,
    observeModeOn,
    noteGroupMessage,
    logObserve,
    recordObservedTurn,
    proactiveKeywordsFrom,
    buildProactivePromptFor,
    recordProactive,
    startProactiveTurn,
    proactiveTick,
    proactiveStats,
  }
}
