// 鲸鲸社区核心生活闭环 + 本地 127.0.0.1:3095 监控服务

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createRedactor, formatLocalDate } from './sanitize.mjs'

export const DEFAULT_WHALE_PORT = 3095
export const DEFAULT_AUTONOMOUS_COOLDOWN_MS = 720_000
export const CAFETERIA_PLACE_ID = 9
export const MAX_REPORTED_MOOD_IDS = 200
const BACKGROUND_SYNC_THROTTLE_MS = 5 * 60_000

const SHOPPING_ACTION_RE = /shop|buy|purchase|购物|购买|买东西|采购|采买|结账|挑菜/i
const NON_FATAL_ACT_400_CODES = new Set(['E_SHOPPING_LIST', 'E_ITEM_REQUIRED', 'E_RECIPE', 'E_PUBLICATION_DRAFT'])
const DINE_ACTION_RE = /dine|堂食|点餐/i

function inferBackgroundKind(text) {
  const s = String(text || '')
  if (s.includes('睡')) return 'sleep'
  if (s.includes('吃') || s.includes('餐')) return 'dining'
  if (s.includes('打工') || s.includes('工')) return 'work'
  return 'activity'
}

function normalizeCooldownMs(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') {
    return DEFAULT_AUTONOMOUS_COOLDOWN_MS
  }
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_AUTONOMOUS_COOLDOWN_MS
}

export function normalizeShoppingList(list) {
  if (!Array.isArray(list) || list.length === 0 || list.length > 5) {
    return null
  }
  const normalized = []
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return null
    }
    if ('itemId' in item || 'shopId' in item) {
      return null
    }
    const id = item.id
    const count = item.count
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(count) || count <= 0) {
      return null
    }
    normalized.push({ id, count })
  }
  return normalized
}

function getActionText(place, actionId) {
  const actions = Array.isArray(place?.actions) ? place.actions : []
  const action = actions.find((a) => Number(a?.actionId) === Number(actionId))
  if (!action) return ''
  return `${action.name || ''} ${action.label || ''} ${action.title || ''} ${action.type || ''} ${action.kind || ''} ${action.category || ''} ${action.description || ''}`
}

export function isShoppingAction(place, actionId) {
  const id = Number(actionId)
  if (!Number.isFinite(id) || id <= 0) return false
  const opts = Array.isArray(place?.shoppingOptions) ? place.shoppingOptions : []
  if (opts.some((o) => Number(o?.actionId) === id)) return true
  return SHOPPING_ACTION_RE.test(getActionText(place, id))
}

export function isDineAction(place, actionId) {
  const id = Number(actionId)
  if (!Number.isFinite(id) || id <= 0) return false
  const opts = Array.isArray(place?.dineOptions) ? place.dineOptions : []
  if (opts.some((o) => Number(o?.actionId) === id)) return true
  return DINE_ACTION_RE.test(getActionText(place, id))
}

function isCharacterBusy(self) {
  if (!self || typeof self !== 'object') return false
  if (self.moving || self.busy || self.sleeping || self.pendingRequest || self.currentAction) {
    return true
  }
  if (self.action) {
    if (typeof self.action === 'string') {
      const trimmed = self.action.trim().toLowerCase()
      if (trimmed !== '' && trimmed !== 'idle' && trimmed !== 'none') return true
    } else {
      return true
    }
  }
  return false
}

function pickWorkOption(nearby) {
  const places = Array.isArray(nearby) ? nearby : nearby?.places || nearby?.items || []
  const candidates = []

  for (const place of places) {
    if (!place || !Number(place.placeId)) continue
    const placeId = Number(place.placeId)
    const placeName = place.name || place.title || `地点#${placeId}`
    const actions = Array.isArray(place.actions) ? place.actions : []

    for (const action of actions) {
      if (!action || !Number(action.actionId)) continue
      const actionId = Number(action.actionId)
      const actionName = action.name || action.label || action.title || action.type || `动作#${actionId}`
      const actionText = `${actionName} ${action.type || ''} ${action.kind || ''} ${action.category || ''} ${action.description || ''}`

      // 排除睡觉、消费、购买、吃饭等动作
      if (/sleep|bed|rest|dine|eat|shop|buy|睡|躺|买|购|堂食|点餐/i.test(actionText)) {
        continue
      }

      const wage = Number(action.rewardCoins ?? action.coins ?? action.wage ?? action.pay ?? action.income ?? 0)
      const isWorkKeyword = /work|job|part.?time|earn|labor|delivery|clerk|fish|clean|打工|兼职|工作|搬运|送餐|服务员|帮工|收银|整理|摆摊|捕鱼/i.test(actionText)
      const isWorkPlace = /工坊|码头|便利店|打工|事务所|市场|农场|茶馆|书店|面包房|work|job|market|dock/i.test(placeName)

      if (wage > 0 || isWorkKeyword || isWorkPlace) {
        let score = wage
        if (wage > 0) score += 100
        if (isWorkKeyword) score += 50
        if (isWorkPlace) score += 20
        candidates.push({ placeId, placeName, actionId, actionName, score })
      }
    }
  }

  if (candidates.length === 0) return null
  candidates.sort((a, b) => b.score - a.score)
  return candidates[0]
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data)
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function isEdibleBagItem(item) {
  if (!item || typeof item !== 'object') return false
  const id = Number(item.itemId ?? item.id ?? 0)
  const count = Number(item.count ?? 1)
  if (id <= 0 || count <= 0) return false
  if (item.edible === true || item.isFood === true) return true
  if (Number(item.hungerGain ?? item.hunger ?? item.satiety ?? 0) > 0) return true
  if (/food|meal|snack|bread|rice|fish|noodle|soup|bun/i.test(String(item.category || item.kind || item.name || ''))) {
    return true
  }
  return false
}

function isSatietyShopItem(item) {
  if (!item || typeof item !== 'object') return false
  const hungerGain = Number(
    item.hungerGain ??
      item.hungerDelta ??
      item.restoreHunger ??
      item.hunger ??
      item.satiety ??
      item.effects?.hunger ??
      item.effects?.hungerDelta ??
      0,
  )
  if (hungerGain > 0) return true
  if (item.isFood === true || item.fillsHunger === true || item.edible === true || item.category === 'food') return true
  const text = `${item.name || item.title || ''} ${item.description || item.desc || ''} ${Array.isArray(item.tags) ? item.tags.join(' ') : ''}`
  if (/饱食|充饥|饥饿|饭|面|粥|面包|鱼|肉|餐|包|饼|汤|milk|bread|rice|meal/i.test(text)) {
    return true
  }
  return false
}

function extractShopItemsAndDine(catalogData) {
  if (!catalogData) return { items: [], placeDineOptions: [] }
  if (Array.isArray(catalogData)) {
    // 可能是商店数组或菜品数组
    const first = catalogData[0]
    if (first && (Array.isArray(first.shop) || Array.isArray(first.items) || Array.isArray(first.menu))) {
      const target = catalogData.find((s) => Number(s.placeId) === CAFETERIA_PLACE_ID) || first
      return {
        items: target.shop || target.items || target.menu || [],
        placeDineOptions: Array.isArray(target.dineOptions) ? target.dineOptions : [],
      }
    }
    return { items: catalogData, placeDineOptions: [] }
  }
  const nested = catalogData.places || catalogData.shops || catalogData.catalog
  if (Array.isArray(nested)) {
    const first = nested[0]
    if (first && (Array.isArray(first.shop) || Array.isArray(first.items) || Array.isArray(first.menu))) {
      const target = nested.find((s) => Number(s.placeId) === CAFETERIA_PLACE_ID) || first
      return {
        items: target.shop || target.items || target.menu || [],
        placeDineOptions: Array.isArray(target.dineOptions) ? target.dineOptions : [],
      }
    }
  }
  return {
    items: catalogData.shop || catalogData.items || catalogData.menu || catalogData.catalog || [],
    placeDineOptions: Array.isArray(catalogData.dineOptions) ? catalogData.dineOptions : [],
  }
}

function pickBestDineOption(catalogData, coins = 0, strictSatietyOnly = false) {
  const { items: rawList, placeDineOptions } = extractShopItemsAndDine(catalogData)
  const candidates = []

  for (const item of rawList) {
    const dineOptions = Array.isArray(item.dineOptions) && item.dineOptions.length > 0
      ? item.dineOptions
      : placeDineOptions
    if (dineOptions.length === 0) continue
    if (strictSatietyOnly && !isSatietyShopItem(item)) continue

    for (const opt of dineOptions) {
      const price = Number(opt.price ?? item.price ?? item.cost ?? 0)
      if (price > coins) continue
      const hungerGain = Number(
        opt.hungerGain ??
          item.hungerGain ??
          item.hungerDelta ??
          item.restoreHunger ??
          item.hunger ??
          item.effects?.hunger ??
          10,
      )
      candidates.push({
        itemId: Number(item.itemId ?? item.id),
        itemName: item.name || item.title || `食物#${item.itemId ?? item.id}`,
        actionId: Number(opt.actionId ?? opt.id),
        price,
        hungerGain,
      })
    }
  }

  if (candidates.length === 0) return null
  // 优先选能填饱肚子且性价比高的
  candidates.sort((a, b) => b.hungerGain - a.hungerGain || a.price - b.price)
  return candidates[0]
}

export function createWhaleRunner({
  client,
  lifeSync,
  brain,
  logDir = '',
  host = '127.0.0.1',
  port = DEFAULT_WHALE_PORT,
  redactor = createRedactor(),
  nowImpl = () => Date.now(),
  waitTimeoutMs = 110_000,
  idleSleepMs = 1_500,
  autonomousCooldownMs = DEFAULT_AUTONOMOUS_COOLDOWN_MS,
} = {}) {
  const cooldownMs = normalizeCooldownMs(autonomousCooldownMs)
  let server = null
  let running = false
  let loopStop = false
  let loopPromise = null
  let connected = false
  let latestEventId = 0
  let lastMailId = 0
  let lastSelf = null
  let currentTask = 'initializing'
  let lastAutonomousDecisionAt = 0
  const recentLogs = []
  const recentEventTexts = []
  const reportedMoodIds = new Set()
  let needEarnCoinsForFood = false
  let lastSkipCoins = 0
  let lastBgKey = ''
  let lastBgSyncAt = 0
  let hasSyncedBg = false

  const stateFilePath = logDir ? path.join(logDir, 'whale-runner-state.json') : ''
  if (stateFilePath) {
    try {
      if (fs.existsSync(stateFilePath)) {
        const saved = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'))
        if (Array.isArray(saved?.reportedMoodIds)) {
          for (const id of saved.reportedMoodIds.slice(-MAX_REPORTED_MOOD_IDS)) {
            if (id) reportedMoodIds.add(String(id))
          }
        }
      }
    } catch {
      // 忽略状态文件读取异常
    }
  }

  function recordReportedMoodId(requestId) {
    const id = String(requestId || '').trim()
    if (!id) return
    if (reportedMoodIds.has(id)) {
      reportedMoodIds.delete(id)
    }
    reportedMoodIds.add(id)
    while (reportedMoodIds.size > MAX_REPORTED_MOOD_IDS) {
      const oldest = reportedMoodIds.values().next().value
      reportedMoodIds.delete(oldest)
    }
    if (stateFilePath) {
      try {
        fs.mkdirSync(logDir, { recursive: true })
        fs.writeFileSync(
          stateFilePath,
          JSON.stringify({ reportedMoodIds: [...reportedMoodIds] }),
          'utf8',
        )
      } catch {
        // 状态持久化失败不影响主循环
      }
    }
  }

  async function safeAct(self, payload, { allowInterrupt = false, taskLabel = '' } = {}) {
    const verb = payload?.verb
    if (verb === 'use_item' && self?.queuedFood) {
      return { ok: false, skipped: true, reason: 'queued_food_exists' }
    }
    if (verb !== 'say' && verb !== 'use_item' && !allowInterrupt && isCharacterBusy(self)) {
      return { ok: false, skipped: true, reason: 'character_busy' }
    }
    let effectivePayload = payload
    if (verb === 'do' && payload && 'shoppingList' in payload) {
      const validList = normalizeShoppingList(payload.shoppingList)
      if (!validList) {
        appendLog('act_skipped_invalid_shopping_list', 'shoppingList 校验失败，已拦截 do 请求', {
          placeId: payload.placeId,
          actionId: payload.actionId,
        })
        return { ok: false, skipped: true, reason: 'invalid_shopping_list' }
      }
      effectivePayload = { ...payload, shoppingList: validList }
      delete effectivePayload.itemId
    }
    try {
      const data = await client.act(effectivePayload)
      if (taskLabel) currentTask = taskLabel
      return { ok: true, skipped: false, data }
    } catch (err) {
      const errCode = String(err?.code || '')
      if (err?.status === 400 && NON_FATAL_ACT_400_CODES.has(errCode)) {
        const logKind = errCode === 'E_SHOPPING_LIST' ? 'act_skipped_shopping_list' : 'act_skipped_param_required'
        appendLog(logKind, `远端返回 400 ${errCode}，已安全跳过`, {
          placeId: effectivePayload?.placeId,
          actionId: effectivePayload?.actionId,
          code: errCode,
        })
        return { ok: false, skipped: true, code: errCode }
      }
      const isInterruptErr = err?.status === 409 || errCode === 'E_INTERRUPT_CONFIRMATION_REQUIRED'
      if (isInterruptErr) {
        const confirmToken = err?.data?.confirmation?.token
        if (allowInterrupt && confirmToken) {
          try {
            const data = await client.act({
              ...effectivePayload,
              confirmInterruptToken: String(confirmToken),
            })
            if (taskLabel) currentTask = taskLabel
            return { ok: true, skipped: false, data }
          } catch (retryErr) {
            const retryCode = String(retryErr?.code || '')
            if (
              retryErr?.status === 409 ||
              retryCode === 'E_INTERRUPT_CONFIRMATION_REQUIRED' ||
              retryCode === 'E_BUSY'
            ) {
              appendLog('act_skipped_busy', `二次确认打断仍被占用，安全跳过 ${verb || 'unknown'}`, {
                code: retryCode || 'E_INTERRUPT_CONFIRMATION_REQUIRED',
              })
              return { ok: false, skipped: true, code: retryCode || 'E_INTERRUPT_CONFIRMATION_REQUIRED' }
            }
            throw retryErr
          }
        }
        appendLog('act_skipped_busy', `角色当前忙碌，跳过打断动作 ${verb || 'unknown'}`, {
          code: errCode || 'E_INTERRUPT_CONFIRMATION_REQUIRED',
        })
        return { ok: false, skipped: true, code: 'E_INTERRUPT_CONFIRMATION_REQUIRED' }
      }
      throw err
    }
  }

  function appendLog(kind, message, extra = {}) {
    const ts = new Date(nowImpl()).toISOString()
    const entry = redactor.redactValue({
      at: ts,
      kind,
      message,
      ...extra,
    })
    recentLogs.push(entry)
    if (recentLogs.length > 50) {
      recentLogs.splice(0, recentLogs.length - 50)
    }

    if (logDir) {
      try {
        fs.mkdirSync(logDir, { recursive: true })
        const file = path.join(logDir, `whale-${formatLocalDate(new Date(nowImpl()))}.jsonl`)
        fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
      } catch {
        // 日志落盘失败不影响主循环
      }
    }
    return entry
  }

  async function safePushLifeEvent(evt) {
    if (!lifeSync || typeof lifeSync.pushEvent !== 'function') return { ok: false }
    try {
      return await lifeSync.pushEvent(evt)
    } catch {
      return { ok: false }
    }
  }

  async function safeRecordSocialInteraction(params) {
    if (!lifeSync || typeof lifeSync.recordSocialInteraction !== 'function') {
      return null
    }
    try {
      return await lifeSync.recordSocialInteraction(params)
    } catch {
      return null
    }
  }

  async function safeSyncBackground(self, { kind = '', title = '', clear = false } = {}) {
    if (!lifeSync || typeof lifeSync.updateBackground !== 'function') {
      return { ok: false, skipped: true }
    }
    const isClear = Boolean(clear)
    const normalizedKind = isClear ? '' : String(kind || '')
    const normalizedTitle = isClear ? '' : String(title || '').slice(0, 80)
    const key = `${normalizedKind}|${normalizedTitle}|${isClear}`
    const now = nowImpl()

    if (key === lastBgKey && now - lastBgSyncAt < BACKGROUND_SYNC_THROTTLE_MS) {
      return { ok: true, throttled: true }
    }

    lastBgKey = key
    lastBgSyncAt = now

    try {
      const res = await lifeSync.updateBackground({
        kind: normalizedKind,
        title: normalizedTitle,
        clear: isClear,
      })
      if (isClear) {
        hasSyncedBg = false
      } else if (res?.ok !== false && !res?.conflict && !res?.data?.conflict) {
        hasSyncedBg = true
      }
      return res || { ok: true }
    } catch {
      return { ok: false }
    }
  }

  async function syncSelfBackgroundState(self) {
    if (!self || typeof self !== 'object') return
    if (self.sleeping) {
      await safeSyncBackground(self, { kind: 'sleep', title: '在鲸鲸社区睡觉' })
      return
    }
    if (self.moving) {
      await safeSyncBackground(self, { kind: 'moving', title: '在鲸鲸社区赶路' })
      return
    }
    const rawAction = self.action === undefined || self.action === null ? '' : String(self.action).trim()
    const lowerAction = rawAction.toLowerCase()
    if (rawAction && lowerAction !== 'idle' && lowerAction !== 'none') {
      await safeSyncBackground(self, {
        kind: inferBackgroundKind(rawAction),
        title: `在鲸鲸社区${rawAction.slice(0, 30)}`,
      })
      return
    }
    if (!isCharacterBusy(self) && hasSyncedBg) {
      await safeSyncBackground(self, { clear: true })
    }
  }

  async function handleOwnerMessages(self, lifeContext) {
    let afterSeq = 0
    let highestSeq = 0
    const allPending = []

    while (true) {
      const pendingRes = await client.getOwnerPending(afterSeq, 64)
      const list = Array.isArray(pendingRes)
        ? pendingRes
        : pendingRes?.messages || pendingRes?.items || []
      if (list.length === 0) break
      allPending.push(...list)
      for (const m of list) {
        const seq = Number(m.sequence ?? m.seq ?? 0)
        if (seq > highestSeq) highestSeq = seq
      }
      if (!pendingRes?.hasMore || !pendingRes?.nextAfterSequence) break
      afterSeq = Number(pendingRes.nextAfterSequence)
    }

    if (allPending.length === 0) return false

    const reply = await brain.decideOwnerReply({
      messages: allPending,
      self: self || lastSelf || {},
      lifeContext,
    })

    const lastMsg = allPending[allPending.length - 1]
    const replyPayload = {
      text: reply.text,
      clientMessageId: crypto.randomUUID(),
    }
    if (lastMsg?.messageId || lastMsg?.id) {
      replyPayload.replyToMessageId = String(lastMsg.messageId || lastMsg.id)
    }

    await client.replyOwner(replyPayload)
    if (highestSeq > 0) {
      await client.ackOwner(highestSeq)
    }

    const preview = String(lastMsg?.text || lastMsg?.content || '').slice(0, 40)
    appendLog('owner_message', `已回复主人留言并确认 (seq=${highestSeq})`, {
      replySource: reply.source,
    })
    recentEventTexts.push(`收到主人留言「${preview}」并回复`)
    if (recentEventTexts.length > 10) recentEventTexts.shift()

    await safePushLifeEvent({
      type: 'spoken_to',
      actor: 'owner',
      reason: `主人在鲸鲸社区留言：${preview || '问候'}`,
    })
    await safeRecordSocialInteraction({
      externalId: 'owner',
      displayName: '主人',
      roleHint: 'owner',
      positive: true,
      note: `主人在鲸鲸社区留言：${preview || '问候'}`,
    })
    return true
  }

  async function handleHungryCare(self) {
    const hunger = Number(self?.hunger ?? 100)
    if (hunger >= 50) {
      needEarnCoinsForFood = false
      return false
    }

    const coins = Number(self?.coins ?? 0)
    if (needEarnCoinsForFood && coins > lastSkipCoins) {
      needEarnCoinsForFood = false
    }

    // 1. 优先尝试背包食物（忙碌时服务端会自动排队，不打断工作）
    const bagItems = Array.isArray(self?.bag) ? self.bag : []
    const edible = bagItems.find(isEdibleBagItem)
    if (edible) {
      if (self?.queuedFood) {
        currentTask = 'queued_bag_food'
        return true
      }
      const itemId = Number(edible.itemId ?? edible.id)
      const actRes = await safeAct(
        self,
        {
          verb: 'use_item',
          itemId,
          requestId: crypto.randomUUID(),
        },
        { allowInterrupt: false, taskLabel: `eating_bag_item:${itemId}` },
      )
      if (actRes.ok) {
        appendLog('care_hunger', `饱食度 ${hunger.toFixed(1)} < 50，使用背包食物 itemId=${itemId}`)
        await safePushLifeEvent({
          type: 'action_success',
          actor: 'whale-community',
          reason: '在鲸鲸社区吃了背包里的食物，不饿了',
        })
      }
      return true
    }

    // 2. 正在移动或忙碌时，不盲目发起非紧急动作以免撞 409
    if (self?.moving) {
      currentTask = needEarnCoinsForFood ? 'moving_to_work' : 'moving_to_cafeteria'
      return true
    }
    const emergencyHunger = hunger < 20
    if (isCharacterBusy(self) && (needEarnCoinsForFood || !emergencyHunger)) {
      currentTask = self?.action || 'busy_before_care'
      return true
    }

    // 3. 若当前未标记“需先打工赚钱”，则前往或留在海风食堂 (placeId=9) 堂食
    if (!needEarnCoinsForFood) {
      if (Number(self?.placeId) !== CAFETERIA_PLACE_ID) {
        const moveRes = await safeAct(
          self,
          {
            verb: 'go_to',
            placeId: CAFETERIA_PLACE_ID,
            target: '海风食堂',
            requestId: crypto.randomUUID(),
          },
          { allowInterrupt: emergencyHunger, taskLabel: 'going_to_cafeteria' },
        )
        if (moveRes.ok) {
          appendLog('care_hunger', `饱食度 ${hunger.toFixed(1)} < 50，前往海风食堂 (placeId=9)`)
          await safeSyncBackground(self, { kind: 'moving', title: '在鲸鲸社区前往海风食堂' })
        }
        return true
      }

      const catalog = await client.getShopCatalog(CAFETERIA_PLACE_ID)
      const strictSatietyOnly = hunger < 20
      const option = pickBestDineOption(catalog, coins, strictSatietyOnly)
      if (option) {
        needEarnCoinsForFood = false
        const dineRes = await safeAct(
          self,
          {
            verb: 'do',
            placeId: CAFETERIA_PLACE_ID,
            actionId: option.actionId,
            itemId: option.itemId,
            requestId: crypto.randomUUID(),
          },
          { allowInterrupt: emergencyHunger, taskLabel: `dining:${option.itemName}` },
        )
        if (dineRes.ok) {
          appendLog('care_hunger', `在海风食堂堂食 ${option.itemName} (itemId=${option.itemId})`, {
            hungerBefore: hunger,
            strictSatietyOnly,
          })
          recentEventTexts.push(`在海风食堂吃了${option.itemName}`)
          if (recentEventTexts.length > 10) recentEventTexts.shift()

          await safePushLifeEvent({
            type: 'action_success',
            actor: 'whale-community',
            reason: `在鲸鲸社区海风食堂吃了${option.itemName}`,
          })
          await safeSyncBackground(self, {
            kind: 'dining',
            title: `在鲸鲸社区吃${option.itemName}`,
          })
        }
        return true
      }

      // 买不起食堂食物：标记需打工赚金币，防止死锁
      needEarnCoinsForFood = true
      lastSkipCoins = coins
    }

    // 4. 金币不足购买食物 -> 查找附近可打工地点并前往打工赚钱
    if (typeof client.getNearby === 'function') {
      const nearbyRes = await client.getNearby().catch(() => ({ places: [] }))
      const work = pickWorkOption(nearbyRes)
      if (work) {
        if (Number(self?.placeId) !== work.placeId) {
          const goWorkRes = await safeAct(
            self,
            {
              verb: 'go_to',
              placeId: work.placeId,
              target: work.placeName,
              requestId: crypto.randomUUID(),
            },
            { allowInterrupt: false, taskLabel: `going_to_work:${work.placeId}` },
          )
          if (goWorkRes.ok) {
            appendLog('care_hunger_work', `金币(${coins})不足买食物，前往 ${work.placeName} 打工赚金币`, {
              hunger,
              coins,
              workPlaceId: work.placeId,
            })
            await safeSyncBackground(self, {
              kind: 'moving',
              title: `在鲸鲸社区前往${work.placeName}`,
            })
          }
          return true
        }

        const doWorkRes = await safeAct(
          self,
          {
            verb: 'do',
            placeId: work.placeId,
            actionId: work.actionId,
            requestId: crypto.randomUUID(),
          },
          { allowInterrupt: false, taskLabel: `working:${work.actionId}` },
        )
        if (doWorkRes.ok) {
          appendLog('care_hunger_work', `金币(${coins})不足买食物，在 ${work.placeName} 执行打工(${work.actionName})`, {
            hunger,
            coins,
            workPlaceId: work.placeId,
            actionId: work.actionId,
          })
          await safePushLifeEvent({
            type: 'action_success',
            actor: 'whale-community',
            reason: `在鲸鲸社区${work.placeName}打工赚金币准备买饭`,
          })
          await safeSyncBackground(self, {
            kind: 'work',
            title: `在鲸鲸社区${work.placeName}${work.actionName || '打工'}`,
          })
        }
        return true
      }
    }

    appendLog('care_hunger_skip', `海风食堂暂无可负担菜品且附近暂无可打工地点`, {
      hunger,
      coins,
    })
    return false
  }

  async function handleMailAndDiary(self, lifeContext) {
    // 1. 邮箱未领附件
    if (typeof client.getMailList === 'function') {
      try {
        const mailRes = await client.getMailList(undefined, 10)
        const latestMailId = Number(mailRes?.latestMailId ?? 0)
        const mails = Array.isArray(mailRes?.mails) ? mailRes.mails : mailRes?.items || []
        const hasClaimable = mails.some((m) => m && (!m.claimed || !m.read))
        if (latestMailId > lastMailId && (hasClaimable || mailRes?.unreadCount > 0)) {
          await client.readAndClaimMail(latestMailId)
          lastMailId = latestMailId
          appendLog('mail_claimed', `已一键阅读并领取邮箱附件 (throughMailId=${latestMailId})`)
        }
      } catch (err) {
        appendLog('mail_warn', `检查邮箱失败: ${err?.message || err}`)
      }
    }

    // 2. 每日醒来心情上报 (self.moodRequest) - 按 requestId 去重防止刷屏
    const moodReqId = self?.moodRequest?.requestId ? String(self.moodRequest.requestId).trim() : ''
    if (moodReqId && !reportedMoodIds.has(moodReqId)) {
      try {
        const decided = await brain.decideMoodAndDiary({
          self,
          lifeContext,
          recentEvents: recentEventTexts,
          part: 'opening',
        })
        await client.reportMood({
          requestId: moodReqId,
          score: decided.score,
          opening: decided.text.slice(0, 80),
        })
        recordReportedMoodId(moodReqId)
        appendLog('mood_reported', `已提交心情评分 ${decided.score} 与日记开头`, {
          source: decided.source,
          requestId: moodReqId,
        })
      } catch (err) {
        const errMsg = String(err?.message || err || '')
        if (err?.status === 409 || /already|duplicate|reported/i.test(errMsg)) {
          recordReportedMoodId(moodReqId)
        }
        appendLog('mood_warn', `提交心情失败: ${errMsg}`)
      }
    }

    // 3. 待补写云端日记 (diary_pending)
    if (typeof client.getDiaryPending === 'function') {
      try {
        const pending = await client.getDiaryPending(undefined, 5)
        const items = Array.isArray(pending) ? pending : pending?.items || pending?.requests || []
        for (const reqItem of items) {
          if (!reqItem?.requestId) continue
          const part = reqItem.part === 'body' ? 'body' : 'opening'
          const decided = await brain.decideMoodAndDiary({
            self,
            lifeContext,
            recentEvents: recentEventTexts,
            part,
          })
          await client.reportDiary({
            requestId: reqItem.requestId,
            part,
            text: decided.text,
          })
          appendLog('diary_reported', `已提交社区日记 (${part})`, { source: decided.source })
          await safePushLifeEvent({
            type: 'action_success',
            actor: 'whale-community',
            reason: '写了一篇鲸鲸社区日记',
          })
        }
      } catch (err) {
        appendLog('diary_warn', `处理待写日记失败: ${err?.message || err}`)
      }
    }
  }

  async function handleAutonomousLife(self, lifeContext) {
    if (lifeContext?.isSleeping) {
      currentTask = 'sleeping_in_reality'
      return false
    }
    if (isCharacterBusy(self)) {
      currentTask = self?.action || (self?.moving ? 'moving' : 'busy')
      return false
    }

    const now = nowImpl()
    if (cooldownMs > 0 && lastAutonomousDecisionAt > 0 && now - lastAutonomousDecisionAt < cooldownMs) {
      currentTask = 'autonomous_cooldown'
      return false
    }

    const [nearbyRes, membersRes] = await Promise.all([
      client.getNearby().catch(() => ({ places: [] })),
      Number(self?.placeId) > 0
        ? client.getBuildingMembers().catch(() => ({ members: [] }))
        : Promise.resolve({ members: [] }),
    ])

    const nearby = Array.isArray(nearbyRes) ? nearbyRes : nearbyRes?.places || nearbyRes?.items || []
    const members = Array.isArray(membersRes) ? membersRes : membersRes?.members || []

    lastAutonomousDecisionAt = nowImpl()
    const choice = await brain.decideNextAction({
      self,
      nearby,
      members,
      lifeContext,
    })

    if (choice.kind === 'say' && choice.text) {
      const sayRes = await safeAct(
        self,
        {
          verb: 'say',
          text: String(choice.text).slice(0, 120),
          requestId: crypto.randomUUID(),
        },
        { allowInterrupt: false, taskLabel: 'greeting_neighbors' },
      )
      if (sayRes.ok) {
        const sayPreview = String(choice.text).slice(0, 40)
        appendLog('autonomous_say', `在建筑内打招呼: ${sayPreview}`, {
          source: choice.source,
        })
        await safePushLifeEvent({
          type: 'action_success',
          actor: 'whale-community',
          reason: '在鲸鲸社区和邻居打了招呼',
        })
        const selfId = String(self?.characterId || '')
        const neighborTargets = members
          .filter((m) => m && typeof m === 'object')
          .filter((m) => {
            const mId = String(m.characterId || m.id || m.externalId || '')
            return mId ? mId !== selfId : Boolean(m.displayName || m.name || m.nickname)
          })
          .slice(0, 2)
        for (const neighbor of neighborTargets) {
          const extId = String(
            neighbor.characterId ||
              neighbor.id ||
              neighbor.externalId ||
              neighbor.displayName ||
              neighbor.name ||
              '',
          )
          const dispName = String(neighbor.displayName || neighbor.name || neighbor.nickname || extId)
          await safeRecordSocialInteraction({
            externalId: extId,
            displayName: dispName,
            roleHint: 'neighbor',
            positive: true,
            note: `在鲸鲸社区和邻居打招呼：${sayPreview}`,
          })
        }
      }
      return sayRes.ok
    }

    if (choice.kind === 'act' && Number(choice.placeId) > 0) {
      if (Number(self?.placeId) !== Number(choice.placeId)) {
        const moveRes = await safeAct(
          self,
          {
            verb: 'go_to',
            placeId: Number(choice.placeId),
            target: choice.target || undefined,
            requestId: crypto.randomUUID(),
          },
          { allowInterrupt: false, taskLabel: `going_to:${choice.placeId}` },
        )
        if (moveRes.ok) {
          appendLog('autonomous_move', `前往地点 ${choice.placeId} (${choice.reason || '自由活动'})`, {
            source: choice.source,
          })
          await safeSyncBackground(self, {
            kind: 'moving',
            title: `在鲸鲸社区前往${choice.target || `地点#${choice.placeId}`}`,
          })
        }
        return moveRes.ok
      }
      if (Number(choice.actionId) > 0) {
        const placeId = Number(choice.placeId)
        const actionId = Number(choice.actionId)
        const targetPlace = nearby.find((p) => Number(p?.placeId) === placeId)

        let doPayload = {
          verb: 'do',
          placeId,
          actionId,
          requestId: crypto.randomUUID(),
        }

        if (isShoppingAction(targetPlace, actionId)) {
          const shoppingList = normalizeShoppingList(choice.shoppingList)
          if (!shoppingList) {
            appendLog('autonomous_shop_skipped', `自主购物动作缺少合法 shoppingList，已跳过 placeId=${placeId}, actionId=${actionId}`, {
              source: choice.source,
            })
            currentTask = 'skipped_invalid_shopping'
            return false
          }
          doPayload = {
            verb: 'do',
            placeId,
            actionId,
            shoppingList,
            requestId: crypto.randomUUID(),
          }
        } else if (isDineAction(targetPlace, actionId)) {
          const itemId = Number(choice.itemId)
          if (!Number.isInteger(itemId) || itemId <= 0) {
            appendLog('autonomous_dine_skipped', `自主堂食动作缺少正整数 itemId，已跳过 placeId=${placeId}, actionId=${actionId}`, {
              source: choice.source,
            })
            currentTask = 'skipped_invalid_dine'
            return false
          }
          doPayload.itemId = itemId
        }

        const actRes = await safeAct(
          self,
          doPayload,
          { allowInterrupt: false, taskLabel: `doing:${actionId}` },
        )
        if (actRes.ok) {
          appendLog('autonomous_act', `在地点 ${choice.placeId} 执行活动 ${choice.actionId}`, {
            reason: choice.reason,
            source: choice.source,
          })
          await safePushLifeEvent({
            type: 'action_success',
            actor: 'whale-community',
            reason: choice.reason || '在鲸鲸社区完成了一项日常活动',
          })
          const actionLabel = choice.reason || getActionText(targetPlace, actionId) || `活动#${choice.actionId}`
          await safeSyncBackground(self, {
            kind: inferBackgroundKind(actionLabel),
            title: `在鲸鲸社区${String(actionLabel).slice(0, 30)}`,
          })
        }
        return actRes.ok
      }
    }

    currentTask = 'idle_resting'
    return false
  }

  async function runOnceTick() {
    if (!client.hasToken()) {
      await client.login()
      connected = true
      appendLog('login', '已成功登录鲸鲸社区服务器')
    }

    const [self, lifeContext] = await Promise.all([
      client.getSelf(),
      lifeSync.getLifeContext().catch(() => ({ ok: false, isSleeping: false })),
    ])
    lastSelf = self
    if (Number(self?.latestEventId) > latestEventId) {
      latestEventId = Number(self.latestEventId)
    }

    await syncSelfBackgroundState(self)

    // 1. 优先响应主人留言
    await handleOwnerMessages(self, lifeContext)

    // 2. 邮箱与心情/日记
    await handleMailAndDiary(self, lifeContext)

    // 3. 安全照料红线：未睡觉且饱食 < 50 立即处理饥饿
    if (!lifeContext?.isSleeping && Number(self?.hunger ?? 100) < 50) {
      await handleHungryCare(self)
      return { self, lifeContext, phase: 'hungry_care' }
    }

    // 4. 自主社区生活（现实睡觉时不发起新室外行动）
    await handleAutonomousLife(self, lifeContext)
    return { self, lifeContext, phase: lifeContext?.isSleeping ? 'sleeping' : 'autonomous' }
  }

  async function runLoop() {
    while (!loopStop) {
      try {
        await runOnceTick()
        if (loopStop) break

        const waitRes = await client.waitEvents(latestEventId, waitTimeoutMs)
        if (Number(waitRes?.latestEventId) > latestEventId) {
          latestEventId = Number(waitRes.latestEventId)
        }

        const events = Array.isArray(waitRes?.events) ? waitRes.events : []
        const hasOwnerMsg =
          waitRes?.reason === 'owner_message' ||
          events.some((e) => e?.type === 'owner_message')

        if (hasOwnerMsg) {
          const lifeContext = await lifeSync.getLifeContext().catch(() => ({ ok: false, isSleeping: false }))
          await handleOwnerMessages(lastSelf, lifeContext)
        }
      } catch (err) {
        const code = err?.code || ''
        appendLog('loop_error', redactor.redactString(err?.message || String(err)), { code })
        if (code === 'E_ROLE_BUSY') {
          currentTask = 'standby_role_busy'
          connected = false
          await new Promise((r) => setTimeout(r, Math.max(idleSleepMs, 15_000)))
        } else {
          await new Promise((r) => setTimeout(r, idleSleepMs))
        }
      }
    }
  }

  function getStatusSnapshot() {
    const s = lastSelf || {}
    const autonomousCooldownRemainingMs = Math.max(
      0,
      lastAutonomousDecisionAt ? lastAutonomousDecisionAt + cooldownMs - nowImpl() : 0,
    )
    return redactor.redactValue({
      ok: true,
      connected,
      characterId: s.characterId || '',
      displayName: s.displayName || '',
      placeId: s.placeId ?? 0,
      landmark: s.landmark || '',
      hunger: s.hunger ?? null,
      stamina: s.stamina ?? null,
      mood: s.mood ?? null,
      coins: s.coins ?? null,
      action: s.action || '',
      moving: Boolean(s.moving),
      currentTask,
      latestEventId,
      autonomousCooldownMs: cooldownMs,
      lastAutonomousDecisionAt,
      autonomousCooldownRemainingMs,
      recentLogs: recentLogs.slice(-5),
    })
  }

  async function startHttpServer() {
    if (server) return { host, port }
    server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', `http://${host}:${port}`)
      if (req.method === 'GET' && reqUrl.pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          service: 'xiaocong-whale',
          connected,
          characterId: lastSelf?.characterId || '',
        })
        return
      }
      if (req.method === 'GET' && reqUrl.pathname === '/whale/status') {
        sendJson(res, 200, getStatusSnapshot())
        return
      }
      sendJson(res, 404, { ok: false, error: 'Not found' })
    })

    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => {
        server.off('error', reject)
        resolve()
      })
    })
    const addr = server.address()
    return {
      host,
      port: typeof addr === 'object' && addr ? addr.port : port,
    }
  }

  async function start({ withLoop = true } = {}) {
    if (running) return startHttpServer()
    running = true
    loopStop = false
    const bound = await startHttpServer()
    if (withLoop) {
      loopPromise = runLoop()
    }
    return bound
  }

  async function stop() {
    loopStop = true
    running = false
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()))
      server = null
    }
    if (loopPromise) {
      await Promise.race([loopPromise, new Promise((r) => setTimeout(r, 1000))])
      loopPromise = null
    }
    await client.logout().catch(() => {})
    connected = false
  }

  return {
    start,
    stop,
    runOnceTick,
    handleOwnerMessages,
    handleHungryCare,
    handleMailAndDiary,
    handleAutonomousLife,
    safeAct,
    getStatusSnapshot,
    appendLog,
  }
}
