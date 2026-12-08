import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const requireFromHere = createRequire(import.meta.url)

export class MemorySync {
  constructor({
    dbPath = 'C:\\xiaocong\\memory\\memory.db',
    episodeModulePath = 'C:\\xiaocong\\dsh-home\\profiles\\web\\node_modules\\xiaocong-bridge\\lib\\episode-store.mjs',
    digestsModulePath = 'C:\\xiaocong\\dsh-home\\profiles\\web\\node_modules\\xiaocong-core\\core\\digests.js',
    route = 'hub:owner',
    visibility = 'owner_private',
    autoDigestEvery = 12,
    selfId = '2000000001',
    ownerUin = 'owner',
    episodeStore = null,
    digestsMod = null,
    enabled = true,
    clock = Date.now,
    logger = () => {},
  } = {}) {
    this.dbPath = dbPath
    this.episodeModulePath = episodeModulePath
    this.digestsModulePath = digestsModulePath
    this.route = route
    this.visibility = visibility
    this.autoDigestEvery = Math.max(1, Number(autoDigestEvery) || 12)
    this.selfId = String(selfId || '2000000001')
    this.ownerUin = String(ownerUin || 'owner')
    this.episodeStore = episodeStore
    this.digestsMod = digestsMod
    this.enabled = enabled !== false
    this.clock = clock
    this.logger = logger
    this.totalTurns = 0
    this.turnsSinceDigest = 0
    this.digestCount = 0
    this.lastDigestAt = null
    this._storeLoaded = Boolean(episodeStore)
    this._digestsLoaded = Boolean(digestsMod)
  }

  async _getEpisodeStore() {
    if (!this.enabled) return null
    if (this.episodeStore) return this.episodeStore
    if (this._storeLoaded) return null
    this._storeLoaded = true
    try {
      const mod = await import(pathToFileURL(path.resolve(this.episodeModulePath)).href)
      const { EpisodeStore } = mod
      this.episodeStore = new EpisodeStore({
        dbPath: this.dbPath,
        config: { enabled: true },
        logger: this.logger,
        clock: this.clock,
      })
    } catch (err) {
      this.logger(`[memory-sync] EpisodeStore 加载失败（已降级）: ${err?.message ?? err}`)
      this.episodeStore = null
    }
    return this.episodeStore
  }

  _getDigestsMod() {
    if (!this.enabled) return null
    if (this.digestsMod) return this.digestsMod
    if (this._digestsLoaded) return null
    this._digestsLoaded = true
    try {
      this.digestsMod = requireFromHere(path.resolve(this.digestsModulePath))
    } catch (err) {
      this.logger(`[memory-sync] digests.js 加载失败（已降级）: ${err?.message ?? err}`)
      this.digestsMod = null
    }
    return this.digestsMod
  }

  async recall({ queryText = '', maxChars = 1500 } = {}) {
    if (!this.enabled) return ''
    try {
      const mod = this._getDigestsMod()
      if (!mod || typeof mod.recallForTurn !== 'function') return ''
      const res = mod.recallForTurn(
        {
          convKey: this.route,
          visibility: this.visibility,
          isGroup: false,
          isOwner: true,
          senderName: '主人',
          senderUin: this.ownerUin,
          queryText: String(queryText ?? ''),
          maxChars,
        },
        { dbPath: this.dbPath },
      )
      return res?.ok && res.text ? String(res.text) : ''
    } catch (err) {
      this.logger(`[memory-sync] recall 失败（已忽略）: ${err?.message ?? err}`)
      return ''
    }
  }

  async recordTurn({
    userText = '',
    assistantText = '',
    hasImage = false,
    isAutoComment = false,
    appTitle = '',
    feel = null,
  } = {}) {
    if (!this.enabled) return { ok: false, reason: 'disabled' }
    const at = this.clock()
    const tag = hasImage ? `[屏幕画面${appTitle ? ':' + appTitle : ''}] ` : ''
    const userLine = isAutoComment
      ? `${tag}(画面变化触发陪看观察)`.trim()
      : `${tag}${String(userText ?? '').trim() || '(发了画面)'}`
    const assistantLine = String(assistantText ?? '').trim()

    const store = await this._getEpisodeStore()
    if (store && typeof store.write === 'function') {
      try {
        await store.write({
          sessionKey: this.route,
          conversationKey: this.route,
          role: 'user',
          speakerUin: this.ownerUin,
          speakerName: '主人',
          text: userLine,
          at,
          messageId: `hub-u-${at}`,
          meta: { lane: 'hub', isAutoComment, hasImage },
        })
        if (assistantLine) {
          await store.write({
            sessionKey: this.route,
            conversationKey: this.route,
            role: 'assistant',
            speakerUin: this.selfId,
            speakerName: '小丛',
            text: assistantLine,
            at: at + 1,
            messageId: `hub-a-${at}`,
            meta: { lane: 'hub', isAutoComment, hasImage },
            affectV: Number.isFinite(Number(feel?.v)) ? Number(feel.v) : null,
            affectA: Number.isFinite(Number(feel?.i)) ? Number(feel.i) : null,
            affectD: null,
          })
        }
      } catch (err) {
        this.logger(`[memory-sync] 写入 episodes 失败（不影响回复）: ${err?.message ?? err}`)
      }
    }

    this.totalTurns += 1
    this.turnsSinceDigest += 1
    if (this.turnsSinceDigest >= this.autoDigestEvery) {
      this.flushDigest().catch(() => {})
    }
    return { ok: true, totalTurns: this.totalTurns, turnsSinceDigest: this.turnsSinceDigest }
  }

  async flushDigest() {
    if (!this.enabled) return { ok: false, reason: 'disabled' }
    try {
      const mod = this._getDigestsMod()
      if (!mod || typeof mod.buildDigestFromEpisodes !== 'function') {
        return { ok: false, reason: 'digests_unavailable' }
      }
      const res = mod.buildDigestFromEpisodes(
        { route: this.route, visibility: this.visibility, limit: 48 },
        { dbPath: this.dbPath },
      )
      if (res?.ok !== false) {
        this.turnsSinceDigest = 0
        this.digestCount += 1
        this.lastDigestAt = this.clock()
      }
      return res ?? { ok: true }
    } catch (err) {
      this.logger(`[memory-sync] flushDigest 失败: ${err?.message ?? err}`)
      return { ok: false, reason: String(err?.message ?? err) }
    }
  }

  stats() {
    return {
      enabled: this.enabled,
      route: this.route,
      visibility: this.visibility,
      totalTurns: this.totalTurns,
      turnsSinceDigest: this.turnsSinceDigest,
      digestCount: this.digestCount,
      lastDigestAt: this.lastDigestAt,
    }
  }

  close() {
    try {
      this.episodeStore?.close?.()
    } catch {}
  }
}
