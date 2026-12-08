// 可选本地 DSH 决策适配器（零外部依赖）：
// 读取 DSH_HOME 下本地凭证签回环 cookie，调用本地 DSH (默认 http://127.0.0.1:3080)
// 的 session/create + session/prompt + session/page（专用隔离会话键 life-autonomy）。
// 绝不连 OneBot、绝不发 QQ；单轮超时 45s，任何异常返回 { ok: false, error }。

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const DEFAULT_DSH_HOME = 'C:\\xiaocong\\dsh-home'
export const DEFAULT_DSH_BASE_URL = 'http://127.0.0.1:3080'
export const DEFAULT_SESSION_KEY = 'life-autonomy-v2'
export const DEFAULT_AGENT_PRESET = 'life-autonomy'
export const DEFAULT_PLAYGROUND_DIR = 'C:\\xiaocong\\playground'
export const DEFAULT_TURN_TIMEOUT_MS = 45_000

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

/**
 * 创建本地 DSH 决策器：decider(prompt, context) -> Promise<{ ok: true, text } | { ok: false, error }>
 */
export function createDshDecider({
  baseUrl = process.env.DSH_BASE_URL || DEFAULT_DSH_BASE_URL,
  dshHome = process.env.DSH_HOME || DEFAULT_DSH_HOME,
  sessionKey = process.env.DSH_LIFE_SESSION_KEY || DEFAULT_SESSION_KEY,
  agentPreset = process.env.DSH_LIFE_PRESET ?? DEFAULT_AGENT_PRESET,
  cwd = process.env.XIAOCONG_PLAYGROUND_DIR ?? DEFAULT_PLAYGROUND_DIR,
  timeoutMs = DEFAULT_TURN_TIMEOUT_MS,
  pollMs = 600,
  fetchImpl = globalThis.fetch,
} = {}) {
  const normalizedBase = String(baseUrl).replace(/\/+$/, '')
  const authority = new URL(normalizedBase).host
  const credFile = resolveCredentialsPath(dshHome)
  let cachedCookie = null
  let activeSessionId = null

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

  return async function dshDecider(prompt) {
    if (typeof fetchImpl !== 'function') {
      return { ok: false, error: 'fetch_unavailable' }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('decider_timeout')), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    try {
      if (!activeSessionId) {
        const request = { sessionId: sessionKey }
        if (typeof agentPreset === 'string' && agentPreset.trim()) {
          request.agentPreset = agentPreset.trim()
        }
        if (typeof cwd === 'string' && cwd.trim()) {
          request.cwd = cwd.trim()
        }
        const created = await rpc(
          'session/create',
          { request },
          controller.signal,
        )
        activeSessionId = created?.sessionId || sessionKey
      }

      const beforeCursor = await getCursor(activeSessionId, controller.signal)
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
      const baseInfo = extractTurn(basePage?.records)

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
        await new Promise((r) => setTimeout(r, pollMs))
        const cur = await getCursor(activeSessionId, controller.signal)
        if (cur <= beforeCursor) continue
        const page = await rpc(
          'session/page',
          {
            request: {
              address: { kind: 'session', sessionId: activeSessionId },
              throughSeq: cur,
              maxMessages: 8,
            },
          },
          controller.signal,
        )
        const info = extractTurn(page?.records)
        const fresh = [...info.doneTurns].filter(
          (t) => baseInfo.lastTurn === null || t > baseInfo.lastTurn,
        )
        if (fresh.length === 0) continue
        const turnNum = Math.max(...fresh)
        const reply = replyOfTurn(info.events, turnNum)
        if (!reply) return { ok: false, error: 'empty_dsh_reply' }
        return { ok: true, text: reply }
      }

      return { ok: false, error: 'decider_timeout' }
    } catch (err) {
      return { ok: false, error: err?.message || 'dsh_decider_error' }
    } finally {
      clearTimeout(timer)
    }
  }
}
