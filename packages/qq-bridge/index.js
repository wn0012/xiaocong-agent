// xiaocong-bridge —— QQ 桥插件（E11 外挂桥的插件化版本）
//
// 数据流（与 E11 语义一致，只在"唤醒之后"多插了一层快车道）：
//   OneBot 11 事件（WS 服务端推来）
//     → 1) identity：sender_uin 只取 event.user_id；昵称只用于显示
//     → 2) wakeup：@她 / 名字整词 / 回复她 / 私聊 → 唤醒；否则只进旁听环形缓冲（1000/会话）
//            task-13 补充：**引用任意消息 + 正文提她名字**也算唤醒（盖掉 first_at_not_self 的误判）；
//            只引用不提名字 → 仍然只旁听（引用是上下文，不是叫她）
//     → 2.4) 话题衰减（lib/topic.mjs，task-15）：**"看到就回"换成"被叫必回、话题内高概率接"**
//            —— 显式唤醒（@她 / 喊名字 / 引用她 / 私聊）→ 必回（不抽签）+ 刷新话题；
//               她说过话 30s 内、同一人、带接话语气 → 第1轮 100% / 第2轮 80% / 第3轮 50%（最多 3 轮）；
//               抽签没中 / 满 3 轮 → 关话题 + 90s 冷却；冷却中普通消息不理，显式唤醒永远放行；
//               没话题（超 30s / 换人 / 没接话语气）→ 冷启动抽签 5%（没中不进冷却）。
//            开启时它接管"要不要说"的判定（接话门 relevance 让位）；关掉则回到 task-10 行为。
//     → 2.5) 专注窗口（lib/focus.mjs，task-9）：窗口主人（会话+人）在窗口内**免 @**
//            —— 只免"叫醒"，不免"要不要说"；真发出一条 → consume（扣线程额度 + 续期）；
//            额度耗尽 / TTL 将尽 → 先发一句收尾再关窗（不凭空消失）；
//            主人开口 → 别人的活跃窗口挂起（不关，10 分钟内可恢复）；
//            tick 每 20s 回收到期 / 挂起超时的窗口（日志 + 计数）
//     → 2.6) 接话门（task-10）：窗口免 @ 命中（gate=focus_window）后再过一道**相关性闸**
//            —— 含问号 / 命中请求词 / 与最近 lookback 轮窗口主人的话 ≥ minOverlap 词重叠 → 接；
//            否则只旁听（不调 DSH、不扣线程额度）+ touch 续期（不关窗）；
//            @她 / 喊名字 / 回复她（gate=wake）一律不受此门约束
//     → 3) 快车道：classify() 判 fast → pickPhrase() 本地回一句（不调 DSH、不烧 token）
//     → 3.5) 注入（task-13 + task-14 + task-15；只有真走 LLM 才拼，快车道不注入、也不受清洗影响）——
//              [场合] 群聊「群名」(群号)/私聊「昵称」+ 群里几个人   ← task-14 §A
//              [表达] 一次只说一两句、不分点、不总结、不用咨询腔…   ← task-15 §3（可 expressionStyle.enabled=false 关）
//              [记忆] 这条是谁说的                              ← task-14
//              [背景] + [群里最近的消息…] + [以上是背景…] + [要求]  ← task-14 §E
//              [引用 谁：被引用正文]（桥内消息缓存；查不到就写"内容不可见"，不调 get_msg）
//              [昵称]: 正文（renderSpeakerLine，原样）
//              [内部] 工具结果只给自己用，别报 id/rev/字段/模块/工具名 ← task-14 §C
//              [群氛围] 每群一句话（groupPrompts 命中才拼，末尾）      ← task-15 §4
//                       没配的群 → 自动观察生成（样本 ≥30 才生成、≤120 字）← task-18 §1
//            群名/成员取不到就降级（只写群号 / "群里有其他人"），**绝不阻断回复**；注入正文统一净化。
//     → 4) 否则 LLM 回合：session/create（带 agentPreset）→ session/prompt → 轮询 session/page
//                    等 turn/end → 取该轮最后一条 assistant/message 的 type:'text'（不拼 reasoning）
//     → 4.4) 经历层（task-18 §2）：这一轮结束了（无论发没发出去）→ memory.db 的 episodes 写 2 行
//                    （user 那条 + 她回的那条；库打不开/表不存在只告警一次，**绝不影响回复**）
//     → 4.5) 出口清洗（task-14 §B）：按句删掉记忆 id / rev / 模块 / 数据库这类内部话（硬兜底）；
//              删光了 → 这一轮不说（reason=scrubbed_internal，仍写 decision + scrubbed 数字）
//     → 5) speak 发言闸：去思考块 → 非空 → 非 quietMarker → 配额 → send_group_msg（message 是段数组）
//            被配额挡住不再静默（task-14 §D）：挂待回队列（每会话 ≤3、全局 ≤20、60s 后重试一次，
//            多条合并成一条发；task-15 §2：单次合并**最多 4 条 / 400 字**，超出的继续留队列）；
//            60s 内配额仍不够 → 丢弃并记 verdict=silent / reason=quota_dropped
//     → 6) 每条消息写 audit.jsonl（伪造身份 flagged；引用只记 reply_to 元信息；清洗只记数字）与
//          decisions.jsonl（lane / reason / verdict / queued / scrubbed）
//
// 插件约束（task-7）：
//   · name/inject/apply；apply 不抛错、不阻塞 DSH 启动（连不上 OneBot 只记日志、后台每 5s 重连）；
//   · 零外部依赖（Node ≥22 的全局 WebSocket + node:* 内置模块）；
//   · ctx.effect 注册清理：插件卸载 / DSH 退出时关 WS。
import path from 'node:path'
import os from 'node:os'
import { readFileSync } from 'node:fs'
import fs from 'node:fs/promises'

import {
  IDENTITY_RULE,
  buildEnvelope,
  conversationKeyFor,
  extractForwardRefs,
  extractImageRefs,
  normalizeMessageEvent,
  normalizeSegments,
  segmentsToText,
  renderSpeakerLine,
  sanitizeBodyText,
  sanitizeDisplayName,
  summarizeForBuffer,
  toolPolicyFor,
} from './lib/identity.mjs'
import {
  BotMessageIndex,
  MessageDeduper,
  RingBuffer,
  evaluateWakeup,
  matchesBotName,
} from './lib/wakeup.mjs'
import { ReplyQuota, decideSpeak } from './lib/speak.mjs'
import { SessionMap } from './lib/session-map.mjs'
import { JsonlSink } from './lib/audit.mjs'
import { OneBotWs } from './lib/onebot.mjs'
import { DshTurnClient } from './lib/dsh-turn.mjs'
import { resolveImagesForDsh } from './lib/media-image.mjs'
import fsSync from 'node:fs'
import { createHands3A } from './lib/hands-3a.mjs'
import { createHands3B } from './lib/hands-3b.mjs'
import { createHands3D } from './lib/hands-3d.mjs'
import { createHandsBrowser } from './lib/hands-browser.mjs'
import { createHandsVoice } from './lib/hands-voice.mjs'
import { createRequire } from 'node:module'
const _requireFromBridge = createRequire(import.meta.url)
import { FastLane, isSafePhrase, pickPhrase, stableSeed } from './lib/fastlane.mjs'
import { FocusWindows } from './lib/focus.mjs'
import { DEFAULT_DEBOUNCE, MessageDebouncer, normalizeDebounceConfig } from './lib/debounce.mjs'
import {
  DEFAULT_TOPIC_DECAY,
  TopicWindows,
  hasContinuationCue,
  normalizeTopicConfig,
} from './lib/topic.mjs'
import { scanMarkupForgery } from './lib/inject-markup.mjs'
import {
  BURST_DEFAULTS,
  burstGapMs,
  normalizeBurstConfig,
  planBurstChunks,
} from './lib/burst.mjs'
// task-18 §1：群氛围自动学习（纯函数 + 薄状态，落盘 dataDir/group-vibe.json）
import { GROUP_VIBE_DEFAULTS, GroupVibe, normalizeGroupVibeConfig } from './lib/group-vibe.mjs'
// task-19：自动提炼（episodes → memories，不需要用户说"记住"）
import { AutoDistiller, normalizeAutoDistillConfig } from './lib/distill.mjs'
// task-20：关系档案（关系分 → 真实 tier）+ 情绪读数（mood → 短语与概率）
import {
  INITIAL_SCORE as RELATION_INITIAL_SCORE,
  RATES as RELATION_RATES,
  RELATION_MAX_ENTRIES,
  RelationStore,
  TIERS as RELATION_TIERS,
  TIER_THRESHOLDS as RELATION_TIER_THRESHOLDS,
  decayScore as relationDecayScore,
  initialScore as relationInitialScore,
  nudgeScore as relationNudgeScore,
  normalizeRelationConfig,
  tierOf as relationTierOf,
} from './lib/relation-store.mjs'
// S3：极简归一化情绪侧通道 + life-runner HTTP 客户端
import { extractEmotionSidechannel, fallbackFeelingFor } from './lib/emotion-sidechannel.mjs'
import { LifeClient, relationWeightForBridge } from './lib/life-client.mjs'
import {
  DEFAULT_INTEREST_TOPIC,
  InterestCooldowns,
  matchInterestSignals,
  normalizeInterestTopicConfig,
} from './lib/interest-match.mjs'
import { isAddressedToOther, isTooShortForUnsolicited } from './lib/group-addressing.mjs'
import { RuntimeConfigStore, handleOwnerCommand } from './lib/runtime-config.mjs'
import {
  applyQuotedSelfWake,
  buildInlineQuote,
  findQuotedEntry,
  normalizeQuoteText,
} from './lib/quote-resolve.mjs'
import { resolveBurstForEnvelope } from './lib/burst.mjs'
import {
  OwnerOutreachLedger,
  createOwnerOutreach,
  normalizeOwnerOutreachConfig,
} from './lib/owner-outreach.mjs'
import {
  BEHAVIOR_SPEC,
  BEHAVIOR_SPEC_PREFIX,
  CONTEXT_LEAD_IN,
  EXPRESSION_BASELINE,
  EXPRESSION_BASELINE_SLIM,
  GROUP_AMBIENCE_PREFIX,
  GROUP_PROFILE_TTL_MS,
  INTERNAL_TOOL_RULE,
  MEMORY_SUBJECT_RULE,
  PROMPT_REQUIREMENTS,
  applyQuotedNameWake,
  buildSceneLine,
  prepareInjectedText,
  speakerRuleFor,
} from './lib/prompt-text.mjs'
export {
  BEHAVIOR_SPEC,
  BEHAVIOR_SPEC_PREFIX,
  CONTEXT_LEAD_IN,
  EXPRESSION_BASELINE,
  EXPRESSION_BASELINE_SLIM,
  GROUP_AMBIENCE_PREFIX,
  GROUP_PROFILE_TTL_MS,
  INTERNAL_TOOL_RULE,
  MEMORY_SUBJECT_RULE,
  PROMPT_REQUIREMENTS,
  applyQuotedNameWake,
  buildSceneLine,
  prepareInjectedText,
  speakerRuleFor,
} from './lib/prompt-text.mjs'
import {
  ACTIVITY_WINDOW_MS,
  PROACTIVE_BANNED_RE,
  PROACTIVE_DEFAULTS,
  PROACTIVE_PREFIX,
  buildProactivePrompt,
  isQuietHour,
  localDayKey,
  normalizeProactiveConfig,
  normalizeQuietHours,
  shouldStartProactive,
} from './lib/proactive-config.mjs'
export {
  ACTIVITY_WINDOW_MS,
  PROACTIVE_BANNED_RE,
  PROACTIVE_DEFAULTS,
  PROACTIVE_PREFIX,
  buildProactivePrompt,
  isQuietHour,
  localDayKey,
  normalizeProactiveConfig,
  normalizeQuietHours,
  shouldStartProactive,
} from './lib/proactive-config.mjs'
import { DEFAULT_CONFIG } from './lib/defaults.mjs'
export { DEFAULT_CONFIG } from './lib/defaults.mjs'
import {
  ABILITY_RULE,
  guardProactiveText,
  isInternalSentence,
  scrubInternal,
  scrubInternalDetailed,
} from './lib/scrub.mjs'
export {
  guardProactiveText,
  isInternalSentence,
  scrubInternal,
  scrubInternalDetailed,
} from './lib/scrub.mjs'
import { QuotaRetryQueue, mergeQueuedTexts, pickMergeBatch } from './lib/retry-queue.mjs'
export { QuotaRetryQueue, mergeQueuedTexts, pickMergeBatch } from './lib/retry-queue.mjs'
import {
  CONTEXT_FOOTER,
  CONTEXT_HEADER_GROUP,
  CONTEXT_HEADER_PRIVATE,
  QUOTE_UNRESOLVED_LINE,
  buildGroupAmbienceLine,
  normalizeBehaviorSpec,
  normalizeContextConfig,
  normalizeExpressionConfig,
  normalizeGroupPrompts,
  normalizeQuoteConfig,
} from './lib/prompt-config.mjs'
export {
  CONTEXT_FOOTER,
  CONTEXT_HEADER_GROUP,
  CONTEXT_HEADER_PRIVATE,
  QUOTE_UNRESOLVED_LINE,
  buildGroupAmbienceLine,
  normalizeBehaviorSpec,
  normalizeContextConfig,
  normalizeExpressionConfig,
  normalizeGroupPrompts,
  normalizeQuoteConfig,
} from './lib/prompt-config.mjs'
import { GroupActivity, MessageCache, ProactiveLedger } from './lib/message-cache.mjs'
export { GroupActivity, MessageCache, ProactiveLedger } from './lib/message-cache.mjs'
import { EPISODES_DEFAULTS, EpisodeStore, normalizeEpisodesConfig } from './lib/episode-store.mjs'
export { EPISODES_DEFAULTS, EpisodeStore, normalizeEpisodesConfig } from './lib/episode-store.mjs'
import {
  focusTierPatches,
  judgeFocusRelevance,
  normalizeFocusConfig,
  tokenizeFocusText,
} from './lib/focus-config.mjs'
export {
  focusTierPatches,
  judgeFocusRelevance,
  normalizeFocusConfig,
  tokenizeFocusText,
} from './lib/focus-config.mjs'
import {
  MOOD_BANDS,
  MOOD_FACTORS,
  clampMood,
  isNegativeRelationText,
  moodBandOf,
  moodFactorFor,
  moodValueOf,
  normalizeMoodConfig,
} from './lib/mood-config.mjs'
export {
  MOOD_BANDS,
  MOOD_FACTORS,
  clampMood,
  isNegativeRelationText,
  moodBandOf,
  moodFactorFor,
  moodValueOf,
  normalizeMoodConfig,
} from './lib/mood-config.mjs'
import { isPlainObject, merge, numberOr } from './lib/util.mjs'
import { createMoodRelations } from './lib/mood-relations.mjs'
import { createDelivery } from './lib/delivery.mjs'
import { createPromptContext } from './lib/prompt-context.mjs'
import { createProactiveRunner } from './lib/proactive-runner.mjs'
import { createPluginRuntime } from './lib/plugin-runtime.mjs'
import { createFocusTopic } from './lib/focus-topic.mjs'
import { createTurnRunner } from './lib/turn-runner.mjs'
import { createEventHandler } from './lib/event-handler.mjs'
import { createHandsGroupSpeak } from './lib/hands-group-speak.mjs'
import { createHandsHistory } from './lib/hands-history.mjs'
import { DatabaseSync } from 'node:sqlite'

// task-20：关系档案的纯函数 / 配置归一化 / 状态也从包入口可见
// （测试不必建桥就能验证四档边界、涨落、衰减与落盘）。
export {
  RELATION_INITIAL_SCORE,
  RELATION_MAX_ENTRIES,
  RELATION_RATES,
  RELATION_TIERS,
  RELATION_TIER_THRESHOLDS,
  RelationStore,
  normalizeRelationConfig,
  relationDecayScore,
  relationInitialScore,
  relationNudgeScore,
  relationTierOf,
}

// task-16 §A：切分纯函数放 lib/burst.mjs（可单测），这里再导出一份，
// 让"改了什么"能直接从包入口看见。
export {
  burstGapMs,
  normalizeBurstConfig,
  planBurstChunks,
  splitBurst,
  splitSentences,
} from './lib/burst.mjs'

// task-18 §1：群氛围的纯函数 / 配置归一化 / 薄状态也从这里可见——
// 测试可以**不建桥**就验证"确定性"，运维也能直接拿到画像形状。
export {
  GROUP_VIBE_DEFAULTS,
  GroupVibe,
  buildGroupVibeLine,
  normalizeGroupVibeConfig,
} from './lib/group-vibe.mjs'

// task-19：自动提炼的纯函数 / 配置归一化 / 薄状态也从这里可见（测试不建桥即可验证规则）。
export {
  AUTO_DISTILL_DEFAULTS,
  AutoDistiller,
  MAX_CONTENT_CHARS as DISTILL_MAX_CONTENT_CHARS,
  distillEpisode,
  distillEpisodes,
  extractEntity as extractDistillEntity,
  loadMemoryWriter,
  normalizeAutoDistillConfig,
  shouldDistill,
} from './lib/distill.mjs'

export const name = 'xiaocong-bridge'
export const inject = ['tools']

const TAG = '[xiaocong-bridge] '

/* ------------------------------------------------------------------ 配置 */

/**
 * 只读旁观名单归一化：只收"3–20 位数字"的群号，去重、去坏值（**永不抛错**）。
 *
 * 为什么不做"数字 → 字符串"之外的宽松处理：群号是 OneBot 的唯一标识，
 * 一份写错的名单（比如带 `#`、带群名）不该让桥把它当成"某个群"而误开旁观，
 * 也不该让整份配置失效 —— 丢掉坏项、只告警。
 *
 * @param {unknown} input 数组（或单个数字/字符串）
 * @returns {string[]}
 */
export function normalizeObserveGroups(input) {
  const list = Array.isArray(input) ? input : typeof input === 'string' || typeof input === 'number' ? [input] : []
  const out = []
  for (const item of list) {
    const key = String(item ?? '').trim()
    if (!/^\d{3,20}$/.test(key)) continue
    if (!out.includes(key)) out.push(key)
    if (out.length >= 200) break
  }
  return out
}

/**
 * 正向群白名单归一化：null/undefined → null（不限制）；
 * 其余按 3–20 位数字群号去重归一化（空数组 [] 表示空白名单，拦截所有群）。
 *
 * @param {unknown} input
 * @returns {string[] | null}
 */
export function normalizeAllowGroups(input) {
  if (input === null || input === undefined) return null
  return normalizeObserveGroups(input)
}

/**
 * 解析插件配置：补默认值、解析路径、归一化字段。
 * **永不抛错**（task-7：不能被一条坏配置拖垮 DSH 启动），问题放进 warnings。
 *
 * @param {object} input
 * @returns {{config: object, warnings: string[]}}
 */
export function resolveConfig(input = {}) {
  const merged = merge(DEFAULT_CONFIG, isPlainObject(input) ? input : {})
  const warnings = []

  const config = { ...merged }
  config.selfId = String(merged.selfId ?? '')
  config.ownerUins = (Array.isArray(merged.ownerUins) ? merged.ownerUins : []).map(String)
  config.botNames = (Array.isArray(merged.botNames) ? merged.botNames : []).map(String)
  config.onebotWsUrl = String(merged.onebotWsUrl || DEFAULT_CONFIG.onebotWsUrl)
  config.dshBaseUrl = String(merged.dshBaseUrl || DEFAULT_CONFIG.dshBaseUrl).replace(/\/+$/, '')
  config.agentPreset = String(merged.agentPreset ?? '')
  config.dshCwd = String(merged.dshCwd ?? '')
  config.quietMarker = String(merged.quietMarker ?? DEFAULT_CONFIG.quietMarker)
  config.fastLane = merge(DEFAULT_CONFIG.fastLane, isPlainObject(merged.fastLane) ? merged.fastLane : {})
  config.rateLimit = merge(DEFAULT_CONFIG.rateLimit, isPlainObject(merged.rateLimit) ? merged.rateLimit : {})
  config.focus = normalizeFocusConfig(merged.focus)
  // task-13：引用解析 + 旁听上下文（缺项补默认、坏值回落）
  config.contextInjection = normalizeContextConfig(merged.contextInjection)
  config.quoteInjection = normalizeQuoteConfig(merged.quoteInjection)
  // task-15：话题衰减（rng 可注入）/ 表达基线 / 每群氛围
  config.topicDecay = normalizeTopicConfig(merged.topicDecay)
  config.interestTopic = normalizeInterestTopicConfig(merged.interestTopic)
  if (isPlainObject(merged.interestTopic)) {
    if (merged.interestTopic.enabled !== undefined && typeof merged.interestTopic.enabled !== 'boolean') {
      warnings.push(`interestTopic.enabled 不是布尔值（${String(merged.interestTopic.enabled)}），按“关”处理`)
    }
    if (merged.interestTopic.groups !== undefined) {
      const rawList = Array.isArray(merged.interestTopic.groups) ? merged.interestTopic.groups : [merged.interestTopic.groups]
      const dropped = rawList.length - config.interestTopic.groups.length
      if (dropped > 0) warnings.push(`interestTopic.groups 有 ${dropped} 项不是「3–20 位数字群号」，已忽略`)
    }
  }
  // 注意：这几个段归一化时**只看用户输入**（`input.*`），不能喂 merge 过的对象——
  // 否则默认正文会被当成"甲方自定义"，`custom` 标记失真（task-16 §B 靠它决定要不要精简 `[表达]`）。
  config.expressionStyle = normalizeExpressionConfig(isPlainObject(input.expressionStyle) ? input.expressionStyle : {})
  // task-16：固定行为规范段 + 分条发送（都能一键关，坏值只告警）
  config.behaviorSpec = normalizeBehaviorSpec(isPlainObject(input.behaviorSpec) ? input.behaviorSpec : {})
  config.burst = normalizeBurstConfig(isPlainObject(input.burst) ? input.burst : merged.burst)
  config.groupPrompts = normalizeGroupPrompts(merged.groupPrompts)
  if (isPlainObject(merged.groupPrompts)) {
    const dropped = Object.keys(merged.groupPrompts).length - Object.keys(config.groupPrompts).length
    if (dropped > 0) warnings.push(`groupPrompts 有 ${dropped} 条不是「数字群号 → 一段话」，已忽略`)
  }
  // task-18：群氛围自动学习（§1）+ 经历层（§2）——都能一键关，坏值只告警、不拖垮启动
  config.groupVibe = normalizeGroupVibeConfig(merged.groupVibe)
  config.episodes = normalizeEpisodesConfig(merged.episodes)
  // task-19：自动提炼（episodes → memories）——同上，坏值只告警
  config.autoDistill = normalizeAutoDistillConfig(merged.autoDistill)
  // task-20：关系档案（关系分 → 真实 tier）+ 情绪状态文件（mood → 短语与概率）
  config.relations = normalizeRelationConfig(merged.relations)
  config.mood = normalizeMoodConfig(merged.mood)
  // 正向群白名单 + 连发合批防抖
  config.allowGroups = normalizeAllowGroups(merged.allowGroups)
  if (merged.allowGroups !== undefined && merged.allowGroups !== null) {
    const rawList = Array.isArray(merged.allowGroups) ? merged.allowGroups : [merged.allowGroups]
    const dropped = rawList.length - (config.allowGroups?.length ?? 0)
    if (dropped > 0) warnings.push(`allowGroups 有 ${dropped} 项不是「3–20 位数字群号」，已忽略`)
  }
  config.debounce = normalizeDebounceConfig(merged.debounce)
  // task-21：只读旁观名单（按群）+ 主动开话题（冷场时自己起一句）
  config.observeGroups = normalizeObserveGroups(merged.observeGroups)
  config.proactive = normalizeProactiveConfig(merged.proactive)
  if (merged.observeGroups !== undefined) {
    const rawList = Array.isArray(merged.observeGroups) ? merged.observeGroups : [merged.observeGroups]
    const dropped = rawList.length - config.observeGroups.length
    if (dropped > 0) warnings.push(`observeGroups 有 ${dropped} 项不是「3–20 位数字群号」，已忽略`)
  }
  config.memoryModulePath =
    typeof merged.memoryModulePath === 'string' && merged.memoryModulePath.trim()
      ? merged.memoryModulePath.trim()
      : DEFAULT_CONFIG.memoryModulePath
  config.memoryDbPath =
    typeof merged.memoryDbPath === 'string' && merged.memoryDbPath.trim()
      ? merged.memoryDbPath.trim()
      : DEFAULT_CONFIG.memoryDbPath
  for (const key of ['groupVibe', 'episodes', 'autoDistill', 'relations', 'mood', 'proactive']) {
    const raw = merged[key]
    if (isPlainObject(raw) && raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
      warnings.push(`${key}.enabled 不是布尔值（${String(raw.enabled)}），按“开”处理`)
    }
  }
  if (isPlainObject(merged.groupVibe)) {
    const droppedVibe = Object.keys(merged.groupVibe).length - Object.keys(config.groupVibe).length
    if (droppedVibe > 0) warnings.push(`groupVibe 有 ${droppedVibe} 个没认出来的键，已忽略`)
  }

  if (isPlainObject(merged.focus)) {
    const rawQuota = merged.focus.quotaByTier
    if (isPlainObject(rawQuota) && Object.prototype.hasOwnProperty.call(rawQuota, 'owner')) {
      warnings.push('focus.quotaByTier.owner 会被忽略：主人线程额度固定不限（由状态机内部处理）')
    }
    if (merged.focus.enabled !== undefined && typeof merged.focus.enabled !== 'boolean') {
      warnings.push(`focus.enabled 不是布尔值（${String(merged.focus.enabled)}），按“开”处理`)
    }
    if (merged.focus.relevanceGate !== undefined && typeof merged.focus.relevanceGate !== 'boolean') {
      warnings.push(`focus.relevanceGate 不是布尔值（${String(merged.focus.relevanceGate)}），按“开”处理`)
    }
  }

  // task-13：注入开关写错类型不拖垮启动，只告警（和 focus 的处理保持一致）
  for (const key of ['contextInjection', 'quoteInjection']) {
    const raw = merged[key]
    if (isPlainObject(raw) && raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
      warnings.push(`${key}.enabled 不是布尔值（${String(raw.enabled)}），按“开”处理`)
    }
  }

  // task-16：行为规范段 / 分条发送的类型告警（坏配置不许拖垮启动）
  if (isPlainObject(merged.behaviorSpec) && merged.behaviorSpec.enabled !== undefined && typeof merged.behaviorSpec.enabled !== 'boolean') {
    warnings.push(`behaviorSpec.enabled 不是布尔值（${String(merged.behaviorSpec.enabled)}），按“开”处理`)
  }
  if (config.behaviorSpec.custom && config.behaviorSpec.chars > 900) {
    // 不截断（甲方改字是她的自由），但这段每轮都进 prompt，太长会挤掉上下文
    warnings.push(`behaviorSpec.text 有 ${config.behaviorSpec.chars} 字（建议 ≤900 字，每轮都会进 prompt）`)
  }
  if (isPlainObject(merged.burst) && merged.burst.enabled !== undefined && typeof merged.burst.enabled !== 'boolean') {
    warnings.push(`burst.enabled 不是布尔值（${String(merged.burst.enabled)}），按“开”处理`)
  }

  config.bufferSize = Math.max(1, numberOr(config.bufferSize, 1000))
  config.dedupeWindowMs = Math.max(0, numberOr(config.dedupeWindowMs, 600_000))
  config.messageCacheMax = Math.max(1, Math.round(numberOr(config.messageCacheMax, DEFAULT_CONFIG.messageCacheMax)))
  config.maxReplyChars = Math.max(100, numberOr(config.maxReplyChars, 1800))
  config.dshTimeoutMs = Math.max(1000, numberOr(config.dshTimeoutMs, 120_000))
  config.dshPollMs = Math.max(10, numberOr(config.dshPollMs, 700))
  config.dshRpcTimeoutMs = Math.max(1000, numberOr(config.dshRpcTimeoutMs, 30_000))
  config.reconnectIntervalMs = Math.max(50, numberOr(config.reconnectIntervalMs, 5000))
  config.fastLane.maxRestChars = Math.max(0, numberOr(config.fastLane.maxRestChars, 6))
  config.fastLane.perPersonWindowMin = Math.max(1, numberOr(config.fastLane.perPersonWindowMin, 5))
  config.fastLane.perPersonWindowCap = Math.max(1, numberOr(config.fastLane.perPersonWindowCap, 2))
  config.fastLane.perGroupHourCap = Math.max(1, numberOr(config.fastLane.perGroupHourCap, 5))
  config.fastLane.escalateWindowMin = Math.max(0, numberOr(config.fastLane.escalateWindowMin, 5))
  config.fastLane.blockPolicy = config.fastLane.blockPolicy === 'llm' ? 'llm' : 'silent'
  config.rateLimit.perMinute = Math.max(1, numberOr(config.rateLimit.perMinute, 6))
  config.rateLimit.perHour = Math.max(1, numberOr(config.rateLimit.perHour, 20))
  config.rateLimit.ownerPerMinute = Math.max(1, numberOr(config.rateLimit.ownerPerMinute, 4))
  config.rateLimit.ownerUnlimited = config.rateLimit.ownerUnlimited !== false
  // task-14 §D：待回队列（超配额不再无声无息）
  config.rateLimit.queueMs = Math.max(
    0,
    numberOr(config.rateLimit.queueMs, DEFAULT_CONFIG.rateLimit.queueMs),
  )
  config.rateLimit.queueMax = Math.max(
    1,
    Math.round(numberOr(config.rateLimit.queueMax, DEFAULT_CONFIG.rateLimit.queueMax)),
  )
  config.rateLimit.globalQueueMax = Math.max(
    1,
    Math.round(numberOr(config.rateLimit.globalQueueMax, DEFAULT_CONFIG.rateLimit.globalQueueMax)),
  )
  config.fastLane.enabled = config.fastLane.enabled !== false

  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  config.dataDir = merged.dataDir ? path.resolve(String(merged.dataDir)) : path.join(home, 'xiaocong-bridge')
  const underDataDir = (value, fallbackName) => {
    if (typeof value === 'string' && value.trim()) {
      return path.isAbsolute(value) ? value : path.resolve(config.dataDir, value)
    }
    return path.join(config.dataDir, fallbackName)
  }
  config.sessionMapPath = underDataDir(merged.sessionMapPath, 'sessions.json')
  config.auditPath = underDataDir(merged.auditPath, 'audit.jsonl')
  config.decisionsPath = underDataDir(merged.decisionsPath, 'decisions.jsonl')
  // task-18 §1：群氛围画像落盘（默认 dataDir/group-vibe.json；绝对路径原样尊重，测试用临时目录）
  config.groupVibePath = underDataDir(merged.groupVibePath, 'group-vibe.json')
  // task-19：自动提炼水位文件（默认 dataDir/distill-state.json）
  config.distillStatePath = underDataDir(merged.distillStatePath, 'distill-state.json')
  // task-20：关系档案落盘（默认 dataDir/relations.json；绝对路径原样尊重，测试用临时目录）
  config.relationsPath = underDataDir(config.relations.filePath, 'relations.json')
  // task-21 §B：主动开话题的每日计数（默认 dataDir/proactive.json）
  config.proactivePath = underDataDir(merged.proactivePath, 'proactive.json')
  // 独立热加载配置文件（默认 dataDir/runtime-config.json）
  const rawRuntimeCfg = isPlainObject(merged.runtimeConfig) ? merged.runtimeConfig : {}
  config.runtimeConfig = {
    enabled: rawRuntimeCfg.enabled !== false,
    pollIntervalMs: Math.max(0, Math.round(numberOr(rawRuntimeCfg.pollIntervalMs, DEFAULT_CONFIG.runtimeConfig.pollIntervalMs))),
    path: underDataDir(rawRuntimeCfg.path, 'runtime-config.json'),
  }

  if (!config.selfId) warnings.push('selfId 为空：@她 与私聊识别都会失效（插件继续启动）')
  if (config.ownerUins.length === 0) warnings.push('ownerUins 为空：所有人都会按陌生人处理')
  if (config.botNames.length === 0) warnings.push('botNames 为空：叫名字不会唤醒（@ 仍可）')
  if (!config.onebotWsUrl.startsWith('ws')) warnings.push(`onebotWsUrl 看起来不是 ws 地址: ${config.onebotWsUrl}`)
  if (!/^https?:\/\//.test(config.dshBaseUrl)) warnings.push(`dshBaseUrl 看起来不是 http 地址: ${config.dshBaseUrl}`)

  return { config, warnings }
}

/* ------------------------------------------------------------------ 小工具 */

/** OneBot 的 id 用数字更稳；超出安全整数就保留字符串。 */
export function toOneBotId(value) {
  const text = String(value ?? '')
  if (!/^\d+$/.test(text)) return text
  const number = Number(text)
  return Number.isSafeInteger(number) ? number : text
}

/**
 * 发送一律用**消息段数组**，不用裸字符串：
 * 这样模型输出里的 [CQ:...] 不会被 OneBot 当成控制码执行（E11 原样搬）。
 */
export function textSegments(text) {
  return [{ type: 'text', data: { text: String(text) } }]
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/* ------------------------------------------------------------------ 桥本体 */

/**
 * 消息处理链。与 E11 的 createBridge 同形，只换/加了三处：
 *   + 唤醒后先过快车道（lane.decide → 本地短语）；
 *   + dsh.turn 用 lib/dsh-turn 的 DshTurnClient（真 DSH 的三个 RPC，而不是垫片契约）；
 *   + audit/decisions 每条消息都写（每条 audit 带 flagged）。
 *
 * @param {{
 *   config: object,
 *   transport: {call: (action: string, params: object) => Promise<any>},
 *   dsh: {turn: (payload: object) => Promise<{reply?: string}>},
 *   sessionMap?: SessionMap,
 *   audit?: {append: (record: object) => Promise<any>},
 *   decisions?: {append: (record: object) => Promise<any>},
 *   fastLane?: FastLane,
 *   focus?: FocusWindows,
 *   clock?: () => number,
 *   logger?: (...args: any[]) => void,
 *   onError?: (message: string) => void,
 * }} options
 */
export function createBridge(options) {
  const {
    config,
    dsh,
    transport,
    audit = { append: async () => {} },
    decisions = { append: async () => {} },
    clock = Date.now,
    logger = () => {},
    onError = () => {},
    // task-14 §D：定时器可注入（测试用假定时器，不必真等 60 秒）
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    // task-21 §B：主动开话题的周期检查用 interval（测试注入假间隔，手动驱动 tick）
    setIntervalTimer = setInterval,
    clearIntervalTimer = clearInterval,
    // task-16 §A：条间间隔也可注入（测试用"记录 sleep 毫秒数"的假延时，不真等）
    delay: sleep = delay,
  } = options

  if (!config) throw new Error('createBridge 缺少 config')
  if (!dsh || typeof dsh.turn !== 'function') throw new Error('createBridge 缺少 dsh.turn')
  if (!transport || typeof transport.call !== 'function') throw new Error('createBridge 缺少 transport.call')

  const sessionMap = options.sessionMap ?? new SessionMap({ now: clock, logger })
  const deduper = new MessageDeduper({ ttlMs: config.dedupeWindowMs, now: clock })
  const buffer = new RingBuffer(config.bufferSize)
  const replies = new BotMessageIndex(config.botMessageIndexMax ?? 500)
  const quota = new ReplyQuota({ ...(config.rateLimit ?? {}), now: clock })
  // config.ownerUnlimited 与 rateLimit.ownerUnlimited 任一为 false 都不豁免（顶层键优先）
  if (config.ownerUnlimited === false) config.rateLimit.ownerUnlimited = false
  const lane =
    options.fastLane ??
    new FastLane({
      ...(config.fastLane ?? {}),
      now: clock,
      logger,
    })

  // 超配额待回队列（task-14 §D）：每会话 ≤queueMax、全局 ≤globalQueueMax，queueMs 后补发一次。
  const retryQueue =
    options.retryQueue ??
    new QuotaRetryQueue({
      queueMs: config.rateLimit?.queueMs ?? 60_000,
      ttlGraceMs: config.rateLimit?.ttlGraceMs ?? 60_000,
      perSessionMax: config.rateLimit?.queueMax ?? 3,
      globalMax: config.rateLimit?.globalQueueMax ?? 20,
      now: clock,
      setTimer,
      clearTimer,
      logger,
    })

  // 未发出回复提示（防止“大模型以为自己回了，其实因限流/发送失败没发出去”）：
  // 会话键 -> [{ at, reason }]，下轮发给 DSH 时一次性注入并消费，最多保留 10 分钟 / 3 条。
  const UNSENT_NOTICE_TTL_MS = 10 * 60_000
  const unsentNotices = new Map()

  function noteUnsentReply(key, reason = 'delivery_failed') {
    const k = String(key ?? '').trim()
    if (!k) return
    const now = clock()
    const list = (unsentNotices.get(k) ?? []).filter((item) => now - item.at <= UNSENT_NOTICE_TTL_MS)
    list.push({ at: now, reason: String(reason || 'delivery_failed') })
    while (list.length > 3) list.shift()
    unsentNotices.set(k, list)
  }

  function consumeUnsentNotices(key) {
    const k = String(key ?? '').trim()
    if (!k) return []
    const now = clock()
    const list = (unsentNotices.get(k) ?? []).filter((item) => now - item.at <= UNSENT_NOTICE_TTL_MS)
    unsentNotices.delete(k)
    return list
  }

  // 专注窗口：状态机只认调用方传的 now；这里统一用桥的 clock（测试可注入）。
  const focusConfig = normalizeFocusConfig(config.focus)
  const focus =
    options.focus ??
    new FocusWindows({
      maxConcurrent: focusConfig.maxConcurrent,
      warnTtlMs: Math.round(focusConfig.warnTtlMin * 60_000),
      nightFactor: focusConfig.nightFactor,
      suspendRecoverMs: Math.round(focusConfig.suspendRecoverMin * 60_000),
      resumeRecoverMs: Math.round(focusConfig.resumeRecoverMin * 60_000),
      quotaByTier: focusTierPatches(focusConfig.quotaByTier),
      ownerUins: config.ownerUins ?? [],
      clock,
      logger,
    })

  const stats = {
    events: 0,
    ignored: 0,
    self: 0,
    duplicates: 0,
    listened: 0,
    woken: 0,
    fastReplies: 0,
    dshCalls: 0,
    dshErrors: 0,
    silent: 0,
    sent: 0,
    errors: 0,
    // 专注窗口
    focusOpen: 0,
    focusConsumed: 0,
    focusCloses: 0,
    // 接话门（task-10）：窗口内被判"不相关"、只旁听没进 LLM 的条数
    focusRelevanceListened: 0,
    // 引用 + 旁听注入（task-13）
    contextInjected: 0, // 有多少次 LLM 回合真的带了旁听背景
    quoteResolved: 0, // 引用命中缓存
    quoteUnresolved: 0, // 引用了但缓存里没有（老实说"内容不可见"）
    injectionSanitized: 0, // 注入源文本里发现伪造标记、已转义的次数
    // task-14
    scrubbedSentences: 0, // 出口清洗删掉的句子数
    scrubbedTurns: 0, // 因为"整条都是内部话"而这一轮不说的次数
    quotaQueued: 0, // 超配额挂进待回队列的条数
    quotaDropped: 0, // 待回队列丢弃的条数（队列满 / 60s 内配额仍不够 / 超时）
    quotaRetried: 0, // 补发成功的条数
    // task-15 话题衰减
    topicContinued: 0, // 话题内抽签中了的次数（高概率接话）
    topicDecayed: 0, // 话题内抽签没中 → 关话题 + 冷却
    coldStartHit: 0, // 冷启动 5% 抽中（主动搭话）
    coldStartMiss: 0, // 冷启动没中（只旁听，不进冷却）
    topicCooldownListened: 0, // 冷却中只旁听的条数
    // 阶段 2：动态兴趣提权
    interestTopicHit: 0,
    interestTopicMiss: 0,
    interestTopicCooling: 0,
    groupAmbienceInjected: 0, // 每群氛围真的拼进 prompt 的次数
    groupAmbienceSanitized: 0, // 群氛围文本里发现伪造标记、已转义
    // task-18 §1：群氛围自动学习（自动生成的那段真的拼进 prompt 的次数）
    groupVibeInjected: 0,
    expressionInjected: 0, // 表达基线真的拼进 prompt 的次数
    // task-16
    behaviorInjected: 0, // 固定行为规范段真的拼进 prompt 的次数
    burstTurns: 0, // 有多少轮被切成了多条（"像人一样分条"真的发生了）
    burstPieces: 0, // 一共发出多少条（含单条；= 实际 send_*_msg 次数）
    burstGapMs: 0, // 条间真实等待的总毫秒数（运维看节奏用）
    // 正向群白名单拦截条数
    groupBlocked: 0,
    // task-21 §A：只读旁观（命中名单的群里，被 @ 也不回）
    observed: 0, // 被旁观模式"收下"的消息条数（进旁听缓冲、不调 DSH）
    // task-21 §B：主动开话题
    proactiveChecks: 0, // 检查轮数（每轮扫一遍有动态的群）
    proactiveSent: 0, // 真的主动发出一句的次数
    proactiveSkipped: 0, // 判据不满足 / 清洗后为空 / 被发言闸挡住，没发出去的次数
  }

  // 引用解析 + 旁听上下文（task-13）：两块能力共用这一份消息缓存。
  const messageCache = new MessageCache(config.messageCacheMax)
  const contextConfig = normalizeContextConfig(config.contextInjection)
  const quoteConfig = normalizeQuoteConfig(config.quoteInjection)
  // task-15：表达基线 / 每群氛围 / 话题衰减
  const expressionSource = normalizeExpressionConfig(config.expressionStyle)
  // task-16：固定行为规范段（每轮都进 prompt）+ 分条发送（切分/间隔都可配、可注入 rng）
  const behaviorConfig = normalizeBehaviorSpec(config.behaviorSpec)
  const burstConfig = normalizeBurstConfig(config.burst)
  // task-16 §B：行为规范段开启且 `[表达]` 没被甲方改过 → `[表达]` 精简成 2 行（不重复说同一件事）。
  // 甲方自己改过 expressionStyle.text 就尊重她的原文，一个字都不动。
  const expressionConfig =
    behaviorConfig.enabled && !expressionSource.custom
      ? { ...expressionSource, text: EXPRESSION_BASELINE_SLIM }
      : expressionSource
  const topicConfig = normalizeTopicConfig(config.topicDecay)
  const groupPromptMap = normalizeGroupPrompts(config.groupPrompts)
  // task-18 §1：群氛围自动学习（手动 groupPrompts 配了的群仍用手动的）
  const groupVibeConfig = normalizeGroupVibeConfig(config.groupVibe)
  const groupVibe =
    options.groupVibe ??
    new GroupVibe({
      config: groupVibeConfig,
      filePath: config.groupVibePath || path.join(String(config.dataDir ?? ''), 'group-vibe.json'),
      logger,
      clock,
    })
  // 读回上次的画像：异步、不阻塞（失败只是"从头学"，绝不影响回复）
  Promise.resolve()
    .then(() => groupVibe.load?.())
    .catch((error) => logger(`group-vibe 画像读取失败（从空画像开始）: ${error?.message ?? error}`))
  // task-18 §2：经历层（每轮 LLM 回合写 2 行）。**不在这里开库**：
  // 第一次真要写的时候才 open()，免得插件启动/测试去碰生产 memory.db。
  const episodesConfig = normalizeEpisodesConfig(config.episodes)
  const episodeStore =
    options.episodeStore ??
    new EpisodeStore({
      dbPath: config.memoryDbPath || DEFAULT_CONFIG.memoryDbPath,
      config: episodesConfig,
      logger,
      clock,
    })
  // task-19：自动提炼（episodes → memories）。和经历层一样**不在建桥时开库**：
  //   只有真要提炼时才只读打开一次；加载 memoryWrite 也懒加载。
  const autoDistillConfig = normalizeAutoDistillConfig(config.autoDistill)
  const distiller =
    options.distiller ??
    new AutoDistiller({
      dbPath: config.memoryDbPath || DEFAULT_CONFIG.memoryDbPath,
      statePath: config.distillStatePath || path.join(String(config.dataDir ?? ''), 'distill-state.json'),
      memoryModulePath: config.memoryModulePath || DEFAULT_CONFIG.memoryModulePath,
      config: autoDistillConfig,
      // 测试可注入 writer（传一个假函数，绝不碰生产 memory.db）
      memoryWriter: typeof options.memoryWriter === 'function' ? options.memoryWriter : null,
      logger,
      clock,
    })
  // ── task-20：关系档案（关系分 → 真实档位） ────────────────────────────────
  // 与 groupVibe 同一套路：薄状态 + 落盘，读盘异步（失败只是"从头记"，不影响回复）。
  // `enabled:false` 时**完全不建/不读/不写**，专注窗口回到 `tier:'auto'`（= task-9 行为）。
  const relationsConfig = normalizeRelationConfig(config.relations)
  const relationStore =
    options.relationStore ??
    new RelationStore({
      filePath: config.relationsPath || path.join(String(config.dataDir ?? ''), 'relations.json'),
      maxEntries: relationsConfig.maxEntries,
      ownerUins: config.ownerUins ?? [],
      enabled: relationsConfig.enabled,
      now: clock,
      logger,
    })
  if (relationsConfig.enabled) {
    Promise.resolve()
      .then(() => relationStore.load?.())
      .catch((error) => logger(`[relation] 档案读取失败（从空表开始）: ${error?.message ?? error}`))
  }
  /** 每轮读一次的情绪快照（`qq_bridge_status` 也读它）。 */
  const moodConfig = normalizeMoodConfig(config.mood)
  const lifeClient =
    options.lifeClient ??
    new LifeClient({
      baseUrl: moodConfig.enabled ? moodConfig.lifeUrl : '',
      fetchImpl: options.fetchImpl,
      clock,
      onError: (msg) => logger(`[life-client] 上报情绪事件失败（已忽略）: ${msg}`),
    })

  // 正向群白名单（null 表示不限制；非 null 则只允许白名单群发言与主动开话题，私聊不受影响）
  let allowGroups = normalizeAllowGroups(config.allowGroups)
  let allowRule = allowGroups === null ? null : new Set(allowGroups)
  // 连发合批防抖（默认 enabled=false）
  const debounceConfig = normalizeDebounceConfig(config.debounce)
  const debouncer =
    options.debouncer ??
    new MessageDebouncer({
      ...debounceConfig,
      selfId: config.selfId,
      isBotMessage: (id) => replies.has(String(id)),
      now: clock,
    })

  // ── task-21 §A：只读旁观（按群，支持 runtime-config.json 与主人私聊指令热更新）─────
  let observeGroups = normalizeObserveGroups(config.observeGroups)
  let observeRule = new Set(observeGroups)

  // ── task-21 §B：主动开话题（冷场时自己起一句）───────────────────────────────
  // 活跃度（每组 24h）、每日计数（落盘）都是薄状态：判不判由纯函数 `shouldStartProactive` 决定。
  // `enabled:false` 时不建定时器、不读计数文件、不产生任何主动回合（行为等同改造前）。
  const proactiveConfig = normalizeProactiveConfig(config.proactive)
  const proactiveLedger =
    options.proactiveLedger ??
    new ProactiveLedger({
      filePath: config.proactivePath || path.join(String(config.dataDir ?? ''), 'proactive.json'),
      clock,
      logger,
    })
  const activity = options.groupActivity ?? new GroupActivity({ clock })

  const {
    maybeDecayRelations,
    readMood,
    moodNow,
    moodNowAsync,
    relationTierFor,
    fastRelationshipFor,
    noteSelfReply,
    noteRelationSignals,
  } = createMoodRelations({ relationsConfig, relationStore, moodConfig, lifeClient, clock, logger, onError })
  const {
    ensureProactiveLedgerLoaded,
    startProactiveTimer,
    stopProactiveTimer,
    clearTimerSilent: clearProactiveTimerSilent,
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
  } = createProactiveRunner({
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
    getObserveRule: () => observeRule,
    getAllowRule: () => allowRule,
    selfDisplayName: () => selfDisplayName(),
    sceneLineFor: (envelope) => sceneLineFor(envelope),
    safeAppend: (sink, record) => safeAppend(sink, record),
    sendChunks: (envelope, chunks, opts) => sendChunks(envelope, chunks, opts),
  })
  // 5 分钟定时器（unref：不许拖住进程退出；stop() 里清掉）
  let distillTimer = null
  if (autoDistillConfig.enabled) {
    try {
      distillTimer = setTimer(() => {
        Promise.resolve()
          .then(() => distiller.checkAndRun())
          .then((result) => {
            if (result?.ran) {
              logger(
                `[distill] ${JSON.stringify({
                  trigger: result.trigger,
                  scanned: result.scanned,
                  produced: result.produced,
                  written: result.written,
                  deduped: result.deduped,
                  skipped: result.skipped,
                  failed: result.failed,
                })}`,
              )
            }
          })
          .catch((error) => logger(`[distill] 定时提炼失败（已吞掉）: ${error?.message ?? error}`))
      }, 5 * 60_000)
      distillTimer?.unref?.()
    } catch (error) {
      distillTimer = null
      logger(`[distill] 定时器创建失败（自动提炼只在每轮后触发）: ${error?.message ?? error}`)
    }
  }
  /** 每轮 episode 写完之后调一次：跑不跑由水位判定，失败绝不影响回复。 */
  async function maybeAutoDistill() {
    if (!autoDistillConfig.enabled) return null
    try {
      const result = await distiller.checkAndRun()
      if (result?.ran) {
        // decisions 里不插行（那条链按消息 id 对齐），日志里留一行可对账的
        logger(
          `[distill] ${JSON.stringify({
            trigger: result.trigger,
            scanned: result.scanned,
            produced: result.produced,
            written: result.written,
            deduped: result.deduped,
            skipped: result.skipped,
            failed: result.failed,
          })}`,
        )
      }
      return result
    } catch (error) {
      logger(`[distill] 提炼失败（已吞掉，不影响回复）: ${error?.message ?? error}`)
      return null
    }
  }
  /**
   * 抽签器：**可注入**（测试要可复现）。优先级：
   *   1. createBridge 的 options.rng
   *   2. config.topicDecay.rng（能一路从 apply() 配进来）
   *   3. Math.random
   * 坏值（NaN/非数字/不在 [0,1)）一律当"没抽中"，绝不把 1.5 当必回。
   */
  const rng =
    typeof options.rng === 'function'
      ? options.rng
      : typeof topicConfig.rng === 'function'
        ? topicConfig.rng
        : Math.random
  const topicWindows =
    options.topic ??
    new TopicWindows({
      ...topicConfig,
      rng: undefined,
      now: clock,
      // 与接话门共用同一套分词，口径一致（不改 lib/identity.mjs，只传函数进来）
      tokenize: tokenizeFocusText,
      logger,
    })
  /** 哪些 envelope 是"显式唤醒后的那条"（真发出去时用它把话题刷新成 turn=0）。 */
  const explicitWakeEnvelopes = new WeakSet()
  const interestConfig = normalizeInterestTopicConfig(config.interestTopic)
  let interestGroupSet = new Set(interestConfig.groups)
  const interestCooldowns = options.interestCooldowns ?? new InterestCooldowns({ now: clock })
  const interestTopicEnvelopes = new WeakSet()
  const interestTopicMatches = new WeakMap()
  const unsolicitedGroupEnvelopes = new WeakSet()

  // ── 独立 JSON 热加载（runtime-config.json）+ 主人私聊指令 ─────────────────
  const ownerUinSet = new Set((config.ownerUins ?? []).map((u) => String(u).trim()).filter(Boolean))
  function applyRuntimeSnapshot(next, _prev, source) {
    allowGroups = next.allowGroups === null ? null : [...next.allowGroups]
    allowRule = allowGroups === null ? null : new Set(allowGroups)
    observeGroups = [...next.observeGroups]
    observeRule = new Set(observeGroups)
    interestConfig.groups = [...next.interestTopicGroups]
    interestGroupSet = new Set(next.interestTopicGroups)
    const nextProactive = Boolean(next.proactiveEnabled)
    if (nextProactive !== Boolean(proactiveConfig.enabled)) {
      proactiveConfig.enabled = nextProactive
      if (nextProactive) {
        startProactiveTimer()
      } else {
        stopProactiveTimer()
      }
    }
    if (source !== 'init') {
      logger(
        `[runtime-config] 热重载生效 (source=${source}, ` +
          `allowGroups=${allowGroups === null ? 'null' : `[${allowGroups.join(',')}]`}, ` +
          `observeGroups=[${observeGroups.join(',')}], ` +
          `interestGroups=[${interestConfig.groups.join(',')}], ` +
          `proactive=${proactiveConfig.enabled ? 'on' : 'off'})`,
      )
    }
  }
  const runtimeCfgOpts = config.runtimeConfig && typeof config.runtimeConfig === 'object' ? config.runtimeConfig : {}
  const runtimeCfgEnabled = runtimeCfgOpts.enabled !== false
  const runtimeCfgPath = runtimeCfgEnabled && typeof runtimeCfgOpts.path === 'string' ? runtimeCfgOpts.path.trim() : ''
  const runtimeCfgPollMs = Number.isFinite(runtimeCfgOpts.pollIntervalMs) ? runtimeCfgOpts.pollIntervalMs : 5000
  const runtimeConfigStore = new RuntimeConfigStore({
    filePath: runtimeCfgPath,
    baseline: {
      allowGroups,
      observeGroups,
      interestTopicGroups: [...interestConfig.groups],
      proactiveEnabled: Boolean(proactiveConfig.enabled),
    },
    pollIntervalMs: runtimeCfgPollMs,
    logger,
    onChange: applyRuntimeSnapshot,
  })
  runtimeConfigStore.loadSync({ force: true, source: 'init' })
  if (!options.disableRuntimeConfigPoll) {
    runtimeConfigStore.startPolling()
  }

  const recentImageByConv = new Map()
  const recentVideoByConv = new Map()
  let digestsMod = null
  try {
    const memModPath = String(config.memoryModulePath || '')
    if (memModPath) {
      const digestsPath = path.join(path.dirname(memModPath), 'digests.js')
      digestsMod = _requireFromBridge(digestsPath); logger(`[digests] 模块已加载: ${digestsPath}`)
    }
  } catch (err) {
    logger(`[digests] 模块加载跳过: ${err?.message ?? err}`)
  }
  const pendingWarmBridgeByConv = new Map()
  const warmBridgedConvs = new Set()
  const CONTEXT_ROLLOVER_TOKENS = Number(process.env.XIAOCONG_ROLLOVER_TOKENS ?? 32000)
  const CONTEXT_ROLLOVER_TURNS = Number(process.env.XIAOCONG_ROLLOVER_TURNS ?? 24)
  const RECALL_MAX_CHARS = Number(process.env.XIAOCONG_RECALL_MAX_CHARS ?? 2200)

  const {
    selfDisplayName,
    refreshLoginNickname,
    selfNames,
    flushMessageCacheNow,
    rememberMessage,
    resolveForwardText,
    resolveQuotedMessage,
    quoteEntryFor,
    quoteEntryCache,
    quoteFor,
    contextLinesFor,
    contextBlockFor,
    groupProfileCache,
    groupProfileFor,
    sceneLineFor,
    buildPromptText,
  } = createPromptContext({
    config,
    transport,
    clock,
    logger,
    stats,
    messageCache,
    recentImageByConv,
    recentVideoByConv,
    contextConfig,
    quoteConfig,
    behaviorConfig,
    expressionConfig,
    groupPromptMap,
    groupVibeConfig,
    groupVibe,
    moodConfig,
    lifeClient,
    retryQueue,
    getDigestsMod: () => digestsMod,
    pendingWarmBridgeByConv,
    warmBridgedConvs,
    interestTopicEnvelopes,
    interestTopicMatches,
    unsolicitedGroupEnvelopes,
    toOneBotId,
    consumeUnsentNotices: (key) => consumeUnsentNotices(key),
    recallMaxChars: RECALL_MAX_CHARS,
  })

  const { enqueue, safeAppend, isQuotaReason, queueForRetry, recordRetryDecision, flushRetryQueue, sendChunks } =
    createDelivery({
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
      rememberMessage: (entry) => rememberMessage(entry),
      selfDisplayName: () => selfDisplayName(),
      noteUnsentReply: (key, reason) => noteUnsentReply(key, reason),
      noteFocusSent: (env) => noteFocusSent(env),
      noteTopicSent: (env, text) => noteTopicSent(env, text),
      noteSelfReply: (env) => noteSelfReply(env),
      noteGroupMessage: (env, opts) => noteGroupMessage(env, opts),
    })

  const {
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
  } = createFocusTopic({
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
    sendChunks: (envelope, chunks, opts) => sendChunks(envelope, chunks, opts),
    relationTierFor: (envelope) => relationTierFor(envelope),
    moodNow: () => moodNow(),
  })
  const {
    getActiveTurnContext,
    runFastLane,
    runLlmTurnOnce,
    maybeRolloverContext,
    runLlmTurn,
    recordEpisodeTurn,
    runWoken,
    auditRecord,
    topicField,
    decisionRecord,
  } = createTurnRunner({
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
    getDigestsMod: () => digestsMod,
    getHands3d: () => hands3d,
    selfDisplayName: () => selfDisplayName(),
    fastRelationshipFor: (envelope) => fastRelationshipFor(envelope),
    relationTierFor: (envelope) => relationTierFor(envelope),
    moodNow: () => moodNow(),
    resolveQuotedMessage: (id) => resolveQuotedMessage(id),
    resolveForwardText: (envelope) => resolveForwardText(envelope),
    quoteEntryFor: (envelope) => quoteEntryFor(envelope),
    quoteFor: (envelope) => quoteFor(envelope),
    buildPromptText: (envelope, extra) => buildPromptText(envelope, extra),
    sendChunks: (envelope, chunks, opts) => sendChunks(envelope, chunks, opts),
    queueForRetry: (envelope, text, base) => queueForRetry(envelope, text, base),
    isQuotaReason: (reason) => isQuotaReason(reason),
    noteUnsentReply: (key, reason) => noteUnsentReply(key, reason),
    noteFocusSent: (envelope) => noteFocusSent(envelope),
    noteFocusTouch: (envelope) => noteFocusTouch(envelope),
    beginFocusTurn: (envelope, wake) => beginFocusTurn(envelope, wake),
    maybeAutoDistill: () => maybeAutoDistill(),
  })


  const { isGroupBlocked, handleEvent } = createEventHandler({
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
    getAllowRule: () => allowRule,
    getInterestGroupSet: () => interestGroupSet,
    refreshLoginNickname: () => refreshLoginNickname(),
    selfNames: () => selfNames(),
    selfDisplayName: () => selfDisplayName(),
    rememberMessage: (entry) => rememberMessage(entry),
    quoteFor: (env) => quoteFor(env),
    noteGroupMessage: (env, opts) => noteGroupMessage(env, opts),
    observeModeOn: (env) => observeModeOn(env),
    enqueue: (key, task) => enqueue(key, task),
    sendChunks: (env, chunks, opts) => sendChunks(env, chunks, opts),
    moodNowAsync: () => moodNowAsync(),
    maybeDecayRelations: (now) => maybeDecayRelations(now),
    focusGateFor: (env, wake) => focusGateFor(env, wake),
    noteRelationSignals: (env, gate) => noteRelationSignals(env, gate),
    relevanceFor: (env) => relevanceFor(env),
    topicGateFor: (env, mood, match) => topicGateFor(env, mood, match),
    rememberFocusTurn: (env) => rememberFocusTurn(env),
    noteFocusTouch: (env) => noteFocusTouch(env),
    logObserve: (env) => logObserve(env),
    recordObservedTurn: (env, wake) => recordObservedTurn(env, wake),
    runWoken: (env, wake, mood) => runWoken(env, wake, mood),
    buildFocusField: (env, res) => buildFocusField(env, res),
    safeAppend: (sink, rec) => safeAppend(sink, rec),
    auditRecord: (env, res) => auditRecord(env, res),
    decisionRecord: (env, res) => decisionRecord(env, res),
  })

  const hands3a = createHands3A({
    transport,
    dataDir: config.dataDir || '',
    getAllowedGroups: () => allowGroups,
    getObserveGroups: () => observeGroups,
    getOwnerUins: () => config.ownerUins || [],
    getRecentImages: (convKey) => recentImageByConv.get(convKey)?.images || [],
    getActiveContext: () => getActiveTurnContext(),
    getCachedMessage: (mid) => messageCache.get(String(mid)),
    logger,
    clock,
  })

  // 独处主动私聊主人（owner-outreach）：只管"能不能"（只发主人、清洗内部话、速率硬顶），
  // "要不要找他聊、聊什么、分几条"完全由她自己决定，绝不定时打卡。
  const ownerOutreachConfig = normalizeOwnerOutreachConfig(config.ownerOutreach)
  const ownerOutreachLedger = new OwnerOutreachLedger({
    filePath: config.dataDir ? path.join(String(config.dataDir), 'owner-outreach.json') : '',
    clock,
    logger,
  })
  const ownerOutreach = createOwnerOutreach({
    config: ownerOutreachConfig,
    ledger: ownerOutreachLedger,
    getOwnerUin: () => String((config.ownerUins ?? [])[0] ?? '').trim(),
    scrubText: (text) => scrubInternalDetailed(text),
    sendPrivateChunks: async (ownerUin, text) => {
      const env = {
        messageType: 'private',
        groupId: null,
        senderUin: ownerUin,
        displayName: '',
        isOwner: true,
        conversationKey: conversationKeyFor('private', null, ownerUin),
        text: '',
      }
      // proactive:true → 不推进话题/不记"对方追问"；bypassQuota → 不占聊天配额；消息缓存由 sendChunks 内部回填
      return sendChunks(env, [text], { proactive: true, bypassQuota: true })
    },
    recordEpisode: async ({ conversationKey, text, reason }) => {
      if (!episodesConfig.enabled) return
      const at = clock()
      await episodeStore.write({
        sessionKey: conversationKey,
        conversationKey,
        role: 'assistant',
        speakerUin: String(config.selfId ?? ''),
        speakerName: selfDisplayName(),
        text,
        at,
        messageId: `outreach-${at}`,
        meta: { lane: 'outreach', verdict: 'sent', wake: [], reason: String(reason ?? '') },
        affectV: null,
        affectA: null,
        affectD: null,
      })
    },
    clock,
    logger,
  })

  const hands3b = createHands3B({
    transport,
    selfId: String(config.selfId || ''),
    dataDir: config.dataDir || '',
    logger,
    clock,
  })

  const handsBrowser = createHandsBrowser({ logger, clock })

  const hands3d = createHands3D({
    transport,
    dataDir: config.dataDir || '',
    getActiveContext: () => getActiveTurnContext(),
    getRecentVideos: (convKey) => recentVideoByConv.get(convKey)?.videos || [],
    logger,
    clock,
  })

  const handsVoice = createHandsVoice({
    transport,
    getOwnerUins: () => config.ownerUins ?? [],
    getActiveContext: () => getActiveTurnContext(),
    voiceSpeakUrl: config.voiceSpeakUrl || process.env.XIAOCONG_VOICE_SPEAK_URL || 'http://127.0.0.1:3098/api/voice/speak',
    logger,
    clock,
  })

  const getRecentGroupId = (allowedIds) => {
    const allowedSet = new Set((allowedIds || []).map(String))
    if (config.memoryDbPath && fs.existsSync(config.memoryDbPath)) {
      let db = null
      try {
        db = new DatabaseSync(config.memoryDbPath, { readOnly: true })
        const rows = db
          .prepare("SELECT route FROM episodes WHERE route LIKE 'qq:g%' ORDER BY id DESC LIMIT 20")
          .all()
        for (const r of rows) {
          const gid = String(r.route || '').slice(4)
          if (allowedSet.has(gid)) return gid
        }
      } catch {
      } finally {
        try { db?.close() } catch {}
      }
    }
    try {
      const keys = typeof buffer?.keys === 'function' ? buffer.keys() : []
      for (let i = keys.length - 1; i >= 0; i--) {
        const k = String(keys[i] || '')
        if (k.startsWith('qq:g')) {
          const gid = k.slice(4)
          if (allowedSet.has(gid)) return gid
        }
      }
    } catch {}
    return ''
  }

  const handsGroupSpeak = createHandsGroupSpeak({
    getAllowedGroups: () => allowGroups,
    getObserveGroups: () => observeGroups,
    getOwnerUins: () => config.ownerUins || [],
    getActiveContext: () => getActiveTurnContext(),
    groupProfileFor: (gid) => groupProfileFor(gid),
    getRecentGroupId,
    scrubText: (text) => scrubInternalDetailed(text),
    sendGroupChunks: async (groupId, text) => {
      const env = {
        messageType: 'group',
        groupId: String(groupId),
        senderUin: String(config.selfId ?? ''),
        displayName: '',
        isOwner: false,
        conversationKey: conversationKeyFor('group', groupId, null),
        text: '',
      }
      return sendChunks(env, [text], { proactive: true, bypassQuota: true })
    },
    recordGroupBuffer: (groupId, pieces, sentIds = []) => {
      const convKey = conversationKeyFor('group', groupId, null)
      for (let i = 0; i < pieces.length; i++) {
        buffer.push(convKey, {
          messageId: sentIds[i] != null ? String(sentIds[i]) : null,
          senderUin: String(config.selfId ?? ''),
          displayName: selfDisplayName(),
          text: String(pieces[i] ?? '').slice(0, 500),
          messageType: 'group',
          groupId: String(groupId),
          time: Math.floor(clock() / 1000),
        })
      }
    },
    recordEpisode: async ({ groupId, text, callerMode, reason }) => {
      if (!episodesConfig.enabled) return
      const at = clock()
      const convKey = conversationKeyFor('group', groupId, null)
      await episodeStore.write({
        sessionKey: convKey,
        conversationKey: convKey,
        role: 'assistant',
        speakerUin: String(config.selfId ?? ''),
        speakerName: selfDisplayName(),
        text,
        at,
        messageId: `gspeak-${at}`,
        meta: { lane: 'group_speak', verdict: 'sent', callerMode, reason: String(reason ?? '') },
        affectV: null,
        affectA: null,
        affectD: null,
      })
    },
    logger,
    clock,
  })

  const handsHistory = createHandsHistory({
    transport,
    messageCache,
    getAllowedGroups: () => allowGroups,
    getObserveGroups: () => observeGroups,
    getOwnerUins: () => config.ownerUins || [],
    getActiveContext: () => getActiveTurnContext(),
    groupProfileFor: (gid) => groupProfileFor(gid),
    getRecentGroupId,
    selfId: String(config.selfId ?? ''),
    selfDisplayName,
    toOneBotId,
    prepareInjectedText,
    sanitizeDisplayName,
    logger,
    clock,
  })

  return {
    handleEvent,
    dmOwner: (args) => ownerOutreach.dmOwner(args),
    ownerOutreachStats: () => ownerOutreach.stats(),
    hands3a,
    hands3b,
    hands3d,
    handsBrowser,
    handsVoice,
    handsGroupSpeak,
    handsHistory,
    flushMessageCache: flushMessageCacheNow,
    stats,
    buffer,
    quota,
    replies,
    sessionMap,
    fastLane: lane,
    focus,
    focusTick,
    focusStats,
    // task-13：引用解析 + 旁听上下文（测试/运维可查缓存与归一化后的配置）
    messageCache,
    contextConfig,
    quoteConfig,
    // task-14：场合注入 / 出口清洗 / 超配额补发（测试与运维用）
    retryQueue,
    buildPromptText,
    groupProfileCache,
    // task-15：话题衰减（状态机本身 + 归一化后的配置，测试/运维可查）
    topic: topicWindows,
    topicConfig,
    interestConfig,
    interestCooldowns,
    expressionConfig,
    // task-16：固定行为规范段 + 分条发送（归一化后的配置，测试/运维可查）
    behaviorConfig,
    burstConfig,
    groupPrompts: groupPromptMap,
    // task-18：群氛围自动学习（§1）+ 经历层（§2）
    groupVibe,
    groupVibeConfig,
    episodeStore,
    episodesConfig,
    // task-19：自动提炼（episodes → memories）
    distiller,
    autoDistillConfig,
    maybeAutoDistill,
    // task-20：关系档案（状态本身 + 归一化后的配置）+ 情绪读数
    relationStore,
    relationsConfig,
    moodConfig,
    lifeClient,
    // 正向群白名单 + 连发合批防抖（用 getter 保证热重载后外部始终读到最新值）
    get allowGroups() {
      return allowGroups
    },
    get allowRule() {
      return allowRule
    },
    isGroupAllowed: (groupId) => allowRule === null || allowRule.has(String(groupId ?? '').trim()),
    debounceConfig,
    debouncer,
    // task-21 §A：只读旁观名单（支持 runtime-config.json 与主人私聊指令热更新）
    get observeGroups() {
      return observeGroups
    },
    get observeRule() {
      return observeRule
    },
    /** 这条消息是否落在旁观名单里（只读判断，测试/运维用）。 */
    isObserveGroup: (groupId) => observeRule.has(String(groupId ?? '').trim()),
    /** 旁观计数（每 100 条日志、decisions=observed 的条数）。 */
    observeStats: () => ({
      enabled: observeGroups.length > 0,
      groups: [...observeGroups],
      observed: stats.observed,
    }),
    // 独立热加载配置存储
    runtimeConfig: runtimeConfigStore,
    reloadRuntimeConfig: () => runtimeConfigStore.loadSync({ force: true, source: 'manual' }),
    // task-21 §B：主动开话题（状态 + 配置 + 手动触发入口；定时器在 stop 里清）
    proactiveConfig,
    proactiveLedger,
    activity,
    proactiveTick,
    proactiveStats,
    /** 读一次情绪状态文件（测试/运维用；不改变任何状态）。 */
    readMood: () => ({ ...readMood() }),
    /** 某个人的真实关系档（没建过档 → null；主人恒 owner）。 */
    tierFor: (envelope) => relationTierFor(envelope),
    topicStats() {
      return { ...topicWindows.stats(), config: { ...topicConfig, rng: undefined } }
    },
    /** 等画像/计数落盘刷完（测试/退出用；不改变任何状态）。 */
    flush() {
      return Promise.resolve(groupVibe.flush?.())
        .then(() => relationStore.flush?.())
        .then(() => proactiveLedger.flush?.())
        .then(() => undefined)
        .catch(() => undefined)
    },
    /** 卸载时停掉待回/主动定时器 + 清空话题状态（不再补发、不再主动，也不许定时器拖住进程退出）。 */
    stop() {
      handsBrowser?.manager?.close?.().catch?.(() => {})
      runtimeConfigStore.stop()
      debouncer.stop()
      retryQueue.stop()
      unsentNotices.clear()
      topicWindows.clear()
      // task-21 §B：停掉主动开话题的 interval（任务书要求 stop() 清理）
      clearProactiveTimerSilent()
      // task-21：活跃度只是内存统计，退出即弃；当天计数刷一次盘
      try {
        activity.clear()
      } catch {
        /* 清空失败不影响退出 */
      }
      try {
        proactiveLedger.flush?.().catch?.(() => {})
      } catch (error) {
        logger(`[proactive] 退出时计数落盘失败: ${error?.message ?? error}`)
      }
      // task-19：停掉自动提炼定时器（关闭后不再触发；in-flight 的一次自然结束）
      if (distillTimer) {
        try {
          clearTimer(distillTimer)
        } catch {
          /* 清不掉也不影响：unref 过，不拖住退出 */
        }
        distillTimer = null
      }
      try {
        distiller?.stop?.()
      } catch (error) {
        logger(`[distill] 停止自动提炼失败: ${error?.message ?? error}`)
      }
      // task-18：画像刷一遍 + 关 memory.db 句柄（失败只记日志，别让 stop 抛）
      try {
        groupVibe.save?.()
      } catch (error) {
        logger(`[vibe] 退出时落盘失败: ${error?.message ?? error}`)
      }
      // task-20：关系档案刷盘（异步，失败只记日志）
      try {
        relationStore.flush?.().catch?.(() => {})
      } catch (error) {
        logger(`[relation] 退出时落盘失败: ${error?.message ?? error}`)
      }
      try {
        episodeStore?.close?.()
      } catch (error) {
        logger(`[episodes] 关闭 memory.db 失败: ${error?.message ?? error}`)
      }
    },
    config,
  }
}

const pluginRuntime = createPluginRuntime({ createBridge, resolveConfig, toOneBotId, textSegments, TAG })

/** DSH 插件入口（实现在 lib/plugin-runtime.mjs，行为不变）。 */
export function apply(ctx, config = {}) {
  return pluginRuntime.apply(ctx, config)
}
