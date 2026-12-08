import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { stripFeelAndInternal } from './tts-adapter.mjs'

export class BrainBridge {
  constructor({
    dshBaseUrl = 'http://127.0.0.1:3080',
    lifeUrl = 'http://127.0.0.1:3090',
    dshTurnModulePath = 'C:\\xiaocong\\dsh-home\\profiles\\web\\node_modules\\xiaocong-bridge\\lib\\dsh-turn.mjs',
    dshCwd = 'C:\\xiaocong\\playground',
    agentPreset = 'qq-guest',
    mapPath = 'C:\\xiaocong\\dsh-home\\xiaocong-bridge\\hub-dsh-sessions.json',
    memorySync = null,
    turnImpl = null,
    fetchImpl = fetch,
    logger = () => {},
  } = {}) {
    this.dshBaseUrl = dshBaseUrl
    this.lifeUrl = lifeUrl
    this.dshTurnModulePath = dshTurnModulePath
    this.dshCwd = dshCwd
    this.agentPreset = agentPreset
    this.mapPath = mapPath
    this.memorySync = memorySync
    this.turnImpl = turnImpl
    this.fetchImpl = fetchImpl
    this.logger = logger
    this._client = null
  }

  async _fetchJsonSafe(endpoint) {
    try {
      const resp = await this.fetchImpl(`${this.lifeUrl}${endpoint}`, {
        signal: AbortSignal.timeout(1500),
      })
      if (!resp.ok) return null
      return await resp.json()
    } catch {
      return null
    }
  }

  async getLifeState() {
    const [stateData, summaryData, statusData] = await Promise.all([
      this._fetchJsonSafe('/state'),
      this._fetchJsonSafe('/state/summary'),
      this._fetchJsonSafe('/life/status'),
    ])
    const thoughtsRaw = Array.isArray(statusData?.activeThoughts) ? statusData.activeThoughts : []
    const activeThoughts = thoughtsRaw
      .slice(0, 3)
      .map((t) => (typeof t === 'string' ? t : t?.summary || t?.content || ''))
      .filter(Boolean)
    const firstAct = Array.isArray(statusData?.recentActions) ? statusData.recentActions[0] : null
    return {
      band: stateData?.mood?.band || 'calm',
      moodScore: Number(stateData?.mood?.moodScore ?? 0),
      energy: stateData?.energy ?? stateData?.body?.energy ?? null,
      sleepiness: stateData?.sleepiness ?? stateData?.body?.sleepiness ?? null,
      summary: String(summaryData?.summary ?? summaryData?.text ?? ''),
      isSleeping: Boolean(statusData?.isSleeping),
      foregroundTitle: String(statusData?.foregroundActivity?.title ?? ''),
      backgroundTitle: String(statusData?.backgroundActivity?.title ?? ''),
      activeThoughts,
      recentAction: firstAct ? `${firstAct.localTime || ''} ${firstAct.title || firstAct.action || ''}`.trim() : '',
    }
  }

  async _getClient() {
    if (this._client) return this._client
    const mod = await import(pathToFileURL(path.resolve(this.dshTurnModulePath)).href)
    const { DshTurnClient } = mod
    this._client = new DshTurnClient({
      baseUrl: this.dshBaseUrl,
      cwd: this.dshCwd,
      agentPreset: this.agentPreset,
      mapPath: this.mapPath,
      logger: this.logger,
    })
    return this._client
  }

  async chatTurn({ text = '', images = [], isAutoComment = false, deviceName = '', appTitle = '' } = {}) {
    const mood = await this.getLifeState()
    let recalled = ''
    if (!isAutoComment && this.memorySync && typeof this.memorySync.recall === 'function') {
      recalled = await this.memorySync.recall({ queryText: text })
    }
    const lines = []
    if (isAutoComment) {
      lines.push(
        `[陪看观察 · 设备:${deviceName || '屏幕'}${appTitle ? ' · ' + appTitle : ''}]` +
          (mood.summary ? ` 当前状态: ${mood.summary}` : ''),
      )
      lines.push('对方没有说话，只是画面发生了明显变化。想自然吐槽或插一句就简短说一两句；没必要开口就只输出 [SILENT]。')
    } else {
      lines.push(
        `[陪看/连麦 · 设备:${deviceName || '语音'}${images.length > 0 ? ' · 已附带对方此刻的屏幕画面' : ''}]` +
          (mood.summary ? ` 当前状态: ${mood.summary}` : ''),
      )
      if (recalled) lines.push(recalled)
      lines.push(`[主人]: ${text || '(只发了画面)'}`)
    }
    const prompt = lines.join('\n')

    let rawReply = ''
    if (typeof this.turnImpl === 'function') {
      const res = await this.turnImpl({ session_key: 'hub:owner', text: prompt, images })
      rawReply = String(res?.reply ?? '')
    } else {
      const client = await this._getClient()
      const res = await client.turn({ session_key: 'hub:owner', text: prompt, images })
      rawReply = String(res?.reply ?? '')
    }
    const stripped = stripFeelAndInternal(rawReply)
    return {
      reply: stripped.text,
      silent: stripped.silent || !stripped.text,
      feel: stripped.feel,
      mood,
    }
  }
}
