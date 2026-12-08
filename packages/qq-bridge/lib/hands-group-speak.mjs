// 主动群聊发言工具（qq_speak_group）：
// - 允许「主人私聊授权中」或「独处自主会话 (solo)」往白名单 QQ 群主动冒泡或开口说话
// - 群聊场景 & 非主人私聊严格拒绝，防止群友注入跨群刷屏或复读
// - 复用出口清洗与分条发送，并回填群上下文缓冲与 episodes 经历表

const OWNER_COOLDOWN_MS = 15_000
const OWNER_HOURLY_CAP = 12
const OWNER_DAILY_CAP = 40

const SOLO_COOLDOWN_MS = 30 * 60_000
const SOLO_GROUP_DAILY_CAP = 3
const SOLO_TOTAL_DAILY_CAP = 5

const HOUR_MS = 3600_000

function dayKey(ts) {
  const d = new Date(ts + 8 * 3600_000)
  return d.toISOString().slice(0, 10)
}

function cleanInputText(raw) {
  return String(raw ?? '')
    .replace(/\[\[feel:[^\]]*\]\]/gi, '')
    .replace(/\[SILENT\]/gi, '')
    .trim()
}

function toIdSet(val) {
  if (!val) return new Set()
  const arr = val instanceof Set ? [...val] : Array.isArray(val) ? val : []
  return new Set(arr.map((x) => String(x ?? '').trim()).filter(Boolean))
}

export function createHandsGroupSpeak({
  getAllowedGroups = () => [],
  getObserveGroups = () => [],
  getOwnerUins = () => [],
  getActiveContext = () => null,
  groupProfileFor = async () => null,
  getRecentGroupId = () => '',
  scrubText = (text) => ({ text: String(text ?? ''), blocked: false }),
  sendGroupChunks = async () => ({ sentIds: [], pieces: [] }),
  recordGroupBuffer = () => {},
  recordEpisode = async () => {},
  logger = () => {},
  clock = Date.now,
} = {}) {
  const ownerGroupStamps = new Map()
  const soloGroupDaily = new Map()
  let currentDay = dayKey(clock())
  let ownerSentToday = 0
  let ownerLastSentAt = 0
  let soloSentToday = 0
  let soloLastSentAt = 0

  function rollDay(now) {
    const k = dayKey(now)
    if (k !== currentDay) {
      currentDay = k
      ownerSentToday = 0
      soloSentToday = 0
      soloGroupDaily.clear()
    }
  }

  function resolveCallerMode() {
    const active = getActiveContext() || null
    if (!active) return { ok: true, mode: 'solo' }
    if (active.messageType === 'group') {
      return {
        ok: false,
        code: 'GROUP_CONTEXT_DENIED',
        error: '当前已经在群聊会话中，请直接说话，不要调用 qq_speak_group（也禁止从群内跨群发言）',
      }
    }
    const owners = toIdSet(getOwnerUins())
    const uid = String(active.userId ?? '').trim()
    if (active.messageType === 'private' && owners.has(uid)) {
      return { ok: true, mode: 'owner_private' }
    }
    return {
      ok: false,
      code: 'OWNER_ONLY',
      error: '只有主人私聊或独处时才能主动去群里说话',
    }
  }

  function getPermittedGroupIds() {
    const allowed = toIdSet(getAllowedGroups())
    const observe = toIdSet(getObserveGroups())
    return [...allowed].filter((gid) => !observe.has(gid))
  }

  async function listGroupsWithNames(groupIds) {
    const out = []
    for (const gid of groupIds) {
      let name = ''
      try {
        const prof = await groupProfileFor(gid)
        name = String(prof?.name ?? '').trim()
      } catch {}
      out.push({ group_id: gid, group_name: name || gid })
    }
    return out
  }

  function checkAndReserveRate(mode, gid, now) {
    rollDay(now)
    if (mode === 'owner_private') {
      if (ownerSentToday >= OWNER_DAILY_CAP) {
        return { ok: false, code: 'DAILY_CAP', error: `今日主动群聊发言已达上限（${OWNER_DAILY_CAP} 次/日）` }
      }
      if (ownerLastSentAt > 0 && now - ownerLastSentAt < OWNER_COOLDOWN_MS) {
        const waitSec = Math.ceil((OWNER_COOLDOWN_MS - (now - ownerLastSentAt)) / 1000)
        return { ok: false, code: 'COOLDOWN', error: `发言间隔冷却中，请 ${waitSec}s 后再试` }
      }
      const stamps = (ownerGroupStamps.get(gid) || []).filter((t) => now - t < HOUR_MS)
      if (stamps.length >= OWNER_HOURLY_CAP) {
        return { ok: false, code: 'HOURLY_CAP', error: `该群每小时主动发言已达上限（${OWNER_HOURLY_CAP} 次/小时）` }
      }
      return { ok: true, stamps }
    }

    // solo 模式更严格防刷屏
    if (soloSentToday >= SOLO_TOTAL_DAILY_CAP) {
      return { ok: false, code: 'DAILY_CAP', error: `今天独处主动去群里冒泡已经够多了（${SOLO_TOTAL_DAILY_CAP} 次/日）` }
    }
    if (soloLastSentAt > 0 && now - soloLastSentAt < SOLO_COOLDOWN_MS) {
      const waitMin = Math.ceil((SOLO_COOLDOWN_MS - (now - soloLastSentAt)) / 60_000)
      return { ok: false, code: 'COOLDOWN', error: `独处群聊冷却中，${waitMin} 分钟后再看情况` }
    }
    const gCount = soloGroupDaily.get(gid) || 0
    if (gCount >= SOLO_GROUP_DAILY_CAP) {
      return { ok: false, code: 'GROUP_DAILY_CAP', error: `今天在这个群已经主动冒过 ${SOLO_GROUP_DAILY_CAP} 次泡了` }
    }
    return { ok: true }
  }

  function commitRate(mode, gid, checkRes, now) {
    if (mode === 'owner_private') {
      const next = [...(checkRes.stamps || []), now]
      ownerGroupStamps.set(gid, next)
      ownerSentToday += 1
      ownerLastSentAt = now
    } else {
      soloGroupDaily.set(gid, (soloGroupDaily.get(gid) || 0) + 1)
      soloSentToday += 1
      soloLastSentAt = now
    }
  }

  const toolDef = {
    name: 'qq_speak_group',
    description:
      '主动去白名单 QQ 群里说话或冒泡（仅限主人私聊让你去群里说话、或你独处时想往群里分享/接话时使用）。' +
      '若不知道具体群号，可传 action="list" 查看可用群，或直接传 group_name（如"示例群A"），也可省略群号自动发往最近活跃的白名单群。' +
      '想分几条发就用换行分开（最多 4 条），不要在群里泄露私聊隐私。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['send', 'list'],
          description: '默认 send（发群消息）；传 list 可查看允许发言的白名单群列表。',
        },
        group_id: {
          type: 'string',
          description: '目标 QQ 群号（可选，须在白名单内）。',
        },
        group_name: {
          type: 'string',
          description: '目标 QQ 群名称关键词（可选，如"示例群A"，唯一匹配时自动选中）。',
        },
        text: {
          type: 'string',
          description: '要发到群里的话（纯文本，1~400字，换行表示分条；action="send" 时必填）。',
        },
        reason: {
          type: 'string',
          description: '可选：简短原因（仅记录，不发出去）。',
        },
      },
    },
    async execute(args = {}) {
      const caller = resolveCallerMode()
      if (!caller.ok) {
        return { ok: false, code: caller.code, error: caller.error }
      }

      const permittedIds = getPermittedGroupIds()
      if (permittedIds.length === 0) {
        return { ok: false, code: 'NO_ALLOWED_GROUPS', error: '当前没有配置可主动发言的白名单群' }
      }

      const action = String(args.action || 'send').trim().toLowerCase()
      if (action === 'list') {
        const groups = await listGroupsWithNames(permittedIds)
        return { ok: true, action: 'list', groups }
      }

      const rawText = cleanInputText(args.text)
      if (!rawText) {
        return { ok: false, code: 'MISSING_TEXT', error: '缺少要发送的 text 内容' }
      }
      if (rawText.length > 400) {
        return { ok: false, code: 'TEXT_TOO_LONG', error: '单次主动群发言最多 400 字' }
      }

      // 目标群解析
      const permittedSet = new Set(permittedIds)
      let targetGid = String(args.group_id ?? '').trim()
      const targetName = String(args.group_name ?? '').trim()

      if (targetGid) {
        if (!permittedSet.has(targetGid)) {
          return {
            ok: false,
            code: 'GROUP_NOT_ALLOWED',
            error: `群 ${targetGid} 不在可主动发言的白名单中`,
          }
        }
      } else if (targetName) {
        const groups = await listGroupsWithNames(permittedIds)
        const needle = targetName.toLowerCase()
        const hits = groups.filter((g) => g.group_name.toLowerCase().includes(needle) || g.group_id === targetName)
        if (hits.length === 1) {
          targetGid = hits[0].group_id
        } else {
          return {
            ok: false,
            code: hits.length === 0 ? 'GROUP_NAME_NOT_FOUND' : 'GROUP_NAME_AMBIGUOUS',
            error:
              hits.length === 0
                ? `未找到名称包含「${targetName}」的白名单群`
                : `匹配到多个群，请指定 group_id`,
            groups,
          }
        }
      } else {
        let recent = ''
        try {
          recent = String((await getRecentGroupId(permittedIds)) || '').trim()
        } catch {}
        if (recent && permittedSet.has(recent)) {
          targetGid = recent
        } else if (permittedIds.length === 1) {
          targetGid = permittedIds[0]
        } else {
          const groups = await listGroupsWithNames(permittedIds)
          return {
            ok: false,
            code: 'GROUP_REQUIRED',
            error: '当前有多个白名单群，请指定 group_id 或 group_name',
            groups,
          }
        }
      }

      // 出口清洗
      const scrubbed = scrubText(rawText)
      const finalText = cleanInputText(scrubbed?.text ?? rawText)
      if (!finalText || scrubbed?.blocked) {
        return {
          ok: false,
          code: 'SCRUB_BLOCKED',
          error: '发言内容包含内部敏感词，已被安全拦截',
        }
      }

      // 频控校验
      const now = clock()
      const rateCheck = checkAndReserveRate(caller.mode, targetGid, now)
      if (!rateCheck.ok) {
        return { ok: false, code: rateCheck.code, error: rateCheck.error }
      }

      try {
        const sendRes = await sendGroupChunks(targetGid, finalText)
        const pieces = Array.isArray(sendRes?.pieces) && sendRes.pieces.length > 0 ? sendRes.pieces : [finalText]
        const sentIds = Array.isArray(sendRes?.sentIds) ? sendRes.sentIds : []
        if (sentIds.length === 0 && sendRes?.ok === false) {
          return { ok: false, code: 'SEND_FAILED', error: sendRes.error || '发送失败' }
        }
        commitRate(caller.mode, targetGid, rateCheck, now)

        try {
          recordGroupBuffer(targetGid, pieces, sentIds)
        } catch (err) {
          logger(`[qq_speak_group] 回写群 buffer 失败: ${err?.message ?? err}`)
        }
        try {
          await recordEpisode({
            groupId: targetGid,
            text: pieces.join('\n'),
            callerMode: caller.mode,
            reason: String(args.reason ?? ''),
            sentIds,
          })
        } catch (err) {
          logger(`[qq_speak_group] 写 episodes 失败: ${err?.message ?? err}`)
        }

        return {
          ok: true,
          group_id: targetGid,
          pieces: pieces.length,
          message_ids: sentIds,
          mode: caller.mode,
        }
      } catch (err) {
        return {
          ok: false,
          code: 'SEND_ERROR',
          error: `发送群消息失败: ${err?.message ?? err}`,
        }
      }
    },
  }

  return { tools: [toolDef] }
}
