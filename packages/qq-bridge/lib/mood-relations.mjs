// 心情读数 + 关系档案信号（重构阶段 2：由 index.js 机械搬出，逻辑一字未改）
import { readFileSync } from 'node:fs'
import {
  clampMood,
  isNegativeRelationText,
  moodBandOf,
  moodFactorFor,
  moodValueOf,
} from './mood-config.mjs'
import { TIERS as RELATION_TIERS } from './relation-store.mjs'

export function createMoodRelations({ relationsConfig, relationStore, moodConfig, lifeClient, clock, logger, onError }) {
  /** 「她说完话之后对方又开口」的待记窗口：uin → 她上次发言时间（一次发言只记一次 +up）。 */
  const pendingFollowUp = new Map()
  let lastMood = { m: 0, band: 'calm', e: 1, source: moodConfig.enabled ? 'unread' : 'disabled', error: null }
  let moodWarned = false

  /**
   * "关系可以被淡化遗忘"要有人真的去调它：每轮最多**每小时**跑一次冷落衰减
   * （同步、纯计算，不碰网络；出错只记日志）。
   */
  const RELATION_DECAY_EVERY_MS = 3_600_000
  let lastRelationDecayAt = 0
  function maybeDecayRelations(now = clock()) {
    if (!relationsConfig.enabled) return null
    if (now - lastRelationDecayAt < RELATION_DECAY_EVERY_MS) return null
    lastRelationDecayAt = now
    try {
      const result = relationStore.decay(now)
      if (result.changed > 0) logger(`[relation] 冷落衰减 ${result.changed}/${result.decayed} 条`)
      return result
    } catch (error) {
      onError(`relation.decay 失败: ${error?.message ?? error}`)
      return null
    }
  }

  /**
   * 读一次情绪状态文件（每轮一次）。
   * 认 `{mood: 0.85}` / `{mood: 'bad'}` / `{mood: '很糟'}` / `{state: {mood: ...}}`；
   * 读不到 / 坏了 → 静默回落 calm（**只告警一次**，绝不挡回复）。
   */
  function readMood() {
    if (!moodConfig.enabled) return { m: 0, band: 'calm', e: 1, source: 'disabled', error: null }
    if (lifeClient.isEnabled()) {
      const cached = lifeClient._stateCache?.mood
      if (cached && typeof cached === 'object') {
        const m = clampMood(cached.moodScore)
        const band = moodBandOf(m)
        return { m, band, e: moodFactorFor(band), source: 'life', error: null }
      }
      if (lastMood.source === 'life') return lastMood
      return { m: 0, band: 'calm', e: 1, source: 'fallback', error: lastMood.error ?? null }
    }
    try {
      const raw = readFileSync(moodConfig.statePath, 'utf8')
      const data = JSON.parse(raw)
      const value = data && typeof data === 'object'
        ? (data.mood !== undefined ? data.mood : data?.state?.mood)
        : undefined
      const m = moodValueOf(value)
      const band = moodBandOf(m)
      return { m, band, e: moodFactorFor(band), source: 'state', error: null }
    } catch (error) {
      if (!moodWarned) {
        moodWarned = true
        logger(
          `[mood] 读不到情绪状态，按 calm 处理（只告警一次）: ${moodConfig.statePath} (${error?.message ?? error})`,
        )
      }
      return { m: 0, band: 'calm', e: 1, source: 'fallback', error: String(error?.message ?? error) }
    }
  }

  /** 这一轮的情绪快照（每轮只读一次；坏文件/不可达静默回落 calm）。 */
  function moodNow() {
    lastMood = readMood()
    return lastMood
  }

  async function moodNowAsync() {
    if (!moodConfig.enabled) return moodNow()
    if (!lifeClient.isEnabled()) return moodNow()
    const data = await lifeClient.getState()
    if (data?.mood && typeof data.mood === 'object') {
      const m = clampMood(data.mood.moodScore)
      const band = moodBandOf(m)
      lastMood = { m, band, e: moodFactorFor(band), source: 'life', error: null }
      return lastMood
    }
    if (!moodWarned) {
      moodWarned = true
      logger(`[mood] life-runner 不可达，按 calm 处理（只告警一次）: ${moodConfig.lifeUrl}`)
    }
    lastMood = { m: 0, band: 'calm', e: 1, source: 'fallback', error: 'life_unreachable' }
    return lastMood
  }

  /** 关系分 → 真实档位。没建过档 / 关掉 / 出错 → 'auto'（交给状态机按场景推断）。 */
  function relationTierFor(envelope) {
    if (!relationsConfig.enabled) return 'auto'
    try {
      const tier = relationStore.tierFor({
        uin: envelope?.senderUin,
        isOwner: envelope?.isOwner === true,
        scene: envelope?.messageType,
      })
      return RELATION_TIERS.includes(tier) ? tier : 'auto'
    } catch (error) {
      onError(`relation.tierFor 失败: ${error?.message ?? error}`)
      return 'auto'
    }
  }

  /**
   * 档位 → 快车道短语支持的 relationship（pickPhrase 只认 owner / close / group）。
   * 不支持的（friend / none / auto）降到 group：短语只表示"在场"，熟人档不必换一套词；
   * 只有"很亲近"（close）与主人有单独词池。
   */
  function fastRelationshipFor(envelope) {
    const tier = relationTierFor(envelope)
    if (tier === 'owner') return 'owner'
    if (tier === 'close') return 'close'
    return 'group'
  }

  /** 她真的说出一句之后：记下"这个人可能会追问"（他下一条消息算一次 +up）。 */
  function noteSelfReply(envelope) {
    if (!relationsConfig.enabled) return
    const uin = String(envelope?.senderUin ?? '')
    if (!uin) return
    pendingFollowUp.set(uin, clock())
    // 内存不无限长：超过 2000 个待追问的人，丢最早记的（Map 保序）
    while (pendingFollowUp.size > 2000) pendingFollowUp.delete(pendingFollowUp.keys().next().value)
  }

  /**
   * 关系分增减（任务书 §B 口径）：
   *   ＋ 对方在她发言后继续追问/回应 → `positive:true`（一次发言只记一次，避免刷分）
   *   － 对方明确表达不满（闭嘴/烦/滚/别说了）且这句是冲她说的 → `positive:false`
   * **不记**："她被唤醒但选择不回（配额/概率/静默）"——那是她自己的限流，不能算到对方头上。
   */
  function noteRelationSignals(envelope, focusGate) {
    if (!relationsConfig.enabled) return null
    const uin = String(envelope?.senderUin ?? '')
    if (!uin) return null
    const now = clock()
    const said = String(envelope?.text ?? '')
    const looked = focusGate?.gate !== 'not_addressed'
    // 负向优先：同一句里既骂又追问，只按"不满"记。
    if (looked && isNegativeRelationText(said)) {
      pendingFollowUp.delete(uin)
      const entry = relationStore.record({
        uin,
        name: envelope.displayName,
        isOwner: envelope.isOwner === true,
        positive: false,
        now,
        scene: envelope.messageType,
      })
      if (lifeClient.isEnabled()) {
        Promise.resolve(
          lifeClient.recordInteraction({
            channel: 'qq',
            externalId: uin,
            displayName: String(envelope.displayName ?? ''),
            roleHint: envelope.isOwner === true ? 'owner' : '',
            positive: false,
            note: said.slice(0, 100),
          }),
        ).catch(() => {})
      }
      return entry ? { positive: false, score: entry.score } : null
    }
    if (!pendingFollowUp.has(uin)) return null
    const repliedAt = pendingFollowUp.get(uin)
    pendingFollowUp.delete(uin)
    const within = now - repliedAt
    if (!(within >= 0 && within <= relationsConfig.followUpMin * 60_000)) return null
    const entry = relationStore.record({
      uin,
      name: envelope.displayName,
      isOwner: envelope.isOwner === true,
      positive: true,
      now,
      scene: envelope.messageType,
    })
    if (lifeClient.isEnabled()) {
      Promise.resolve(
        lifeClient.recordInteraction({
          channel: 'qq',
          externalId: uin,
          displayName: String(envelope.displayName ?? ''),
          roleHint: envelope.isOwner === true ? 'owner' : '',
          positive: true,
          note: said.slice(0, 100),
        }),
      ).catch(() => {})
    }
    return entry ? { positive: true, score: entry.score } : null
  }

  return {
    maybeDecayRelations,
    readMood,
    moodNow,
    moodNowAsync,
    relationTierFor,
    fastRelationshipFor,
    noteSelfReply,
    noteRelationSignals,
  }
}
