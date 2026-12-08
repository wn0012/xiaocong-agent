// lib/hands-3a.mjs —— 第三步 3-A「感官与轻互动」工具集
// 提供：qq_emoji_list / qq_send_emoji / qq_save_emoji / qq_react_emoji / qq_poke
// 全部带确定性白名单、禁观察群拦截、同会话/全局频控与结构化错误返回（绝不抛异常）。

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { decodeBase64Payload, detectImageMediaType, isSafeHttpImageUrl } from './media-image.mjs'

const EMOJI_NOTES_FILE = 'emoji-notes.json'
const EMOJI_CACHE_TTL_MS = 5 * 60_000

function toId(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  return /^\d{1,20}$/.test(s) ? Number(s) : s
}

function writeJsonAtomic(filePath, data) {
  if (!filePath) return
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, filePath)
}

function readNotesFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return { version: 1, notes: {} }
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && parsed.notes && typeof parsed.notes === 'object') {
      return { version: 1, notes: parsed.notes }
    }
  } catch {
    // 坏文件降级为空
  }
  return { version: 1, notes: {} }
}

/**
 * 简单内存滑动窗口频控器：支持冷却 + 小时上限 + 日上限。
 */
class RateGuard {
  constructor(clock = Date.now) {
    this.clock = clock
    this.events = new Map()
  }

  checkAndRecord(bucket, { cooldownMs = 0, maxPerHour = 0, maxPerDay = 0 } = {}) {
    const now = this.clock()
    const list = (this.events.get(bucket) || []).filter((t) => now - t < 24 * 3600_000)
    if (cooldownMs > 0 && list.length > 0 && now - list[list.length - 1] < cooldownMs) {
      const waitSec = Math.ceil((cooldownMs - (now - list[list.length - 1])) / 1000)
      return { ok: false, code: 'RATE_COOLDOWN', message: `操作太频繁，请等 ${waitSec} 秒后再试` }
    }
    if (maxPerHour > 0) {
      const hourCount = list.filter((t) => now - t < 3600_000).length
      if (hourCount >= maxPerHour) {
        return { ok: false, code: 'RATE_HOUR_LIMIT', message: `已达到每小时上限（${maxPerHour} 次）` }
      }
    }
    if (maxPerDay > 0 && list.length >= maxPerDay) {
      return { ok: false, code: 'RATE_DAY_LIMIT', message: `已达到每日上限（${maxPerDay} 次）` }
    }
    list.push(now)
    this.events.set(bucket, list)
    return { ok: true }
  }
}

export function createHands3A({
  transport,
  dataDir = '',
  getAllowedGroups = () => null,
  getObserveGroups = () => [],
  getOwnerUins = () => [],
  getRecentImages = () => [],
  getActiveContext = () => null,
  getCachedMessage = () => null,
  logger = () => {},
  clock = Date.now,
} = {}) {
  const notesPath = dataDir ? path.join(dataDir, EMOJI_NOTES_FILE) : ''
  const rate = new RateGuard(clock)
  let emojiCache = { at: 0, list: null }

  function checkTargetAllowed({ groupId = '', userId = '' } = {}) {
    const gid = String(groupId ?? '').trim()
    const uid = String(userId ?? '').trim()
    if (!gid && !uid) {
      return { ok: false, code: 'MISSING_TARGET', message: '缺少目标 group_id 或 user_id' }
    }
    if (gid) {
      const obs = new Set((getObserveGroups() || []).map(String))
      if (obs.has(gid)) {
        return { ok: false, code: 'OBSERVE_ONLY_GROUP', message: `群 ${gid} 处于只读观察模式，禁止主动互动或发送表情` }
      }
      const allowed = getAllowedGroups()
      if (allowed !== null) {
        const allowSet = new Set((allowed || []).map(String))
        if (!allowSet.has(gid)) {
          return { ok: false, code: 'GROUP_NOT_ALLOWED', message: `群 ${gid} 不在白名单内` }
        }
      }
      return { ok: true, groupId: gid, userId: uid }
    }
    const owners = new Set((getOwnerUins() || []).map(String))
    const active = getActiveContext()
    const isActivePrivate = active && active.messageType === 'private' && String(active.userId) === uid
    if (!owners.has(uid) && !isActivePrivate) {
      return { ok: false, code: 'PRIVATE_TARGET_NOT_ALLOWED', message: '私聊互动仅限主人或当前正在对话的对象' }
    }
    return { ok: true, groupId: '', userId: uid }
  }

  function resolveGroupAndUser(args = {}) {
    const active = getActiveContext() || {}
    const gid = String(args.group_id ?? (args.user_id ? '' : active.groupId ?? '')).trim()
    const uid = String(args.user_id ?? (gid ? '' : active.userId ?? '')).trim()
    return { gid, uid, active }
  }

  async function fetchEmojiList(forceRefresh = false) {
    const now = clock()
    if (!forceRefresh && Array.isArray(emojiCache.list) && now - emojiCache.at < EMOJI_CACHE_TTL_MS) {
      return emojiCache.list
    }
    if (!transport || typeof transport.call !== 'function') {
      throw new Error('OneBot 通道未连接')
    }
    const raw = await transport.call('fetch_custom_face_detail', { count: 200 })
    const list = Array.isArray(raw) ? raw : []
    emojiCache = { at: now, list }
    return list
  }

  const tools = [
    {
      name: 'qq_emoji_list',
      description:
        '查看你收藏的 QQ 表情包列表（返回 md5、描述 desc、以及你之前存图时写下的备注 note）。' +
        '发收藏表情前可先用这个工具按关键词查找对应的 md5。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', description: '可选关键词，按 desc 或 note 过滤。' },
          limit: { type: 'number', minimum: 1, maximum: 60, description: '最多返回条数，默认 25。' },
          refresh: { type: 'boolean', description: '是否强制刷新收藏列表，默认 false。' },
        },
      },
      async execute(args = {}) {
        try {
          const list = await fetchEmojiList(args.refresh === true)
          const notes = readNotesFile(notesPath).notes
          const q = String(args.query ?? '').trim().toLowerCase()
          const lim = Math.max(1, Math.min(60, Math.trunc(Number(args.limit) || 25)))
          let items = list.map((e) => {
            const md5 = String(e.md5 || e.id || '').trim()
            const noteEntry = notes[md5.toLowerCase()]
            return {
              md5,
              desc: String(e.desc || '').trim(),
              note: noteEntry?.note ? String(noteEntry.note) : '',
            }
          }).filter((x) => x.md5)
          if (q) {
            items = items.filter(
              (x) => x.desc.toLowerCase().includes(q) || x.note.toLowerCase().includes(q) || x.md5.toLowerCase().includes(q),
            )
          }
          return {
            ok: true,
            total: list.length,
            matched: items.length,
            items: items.slice(0, lim),
          }
        } catch (err) {
          return { ok: false, code: 'EMOJI_LIST_FAILED', message: String(err?.message ?? err) }
        }
      },
    },
    {
      name: 'qq_send_emoji',
      description:
        '向当前聊天（或指定白名单群/私聊对象）发送一张你收藏的 QQ 表情包。' +
        '需要传入 md5（可先用 qq_emoji_list 查询）；群号或用户号留空时自动发往当前正在聊天的对象。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['md5'],
        properties: {
          md5: { type: 'string', description: '收藏表情的 md5。' },
          group_id: { type: 'string', description: '目标群号（可选，默认当前群）。' },
          user_id: { type: 'string', description: '私聊目标 QQ 号（可选，默认当前私聊对象）。' },
          sticker: { type: 'boolean', description: '是否作为表情包发送，默认 true。' },
        },
      },
      async execute(args = {}) {
        const md5 = String(args.md5 ?? '').trim()
        if (!md5) return { ok: false, code: 'VALIDATION', message: '缺少 md5 参数' }
        const { gid, uid } = resolveGroupAndUser(args)
        const targetCheck = checkTargetAllowed({ groupId: gid, userId: gid ? '' : uid })
        if (!targetCheck.ok) return targetCheck

        const convBucket = gid ? `send_emoji:g${gid}` : `send_emoji:u${uid}`
        const r1 = rate.checkAndRecord(convBucket, { cooldownMs: 25_000, maxPerHour: 12 })
        if (!r1.ok) return r1
        const rGlobal = rate.checkAndRecord('send_emoji:global', { maxPerDay: 60 })
        if (!rGlobal.ok) return rGlobal

        try {
          if (!transport || typeof transport.call !== 'function') {
            return { ok: false, code: 'TRANSPORT_UNAVAILABLE', message: 'OneBot 通道未连接' }
          }
          const payload = {
            md5,
            sticker: args.sticker === false ? 0 : 1,
            ...(gid ? { group_id: toId(gid) } : { user_id: toId(uid) }),
          }
          const res = await transport.call('send_fav_emoji', payload)
          logger(`[hands-3a] qq_send_emoji ok target=${gid ? 'g' + gid : 'u' + uid} md5=${md5.slice(0, 8)}`)
          return {
            ok: true,
            md5,
            target: gid ? `group:${gid}` : `private:${uid}`,
            message_id: res?.message_id ?? null,
          }
        } catch (err) {
          return { ok: false, code: 'SEND_EMOJI_FAILED', message: String(err?.message ?? err) }
        }
      },
    },
    {
      name: 'qq_save_emoji',
      description:
        '把当前聊天或最近刚收到的一张好玩图片收藏进你自己的 QQ 表情包，并顺手记一句语义备注（方便以后按关键词搜出来）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          note: { type: 'string', description: '给这张表情包写一句简短备注（如：无语猫猫、贴贴、笑哭）。' },
          file: { type: 'string', description: '图片文件名或 URL（可选；留空自动取当前会话刚收到的最新一张图）。' },
          conversation_key: { type: 'string', description: '会话键（可选，默认当前对话）。' },
        },
      },
      async execute(args = {}) {
        const rHour = rate.checkAndRecord('save_emoji:global', { maxPerHour: 10 })
        if (!rHour.ok) return rHour

        const active = getActiveContext() || {}
        const convKey = String(args.conversation_key ?? active.conversationKey ?? '').trim()
        let fileArg = String(args.file ?? '').trim()
        if (!fileArg && convKey) {
          const recent = getRecentImages(convKey) || []
          if (recent.length > 0) {
            fileArg = String(recent[0].file || recent[0].url || '').trim()
          }
        }
        if (!fileArg) {
          return { ok: false, code: 'NO_IMAGE_FOUND', message: '当前会话没有找到可收藏的图片' }
        }
        try {
          if (!transport || typeof transport.call !== 'function') {
            return { ok: false, code: 'TRANSPORT_UNAVAILABLE', message: 'OneBot 通道未连接' }
          }
          let buf = decodeBase64Payload(fileArg)
          let remoteUrl = isSafeHttpImageUrl(fileArg) ? fileArg : ''
          if (!buf && !remoteUrl) {
            const imgRes = await transport.call('get_image', { file: fileArg })
            const b64 = imgRes?.base64 ?? imgRes?.data?.base64 ?? ''
            if (typeof b64 === 'string' && b64) buf = decodeBase64Payload(b64)
            const u = String(imgRes?.url ?? imgRes?.data?.url ?? '').trim()
            if (!buf && isSafeHttpImageUrl(u)) remoteUrl = u
          }
          if (!buf && remoteUrl) {
            const resp = await fetch(remoteUrl, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(8000) })
            if (resp.ok) buf = Buffer.from(await resp.arrayBuffer())
          }
          if (!buf || !detectImageMediaType(buf)) {
            return { ok: false, code: 'INVALID_IMAGE', message: '没能拿到有效的图片数据' }
          }
          const md5 = crypto.createHash('md5').update(buf).digest('hex').toUpperCase()
          const b64Param = 'base64://' + buf.toString('base64')
          await transport.call('add_custom_face', { file: b64Param })
          emojiCache = { at: 0, list: null }

          const note = String(args.note ?? '').trim().slice(0, 80)
          if (note && notesPath) {
            const store = readNotesFile(notesPath)
            store.notes[md5.toLowerCase()] = { note, savedAt: new Date(clock()).toISOString() }
            writeJsonAtomic(notesPath, store)
          }
          logger(`[hands-3a] qq_save_emoji ok md5=${md5.slice(0, 8)} note=${note || '(无)'}`)
          return { ok: true, md5, note }
        } catch (err) {
          return { ok: false, code: 'SAVE_EMOJI_FAILED', message: String(err?.message ?? err) }
        }
      },
    },
    {
      name: 'qq_react_emoji',
      description:
        '给某条 QQ 消息贴一个表情回应（无需专门打字回复，像群友一样顺手点个赞或贴个表情）。' +
        '常用 emoji_id：76(赞)、66(爱心)、424(续火)、128077(👍)、128514(😂)、128557(😭)、10024(✨)。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['emoji_id'],
        properties: {
          emoji_id: { type: 'string', description: 'QQ 表情 ID 或 Unicode 码点数字串（如 76、66、128077）。' },
          message_id: { type: 'string', description: '目标消息 ID（可选，默认当前刚收到的这条消息）。' },
          set: { type: 'boolean', description: 'true 贴上，false 取消，默认 true。' },
        },
      },
      async execute(args = {}) {
        const emojiId = String(args.emoji_id ?? '').trim()
        if (!emojiId) return { ok: false, code: 'VALIDATION', message: '缺少 emoji_id' }
        const active = getActiveContext() || {}
        const mid = String(args.message_id ?? active.messageId ?? '').trim()
        if (!mid) return { ok: false, code: 'MISSING_MESSAGE_ID', message: '缺少目标 message_id' }

        const cached = getCachedMessage(mid)
        if (cached && cached.isGroup && cached.conversationKey?.startsWith('qq:g')) {
          const gid = cached.conversationKey.slice(4)
          const check = checkTargetAllowed({ groupId: gid })
          if (!check.ok) return check
        } else if (active.groupId) {
          const check = checkTargetAllowed({ groupId: active.groupId })
          if (!check.ok) return check
        }

        const bucket = `react:${active.conversationKey || mid}`
        const r = rate.checkAndRecord(bucket, { cooldownMs: 15_000, maxPerHour: 20 })
        if (!r.ok) return r

        try {
          if (!transport || typeof transport.call !== 'function') {
            return { ok: false, code: 'TRANSPORT_UNAVAILABLE', message: 'OneBot 通道未连接' }
          }
          await transport.call('set_msg_emoji_like', {
            message_id: toId(mid),
            emoji_id: emojiId,
            set: args.set !== false,
          })
          logger(`[hands-3a] qq_react_emoji ok mid=${mid} emoji=${emojiId}`)
          return { ok: true, message_id: mid, emoji_id: emojiId }
        } catch (err) {
          return { ok: false, code: 'REACT_EMOJI_FAILED', message: String(err?.message ?? err) }
        }
      },
    },
    {
      name: 'qq_poke',
      description: '在群里或私聊里轻轻戳一戳对方（别频繁刷，偶尔互动用）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          user_id: { type: 'string', description: '要戳的 QQ 号（可选，默认当前对话的对方）。' },
          group_id: { type: 'string', description: '所在群号（可选，默认当前群；私聊留空）。' },
        },
      },
      async execute(args = {}) {
        const active = getActiveContext() || {}
        const gid = String(args.group_id ?? (args.user_id && !active.groupId ? '' : active.groupId ?? '')).trim()
        const uid = String(args.user_id ?? active.userId ?? '').trim()
        if (!uid) return { ok: false, code: 'MISSING_TARGET', message: '缺少要戳的 user_id' }

        const check = checkTargetAllowed({ groupId: gid, userId: uid })
        if (!check.ok) return check

        const rTarget = rate.checkAndRecord(`poke:u${uid}`, { cooldownMs: 120_000 })
        if (!rTarget.ok) return rTarget
        const rGlobal = rate.checkAndRecord('poke:global', { maxPerHour: 6 })
        if (!rGlobal.ok) return rGlobal

        try {
          if (!transport || typeof transport.call !== 'function') {
            return { ok: false, code: 'TRANSPORT_UNAVAILABLE', message: 'OneBot 通道未连接' }
          }
          const payload = gid ? { group_id: toId(gid), user_id: toId(uid) } : { user_id: toId(uid) }
          await transport.call('send_poke', payload)
          logger(`[hands-3a] qq_poke ok target=${gid ? 'g' + gid + '#' : 'u'}${uid}`)
          return { ok: true, user_id: uid, ...(gid ? { group_id: gid } : {}) }
        } catch (err) {
          return { ok: false, code: 'POKE_FAILED', message: String(err?.message ?? err) }
        }
      },
    },
  ]

  return { tools, notesPath }
}
