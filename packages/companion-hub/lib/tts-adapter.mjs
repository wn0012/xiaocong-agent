import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const MINIMAX_DEFAULT = {
  endpoint: 'https://api.minimaxi.com/v1/t2a_v2',
  model: 'speech-2.8-hd',
  voiceId: 'Chinese (Mandarin)_BashfulGirl',
  pitch: 0,
  vol: 1.0,
}

export function stripFeelAndInternal(raw) {
  let feel = null
  const text = String(raw ?? '')
  const cleaned = text
    .replace(/\[\[feel:([^\]]+)\]\]/gi, (_, body) => {
      const parsed = {}
      for (const part of body.split(',')) {
        const [k, v] = part.split('=').map((s) => s.trim())
        if (!k || v === undefined) continue
        parsed[k] = k === 'r' ? v : Number(v)
      }
      feel = parsed
      return ''
    })
    .replace(/\[SILENT\]/gi, '')
    .trim()
  return { text: cleaned, feel, silent: /\[SILENT\]/i.test(text) && !cleaned }
}

const MINIMAX_INTERJECTIONS = new Set([
  'laughs', 'chuckle', 'coughs', 'clear-throat', 'groans', 'breath', 'pant',
  'inhale', 'exhale', 'gasps', 'sniffs', 'sighs', 'snorts', 'burps',
  'lip-smacking', 'humming', 'hissing', 'emm', 'sneezes', 'yawns',
])

const TO_MINIMAX_ALIAS = {
  laugh: 'laughs',
  sigh: 'sighs',
  cough: 'coughs',
  gasp: 'gasps',
  yawn: 'yawns',
  hmm: 'emm',
  um: 'emm',
  snort: 'snorts',
  groan: 'groans',
  sniff: 'sniffs',
  sneeze: 'sneezes',
}

const TO_FISH_ALIAS = {
  laughs: 'laugh',
  sighs: 'sigh',
  coughs: 'cough',
  gasps: 'gasp',
  yawns: 'yawn',
  emm: 'hmm',
  'clear-throat': 'clear throat',
}

export function adaptExpressionTags(rawText, provider) {
  let text = String(rawText ?? '')
  text = text
    .replace(/（([a-zA-Z][a-zA-Z0-9_-]{1,24})）/g, '($1)')
    .replace(/【([a-zA-Z][a-zA-Z0-9_-]{1,24})】/g, '[$1]')

  if (provider === 'minimax') {
    let hasInlineTags = /<#\s*[\d.]+\s*#>/.test(text)
    text = text.replace(/([(\[])([a-zA-Z][a-zA-Z0-9_-]{1,24})([)\]])/g, (full, open, rawTag, close) => {
      if ((open === '(' && close !== ')') || (open === '[' && close !== ']')) return full
      const lower = rawTag.toLowerCase()
      const canonical = MINIMAX_INTERJECTIONS.has(lower) ? lower : TO_MINIMAX_ALIAS[lower]
      if (canonical) {
        hasInlineTags = true
        return ` (${canonical}) `
      }
      if (open === '[') return ' '
      return full
    })
    text = text.replace(/<\/?([a-zA-Z][a-zA-Z0-9_-]{0,24})>/g, ' ')
    text = text.replace(/[ \t]{2,}/g, ' ').trim()
    return { text, hasInlineTags }
  }

  if (provider === 'fish') {
    let hasInlineTags = false
    text = text.replace(/<#\s*[\d.]+\s*#>/g, '……')
    text = text.replace(/\(([a-zA-Z][a-zA-Z0-9_-]{1,24})\)/g, (full, rawTag) => {
      const lower = rawTag.toLowerCase()
      if (MINIMAX_INTERJECTIONS.has(lower) || TO_MINIMAX_ALIAS[lower]) {
        hasInlineTags = true
        return ` [${TO_FISH_ALIAS[lower] || lower}] `
      }
      return full
    })
    text = text.replace(/\[([a-zA-Z][a-zA-Z0-9_ -]{1,32})\]/g, (_, rawTag) => {
      const lower = rawTag.trim().toLowerCase()
      hasInlineTags = true
      return `[${TO_FISH_ALIAS[lower] || lower}]`
    })
    text = text.replace(/<([a-zA-Z][a-zA-Z0-9_-]{1,24})>/g, (full, rawTag, offset, str) => {
      const lower = rawTag.toLowerCase()
      const closeRe = new RegExp(`</${rawTag}>`, 'i')
      if (closeRe.test(str.slice(offset + full.length))) {
        hasInlineTags = true
        return `<${lower}>`
      }
      hasInlineTags = true
      return `[${TO_FISH_ALIAS[lower] || lower}]`
    })
    text = text.replace(/<\/([a-zA-Z][a-zA-Z0-9_-]{1,24})>/g, (_, t) => `</${t.toLowerCase()}>`)
    text = text.replace(/[ \t]{2,}/g, ' ').trim()
    return { text, hasInlineTags }
  }

  return { text, hasInlineTags: false }
}

export function enrichExpressionForVoice(text, { provider, mood, feel } = {}) {
  const s = String(text ?? '')
  if (!s) return ''
  if (provider !== 'fish') return s
  if (/[[(<]/.test(s)) return s
  const v = Number(feel?.v)
  const sleepiness = Number(mood?.sleepiness)
  if (
    (Number.isFinite(v) && v <= -0.35) ||
    mood?.band === 'bottom' ||
    Boolean(mood?.isSleeping) ||
    (Number.isFinite(sleepiness) && sleepiness >= 0.7)
  ) {
    return `[soft] ${s}`
  }
  return s
}

const VALID_EMOTIONS = new Set(['happy', 'sad', 'angry', 'fearful', 'disgusted', 'surprised', 'calm', 'neutral'])

export function resolveVoiceEmotion({ mood = {}, feel = null, emotion, speed, vol, pitch } = {}) {
  let mapped = 'neutral'
  let mappedSpeed = 1.0
  const band = String(mood?.band ?? '').toLowerCase()
  const score = Number(mood?.moodScore ?? 0)
  const v = Number(feel?.v)

  if (emotion && VALID_EMOTIONS.has(String(emotion))) {
    mapped = String(emotion)
  } else if (Number.isFinite(v)) {
    if (v >= 0.45) { mapped = 'happy'; mappedSpeed = 1.04 }
    else if (v <= -0.45) { mapped = Number(feel?.c) > 0.6 ? 'angry' : 'sad'; mappedSpeed = mapped === 'angry' ? 1.04 : 0.95 }
    else if (v <= -0.15) { mapped = 'sad'; mappedSpeed = 0.96 }
    else { mapped = 'calm'; mappedSpeed = 0.99 }
  } else if (band === 'bottom' || band === 'bad' || score <= -0.35) {
    mapped = 'sad'
    mappedSpeed = 0.95
  } else if (band === 'good' || score >= 0.35) {
    mapped = 'happy'
    mappedSpeed = 1.03
  } else if (band === 'calm') {
    mapped = 'calm'
    mappedSpeed = 0.99
  }

  const finalSpeed = Number.isFinite(Number(speed))
    ? Math.min(1.5, Math.max(0.7, Number(speed)))
    : mappedSpeed
  return {
    emotion: mapped,
    speed: Number(finalSpeed.toFixed(2)),
    vol: Number.isFinite(Number(vol)) ? Number(vol) : MINIMAX_DEFAULT.vol,
    pitch: Number.isFinite(Number(pitch)) ? Number(pitch) : MINIMAX_DEFAULT.pitch,
  }
}

export class TtsDiskCache {
  constructor({ cacheDir = '', ttlMs = 72 * 3600_000, clock = Date.now } = {}) {
    this.cacheDir = cacheDir
    this.ttlMs = ttlMs
    this.clock = clock
  }

  keyFor(params) {
    return crypto.createHash('sha256').update(JSON.stringify(params)).digest('hex')
  }

  get(key) {
    if (!this.cacheDir) return null
    const file = path.join(this.cacheDir, `${key}.bin`)
    const metaFile = path.join(this.cacheDir, `${key}.json`)
    try {
      if (!fs.existsSync(file)) return null
      const stat = fs.statSync(file)
      if (this.clock() - stat.mtimeMs > this.ttlMs) return null
      const meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : {}
      return { buffer: fs.readFileSync(file), format: meta.format || 'mp3', contentType: meta.contentType || 'audio/mpeg' }
    } catch {
      return null
    }
  }

  set(key, buffer, meta = {}) {
    if (!this.cacheDir || !Buffer.isBuffer(buffer) || buffer.length === 0) return false
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true })
      fs.writeFileSync(path.join(this.cacheDir, `${key}.bin`), buffer)
      fs.writeFileSync(path.join(this.cacheDir, `${key}.json`), JSON.stringify({ ...meta, cachedAt: this.clock() }))
      return true
    } catch {
      return false
    }
  }
}

export class MiniMaxTtsProvider {
  constructor({ apiKey = '', groupId = '', model = MINIMAX_DEFAULT.model, voiceId = MINIMAX_DEFAULT.voiceId, endpoint = MINIMAX_DEFAULT.endpoint, fetchImpl = fetch } = {}) {
    this.name = 'minimax'
    this.apiKey = String(apiKey ?? '').trim()
    this.groupId = String(groupId ?? '').trim()
    this.model = model
    this.voiceId = voiceId
    this.endpoint = endpoint
    this.fetchImpl = fetchImpl
  }

  isConfigured() {
    return Boolean(this.apiKey)
  }

  async *synthesizeStream({ text, emotion = 'neutral', speed = 1.0, vol = 1.0, pitch = 0, voiceId, hasInlineTags = false, languageBoost = 'Chinese' }) {
    if (!this.isConfigured()) throw new Error('minimax_not_configured')
    const url = this.groupId ? `${this.endpoint}?GroupId=${encodeURIComponent(this.groupId)}` : this.endpoint
    const useVoice = voiceId || this.voiceId
    const voiceSetting = { voice_id: useVoice, speed, vol, pitch }
    if (!hasInlineTags && emotion && emotion !== 'neutral' && emotion !== 'auto') {
      voiceSetting.emotion = emotion
    }
    const resp = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: this.model,
        text: String(text),
        stream: true,
        language_boost: languageBoost,
        voice_setting: voiceSetting,
        audio_setting: { format: 'mp3', sample_rate: 32000, bitrate: 128000, channel: 1 },
      }),
    })
    if (!resp.ok || !resp.body) {
      throw new Error(`minimax_http_${resp.status}`)
    }

    const decoder = new TextDecoder()
    let rest = ''
    for await (const rawChunk of resp.body) {
      rest += decoder.decode(rawChunk, { stream: true })
      const lines = rest.split(/\r?\n/)
      rest = lines.pop() ?? ''
      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line) continue
        const jsonStr = line.startsWith('data:') ? line.slice(5).trim() : line
        if (!jsonStr || jsonStr === '[DONE]') continue
        let parsed
        try { parsed = JSON.parse(jsonStr) } catch { continue }
        if (parsed?.base_resp?.status_code && parsed.base_resp.status_code !== 0) {
          throw new Error(`minimax_api_${parsed.base_resp.status_code}:${parsed.base_resp.status_msg || ''}`)
        }
        // MiniMax 流式末尾 status===2 且带 extra_info 时常重复给整段合并音频，跳过防重播
        if (parsed?.data?.status === 2 && parsed?.extra_info) continue
        const hex = parsed?.data?.audio
        if (typeof hex === 'string' && hex.length > 0) {
          yield { chunk: Buffer.from(hex, 'hex'), format: 'mp3', contentType: 'audio/mpeg' }
        }
      }
    }
  }
}

export class FishAudioTtsProvider {
  constructor({ apiKey = '', referenceId = '', model = 's3-pro', endpoint = 'https://api.fish.audio/v1/tts', fetchImpl = fetch } = {}) {
    this.name = 'fish'
    this.apiKey = String(apiKey ?? '').trim()
    this.referenceId = String(referenceId ?? '').trim()
    this.model = model
    this.endpoint = endpoint
    this.fetchImpl = fetchImpl
  }

  isConfigured() {
    return Boolean(this.apiKey)
  }

  async *synthesizeStream({ text, referenceId }) {
    if (!this.isConfigured()) throw new Error('fish_not_configured')
    const useRef = referenceId !== undefined ? String(referenceId).trim() : this.referenceId
    const resp = await this.fetchImpl(this.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        model: this.model,
      },
      body: JSON.stringify({
        text: String(text),
        reference_id: useRef || undefined,
        format: 'mp3',
        latency: 'balanced',
        temperature: 0.85,
        top_p: 0.9,
        normalize: true,
      }),
    })
    if (!resp.ok || !resp.body) throw new Error(`fish_http_${resp.status}`)
    for await (const chunk of resp.body) {
      if (chunk?.length) yield { chunk: Buffer.from(chunk), format: 'mp3', contentType: 'audio/mpeg' }
    }
  }
}

function buildMockWav(durationMs = 240, sampleRate = 16000) {
  const samples = Math.max(160, Math.round((sampleRate * durationMs) / 1000))
  const dataBytes = samples * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataBytes, 40)
  return buf
}

export class MockTtsProvider {
  constructor() {
    this.name = 'mock'
    this.model = 'mock-wav-v1'
    this.voiceId = 'mock-bashful'
  }

  isConfigured() {
    return true
  }

  async *synthesizeStream() {
    const wav = buildMockWav(200)
    const mid = Math.floor(wav.length / 2)
    yield { chunk: wav.subarray(0, mid), format: 'wav', contentType: 'audio/wav' }
    yield { chunk: wav.subarray(mid), format: 'wav', contentType: 'audio/wav' }
  }
}

export class TtsManager {
  constructor({ providers = [], preferred = 'minimax', cache = null } = {}) {
    this.providers = new Map(providers.map((p) => [p.name, p]))
    if (!this.providers.has('mock')) this.providers.set('mock', new MockTtsProvider())
    this.preferred = preferred
    this.cache = cache
  }

  activeProvider(overrideName) {
    if (overrideName) {
      const ov = this.providers.get(String(overrideName))
      if (ov?.isConfigured()) return ov
    }
    const pref = this.providers.get(this.preferred)
    if (pref?.isConfigured()) return pref
    for (const p of this.providers.values()) {
      if (p.name !== 'mock' && p.isConfigured()) return p
    }
    return this.providers.get('mock')
  }

  updateRuntime({ preferred, minimaxVoiceId, minimaxModel, minimaxEndpoint, fishReferenceId, fishModel } = {}) {
    if (preferred && this.providers.has(preferred)) this.preferred = preferred
    const mm = this.providers.get('minimax')
    if (mm) {
      if (minimaxVoiceId) mm.voiceId = String(minimaxVoiceId).trim()
      if (minimaxModel) mm.model = String(minimaxModel).trim()
      if (minimaxEndpoint) mm.endpoint = String(minimaxEndpoint).trim()
    }
    const fa = this.providers.get('fish')
    if (fa) {
      if (fishReferenceId !== undefined) fa.referenceId = String(fishReferenceId).trim()
      if (fishModel) fa.model = String(fishModel).trim()
    }
    return this.status()
  }

  status() {
    const active = this.activeProvider()
    return {
      activeProvider: active.name,
      model: active.model || null,
      voiceId: active.voiceId || active.referenceId || null,
      configuredProviders: [...this.providers.values()].filter((p) => p.name !== 'mock' && p.isConfigured()).map((p) => p.name),
      cacheEnabled: Boolean(this.cache?.cacheDir),
    }
  }

  voiceProfile() {
    const active = this.activeProvider()
    return {
      ready: active.name !== 'mock',
      provider: active.name,
      model: active.model || null,
      voiceId: active.voiceId || active.referenceId || null,
      displayName: '小丛的声音',
    }
  }

  async *synthesizeStream({ text, mood, feel, emotion, speed, vol, pitch, providerOverride, voiceIdOverride, referenceIdOverride } = {}) {
    const { text: cleanText, feel: parsedFeel } = stripFeelAndInternal(text)
    if (!cleanText) return
    const effectiveFeel = feel ?? parsedFeel
    const setting = resolveVoiceEmotion({ mood, feel: effectiveFeel, emotion, speed, vol, pitch })
    const provider = this.activeProvider(providerOverride)
    const enriched = enrichExpressionForVoice(cleanText, { provider: provider.name, mood, feel: effectiveFeel })
    const adapted = adaptExpressionTags(enriched, provider.name)
    if (!adapted.text) return
    const effectiveEmotion = (provider.name === 'minimax' && (adapted.hasInlineTags || setting.emotion === 'neutral'))
      ? 'auto'
      : setting.emotion
    const activeVoice = provider.name === 'minimax'
      ? (voiceIdOverride || provider.voiceId)
      : provider.name === 'fish'
        ? (referenceIdOverride !== undefined ? referenceIdOverride : provider.referenceId)
        : provider.voiceId
    const cacheKey = this.cache
      ? this.cache.keyFor({ p: provider.name, m: provider.model, v: activeVoice || '', text: adapted.text, ...setting, emotion: effectiveEmotion })
      : ''

    if (cacheKey) {
      const hit = this.cache.get(cacheKey)
      if (hit) {
        for (let off = 0; off < hit.buffer.length; off += 16384) {
          yield {
            chunk: hit.buffer.subarray(off, off + 16384),
            format: hit.format,
            contentType: hit.contentType,
            provider: provider.name,
            emotion: effectiveEmotion,
            speed: setting.speed,
            cacheHit: true,
          }
        }
        return
      }
    }

    const parts = []
    let lastFormat = 'mp3'
    let lastType = 'audio/mpeg'
    for await (const piece of provider.synthesizeStream({
      text: adapted.text,
      ...setting,
      emotion: effectiveEmotion,
      hasInlineTags: adapted.hasInlineTags,
      voiceId: voiceIdOverride,
      referenceId: referenceIdOverride,
    })) {
      if (!piece?.chunk?.length) continue
      lastFormat = piece.format || lastFormat
      lastType = piece.contentType || lastType
      parts.push(piece.chunk)
      yield {
        chunk: piece.chunk,
        format: lastFormat,
        contentType: lastType,
        provider: provider.name,
        emotion: effectiveEmotion,
        speed: setting.speed,
        cacheHit: false,
      }
    }
    if (cacheKey && parts.length > 0) {
      this.cache.set(cacheKey, Buffer.concat(parts), { format: lastFormat, contentType: lastType })
    }
  }
}
