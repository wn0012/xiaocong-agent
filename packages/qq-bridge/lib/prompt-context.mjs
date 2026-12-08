// 提示词上下文 + 消息缓存 + 引用解析（重构阶段 2：由 index.js 机械搬出，逻辑一字未改）
import fsSync from 'node:fs'
import path from 'node:path'
import {
  conversationKeyFor,
  extractImageRefs,
  normalizeSegments,
  renderSpeakerLine,
  sanitizeBodyText,
  sanitizeDisplayName,
  segmentsToText,
} from './identity.mjs'
import { buildInlineQuote, findQuotedEntry } from './quote-resolve.mjs'
import {
  CONTEXT_LEAD_IN,
  GROUP_AMBIENCE_PREFIX,
  GROUP_PROFILE_TTL_MS,
  INTERNAL_TOOL_RULE,
  PROMPT_REQUIREMENTS,
  buildSceneLine,
  prepareInjectedText,
  speakerRuleFor,
} from './prompt-text.mjs'
import {
  CONTEXT_FOOTER,
  CONTEXT_HEADER_GROUP,
  CONTEXT_HEADER_PRIVATE,
  QUOTE_UNRESOLVED_LINE,
  buildGroupAmbienceLine,
} from './prompt-config.mjs'
import { ABILITY_RULE } from './scrub.mjs'

export function createPromptContext({
  config,
  transport,
  clock,
  logger,
  stats,
  messageCache,
  recentImageByConv,
  recentVideoByConv,
  contextConfig,
  quoteConfig,
  behaviorConfig,
  expressionConfig,
  groupPromptMap,
  groupVibeConfig,
  groupVibe,
  moodConfig,
  lifeClient,
  retryQueue,
  getDigestsMod,
  pendingWarmBridgeByConv,
  warmBridgedConvs,
  interestTopicEnvelopes,
  interestTopicMatches,
  unsolicitedGroupEnvelopes,
  toOneBotId,
  consumeUnsentNotices,
  recallMaxChars,
  getOwnerUins = () => [],
}) {
  const RECALL_MAX_CHARS = recallMaxChars
  /** 她自己显示成什么名字：上下文里标 "小丛: …"；引用段按任务书统一写"我"。 */
  function selfDisplayName() {
    const first = (config.botNames ?? []).map((n) => String(n ?? '').trim()).find(Boolean)
    return sanitizeDisplayName(first ?? '') || '我'
  }

  let cachedLoginNickname = ''
  let loginInfoFetchedAt = 0
  async function refreshLoginNickname() {
    const now = clock()
    if (cachedLoginNickname || (loginInfoFetchedAt && now - loginInfoFetchedAt < 10 * 60_000)) return
    if (!transport || typeof transport.call !== 'function') return
    loginInfoFetchedAt = now
    try {
      const info = await transport.call('get_login_info', {})
      const nick = String(info?.nickname ?? '').trim()
      if (nick) cachedLoginNickname = nick
    } catch (_) {
      // 失败静默，10 分钟后可重试
    }
  }

  function selfNames() {
    const set = new Set()
    for (const n of config.botNames ?? []) {
      const s = String(n ?? '').trim()
      if (s) set.add(s)
    }
    const sd = selfDisplayName()
    if (sd && sd !== '我') set.add(sd)
    if (cachedLoginNickname) set.add(cachedLoginNickname)
    for (const entry of messageCache.map.values()) {
      if (entry?.isSelf === true) {
        const dn = String(entry.displayName ?? '').trim()
        if (dn) set.add(dn)
      }
    }
    return set
  }

  /**
   * 记一条进消息缓存（§A）。写入时机：① 每条入站消息（**包括旁听的**）；
   * ② 她发出的每条（`sent_ids` 回填，`isSelf: true`）。
   * entry 形状 = 任务书的 {text, senderUin, displayName, isSelf, at, isGroup}
   * + messageId/conversationKey（"同会话"过滤与"跳过本条自己"要用）。
   */
  const msgCachePath = config.dataDir ? path.join(config.dataDir, 'message-cache.json') : ''
  let msgCacheSaveTimer = null

  function loadPersistedMessageCache() {
    if (!msgCachePath || !fsSync.existsSync(msgCachePath)) return
    try {
      const raw = fsSync.readFileSync(msgCachePath, 'utf8').replace(/^\uFEFF/, '')
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed?.messages)) {
        for (const entry of parsed.messages.slice(-300)) {
          if (entry?.messageId) messageCache.set(entry.messageId, entry)
        }
      }
      if (Array.isArray(parsed?.recentImages)) {
        for (const [k, v] of parsed.recentImages.slice(-50)) {
          if (k && v && Array.isArray(v.images)) recentImageByConv.set(k, v)
        }
      }
    } catch (err) {
      logger(`[cache] 读取 message-cache.json 失败（从空缓存开始）: ${err?.message ?? err}`)
    }
  }

  function flushMessageCacheNow() {
    if (msgCacheSaveTimer) {
      clearTimeout(msgCacheSaveTimer)
      msgCacheSaveTimer = null
    }
    if (!msgCachePath) return
    try {
      fsSync.mkdirSync(path.dirname(msgCachePath), { recursive: true })
      const payload = {
        version: 1,
        savedAt: clock(),
        messages: [...messageCache.map.values()].slice(-300),
        recentImages: [...recentImageByConv.entries()].slice(-50),
      }
      const tmp = `${msgCachePath}.tmp.${process.pid}`
      fsSync.writeFileSync(tmp, JSON.stringify(payload), 'utf8')
      fsSync.renameSync(tmp, msgCachePath)
    } catch (err) {
      logger(`[cache] 写入 message-cache.json 失败（已忽略）: ${err?.message ?? err}`)
    }
  }

  function scheduleMessageCacheSave() {
    if (!msgCachePath || msgCacheSaveTimer) return
    // 缓存落盘防抖属于基础设施，使用原生 setTimeout 避免打乱注入定时器的测试计数
    msgCacheSaveTimer = setTimeout(() => {
      msgCacheSaveTimer = null
      flushMessageCacheNow()
    }, 3000)
    msgCacheSaveTimer?.unref?.()
  }

  loadPersistedMessageCache()

  function rememberMessage(entry) {
    if (!entry?.messageId) return false
    const isSelf = entry.isSelf === true
    const imgs = Array.isArray(entry.images) ? entry.images.slice(0, 4) : []
    const convKey = String(entry.conversationKey ?? '')
    const atMs = Number.isFinite(Number(entry.at)) ? Number(entry.at) : clock()
    if (imgs.length > 0 && convKey) {
      recentImageByConv.set(convKey, {
        images: imgs,
        at: atMs,
        senderUin: String(entry.senderUin ?? ''),
      })
      if (recentImageByConv.size > 200) {
        const oldest = recentImageByConv.keys().next().value
        if (oldest !== undefined) recentImageByConv.delete(oldest)
      }
    }
    const vids = Array.isArray(entry.videos) ? entry.videos.slice(0, 2) : []
    if (vids.length > 0 && convKey) {
      recentVideoByConv.set(convKey, { videos: vids, at: atMs })
      if (recentVideoByConv.size > 200) {
        const oldestV = recentVideoByConv.keys().next().value
        if (oldestV !== undefined) recentVideoByConv.delete(oldestV)
      }
    }
    const ok = messageCache.set(entry.messageId, {
      messageId: String(entry.messageId),
      text: String(entry.text ?? '').slice(0, 500),
      senderUin: String(entry.senderUin ?? ''),
      displayName: sanitizeDisplayName(entry.displayName ?? '') || (isSelf ? selfDisplayName() : ''),
      isSelf,
      at: atMs,
      isGroup: entry.isGroup !== false,
      conversationKey: convKey,
      images: imgs,
    })
    if (ok) scheduleMessageCacheSave()
    return ok
  }

  async function resolveForwardText(envelope) {
    const fids = Array.isArray(envelope?.forwardIds) ? envelope.forwardIds : []
    if (fids.length === 0 || !transport || typeof transport.call !== 'function') return ''
    try {
      const resp = await transport.call('get_forward_msg', {
        ...(envelope.messageId ? { message_id: /^\d+$/.test(String(envelope.messageId)) ? Number(envelope.messageId) : String(envelope.messageId) } : {}),
        res_id: fids[0],
      })
      const list = Array.isArray(resp?.messages) ? resp.messages : []
      if (list.length === 0) return ''
      const lines = []
      let totalLen = 0
      for (const item of list.slice(0, 15)) {
        const nick = sanitizeDisplayName(item?.sender?.nickname || item?.sender?.card || '') || '群友'
        const segs = normalizeSegments(item?.message ?? item?.raw_message ?? '')
        const body = sanitizeBodyText(segmentsToText(segs) || item?.raw_message || '').slice(0, 120)
        if (!body) continue
        const line = `- ${nick}: ${body}`
        if (totalLen + line.length > 1500) break
        lines.push(line)
        totalLen += line.length + 1
      }
      if (lines.length === 0) return ''
      return `[转发聊天记录]\n${lines.join('\n')}`
    } catch (err) {
      logger(`[forward] 读取合并转发失败（已忽略）: ${err?.message ?? err}`)
      return ''
    }
  }

  /**
   * 引用消息回溯：本地缓存未命中时调用 OneBot get_msg 捞取原消息（含文本与图片引用）。
   * 失败时静默返回 null，绝不阻断回复主链。
   */
  async function resolveQuotedMessage(replyToId) {
    if (!replyToId) return null
    const id = String(replyToId).trim()
    if (!id) return null
    const cached = messageCache.get(id)
    if (cached) return cached
    if (!transport || typeof transport.call !== 'function') return null
    try {
      const resp = await transport.call('get_msg', {
        message_id: /^\d+$/.test(id) ? Number(id) : id,
      })
      if (!resp || typeof resp !== 'object') return null
      // 空响应不算命中，不写缓存
      if (resp.message === undefined && resp.raw_message === undefined) return null
      const segs = normalizeSegments(resp.message ?? resp.raw_message)
      const text = segmentsToText(segs)
      const images = extractImageRefs(segs)
      const senderUin = String(resp.user_id ?? resp.sender?.user_id ?? '')
      const displayName =
        String(resp.sender?.card ?? '').trim() ||
        String(resp.sender?.nickname ?? '').trim()
      const isSelf = Boolean(senderUin && senderUin === String(config.selfId ?? ''))
      const isGroup = resp.message_type ? resp.message_type === 'group' : Boolean(resp.group_id)
      const convKey = isGroup
        ? conversationKeyFor('group', String(resp.group_id ?? ''), senderUin)
        : conversationKeyFor('private', null, senderUin)
      rememberMessage({
        messageId: id,
        text,
        senderUin,
        displayName,
        isSelf,
        at: Number.isFinite(Number(resp.time)) ? Number(resp.time) * 1000 : clock(),
        isGroup,
        conversationKey: convKey,
        images,
      })
      return messageCache.get(id)
    } catch (_) {
      return null
    }
  }

  const quoteEntryCache = new WeakMap()
  function quoteEntryFor(envelope) {
    if (!envelope || typeof envelope !== 'object') return { entry: null, source: null }
    if (quoteEntryCache.has(envelope)) return quoteEntryCache.get(envelope)
    let res = { entry: null, source: null }
    const id = envelope.replyToId ? String(envelope.replyToId).trim() : ''
    if (id) {
      const hit = messageCache.get(id)
      if (hit) res = { entry: hit, source: 'cache' }
    }
    if (!res.entry && (id || envelope.hasReply)) {
      const matched = findQuotedEntry(messageCache.toArray(), {
        conversationKey: envelope.conversationKey,
        replyText: envelope.replyText,
        replyName: envelope.replyName,
        replyUin: envelope.replyUin,
        selfId: config.selfId,
        selfNames: selfNames(),
        isPrivate: envelope.messageType === 'private',
      })
      if (matched) res = { entry: matched, source: 'match' }
    }
    quoteEntryCache.set(envelope, res)
    return res
  }

  /**
   * 本条消息的引用（§B）。优先按 ID / QQ号+文本匹配缓存，其次用 Anchor reply 段自带字段内联还原，
   * 都没有时老实写"内容不可见"，不瞎编。纯读：不记统计（audit 也要读它，计数只在真正拼 prompt 时加）。
   */
  function quoteFor(envelope) {
    if (!quoteConfig.enabled) return null
    if (!envelope.replyToId && !envelope.hasReply) return null
    const id = envelope.replyToId ? String(envelope.replyToId) : ''
    const rUin = /^\d+$/.test(String(envelope.replyUin ?? '').trim()) ? String(envelope.replyUin).trim() : ''
    const sId = String(config.selfId ?? '').trim()
    const { entry, source } = quoteEntryFor(envelope)
    if (entry) {
      const fromSelf = rUin
        ? (Boolean(sId && rUin === sId) || entry.isSelf === true)
        : (entry.isSelf === true ||
            (Boolean(sId) && String(entry.senderUin) === sId) ||
            (Boolean(entry.displayName) && selfNames().has(String(entry.displayName).trim())))
      const prepared = prepareInjectedText(entry.text, { maxChars: quoteConfig.maxQuoteChars })
      const name = fromSelf
        ? '我'
        : sanitizeDisplayName(entry.displayName) || `QQ${String(entry.senderUin).slice(-4)}`
      return {
        id,
        resolved: true,
        source,
        fromSelf,
        textLen: prepared.text.length,
        // 被引用的是图片/表情这类无正文消息时也照实标，不假装有内容
        line: `[引用 ${name}：${prepared.text || '[空消息]'}]`,
        forged: prepared.forged,
        hits: prepared.hits,
      }
    }
    if (envelope.replyText || envelope.replyName || rUin) {
      const inline = buildInlineQuote({
        replyText: envelope.replyText,
        replyName: envelope.replyName,
        replyUin: rUin,
        selfId: sId,
        selfNames: selfNames(),
      })
      const prepared = prepareInjectedText(inline.text, { maxChars: quoteConfig.maxQuoteChars })
      const name = inline.fromSelf
        ? '我'
        : sanitizeDisplayName(inline.name) || (inline.uin ? `QQ${inline.uin.slice(-4)}` : '某人')
      return {
        id,
        resolved: true,
        source: 'inline',
        fromSelf: inline.fromSelf,
        textLen: prepared.text.length,
        line: `[引用 ${name}：${prepared.text || '[图片/表情等非文字内容]'}]`,
        forged: prepared.forged,
        hits: prepared.hits,
      }
    }
    return {
      id,
      resolved: false,
      source: 'none',
      fromSelf: false,
      textLen: 0,
      line: QUOTE_UNRESOLVED_LINE,
      forged: false,
      hits: [],
    }
  }

  /**
   * 旁听上下文（§C）：同会话最近 `contextTurns` 条（跳过本条自己，避免重复），
   * 总字数超 `contextMaxChars` 时**从最旧的丢**。
   * 只用消息缓存里的正文（不含工具调用痕迹、不含系统提示）。纯读：不记统计。
   *
   * @returns {Array<{line: string, forged: boolean, hits: string[]}>} 时间顺序（旧 → 新）
   */
  function contextLinesFor(envelope, { isAddressed = false } = {}) {
    if (!contextConfig.enabled) return []
    if (contextConfig.contextTurns <= 0 || contextConfig.contextMaxChars <= 0) return []

    const items = []
    let lastSelfAt = 0
    for (const entry of messageCache.toArray()) {
      if (entry.conversationKey !== envelope.conversationKey) continue
      if (entry.isSelf === true && Number.isFinite(Number(entry.at))) {
        lastSelfAt = Math.max(lastSelfAt, Number(entry.at))
      }
      if (envelope.messageId && entry.messageId === envelope.messageId) continue // 跳过本条
      const prepared = prepareInjectedText(entry.text)
      if (!prepared.text) continue
      const name = entry.isSelf
        ? selfDisplayName()
        : sanitizeDisplayName(entry.displayName) || `QQ${String(entry.senderUin).slice(-4)}`
      items.push({ line: `${name}: ${prepared.text}`, forged: prepared.forged, hits: prepared.hits })
    }

    let turns = contextConfig.contextTurns
    let maxChars = contextConfig.contextMaxChars
    if (envelope?.messageType === 'group' && isAddressed && items.length > turns) {
      const idleOver15m = !lastSelfAt || clock() - lastSelfAt >= 15 * 60_000
      const tailChars = items.slice(-turns).map((item) => item.line).join('\n').length
      if (idleOver15m && tailChars <= 150) {
        turns = Math.max(turns, 12)
        maxChars = Math.max(maxChars, 1500)
      }
    }

    // ① 先按条数取最近 K 条
    let kept = items.length > turns ? items.slice(-turns) : items
    // ② 再按字数预算从最旧的丢（新的一定留下）
    let start = 0
    const totalChars = () => kept.slice(start).map((item) => item.line).join('\n').length
    while (start < kept.length - 1 && totalChars() > maxChars) start += 1
    kept = kept.slice(start)
    // ③ 只剩一条还超预算 → 截断这一条（保证绝不超字数）
    const only = kept[0]
    if (kept.length === 1 && only.line.length > maxChars) {
      only.line = only.line.slice(0, maxChars)
    }
    return kept
  }

  /** 旁听上下文整段（带首尾说明行）；没有背景 → 空串（此时 prompt 与老行为一字节不差）。 */
  function contextBlockFor(envelope, opts = {}) {
    const items = contextLinesFor(envelope, opts)
    if (items.length === 0) return ''
    for (const item of items) {
      if (!item.forged) continue
      stats.injectionSanitized += 1
      logger(`[inject] 背景消息里有伪造标记（${item.hits.join(',')}），已转义`)
    }
    const header = envelope.messageType === 'group' ? CONTEXT_HEADER_GROUP : CONTEXT_HEADER_PRIVATE
    return [header, ...items.map((item) => item.line), CONTEXT_FOOTER].join('\n')
  }

  /* --------------------------------------------------- 场合行（task-14 §A） */

  // 群资料懒加载 + 缓存：群号 → {at, promise}。promise 内部两个调用各自兜底，
  // 取不到就降级（只写群号 / 只写"群里有其他人"），**绝不因为取不到就阻断回复**。
  const groupProfileCache = new Map()

  /**
   * 群资料调用的看门狗（2s）：OneBot 实现不支持 `get_group_info` 时，
   * `transport.call` 要等它自己的 15s 超时——那会把第一句回复生生拖住。
   * 这里用**真定时器**（不占桥的注入时钟/定时器）先降级：宁可只写群号，也不卡回复。
   */
  const SCENE_CALL_TIMEOUT_MS = 2_000
  function sceneCall(action, params) {
    return new Promise((resolve) => {
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      }
      const timer = setTimeout(() => {
        finish({ ok: false, error: new Error(`${action} 超时（>${SCENE_CALL_TIMEOUT_MS}ms）`) })
      }, SCENE_CALL_TIMEOUT_MS)
      Promise.resolve()
        .then(() => transport.call(action, params))
        .then((data) => finish({ ok: true, data }))
        .catch((error) => finish({ ok: false, error }))
    })
  }

  /** 群名 + 前 10 个成员昵称（失败降级为空，永不 reject）。 */
  function groupProfileFor(groupId) {
    const key = String(groupId ?? '').trim()
    if (!key) return Promise.resolve({ name: '', members: [] })
    const hit = groupProfileCache.get(key)
    if (hit && clock() - hit.at < GROUP_PROFILE_TTL_MS) return hit.promise

    const promise = (async () => {
      let name = ''
      const members = []

      // ① 群名 + ② 成员昵称：并行问，各自兜底（取不到不是错误，场合行逐级降级）
      const [info, listed] = await Promise.all([
        sceneCall('get_group_info', { group_id: toOneBotId(key) }),
        sceneCall('get_group_member_list', { group_id: toOneBotId(key) }),
      ])

      if (info.ok) name = sanitizeDisplayName(info.data?.group_name ?? '')
      else logger(`[scene] get_group_info 取不到（群 ${key}），只写群号: ${info.error?.message ?? info.error}`)

      if (listed.ok) {
        const list = listed.data
        const rows = Array.isArray(list) ? list : Array.isArray(list?.members) ? list.members : []
        const selfId = String(config.selfId ?? '')
        for (const row of rows) {
          // 她自己不算"群里其他人"；重名只留一个
          if (selfId && String(row?.user_id ?? '') === selfId) continue
          const nickname = sanitizeDisplayName(row?.card || row?.nickname || '')
          if (!nickname || members.includes(nickname)) continue
          members.push(nickname)
          if (members.length >= 10) break
        }
      } else {
        logger(
          `[scene] get_group_member_list 取不到（群 ${key}），只写"群里有其他人": ${listed.error?.message ?? listed.error}`,
        )
      }

      return { name, members }
    })()

    groupProfileCache.set(key, { at: clock(), promise })
    while (groupProfileCache.size > 200) groupProfileCache.delete(groupProfileCache.keys().next().value)
    return promise
  }

  /** 这条消息的场合行（群聊带群名/群号/成员；私聊只带对方昵称，绝不带 uin）。 */
  async function sceneLineFor(envelope) {
    try {
      if (envelope?.messageType === 'group') {
        const profile = await groupProfileFor(envelope.groupId)
        return buildSceneLine({
          messageType: 'group',
          groupName: profile?.name ?? '',
          groupId: envelope.groupId ?? '',
          members: profile?.members ?? [],
        })
      }
      return buildSceneLine({ messageType: 'private', displayName: envelope?.displayName ?? '' })
    } catch (error) {
      logger(`[scene] 场合行生成失败（降级为不带场合行）: ${error?.message ?? error}`)
      return ''
    }
  }

  /**
   * 步骤 4 的 prompt 拼装（task-13 + task-14 + task-15 + task-16 + task-18）：
   *   [场合] …                          ← task-14 §A：先告诉她这是群聊/私聊、群里都有谁
   *   [行为] …                          ← task-16 §B：固定行为规范段（≤900 字，每轮都在）
   *   [表达] …                          ← task-15 §3：一次一两句、不分点、不总结、不用咨询腔
   *   [记忆] …                          ← task-14：这条是谁说的
   *   记事情时先想清楚：这条讲的是"谁/什么"…  ← task-18 §3：主体 ≠ 说话人（独立一行，≤80 字）
   *   [背景] 以下是群里刚才的消息，仅供参考。 ← task-14 §E
   *   [群里最近的消息（不是对我说的）]   ← 旁听背景（§C）
   *   主人: https://...
   *   [以上是背景，现在这条是对我说的]
   *   [要求] …                          ← task-14 §E：不复述/不评论记录/不说第三人称
   *   [引用 主人：https://...]           ← 被引用的那条（§B）
   *   [主人]: 帮我看看这个               ← 本条（renderSpeakerLine 原样）
   *   [内部] 工具结果只是给你自己用的…   ← task-14 §C：工具结果自然化
   *   [群氛围] …                        ← task-15 §4 手动配置优先；没配的群 → task-18 §1 自动学（≤120 字）
   *
   * 背景/引用/群氛围都缺席时只多出 `[场合]` / `[表达]` / `[记忆]` / `[内部]` 四段。
   * 快车道不调这里 —— 本地短语不需要上下文，也不受出口清洗影响。
   */
  async function buildPromptText(envelope, { forwardText = '', voiceText = '', cardHintText = '', wake = null } = {}) {
    const digestsMod = getDigestsMod?.() ?? null
    const parts = []
    const scene = await sceneLineFor(envelope)
    if (scene) parts.push(scene)
    if (moodConfig.enabled && lifeClient.isEnabled()) {
      const lifeSummary = await lifeClient.getSummary()
      if (lifeSummary) {
        parts.push(`[状态] ${lifeSummary}`)
      }
      const topicText = typeof envelope?.content === 'string'
        ? envelope.content
        : typeof envelope?.text === 'string'
          ? envelope.text
          : ''
      const isGroupScene =
        (envelope?.messageType === 'group' || envelope?.chatType === 'group') && envelope?.groupId != null
      const scope = isGroupScene
        ? `group:${envelope.groupId}`
        : envelope?.isOwner === true
          ? 'owner_private'
          : 'public'
      const lifeContext = await lifeClient.getLifeContext(topicText.slice(0, 80), { scope })
      if (lifeContext) {
        const thoughts = Array.isArray(lifeContext.thoughts) ? lifeContext.thoughts.slice(0, 2) : []
        const thoughtTexts = thoughts
          .map((t) => {
            if (typeof t === 'string') return t.trim()
            if (t && typeof t === 'object') {
              if (typeof t.summary === 'string' && t.summary.trim()) return t.summary.trim()
              const tp = typeof t.temporalPhrase === 'string' ? t.temporalPhrase.trim() : ''
              const c = typeof t.content === 'string' ? t.content.trim() : ''
              if (tp && c) return `${tp}：${c}`
              return c
            }
            return ''
          })
          .filter(Boolean)
        if (thoughtTexts.length > 0) {
          parts.push(`[惦记] ${thoughtTexts.join('；')}（若聊到相关或合适时可自然顺口提起，不必硬扯）`)
        }
        const selfHints = Array.isArray(lifeContext.selfHints) ? lifeContext.selfHints.slice(0, 3) : []
        const hintTexts = selfHints
          .map((h) => (typeof h === 'string' ? h.trim() : typeof h?.text === 'string' ? h.text.trim() : ''))
          .filter(Boolean)
        if (hintTexts.length > 0) {
          parts.push(`[自知] ${hintTexts.join('；')}`)
        }
      }
      if (moodConfig.sidechannel) {
        parts.push(
          '[心情标注] 若本轮互动明显触动情绪，可在回复末尾附一行 [[feel:v=<-1..1>,c=<0..1>,i=<0..1>,r=<简短事由>]]，无明显波动可不附；该标记会自动剥离，不会发给对方。',
        )
      }
    }
    if (lifeClient.isEnabled() && envelope?.senderUin != null && String(envelope.senderUin).trim() !== '') {
      const person = await lifeClient.getPerson({
        channel: 'qq',
        externalId: String(envelope.senderUin),
        displayName: String(envelope.displayName ?? ''),
        chatType: envelope.messageType === 'group' ? 'group' : 'private',
        chatId: envelope.messageType === 'group' ? String(envelope.groupId ?? '') : String(envelope.senderUin ?? ''),
      })
      if (person && typeof person.context === 'string' && person.context.trim()) {
        parts.push(`[人物关系] ${person.context.trim()}`)
      }
    }
    // 固定行为规范段（task-16 §B）：**[场合] 之后、[表达] 之前**。
    // 这是全局静态的人格底线（群聊不是客服台 / 有求不必应 / 有自己 / 怎么说话 / 允许不在场 /
    // 记忆卫生），换群自动生效；以前靠 5 行动态字符串拼，现在是固定段。
    // 本地储存召回（零额外 LLM 调用）：刚轮换暖衔接 + 话题切片 + 长期记忆 + FTS5 历史原话
    try {
      const convKey = String(envelope?.conversationKey ?? '')
      if (convKey && pendingWarmBridgeByConv.has(convKey)) {
        const warmText = pendingWarmBridgeByConv.get(convKey)
        pendingWarmBridgeByConv.delete(convKey)
        warmBridgedConvs.add(convKey)
        if (warmText) parts.push(warmText)
      } else if (convKey && !warmBridgedConvs.has(convKey) && digestsMod && typeof digestsMod.getTailEpisodes === 'function') {
        warmBridgedConvs.add(convKey)
        const tail = digestsMod.getTailEpisodes({ route: convKey, limit: 6 }, { dbPath: config.memoryDbPath })
        if (Array.isArray(tail) && tail.length > 0) {
          const lines = tail.map((e) => `${e.actor === 'assistant' ? '我' : '对方'}: ${e.text}`)
          parts.push(`[近期刚聊过的原话衔接]\n${lines.join('\n')}`)
        }
      }
      if (digestsMod && typeof digestsMod.recallForTurn === 'function' && convKey) {
        const isGroupScene = (envelope?.messageType === 'group' || envelope?.chatType === 'group') && envelope?.groupId != null
        const vis = isGroupScene ? `group:${envelope.groupId}` : envelope?.isOwner === true ? 'owner_private' : 'public'
        const qText = typeof envelope?.content === 'string' ? envelope.content : typeof envelope?.text === 'string' ? envelope.text : ''
        const wakeReasons = Array.isArray(wake?.reasons) ? wake.reasons : []
        const isAddressed = !isGroupScene
          ? true
          : !unsolicitedGroupEnvelopes.has(envelope) &&
            wakeReasons.some((r) => r === 'at' || r === 'reply' || r === 'name')
        const recalled = digestsMod.recallForTurn(
          {
            convKey,
            visibility: vis,
            isGroup: isGroupScene,
            isOwner: envelope?.isOwner === true,
            isAddressed,
            ownerUins: typeof getOwnerUins === 'function' ? getOwnerUins() : (config.ownerUins ?? []),
            senderName: String(envelope?.displayName ?? ''),
            senderUin: String(envelope?.senderUin ?? ''),
            queryText: qText,
            maxChars: RECALL_MAX_CHARS,
          },
          { dbPath: config.memoryDbPath },
        )
        if (recalled?.ok && recalled.text) parts.push(recalled.text)
        if (/还记得|记不记得|忘了|昨天|昨晚|前天|之前说过|提醒|干啥了|去哪了/.test(qText)) {
          parts.push('[回忆提示] 对方正在问之前聊过的事；如上方召回里细节不够全，请先调用 memory_search 查一下记忆库再回答，别没查就直接说记不清。')
        }
      }
    } catch (err) {
      logger(`[recall] 本地召回跳过: ${err?.message ?? err}`)
    }
    if (behaviorConfig.enabled && behaviorConfig.text) {
      parts.push(behaviorConfig.text)
      stats.behaviorInjected += 1
    }
    // 表达基线（task-15 §3）：必须在说话人行之前、与 [场合]/[记忆] 同级。
    // 治的就是甲方那句"说话太人机"（列清单、分点、总结、咨询腔）。
    // task-16 §B：行为规范段开着时这里已精简成 2 行（不重复说同一件事）。
    if (expressionConfig.enabled && expressionConfig.text) {
      parts.push(expressionConfig.text)
      stats.expressionInjected += 1
    }
    // 记忆归属：明确"这条是谁说的"，否则她会把别人的偏好当成当前说话人的（甲方实测：
    // 小号问"我最喜欢什么"，她答了主人说过的"海边/下雨天"）。
    parts.push(speakerRuleFor(envelope))

    const isGroupForCtx = (envelope?.messageType === 'group' || envelope?.chatType === 'group') && envelope?.groupId != null
    const wakeReasonsForCtx = Array.isArray(wake?.reasons) ? wake.reasons : []
    const isAddressedForCtx = !isGroupForCtx
      ? true
      : !unsolicitedGroupEnvelopes.has(envelope) &&
        wakeReasonsForCtx.some((r) => r === 'at' || r === 'reply' || r === 'name')
    const context = contextBlockFor(envelope, { isAddressed: isAddressedForCtx })
    if (context) {
      parts.push(envelope?.messageType === 'group' ? CONTEXT_LEAD_IN : '[背景] 以下是刚才的对话，仅供参考。')
      parts.push(context)
      parts.push(PROMPT_REQUIREMENTS)
      stats.contextInjected += 1
    }
    const quote = quoteFor(envelope)
    if (quote) {
      parts.push(quote.line)
      if (quote.resolved) stats.quoteResolved += 1
      else stats.quoteUnresolved += 1
      if (quote.forged) {
        stats.injectionSanitized += 1
        logger(`[inject] 被引用正文里有伪造标记（${quote.hits.join(',')}），已转义`)
      }
    }
    if (forwardText) {
      const preparedForward = prepareInjectedText(forwardText, { maxChars: 1600 })
      if (preparedForward.text) {
        parts.push(preparedForward.text)
      }
    }
    if (voiceText) {
      const preparedVoice = prepareInjectedText(voiceText, { maxChars: 1200 })
      if (preparedVoice.text) parts.push(preparedVoice.text)
    }
    if (cardHintText) {
      const preparedCard = prepareInjectedText(cardHintText, { maxChars: 1400 })
      if (preparedCard.text) parts.push(preparedCard.text)
    }
    parts.push(renderSpeakerLine(envelope))
    if (interestTopicEnvelopes.has(envelope)) {
      const matched = interestTopicMatches.get(envelope)
      const terms = Array.isArray(matched?.matchedTerms) ? matched.matchedTerms.filter(Boolean) : []
      const termsLabel = terms.length > 0 ? terms.join('、') : '近期话题'
      parts.push(
        `[兴趣触发] 群里刚好聊到了你近期在意的话题（${termsLabel}），若想顺嘴插一句可以自然接话；如果觉得没必要开口，直接输出 [SILENT] 即可。`,
      )
    }
    if (unsolicitedGroupEnvelopes.has(envelope) && !interestTopicEnvelopes.has(envelope)) {
      parts.push(
        '[群聊判断] 这条消息没有直接 @ 你或叫你名字，请先结合上方群聊记录判断：如果大家是在互相聊天、或是在找群里其他人说话，请只输出 [SILENT] 静静旁听，绝对不要硬接；只有当你确定是在跟你聊、或自然想插一句且不突兀时再简短回复。',
      )
    }
    const pendingRetryCount = retryQueue.size(envelope.conversationKey)
    if (pendingRetryCount > 0) {
      parts.push(
        `[投递提示] 你有 ${pendingRetryCount} 条上一轮回复仍在限流排队中尚未发出，对方目前还没有看到，请勿说“刚说完”或以为对方已读到。`,
      )
    }
    const unsent = consumeUnsentNotices(envelope.conversationKey)
    if (unsent.length > 0) {
      const reasons = [...new Set(unsent.map((item) => item.reason))].join('、')
      parts.push(
        `[投递提示] 你上一条（或前 ${unsent.length} 条）回复因 ${reasons} 实际未发出，对方并没有看到，请勿以为对方已读到。`,
      )
    }
    parts.push(ABILITY_RULE)
    parts.push(INTERNAL_TOOL_RULE)
    // 每群氛围（task-15 §4 手动配 / task-18 §1 自动学）：放最后（不打断"这条是对我说的"的收束）
    if (envelope.messageType === 'group') {
      const ambience = buildGroupAmbienceLine({ groupPrompts: groupPromptMap }, envelope)
      let ambienceLine = ''
      if (ambience.line) {
        // 手动配置优先：配了就用配的，自动学的不掺和（任务书 §1「共存」口径）
        ambienceLine = ambience.line
        stats.groupAmbienceInjected += 1
        if (ambience.forged) {
          stats.groupAmbienceSanitized += 1
          logger(`[inject] 群氛围文本里有伪造标记（${ambience.hits.join(',')}），已转义`)
        }
      } else if (groupVibeConfig.enabled) {
        // 没配的群 → 用观察学的（样本 < minSamples 时 lineFor 返回 ''，就是不注入）
        const auto = groupVibe.lineFor(envelope.conversationKey)
        if (auto) {
          const prepared = prepareInjectedText(auto.replace(/^\[群氛围\]\s*/, ''), {
            maxChars: Math.max(20, groupVibeConfig.maxChars - GROUP_AMBIENCE_PREFIX.length),
          })
          if (prepared.text) {
            ambienceLine = `${GROUP_AMBIENCE_PREFIX}${prepared.text}`
            stats.groupVibeInjected += 1
            groupVibe.injected += 1
            if (prepared.forged) {
              stats.injectionSanitized += 1
              logger(`[inject] 自动群氛围里发现伪造标记（${prepared.hits.join(',')}），已转义`)
            }
          }
        }
      }
      if (ambienceLine) parts.push(ambienceLine)
    }
    return parts.join('\n')
  }

  return {
    selfDisplayName,
    refreshLoginNickname,
    selfNames,
    flushMessageCacheNow,
    rememberMessage,
    resolveForwardText,
    resolveQuotedMessage,
    quoteEntryFor,
    quoteEntryCache,
    quoteFor,
    contextLinesFor,
    contextBlockFor,
    groupProfileCache,
    groupProfileFor,
    sceneLineFor,
    buildPromptText,
  }
}
