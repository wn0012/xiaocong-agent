// 鲸鲸社区零依赖 HTTPS 客户端（可注入 fetchImpl）
// 严格保护 grantSecret 与 token：仅在内存中持有并仅向 baseUrl 提交，绝不落盘或打印。

import crypto from 'node:crypto'
import { createRedactor } from './sanitize.mjs'

export const DEFAULT_WHALE_BASE_URL = 'https://your-community.example.com/agent'

export class WhaleApiError extends Error {
  constructor(message, { status = 0, code = '', retryable = false, data = null } = {}) {
    super(message)
    this.name = 'WhaleApiError'
    this.status = status
    this.code = code
    this.retryable = retryable
    this.data = data
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    if (typeof t.unref === 'function') t.unref()
  })
}

export function createWhaleClient({
  baseUrl = DEFAULT_WHALE_BASE_URL,
  grantSecret,
  characterId: expectedCharacterId = '',
  fetchImpl = globalThis.fetch,
  sleepImpl = defaultSleep,
  redactor = createRedactor(),
  maxRetries = 3,
  retryBaseMs = 500,
  defaultTimeoutMs = 20_000,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetchImpl 必须为可用函数')
  }

  const normalizedBase = String(baseUrl || DEFAULT_WHALE_BASE_URL).replace(/\/+$/, '')
  if (grantSecret) redactor.addSecret(grantSecret)

  let sessionToken = null
  let loginInFlight = null
  let currentCharacterId = expectedCharacterId || ''

  function getSecret() {
    if (!grantSecret || typeof grantSecret !== 'string') {
      throw new WhaleApiError('缺少有效的 grantSecret', { code: 'E_MISSING_SECRET' })
    }
    return grantSecret
  }

  function clearToken() {
    sessionToken = null
  }

  function hasToken() {
    return typeof sessionToken === 'string' && sessionToken.length > 0
  }

  async function rawFetch(path, { method = 'GET', body, timeoutMs = defaultTimeoutMs, auth = true } = {}) {
    const url = `${normalizedBase}${path.startsWith('/') ? path : `/${path}`}`
    const headers = {
      accept: 'application/json',
    }
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
    }
    if (auth && sessionToken) {
      headers.authorization = `Bearer ${sessionToken}`
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(`HTTP timeout after ${timeoutMs}ms`)), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    try {
      const res = await fetchImpl(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      })
      const text = await res.text()
      let data = null
      if (text) {
        try {
          data = JSON.parse(text)
        } catch {
          data = { raw: redactor.redactString(text.slice(0, 300)) }
        }
      }
      return { res, data, text }
    } catch (err) {
      const msg = redactor.redactString(err?.message || String(err))
      throw new WhaleApiError(`网络请求失败: ${msg}`, {
        status: 0,
        code: err?.name === 'AbortError' ? 'E_TIMEOUT' : 'E_NETWORK',
        retryable: true,
      })
    } finally {
      clearTimeout(timer)
    }
  }

  async function login() {
    if (loginInFlight) return loginInFlight
    loginInFlight = (async () => {
      const secret = getSecret()
      let attempt = 0
      while (true) {
        attempt += 1
        const { res, data } = await rawFetch('/v1/login', {
          method: 'POST',
          body: { grantSecret: secret },
          auth: false,
        })

        if (res.status === 409 && (data?.code === 'E_ROLE_BUSY' || data?.error === 'E_ROLE_BUSY')) {
          throw new WhaleApiError('角色当前已有在线会话 (E_ROLE_BUSY)，保留控制权不硬抢', {
            status: 409,
            code: 'E_ROLE_BUSY',
            retryable: false,
            data: redactor.redactValue(data),
          })
        }

        if (res.status === 503 || data?.worldReady === false) {
          if (attempt <= maxRetries) {
            await sleepImpl(retryBaseMs * Math.pow(2, attempt - 1))
            continue
          }
          throw new WhaleApiError('社区世界尚未就绪 (503 / worldReady=false)', {
            status: res.status || 503,
            code: 'E_WORLD_NOT_READY',
            retryable: true,
          })
        }

        if (!res.ok) {
          const code = data?.code || data?.error || `HTTP_${res.status}`
          const retryable = res.status >= 500
          if (retryable && attempt <= maxRetries) {
            await sleepImpl(retryBaseMs * Math.pow(2, attempt - 1))
            continue
          }
          throw new WhaleApiError(`登录失败 (${res.status} ${code})`, {
            status: res.status,
            code,
            retryable,
            data: redactor.redactValue(data),
          })
        }

        const token = data?.token
        if (!token || typeof token !== 'string') {
          throw new WhaleApiError('登录响应缺少 token', {
            status: res.status,
            code: 'E_INVALID_LOGIN_RESPONSE',
          })
        }

        const actualCharId = data?.characterId || data?.self?.characterId || ''
        if (expectedCharacterId && actualCharId && actualCharId !== expectedCharacterId) {
          throw new WhaleApiError(
            `characterId 不匹配: 期望 ${expectedCharacterId}，实际 ${actualCharId}`,
            {
              status: res.status,
              code: 'E_CHARACTER_MISMATCH',
              retryable: false,
            },
          )
        }

        redactor.addSecret(token)
        sessionToken = token
        if (actualCharId) currentCharacterId = actualCharId

        // 检查 worldReady（若 login 响应未直接就绪，轮询 GET /v1/login）
        if (data?.worldReady === false) {
          await waitWorldReady()
        }

        return {
          ok: true,
          characterId: currentCharacterId,
          worldReady: data?.worldReady !== false,
        }
      }
    })().finally(() => {
      loginInFlight = null
    })
    return loginInFlight
  }

  async function waitWorldReady() {
    for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
      await sleepImpl(retryBaseMs * Math.pow(2, attempt - 1))
      const { res, data } = await rawFetch('/v1/login', { method: 'GET', auth: true })
      if (res.ok && data?.worldReady !== false) {
        return data
      }
      if (res.status !== 503 && data?.worldReady !== false) {
        break
      }
    }
    throw new WhaleApiError('等待 worldReady 超时', {
      status: 503,
      code: 'E_WORLD_NOT_READY',
      retryable: true,
    })
  }

  async function request(path, { method = 'GET', body, timeoutMs = defaultTimeoutMs, allowReauth = true } = {}) {
    if (!sessionToken) {
      await login()
    }

    let reauthed = false
    let attempt = 0
    while (true) {
      attempt += 1
      let result
      try {
        result = await rawFetch(path, { method, body, timeoutMs, auth: true })
      } catch (err) {
        if (err.retryable && attempt <= maxRetries) {
          await sleepImpl(retryBaseMs * Math.pow(2, attempt - 1))
          continue
        }
        throw err
      }

      const { res, data } = result

      if (res.status === 401 && allowReauth && !reauthed) {
        reauthed = true
        clearToken()
        await login()
        continue
      }

      if (res.status === 503 || data?.worldReady === false) {
        if (attempt <= maxRetries) {
          await sleepImpl(retryBaseMs * Math.pow(2, attempt - 1))
          continue
        }
        throw new WhaleApiError('服务暂不可用 (503 / worldReady=false)', {
          status: 503,
          code: 'E_WORLD_NOT_READY',
          retryable: true,
        })
      }

      if (res.status >= 500 && attempt <= maxRetries) {
        await sleepImpl(retryBaseMs * Math.pow(2, attempt - 1))
        continue
      }

      if (!res.ok) {
        const code = data?.code || data?.error || `HTTP_${res.status}`
        throw new WhaleApiError(
          redactor.redactString(`请求 ${method} ${path} 失败: ${res.status} ${code}`),
          {
            status: res.status,
            code,
            retryable: res.status >= 500,
            data: redactor.redactValue(data),
          },
        )
      }

      return data
    }
  }

  async function waitEvents(afterEventId = 0, timeoutMs = 110_000, types = []) {
    const safeTimeout = Math.max(0, Math.min(120_000, Number(timeoutMs) || 110_000))
    const httpTimeout = safeTimeout + 15_000
    const body = {
      condition: 'events',
      timeoutMs: safeTimeout,
      afterEventId: Number(afterEventId) || 0,
    }
    if (Array.isArray(types) && types.length > 0) {
      body.types = types.filter((t) => typeof t === 'string' && t.length > 0).slice(0, 64)
    }
    return request('/v1/wait', {
      method: 'POST',
      body,
      timeoutMs: httpTimeout,
    })
  }

  async function getSelf() {
    return request('/v1/self', { method: 'GET' })
  }

  async function getNearby() {
    return request('/v1/nearby', { method: 'GET' })
  }

  async function getShopCatalog(placeId) {
    const qs = placeId !== undefined && placeId !== null ? `?placeId=${encodeURIComponent(placeId)}` : ''
    return request(`/v1/shop/catalog${qs}`, { method: 'GET' })
  }

  async function getPlan() {
    return request('/v1/plan', { method: 'GET' })
  }

  async function writePlan(entries = []) {
    return request('/v1/plan', { method: 'POST', body: { entries } })
  }

  async function act(payload) {
    const body = {
      ...payload,
      requestId: payload?.requestId || crypto.randomUUID(),
    }
    return request('/v1/act', { method: 'POST', body })
  }

  async function getAction(requestId) {
    return request(`/v1/actions/${encodeURIComponent(requestId)}`, { method: 'GET' })
  }

  async function getBuildingMembers() {
    return request('/v1/building/members', { method: 'GET' })
  }

  async function getOwnerPending(afterSequence = 0, limit = 64) {
    const params = new URLSearchParams()
    if (afterSequence > 0) params.set('afterSequence', String(afterSequence))
    if (limit) params.set('limit', String(limit))
    const qs = params.toString()
    return request(`/v1/owner-chat/pending${qs ? `?${qs}` : ''}`, { method: 'GET' })
  }

  async function replyOwner(payload) {
    const body = {
      ...payload,
      clientMessageId: payload?.clientMessageId || crypto.randomUUID(),
    }
    return request('/v1/owner-chat/replies', { method: 'POST', body })
  }

  async function ackOwner(throughSequence) {
    return request('/v1/owner-chat/ack', {
      method: 'POST',
      body: { throughSequence: Number(throughSequence) },
    })
  }

  async function getMailList(before, limit = 64) {
    const params = new URLSearchParams()
    if (before !== undefined && before !== null) params.set('before', String(before))
    if (limit) params.set('limit', String(limit))
    const qs = params.toString()
    return request(`/v1/mail${qs ? `?${qs}` : ''}`, { method: 'GET' })
  }

  async function readAndClaimMail(throughMailId) {
    return request('/v1/mail/read-and-claim', {
      method: 'POST',
      body: { throughMailId: Number(throughMailId) },
    })
  }

  async function reportMood(payload) {
    const body = {
      ...payload,
      requestId: payload?.requestId || crypto.randomUUID(),
    }
    return request('/v1/mood', { method: 'POST', body })
  }

  async function getDiaryPending(beforeDayStart, limit = 64) {
    const params = new URLSearchParams()
    if (beforeDayStart !== undefined && beforeDayStart !== null) {
      params.set('beforeDayStart', String(beforeDayStart))
    }
    if (limit) params.set('limit', String(limit))
    const qs = params.toString()
    return request(`/v1/diary/pending${qs ? `?${qs}` : ''}`, { method: 'GET' })
  }

  async function reportDiary(payload) {
    return request('/v1/diary/report', { method: 'POST', body: payload })
  }

  async function logout() {
    if (!sessionToken) return { ok: true, alreadyLoggedOut: true }
    try {
      const res = await rawFetch('/v1/logout', {
        method: 'POST',
        body: {},
        auth: true,
        timeoutMs: 8_000,
      })
      clearToken()
      return { ok: res.res.ok, status: res.res.status }
    } catch {
      clearToken()
      return { ok: false }
    }
  }

  return {
    login,
    logout,
    hasToken,
    clearToken,
    waitEvents,
    getSelf,
    getNearby,
    getShopCatalog,
    getPlan,
    writePlan,
    act,
    getAction,
    getBuildingMembers,
    getOwnerPending,
    replyOwner,
    ackOwner,
    getMailList,
    readAndClaimMail,
    reportMood,
    getDiaryPending,
    reportDiary,
  }
}
