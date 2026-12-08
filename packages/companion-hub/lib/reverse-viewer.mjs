import fs from 'node:fs'
import path from 'node:path'

const VALID_MODES = new Set(['auto', 'edge', 'desktop', 'qr'])

export function normalizeWatchMode(mode) {
  const m = String(mode ?? 'auto').trim().toLowerCase()
  return VALID_MODES.has(m) ? m : 'auto'
}

export class ReverseViewer {
  constructor({
    cdpPort = 9222,
    screenshotDir = 'C:\\xiaocong\\playground\\browser',
    desktopGrabberUrl = 'http://127.0.0.1:3099/grab',
    qrFilePath = 'C:\\Users\\YOUR_USER\\.anchor\\扫码.png',
    getLifeSummary = async () => '',
    getLifeSnapshot = null,
    fetchImpl = fetch,
    wsFactory = (url) => new WebSocket(url),
    clock = Date.now,
    logger = () => {},
  } = {}) {
    this.cdpPort = cdpPort
    this.screenshotDir = screenshotDir
    this.desktopGrabberUrl = desktopGrabberUrl
    this.qrFilePath = qrFilePath
    this.getLifeSummary = getLifeSummary
    this.getLifeSnapshot = getLifeSnapshot
    this.fetchImpl = fetchImpl
    this.wsFactory = wsFactory
    this.clock = clock
    this.logger = logger
    this.subscribers = new Map() // clientId -> { client, fps, mode }
    this._timer = null
    this._busy = false
    this._currentIntervalMs = 1000
  }

  subscribe(client, { fps = 1.0, mode = 'auto' } = {}) {
    const clamped = Math.min(2.0, Math.max(0.5, Number(fps) || 1.0))
    const cleanMode = normalizeWatchMode(mode)
    this.subscribers.set(client.id, { client, fps: clamped, mode: cleanMode })
    this._syncTimer()
    return { fps: clamped, mode: cleanMode }
  }

  unsubscribe(clientId) {
    this.subscribers.delete(clientId)
    this._syncTimer()
  }

  _targetIntervalMs() {
    let maxFps = 0.5
    for (const sub of this.subscribers.values()) {
      if (sub.fps > maxFps) maxFps = sub.fps
    }
    return Math.round(1000 / maxFps)
  }

  _syncTimer() {
    if (this.subscribers.size === 0) {
      if (this._timer) {
        clearInterval(this._timer)
        this._timer = null
      }
      return
    }
    const wantMs = this._targetIntervalMs()
    if (this._timer && this._currentIntervalMs === wantMs) return
    if (this._timer) clearInterval(this._timer)
    this._currentIntervalMs = wantMs
    this._timer = setInterval(() => {
      this._tick().catch((err) => this.logger(`[reverse-viewer] tick error: ${err?.message ?? err}`))
    }, wantMs)
    this._timer.unref?.()
  }

  async _tick() {
    if (this._busy || this.subscribers.size === 0) return
    this._busy = true
    try {
      const byMode = new Map()
      for (const [id, sub] of this.subscribers.entries()) {
        if (sub.client.closed) {
          this.subscribers.delete(id)
          continue
        }
        if (!byMode.has(sub.mode)) {
          byMode.set(sub.mode, await this.captureOnce({ mode: sub.mode }))
        }
        const frame = byMode.get(sub.mode)
        sub.client.sendText(JSON.stringify({ v: 1, type: 'watch.frame', ts: this.clock(), payload: frame }))
      }
      if (this.subscribers.size === 0) this._syncTimer()
    } finally {
      this._busy = false
    }
  }

  async _captureViaCdp() {
    const resp = await this.fetchImpl(`http://127.0.0.1:${this.cdpPort}/json/list`, {
      signal: AbortSignal.timeout(800),
    })
    if (!resp.ok) return null
    const list = await resp.json()
    const target = (Array.isArray(list) ? list : []).find(
      (t) => t?.type === 'page' && t.webSocketDebuggerUrl && !String(t.url || '').startsWith('devtools://'),
    )
    if (!target) return null
    const data = await new Promise((resolve, reject) => {
      const ws = this.wsFactory(target.webSocketDebuggerUrl)
      const timer = setTimeout(() => {
        try { ws.close() } catch {}
        reject(new Error('cdp_timeout'))
      }, 1500)
      const done = (err, val) => {
        clearTimeout(timer)
        try { ws.close() } catch {}
        if (err) reject(err)
        else resolve(val)
      }
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ id: 1, method: 'Page.captureScreenshot', params: { format: 'jpeg', quality: 65 } }))
      })
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data))
          if (msg.id === 1) {
            if (msg.result?.data) done(null, msg.result.data)
            else done(new Error(msg.error?.message || 'cdp_empty'))
          }
        } catch {}
      })
      ws.addEventListener('error', () => done(new Error('cdp_ws_error')))
    })
    return {
      source: 'edge-cdp',
      mediaType: 'image/jpeg',
      data,
      title: String(target.title ?? ''),
      url: String(target.url ?? '').replace(/([?&](?:token|key|secret)=)[^&]+/gi, '$1***'),
      capturedAt: this.clock(),
    }
  }

  async _captureDesktop() {
    if (!this.desktopGrabberUrl) return null
    try {
      const resp = await this.fetchImpl(this.desktopGrabberUrl, {
        signal: AbortSignal.timeout(5500),
      })
      if (!resp.ok) return null
      const body = await resp.json()
      if (!body?.ok || !body?.data) return null
      return {
        source: 'desktop',
        mediaType: body.mediaType || 'image/jpeg',
        data: body.data,
        title: '云主机实时桌面',
        url: '',
        bytes: body.bytes || 0,
        capturedAt: body.capturedAt || this.clock(),
      }
    } catch {
      return null
    }
  }

  _captureQr() {
    try {
      if (!this.qrFilePath || !fs.existsSync(this.qrFilePath)) return null
      const stat = fs.statSync(this.qrFilePath)
      const buf = fs.readFileSync(this.qrFilePath)
      const t = new Date(stat.mtimeMs).toTimeString().slice(0, 8)
      return {
        source: 'anchor-qr',
        mediaType: 'image/png',
        data: buf.toString('base64'),
        title: `Anchor 登录二维码（更新于 ${t}）`,
        url: '',
        capturedAt: Math.round(stat.mtimeMs),
      }
    } catch {
      return null
    }
  }

  _captureLatestFile() {
    try {
      if (!this.screenshotDir || !fs.existsSync(this.screenshotDir)) return null
      const files = fs
        .readdirSync(this.screenshotDir)
        .filter((f) => /\.(png|jpe?g)$/i.test(f))
        .map((f) => {
          const p = path.join(this.screenshotDir, f)
          return { p, f, mtimeMs: fs.statSync(p).mtimeMs }
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
      if (files.length === 0) return null
      const top = files[0]
      const buf = fs.readFileSync(top.p)
      const mediaType = /\.png$/i.test(top.f) ? 'image/png' : 'image/jpeg'
      return {
        source: 'browser-file',
        mediaType,
        data: buf.toString('base64'),
        title: `最近浏览留档 (${top.f})`,
        url: '',
        capturedAt: Math.round(top.mtimeMs),
      }
    } catch {
      return null
    }
  }

  async captureOnce({ mode = 'auto' } = {}) {
    const cleanMode = normalizeWatchMode(mode)
    let life = null
    if (typeof this.getLifeSnapshot === 'function') {
      try { life = await this.getLifeSnapshot() } catch {}
    }

    if (cleanMode === 'qr') {
      const qr = this._captureQr()
      if (qr) return { ...qr, life }
      return { source: 'idle', mediaType: null, data: '', title: '暂无 Anchor 扫码图', summary: life?.summary || '', life, capturedAt: this.clock() }
    }

    if (cleanMode === 'desktop') {
      const desk = await this._captureDesktop()
      if (desk) return { ...desk, life }
      return { source: 'idle', mediaType: null, data: '', title: '桌面抓帧代理未在交互会话就绪', summary: life?.summary || '', life, capturedAt: this.clock() }
    }

    if (cleanMode === 'edge') {
      try {
        const cdp = await this._captureViaCdp()
        if (cdp) return { ...cdp, life }
      } catch {}
      const file = this._captureLatestFile()
      if (file) return { ...file, life }
      return { source: 'idle', mediaType: null, data: '', title: '小丛未打开浏览器', summary: life?.summary || '', life, capturedAt: this.clock() }
    }

    // auto: Edge CDP → 实时桌面 → 浏览留档 → idle
    try {
      const cdp = await this._captureViaCdp()
      if (cdp) return { ...cdp, life }
    } catch {}
    const desk = await this._captureDesktop()
    if (desk) return { ...desk, life }
    const file = this._captureLatestFile()
    if (file) return { ...file, life }
    let summary = life?.summary ? String(life.summary) : ''
    if (!summary) {
      try { summary = String((await this.getLifeSummary()) ?? '') } catch {}
    }
    return {
      source: 'idle',
      mediaType: null,
      data: '',
      title: '小丛未打开浏览器',
      summary,
      life,
      capturedAt: this.clock(),
    }
  }

  stop() {
    this.subscribers.clear()
    this._syncTimer()
  }
}
