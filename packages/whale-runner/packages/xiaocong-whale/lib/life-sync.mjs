// 与 xiaocong-life (http://127.0.0.1:3090) 双向联动客户端（可注入 fetchImpl）
// 1. 读取 /life/status 与 /state/summary 判断小丛是否在睡觉与真实体感；
// 2. 向 /events 注入社区情绪事件（action_success / spoken_to / action_failure）。

export const DEFAULT_LIFE_URL = 'http://127.0.0.1:3090'

export function createLifeSync({
  baseUrl = process.env.XIAOCONG_LIFE_URL || DEFAULT_LIFE_URL,
  fetchImpl = globalThis.fetch,
  timeoutMs = 5_000,
} = {}) {
  const normalizedBase = String(baseUrl || DEFAULT_LIFE_URL).replace(/\/+$/, '')

  async function fetchJson(path, { method = 'GET', body } = {}) {
    if (typeof fetchImpl !== 'function') {
      return { ok: false, error: 'fetch_unavailable' }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('life_sync_timeout')), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    try {
      const res = await fetchImpl(`${normalizedBase}${path}`, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      })
      const text = await res.text()
      const data = text ? JSON.parse(text) : {}
      if (!res.ok) {
        return { ok: false, status: res.status, error: data?.error || `HTTP_${res.status}` }
      }
      return { ok: true, data }
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    } finally {
      clearTimeout(timer)
    }
  }

  async function getLifeContext() {
    const [statusRes, summaryRes] = await Promise.all([
      fetchJson('/life/status'),
      fetchJson('/state/summary'),
    ])

    const statusData = statusRes.ok ? statusRes.data : null
    const summaryData = summaryRes.ok ? summaryRes.data?.summary || summaryRes.data : null

    const activity = statusData?.activity || {}
    const isSleeping =
      statusData?.isSleeping === true ||
      activity.status === 'sleeping' ||
      activity.actionType === 'sleep' ||
      summaryData?.isSleeping === true ||
      summaryData?.activity?.status === 'sleeping'

    return {
      ok: Boolean(statusRes.ok || summaryRes.ok),
      isSleeping: Boolean(isSleeping),
      activityStatus: activity.status || summaryData?.activity?.status || 'unknown',
      activityTitle: activity.title || summaryData?.activity?.title || '',
      backgroundActivity: statusData?.backgroundActivity ?? null,
      foregroundActivity: statusData?.foregroundActivity ?? statusData?.activity ?? null,
      summaryText:
        typeof summaryData === 'string'
          ? summaryData
          : summaryData?.summaryText || summaryData?.moodLabel || summaryData?.text || '',
      state: summaryData?.state || null,
      rawStatus: statusData,
      rawSummary: summaryData,
    }
  }

  async function pushEvent({ type, actor = 'whale-community', reason = '', detail = '', now } = {}) {
    if (!type || typeof type !== 'string') {
      return { ok: false, error: 'invalid_event_type' }
    }
    const payload = {
      type,
      actor,
      reason: String(reason || '').slice(0, 240),
    }
    if (detail) payload.detail = String(detail).slice(0, 240)
    if (now !== undefined) payload.now = now

    return fetchJson('/events', {
      method: 'POST',
      body: payload,
    })
  }

  async function updateBackground({ kind = '', title = '', leaseMs = 1_200_000, clear = false } = {}) {
    try {
      return await fetchJson('/life/background', {
        method: 'POST',
        body: {
          source: 'whale-community',
          kind: String(kind || ''),
          title: String(title || '').slice(0, 80),
          leaseMs,
          clear: Boolean(clear),
        },
      })
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    }
  }

  async function getPersonContext({ externalId = '', displayName = '' } = {}) {
    try {
      const params = new URLSearchParams({ channel: 'whale' })
      if (externalId) params.set('externalId', String(externalId))
      if (displayName) params.set('displayName', String(displayName))
      const res = await fetchJson(`/life/person?${params.toString()}`)
      if (!res.ok) return null
      return res.data ?? null
    } catch {
      return null
    }
  }

  async function recordSocialInteraction({
    externalId = '',
    displayName = '',
    roleHint,
    positive = true,
    note = '',
  } = {}) {
    try {
      const body = {
        channel: 'whale',
        externalId: String(externalId || ''),
        displayName: String(displayName || ''),
        positive: positive !== false,
        note: String(note || '').slice(0, 240),
      }
      if (roleHint) body.roleHint = String(roleHint)

      const res = await fetchJson('/life/person/interact', {
        method: 'POST',
        body,
      })
      if (!res.ok) return null
      return res.data ?? null
    } catch {
      return null
    }
  }

  return {
    getLifeContext,
    pushEvent,
    updateBackground,
    getPersonContext,
    recordSocialInteraction,
  }
}
