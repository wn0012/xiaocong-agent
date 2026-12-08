// 外发与超配额补发（重构阶段 2：由 index.js 机械搬出，逻辑一字未改）
import { decideSpeak } from './speak.mjs'
import { mergeQueuedTexts, pickMergeBatch } from './retry-queue.mjs'
import { burstGapMs, planBurstChunks, resolveBurstForEnvelope } from './burst.mjs'
import { DEFAULT_CONFIG } from './defaults.mjs'
import { numberOr } from './util.mjs'

export function createDelivery({
  config,
  transport,
  quota,
  replies,
  retryQueue,
  burstConfig,
  rng,
  sleep,
  clock,
  stats,
  decisions,
  logger,
  onError,
  toOneBotId,
  textSegments,
  rememberMessage,
  selfDisplayName,
  noteUnsentReply,
  noteFocusSent,
  noteTopicSent,
  noteSelfReply,
  noteGroupMessage,
}) {
  // 同一会话串行、跨会话并行：避免同群两条 @ 抢同一个 DSH 会话。
  const queues = new Map()
  function enqueue(key, task) {
    const previous = queues.get(key) ?? Promise.resolve()
    const next = previous.then(task, task)
    queues.set(
      key,
      next.catch(() => {}),
    )
    return next
  }

  async function safeAppend(sink, record) {
    try {
      await sink.append(record)
    } catch (error) {
      logger(`[bridge] 记录写入失败: ${error?.message ?? error}`)
    }
  }

  /* ------------------------------------ 超配额补发（task-14 §D，不再无声无息） */

  /** 这条 reason 是不是"被配额挡住"。 */
  function isQuotaReason(reason) {
    return String(reason ?? '').startsWith('quota:')
  }

  /**
   * 超配额 → 挂进待回队列（不静默）。
   * 队列满 → 仍要留痕：verdict=silent / reason=quota_dropped（至少日志和 decisions 里看得见）。
   */
  function queueForRetry(envelope, text, base) {
    const key = envelope.conversationKey
    const pushed = retryQueue.push(key, {
      envelope,
      text: String(text ?? ''),
      owner: envelope.isOwner === true,
      queuedAt: clock(),
    })
    if (!pushed.ok) {
      stats.silent += 1
      stats.quotaDropped += 1
      noteUnsentReply(key, '限流队列已满')
      logger(`[quota] 待回队列已满（${pushed.reason}），这条放弃补发 ${key}`)
      return {
        verdict: 'silent',
        reason: 'quota_dropped',
        queued: false,
        droppedCause: pushed.reason,
        ...base,
      }
    }
    retryQueue.schedule(key, () => flushRetryQueue(key))
    stats.quotaQueued += 1
    logger(
      `[quota] 配额不够，已挂待回（${pushed.size}/${config.rateLimit?.queueMax ?? 3}）` +
        `${config.rateLimit?.queueMs ?? 60_000}ms 内重试 ${key}`,
    )
    return {
      verdict: 'queued',
      reason: 'quota:perMinute',
      queued: true,
      queueSize: pushed.size,
      ...base,
    }
  }

  /** 补发记账：同一 message_id 追加一条 decisions（排队 → 真发/丢弃，运维能看出全过程）。 */
  async function recordRetryDecision(item, fields) {
    const envelope = item?.envelope ?? {}
    await safeAppend(decisions, {
      key: envelope.conversationKey ?? null,
      message_id: envelope.messageId ?? null,
      sender_uin: envelope.senderUin ?? null,
      is_owner: envelope.isOwner === true,
      lane: 'llm',
      retry: true,
      queued: true,
      at: new Date(clock()).toISOString(),
      ...fields,
    })
  }

  /**
   * 补发（task-14 §D + task-15 §2 多问一答）：定时器到点后重走一次发言闸。
   *   · 一次最多合并 `mergeMaxItems` 条、`mergeMaxChars` 字 → 一条发出，避免逐条补发像刷屏；
   *   · 合并上限之外的条目**继续留在队列**（不丢），补发完再挂一次定时器；
   *   · 配额仍不够 / 队列超时 → 丢弃，但每条都记 `verdict: silent, reason: quota_dropped`。
   */
  async function flushRetryQueue(key) {
    return enqueue(key, async () => {
      const batched = retryQueue.take(key, { maxItems: config.rateLimit?.mergeMaxItems ?? 4 })
      const { batch, rest } = pickMergeBatch(batched.items, {
        maxItems: config.rateLimit?.mergeMaxItems ?? 4,
        maxChars: config.rateLimit?.mergeMaxChars ?? 400,
      })
      const dropped = batched.dropped
      const items = batch
      if (dropped > 0) {
        stats.quotaDropped += dropped
        noteUnsentReply(key, '待回超时未发出')
        logger(`[quota] ${dropped} 条待回超时丢弃 ${key}`)
        for (const item of batched.droppedItems ?? []) {
          await recordRetryDecision(item, {
            verdict: 'silent',
            reason: 'quota_dropped',
            dropped_cause: 'ttl_expired',
          })
        }
      }
      // 本轮不发的放回队列头（保持顺序）+ 再挂一次定时器。
      // queuedAt 要刷新成"现在"：它们是**正在补发**的，不该因为攒了几批就被 queueMs 当超时丢掉。
      const deferred = [...(batched.rest ?? []), ...rest].map((item) => ({
        ...item,
        queuedAt: clock(),
      }))
      if (deferred.length > 0) {
        retryQueue.restore(key, deferred)
        retryQueue.schedule(key, () => flushRetryQueue(key))
        logger(`[quota] 合并上限（${config.rateLimit?.mergeMaxItems ?? 4} 条/${config.rateLimit?.mergeMaxChars ?? 400} 字）留 ${deferred.length} 条待回 ${key}`)
      }
      if (items.length === 0) return null

      const envelope = items[items.length - 1].envelope
      const owner = items.some((item) => item.owner === true)
      const now = clock()
      // 先按"条数 + 字数"分批，再合并（合并本身仍按字数上限截断，防单条超长）
      const text = mergeQueuedTexts(
        items.map((item) => item.text),
        Math.max(
          100,
          numberOr(config.rateLimit?.mergeMaxChars, DEFAULT_CONFIG.rateLimit.mergeMaxChars),
        ),
      )
      const decision = decideSpeak({ raw: text, config, quota, now, key, owner })
      if (!decision.speak || decision.chunks.length === 0) {
        stats.silent += items.length
        stats.quotaDropped += items.length
        noteUnsentReply(key, '补发时仍受限流拦截')
        logger(
          `[quota] 60s 内配额仍不够（${decision.reason || 'empty'}），丢弃 ${items.length} 条待回 ${key}`,
        )
        for (const item of items) {
          await recordRetryDecision(item, {
            verdict: 'silent',
            reason: 'quota_dropped',
            dropped_cause: 'quota_still_blocked',
          })
        }
        return { verdict: 'silent', reason: 'quota_dropped' }
      }

      try {
        // task-16：合并补发**不再二次分条**——它本来就是"一次答复好几条问题"的恢复链路，
        // 合已经是"一条"，再切成 2 条会把 merge 上限的语义搅乱。
        const { sentIds, truncated, pieces, gapsMs } = await sendChunks(envelope, decision.chunks, {
          burst: false,
        })
        if (sentIds.length === 0) {
          stats.silent += items.length
          stats.quotaDropped += items.length
          noteUnsentReply(key, '补发时仍受限流拦截')
          logger(`[quota] 补发时又被配额挡住，丢弃 ${items.length} 条待回 ${key}`)
          for (const item of items) {
            await recordRetryDecision(item, {
              verdict: 'silent',
              reason: 'quota_dropped',
              dropped_cause: 'quota_still_blocked',
            })
          }
          return { verdict: 'silent', reason: 'quota_dropped' }
        }
        // 真发出去了 → 扣线程额度（consume 已顺带续期）
        noteFocusSent(envelope)
        stats.quotaRetried += items.length
        for (const item of items) {
          await recordRetryDecision(item, {
            verdict: 'sent',
            reason: truncated ? 'quota_delayed_truncated' : 'quota_delayed',
            merged: items.length,
            delayed_ms: Math.max(0, now - numberOr(item.queuedAt, now)),
            sent_ids: sentIds,
            // task-16：补发不走分条，这里如实记 1 条 / 无间隔
            burst_sent: pieces,
            burst_gaps_ms: gapsMs,
          })
        }
        logger(
          `[quota] 补发成功 ${key} 合并=${items.length} 延迟=${Math.round(
            Math.max(0, now - numberOr(items[0].queuedAt, now)) / 1000,
          )}s`,
        )
        return { verdict: 'sent', reason: 'quota_delayed', merged: items.length, sentIds }
      } catch (error) {
        stats.errors += 1
        const message = String(error?.message ?? error)
        noteUnsentReply(key, '消息发送失败')
        onError(`补发失败: ${message}`)
        for (const item of items) {
          await recordRetryDecision(item, { verdict: 'send_error', reason: message })
        }
        return { verdict: 'send_error', reason: message }
      }
    })
  }

  /**
   * 外发：能分就分条（task-16 §A），**逐条发、条间随机间隔**。
   *
   * 改造前后：以前是把 `decision.chunks` 一口气连着发（同一毫秒连发几条，像机器）；
   * 现在先把每段按意群切 1–2 条（`lib/burst.mjs`，不硬拆句子），再一条一条发，
   * 条间等 `burst.minGapMs`–`burst.maxGapMs`（默认 800–1500ms，rng 可注入），
   * 起到"人在打字"的节奏。
   *
   * 每段仍逐条过配额（`quota.canSend`），超了 `truncated=true`；失败时把已发出去的
   * id 挂在错误上（补发链路靠它）。
   *
   * @param {object} envelope
   * @param {string[]} chunks 发言闸切好的段（按 maxReplyChars）
   * @param {{burst?: boolean, proactive?: boolean}} [options]
   *        `burst:false` → 不切分（快车道短语 / 多条合并补发）
   *        `proactive:true` → 主动开话题：不推进话题、不记"对方追问"（她不是被谁叫的）
   * @returns {Promise<{sentIds: string[], truncated: boolean, pieces: number, gapsMs: number[], burst: boolean}>}
   */
  async function sendChunks(envelope, chunks, options = {}) {
    const sentIds = []
    const sentTexts = []
    const gapsMs = []
    const proactive = options.proactive === true
    // 条数：切分结果。`burst:false`（或 burst.enabled=false）→ 就是原来的 chunks。
    const useBurst = options.burst !== false && burstConfig.enabled
    // 自由分条：私聊/群聊各自的条数硬顶（没配就沿用 maxChunks）
    const pieces = planBurstChunks(chunks, { ...resolveBurstForEnvelope(burstConfig, envelope), enabled: useBurst })
    // 独处主动私聊主人走自己的速率硬顶（owner-outreach），不占用聊天配额
    const bypassQuota = options.bypassQuota === true
    const split = pieces.length > chunks.length
    let truncated = false
    if (split) stats.burstTurns += 1
    for (let index = 0; index < pieces.length; index += 1) {
      const chunk = pieces[index]
      // 条间间隔：**真的等**（可注入 `delay`），不要同一毫秒连发好几条
      if (index > 0) {
        const gap = burstGapMs(rng, burstConfig)
        gapsMs.push(gap)
        try {
          await sleep(gap)
        } catch {
          /* 注入的 delay 抛错也不许打断发送（最坏等于没等） */
        }
        stats.burstGapMs += gap
      }
      if (!bypassQuota && !quota.canSend(clock())) {
        truncated = true
        break
      }
      const action = envelope.messageType === 'group' ? 'send_group_msg' : 'send_private_msg'
      const params =
        envelope.messageType === 'group'
          ? { group_id: toOneBotId(envelope.groupId), message: textSegments(chunk) }
          : { user_id: toOneBotId(envelope.senderUin), message: textSegments(chunk) }
      let data
      try {
        data = await transport.call(action, params)
      } catch (error) {
        const wrapped = error instanceof Error ? error : new Error(String(error))
        wrapped.sentIds = sentIds
        throw wrapped
      }
      const messageId = data?.message_id
      if (messageId !== undefined && messageId !== null) {
        replies.add(String(messageId))
        sentIds.push(String(messageId))
        // §A 写入时机②：她自己发出的每条也进消息缓存（引用她 / 上下文里"小丛: …"都靠它）
        rememberMessage({
          messageId: String(messageId),
          text: chunk,
          senderUin: String(config.selfId ?? ''),
          displayName: selfDisplayName(),
          isSelf: true,
          at: clock(),
          isGroup: envelope.messageType === 'group',
          conversationKey: envelope.conversationKey,
        })
      }
      if (!bypassQuota) quota.record(envelope.conversationKey, clock())
      stats.sent += 1
      stats.burstPieces += 1
      sentTexts.push(chunk)
    }
    // task-15 §1：**她真正发出一条**之后才开话题（发失败/没发就不算"她参与了话题"）。
    // 一次回复被切成多段 = 她说了**一条**，不能按段推进话题轮次。
    // task-21 §B：主动开话题的这句不推进话题（她不是在接谁的话，话题窗口绑的是人不是群）。
    if (sentTexts.length > 0 && !proactive) noteTopicSent(envelope, sentTexts.join('\n'))
    // task-20：她真的说了一句 → 这个人接下来的追问/回应算一次 +up（关系分因此才有"涨"的来源）
    if (sentTexts.length > 0 && !proactive) noteSelfReply(envelope)
    // task-21 §B：她自己的发言也算"这个群有人说话"（否则刚主动完就又被判冷场）
    if (sentTexts.length > 0) {
      noteGroupMessage({ ...envelope, text: sentTexts.join('\n') }, { self: true })
    }
    return { sentIds, sentTexts, truncated, pieces: sentTexts.length, gapsMs, burst: split }
  }

  return {
    enqueue,
    safeAppend,
    isQuotaReason,
    queueForRetry,
    recordRetryDecision,
    flushRetryQueue,
    sendChunks,
  }
}
