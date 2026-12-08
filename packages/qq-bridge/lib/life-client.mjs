// life-runner HTTP 客户端（可注入 fetchImpl / baseUrl / timeoutMs）。
// 失败静默降级，绝不阻塞 QQ 聊天主链路。

const BASE_WEIGHT_BY_TIER = Object.freeze({
  owner: 1.35,
  close: 1.15,
  friend: 1.0,
  group: 0.85,
  stranger: 0.55,
  none: 0.55,
})

const REFERENCE_SCORE_BY_TIER = Object.freeze({
  owner: 0.75,
  close: 0.75,
  friend: 0.5,
  group: 0.35,
  stranger: 0.15,
  none: 0.15,
})

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min
  if (value < min) return min
  if (value > max) return max
  return value
}

/**
 * 与 xiaocong-life 等价的关系权重映射（独立插件包不跨包 import）。
 */
export function relationWeightForBridge({ tier, isOwner = false, score } = {}) {
  let resolved = 'stranger'
  if (isOwner) {
    resolved = 'owner'
  } else if (typeof tier === 'string' && tier.trim()) {
    const t = tier.trim().toLowerCase()
    resolved = Object.prototype.hasOwnProperty.call(BASE_WEIGHT_BY_TIER, t) ? t : 'stranger'
  }

  const base = BASE_WEIGHT_BY_TIER[resolved] ?? BASE_WEIGHT_BY_TIER.stranger
  if (!Number.isFinite(Number(score))) return base

  const s = clamp(Number(score), 0, 1)
  const ref = REFERENCE_SCORE_BY_TIER[resolved] ?? 0.35
  const delta = clamp((s - ref) * 0.2, -0.1, 0.1)
  return Number(clamp(base + delta, 0.4, 1.5).toFixed(4))
}

export class LifeClient {
  constructor({
    baseUrl = '',
    fetchImpl = globalThis.fetch,
    getTimeoutMs = 1000,
    postTimeoutMs = 1500,
    cacheTtlMs = 10_000,
    clock = () => Date.now(),
    onError = () => {},
  } = {}) {
    this.baseUrl = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : ''
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : null
    this.getTimeoutMs = Number.isFinite(Number(getTimeoutMs)) ? Number(getTimeoutMs) : 1000
    this.postTimeoutMs = Number.isFinite(Number(postTimeoutMs)) ? Number(postTimeoutMs) : 1500
    this.cacheTtlMs = Number.isFinite(Number(cacheTtlMs)) ? Math.max(0, Number(cacheTtlMs)) : 10_000
    this.clock = typeof clock === 'function' ? clock : () => Date.now()
    this.onError = typeof onError === 'function' ? onError : () => {}

    this._stateCache = null
    this._stateCachedAt = 0
    this._summaryCache = null
    this._summaryCachedAt = 0
    this._contextCache = new Map()
    this._topicSignalsCache = new Map()
    this._personCache = new Map()
    this.personCacheTtlMs = 30_000
  }

  isEnabled() {
    return Boolean(this.baseUrl && this.fetchImpl)
  }

  async _fetchJson(path, { method = 'GET', body, timeoutMs } = {}) {
    if (!this.isEnabled()) return null
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const timer = controller
      ? setTimeout(() => controller.abort(), Math.max(50, timeoutMs || 1000))
      : null

    try {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller?.signal,
      })
      if (!res || !res.ok) return null
      return await res.json()
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async getState({ bypassCache = false } = {}) {
    if (!this.isEnabled()) return null
    const now = this.clock()
    if (!bypassCache && this._stateCache && now - this._stateCachedAt < this.cacheTtlMs) {
      return this._stateCache
    }
    try {
      const data = await this._fetchJson('/state', { method: 'GET', timeoutMs: this.getTimeoutMs })
      if (data && data.ok) {
        this._stateCache = data
        this._stateCachedAt = now
        return data
      }
      return null
    } catch {
      return null
    }
  }

  async getSummary({ bypassCache = false } = {}) {
    if (!this.isEnabled()) return null
    const now = this.clock()
    if (!bypassCache && this._summaryCache !== null && now - this._summaryCachedAt < this.cacheTtlMs) {
      return this._summaryCache
    }
    try {
      const data = await this._fetchJson('/state/summary', { method: 'GET', timeoutMs: this.getTimeoutMs })
      if (data && data.ok && typeof data.summary === 'string' && data.summary.trim()) {
        this._summaryCache = data.summary.trim()
        this._summaryCachedAt = now
        return this._summaryCache
      }
      return null
    } catch {
      return null
    }
  }

  async getLifeContext(topic = '', { bypassCache = false, scope = '' } = {}) {
    if (!this.isEnabled()) return null
    const cleanTopic = typeof topic === 'string' ? topic.trim().slice(0, 120) : ''
    const cleanScope = typeof scope === 'string' ? scope.trim().slice(0, 80) : ''
    const cacheKey = `${cleanScope}::${cleanTopic}`
    const now = this.clock()
    if (!bypassCache) {
      const cached = this._contextCache.get(cacheKey)
      if (cached && now - cached.cachedAt < this.cacheTtlMs) {
        return cached.data
      }
    }
    try {
      const params = new URLSearchParams()
      if (cleanTopic) params.set('topic', cleanTopic)
      if (cleanScope) params.set('scope', cleanScope)
      const query = params.toString()
      const qs = query ? `?${query}` : ''
      const data = await this._fetchJson(`/life/context${qs}`, { method: 'GET', timeoutMs: this.getTimeoutMs })
      if (data && data.ok) {
        const normalized = {
          thoughts: Array.isArray(data.thoughts) ? data.thoughts : [],
          selfHints: Array.isArray(data.selfHints) ? data.selfHints : [],
        }
        this._contextCache.set(cacheKey, { data: normalized, cachedAt: now })
        if (this._contextCache.size > 20) {
          const oldest = this._contextCache.keys().next().value
          this._contextCache.delete(oldest)
        }
        return normalized
      }
      return null
    } catch {
      return null
    }
  }

  async getTopicSignals(scope = 'public', { bypassCache = false, cacheTtlMs } = {}) {
    if (!this.isEnabled()) return null
    const cleanScope = typeof scope === 'string' && scope.trim() ? scope.trim().slice(0, 80) : 'public'
    const ttl = Number.isFinite(Number(cacheTtlMs)) ? Math.max(0, Number(cacheTtlMs)) : 60_000
    const now = this.clock()
    if (!bypassCache) {
      const cached = this._topicSignalsCache.get(cleanScope)
      if (cached && now - cached.cachedAt < ttl) {
        return cached.data
      }
    }
    try {
      const qs = `?scope=${encodeURIComponent(cleanScope)}`
      const data = await this._fetchJson(`/life/topic-signals${qs}`, { method: 'GET', timeoutMs: this.getTimeoutMs })
      if (data && data.ok) {
        const normalized = {
          ok: true,
          scope: typeof data.scope === 'string' && data.scope.trim() ? data.scope.trim() : cleanScope,
          signals: Array.isArray(data.signals) ? data.signals : [],
          generatedAt: data.generatedAt ?? null,
        }
        this._topicSignalsCache.set(cleanScope, { data: normalized, cachedAt: now })
        if (this._topicSignalsCache.size > 50) {
          const oldest = this._topicSignalsCache.keys().next().value
          this._topicSignalsCache.delete(oldest)
        }
        return normalized
      }
      return null
    } catch {
      return null
    }
  }

  async getPerson({
    channel = 'qq',
    externalId,
    displayName = '',
    chatType = '',
    chatId = '',
    bypassCache = false,
  } = {}) {
    if (!this.isEnabled()) return null
    const cleanChannel = typeof channel === 'string' && channel.trim() ? channel.trim() : 'qq'
    const cleanExternalId = externalId != null ? String(externalId).trim() : ''
    if (!cleanExternalId) return null

    const cacheKey = `${cleanChannel}:${cleanExternalId}`
    const now = this.clock()
    if (!bypassCache) {
      const cached = this._personCache.get(cacheKey)
      if (cached && now - cached.cachedAt < this.personCacheTtlMs) {
        return cached.data
      }
    }

    try {
      const params = new URLSearchParams()
      params.set('channel', cleanChannel)
      params.set('externalId', cleanExternalId)
      if (typeof displayName === 'string' && displayName.trim()) {
        params.set('displayName', displayName.trim().slice(0, 80))
      }
      if (typeof chatType === 'string' && chatType.trim()) {
        params.set('chatType', chatType.trim().slice(0, 32))
      }
      if (chatId != null && String(chatId).trim()) {
        params.set('chatId', String(chatId).trim().slice(0, 80))
      }
      const data = await this._fetchJson(`/life/person?${params.toString()}`, {
        method: 'GET',
        timeoutMs: this.getTimeoutMs,
      })
      if (data && data.ok) {
        const base = data.person && typeof data.person === 'object' ? { ...data.person } : { ...data }
        if (typeof data.context === 'string' && typeof base.context !== 'string') {
          base.context = data.context
        }
        this._personCache.set(cacheKey, { data: base, cachedAt: now })
        while (this._personCache.size > 200) {
          const oldest = this._personCache.keys().next().value
          this._personCache.delete(oldest)
        }
        return base
      }
      return null
    } catch {
      return null
    }
  }

  async recordInteraction({
    channel = 'qq',
    externalId,
    displayName = '',
    roleHint = '',
    positive = true,
    note = '',
  } = {}) {
    const cleanChannel = typeof channel === 'string' && channel.trim() ? channel.trim() : 'qq'
    const cleanExternalId = externalId != null ? String(externalId).trim() : ''
    if (!this.isEnabled() || !cleanExternalId) {
      return { ok: false }
    }
    const cacheKey = `${cleanChannel}:${cleanExternalId}`
    this._personCache.delete(cacheKey)

    try {
      const data = await this._fetchJson('/life/person/interact', {
        method: 'POST',
        body: {
          channel: cleanChannel,
          externalId: cleanExternalId,
          displayName: typeof displayName === 'string' ? displayName.trim().slice(0, 80) : '',
          roleHint: typeof roleHint === 'string' ? roleHint.trim().slice(0, 32) : '',
          positive: positive !== false,
          note: typeof note === 'string' ? note.trim().slice(0, 200) : '',
        },
        timeoutMs: this.postTimeoutMs,
      })
      if (data && data.ok) {
        return { ok: true, data }
      }
      return { ok: false }
    } catch (err) {
      const msg = String(err?.message ?? err)
      this.onError(msg)
      return { ok: false }
    }
  }

  async postEvent(event) {
    if (!this.isEnabled() || !event || typeof event !== 'object') {
      return { ok: false, skipped: true }
    }
    try {
      const data = await this._fetchJson('/events', {
        method: 'POST',
        body: event,
        timeoutMs: this.postTimeoutMs,
      })
      if (data && data.ok) {
        this._stateCache = null
        this._summaryCache = null
        return { ok: true, data }
      }
      return { ok: false, error: 'invalid response' }
    } catch (err) {
      const msg = String(err?.message ?? err)
      this.onError(msg)
      return { ok: false, error: msg }
    }
  }
}
