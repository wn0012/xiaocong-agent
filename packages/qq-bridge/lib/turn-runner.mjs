// 回合执行器：快车道 + LLM 回合 + 经历记录 + 审计格式化（重构阶段 3：由 index.js 机械搬出，逻辑一字未改）
import { IDENTITY_RULE, sanitizeBodyText, summarizeForBuffer, toolPolicyFor } from './identity.mjs'
import { decideSpeak } from './speak.mjs'
import { isSafePhrase, pickPhrase, stableSeed } from './fastlane.mjs'
import { resolveImagesForDsh } from './media-image.mjs'
import { scanMarkupForgery } from './inject-markup.mjs'
import { normalizeQuoteText } from './quote-resolve.mjs'
import { scrubInternalDetailed } from './scrub.mjs'
import { extractEmotionSidechannel, fallbackFeelingFor } from './emotion-sidechannel.mjs'
import { relationWeightForBridge } from './life-client.mjs'
import { MOOD_FACTORS, isNegativeRelationText } from './mood-config.mjs'
import { isPlainObject, numberOr } from './util.mjs'

export function createTurnRunner({
  config,
  dsh,
  transport,
  sessionMap,
  buffer,
  quota,
  lane,
  groupVibeConfig,
  groupVibe,
  episodesConfig,
  episodeStore,
  relationStore,
  moodConfig,
  lifeClient,
  stats,
  clock,
  logger,
  onError,
  recentImageByConv,
  quoteEntryCache,
  pendingWarmBridgeByConv,
  CONTEXT_ROLLOVER_TOKENS,
  CONTEXT_ROLLOVER_TURNS,
  getDigestsMod,
  getHands3d,
  selfDisplayName,
  fastRelationshipFor,
  relationTierFor,
  moodNow,
  resolveQuotedMessage,
  resolveForwardText,
  quoteEntryFor,
  quoteFor,
  buildPromptText,
  sendChunks,
  queueForRetry,
  isQuotaReason,
  noteUnsentReply,
  noteFocusSent,
  noteFocusTouch,
  beginFocusTurn,
  maybeAutoDistill,
}) {
  /** 步骤 3：快车道 —— 本地短语，不调 DSH。 */
  async function runFastLane(envelope, wake, fast, startedAt, mood = null) {
    stats.fastReplies += 1
    // task-20：短语用**真实关系档 + 真实情绪档**重选一遍。
    // lib/fastlane.mjs 里 `relationship` 只认 owner/群友、`moodBand` 写死 calm（那是薄壳的
    // 默认值，薄壳不许改），所以在这里用同一个纯函数按真实状态重挑；挑不出安全短语就
    // 保留 decide() 已经选好的那句（它自己带兜底）。
    const moodBand = typeof mood?.band === 'string' && Object.prototype.hasOwnProperty.call(MOOD_FACTORS, mood.band)
      ? mood.band
      : 'calm'
    const relationship = fastRelationshipFor(envelope)
    let phrase = fast.phrase
    try {
      const picked = pickPhrase({
        hour: new Date(clock()).getHours(),
        relationship,
        moodBand,
        seed: typeof lane.seedFor === 'function' ? lane.seedFor(String(envelope.senderUin ?? ''), clock()) : stableSeed(String(envelope.senderUin ?? '')),
      })
      if (typeof picked === 'string' && picked.length > 0 && isSafePhrase(picked)) phrase = picked
    } catch (error) {
      onError(`pickPhrase（关系/情绪）失败，沿用薄壳那句: ${error?.message ?? error}`)
    }
    const decision = decideSpeak({
      raw: phrase,
      config,
      quota,
      now: clock(),
      key: envelope.conversationKey,
      owner: envelope.isOwner,
    })
    if (!decision.speak) {
      stats.silent += 1
      return {
        verdict: 'silent',
        lane: 'fast',
        laneReason: fast.reason,
        reason: decision.reason,
        wake,
        chars: 0,
        latencyMs: clock() - startedAt,
      }
    }
    try {
      // task-16 §A：快车道短语本来就是几个字，**不分条**（切了只会更机械）。
      const { sentIds, truncated, pieces, gapsMs } = await sendChunks(envelope, decision.chunks, {
        burst: false,
      })
      if (sentIds.length === 0) {
        stats.silent += 1
        return {
          verdict: 'silent',
          lane: 'fast',
          laneReason: fast.reason,
          reason: 'quota:perMinute',
          wake,
          latencyMs: clock() - startedAt,
        }
      }
      lane.recordFast({
        senderUin: envelope.senderUin,
        conversationKey: envelope.conversationKey,
        now: clock(),
      })
      // 快车道成功发出一句后，将用户打招呼和她的短回话推入上下文缓冲，避免后续切大模型时失忆
      buffer.push(envelope.conversationKey, summarizeForBuffer(envelope))
      buffer.push(envelope.conversationKey, {
        messageId: sentIds[0] != null ? String(sentIds[0]) : null,
        senderUin: String(config.selfId ?? ''),
        displayName: selfDisplayName(),
        text: String(phrase ?? '').slice(0, 500),
        messageType: envelope.messageType,
        groupId: envelope.groupId,
        time: Math.floor(clock() / 1000),
      })
      // 快答也算"用了窗口"：扣线程额度（顺带续期）
      noteFocusSent(envelope)
      return {
        verdict: 'sent',
        lane: 'fast',
        laneReason: fast.reason,
        reason: 'ok',
        wake,
        reply: phrase,
        sentIds,
        // task-20：这一句是按哪个关系档 / 哪个情绪档选的（运维与测试都要能看见）
        relationship,
        moodBand,
        chars: decision.text.length,
        chunks: decision.chunks.length,
        burstSent: pieces,
        burstGapsMs: gapsMs,
        truncated,
        latencyMs: clock() - startedAt,
      }
    } catch (error) {
      stats.errors += 1
      onError(`快车道发送失败: ${error?.message ?? error}`)
      // 保底（甲方 2026-11-28）：快车道命中但**发送失败** → 回落 LLM 再试一次。
      // 宁可多花一次调用，也不要静默不回。注意只在这一种情况下回落：
      //   · 快车道没命中（classify 返回 llm）→ 本来就走 LLM
      //   · 冷却/配额触发 → 走 LLM（由上层分支决定）
      //   · 发言闸判定"这一轮不说" → 尊重判定，不回落（否则会绕过 quotas）
      try {
        const fallback = await runLlmTurn(envelope, wake, { ...fast, reason: 'fast_send_failed' }, startedAt)
        return {
          ...fallback,
          fallbackFrom: 'fast_send_error',
          fastError: String(error?.message ?? error),
          laneReason: 'fast_send_failed',
        }
      } catch (error2) {
        stats.errors += 1
        onError(`快车道失败后 LLM 保底也失败: ${error2?.message ?? error2}`)
        return {
          verdict: 'send_error',
          lane: 'fast',
          laneReason: fast.reason,
          reason: String(error?.message ?? error),
          fallbackFrom: 'fast_send_error',
          fallbackError: String(error2?.message ?? error2),
          wake,
          sentIds: error?.sentIds ?? [],
          latencyMs: clock() - startedAt,
        }
      }
    }
  }

  /**
   * 步骤 4/5：LLM 回合 + 发言闸（**真正的回合**；外面的 `runLlmTurn` 只负责补记经历层）。
   */
  let activeTurnContext = null

  async function runLlmTurnOnce(envelope, wake, fast, startedAt) {
    const hands3d = getHands3d?.() ?? null
    if (envelope.replyToId && !envelope.replyText && !envelope.replyName) {
      const fetched = await resolveQuotedMessage(envelope.replyToId)
      if (fetched) quoteEntryCache.delete(envelope)
    }
    const [forwardText, voiceText, cardHintText] = await Promise.all([
      envelope.forwardIds?.length ? resolveForwardText(envelope) : Promise.resolve(''),
      envelope.records?.length && typeof hands3d?.resolveVoiceTranscripts === 'function'
        ? hands3d.resolveVoiceTranscripts(envelope.records)
        : Promise.resolve(''),
      (envelope.cards?.length || envelope.videos?.length || /bilibili\.com|b23\.tv|BV[0-9A-Za-z]{10}/i.test(envelope.text || '')) && typeof hands3d?.resolveCardAndVideoHints === 'function'
        ? hands3d.resolveCardAndVideoHints({ cards: envelope.cards, videos: envelope.videos, text: envelope.text })
        : Promise.resolve(''),
    ])
    activeTurnContext = {
      conversationKey: envelope.conversationKey,
      messageType: envelope.messageType,
      groupId: envelope.groupId ? String(envelope.groupId) : '',
      userId: envelope.senderUin ? String(envelope.senderUin) : '',
      messageId: envelope.messageId ? String(envelope.messageId) : '',
    }
    const session = await sessionMap.getOrCreate({
      messageType: envelope.messageType,
      groupId: envelope.groupId,
      userUin: envelope.senderUin,
    })

    const request = {
      session_key: session.key,
      session_id: session.sessionId,
      // task-13/14：场合行 + 背景 + 引用段拼进正文（快车道不走这里）
      text: await buildPromptText(envelope, { forwardText, voiceText, cardHintText, wake }),
      identity: {
        sender_uin: envelope.senderUin,
        display_name: envelope.displayName,
        is_owner: envelope.isOwner,
        message_type: envelope.messageType,
        group_id: envelope.groupId,
        message_id: envelope.messageId,
        source: envelope.identitySource,
        at_targets: envelope.atTargets,
        reply_to_id: envelope.replyToId,
        flags: envelope.flags,
        claims: envelope.claims,
      },
      tool_policy: toolPolicyFor(envelope, config),
      system_rule: IDENTITY_RULE,
      message_id: envelope.messageId,
      wake_reasons: wake.reasons,
    }

    const imageRefs = []
    const seenImg = new Set()
    const pushRefs = (arr) => {
      if (!Array.isArray(arr)) return
      for (const item of arr) {
        if (!item) continue
        const key = String(item.file || item.url || '').trim()
        if (!key || seenImg.has(key)) continue
        seenImg.add(key)
        imageRefs.push(item)
      }
    }
    pushRefs(envelope.images)
    if (envelope.replyToId || envelope.hasReply) {
      const { entry: quoted } = quoteEntryFor(envelope)
      if (quoted?.images?.length) {
        pushRefs(quoted.images)
      } else if (
        imageRefs.length === 0 &&
        envelope.conversationKey &&
        !normalizeQuoteText(envelope.replyText) &&
        !quoted
      ) {
        const recent = recentImageByConv.get(envelope.conversationKey)
        if (recent && clock() - recent.at <= 10 * 60_000 && recent.images?.length) {
          pushRefs(recent.images)
          logger('[vision] 引用未命中缓存，已关联同会话近期图片')
        }
      }
    }
    if (imageRefs.length > 0) {
      const resolvedImages = await resolveImagesForDsh(imageRefs, {
        transport,
        logger: (m) => onError(`[vision] ${m}`),
      })
      if (resolvedImages.length > 0) {
        request.images = resolvedImages
        logger(`[vision] 已附加 ${resolvedImages.length} 张图片 (${resolvedImages.map((x) => x.mediaType).join(',')})`)
      }
    }

    let result
    try {
      result = await dsh.turn(request)
      stats.dshCalls += 1
    } catch (error) {
      if (Array.isArray(request.images) && request.images.length > 0) {
        onError(`[vision] 带图回合失败，自动降级纯文本重试: ${error?.message ?? error}`)
        const textOnlyReq = { ...request }
        delete textOnlyReq.images
        try {
          result = await dsh.turn(textOnlyReq)
          stats.dshCalls += 1
        } catch (fallbackErr) {
          stats.dshErrors += 1
          stats.errors += 1
          const message = String(fallbackErr?.message ?? fallbackErr)
          onError(`DSH 回合失败: ${message}`)
          return {
            verdict: 'error',
            lane: 'llm',
            laneReason: fast.reason,
            reason: message,
            wake,
            latencyMs: clock() - startedAt,
          }
        }
      } else {
        stats.dshErrors += 1
        stats.errors += 1
        const message = String(error?.message ?? error)
        onError(`DSH 回合失败: ${message}`)
        return {
          verdict: 'error',
          lane: 'llm',
          laneReason: fast.reason,
          reason: message,
          wake,
          latencyMs: clock() - startedAt,
        }
      }
    }

    const base = {
      lane: 'llm',
      laneReason: fast.reason,
      wake,
      // task-18 §2：只有"真调完了一次 LLM"（dsh.turn 拿到了结果）才写经历，
      // 调用失败（verdict=error）不算"这一轮发生过"。
      turnOk: true,
      dshSessionId: result?.dshSessionId ?? null,
      bridgeSessionId: session.sessionId,
      turn: result?.turn ?? null,
      usage: result?.usage ?? null,
      timedOut: result?.timedOut === true,
      replyChars: String(result?.reply ?? '').length,
      latencyMs: clock() - startedAt,
    }

    // S3：先剥离模型回复末尾的情绪侧通道标记 [[feel:...]]，绝不漏发到 QQ。
    const sidechannel = extractEmotionSidechannel(result?.reply)

    // task-14 §B：出口清洗（硬兜底，必须在 decideSpeak 之前）。
    // 模型偶尔会把"我记住了（记忆 id=6）/ rev=165 / 心情模块"这类内部话当聊天讲出来，
    // 这里按句删掉；删光了就当这一轮不说（但仍记 decision，reason=scrubbed_internal）。
    const scrub = scrubInternalDetailed(sidechannel.text)

    const feeling = sidechannel.feeling ?? fallbackFeelingFor({
      dissatisfied: isNegativeRelationText(envelope?.text),
      isOwner: envelope?.isOwner === true,
      text: scrub.text,
    })
    const clampAffect = (val, min, max, fallback) => {
      const n = Number(val)
      if (!Number.isFinite(n)) return fallback
      return Number(Math.max(min, Math.min(max, n)).toFixed(3))
    }
    const affect = {
      v: clampAffect(feeling?.goalEffect, -1, 1, 0),
      a: clampAffect(feeling?.intensity, 0, 1, 0.2),
      d: clampAffect(feeling?.control, 0, 1, 0.5),
    }

    if (moodConfig.enabled && lifeClient.isEnabled()) {
      const relEntry = relationStore.get?.(envelope?.senderUin)
      const relTier = relationTierFor(envelope)
      const relationWeight = relationWeightForBridge({
        tier: relTier === 'auto' ? (envelope?.isOwner ? 'owner' : envelope?.messageType === 'group' ? 'group' : 'stranger') : relTier,
        isOwner: envelope?.isOwner === true,
        score: relEntry?.score,
      })
      Promise.resolve(
        lifeClient.postEvent({
          type: 'spoken_to',
          channel: 'qq',
          externalId: String(envelope?.senderUin ?? ''),
          goalEffect: feeling.goalEffect,
          control: feeling.control,
          intensity: feeling.intensity,
          relationWeight,
          actor: String(envelope?.displayName || envelope?.senderUin || '').trim(),
          reason: feeling.reason || '',
          at: clock(),
        }),
      ).catch(() => {})
    }
    if (scrub.removed > 0) {
      stats.scrubbedSentences += scrub.removed
      logger(
        `[scrub] 删掉 ${scrub.removed} 句内部话（${scrub.chars} 字）` +
          `${scrub.text ? '' : '，整条清空 → 这一轮不说'}`,
      )
    }
    const scrubbed = scrub.removed > 0 ? { removed: scrub.removed, chars: scrub.chars } : undefined
    const baseWithScrub = { ...base, ...(scrubbed ? { scrubbed } : {}), replyText: String(scrub.text ?? ''), affect }

    if (!scrub.text) {
      if (scrub.removed > 0) {
        stats.silent += 1
        stats.scrubbedTurns += 1
        noteUnsentReply(envelope.conversationKey, '出口清洗拦截')
        return { verdict: 'silent', reason: 'scrubbed_internal', ...baseWithScrub }
      }
      // 原文本就是空 → 交回 decideSpeak 判 empty（老行为）
    }

    const decision = decideSpeak({
      raw: scrub.text,
      config,
      quota,
      now: clock(),
      key: envelope.conversationKey,
      owner: envelope.isOwner,
    })

    if (!decision.speak) {
      // task-14 §D：被配额挡住 → 挂队列 60s 内补发，不再无声无息
      if (isQuotaReason(decision.reason) && String(decision.text ?? '').trim()) {
        return queueForRetry(envelope, decision.text, baseWithScrub)
      }
      stats.silent += 1
      return { verdict: 'silent', reason: decision.reason, ...baseWithScrub }
    }

    try {
      // task-16 §A：这里是"人味"提升最大的地方——长回复按意群切 1–2 条，逐条发、条间随机间隔。
      const { sentIds, truncated, pieces, gapsMs } = await sendChunks(envelope, decision.chunks)
      if (sentIds.length === 0) {
        // 闸门放行、真正发的时候又被配额挡（并发抢配额）→ 同样挂队列重试
        return queueForRetry(envelope, decision.text, baseWithScrub)
      }
      // 真发出去一条 → 扣线程额度（consume 已顺带续期）
      noteFocusSent(envelope)
      return {
        verdict: 'sent',
        reason: truncated ? 'quota_truncated' : 'ok',
        ...baseWithScrub,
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
      noteUnsentReply(envelope.conversationKey, '消息发送失败')
      onError(`发送失败: ${message}`)
      return { verdict: 'send_error', reason: message, ...baseWithScrub, sentIds: error?.sentIds ?? [] }
    }
  }

  /**
   * task-18 §2：经历层包装层 —— 一轮 LLM 回合结束后写 2 行（用户那条 + 她回的那条）。
   *
   * 为什么包一层而不是在每个 return 前写：`runLlmTurnOnce` 有 7 个出口
   * （sent / queued / silent / scrubbed_internal / send_error / error …），
   * "无论发没发出去"都只写一次，包在最外面最不容易漏、也不会按 chunk 重复写。
   *
   * 失败路径：`EpisodeStore.write()` 自己吞掉所有错误（只计数 + 告警一次），
   * 这里再包一层 try/catch —— **经历层永远不许影响回复**。
   */
  async function maybeRolloverContext(envelope, result) {
    const digestsMod = getDigestsMod?.() ?? null
    try {
      if (!result || result.turnOk !== true) return
      if (typeof dsh?.rotateSession !== 'function') return
      const bridgeSid = result.bridgeSessionId
      const convKey = String(envelope?.conversationKey ?? '')
      if (!bridgeSid || !convKey) return
      const u = result.usage || {}
      const promptTokens = (Number(u.inputTokens) || 0) + (Number(u.cacheReadTokens) || 0) + (Number(u.cacheWriteTokens) || 0) || (Number(u.totalTokens) || 0)
      const turnNum = Number(result.turn || 0)
      if (promptTokens < CONTEXT_ROLLOVER_TOKENS && turnNum < CONTEXT_ROLLOVER_TURNS) return
      let digestId = null
      if (digestsMod && typeof digestsMod.buildDigestFromEpisodes === 'function') {
        const isGroupScene = (envelope?.messageType === 'group' || envelope?.chatType === 'group') && envelope?.groupId != null
        const vis = isGroupScene ? `group:${envelope.groupId}` : envelope?.isOwner === true ? 'owner_private' : 'public'
        const built = digestsMod.buildDigestFromEpisodes(
          { route: convKey, visibility: vis, limit: 24, bridgeTurns: 6 },
          { dbPath: config.memoryDbPath },
        )
        if (built?.id) digestId = built.id
        if (Array.isArray(built?.tailEpisodes) && built.tailEpisodes.length > 0) {
          const lines = built.tailEpisodes.map((e) => `${e.actor === 'assistant' ? '我' : '对方'}: ${e.text}`)
          pendingWarmBridgeByConv.set(convKey, `[近期对话衔接（刚归档前最后几轮原话）]\n${lines.join('\n')}`)
        }
      }
      await dsh.rotateSession(bridgeSid)
      logger(`[context-rollover] ${convKey} tokens=${promptTokens} turn=${turnNum} -> 已沉淀切片 digest#${digestId ?? 'skip'} 并平滑轮换新会话`)
    } catch (err) {
      logger(`[context-rollover] 轮换跳过: ${err?.message ?? err}`)
    }
  }

  async function runLlmTurn(envelope, wake, fast, startedAt) {
    const result = await runLlmTurnOnce(envelope, wake, fast, startedAt)
    await recordEpisodeTurn(envelope, wake, result)
    await maybeRolloverContext(envelope, result)
    return result
  }

  /** 一轮 LLM 回合 → episodes 2 行（user + assistant），去重键 (sessionKey, role, messageId)。 */
  async function recordEpisodeTurn(envelope, wake, result) {
    if (!episodesConfig.enabled) return
    if (result?.turnOk !== true) return // dsh.turn 没成功 → 这一轮没"发生"
    const at = clock()
    const meta = {
      lane: String(result?.lane ?? 'llm'),
      verdict: result?.verdict ? String(result.verdict) : null,
      wake: (result?.wake?.reasons ?? wake?.reasons ?? []).map(String),
    }
    const sessionKey = String(result?.dshSessionId ?? envelope.conversationKey ?? '')
    const conversationKey = String(envelope.conversationKey ?? '')
    const rows = [
      {
        role: 'user',
        speakerUin: String(envelope.senderUin ?? ''),
        speakerName: String(envelope.displayName ?? ''),
        text: String(envelope.text ?? ''),
      },
    ]
    // 只有真正发出去（verdict === 'sent'）才把 assistant 回复写进经历，
    // 避免 queued / send_error / silent 时在记忆库里留下“她说过这句话”的假记忆。
    if (result?.verdict === 'sent') {
      rows.push({
        role: 'assistant',
        speakerUin: String(config.selfId ?? ''),
        speakerName: selfDisplayName(),
        text: String(result?.replyText ?? ''),
      })
    }
    for (const row of rows) {
      try {
        await episodeStore.write({
          sessionKey,
          conversationKey,
          role: row.role,
          speakerUin: row.speakerUin,
          speakerName: row.speakerName,
          text: row.text,
          at,
          messageId: envelope.messageId ?? null,
          meta,
          affectV: result?.affect?.v ?? null,
          affectA: result?.affect?.a ?? null,
          affectD: result?.affect?.d ?? null,
        })
      } catch (error) {
        logger(`[episodes] 写入失败（不影响回复）: ${error?.message ?? error}`)
      }
    }
    // task-19：这一轮的经历写完了 → 顺手看一眼要不要自动提炼（水位不到就直接返回，不烧 IO）。
    await maybeAutoDistill()
  }

  async function runWoken(envelope, wake, mood = null) {
    const startedAt = clock()

    // 专注窗口：收尾 / 主人打断 / 开窗（before 快车道与 LLM）
    const focusTurn = await beginFocusTurn(envelope, wake)
    if (focusTurn.finished) return focusTurn.result

    const addressed = wake.reasons.includes('at') || envelope.messageType === 'private'
    const hasTurnImages =
      (Array.isArray(envelope.images) && envelope.images.length > 0) ||
      Boolean((envelope.replyToId || envelope.hasReply) && quoteEntryFor(envelope).entry?.images?.length > 0)
    const fast = hasTurnImages
      ? { lane: 'llm', reason: 'has_images' }
      : lane.decide({
      text: envelope.text,
      names: config.botNames,
      addressed,
      senderUin: envelope.senderUin,
      conversationKey: envelope.conversationKey,
      isOwner: envelope.isOwner,
      now: clock(),
    })
    if (fast.lane === 'fast') {
      const result = await runFastLane(envelope, wake, fast, startedAt, mood)
      if (result.verdict !== 'sent') noteFocusTouch(envelope)
      return result
    }
    if (fast.lane === 'silent') {
      // 被快车道自己的配额挡住（同一人 2/5、单群 5/1）：**直接不说**，不烧 LLM。
      stats.silent += 1
      // 被叫醒但没回 → 只续期（不扣线程额度），窗口不会因为"没回"提前消失
      noteFocusTouch(envelope)
      return {
        verdict: 'silent',
        lane: 'fast',
        laneReason: fast.reason,
        reason: 'fast_lane_quota',
        wake,
        chars: 0,
        latencyMs: clock() - startedAt,
      }
    }
    const result = await runLlmTurn(envelope, wake, fast, startedAt)
    if (result.verdict !== 'sent') noteFocusTouch(envelope)
    return result
  }

  /** audit.jsonl：每条消息一条（含 flagged） */
  function auditRecord(envelope, result) {
    const forgery = scanMarkupForgery(envelope.text)
    const record = {
      kind: 'message',
      conversation_key: envelope.conversationKey,
      message_id: envelope.messageId,
      sender_uin: envelope.senderUin,
      identity_source: envelope.identitySource,
      display_name: envelope.displayName,
      is_owner: envelope.isOwner,
      message_type: envelope.messageType,
      group_id: envelope.groupId,
      text: sanitizeBodyText(envelope.text).slice(0, 500),
      flags: envelope.flags,
      claims: envelope.claims,
      flagged: envelope.claims.length > 0,
      markup_flags: forgery.hits,
      wake_reasons: result.wake?.reasons ?? [],
      verdict: result.verdict,
      lane: result.lane,
      lane_reason: result.laneReason ?? null,
      reason: result.reason ?? null,
      sent_ids: result.sentIds ?? [],
      latency_ms: result.latencyMs ?? 0,
    }
    // task-14：出口清洗只记数字；超配额挂队列/丢弃也留痕
    if (result.scrubbed) record.scrubbed = result.scrubbed
    if (result.queued !== undefined) record.queued = result.queued
    if (result.droppedCause !== undefined) record.dropped_cause = result.droppedCause
    // task-15：话题衰减判定（模式/概率/轮次/掷点/冷却）
    if (result.topic !== undefined) record.topic = topicField(result.topic)
    // task-13 §B：引用只记元信息（id / 是否解析到 / 是不是她自己 / 正文长度），
    // **不放被引用全文**，避免 audit.jsonl 被长链接/长文撑爆。
    const quote = quoteFor(envelope)
    if (quote) {
      record.reply_to = {
        id: quote.id,
        resolved: quote.resolved,
        from_self: quote.fromSelf,
        text_len: quote.textLen,
      }
      record.reply_to_source = quote.source
    }
    return record
  }

  /** decisions.topic 字段（task-15）：只记"按哪一档抽的、掷出几点、有没有进冷却"，不记正文。 */
  function topicField(raw) {
    if (!isPlainObject(raw)) return null
    const roll = raw.roll === null || raw.roll === undefined ? null : Number(raw.roll)
    const factor = Number(raw.e)
    const baseRate = Number(raw.baseRate)
    return {
      mode: String(raw.mode ?? 'cold'),
      rate: Number.isFinite(Number(raw.rate)) ? Number(raw.rate) : 0,
      turn: Math.max(0, Math.round(numberOr(raw.turn, 0))),
      roll: Number.isFinite(roll) ? roll : null,
      hit: raw.hit === true,
      miss_reason: raw.missReason ?? null,
      cooldown_left_s: Math.max(0, Math.round(numberOr(raw.cooldownLeftMs, 0) / 1000)),
      cooldown_started: raw.cooldownStarted === true,
      // task-20 §C：情绪乘数（e）与乘之前的概率（base_rate），方便对账"是不是真的乘了"
      e: Number.isFinite(factor) ? factor : 1,
      base_rate: Number.isFinite(baseRate) ? baseRate : null,
      mood_band: typeof raw.moodBand === 'string' && raw.moodBand ? raw.moodBand : 'calm',
    }
  }

  /** decisions.jsonl：lane / reason / verdict（每条消息一条） */
  function decisionRecord(envelope, result) {
    const record = {
      key: envelope.conversationKey,
      message_id: envelope.messageId,
      sender_uin: envelope.senderUin,
      is_owner: envelope.isOwner,
      lane: result.lane,
      lane_reason: result.laneReason ?? null,
      verdict: result.verdict,
      reason: result.reason ?? null,
      latency_ms: result.latencyMs ?? 0,
    }
    if (result.bufferSize !== undefined) record.buffer_size = result.bufferSize
    if (result.chars !== undefined) record.chars = result.chars
    if (result.chunks !== undefined) record.chunks = result.chunks
    // task-16 §A：这一轮实际发了几条、条间真的等了多久（"像人分条"要能留痕可查）
    if (result.burstSent !== undefined) record.burst_sent = result.burstSent
    if (result.burstGapsMs !== undefined) record.burst_gaps_ms = result.burstGapsMs
    if (result.truncated !== undefined) record.truncated = result.truncated
    if (result.sentIds !== undefined) record.sent_ids = result.sentIds
    // task-14：出口清洗只记数字（removed/chars）；超配额补发链路
    if (result.scrubbed) record.scrubbed = result.scrubbed
    if (result.queued !== undefined) record.queued = result.queued
    if (result.queueSize !== undefined) record.queue_size = result.queueSize
    if (result.droppedCause !== undefined) record.dropped_cause = result.droppedCause
    // 补发结果（sent/quota_delayed、merged、delayed_ms）由 recordRetryDecision 直接写 decisions，
    // 不经过这里——那条消息的首条 decision 仍是 queued。
    // 专注窗口：{active, thread, tier, ttl_left_s, quota_left, gate, close_hint}
    if (result.focus !== undefined) record.focus = result.focus
    // task-15 话题衰减：这条是怎么判的（模式/概率/轮次/掷出几点/冷却）
    if (result.topic !== undefined) record.topic = topicField(result.topic)
    // task-20：关系分变化（涨/跌 + 新分数）+ 快车道这一句用的关系档/情绪档
    if (isPlainObject(result.relation)) {
      record.relation = {
        positive: result.relation.positive === true,
        score: Number(Number(numberOr(result.relation.score, 0)).toFixed(3)),
      }
    }
    if (result.lane === 'fast' && result.relationship) {
      record.fast = {
        relationship: String(result.relationship),
        mood_band: typeof result.moodBand === 'string' && result.moodBand ? result.moodBand : 'calm',
      }
    }
    if (result.batchedCount !== undefined) record.batched_count = result.batchedCount
    return record
  }

  return {
    getActiveTurnContext: () => activeTurnContext,
    runFastLane,
    runLlmTurnOnce,
    maybeRolloverContext,
    runLlmTurn,
    recordEpisodeTurn,
    runWoken,
    auditRecord,
    topicField,
    decisionRecord,
  }
}
