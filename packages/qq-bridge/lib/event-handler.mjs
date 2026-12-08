// 入站事件主处理器（重构阶段 3：由 index.js 机械搬出，逻辑一字未改）
import { buildEnvelope, conversationKeyFor, normalizeMessageEvent, summarizeForBuffer } from './identity.mjs'
import { evaluateWakeup, matchesBotName } from './wakeup.mjs'
import { applyQuotedNameWake } from './prompt-text.mjs'
import { applyQuotedSelfWake } from './quote-resolve.mjs'
import { matchInterestSignals } from './interest-match.mjs'
import { isAddressedToOther } from './group-addressing.mjs'
import { tokenizeFocusText } from './focus-config.mjs'
import { handleOwnerCommand } from './runtime-config.mjs'

export function createEventHandler({
  config,
  transport,
  deduper,
  replies,
  buffer,
  lane,
  debouncer,
  debounceConfig,
  focus,
  focusConfig,
  topicConfig,
  topicWindows,
  activity,
  interestConfig,
  interestCooldowns,
  interestTopicEnvelopes,
  interestTopicMatches,
  unsolicitedGroupEnvelopes,
  explicitWakeEnvelopes,
  ownerUinSet,
  runtimeConfigStore,
  lifeClient,
  groupVibeConfig,
  groupVibe,
  stats,
  audit,
  decisions,
  clock,
  logger,
  onError,
  toOneBotId,
  textSegments,
  getAllowRule,
  getInterestGroupSet,
  refreshLoginNickname,
  selfNames,
  selfDisplayName,
  rememberMessage,
  quoteFor,
  noteGroupMessage,
  observeModeOn,
  enqueue,
  sendChunks,
  moodNowAsync,
  maybeDecayRelations,
  focusGateFor,
  noteRelationSignals,
  relevanceFor,
  topicGateFor,
  rememberFocusTurn,
  noteFocusTouch,
  logObserve,
  recordObservedTurn,
  runWoken,
  buildFocusField,
  safeAppend,
  auditRecord,
  decisionRecord,
}) {
  // allowRule 与 interestGroupSet 会被 runtime-config 热重载替换，每次读都取最新值
  const allowRuleRef = { get current() { return getAllowRule() } }
  const interestGroupSetRef = { get current() { return getInterestGroupSet() } }
  function isGroupBlocked(envelope) {
    if (allowRuleRef.current === null) return false
    if (envelope?.messageType !== 'group') return false
    return !allowRuleRef.current.has(String(envelope.groupId ?? '').trim())
  }

  /**
   * 处理一条 OneBot 事件。返回结果对象（测试与运维都用它判断走到哪一步）。
   */
  async function handleEvent(raw) {
    const msg = normalizeMessageEvent(raw, config.selfId)
    if (!msg) {
      stats.ignored += 1
      return { verdict: 'ignored', lane: 'none', reason: 'not_a_message_event' }
    }
    if (msg.replyToId || msg.hasReply) {
      await refreshLoginNickname()
    }

    stats.events += 1
    if (msg.senderUin === String(config.selfId)) {
      stats.self += 1
      // 自己的消息回声（部分 OneBot 实现会推）：也进缓存。
      // 私聊回声的"对方"不好可靠判定（target_id vs user_id），这里只收群聊；
      // 私聊/群聊她真发出去的那些由 sendChunks 用 sent_ids 回填（§A 时机②）。
      if (msg.messageType === 'group' && msg.groupId) {
        rememberMessage({
          messageId: msg.messageId,
          text: msg.text,
          senderUin: msg.senderUin,
          displayName: selfDisplayName(),
          isSelf: true,
          at: clock(),
          isGroup: true,
          conversationKey: conversationKeyFor('group', msg.groupId, msg.senderUin),
        })
        // task-21 §B：她自己的回声也算"这个群有人说话"（冷场判定要从她说完重新计时）
        noteGroupMessage(
          {
            messageType: 'group',
            groupId: String(msg.groupId),
            conversationKey: conversationKeyFor('group', msg.groupId, msg.senderUin),
            senderUin: msg.senderUin,
            displayName: selfDisplayName(),
            text: msg.text,
          },
          { self: true },
        )
      }
      return { verdict: 'self', lane: 'none', reason: 'self_message' }
    }

    const startedAt = clock()
    const envelope = buildEnvelope(msg, config)
    let activeMsg = msg
    let activeEnvelope = envelope
    let batchedCount
    let result
    try {
      if (deduper.isDuplicate(msg)) {
        stats.duplicates += 1
        result = { verdict: 'duplicate', lane: 'none', reason: 'duplicate_message', focusGate: 'not_addressed' }
      } else if (
        envelope.messageType === 'private' &&
        ownerUinSet.has(String(envelope.senderUin ?? '').trim())
      ) {
        const cmd = handleOwnerCommand(envelope.text, runtimeConfigStore)
        if (cmd.handled) {
          try {
            await transport.call('send_private_msg', {
              user_id: toOneBotId(envelope.senderUin),
              message: textSegments(cmd.reply),
            })
          } catch (error) {
            onError(`主人私聊指令回执发送失败: ${error?.message ?? error}`)
          }
          logger(`[admin-cmd] owner=${envelope.senderUin} cmd=${cmd.command} ok=${cmd.ok}`)
          return {
            verdict: 'admin_command',
            lane: 'admin',
            reason: cmd.command,
            ok: cmd.ok,
            reply: cmd.reply,
            focusGate: 'not_addressed',
          }
        }
      }
      if (!result && isGroupBlocked(envelope)) {
        stats.groupBlocked += 1
        result = { verdict: 'blocked', lane: 'none', reason: 'not_in_allow_groups', focusGate: 'not_addressed' }
      } else if (!result) {
        // §A 写入时机①：每条入站消息都进缓存（**包括只旁听不唤醒的**）——
        // 否则"引用一条没人 @ 她的消息"永远解析不出来，正是线上那个故障。
        rememberMessage({
          messageId: envelope.messageId,
          text: envelope.text,
          senderUin: envelope.senderUin,
          displayName: envelope.displayName,
          isSelf: false,
          at: clock(),
          isGroup: envelope.messageType === 'group',
          conversationKey: envelope.conversationKey,
          images: envelope.images,
        })
        // task-18 §1：群氛围观察 —— 每条非重复群消息都是一份样本（旁听也算，不用等她被叫醒）。
        // 只喂"别人怎么说话"，所以放在"是不是她自己"之后；坏数据只记日志，不影响主链路。
        if (groupVibeConfig.enabled && envelope.messageType === 'group' && envelope.text) {
          try {
            groupVibe.observe({
              key: envelope.conversationKey,
              text: envelope.text,
              at: clock(),
              senderUin: envelope.senderUin,
              atSelf: (Array.isArray(envelope.atTargets) ? envelope.atTargets : [])
                .map(String)
                .includes(String(config.selfId)),
            })
          } catch (error) {
            logger(`[vibe] 观察失败（不影响回复）: ${error?.message ?? error}`)
          }
        }
        // task-21 §B：记活跃度（每条非重复群消息都算"有人说话"；主动开话题的冷场判据靠它）。
        // 放在唤醒判定之前：不管叫没叫她，这个群"刚有人说话"都是事实。
        noteGroupMessage(envelope)
        // task-21 §A：只读旁观 —— 命中名单的群**只记不回**（即使被 @）。
        const observeHit = observeModeOn(envelope)

        // 连发合批防抖：旁观群跳过防抖直通；其余真实用户消息按 conversationKey#senderUin 合批
        let debouncedOut = false
        if (!observeHit && debounceConfig.enabled) {
          const debounced = await debouncer.push(`${envelope.conversationKey}#${envelope.senderUin}`, {
            msg,
            envelope,
          })
          if (debounced.batched) {
            debouncedOut = true
            result = {
              verdict: 'batched',
              lane: 'none',
              reason: 'debounced_merged',
              focusGate: 'not_addressed',
              batchedCount: debounced.batchedCount,
            }
          } else if (debounced.item) {
            activeMsg = debounced.item.msg
            activeEnvelope = debounced.item.envelope
            batchedCount = debounced.batchedCount
          }
        }

        if (!debouncedOut) {
          // §D：引用任意消息 + 正文提她名字 → 也算唤醒（盖掉 first_at_not_self 否决）；引用她自己 → 唤醒
          const preWake = applyQuotedNameWake(
            evaluateWakeup(activeMsg, config, { botMessageIds: replies }),
            activeEnvelope,
            config,
          )
          const wake =
            activeEnvelope.messageType === 'group'
              ? applyQuotedSelfWake(preWake, quoteFor(activeEnvelope))
              : preWake
          // 唤醒门 + 专注窗口：窗口主人在窗口内免 @（只免"叫醒"，不免"要不要说"）
          const focusGate = focusGateFor(activeEnvelope, wake)

          // task-20 / S3：每轮开始读**一次**情绪状态（配置了 lifeUrl 时优先读 life-runner 派生心情，不可达回落 calm）。
          const mood = await moodNowAsync()
          // task-20：冷落衰减（每小时最多一次）—— 关系会淡，档位读数才不是一次性快照
          maybeDecayRelations(clock())
          // task-20 §B：关系分增减。＋＝对方在她发言后又开口（一次发言只记一次）；
          //   −＝对方明确表达不满。她被自己的配额/概率挡住不回 **不算** 对方的负分。
          const relationSignal = noteRelationSignals(activeEnvelope, focusGate)

          // 接话门（task-10）：窗口免 @ 命中的，再过一道相关性闸。
          // 收尾待发（quota_exhausted / ttl_expiring）时不拦——那条走的是本地收尾句，
          // 不烧 token，且窗口必须能被关掉，否则会一直挂着。
          const closeOutPending = focusGate.gate === 'focus_window' &&
            (focusGate.view?.closeHint === 'quota_exhausted' || focusGate.view?.closeHint === 'ttl_expiring')
          // task-15 §1：话题衰减开启时，由它接管"要不要说"的判定（接话门让位，避免两道闸叠加）。
          // task-21 §A：旁观群直接不走这两道门（她本来就不说，抽签/相关性都是白算）。
          const relevance = !observeHit && !topicConfig.enabled && focusGate.gate === 'focus_window' && !closeOutPending
            ? relevanceFor(activeEnvelope)
            : null
          // 显式唤醒（@她 / 喊名字 / 引用她 / 私聊）→ 必回，不抽签；冷却也一并清掉。
          const explicitWake = wake.wake === true
          if (explicitWake && !observeHit) {
            explicitWakeEnvelopes.add(activeEnvelope)
            if (topicConfig.enabled) topicWindows.clearCooldown(activeEnvelope.conversationKey)
          }
          let addressedOtherCheck = { toOther: false, reason: null }
          if (!observeHit && !explicitWake && !closeOutPending && activeEnvelope.messageType === 'group') {
            const recentSpeakers = []
            const seenSpeakers = new Set()
            const profile = activity?.groups?.get?.(activeEnvelope.conversationKey)
            if (profile && Array.isArray(profile.entries)) {
              for (let i = profile.entries.length - 1; i >= 0 && recentSpeakers.length < 12; i -= 1) {
                const entry = profile.entries[i]
                const n = String(entry?.name ?? '').trim()
                if (!entry?.self && n && !seenSpeakers.has(n)) {
                  seenSpeakers.add(n)
                  recentSpeakers.push(n)
                }
              }
            } else if (typeof activity?.stats === 'function') {
              const st = activity.stats(activeEnvelope.conversationKey, clock())
              for (const n of st?.speakers ?? []) {
                const trimmed = String(n ?? '').trim()
                if (trimmed && !seenSpeakers.has(trimmed)) {
                  seenSpeakers.add(trimmed)
                  recentSpeakers.push(trimmed)
                }
              }
            }
            const replyId = activeEnvelope.replyToId ? String(activeEnvelope.replyToId) : ''
            const hasAnyReply = Boolean(replyId || activeEnvelope.hasReply)
            const quote = hasAnyReply ? quoteFor(activeEnvelope) : null
            const replyFromSelf = hasAnyReply ? Boolean(quote?.fromSelf || (replyId && replies.has(replyId))) : undefined
            addressedOtherCheck = isAddressedToOther(activeEnvelope, {
              selfId: config.selfId,
              botNames: config.botNames,
              recentSpeakers,
              fromSelf: replyFromSelf,
            })
          }
          // 话题衰减门（task-15）：只有"不是显式叫她"的才抽签；收尾句不抽（那是关窗的家务事）。
          let interestMatch = null
          let topicDecision = null
          if (topicConfig.enabled && !observeHit && !explicitWake && !closeOutPending && !addressedOtherCheck.toOther) {
            const isInterestGroup =
              interestConfig.enabled &&
              (activeEnvelope.messageType === 'group' || activeEnvelope.chatType === 'group') &&
              activeEnvelope.groupId != null &&
              interestGroupSetRef.current.has(String(activeEnvelope.groupId))
            if (isInterestGroup) {
              const now = clock()
              const groupId = String(activeEnvelope.groupId)
              const preview = topicWindows.inspect({
                conversationKey: activeEnvelope.conversationKey,
                senderUin: String(activeEnvelope.senderUin),
                text: activeEnvelope.text,
                now,
              })
              if (preview.mode === 'cold') {
                if (interestCooldowns.isCooling(groupId, now)) {
                  stats.interestTopicCooling += 1
                } else {
                  const signalsResp = await lifeClient.getTopicSignals(`group:${groupId}`, {
                    cacheTtlMs: interestConfig.cacheTtlMs,
                  })
                  if (signalsResp && Array.isArray(signalsResp.signals) && signalsResp.signals.length > 0) {
                    interestMatch = matchInterestSignals(activeEnvelope.text, signalsResp.signals, {
                      minBoostRate: interestConfig.minBoostRate,
                      maxBoostRate: interestConfig.maxBoostRate,
                      minTokenLen: interestConfig.minTokenLen,
                      tokenize: tokenizeFocusText,
                    })
                  }
                }
              }
            }
            topicDecision = topicGateFor(activeEnvelope, mood, interestMatch)
            if (topicDecision?.hit && activeEnvelope.messageType === 'group') {
              unsolicitedGroupEnvelopes.add(activeEnvelope)
            }
            if (interestMatch?.matched) {
              if (topicDecision?.hit) {
                interestCooldowns.markTriggered(String(activeEnvelope.groupId), clock(), interestConfig.cooldownMs)
                stats.interestTopicHit += 1
                interestTopicEnvelopes.add(activeEnvelope)
                interestTopicMatches.set(activeEnvelope, interestMatch)
              } else {
                stats.interestTopicMiss += 1
              }
            }
          }
          // 本条要不要说话：旁观群或明显找别人说话永远不说；否则话题门抽中 → 说，再否则看老路的"被唤醒/窗口免@"。
          const wantReply = observeHit || addressedOtherCheck.toOther
            ? false
            : topicDecision
              ? topicDecision.hit
              : focusGate.addressed
          // 先记历史（本条之后的消息要能拿它做重叠判定；当前条在判定时还没进历史）
          rememberFocusTurn(activeEnvelope)

          if (!wantReply || (relevance && relevance.listened_only)) {
            // 步骤 2 的另一半：不唤醒 / 窗口内不相关 / 话题抽签没中 → 只进旁听缓冲，绝不调 DSH。
            const size = buffer.push(activeEnvelope.conversationKey, summarizeForBuffer(activeEnvelope))
            stats.listened += 1
            if (observeHit) {
              // task-21 §A：旁观群 —— 照常写经历层（@ 时 2 行）+ 日志节流（每 100 条提示一次）。
              // 不 touch / 不开窗 / 不扣额度：她压根没参与这个窗口。
              // 不逐条打日志（旁观群一天几百上千条，逐条打会把线上日志刷爆）。
              logObserve(activeEnvelope)
              const written = await recordObservedTurn(activeEnvelope, wake)
              result = {
                verdict: 'observed',
                lane: 'none',
                reason: 'observe_mode',
                bufferSize: size,
                focusGate: focusGate.gate,
                observe: { group_id: String(activeEnvelope.groupId), episodes: written, addressed: wake.wake === true },
              }
            } else if (addressedOtherCheck.toOther) {
              if (focusGate.addressed) noteFocusTouch(activeEnvelope)
              result = {
                verdict: 'listened',
                lane: 'none',
                reason: `addressed_to_other:${addressedOtherCheck.reason}`,
                bufferSize: size,
                focusGate: focusGate.gate,
              }
            } else if (topicDecision) {
              // 窗口主人的话没接（不是她关窗的家务事）→ 续期不关窗，别让窗口因为"这次没抽中"提前死掉
              if (focusGate.addressed) noteFocusTouch(activeEnvelope)
              logger(
                `[topic] listen-only ${topicDecision.missReason} mode=${topicDecision.mode} ` +
                  `rate=${topicDecision.rate} turn=${topicDecision.turn} roll=${topicDecision.roll} ` +
                  `${activeEnvelope.conversationKey}#${activeEnvelope.senderUin}`,
              )
              result = {
                verdict: 'listened',
                lane: 'none',
                reason: topicDecision.missReason,
                bufferSize: size,
                focusGate: focusGate.gate,
                topic: topicDecision,
              }
            } else if (relevance && relevance.listened_only) {
              // 只旁听但**续期不关窗**：不算额度、不烧 token，窗口不因一句闲聊就耗掉
              stats.focusRelevanceListened += 1
              noteFocusTouch(activeEnvelope)
              logger(
                `[focus] relevance listen-only ${activeEnvelope.conversationKey}#${activeEnvelope.senderUin} ` +
                  `overlap=${relevance.overlap} min=${focusConfig.minOverlap} lookback=${focusConfig.lookback}`,
              )
              result = {
                verdict: 'listened',
                lane: 'none',
                reason: 'not_relevant',
                bufferSize: size,
                focusGate: 'focus_window',
                relevance,
              }
            } else {
              result = {
                verdict: 'listened',
                lane: 'none',
                reason: wake.veto ?? 'not_addressed',
                bufferSize: size,
                focusGate: focusGate.gate,
              }
            }
          } else {
            stats.woken += 1
            // 窗口免 @ 的这条也记成 wake_reasons=focus_window（audit 能看出"是被窗口叫醒的"）
            let wakeInfo = focusGate.gate === 'focus_window'
              ? { ...wake, wake: true, reasons: ['focus_window'] }
              : wake
            // 话题抽中的：audit 里要看得出是"接上文"还是"冷启动主动搭话"
            if (topicDecision && topicDecision.hit) {
              wakeInfo = {
                wake: true,
                reasons: [topicDecision.mode === 'continue' ? 'topic' : 'cold_start'],
                veto: null,
              }
            }
            result = await enqueue(activeEnvelope.conversationKey, () => runWoken(activeEnvelope, wakeInfo, mood))
            result.focusGate = focusGate.gate
            if (relevance) result.relevance = relevance
            if (topicDecision) result.topic = topicDecision
          }
          // task-20：这条消息带来的关系分变化（只记"涨了/跌了 + 新分数"，不记正文）
          if (result && relationSignal) result.relation = relationSignal
          if (result && batchedCount !== undefined) result.batchedCount = batchedCount
        }
      }
    } catch (error) {
      stats.errors += 1
      const message = String(error?.message ?? error)
      onError(`处理消息异常: ${message}`)
      result = { verdict: 'error', lane: 'none', reason: message, focusGate: 'not_addressed' }
    }

    result.envelope = activeEnvelope
    result.latencyMs = clock() - startedAt
    result.focus = buildFocusField(activeEnvelope, result)

    // 步骤 6：每条消息都留痕（audit 带 flagged；decisions 带 lane/reason/verdict/focus）
    await safeAppend(audit, auditRecord(activeEnvelope, result))
    await safeAppend(decisions, decisionRecord(activeEnvelope, result))
    return result
  }

  return { isGroupBlocked, handleEvent }
}
