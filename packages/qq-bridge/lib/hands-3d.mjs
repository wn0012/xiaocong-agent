// lib/hands-3d.mjs —— 第三步 3-D「听觉、分享卡片诚实解包与低 FPS 原声看片」
// 1. QQ 语音原生直听转写（get_record + silk/ffmpeg -> WAV + 隔离 gemini-4-hydrogen，失败降级 transcribe_record）
// 2. QQ 分享卡片诚实解包 + B 站客观元数据（绝不盲信不可靠字幕）
// 3. watch_video：低 FPS 画面 + 完整原声隔离看片，持久化缓存至 video-notes-cache.json
// 4. read_link：安全读网页正文与 B 站高赞热评（SSRF 防护）

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { isSafeHttpImageUrl } from './media-image.mjs'

const require = createRequire(import.meta.url)

const VIDEO_CACHE_FILE = 'video-notes-cache.json'
const DEFAULT_ENV_PATH = 'C:\\xiaocong\\dsh-home\\.env'
const SILK_VENDOR_DIR = 'C:\\Users\\YOUR_USER\\.anchor\\vendor\\silk'
const BILI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const MAX_VIDEO_DOWNLOAD_BYTES = 80 * 1024 * 1024
const MAX_ENCODED_VIDEO_BYTES = 18 * 1024 * 1024
const MAX_CACHE_ENTRIES = 200

function readJsonSafe(filePath, fallback) {
  if (!filePath || !fs.existsSync(filePath)) return fallback
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return fallback
  }
}

function writeJsonAtomic(filePath, data) {
  if (!filePath) return
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, filePath)
}

function readGeminiApiKey(explicitKey) {
  if (explicitKey && String(explicitKey).trim()) return String(explicitKey).trim()
  if (process.env.GEMINI_API_KEY && String(process.env.GEMINI_API_KEY).trim()) {
    return String(process.env.GEMINI_API_KEY).trim()
  }
  if (fs.existsSync(DEFAULT_ENV_PATH)) {
    const lines = fs.readFileSync(DEFAULT_ENV_PATH, 'utf8').split(/\r?\n/)
    for (const line of lines) {
      const m = line.trim().match(/^GEMINI_API_KEY\s*=\s*(.+)$/)
      if (m) return m[1].trim().replace(/^["']|["']$/g, '')
    }
  }
  return ''
}

function formatDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  const m = Math.floor(s / 60)
  const rem = s % 60
  return `${m}:${String(rem).padStart(2, '0')}`
}

function writeWavFile(pcm, sampleRate, channels, outPath) {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * channels * 2, 28)
  header.writeUInt16LE(channels * 2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(pcm.length, 40)
  fs.writeFileSync(outPath, Buffer.concat([header, pcm]))
  return outPath
}

function execBinary(cmd, args, { timeoutMs = 90_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      reject(new Error(`${cmd} 执行超时`))
    }, timeoutMs)
    child.stdout.on('data', (d) => {
      if (stdout.length < 32768) stdout += d.toString('utf8')
    })
    child.stderr.on('data', (d) => {
      if (stderr.length < 32768) stderr += d.toString('utf8')
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

async function decodeRecordToWav(srcPath, outWavPath) {
  const buf = fs.readFileSync(srcPath)
  const isSilk = /^#!SILK/.test(buf.subarray(0, 8).toString('latin1'))
  if (isSilk && fs.existsSync(SILK_VENDOR_DIR)) {
    const silk = require(SILK_VENDOR_DIR)
    if (silk && typeof silk.decode === 'function') {
      const { data } = await silk.decode(buf, 16000)
      if (!data || !data.length) throw new Error('SILK 解码输出为空')
      const pcm = Buffer.from(data)
      let peak = 0
      for (let i = 0; i + 1 < pcm.length; i += 2) {
        const v = Math.abs(pcm.readInt16LE(i))
        if (v > peak) peak = v
      }
      if (peak > 0) {
        const gain = Math.min(8, Math.max(1, Math.round(26000 / peak)))
        if (gain > 1) {
          for (let i = 0; i + 1 < pcm.length; i += 2) {
            let v = pcm.readInt16LE(i) * gain
            if (v > 32767) v = 32767
            if (v < -32768) v = -32768
            pcm.writeInt16LE(v, i)
          }
        }
      }
      return writeWavFile(pcm, 16000, 1, outWavPath)
    }
  }
  const r = await execBinary('ffmpeg', [
    '-y', '-loglevel', 'error', '-t', '180', '-i', srcPath, '-ar', '16000', '-ac', '1', '-f', 'wav', outWavPath,
  ])
  if (r.code !== 0) {
    throw new Error(`ffmpeg 音频解码失败: ${r.stderr.slice(0, 200)}`)
  }
  return outWavPath
}

/**
 * 隔离调用 Gemini 多模态接口（通过 x-goog-api-key header 传凭据，不进主会话历史）。
 */
export async function callGeminiIsolated({
  apiKey,
  model = 'gemini-4-hydrogen',
  parts = [],
  timeoutMs = 60_000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const key = readGeminiApiKey(apiKey)
  if (!key) {
    throw new Error('缺少 GEMINI_API_KEY')
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('gemini_timeout')), timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()

  try {
    const res = await fetchImpl(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': key,
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: 0.2,
            thinkingConfig: { thinkingBudget: 512 },
          },
        }),
        signal: controller.signal,
      }
    )
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`
      throw new Error(`Gemini 调用失败: ${msg}`)
    }
    const cand = data?.candidates?.[0]?.content?.parts || []
    const text = cand
      .filter((p) => p && typeof p.text === 'string' && !p.thought)
      .map((p) => p.text)
      .join('')
      .trim()
    return {
      text,
      usage: data?.usageMetadata || null,
    }
  } finally {
    clearTimeout(timer)
  }
}

export async function probeVideoDuration(inputPath) {
  const r = await execBinary('ffmpeg', ['-i', inputPath], { timeoutMs: 20_000 }).catch((e) => ({ stderr: e.message }))
  const m = String(r?.stderr || '').match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/)
  if (!m) return 0
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
}

/**
 * 低 FPS 画面 + 完整原声重编码引擎（规避假字幕、捕获多角色声纹与画面花字，同时压低 token 消耗）。
 */
export async function transcodeVideoLowFps(
  inputPath,
  outputPath,
  { startSec = 0, durationSec = 0, totalDurationSec = 0 } = {}
) {
  let totalSec = Number(totalDurationSec) || 0
  if (totalSec <= 0) {
    totalSec = await probeVideoDuration(inputPath)
  }

  const cleanStart = Math.max(0, Number(startSec) || 0)
  const cleanDur = Number(durationSec) > 0 ? Math.min(300, Math.max(1, Number(durationSec))) : 0

  if (totalSec > 600 && cleanDur <= 0) {
    const err = new Error(`视频总时长约 ${Math.round(totalSec)} 秒（超过 10 分钟），请传入 start_sec 与不超过 300 秒的 duration_sec 分段观看`)
    err.code = 'VIDEO_TOO_LONG'
    throw err
  }

  const effectiveDur = cleanDur > 0 ? cleanDur : (totalSec > 0 ? Math.min(600, totalSec) : 120)
  const fps = effectiveDur <= 90 ? 0.5 : effectiveDur <= 300 ? 0.25 : 0.15

  const buildArgs = (crf) => {
    const args = ['-y', '-loglevel', 'error']
    if (cleanStart > 0) args.push('-ss', String(cleanStart))
    args.push('-i', inputPath)
    args.push('-t', String(cleanDur > 0 ? cleanDur : 600))
    args.push(
      '-vf',
      `fps=${fps},scale='min(854,iw)':-2,pad=ceil(iw/2)*2:ceil(ih/2)*2`,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      String(crf),
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ac',
      '1',
      '-b:a',
      '32k',
      '-movflags',
      '+faststart',
      outputPath
    )
    return args
  }

  let res = await execBinary('ffmpeg', buildArgs(30), { timeoutMs: 120_000 })
  if (res.code !== 0) {
    throw new Error(`ffmpeg 压制视频失败: ${res.stderr.slice(0, 220)}`)
  }
  const size = fs.statSync(outputPath).size
  if (size > MAX_ENCODED_VIDEO_BYTES) {
    res = await execBinary('ffmpeg', buildArgs(36), { timeoutMs: 120_000 })
    if (res.code !== 0) {
      throw new Error(`ffmpeg 二次压制视频失败: ${res.stderr.slice(0, 220)}`)
    }
    if (fs.statSync(outputPath).size > MAX_ENCODED_VIDEO_BYTES) {
      throw new Error('压制后视频仍超过 18MB，请缩短 duration_sec 分段观看')
    }
  }

  return {
    outputPath,
    durationSec: effectiveDur,
    fps,
    bytes: fs.statSync(outputPath).size,
  }
}

export function extractBvidFromText(text) {
  const m = String(text ?? '').match(/\b(BV[0-9A-Za-z]{10})\b/)
  return m ? m[1] : ''
}

export async function resolveBvid(urlOrText, { fetchImpl = globalThis.fetch } = {}) {
  const direct = extractBvidFromText(urlOrText)
  if (direct) return direct

  const shortMatch = String(urlOrText ?? '').match(/https?:\/\/b23\.tv\/[0-9A-Za-z]+/i)
  if (!shortMatch) return ''
  try {
    const res = await fetchImpl(shortMatch[0], {
      method: 'GET',
      redirect: 'follow',
      headers: { 'user-agent': BILI_UA },
    })
    const fromFinal = extractBvidFromText(res.url)
    if (fromFinal) return fromFinal
    const html = await res.text()
    return extractBvidFromText(html)
  } catch {
    return ''
  }
}

let biliGuestCookieCache = { cookie: '', at: 0 }

export async function getBiliGuestCookie({ fetchImpl = globalThis.fetch, forceRefresh = false } = {}) {
  const now = Date.now()
  if (!forceRefresh && biliGuestCookieCache.cookie && now - biliGuestCookieCache.at < 30 * 60_000) {
    return biliGuestCookieCache.cookie
  }
  try {
    const res = await fetchImpl('https://www.bilibili.com/', {
      headers: { 'user-agent': BILI_UA, 'accept-language': 'zh-CN,zh;q=0.9' },
    })
    if (!res?.headers) return ''
    let rawCookies = []
    if (typeof res.headers.getSetCookie === 'function') {
      rawCookies = res.headers.getSetCookie()
    } else if (typeof res.headers.get === 'function') {
      const sc = res.headers.get('set-cookie')
      if (sc) rawCookies = sc.split(/,(?=[^;]+=)/)
    }
    const cookie = rawCookies.map((c) => String(c).split(';')[0].trim()).filter(Boolean).join('; ')
    if (cookie) biliGuestCookieCache = { cookie, at: now }
    return cookie
  } catch {
    return ''
  }
}

export async function fetchBiliJson(url, { fetchImpl = globalThis.fetch, referer = 'https://www.bilibili.com/' } = {}) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const cookie = await getBiliGuestCookie({ fetchImpl, forceRefresh: attempt > 0 })
    const headers = {
      'user-agent': BILI_UA,
      referer,
      origin: 'https://www.bilibili.com',
      accept: 'application/json',
    }
    if (cookie) headers.cookie = cookie
    const res = await fetchImpl(url, { headers })
    const txt = typeof res.text === 'function' ? await res.text() : JSON.stringify(await res.json())
    let parsed = null
    try {
      parsed = JSON.parse(txt)
    } catch {
      parsed = null
    }
    if (parsed && res.status !== 412) {
      return parsed
    }
    if (attempt === 0 && (res.status === 412 || !parsed)) {
      continue
    }
    throw new Error(`B站接口被拦截或返回非JSON(HTTP ${res.status})`)
  }
  throw new Error('B站接口重试后仍不可用')
}

async function fetchBiliView(bvid, { fetchImpl = globalThis.fetch } = {}) {
  const j = await fetchBiliJson(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
    fetchImpl,
    referer: 'https://www.bilibili.com/',
  })
  if (j?.code !== 0 || !j?.data) {
    throw new Error(j?.message || `B站元数据拉取失败(code=${j?.code})`)
  }
  const d = j.data
  return {
    bvid: d.bvid || bvid,
    aid: d.aid,
    cid: d.cid || d.pages?.[0]?.cid || 0,
    title: String(d.title || '').trim(),
    owner: String(d.owner?.name || '').trim(),
    durationSec: Number(d.duration || 0),
    pages: Array.isArray(d.pages) ? d.pages.length : 1,
    desc: String(d.desc || '').replace(/\s+/g, ' ').trim().slice(0, 200),
  }
}

function extractUrls(text) {
  return String(text ?? '').match(/https?:\/\/[^\s"'<>]+/g) || []
}

export function createHands3D({
  transport,
  dataDir = '',
  getActiveContext = () => null,
  getRecentVideos = () => [],
  logger = () => {},
  clock = Date.now,
  fetchImpl = globalThis.fetch,
  geminiCaller = callGeminiIsolated,
} = {}) {
  const cachePath = dataDir ? path.join(dataDir, VIDEO_CACHE_FILE) : ''
  const voiceTranscriptCache = new Map()

  function loadVideoCache() {
    const data = readJsonSafe(cachePath, { version: 1, entries: {} })
    return data && typeof data.entries === 'object' ? data : { version: 1, entries: {} }
  }

  function saveVideoCacheEntry(key, entry) {
    if (!cachePath || !key) return
    const data = loadVideoCache()
    data.entries[key] = entry
    const keys = Object.keys(data.entries)
    if (keys.length > MAX_CACHE_ENTRIES) {
      keys
        .sort((a, b) => (data.entries[a]?.at || 0) - (data.entries[b]?.at || 0))
        .slice(0, keys.length - MAX_CACHE_ENTRIES)
        .forEach((k) => delete data.entries[k])
    }
    try {
      writeJsonAtomic(cachePath, data)
    } catch (e) {
      logger(`[3D] 缓存落盘失败: ${e.message}`)
    }
  }

  /**
   * 语音转写（原生音频直听优先，失败降级 Anchor transcribe_record）。
   */
  async function resolveVoiceTranscripts(recordRefs = []) {
    if (!Array.isArray(recordRefs) || recordRefs.length === 0) return ''
    if (!transport || typeof transport.call !== 'function') return ''

    const lines = []
    for (const ref of recordRefs.slice(0, 2)) {
      const fileArg = String(ref?.file || ref?.path || ref?.url || '').trim()
      if (!fileArg) continue
      if (voiceTranscriptCache.has(fileArg)) {
        lines.push(voiceTranscriptCache.get(fileArg))
        continue
      }

      let wavPath = ''
      let transcript = ''
      try {
        const rec = await transport.call('get_record', { file: fileArg })
        const localPath = String(rec?.file || '').trim()
        if (localPath && fs.existsSync(localPath)) {
          wavPath = path.join(os.tmpdir(), `xc-voice-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.wav`)
          await decodeRecordToWav(localPath, wavPath)
          const b64 = fs.readFileSync(wavPath).toString('base64')
          const out = await geminiCaller({
            parts: [
              { inline_data: { mime_type: 'audio/wav', data: b64 } },
              {
                text: '请忠实转写这段语音的说话内容。如果有明显笑声、叹气、着急、阴阳怪气等语气，用括号简短标注，例如“（笑着说）……”。只输出转写内容，不要多余解释。',
              },
            ],
            timeoutMs: 35_000,
          })
          transcript = String(out?.text || '').trim()
        }
      } catch (err) {
        logger(`[voice] Gemini 原声转写失败，尝试本地兜底: ${err?.message ?? err}`)
      } finally {
        if (wavPath && fs.existsSync(wavPath)) {
          try { fs.unlinkSync(wavPath) } catch {}
        }
      }

      if (!transcript) {
        try {
          const fb = await transport.call('transcribe_record', { file: fileArg })
          transcript = String(fb?.text || fb?.result || '').trim()
        } catch {
          transcript = ''
        }
      }

      const formatted = transcript
        ? `[语音内容] 对方发了一段语音，内容是：「${transcript}」`
        : '[语音内容] 对方发了一段语音，但语音文件暂未转写成功（可以告诉对方语音没听清）'
      voiceTranscriptCache.set(fileArg, formatted)
      if (voiceTranscriptCache.size > 100) {
        const oldest = voiceTranscriptCache.keys().next().value
        if (oldest) voiceTranscriptCache.delete(oldest)
      }
      lines.push(formatted)
    }
    return lines.join('\n')
  }

  /**
   * 诚实解包分享卡片与 B 站客观元数据（绝不抓不可靠字幕，明示未观看正片）。
   */
  async function resolveCardAndVideoHints({ cards = [], videos = [], text = '' } = {}) {
    const out = []

    if (Array.isArray(cards) && cards.length > 0) {
      for (const c of cards.slice(0, 2)) {
        const segs = []
        if (c.source) segs.push(`来源=${c.source}`)
        if (c.title) segs.push(`标题=《${c.title}》`)
        if (c.desc) segs.push(`摘要=${c.desc}`)
        if (c.url) segs.push(`链接=${c.url}`)
        out.push(`[分享卡片] ${segs.join(' | ')}`)
      }
    }

    // 探测卡片链接与正文里的 B 站视频
    const candidateUrls = [
      ...(cards || []).map((c) => c?.url).filter(Boolean),
      ...extractUrls(text),
    ]
    const seenBv = new Set()
    for (const u of candidateUrls) {
      if (!/bilibili\.com|b23\.tv|BV[0-9A-Za-z]{10}/i.test(u)) continue
      if (seenBv.size >= 2) break
      const bvid = await resolveBvid(u, { fetchImpl })
      if (!bvid || seenBv.has(bvid)) continue
      seenBv.add(bvid)
      try {
        const v = await fetchBiliView(bvid, { fetchImpl })
        out.push(
          `[B站视频元数据（仅卡片信息，尚未观看正片）] ${v.bvid}《${v.title}》｜UP主: ${v.owner}｜时长: ${formatDuration(v.durationSec)}｜简介: ${v.desc || '无'}。如果感兴趣或对方问具体内容，可调用 watch_video 工具观看（绝不要未看正片就瞎编画面或台词）。`
        )
      } catch (e) {
        out.push(`[B站链接] ${bvid}（元数据暂未拉取成功：${e.message}，可尝试调用 watch_video 或 read_link）`)
      }
    }

    if (Array.isArray(videos) && videos.length > 0) {
      out.push('[QQ短视频] 收到群友/对方发来的短视频（目前仅看到提示，尚未观看；如需看画面和听原声，请直接调用 watch_video 工具）。')
    }

    return out.join('\n')
  }

  const watchVideoTool = {
    name: 'watch_video',
    description:
      '观看 QQ 短视频或 B 站视频（自动压缩为低帧率画面 + 完整原声，输出包含多角色对话区分、语气与画面梗的看片笔记，并缓存防重复观看）。' +
      '若视频超过 10 分钟，必须指定 start_sec 和不超过 300 秒的 duration_sec 分段观看。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: { type: 'string', description: 'B 站视频链接/BV 号，或安全的 http(s) 直链视频 URL。' },
        file: { type: 'string', description: 'QQ 短视频的 file 标识（看刚收到的 QQ 短视频时可不传，会自动取最近一条）。' },
        start_sec: { type: 'integer', minimum: 0, description: '分段起始秒数（可选，默认 0）。' },
        duration_sec: { type: 'integer', minimum: 5, maximum: 300, description: '截取观看秒数（最大 300 秒；超 10 分钟长视频必传）。' },
        focus: { type: 'string', description: '想重点关注的问题或细节（可选）。' },
      },
    },
    async execute(args = {}) {
      let tmpRaw = ''
      let tmpLow = ''
      try {
        let rawUrl = String(args?.url ?? '').trim()
        let rawFile = String(args?.file ?? '').trim()
        const startSec = Number(args?.start_sec) || 0
        const durationSec = Number(args?.duration_sec) || 0
        const focus = String(args?.focus ?? '').trim()

        if (!rawUrl && !rawFile) {
          const active = getActiveContext()
          const convKey = active?.conversationKey || ''
          const recent = convKey ? getRecentVideos(convKey) : []
          if (Array.isArray(recent) && recent.length > 0) {
            rawFile = String(recent[0]?.file || recent[0]?.path || recent[0]?.url || '').trim()
          }
        }
        if (!rawUrl && !rawFile) {
          return { ok: false, code: 'MISSING_VIDEO', message: '请提供视频 url/BV 号，或在刚收到 QQ 短视频后调用' }
        }

        let cacheKey = ''
        let title = ''
        let totalDurationSec = 0
        let sourceKind = 'qq_video'

        if (rawUrl) {
          if (/bilibili\.com|b23\.tv|^BV[0-9A-Za-z]{10}$/i.test(rawUrl)) {
            sourceKind = 'bilibili'
            const bvid = await resolveBvid(rawUrl, { fetchImpl })
            if (!bvid) {
              return { ok: false, code: 'INVALID_BVID', message: '未能从链接中解析出 B 站 BV 号' }
            }
            const meta = await fetchBiliView(bvid, { fetchImpl })
            title = meta.title
            totalDurationSec = meta.durationSec
            cacheKey = `bili:${bvid}:${startSec}:${durationSec}`

            const cached = loadVideoCache().entries[cacheKey]
            if (cached && !focus) {
              return { ok: true, cached: true, title: cached.title, durationSec: cached.durationSec, notes: cached.notes }
            }

            if (totalDurationSec > 600 && durationSec <= 0) {
              return {
                ok: false,
                code: 'VIDEO_TOO_LONG',
                title,
                totalDurationSec,
                message: `该视频「${title}」总长 ${formatDuration(totalDurationSec)}（超过 10 分钟），请传入 start_sec 和 duration_sec（<=300 秒）分段观看，或先用 read_link 看热评。`,
              }
            }

            const playJson = await fetchBiliJson(
              `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(meta.bvid)}&cid=${meta.cid}&qn=32&fnval=1&platform=html5`,
              { fetchImpl, referer: `https://www.bilibili.com/video/${meta.bvid}` }
            )
            const durl = playJson?.data?.durl?.[0]?.url
            if (!durl) {
              return { ok: false, code: 'BILI_STREAM_UNAVAILABLE', message: 'B 站未返回公开低清视频流（可能需要登录或地区受限）' }
            }
            const guestCookie = await getBiliGuestCookie({ fetchImpl })
            const mediaHeaders = { 'user-agent': BILI_UA, referer: `https://www.bilibili.com/video/${meta.bvid}` }
            if (guestCookie) mediaHeaders.cookie = guestCookie
            const mediaRes = await fetchImpl(durl, { headers: mediaHeaders })
            if (!mediaRes.ok) {
              return { ok: false, code: 'BILI_DOWNLOAD_FAILED', message: `下载 B 站视频流失败: HTTP ${mediaRes.status}` }
            }
            const buf = Buffer.from(await mediaRes.arrayBuffer())
            if (buf.length > MAX_VIDEO_DOWNLOAD_BYTES) {
              return { ok: false, code: 'VIDEO_TOO_LARGE', message: '原始视频流超过 80MB 上限，请分段观看或改看热评' }
            }
            tmpRaw = path.join(os.tmpdir(), `xc-vid-raw-${Date.now()}.mp4`)
            fs.writeFileSync(tmpRaw, buf)
          } else {
            if (!isSafeHttpImageUrl(rawUrl)) {
              return { ok: false, code: 'SSRF_BLOCKED', message: '禁止访问内网、本机或非 http(s) 视频链接' }
            }
            sourceKind = 'http_video'
            cacheKey = `url:${rawUrl}:${startSec}:${durationSec}`
            const cached = loadVideoCache().entries[cacheKey]
            if (cached && !focus) {
              return { ok: true, cached: true, title: cached.title, durationSec: cached.durationSec, notes: cached.notes }
            }
            const mediaRes = await fetchImpl(rawUrl, { headers: { 'user-agent': BILI_UA } })
            if (!mediaRes.ok) {
              return { ok: false, code: 'DOWNLOAD_FAILED', message: `下载视频失败: HTTP ${mediaRes.status}` }
            }
            const buf = Buffer.from(await mediaRes.arrayBuffer())
            if (buf.length > MAX_VIDEO_DOWNLOAD_BYTES) {
              return { ok: false, code: 'VIDEO_TOO_LARGE', message: '视频超过 80MB 上限' }
            }
            tmpRaw = path.join(os.tmpdir(), `xc-vid-raw-${Date.now()}.mp4`)
            fs.writeFileSync(tmpRaw, buf)
          }
        } else {
          // QQ 短视频
          cacheKey = `qq:${rawFile}:${startSec}:${durationSec}`
          const cached = loadVideoCache().entries[cacheKey]
          if (cached && !focus) {
            return { ok: true, cached: true, title: cached.title || 'QQ短视频', durationSec: cached.durationSec, notes: cached.notes }
          }
          if (fs.existsSync(rawFile)) {
            tmpRaw = rawFile
          } else if (transport && typeof transport.call === 'function') {
            const fileRes = await transport.call('get_file', { file: rawFile })
            const p = String(fileRes?.file || fileRes?.path || '').trim()
            if (!p || !fs.existsSync(p)) {
              return { ok: false, code: 'QQ_VIDEO_NOT_FOUND', message: 'QQ 短视频尚未缓存到本地，暂时无法读取' }
            }
            tmpRaw = p
          } else {
            return { ok: false, code: 'TRANSPORT_UNAVAILABLE', message: 'OneBot 通道未连接' }
          }
        }

        tmpLow = path.join(os.tmpdir(), `xc-vid-low-${Date.now()}.mp4`)
        const encoded = await transcodeVideoLowFps(tmpRaw, tmpLow, { startSec, durationSec, totalDurationSec })
        const videoB64 = fs.readFileSync(encoded.outputPath).toString('base64')

        const promptParts = [
          { inline_data: { mime_type: 'video/mp4', data: videoB64 } },
          {
            text: [
              '请仔细听完整原声并结合画面与屏幕花字，写一份 300~500 字的客观「看片笔记」供聊天参考：',
              '1. 如有多人对话，请根据声纹、画面说话人或人名条明确区分不同角色（例如【男生A】【女生B】【旁白】），写清各自核心意思和语气（认真/开玩笑/反讽/激动）；',
              '2. 写出关键画面变化、屏幕文字梗或反转点（不要被不匹配的字幕带偏）；',
              title ? `视频标题：${title}` : '',
              focus ? `本次重点关注：${focus}` : '',
            ]
              .filter(Boolean)
              .join('\n'),
          },
        ]

        const out = await geminiCaller({ parts: promptParts, timeoutMs: 90_000 })
        const notes = String(out?.text || '').trim()
        if (!notes) {
          return { ok: false, code: 'EMPTY_NOTES', message: '视频解析未生成有效笔记' }
        }

        saveVideoCacheEntry(cacheKey, {
          at: clock(),
          sourceKind,
          title: title || '短视频',
          durationSec: encoded.durationSec,
          fps: encoded.fps,
          notes,
        })

        return {
          ok: true,
          cached: false,
          title: title || '短视频',
          durationSec: encoded.durationSec,
          fps: encoded.fps,
          notes,
        }
      } catch (err) {
        logger(`[watch_video] 失败: ${err?.message ?? err}`)
        return {
          ok: false,
          code: err?.code || 'WATCH_VIDEO_ERROR',
          message: String(err?.message ?? err),
        }
      } finally {
        if (tmpRaw && tmpRaw.startsWith(os.tmpdir()) && fs.existsSync(tmpRaw)) {
          try { fs.unlinkSync(tmpRaw) } catch {}
        }
        if (tmpLow && fs.existsSync(tmpLow)) {
          try { fs.unlinkSync(tmpLow) } catch {}
        }
      }
    },
  }

  const readLinkTool = {
    name: 'read_link',
    description: '读取外链网页正文文本，或获取 B 站视频的标题简介与高赞热评（内置 SSRF 防护，禁访内网）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: { type: 'string', description: '要读取的 http(s) 网页链接或 B 站视频链接。' },
        mode: {
          type: 'string',
          enum: ['auto', 'article', 'bilibili_comments'],
          description: '读取模式：auto 自动判断；article 提取网页正文；bilibili_comments 读取 B 站视频元数据与高赞热评。',
        },
      },
    },
    async execute(args = {}) {
      try {
        const url = String(args?.url ?? '').trim()
        const mode = String(args?.mode || 'auto')
        if (!isSafeHttpImageUrl(url)) {
          return { ok: false, code: 'SSRF_BLOCKED', message: '禁止访问内网、本机或非 http(s) 链接' }
        }

        if (mode === 'bilibili_comments' || (mode === 'auto' && /bilibili\.com|b23\.tv/i.test(url))) {
          const bvid = await resolveBvid(url, { fetchImpl })
          if (bvid) {
            const meta = await fetchBiliView(bvid, { fetchImpl })
            let comments = []
            try {
              const j = await fetchBiliJson(
                `https://api.bilibili.com/x/v2/reply/main?type=1&oid=${meta.aid}&mode=3&ps=6`,
                { fetchImpl, referer: `https://www.bilibili.com/video/${meta.bvid}` }
              )
              const replies = Array.isArray(j?.data?.replies) ? j.data.replies : []
              comments = replies.slice(0, 6).map((rp) => ({
                author: rp?.member?.uname || '',
                likes: rp?.like || 0,
                text: String(rp?.content?.message || '').replace(/\s+/g, ' ').slice(0, 180),
              }))
            } catch {
              comments = []
            }
            return {
              ok: true,
              kind: 'bilibili',
              ...meta,
              comments,
              note: '以上为B站视频元数据与高赞热评（尚未观看正片）',
            }
          }
        }

        const res = await fetchImpl(url, {
          headers: { 'user-agent': BILI_UA, accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8' },
          redirect: 'follow',
        })
        if (!res.ok) {
          return { ok: false, code: 'HTTP_ERROR', message: `网页访问失败: HTTP ${res.status}` }
        }
        if (res.url && !isSafeHttpImageUrl(res.url)) {
          return { ok: false, code: 'SSRF_BLOCKED', message: '重定向目标指向受限内网地址' }
        }
        const raw = await res.text()
        const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
        const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim().slice(0, 120) : ''
        const text = raw
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&nbsp;/gi, ' ')
          .replace(/&amp;/gi, '&')
          .replace(/&lt;/gi, '<')
          .replace(/&gt;/gi, '>')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 2500)

        return { ok: true, kind: 'article', url: res.url || url, title, text }
      } catch (err) {
        logger(`[read_link] 失败: ${err?.message ?? err}`)
        return { ok: false, code: 'READ_LINK_ERROR', message: String(err?.message ?? err) }
      }
    },
  }

  return {
    tools: [watchVideoTool, readLinkTool],
    resolveVoiceTranscripts,
    resolveCardAndVideoHints,
    transcodeVideoLowFps,
  }
}
