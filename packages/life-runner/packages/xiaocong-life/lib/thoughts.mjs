// 归一化“惦记与念头时间”（S4+S5）：
// 绝不按 TTL 自动作废；仅通过解决、评价驱动降强、容量沉降三条路径闭合留档。
// 纯时间感知基于外部真时钟 now - bornAt 与 deferredCount，零 Math.random()。

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const THOUGHTS_FILENAME = 'thoughts.json'
export const MAX_ACTIVE_THOUGHTS = 5
export const MAX_CLOSED_THOUGHTS = 100
export const MIN_ACTIVE_THOUGHT_STRENGTH = 0.2
export const VISIBILITY_PUBLIC = 'public'
export const VISIBILITY_OWNER_PRIVATE = 'owner_private'

const PUBLIC_THOUGHT_SOURCES = new Set([
  'self',
  'wish',
  'reflect',
  'autonomy',
  'whale',
  'whale-community',
  'journal',
])
const GROUP_SCOPE_RE = /^group:(\d{3,20})$/
const PRIVATE_SOURCE_RE = /(owner|private|dm)/i

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000

/**
 * 归一化念头可见域（fail-closed 保守策略）：
 * - 显式 'public'、'owner_private' 或 /^group:\d{3,20}$/ 直接返回
 * - 缺省按 source 推断，未知来源一律回退 'owner_private'
 */
export function normalizeVisibility(raw, source = 'self') {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (
      trimmed === VISIBILITY_PUBLIC ||
      trimmed === VISIBILITY_OWNER_PRIVATE ||
      GROUP_SCOPE_RE.test(trimmed)
    ) {
      return trimmed
    }
  }

  const src = typeof source === 'string' ? source.trim() : ''
  if (!src || PRIVATE_SOURCE_RE.test(src)) {
    return VISIBILITY_OWNER_PRIVATE
  }
  const groupMatch = GROUP_SCOPE_RE.exec(src)
  if (groupMatch) {
    return `group:${groupMatch[1]}`
  }
  if (PUBLIC_THOUGHT_SOURCES.has(src.toLowerCase())) {
    return VISIBILITY_PUBLIC
  }
  return VISIBILITY_OWNER_PRIVATE
}

/**
 * 判断念头在目标 scope 下是否可见。
 */
export function isThoughtVisibleInScope(thought, scope = VISIBILITY_PUBLIC) {
  if (!thought || typeof thought !== 'object') return false
  const visibility = normalizeVisibility(thought.visibility, thought.source)
  const targetScope = typeof scope === 'string' && scope.trim() ? scope.trim() : VISIBILITY_PUBLIC

  if (targetScope === VISIBILITY_OWNER_PRIVATE) {
    return true
  }
  if (visibility === VISIBILITY_OWNER_PRIVATE) {
    return false
  }
  if (GROUP_SCOPE_RE.test(targetScope)) {
    return visibility === VISIBILITY_PUBLIC || visibility === targetScope
  }
  return visibility === VISIBILITY_PUBLIC
}

function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  if (n < min) return min
  if (n > max) return max
  return n
}

function writeAtomic(filePath, text) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}`
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeFileSync(fd, text, 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, filePath)
}

export function thoughtsPathFor(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    throw new TypeError('stateDir 必须是非空路径字符串')
  }
  return path.join(stateDir, THOUGHTS_FILENAME)
}

export function createEmptyThoughtStore() {
  return {
    version: 1,
    active: [],
    closed: [],
  }
}

function normalizeThought(raw, fallbackNow = 0) {
  if (!raw || typeof raw !== 'object') return null
  const content = typeof raw.content === 'string' ? raw.content.trim() : ''
  if (!content) return null
  const bornAt = Number.isFinite(Number(raw.bornAt)) ? Number(raw.bornAt) : fallbackNow
  const lastSeenAt = Number.isFinite(Number(raw.lastSeenAt)) ? Number(raw.lastSeenAt) : bornAt
  const deferredCount = Number.isFinite(Number(raw.deferredCount)) && Number(raw.deferredCount) >= 0
    ? Math.trunc(Number(raw.deferredCount))
    : 0
  const strength = Number(clamp(raw.strength ?? 0.65, 0, 1).toFixed(4))
  const status = raw.status === 'closed' ? 'closed' : 'active'
  const source = typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim() : 'self'
  const visibility = normalizeVisibility(raw.visibility, source)

  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `th_${crypto.randomUUID().slice(0, 8)}`,
    content,
    bornAt,
    lastSeenAt,
    deferredCount,
    wantsToSpeak: Boolean(raw.wantsToSpeak),
    strength,
    status,
    closedAt: raw.closedAt !== undefined && raw.closedAt !== null && Number.isFinite(Number(raw.closedAt))
      ? Number(raw.closedAt)
      : null,
    closeReason: typeof raw.closeReason === 'string' && raw.closeReason.trim() ? raw.closeReason.trim() : null,
    closeNote: typeof raw.closeNote === 'string' && raw.closeNote.trim() ? raw.closeNote.trim() : null,
    source,
    visibility,
  }
}

export function readThoughts(stateDir) {
  const filePath = thoughtsPathFor(stateDir)
  if (!fs.existsSync(filePath)) {
    return createEmptyThoughtStore()
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw)
    const active = Array.isArray(parsed?.active)
      ? parsed.active.map((t) => normalizeThought(t)).filter(Boolean)
      : []
    const closed = Array.isArray(parsed?.closed)
      ? parsed.closed.map((t) => normalizeThought({ ...t, status: 'closed' })).filter(Boolean)
      : []
    return {
      version: 1,
      active,
      closed,
    }
  } catch {
    return createEmptyThoughtStore()
  }
}

export function writeThoughts(stateDir, store) {
  const filePath = thoughtsPathFor(stateDir)
  const normalized = {
    version: 1,
    active: Array.isArray(store?.active)
      ? store.active.map((t) => normalizeThought({ ...t, status: 'active' })).filter(Boolean)
      : [],
    closed: Array.isArray(store?.closed)
      ? store.closed.map((t) => normalizeThought({ ...t, status: 'closed' })).filter(Boolean).slice(-MAX_CLOSED_THOUGHTS)
      : [],
  }
  writeAtomic(filePath, `${JSON.stringify(normalized, null, 2)}\n`)
  return normalized
}

/**
 * 纯函数：根据外部真时钟 (now - bornAt) 与 deferredCount 渲染三段连续形态，
 * 确保同一念头在不同时刻措辞必然不同，且区分 wantsToSpeak 避免碎嘴。
 */
export function describeThought(thought, now) {
  if (!thought || typeof thought !== 'object') {
    throw new TypeError('thought 必须是对象')
  }
  const nowMs = Number(now)
  if (!Number.isFinite(nowMs)) {
    throw new TypeError(`now 必须是有限毫秒时间戳，收到 ${String(now)}`)
  }
  const bornAt = Number.isFinite(Number(thought.bornAt)) ? Number(thought.bornAt) : nowMs
  const ageMs = Math.max(0, nowMs - bornAt)
  const deferred = Number.isFinite(Number(thought.deferredCount))
    ? Math.max(0, Math.trunc(Number(thought.deferredCount)))
    : 0
  const content = typeof thought.content === 'string' ? thought.content.trim() : ''
  const wantsToSpeak = Boolean(thought.wantsToSpeak)

  let phase
  let temporalPhrase

  // 三段连续形态：1) 新鲜 (<1h 且未推迟)  2) 未完成或推迟过  3) 沉重惦记
  if (ageMs < HOUR_MS && deferred === 0) {
    phase = 'fresh'
    if (ageMs < 15 * MINUTE_MS) {
      temporalPhrase = '刚冒出来的念头'
    } else if (ageMs < 35 * MINUTE_MS) {
      temporalPhrase = '刚才记在心上的事'
    } else {
      temporalPhrase = '这会儿还新鲜挂念着的事'
    }
  } else if (ageMs < 6 * HOUR_MS && deferred < 3) {
    phase = 'pending'
    if (deferred >= 2) {
      temporalPhrase = '已经搁下两回、还没顾上落地的念头'
    } else if (deferred === 1 && ageMs < HOUR_MS) {
      temporalPhrase = '刚才先搁了一步、还欠着没做的事'
    } else if (deferred === 1) {
      temporalPhrase = '搁过一回、悬在手边还没顾上做的事'
    } else if (ageMs < 3 * HOUR_MS) {
      temporalPhrase = '惦记了一两个小时、还没来得及了结的事'
    } else {
      temporalPhrase = '悬在心头半天、一直还没动手的念头'
    }
  } else {
    phase = 'heavy'
    if (deferred >= 3 && ageMs >= 6 * HOUR_MS) {
      temporalPhrase = '反复搁下好几回、一直压在心头的沉重惦记'
    } else if (deferred >= 3) {
      temporalPhrase = '一再推迟、越攒越沉的惦记'
    } else if (ageMs < 12 * HOUR_MS) {
      temporalPhrase = '惦记了大 半天、一直没放下的事'.replace('大 半天', '大半天')
    } else if (ageMs < 24 * HOUR_MS) {
      temporalPhrase = '挂在心上十来个小时、越放越沉的事'
    } else {
      temporalPhrase = '隔了整天还压在心底、始终没散去的惦记'
    }
  }

  const speakTag = wantsToSpeak ? '想找机会说出来' : '只自己心里惦记着'
  const text = `${temporalPhrase}（${speakTag}）：${content}`
  const visibility = normalizeVisibility(thought.visibility, thought.source)

  return {
    id: thought.id,
    content,
    phase,
    wantsToSpeak,
    deferredCount: deferred,
    ageMs,
    temporalPhrase,
    text,
    visibility,
  }
}

function moveToClosed(store, index, nowMs, closeReason, closeNote = null) {
  const [item] = store.active.splice(index, 1)
  const closedItem = {
    ...item,
    status: 'closed',
    closedAt: nowMs,
    lastSeenAt: nowMs,
    closeReason,
    closeNote: typeof closeNote === 'string' && closeNote.trim() ? closeNote.trim() : item.closeNote ?? null,
  }
  store.closed.push(closedItem)
  if (store.closed.length > MAX_CLOSED_THOUGHTS) {
    store.closed = store.closed.slice(-MAX_CLOSED_THOUGHTS)
  }
  return closedItem
}

function evictWeakestIfOverCapacity(store, nowMs) {
  const evicted = []
  while (store.active.length > MAX_ACTIVE_THOUGHTS) {
    let weakestIdx = 0
    for (let i = 1; i < store.active.length; i += 1) {
      const curr = store.active[i]
      const best = store.active[weakestIdx]
      if (curr.strength < best.strength) {
        weakestIdx = i
      } else if (curr.strength === best.strength && curr.lastSeenAt < best.lastSeenAt) {
        weakestIdx = i
      }
    }
    evicted.push(moveToClosed(store, weakestIdx, nowMs, 'capacity_evicted'))
  }
  return evicted
}

/**
 * 新增或强化一条活跃念头；若活跃数超过 MAX_ACTIVE_THOUGHTS，最弱项沉入 closed (capacity_evicted)。
 */
export function addThought(
  store,
  {
    id,
    content,
    now,
    wantsToSpeak = false,
    strength = 0.65,
    source = 'self',
    visibility,
  } = {},
) {
  if (!store || typeof store !== 'object') throw new TypeError('store 必须是对象')
  const nowMs = Number(now)
  if (!Number.isFinite(nowMs)) throw new TypeError('now 必须是有限时间戳')
  const trimmed = typeof content === 'string' ? content.trim() : ''
  if (!trimmed) throw new TypeError('念头 content 不能为空')

  if (!Array.isArray(store.active)) store.active = []
  if (!Array.isArray(store.closed)) store.closed = []

  const existing = store.active.find((t) => (id && t.id === id) || t.content === trimmed)
  if (existing) {
    existing.lastSeenAt = nowMs
    existing.strength = Number(clamp(Math.max(existing.strength, strength) + 0.08, 0, 1).toFixed(4))
    if (wantsToSpeak) existing.wantsToSpeak = true
    if (!existing.visibility) {
      existing.visibility = normalizeVisibility(visibility, existing.source || source)
    }
    return { thought: existing, created: false, evicted: [] }
  }

  const normalizedVisibility = normalizeVisibility(visibility, source)
  const item = normalizeThought(
    {
      id: id || `th_${crypto.randomUUID().slice(0, 8)}`,
      content: trimmed,
      bornAt: nowMs,
      lastSeenAt: nowMs,
      deferredCount: 0,
      wantsToSpeak: Boolean(wantsToSpeak),
      strength: clamp(strength, MIN_ACTIVE_THOUGHT_STRENGTH, 1),
      status: 'active',
      closedAt: null,
      closeReason: null,
      source,
      visibility: normalizedVisibility,
    },
    nowMs,
  )

  store.active.push(item)
  const evicted = evictWeakestIfOverCapacity(store, nowMs)
  return { thought: item, created: true, evicted }
}

/**
 * 推迟一条活跃念头：增加 deferredCount 并更新 lastSeenAt，不减少其存在性。
 */
export function deferThought(store, id, now) {
  if (!store || !Array.isArray(store.active)) return null
  const nowMs = Number(now)
  if (!Number.isFinite(nowMs)) throw new TypeError('now 必须是有限时间戳')
  const item = store.active.find((t) => t.id === id)
  if (!item) return null
  item.deferredCount += 1
  item.lastSeenAt = nowMs
  return item
}

/**
 * 闭合路径 ①：解决闭合，移入 closed 并留记录。
 */
export function resolveThought(store, id, now, note = '') {
  if (!store || !Array.isArray(store.active)) return null
  const nowMs = Number(now)
  if (!Number.isFinite(nowMs)) throw new TypeError('now 必须是有限时间戳')
  const idx = store.active.findIndex((t) => t.id === id)
  if (idx === -1) return null
  return moveToClosed(store, idx, nowMs, 'resolved', note)
}

/**
 * 闭合路径 ②：评价驱动降强（hopeless / uncontrollable / lowCare），低于阈值沉入 closed 并留记录。
 * 绝不使用 TTL 到期自动删除！
 */
export function evaluateThoughtDecay(
  store,
  id,
  { hopeless = false, uncontrollable = false, lowCare = false } = {},
  now,
) {
  if (!store || !Array.isArray(store.active)) return { found: false, closed: false, thought: null }
  const nowMs = Number(now)
  if (!Number.isFinite(nowMs)) throw new TypeError('now 必须是有限时间戳')

  const idx = store.active.findIndex((t) => t.id === id)
  if (idx === -1) return { found: false, closed: false, thought: null }

  const item = store.active[idx]
  let penalty = 0
  if (hopeless) penalty += 0.25
  if (uncontrollable) penalty += 0.2
  if (lowCare) penalty += 0.25

  item.lastSeenAt = nowMs
  if (penalty <= 0) {
    return { found: true, closed: false, thought: item }
  }

  item.strength = Number(clamp(item.strength - penalty, 0, 1).toFixed(4))
  if (item.strength < MIN_ACTIVE_THOUGHT_STRENGTH) {
    const reasons = []
    if (hopeless) reasons.push('hopeless')
    if (uncontrollable) reasons.push('uncontrollable')
    if (lowCare) reasons.push('lowCare')
    const closedItem = moveToClosed(
      store,
      idx,
      nowMs,
      'decayed_by_evaluation',
      reasons.join(','),
    )
    return { found: true, closed: true, thought: closedItem }
  }

  return { found: true, closed: false, thought: item }
}
