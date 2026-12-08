import fs from 'node:fs'
import path from 'node:path'
import { loadSecretJson } from './security.mjs'

export const VOICE_PRESETS = [
  {
    id: 'xiaocong_full',
    label: '小丛自设·完整正向版',
    prompt: '19岁年轻中国女孩，纯正青年女声，清亮柔和的少女音色，圆润自然带暖意和轻微气声，软糯又有底气。语速中等偏慢，从容带呼吸感与停顿，高兴时尾音轻扬，慵懒时平淡随性，像窝在被窝里跟熟人随口聊天。',
    previewText: '嗯……你回来啦？我刚窝着发了会儿呆，其实也没啥大事，就是想听你随便聊聊。',
  },
  {
    id: 'xiaocong_lock',
    label: '小丛自设·强锁女声版',
    prompt: '19岁中国少女，纯正甜润青年女声，音色清亮柔和带暖意与轻气声，圆润自然有底气。语速舒缓带呼吸停顿，松弛口语化，像窝在被窝里和熟人轻声闲聊。',
    previewText: '哎，你还没睡呀？行吧，那我再陪你待一会儿，困了可不准硬撑啊。',
  },
  {
    id: 'xiaocong_lively',
    label: '开黑吐槽·灵动少女',
    prompt: '20岁年轻中国女孩，纯正清亮青年女声，嗓音干净温柔带生活气，语速自然偏快、口语化极强，像坐在旁边陪打游戏的真实女生，自然随口吐槽。',
    previewText: '诶等等等等，刚才那波你是怎么活下来的？笑死我了，运气也太好了吧。',
  },
]

const MASTER_REF_TEXT =
  '哎呀，你总算回来啦？<#0.35#> (emm) 我刚还以为你又忘了呢。' +
  '其实今天也还好啦，就是有点犯懒，(sighs) 本来想早点睡的，结果刷着刷着又清醒了。' +
  '<#0.35#> 不过这波操作确实帅呀，(chuckle) 等会儿要是打累了咱们就歇一会儿再说嘛。'

export class VoiceStudio {
  constructor({
    studioDir = 'C:\\xiaocong\\audio-cache\\studio',
    ttsSecretFile = 'C:\\xiaocong\\secrets\\tts.json',
    ttsManager,
    fetchImpl = fetch,
    clock = Date.now,
    logger = () => {},
  } = {}) {
    this.studioDir = studioDir
    this.ttsSecretFile = ttsSecretFile
    this.ttsManager = ttsManager
    this.fetchImpl = fetchImpl
    this.clock = clock
    this.logger = logger
    this.catalogPath = path.join(this.studioDir, 'catalog.json')
  }

  _readCatalog() {
    try {
      if (!fs.existsSync(this.catalogPath)) return []
      const arr = JSON.parse(fs.readFileSync(this.catalogPath, 'utf8'))
      return Array.isArray(arr) ? arr : []
    } catch {
      return []
    }
  }

  _writeCatalog(samples) {
    fs.mkdirSync(this.studioDir, { recursive: true })
    const tmp = `${this.catalogPath}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(samples, null, 2), 'utf8')
    fs.renameSync(tmp, this.catalogPath)
  }

  _secrets() {
    return loadSecretJson(this.ttsSecretFile)
  }

  list() {
    return {
      active: this.ttsManager.status(),
      presets: VOICE_PRESETS,
      samples: this._readCatalog(),
    }
  }

  async designWithMiniMax({ name = '', prompt = '', previewText = '' } = {}) {
    const cleanPrompt = String(prompt ?? '').trim()
    const cleanPreview = String(previewText ?? '').trim() || VOICE_PRESETS[0].previewText
    if (!cleanPrompt) throw new Error('prompt 不能为空')

    const sec = this._secrets()
    const apiKey = String(process.env.MINIMAX_API_KEY || sec?.minimax?.apiKey || '').trim()
    if (!apiKey) throw new Error('minimax_not_configured')
    const designEndpoint = String(sec?.minimax?.designEndpoint || 'https://api.minimaxi.com/v1/voice_design').trim()

    const resp = await this.fetchImpl(designEndpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        prompt: cleanPrompt,
        preview_text: cleanPreview,
        aigc_watermark: false,
      }),
    })
    const json = await resp.json()
    if (!resp.ok || (json?.base_resp?.status_code !== undefined && json.base_resp.status_code !== 0)) {
      throw new Error(`voice_design_failed:${resp.status}:${json?.base_resp?.status_msg || 'error'}`)
    }
    const voiceId = String(json?.voice_id ?? '').trim()
    const hex = String(json?.trial_audio ?? '').trim()
    if (!voiceId || !hex) throw new Error('voice_design_empty_result')

    const buf = Buffer.from(hex, 'hex')
    const id = `mm_${this.clock()}_${Math.random().toString(36).slice(2, 6)}`
    const audioFile = `${id}.mp3`
    fs.mkdirSync(this.studioDir, { recursive: true })
    fs.writeFileSync(path.join(this.studioDir, audioFile), buf)

    const sample = {
      id,
      name: String(name || 'MiniMax 原创声线').trim(),
      provider: 'minimax',
      kind: 'design',
      voiceId,
      referenceId: '',
      prompt: cleanPrompt,
      previewText: cleanPreview,
      audioFile,
      bytes: buf.length,
      createdAt: this.clock(),
    }
    const list = this._readCatalog()
    list.unshift(sample)
    this._writeCatalog(list.slice(0, 40))
    return sample
  }

  async renderReferenceSample({ voiceId, name = '', text = MASTER_REF_TEXT } = {}) {
    const useVoice = String(voiceId ?? '').trim()
    if (!useVoice) throw new Error('voiceId 不能为空')
    const parts = []
    for await (const item of this.ttsManager.synthesizeStream({
      text: String(text || MASTER_REF_TEXT),
      providerOverride: 'minimax',
      voiceIdOverride: useVoice,
      pitch: 0,
    })) {
      parts.push(item.chunk)
    }
    const buf = Buffer.concat(parts)
    if (buf.length === 0) throw new Error('render_ref_empty')

    const id = `ref_${this.clock()}_${Math.random().toString(36).slice(2, 6)}`
    const audioFile = `${id}.mp3`
    fs.mkdirSync(this.studioDir, { recursive: true })
    fs.writeFileSync(path.join(this.studioDir, audioFile), buf)

    const sample = {
      id,
      name: String(name || `母带 (${useVoice.slice(0, 12)})`).trim(),
      provider: 'minimax',
      kind: 'master_ref',
      voiceId: useVoice,
      referenceId: '',
      prompt: '',
      previewText: String(text || MASTER_REF_TEXT),
      audioFile,
      bytes: buf.length,
      createdAt: this.clock(),
    }
    const list = this._readCatalog()
    list.unshift(sample)
    this._writeCatalog(list.slice(0, 40))
    return sample
  }

  async cloneToFish({ sampleId, title = '小丛专属声线', text } = {}) {
    const list = this._readCatalog()
    const src = list.find((s) => s.id === String(sampleId ?? '').trim())
    if (!src) throw new Error('sample_not_found')
    const audioBuf = this.readSampleAudio(src.id)
    if (!audioBuf) throw new Error('sample_audio_missing')

    const sec = this._secrets()
    const apiKey = String(process.env.FISH_API_KEY || sec?.fish?.apiKey || '').trim()
    if (!apiKey) throw new Error('fish_not_configured')
    const modelEndpoint = String(sec?.fish?.modelEndpoint || 'https://api.fish.audio/model').trim()

    const form = new FormData()
    form.append('type', 'tts')
    form.append('title', String(title || src.name || '小丛专属声线'))
    form.append('description', 'Designed by MiniMax and cloned to Fish Audio for Xiaocong')
    form.append('visibility', 'private')
    form.append('train_mode', 'fast')
    form.append('voices', new Blob([audioBuf], { type: 'audio/mpeg' }), src.audioFile)
    form.append('texts', String(text || src.previewText || MASTER_REF_TEXT))

    const resp = await this.fetchImpl(modelEndpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
    })
    const json = await resp.json().catch(() => ({}))
    const refId = String(json?._id || json?.id || '').trim()
    if (!resp.ok || !refId) {
      throw new Error(`fish_clone_failed:${resp.status}:${json?.message || json?.detail || 'error'}`)
    }

    const item = {
      id: `fish_${this.clock()}_${Math.random().toString(36).slice(2, 6)}`,
      name: `${String(title || src.name)} (Fish)`,
      provider: 'fish',
      kind: 'fish_cloned',
      voiceId: src.voiceId || '',
      referenceId: refId,
      prompt: src.prompt || '',
      previewText: String(text || src.previewText || MASTER_REF_TEXT),
      audioFile: src.audioFile,
      bytes: audioBuf.length,
      createdAt: this.clock(),
    }
    list.unshift(item)
    this._writeCatalog(list.slice(0, 40))
    return item
  }

  activate({ provider, voiceId, referenceId, model } = {}) {
    const cleanProv = String(provider ?? '').trim()
    if (!['minimax', 'fish', 'mock'].includes(cleanProv)) {
      throw new Error(`invalid_provider:${cleanProv}`)
    }
    const sec = this._secrets()
    sec.provider = cleanProv
    sec.minimax = sec.minimax && typeof sec.minimax === 'object' ? sec.minimax : {}
    sec.fish = sec.fish && typeof sec.fish === 'object' ? sec.fish : {}

    if (cleanProv === 'minimax') {
      if (voiceId) sec.minimax.voiceId = String(voiceId).trim()
      if (model) sec.minimax.model = String(model).trim()
    } else if (cleanProv === 'fish') {
      if (referenceId !== undefined) sec.fish.referenceId = String(referenceId).trim()
      if (model) sec.fish.model = String(model).trim()
    }

    if (this.ttsSecretFile) {
      fs.mkdirSync(path.dirname(this.ttsSecretFile), { recursive: true })
      const tmp = `${this.ttsSecretFile}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(sec, null, 2), 'utf8')
      fs.renameSync(tmp, this.ttsSecretFile)
    }

    return this.ttsManager.updateRuntime({
      preferred: cleanProv,
      minimaxVoiceId: sec.minimax.voiceId,
      minimaxModel: sec.minimax.model,
      minimaxEndpoint: sec.minimax.endpoint,
      fishReferenceId: sec.fish.referenceId,
      fishModel: sec.fish.model,
    })
  }

  readSampleAudio(id) {
    const cleanId = String(id ?? '').trim()
    if (!/^[a-zA-Z0-9_-]+$/.test(cleanId)) return null
    const sample = this._readCatalog().find((s) => s.id === cleanId)
    if (!sample?.audioFile) return null
    const file = path.join(this.studioDir, path.basename(sample.audioFile))
    if (!fs.existsSync(file)) return null
    return fs.readFileSync(file)
  }

  deleteSample(id) {
    const cleanId = String(id ?? '').trim()
    if (!/^[a-zA-Z0-9_-]+$/.test(cleanId)) throw new Error('invalid_sample_id')
    const list = this._readCatalog()
    const idx = list.findIndex((s) => s.id === cleanId)
    if (idx < 0) throw new Error('sample_not_found')
    const [removed] = list.splice(idx, 1)
    this._writeCatalog(list)
    if (removed?.audioFile) {
      const stillUsed = list.some((s) => s.audioFile === removed.audioFile)
      if (!stillUsed) {
        const f = path.join(this.studioDir, path.basename(removed.audioFile))
        try { if (fs.existsSync(f)) fs.unlinkSync(f) } catch {}
      }
    }
    return { ok: true, deleted: cleanId }
  }

  async searchFishLibrary({ query = '女', pageSize = 12 } = {}) {
    const sec = this._secrets()
    const apiKey = String(process.env.FISH_API_KEY || sec?.fish?.apiKey || '').trim()
    if (!apiKey) throw new Error('fish_not_configured')
    const base = String(sec?.fish?.modelEndpoint || 'https://api.fish.audio/model').trim()
    const qs = new URLSearchParams({
      language: 'zh',
      sort_by: 'task_count',
      page_size: String(Math.min(20, Math.max(1, Number(pageSize) || 12))),
    })
    const q = String(query ?? '').trim()
    if (q) qs.set('title', q)
    const resp = await this.fetchImpl(`${base}?${qs.toString()}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(8000),
    })
    const json = await resp.json().catch(() => ({}))
    if (!resp.ok) throw new Error(`fish_search_failed:${resp.status}`)
    const items = Array.isArray(json?.items) ? json.items : Array.isArray(json) ? json : []
    return items.map((item) => ({
      referenceId: String(item._id || item.id || ''),
      title: String(item.title || '未命名声线'),
      description: String(item.description || '').slice(0, 80),
      taskCount: Number(item.task_count || 0),
      tags: Array.isArray(item.tags) ? item.tags.slice(0, 5).map(String) : [],
      author: String(item.author?.nickname || ''),
    })).filter((x) => x.referenceId)
  }
}
