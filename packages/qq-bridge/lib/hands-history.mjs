// 群聊按需爬楼只读工具（qq_read_history）：
// - 平时零开销，当小丛突然被叫进场没看懂、或准备主动进群发言前，按需往上翻 5~40 条记录
// - 双级数据源：优先读本地 messageCache；条数不够时带 3s 超时调 Anchor get_group_msg_history 补拉合并
// - 隐私硬门禁：群内只许查本群（禁跨群）；陌生人私聊拒绝；主人私聊/独处只许查白名单群

const HISTORY_TIMEOUT_MS = 3000
const MAX_TOTAL_CHARS = 2600
const MAX_LINE_CHARS = 140

function toIdSet(val) {
  if (!val) return new Set()
  const arr = val instanceof Set ? [...val] : Array.isArray(val) ? val : []
  return new Set(arr.map((x) => String(x ?? '').trim()).filter(Boolean))
}

function formatTimeHHMM(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return '--:--'
  return new Date(n + 8 * 3600_000).toISOString().slice(11, 16)
}

function segmentsToReadableText(msg) {
  const segs = Array.isArray(msg?.message) ? msg.message : null
  if (!segs) {
    return String(msg?.raw_message ?? msg?.text ?? '').replace(/\s+/g, ' ').trim()
  }
  const parts = []
  for (const seg of segs) {
    if (!seg || typeof seg !== 'object') continue
    const t = String(seg.type || '').toLowerCase()
    const d = seg.data || {}
    if (t === 'text') parts.push(String(d.text ?? ''))
    else if (t === 'image') parts.push('[图片]')
    else if (t === 'face') parts.push('[表情]')
    else if (t === 'record') parts.push('[语音]')
    else if (t === 'video') parts.push('[视频]')
    else if (t === 'at') parts.push(`@${String(d.name || d.qq || '').trim()}`)
    else if (t === 'reply') parts.push('[回复]')
    else if (t === 'forward') parts.push('[聊天记录]')
    else if (t === 'json') parts.push('[卡片]')
  }
  const joined = parts.join(' ').replace(/\s+/g, ' ').trim()
  return joined || String(msg?.raw_message ?? '').replace(/\s+/g, ' ').trim()
}

function clipText(s, maxLen) {
  const str = String(s ?? '').replace(/\s+/g, ' ').trim()
  if (!str) return ''
  return str.length <= maxLen ? str : `${str.slice(0, maxLen)}…`
}

export function createHandsHistory({
  transport = null,
  messageCache = null,
  getAllowedGroups = () => [],
  getObserveGroups = () => [],
  getOwnerUins = () => [],
  getActiveContext = () => null,
  groupProfileFor = async () => null,
  getRecentGroupId = () => '',
  selfId = '',
  selfDisplayName = () => '我',
  toOneBotId = (x) => String(x),
  prepareInjectedText = (s) => ({ text: String(s ?? ''), forged: false, hits: [] }),
  sanitizeDisplayName = (s) => String(s ?? '').trim(),
  logger = () => {},
  clock = Date.now,
} = {}) {
  function getPermittedGroupIds() {
    const allowed = toIdSet(getAllowedGroups())
    const observe = toIdSet(getObserveGroups())
    return [...new Set([...allowed, ...observe])]
  }

  async function resolveGroupName(gid) {
    try {
      const prof = await groupProfileFor(gid)
      return String(prof?.name ?? '').trim() || gid
    } catch {
      return gid
    }
  }

  async function resolveTargetGroup(args = {}) {
    const active = getActiveContext() || null
    const reqGid = String(args.group_id ?? '').trim()
    const reqName = String(args.group_name ?? '').trim()

    if (active && active.messageType === 'group') {
      const curGid = String(active.groupId ?? '').trim()
      if (!curGid) {
        return { ok: false, code: 'MISSING_GROUP', error: '当前群信息缺失' }
      }
      if ((reqGid && reqGid !== curGid) || reqName) {
        return {
          ok: false,
          code: 'CROSS_GROUP_DENIED',
          error: '群聊中只能查看当前本群的历史记录，禁止跨群偷看其他群消息',
        }
      }
      return { ok: true, groupId: curGid }
    }

    if (active && active.messageType === 'private') {
      const owners = toIdSet(getOwnerUins())
      const uid = String(active.userId ?? '').trim()
      if (!owners.has(uid)) {
        return {
          ok: false,
          code: 'OWNER_ONLY',
          error: '只有主人私聊或独处时才能查看群聊历史记录',
        }
      }
    }

    const permittedIds = getPermittedGroupIds()
    if (permittedIds.length === 0) {
      return { ok: false, code: 'NO_ALLOWED_GROUPS', error: '当前没有配置允许查看的白名单群' }
    }
    const permittedSet = new Set(permittedIds)

    if (reqGid) {
      if (!permittedSet.has(reqGid)) {
        return { ok: false, code: 'GROUP_NOT_ALLOWED', error: `群 ${reqGid} 不在白名单中，禁止读取` }
      }
      return { ok: true, groupId: reqGid }
    }

    if (reqName) {
      const list = []
      for (const gid of permittedIds) {
        list.push({ group_id: gid, group_name: await resolveGroupName(gid) })
      }
      const needle = reqName.toLowerCase()
      const hits = list.filter((g) => g.group_name.toLowerCase().includes(needle) || g.group_id === reqName)
      if (hits.length === 1) return { ok: true, groupId: hits[0].group_id }
      return {
        ok: false,
        code: hits.length === 0 ? 'GROUP_NAME_NOT_FOUND' : 'GROUP_NAME_AMBIGUOUS',
        error: hits.length === 0 ? `未找到包含「${reqName}」的白名单群` : '匹配到多个群，请指定 group_id',
        groups: list,
      }
    }

    let recent = ''
    try {
      recent = String((await getRecentGroupId(permittedIds)) || '').trim()
    } catch {}
    if (recent && permittedSet.has(recent)) {
      return { ok: true, groupId: recent }
    }
    if (permittedIds.length === 1) {
      return { ok: true, groupId: permittedIds[0] }
    }
    return {
      ok: false,
      code: 'GROUP_REQUIRED',
      error: '请指定要翻看哪个群（group_id 或 group_name）',
    }
  }

  function readFromCache(convKey) {
    if (!messageCache || typeof messageCache.toArray !== 'function') return []
    const out = []
    for (const entry of messageCache.toArray()) {
      if (!entry || entry.conversationKey !== convKey) continue
      const atMs = Number.isFinite(Number(entry.at)) ? Number(entry.at) : clock()
      out.push({
        messageId: String(entry.messageId ?? ''),
        at: atMs,
        isSelf: entry.isSelf === true || (selfId && String(entry.senderUin ?? '') === String(selfId)),
        displayName: entry.isSelf
          ? selfDisplayName()
          : sanitizeDisplayName(entry.displayName) || `QQ${String(entry.senderUin ?? '').slice(-4) || '群友'}`,
        text: String(entry.text ?? ''),
      })
    }
    return out
  }

  async function fetchFromOneBot(groupId, count) {
    if (!transport || typeof transport.call !== 'function') return null
    let timer = null
    try {
      const callPromise = transport.call('get_group_msg_history', {
        group_id: toOneBotId(groupId),
        count,
      })
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), HISTORY_TIMEOUT_MS)
      })
      const data = await Promise.race([callPromise, timeoutPromise])
      const messages = Array.isArray(data?.messages) ? data.messages : Array.isArray(data) ? data : null
      if (!messages) return null
      return messages.map((m) => {
        const uid = String(m?.sender?.user_id ?? m?.user_id ?? '')
        const isSelf = Boolean(selfId && uid === String(selfId))
        const rawName = String(m?.sender?.card || m?.sender?.nickname || '').trim()
        const displayName = isSelf
          ? selfDisplayName()
          : sanitizeDisplayName(rawName) || `QQ${uid.slice(-4) || '群友'}`
        const t = Number(m?.time)
        const at = Number.isFinite(t) && t > 0 ? (t < 1e12 ? t * 1000 : t) : clock()
        return {
          messageId: String(m?.message_id ?? ''),
          at,
          isSelf,
          displayName,
          text: segmentsToReadableText(m),
        }
      })
    } catch (err) {
      logger(`[qq_read_history] get_group_msg_history 降级回退缓存: ${err?.message ?? err}`)
      return null
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  const toolDef = {
    name: 'qq_read_history',
    description:
      '往上翻看 QQ 群里前面的聊天记录（只读，不发消息）。' +
      '当你突然被叫进群聊没看懂前面在聊什么、或准备用 qq_speak_group 进群发言前想先摸清气氛时使用。' +
      '在群里只能翻当前本群；私聊/独处时可传 group_id 或 group_name 查看白名单群。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        group_id: { type: 'string', description: '目标 QQ 群号（群聊中可省略，默认当前群）。' },
        group_name: { type: 'string', description: '白名单群名关键词（仅限私聊/独处时使用）。' },
        count: {
          type: 'integer',
          minimum: 5,
          maximum: 40,
          description: '往上翻看的消息条数，默认 25 条（范围 5~40）。',
        },
      },
    },
    async execute(args = {}) {
      const target = await resolveTargetGroup(args)
      if (!target.ok) {
        return { ok: false, code: target.code, error: target.error, ...(target.groups ? { groups: target.groups } : {}) }
      }

      const groupId = target.groupId
      const convKey = `qq:g${groupId}`
      const rawCount = Number(args.count)
      const limit = Number.isFinite(rawCount) ? Math.max(5, Math.min(40, Math.round(rawCount))) : 25

      const cached = readFromCache(convKey)
      let merged = cached
      let source = 'cache'

      if (cached.length < limit) {
        const remote = await fetchFromOneBot(groupId, limit)
        if (Array.isArray(remote) && remote.length > 0) {
          source = cached.length > 0 ? 'cache+onebot' : 'onebot'
          const byKey = new Map()
          for (const item of remote) {
            const k = item.messageId ? `id:${item.messageId}` : `t:${item.at}:${item.displayName}:${item.text.slice(0, 20)}`
            byKey.set(k, item)
          }
          for (const item of cached) {
            const k = item.messageId ? `id:${item.messageId}` : `t:${item.at}:${item.displayName}:${item.text.slice(0, 20)}`
            byKey.set(k, item)
          }
          merged = [...byKey.values()].sort((a, b) => a.at - b.at)
        }
      }

      const sliced = merged.slice(-limit)
      const lines = []
      for (const item of sliced) {
        const prepared = prepareInjectedText(item.text)
        const clean = clipText(prepared?.text ?? item.text, MAX_LINE_CHARS)
        if (!clean) continue
        const who = item.isSelf ? '我' : item.displayName
        lines.push(`[${formatTimeHHMM(item.at)}] ${who}: ${clean}`)
      }

      // 超过总字数预算时从最旧的丢弃，保留最新消息
      let start = 0
      const totalLen = () => lines.slice(start).join('\n').length
      while (start < lines.length - 1 && totalLen() > MAX_TOTAL_CHARS) {
        start += 1
      }
      const kept = lines.slice(start)
      const groupName = await resolveGroupName(groupId)

      return {
        ok: true,
        group_id: groupId,
        group_name: groupName,
        source,
        count: kept.length,
        history: kept.join('\n') || '（暂无更早的群聊记录）',
      }
    },
  }

  return { tools: [toolDef] }
}
