import { loadSecretJson } from './security.mjs'

const DEFAULT_MODEL = 'gemini-2.5-flash-native-audio-preview'
const DEFAULT_MAX_SEC = 900
const RMB_PER_MIN = 0.25

export class GeminiLiveManager {
  constructor({
    secretFile = 'C:\\xiaocong\\secrets\\gemini.json',
    apiKey = '',
    model = '',
    maxSessionSec = DEFAULT_MAX_SEC,
    wsFactory = null,
    clock = Date.now,
    logger = () => {},
  } = {}) {
    this.secretFile = secretFile
    this.overrideKey = String(apiKey ?? '').trim()
    this.overrideModel = String(model ?? '').trim()
    this.maxSessionSec = Math.max(60, Number(maxSessionSec) || DEFAULT_MAX_SEC)
    this.wsFactory = wsFactory
    this.clock = clock
    this.logger = logger

    this._ws = null
    this._client = null
    this._active = false
    this._startedAt = 0
    this._fuseTimer = null
    this._tickTimer = null
    this._textBuffer = ''
    this._onTurnText = null
    this._onStop = null
  }

  _resolveConfig() {
    const sec = loadSecretJson(this.secretFile)
    const key = String(this.overrideKey || process.env.GEMINI_API_KEY || sec?.apiKey || '').trim()
    const mdl = String(this.overrideModel || process.env.GEMINI_LIVE_MODEL || sec?.model || DEFAULT_MODEL).trim()
    return { apiKey: key, model: mdl }
  }

  isConfigured() {
    return Boolean(this._resolveConfig().apiKey)
  }

  status() {
    const { apiKey, model } = this._resolveConfig()
    const elapsedSec = this._active && this._startedAt ? Math.max(0, Math.round((this.clock() - this._startedAt) / 1000)) : 0
    const estimatedRmb = Number(((elapsedSec / 60) * RMB_PER_MIN).toFixed(2))
    return {
      configured: Boolean(apiKey),
      active: this._active,
      model,
      startedAt: this._startedAt || null,
      elapsedSec,
      maxSessionSec: this.maxSessionSec,
      estimatedRmb,
    }
  }

  _clearTimers() {
    if (this._fuseTimer) {
      clearTimeout(this._fuseTimer)
      this._fuseTimer = null
    }
    if (this._tickTimer) {
      clearInterval(this._tickTimer)
      this._tickTimer = null
    }
  }

  async start({ client = null, systemInstruction = '', maxSessionSec, onTurnText = null, onStop = null } = {}) {
    const { apiKey, model } = this._resolveConfig()
    if (!apiKey) {
      return {
        ok: false,
        reason: 'gemini_key_missing',
        message: '尚未配置 Gemini API Key（可在云端 C:\\xiaocong\\secrets\\gemini.json 填入 apiKey 后启用方案 B）',
      }
    }
    if (this._active) {
      return { ok: true, state: this.status() }
    }

    const limitSec = Math.max(60, Number(maxSessionSec || this.maxSessionSec) || DEFAULT_MAX_SEC)
    this.maxSessionSec = limitSec
    this._client = client
    this._onTurnText = onTurnText
    this._onStop = onStop
    this._textBuffer = ''
    this._startedAt = this.clock()

    const wsUrl = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.BidiGenerateContent?key=${encodeURIComponent(apiKey)}`
    const ws = this.wsFactory ? this.wsFactory(wsUrl) : new WebSocket(wsUrl)
    this._ws = ws
    this._active = true

    const setupPayload = {
      setup: {
        model: `models/${model}`,
        generationConfig: {
          responseModalities: ['TEXT'],
        },
        systemInstruction: {
          parts: [{ text: String(systemInstruction || '你是小丛，性格自然松弛，用简短口语陪主人聊天看画面。') }],
        },
      },
    }

    const sendSetup = () => {
      try {
        ws.send(JSON.stringify(setupPayload))
      } catch (err) {
        this.logger('gemini live setup error', err?.message || err)
      }
    }

    if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('open', sendSetup)
      ws.addEventListener('message', (ev) => this._handleUpstreamMessage(ev.data))
      ws.addEventListener('close', () => {
        if (this._active) this.stop('upstream_closed')
      })
      ws.addEventListener('error', () => {
        if (this._active) this.stop('upstream_error')
      })
    } else if (typeof ws.on === 'function') {
      ws.on('open', sendSetup)
      ws.on('message', (data) => this._handleUpstreamMessage(data))
      ws.on('close', () => {
        if (this._active) this.stop('upstream_closed')
      })
      ws.on('error', () => {
        if (this._active) this.stop('upstream_error')
      })
    }

    this._fuseTimer = setTimeout(() => {
      this.stop('max_duration_fuse')
    }, limitSec * 1000)

    this._tickTimer = setInterval(() => {
      if (this._active && this._client && typeof this._client.sendJson === 'function') {
        this._client.sendJson({ v: 1, type: 'live.state', ts: this.clock(), payload: this.status() })
      }
    }, 15_000)

    return { ok: true, state: this.status() }
  }

  _handleUpstreamMessage(raw) {
    try {
      const txt = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '')
      const msg = JSON.parse(txt)
      const parts = msg?.serverContent?.modelTurn?.parts
      if (Array.isArray(parts)) {
        for (const pt of parts) {
          if (typeof pt?.text === 'string' && pt.text) this._textBuffer += pt.text
        }
      }
      if (msg?.serverContent?.turnComplete) {
        const finalTxt = this._textBuffer.trim()
        this._textBuffer = ''
        if (finalTxt && typeof this._onTurnText === 'function') {
          Promise.resolve(this._onTurnText(finalTxt)).catch(() => {})
        }
      }
    } catch {}
  }

  sendAudio(b64Pcm, mimeType = 'audio/pcm;rate=16000') {
    if (!this._active || !this._ws || !b64Pcm) return false
    try {
      this._ws.send(JSON.stringify({
        realtimeInput: {
          mediaChunks: [{ mimeType, data: String(b64Pcm) }],
        },
      }))
      return true
    } catch {
      return false
    }
  }

  sendFrame(b64Jpeg, mimeType = 'image/jpeg') {
    if (!this._active || !this._ws || !b64Jpeg) return false
    try {
      this._ws.send(JSON.stringify({
        realtimeInput: {
          mediaChunks: [{ mimeType, data: String(b64Jpeg) }],
        },
      }))
      return true
    } catch {
      return false
    }
  }

  stop(reason = 'user_stopped') {
    const wasActive = this._active
    this._active = false
    this._clearTimers()
    const ws = this._ws
    this._ws = null
    try {
      if (ws && typeof ws.close === 'function') ws.close()
    } catch {}
    const st = this.status()
    const cb = this._onStop
    this._onStop = null
    this._onTurnText = null
    this._client = null
    if (wasActive && typeof cb === 'function') {
      try { cb({ reason, state: st }) } catch {}
    }
    return { ok: true, reason, state: st }
  }
}
