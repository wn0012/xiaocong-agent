const HOUR_MS = 60 * 60_000
const COOLDOWN_MS = 60_000
const MAX_PER_HOUR = 10
const DAILY_CAP = 30

function dayKey(ts) {
  const d = new Date(ts)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function cleanSpeechText(raw) {
  return String(raw ?? '')
    .replace(/\[\[feel:[^\]]*\]\]/gi, '')
    .replace(/\[SILENT\]/gi, '')
    .trim()
}

export function createHandsVoice({
  transport,
  getOwnerUins = () => [],
  getActiveContext = () => null,
  voiceSpeakUrl = 'http://127.0.0.1:3098/api/voice/speak',
  fetchImpl = fetch,
  logger = () => {},
  clock = Date.now,
} = {}) {
  const perTarget = new Map()
  let currentDay = dayKey(clock())
  let sentToday = 0
  let lastSentAt = 0

  function rollDay(now) {
    const k = dayKey(now)
    if (k !== currentDay) {
      currentDay = k
      sentToday = 0
    }
  }

  function checkAndReserveRate(uid, now) {
    rollDay(now)
    if (sentToday >= DAILY_CAP) {
      return { ok: false, code: 'DAILY_CAP', message: `今日 QQ 语音条已达上限（${DAILY_CAP} 条/日）` }
    }
    const rec = perTarget.get(uid) || { lastAt: 0, stamps: [] }
    rec.stamps = rec.stamps.filter((t) => now - t < HOUR_MS)
    if (rec.lastAt > 0 && now - rec.lastAt < COOLDOWN_MS) {
      const waitSec = Math.ceil((COOLDOWN_MS - (now - rec.lastAt)) / 1000)
      return { ok: false, code: 'COOLDOWN', message: `语音发送冷却中，请 ${waitSec}s 后再试` }
    }
    if (rec.stamps.length >= MAX_PER_HOUR) {
      return { ok: false, code: 'HOURLY_CAP', message: `同一私聊对象每小时最多发 ${MAX_PER_HOUR} 条语音` }
    }
    return { ok: true, rec }
  }

  function commitRate(uid, rec, now) {
    rec.lastAt = now
    rec.stamps.push(now)
    perTarget.set(uid, rec)
    sentToday += 1
    lastSentAt = now
  }

  const toolDef = {
    name: 'qq_send_voice',
    description:
      '用你自己的声音给当前私聊对象（或主人）发一条 QQ 语音条。' +
      '仅在私聊合适时自然使用（如撒娇、吐槽、说晚安或对方想听你说话），不要每条都发语音。仅支持私聊，字数 4～240 字。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: { type: 'string', description: '要说出口的语音内容（纯口语，4～240字）' },
        user_id: { type: 'string', description: '私聊目标 QQ 号（可选，默认当前私聊对象或主人）' },
      },
    },
    async execute(args = {}) {
      const active = getActiveContext() || null
      const explicitUid = String(args.user_id ?? '').trim()
      if (!explicitUid && active && active.messageType === 'group') {
        return { ok: false, code: 'PRIVATE_ONLY', message: 'QQ 语音条仅限私聊（当前私聊对象或主人），禁止发往群聊' }
      }

      const owners = new Set((getOwnerUins() || []).map((u) => String(u ?? '').trim()).filter(Boolean))
      const fallbackOwner = [...owners][0] || ''
      const uid = explicitUid || (active?.messageType === 'private' ? String(active.userId ?? '').trim() : '') || fallbackOwner
      if (!uid) {
        return { ok: false, code: 'MISSING_TARGET', message: '缺少私聊目标 QQ 号' }
      }

      const isActivePrivate = Boolean(active && active.messageType === 'private' && String(active.userId) === uid)
      if (!owners.has(uid) && !isActivePrivate) {
        return { ok: false, code: 'PRIVATE_ONLY', message: 'QQ 语音条仅限私聊（当前私聊对象或主人），禁止发往群聊' }
      }

      const cleanText = cleanSpeechText(args.text)
      if (cleanText.length < 4 || cleanText.length > 240) {
        return { ok: false, code: 'TEXT_LENGTH', message: '语音内容需在 4～240 字之间' }
      }

      const now = clock()
      const gate = checkAndReserveRate(uid, now)
      if (!gate.ok) return gate

      if (!transport || typeof transport.call !== 'function') {
        return { ok: false, code: 'TRANSPORT_UNAVAILABLE', message: 'OneBot 通道未连接' }
      }

      let resp
      let buf
      try {
        resp = await fetchImpl(voiceSpeakUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: cleanText }),
          signal: AbortSignal.timeout(20_000),
        })
        if (!resp.ok) {
          return { ok: false, code: 'VOICE_HUB_UNAVAILABLE', message: '小丛声音服务暂未响应，请改用文字回复' }
        }
        buf = Buffer.from(await resp.arrayBuffer())
        if (!buf.length) {
          return { ok: false, code: 'VOICE_HUB_UNAVAILABLE', message: '小丛声音服务返回空音频，请改用文字回复' }
        }
      } catch (err) {
        logger(`[hands-voice] voice speak error: ${err?.message ?? err}`)
        return { ok: false, code: 'VOICE_HUB_UNAVAILABLE', message: '小丛声音服务暂未响应，请改用文字回复' }
      }

      try {
        const b64 = buf.toString('base64')
        const sendTarget = /^\d+$/.test(uid) ? Number(uid) : uid
        const res = await transport.call('send_private_msg', {
          user_id: sendTarget,
          message: [{ type: 'record', data: { file: `base64://${b64}` } }],
        })
        commitRate(uid, gate.rec, now)
        const provider = resp.headers?.get?.('X-TTS-Provider') || ''
        logger(`[hands-voice] qq_send_voice ok target=u${uid} chars=${cleanText.length} bytes=${buf.length} provider=${provider}`)
        return {
          ok: true,
          target: `private:${uid}`,
          chars: cleanText.length,
          bytes: buf.length,
          provider,
          message_id: res?.message_id ?? null,
        }
      } catch (err) {
        return { ok: false, code: 'SEND_VOICE_FAILED', message: String(err?.message ?? err) }
      }
    },
  }

  return {
    tools: [toolDef],
    stats: () => ({ sentToday, lastSentAt }),
  }
}
