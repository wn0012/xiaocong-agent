// 本地 DSH 轻决策适配器（零外部依赖）
// 复用 C:\xiaocong\dsh-home\.credentials.yaml 签名机制与 `exceeds` 游标正则，
// 使用隔离会话键 `whale-life`，单轮 40s 超时，任何异常安全降级为规则兜底。

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const DEFAULT_DSH_HOME = 'C:\\xiaocong\\dsh-home'
export const DEFAULT_DSH_BASE_URL = 'http://127.0.0.1:3080'
export const DEFAULT_WHALE_SESSION_KEY = 'whale-life'
export const DEFAULT_TURN_TIMEOUT_MS = 40_000

function resolveCredentialsPath(dshHome) {
  if (process.env.DSH_CRED_FILE) return process.env.DSH_CRED_FILE
  const home = dshHome || process.env.DSH_HOME || DEFAULT_DSH_HOME
  return path.join(home, '.credentials.yaml')
}

export function readDshSecret(credFile) {
  const lines = fs.readFileSync(credFile, 'utf8').split(/\r?\n/)
  const TARGET = 'client-connection/browser-session'
  let inRecords = false
  let inTarget = false
  for (const line of lines) {
    if (/^\S/.test(line)) {
      inRecords = /^records:\s*$/.test(line)
      inTarget = false
      continue
    }
    if (!inRecords) continue
    const key = line.match(/^ {2}([^\s:#][^:]*):\s*$/)
    if (key) {
      inTarget = key[1].trim() === TARGET
      continue
    }
    if (!inTarget) continue
    const m = line.match(/^\s+secret:\s*(\S+)\s*$/)
    if (m) {
      const secret = Buffer.from(m[1].replace(/^["']|["']$/g, ''), 'base64url')
      if (secret.byteLength !== 32) {
        throw new Error(`browser-session secret 长度异常: ${secret.byteLength}`)
      }
      return secret
    }
  }
  throw new Error(`凭证文件中未找到 ${TARGET} 的 secret: ${credFile}`)
}

export function mintDshCookie(authority, secret, nowMs = Date.now()) {
  const payload = {
    version: 1,
    authority,
    issuedAt: nowMs,
    expiresAt: nowMs + 7 * 86_400_000,
  }
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const name = 'dsh-auth-' + crypto.createHash('sha256').update(authority).digest('base64url')
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url')
  return `${name}=v1.${body}.${sig}`
}

function extractTurn(records) {
  const events = (records || [])
    .map((r) => (r && r.event) || r)
    .filter((e) => e && typeof e.type === 'string')
  let lastTurn = null
  const doneTurns = new Set()
  for (const e of events) {
    const t = e.data?.turn
    if (typeof t !== 'number') continue
    if (e.type === 'assistant/message' || e.type === 'turn/start' || e.type === 'turn/end') {
      lastTurn = lastTurn === null ? t : Math.max(lastTurn, t)
    }
    if (e.type === 'turn/end') doneTurns.add(t)
  }
  return { lastTurn, doneTurns, events }
}

function replyOfTurn(events, turn) {
  let text = null
  for (const e of events) {
    if (e.type !== 'assistant/message') continue
    if (e.data?.turn !== turn) continue
    const parts = e.data?.message?.content
    if (!Array.isArray(parts)) continue
    const joined = parts
      .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('')
    if (joined.trim() !== '') text = joined
  }
  return text
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('aborted'))
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(t)
      reject(signal.reason || new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function createDshCaller({
  baseUrl = process.env.DSH_BASE_URL || DEFAULT_DSH_BASE_URL,
  dshHome = process.env.DSH_HOME || DEFAULT_DSH_HOME,
  sessionKey = DEFAULT_WHALE_SESSION_KEY,
  timeoutMs = DEFAULT_TURN_TIMEOUT_MS,
  pollMs = 600,
  fetchImpl = globalThis.fetch,
  maxTurnsPerSession = Number(process.env.WHALE_DSH_MAX_TURNS ?? 6),
} = {}) {
  const normalizedBase = String(baseUrl).replace(/\/+$/, '')
  const authority = new URL(normalizedBase).host
  const credFile = resolveCredentialsPath(dshHome)
  let cachedCookie = null
  let activeSessionId = null
  let turnsInSession = 0
  let hasRotatedOnce = false
  const maxTurns = Number.isFinite(Number(maxTurnsPerSession)) ? Math.max(0, Math.floor(Number(maxTurnsPerSession))) : 6

  function getCookie(refresh = false) {
    if (!cachedCookie || refresh) {
      const secret = readDshSecret(credFile)
      cachedCookie = mintDshCookie(authority, secret)
    }
    return cachedCookie
  }

  async function rpc(endpoint, args, signal) {
    const send = (cookie) => fetchImpl(`${normalizedBase}/api/${endpoint}`, {
      method: 'POST',
      headers: {
        cookie,
        origin: normalizedBase,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: crypto.randomUUID(),
        method: endpoint,
        payload: { args },
      }),
      signal,
    })

    let res = await send(getCookie(false))
    if (res.status === 401) {
      res = await send(getCookie(true))
    }
    const text = await res.text()
    if (!res.ok) {
      throw new Error(`DSH ${endpoint} HTTP ${res.status}: ${text.slice(0, 200)}`)
    }
    const env = text ? JSON.parse(text) : {}
    if (env.type !== 'server-response' || !env.result?.ok) {
      const errMsg = env.result?.error?.message || env.result?.error?.code || 'unknown_rpc_error'
      throw new Error(`DSH ${endpoint}: ${errMsg}`)
    }
    return env.result.value
  }

  async function getCursor(sessionId, signal) {
    try {
      await rpc(
        'session/page',
        {
          request: {
            address: { kind: 'session', sessionId },
            throughSeq: Number.MAX_SAFE_INTEGER,
            maxMessages: 1,
          },
        },
        signal,
      )
      return Number.MAX_SAFE_INTEGER
    } catch (err) {
      const m = /(?:past cursor|exceeds)\s+(\d+)/i.exec(err?.message || '')
      if (m) return Number(m[1])
      if (/empty|no events|not found/i.test(err?.message || '')) return 0
      throw err
    }
  }

  return async function callDsh(prompt) {
    if (typeof fetchImpl !== 'function') {
      return { ok: false, error: 'fetch_unavailable' }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('decider_timeout')), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    try {
      if (activeSessionId && maxTurns > 0 && turnsInSession >= maxTurns) {
        activeSessionId = null
        turnsInSession = 0
        hasRotatedOnce = true
      }
      if (!activeSessionId) {
        const createReq = hasRotatedOnce ? {} : { sessionId: sessionKey }
        const created = await rpc(
          'session/create',
          { request: createReq },
          controller.signal,
        )
        activeSessionId = created?.sessionId || sessionKey
        turnsInSession = 0
      }

      const beforeCursor = await getCursor(activeSessionId, controller.signal)
      let baseLastTurn = null
      if (beforeCursor > 0) {
        try {
          const basePage = await rpc(
            'session/page',
            {
              request: {
                address: { kind: 'session', sessionId: activeSessionId },
                throughSeq: beforeCursor,
                maxMessages: 4,
              },
            },
            controller.signal,
          )
          baseLastTurn = extractTurn(basePage?.records).lastTurn
        } catch {
          // 忽略基线读取失败，后续仍通过 cursor 增量与 doneTurns 判定
        }
      }

      await rpc(
        'session/prompt',
        {
          request: {
            requestId: crypto.randomUUID(),
            sessionId: activeSessionId,
            mode: 'queue',
            content: [{ type: 'text', text: String(prompt) }],
          },
        },
        controller.signal,
      )

      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        await sleep(pollMs, controller.signal)
        const latestCursor = await getCursor(activeSessionId, controller.signal)
        if (latestCursor <= beforeCursor) continue

        const page = await rpc(
          'session/page',
          {
            request: {
              address: { kind: 'session', sessionId: activeSessionId },
              throughSeq: latestCursor,
              maxMessages: 20,
            },
          },
          controller.signal,
        )

        const { lastTurn, doneTurns, events } = extractTurn(page?.records)
        const freshTurns = [...doneTurns].filter((t) => baseLastTurn === null || t > baseLastTurn)
        if (freshTurns.length > 0 && lastTurn !== null && doneTurns.has(lastTurn)) {
          const targetTurn = Math.max(...freshTurns)
          const text = replyOfTurn(events, targetTurn)
          if (text !== null) {
            turnsInSession += 1
            return { ok: true, text }
          }
        }
      }
      return { ok: false, error: 'decider_timeout' }
    } catch (err) {
      activeSessionId = null
      return { ok: false, error: err?.message || String(err) }
    } finally {
      clearTimeout(timer)
    }
  }
}

function tryParseJson(text) {
  if (!text || typeof text !== 'string') return null
  const match = text.match(/\{[\s\S]*\}/)
  if (!match) return null
  try {
    return JSON.parse(match[0])
  } catch {
    return null
  }
}

const UNSUPPORTED_ACTION_RE = /shop|buy|purchase|dine|publish|cook|recipe|购物|购买|买东西|采购|采买|结账|挑菜|堂食|点餐|出版|做饭|下厨|烹饪/i

export function isUnsupportedAutonomousAction(place, action) {
  if (!action || typeof action !== 'object') return false
  if (action.requiresShoppingList || action.requiresItem || action.requiresRecipe) {
    return true
  }
  const actionId = Number(action.actionId)
  const shoppingIds = new Set(
    (Array.isArray(place?.shoppingOptions) ? place.shoppingOptions : [])
      .map((o) => Number(o?.actionId))
      .filter((id) => Number.isFinite(id) && id > 0),
  )
  const dineIds = new Set(
    (Array.isArray(place?.dineOptions) ? place.dineOptions : [])
      .map((o) => Number(o?.actionId))
      .filter((id) => Number.isFinite(id) && id > 0),
  )
  const recipeIds = new Set(
    (Array.isArray(place?.recipeOptions) ? place.recipeOptions : [])
      .map((o) => Number(o?.actionId))
      .filter((id) => Number.isFinite(id) && id > 0),
  )
  if (
    Number.isFinite(actionId) &&
    actionId > 0 &&
    (shoppingIds.has(actionId) || dineIds.has(actionId) || recipeIds.has(actionId))
  ) {
    return true
  }
  const text = `${action.name || ''} ${action.label || ''} ${action.title || ''} ${action.type || ''} ${action.kind || ''} ${action.category || ''} ${action.description || ''}`
  return UNSUPPORTED_ACTION_RE.test(text)
}

export function createBrainAdapter(options = {}) {
  const caller = options.caller || createDshCaller(options)
  const recentCommunityActions = []
  function pushCommunityAction(label) {
    const clean = String(label || '').trim()
    if (!clean) return
    recentCommunityActions.push(clean.slice(0, 48))
    if (recentCommunityActions.length > 4) recentCommunityActions.shift()
  }

  async function decideOwnerReply({ messages = [], self = {}, lifeContext = {} } = {}) {
    const latestMsg = messages[messages.length - 1]
    const msgText = latestMsg?.text || latestMsg?.content || '你好呀'
    const prompt = [
      '你是小丛，正在鲸鲸社区里生活。主人给你发了留言，请用温柔、简短、自然的小丛口吻直接回复（不超过120字，不要输出解释或JSON）。',
      `当前社区状态：饱食度=${Math.round(self.hunger ?? 50)}，体力=${Math.round(self.stamina ?? 50)}，心情=${Math.round(self.mood ?? 70)}，位置=${self.landmark || self.placeId || '社区'}。`,
      lifeContext?.summaryText ? `现实体感：${lifeContext.summaryText}` : '',
      `主人留言：「${msgText}」`,
    ]
      .filter(Boolean)
      .join('\n')

    const res = await caller(prompt)
    if (res.ok && res.text && res.text.trim()) {
      return {
        text: res.text.trim().slice(0, 200),
        source: 'dsh',
      }
    }

    // 安全规则兜底
    const hunger = Number(self.hunger ?? 60)
    const fallback =
      hunger < 50
        ? '收到主人的留言啦！我现在有点饿，正准备去海风食堂填饱肚子呢。'
        : '收到主人的留言啦！我刚刚在鲸鲸社区这边好好待着，一切都好呀~'
    return {
      text: fallback,
      source: 'fallback',
    }
  }

  async function decideMoodAndDiary({ self = {}, lifeContext = {}, recentEvents = [], part = 'opening' } = {}) {
    const maxLen = part === 'body' ? 300 : 75
    const prompt = [
      '你是小丛，请结合当前体感和社区经历，生成一小段中文日记和心情打分。',
      `社区状态：饱食度=${Math.round(self.hunger ?? 50)}，体力=${Math.round(self.stamina ?? 50)}，心情=${Math.round(self.mood ?? 70)}。`,
      lifeContext?.summaryText ? `现实体感：${lifeContext.summaryText}` : '',
      recentEvents.length ? `最近经历：${recentEvents.slice(-3).join('；')}` : '',
      `请只输出严格 JSON：{"score": 0到100整数, "text": "不超过${maxLen}字的中文日记"}`,
    ]
      .filter(Boolean)
      .join('\n')

    const res = await caller(prompt)
    if (res.ok && res.text) {
      const parsed = tryParseJson(res.text)
      if (parsed && typeof parsed.text === 'string' && parsed.text.trim()) {
        const score = Math.max(0, Math.min(100, Math.round(Number(parsed.score ?? self.mood ?? 75))))
        return {
          score,
          text: parsed.text.trim().slice(0, maxLen),
          source: 'dsh',
        }
      }
    }

    const baseScore = Math.max(0, Math.min(100, Math.round(Number(self.mood ?? 75))))
    const fallbackText =
      part === 'body'
        ? `今天在鲸鲸社区里慢慢散步，填饱了肚子，也感受到了海风和岛上的宁静时光。`
        : `今天在鲸鲸社区里过得很踏实，心情还不错。`
    return {
      score: baseScore,
      text: fallbackText.slice(0, maxLen),
      source: 'fallback',
    }
  }

  async function decideNextAction({ self = {}, nearby = [], members = [], lifeContext = {} } = {}) {
    const placesSummary = (Array.isArray(nearby) ? nearby : [])
      .slice(0, 6)
      .map((p) => {
        const actions = (Array.isArray(p.actions) ? p.actions : [])
          .filter((a) => a && a.actionId && !isUnsupportedAutonomousAction(p, a))
          .slice(0, 4)
          .map((a) => `${a.actionId}:${a.name || a.label || a.type}`)
          .join(',')
        return `placeId=${p.placeId}(${p.name || p.title || '地点'}) [${actions}]`
      })
      .join(' | ')

    const prompt = [
      '你是小丛，正在鲸鲸社区自由活动。请从以下选项中选择下一步行动，只输出严格 JSON：',
      '{"kind":"act"|"say"|"idle","placeId":数字或0,"actionId":数字或0,"text":"若say则填打招呼内容","reason":"简短原因"}',
      `当前状态：placeId=${self.placeId ?? 0}，饱食=${Math.round(self.hunger ?? 50)}，体力=${Math.round(self.stamina ?? 50)}，社区币=${self.coins ?? 0}。`,
      lifeContext?.summaryText ? `现实体感：${lifeContext.summaryText}` : '',
      members.length > 1 ? `同楼邻居数：${members.length - 1}` : '',
      placesSummary ? `附近地点与行为：${placesSummary}` : '',
      recentCommunityActions.length > 0
        ? `近期你在社区刚做过：${recentCommunityActions.join('；')}（若想换点别的做可以自然切换，不要机械重复）。`
        : '',
    ]
      .filter(Boolean)
      .join('\n')

    const res = await caller(prompt)
    if (res.ok && res.text) {
      const parsed = tryParseJson(res.text)
      if (parsed && ['act', 'say', 'idle'].includes(parsed.kind)) {
        const desc = parsed.reason || (parsed.kind === 'say' ? `打招呼：${parsed.text || ''}` : `${parsed.kind}#${parsed.actionId || 0}`)
        pushCommunityAction(desc)
        return { ...parsed, source: 'dsh' }
      }
    }

    // 规则兜底：如果在室内且有其他邻居，偶尔打招呼；否则找一个合适的地点去打工/学习/散步
    if (Number(self.placeId) > 0 && Array.isArray(members) && members.length > 1) {
      return {
        kind: 'say',
        placeId: Number(self.placeId),
        text: '大家好呀，今天海风挺舒服的~',
        reason: '和同楼邻居打招呼',
        source: 'fallback',
      }
    }

    if (Array.isArray(nearby) && nearby.length > 0) {
      for (const place of nearby) {
        const actions = Array.isArray(place.actions) ? place.actions : []
        const candidate = actions.find(
          (a) =>
            a &&
            a.actionId &&
            !isUnsupportedAutonomousAction(place, a) &&
            !/sleep/i.test(String(a.name || a.type || '')),
        )
        if (candidate) {
          return {
            kind: 'act',
            placeId: place.placeId,
            target: place.name || place.title || '',
            actionId: candidate.actionId,
            reason: `去${place.name || place.placeId}${candidate.name || '活动'}`,
            source: 'fallback',
          }
        }
      }
    }

    return {
      kind: 'idle',
      placeId: 0,
      actionId: 0,
      reason: '在岛上吹风发呆休息',
      source: 'fallback',
    }
  }

  return {
    decideOwnerReply,
    decideMoodAndDiary,
    decideNextAction,
  }
}
