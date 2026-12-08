export class FishAudioAsrProvider {
  constructor({
    apiKey = '',
    model = 'transcribe-2-pro',
    endpoint = 'https://api.fish.audio/v1/asr',
    fetchImpl = fetch,
  } = {}) {
    this.name = 'fish-asr'
    this.apiKey = String(apiKey ?? '').trim()
    this.model = model
    this.endpoint = endpoint
    this.fetchImpl = fetchImpl
  }

  isConfigured() {
    return Boolean(this.apiKey)
  }

  async transcribe({ buffer, mimeType = 'audio/webm', language = 'zh', durationSec = 0 } = {}) {
    if (!this.isConfigured()) throw new Error('fish_asr_not_configured')
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('empty_audio')

    const cleanMime = String(mimeType || 'audio/webm').split(';')[0].trim() || 'audio/webm'
    const ext = cleanMime.includes('wav') ? 'wav' : cleanMime.includes('ogg') ? 'ogg' : cleanMime.includes('mp4') ? 'm4a' : 'webm'
    const form = new FormData()
    form.append('audio', new Blob([buffer], { type: cleanMime }), `utterance.${ext}`)
    if (language) form.append('language', String(language))
    form.append('ignore_timestamps', 'true')

    const resp = await this.fetchImpl(this.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        model: this.model,
      },
      body: form,
    })
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '')
      throw new Error(`fish_asr_http_${resp.status}:${errText.slice(0, 120)}`)
    }
    const json = await resp.json()
    return {
      text: String(json?.text ?? '').trim(),
      durationSec: Number(json?.duration ?? durationSec ?? 0),
    }
  }
}

export class AsrManager {
  constructor({ provider = null } = {}) {
    this.provider = provider
    this.totalDurationSec = 0
    this.totalCalls = 0
  }

  isConfigured() {
    return Boolean(this.provider?.isConfigured?.())
  }

  status() {
    return {
      configured: this.isConfigured(),
      provider: this.provider?.name || null,
      model: this.provider?.model || null,
      totalDurationSec: Number(this.totalDurationSec.toFixed(1)),
      totalCalls: this.totalCalls,
    }
  }

  async transcribe({ buffer, mimeType = 'audio/webm', language = 'zh', durationSec = 0 } = {}) {
    if (!this.isConfigured()) throw new Error('asr_not_configured')
    const res = await this.provider.transcribe({ buffer, mimeType, language, durationSec })
    this.totalCalls += 1
    const sec = Number(res?.durationSec || durationSec || 0)
    if (Number.isFinite(sec) && sec > 0) this.totalDurationSec += sec
    return {
      text: String(res?.text ?? '').trim(),
      durationSec: sec,
    }
  }
}
