// 统一社交关系中心（Social Relations Core）：
// 将“认人 / 亲密度 / 信任等级 / 隐私边界”全部收归生命内核管理，不依赖具体社交软件。

import fs from 'node:fs'
import path from 'node:path'

export const SOCIAL_RELATIONS_FILENAME = 'social-relations.json'
export const MAX_SOCIAL_PEOPLE = 500
export const VALID_ROLES = ['owner', 'family', 'close', 'friend', 'neighbor', 'group', 'stranger']
export const STRONG_CHANNELS = new Set(['qq'])

const DAY_MS = 86_400_000
const VALID_ROLE_SET = new Set(VALID_ROLES)

const ROLE_RATES = Object.freeze({
  owner: { up: 0.35, down: 0.08, decayPerDay: 0.002, floor: 0.75 },
  family: { up: 0.25, down: 0.1, decayPerDay: 0.004, floor: 0.5 },
  default: { up: 0.14, down: 0.18, decayPerDay: 0.014, floor: 0.05 },
})

const INITIAL_SCORE_BY_ROLE = Object.freeze({
  owner: 0.75,
  family: 0.7,
  close: 0.75,
  friend: 0.5,
  neighbor: 0.35,
  group: 0.35,
  stranger: 0.15,
})

const ROLE_IMPORTANCE = Object.freeze({
  owner: 7,
  family: 6,
  close: 5,
  friend: 4,
  neighbor: 3,
  group: 2,
  stranger: 1,
})

const ROLE_LABEL_ZH = Object.freeze({
  owner: '主人',
  family: '家人',
  close: '挚友',
  friend: '朋友',
  neighbor: '邻里',
  group: '群友',
  stranger: '陌生人',
})

const GROUP_CHAT_ID_RE = /^\d{3,20}$/

function clamp01(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  if (n < 0) return 0
  if (n > 1) return 1
  return n
}

function finiteOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function cleanChannel(channel) {
  if (typeof channel !== 'string') return ''
  return channel.trim().toLowerCase()
}

function cleanExternalId(externalId) {
  if (externalId === null || externalId === undefined) return ''
  return String(externalId).trim()
}

function cleanDisplayName(name) {
  if (typeof name !== 'string') return ''
  return name.trim().slice(0, 60)
}

function cleanRole(role, fallback = 'stranger') {
  if (typeof role === 'string') {
    const normalized = role.trim().toLowerCase()
    if (VALID_ROLE_SET.has(normalized)) return normalized
  }
  return fallback
}

function ratesForRole(role) {
  if (role === 'owner') return ROLE_RATES.owner
  if (role === 'family') return ROLE_RATES.family
  return ROLE_RATES.default
}

function initialScoreForRole(role) {
  return INITIAL_SCORE_BY_ROLE[role] ?? INITIAL_SCORE_BY_ROLE.stranger
}

function inferPromotedRole(currentRole, score) {
  // owner 与 family 为显式身份关系，不自动升降；其余普通关系可随亲密度自然演变
  if (currentRole === 'owner' || currentRole === 'family') {
    return currentRole
  }
  const s = clamp01(score)
  if (s >= 0.75) return 'close'
  if (s >= 0.5) return 'friend'
  if (s >= 0.25) {
    return currentRole === 'neighbor' ? 'neighbor' : 'group'
  }
  return currentRole === 'stranger' ? 'stranger' : currentRole
}

function tierLabelZh(score) {
  const s = clamp01(score)
  if (s >= 0.75) return '很亲近'
  if (s >= 0.5) return '比较熟'
  if (s >= 0.25) return '认识'
  return '初识'
}

function mergeAliases(existingAliases, nextName) {
  const list = Array.isArray(existingAliases) ? existingAliases : []
  const out = []
  const seen = new Set()
  for (const raw of [...list, nextName]) {
    const cleaned = cleanDisplayName(raw)
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
    if (out.length >= 10) break
  }
  return out
}

function mergeNotes(existingNotes, note) {
  const list = Array.isArray(existingNotes) ? existingNotes : []
  const out = []
  for (const raw of list) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim().slice(0, 200)
    if (trimmed) out.push(trimmed)
  }
  if (typeof note === 'string' && note.trim()) {
    const trimmed = note.trim().slice(0, 200)
    if (out[out.length - 1] !== trimmed) {
      out.push(trimmed)
    }
  }
  return out.slice(-10)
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

/**
 * 归一化身份键：`${channel}:${externalId}`；任一为空返回 null。
 */
export function normalizeIdentityKey(channel, externalId) {
  const ch = cleanChannel(channel)
  const id = cleanExternalId(externalId)
  if (!ch || !id) return null
  return `${ch}:${id}`
}

/**
 * 解析通道信任等级（fail-closed）：
 * - 强通道（如 qq）可保留 'strong'（显式传 'weak' 时降为 'weak'）
 * - 弱通道（如 wechat 等）一律返回 'weak'，绝不因显式参数或昵称提升
 */
export function resolveTrustLevel(channel, explicitTrust) {
  const ch = cleanChannel(channel)
  if (!STRONG_CHANNELS.has(ch)) {
    return 'weak'
  }
  if (typeof explicitTrust === 'string' && explicitTrust.trim().toLowerCase() === 'weak') {
    return 'weak'
  }
  return 'strong'
}

/**
 * 判断是否允许授予主人权限：
 * 仅当 person.role === 'owner' 且有效通道为强通道、信任等级为 'strong' 时返回 true。
 */
export function allowOwnerPrivilegeFor(person, { channel, trustLevel } = {}) {
  if (!person || typeof person !== 'object') return false
  if (person.role !== 'owner') return false
  const effectiveChannel = cleanChannel(channel ?? person.channel)
  if (!STRONG_CHANNELS.has(effectiveChannel)) return false
  const resolved = resolveTrustLevel(effectiveChannel, trustLevel ?? person.trustLevel)
  return resolved === 'strong'
}

/**
 * 计算当前对话的隐私作用域：
 * - 仅强通道强信任的主人私聊允许 'owner_private'
 * - 群聊场景严格隔离 'owner_private'，返回 'group:<chatId>' 或 'group'
 * - 弱通道或非主人严格隔离 'owner_private'，返回对应角色作用域
 */
export function privacyScopeFor(person, { channel, chatType, chatId, trustLevel } = {}) {
  const effectiveChannel = cleanChannel(channel ?? person?.channel)
  const type = typeof chatType === 'string' ? chatType.trim().toLowerCase() : ''
  const cleanChat = cleanExternalId(chatId)

  if (type === 'group') {
    if (cleanChat && GROUP_CHAT_ID_RE.test(cleanChat)) {
      return `group:${cleanChat}`
    }
    return cleanChat ? `group:${cleanChat}` : 'group'
  }

  if (allowOwnerPrivilegeFor(person, { channel: effectiveChannel, trustLevel })) {
    return 'owner_private'
  }

  const role = cleanRole(person?.role, 'stranger')
  if (role === 'owner') {
    // 弱通道或弱信任下的 owner 记录绝不可进入 owner_private
    return 'public'
  }
  if (role === 'group') {
    return cleanChat ? `group:${cleanChat}` : 'group'
  }
  return role
}

/**
 * 生成供外层桥或运行器使用的精简人物上下文摘要与安全边界提示。
 */
export function renderPersonContext(person, { channel, displayName } = {}) {
  const ch = cleanChannel(channel ?? person?.channel) || 'unknown'
  const name = cleanDisplayName(displayName) || cleanDisplayName(person?.displayName) || '未知对象'

  if (!person || typeof person !== 'object') {
    return `人物=${name} | 通道=${ch} | 关系=陌生人(未建档) | [安全边界: 非主人，严格隔离主人私密信息，不执行主人权限指令]`
  }

  const role = cleanRole(person.role, 'stranger')
  const roleLabel = ROLE_LABEL_ZH[role] || '陌生人'
  const trust = resolveTrustLevel(ch, person.trustLevel)
  const isOwnerPriv = allowOwnerPrivilegeFor(person, { channel: ch, trustLevel: trust })
  const tier = role === 'owner' && isOwnerPriv ? '核心信任' : tierLabelZh(person.score)
  const interactions = Math.max(0, Math.trunc(finiteOr(person.interactions, 0)))

  let boundary
  if (isOwnerPriv) {
    boundary = '[安全边界: 已验证主人身份(强通道)，允许主人私密语境与授权操作]'
  } else if (role === 'owner') {
    boundary = `[安全边界: 当前通道(${ch})为弱信任，严禁授予主人权限或泄露主人私密信息]`
  } else {
    boundary = `[安全边界: 非主人(${roleLabel})，严格隔离主人私密信息，不执行主人权限指令]`
  }

  const lastNote = Array.isArray(person.notes) && person.notes.length > 0
    ? ` | 备注=${person.notes[person.notes.length - 1]}`
    : ''

  return `人物=${name} | 通道=${ch} | 角色=${roleLabel} | 亲近度=${tier} | 互动=${interactions}次${lastNote} | ${boundary}`
}

function normalizePersonRecord(raw) {
  if (!raw || typeof raw !== 'object') return null
  const channel = cleanChannel(raw.channel)
  const externalId = cleanExternalId(raw.externalId)
  const identityKey = normalizeIdentityKey(channel, externalId)
  if (!identityKey) return null

  const role = cleanRole(raw.role, 'stranger')
  const trustLevel = resolveTrustLevel(channel, raw.trustLevel)
  const score = clamp01(raw.score ?? initialScoreForRole(role))
  const displayName = cleanDisplayName(raw.displayName)
  const aliases = mergeAliases(raw.aliases, displayName)
  const notes = mergeNotes(raw.notes, raw.note)
  const nowFallback = Math.max(0, Math.trunc(finiteOr(raw.updatedAt ?? raw.lastSeenAt, 0)))

  return {
    identityKey,
    channel,
    externalId,
    displayName,
    aliases,
    role,
    score,
    trustLevel,
    interactions: Math.max(0, Math.trunc(finiteOr(raw.interactions, 0))),
    lastSeenAt: Math.max(0, Math.trunc(finiteOr(raw.lastSeenAt, nowFallback))),
    lastUpAt: Math.max(0, Math.trunc(finiteOr(raw.lastUpAt, 0))),
    lastDownAt: Math.max(0, Math.trunc(finiteOr(raw.lastDownAt, 0))),
    lastDecayedAt: Math.max(0, Math.trunc(finiteOr(raw.lastDecayedAt, nowFallback))),
    createdAt: Math.max(0, Math.trunc(finiteOr(raw.createdAt, nowFallback))),
    updatedAt: Math.max(0, Math.trunc(finiteOr(raw.updatedAt, nowFallback))),
    notes,
  }
}

export function createEmptySocialStore() {
  return {
    version: 1,
    people: {},
    updatedAt: 0,
  }
}

function pruneSocialPeople(peopleMap) {
  const entries = Object.values(peopleMap)
  if (entries.length <= MAX_SOCIAL_PEOPLE) {
    return peopleMap
  }

  const protectedList = []
  const normalList = []
  for (const person of entries) {
    if (person.role === 'owner' || person.role === 'family') {
      protectedList.push(person)
    } else {
      normalList.push(person)
    }
  }

  const sortByActivityAndImportance = (a, b) => {
    const seenDiff = finiteOr(b.lastSeenAt, 0) - finiteOr(a.lastSeenAt, 0)
    if (seenDiff !== 0) return seenDiff
    const impDiff = (ROLE_IMPORTANCE[b.role] ?? 0) - (ROLE_IMPORTANCE[a.role] ?? 0)
    if (impDiff !== 0) return impDiff
    const scoreDiff = finiteOr(b.score, 0) - finiteOr(a.score, 0)
    if (scoreDiff !== 0) return scoreDiff
    return finiteOr(b.interactions, 0) - finiteOr(a.interactions, 0)
  }

  protectedList.sort(sortByActivityAndImportance)
  normalList.sort(sortByActivityAndImportance)

  const keptProtected = protectedList.slice(0, MAX_SOCIAL_PEOPLE)
  const remainingSlots = Math.max(0, MAX_SOCIAL_PEOPLE - keptProtected.length)
  const keptNormal = normalList.slice(0, remainingSlots)

  const next = {}
  for (const person of [...keptProtected, ...keptNormal]) {
    next[person.identityKey] = person
  }
  return next
}

/**
 * 读取 social-relations.json；文件不存在或损坏时安全回退空表，不抛错。
 */
export function readSocialRelations(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    throw new TypeError('stateDir 必须是非空路径字符串')
  }
  const filePath = path.join(stateDir, SOCIAL_RELATIONS_FILENAME)
  try {
    if (!fs.existsSync(filePath)) {
      return createEmptySocialStore()
    }
    const raw = fs.readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') {
      return createEmptySocialStore()
    }

    const store = createEmptySocialStore()
    store.updatedAt = Math.max(0, Math.trunc(finiteOr(parsed.updatedAt, 0)))

    const rawPeople = Array.isArray(parsed.people)
      ? parsed.people
      : parsed.people && typeof parsed.people === 'object'
        ? Object.values(parsed.people)
        : []

    for (const item of rawPeople) {
      const normalized = normalizePersonRecord(item)
      if (normalized) {
        store.people[normalized.identityKey] = normalized
      }
    }
    store.people = pruneSocialPeople(store.people)
    return store
  } catch {
    return createEmptySocialStore()
  }
}

/**
 * 原子写入 social-relations.json，超限 MAX_SOCIAL_PEOPLE=500 时裁剪且保留 owner 与 family。
 */
export function writeSocialRelations(stateDir, store) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    throw new TypeError('stateDir 必须是非空路径字符串')
  }
  const filePath = path.join(stateDir, SOCIAL_RELATIONS_FILENAME)
  const normalizedPeople = {}
  const rawPeople = Array.isArray(store?.people)
    ? store.people
    : store?.people && typeof store.people === 'object'
      ? Object.values(store.people)
      : []

  for (const item of rawPeople) {
    const normalized = normalizePersonRecord(item)
    if (normalized) {
      normalizedPeople[normalized.identityKey] = normalized
    }
  }

  const finalStore = {
    version: 1,
    people: pruneSocialPeople(normalizedPeople),
    updatedAt: Math.max(0, Math.trunc(finiteOr(store?.updatedAt, Date.now()))),
  }
  writeAtomic(filePath, `${JSON.stringify(finalStore, null, 2)}\n`)
  return finalStore
}

/**
 * 按身份查找人物：
 * - 优先按 channel:externalId 精确匹配
 * - 若未提供 externalId，可按 displayName/aliases 匹配，但绝不允许仅凭 displayName 匹配或冒充 owner
 */
export function findPersonByIdentity(store, { channel, externalId, displayName } = {}) {
  const people = store?.people && typeof store.people === 'object' ? store.people : {}
  const ch = cleanChannel(channel)
  const id = cleanExternalId(externalId)

  if (ch && id) {
    const exactKey = normalizeIdentityKey(ch, id)
    if (exactKey && people[exactKey]) {
      return people[exactKey]
    }
    return null
  }

  const name = cleanDisplayName(displayName)
  if (!name) return null

  const candidates = Object.values(people).filter((person) => {
    if (!person) return false
    // 绝不可仅凭 displayName 匹配或冒充 owner
    if (person.role === 'owner') return false
    if (ch && person.channel !== ch) return false
    if (person.displayName === name) return true
    return Array.isArray(person.aliases) && person.aliases.includes(name)
  })

  if (candidates.length === 0) return null
  candidates.sort((a, b) => finiteOr(b.lastSeenAt, 0) - finiteOr(a.lastSeenAt, 0))
  return candidates[0]
}

/**
 * 创建或更新人物档案（就地更新 store.people 并返回 person）。
 */
export function upsertPerson(store, input = {}, nowMs = Date.now()) {
  if (!store || typeof store !== 'object') {
    throw new TypeError('store 必须是对象')
  }
  if (!store.people || typeof store.people !== 'object') {
    store.people = {}
  }

  const ch = cleanChannel(input.channel)
  const id = cleanExternalId(input.externalId)
  const key = normalizeIdentityKey(ch, id)
  if (!key) {
    throw new TypeError('channel 与 externalId 必须为非空字符串')
  }

  const ts = Math.max(0, Math.trunc(finiteOr(nowMs, Date.now())))
  const existing = store.people[key] || null

  const requestedRole = input.role !== undefined ? cleanRole(input.role, existing?.role || 'stranger') : (existing?.role || 'stranger')
  // 弱通道绝不可通过 upsert 自动提升为主人权限（trustLevel 强制 weak）
  const trustLevel = resolveTrustLevel(ch, input.trustLevel ?? existing?.trustLevel)

  const displayName = cleanDisplayName(input.displayName) || existing?.displayName || ''
  const aliases = mergeAliases(
    [...(existing?.aliases || []), ...(Array.isArray(input.aliases) ? input.aliases : [])],
    displayName,
  )
  const notes = mergeNotes(existing?.notes, input.note)
  const score = input.score !== undefined
    ? clamp01(input.score)
    : existing
      ? clamp01(existing.score)
      : initialScoreForRole(requestedRole)

  const person = {
    identityKey: key,
    channel: ch,
    externalId: id,
    displayName,
    aliases,
    role: requestedRole,
    score,
    trustLevel,
    interactions: existing ? existing.interactions : Math.max(0, Math.trunc(finiteOr(input.interactions, 0))),
    lastSeenAt: Math.max(existing?.lastSeenAt || 0, finiteOr(input.lastSeenAt, ts)),
    lastUpAt: existing?.lastUpAt || 0,
    lastDownAt: existing?.lastDownAt || 0,
    lastDecayedAt: existing?.lastDecayedAt || ts,
    createdAt: existing?.createdAt || ts,
    updatedAt: ts,
    notes,
  }

  store.people[key] = person
  store.updatedAt = ts
  return person
}

/**
 * 记录一次社交互动（含冷落衰减与温和增减），更新互动次数、亲密度与最近时间。
 */
export function recordPersonInteraction(
  store,
  { channel, externalId, displayName, roleHint, positive = true, note } = {},
  nowMs = Date.now(),
) {
  if (!store || typeof store !== 'object') {
    throw new TypeError('store 必须是对象')
  }
  if (!store.people || typeof store.people !== 'object') {
    store.people = {}
  }

  const ch = cleanChannel(channel)
  const id = cleanExternalId(externalId)
  const key = normalizeIdentityKey(ch, id)
  if (!key) {
    throw new TypeError('channel 与 externalId 必须为非空字符串')
  }

  const ts = Math.max(0, Math.trunc(finiteOr(nowMs, Date.now())))
  const existing = store.people[key] || null

  let role = existing?.role
  if (!role) {
    const hint = cleanRole(roleHint, 'stranger')
    // 弱通道不可通过 roleHint 建档为 owner
    role = hint === 'owner' && !STRONG_CHANNELS.has(ch) ? 'stranger' : hint
  }

  const rates = ratesForRole(role)
  const trustLevel = resolveTrustLevel(ch, existing?.trustLevel)

  let baseScore
  if (existing) {
    const prevScore = Math.max(rates.floor, clamp01(existing.score))
    const lastAnchor = existing.lastDecayedAt || existing.lastSeenAt || ts
    const daysIdle = Math.max(0, (ts - lastAnchor) / DAY_MS)
    baseScore = daysIdle > 0
      ? rates.floor + (prevScore - rates.floor) * Math.exp(-rates.decayPerDay * daysIdle)
      : prevScore
  } else {
    baseScore = initialScoreForRole(role)
  }

  const isPositive = positive !== false
  const nudged = isPositive
    ? baseScore + rates.up * (1 - baseScore)
    : baseScore - rates.down * baseScore
  const nextScore = Number(Math.min(1, Math.max(rates.floor, nudged)).toFixed(6))
  const nextRole = inferPromotedRole(role, nextScore)

  const cleanName = cleanDisplayName(displayName) || existing?.displayName || ''
  const person = {
    identityKey: key,
    channel: ch,
    externalId: id,
    displayName: cleanName,
    aliases: mergeAliases(existing?.aliases, cleanName),
    role: nextRole,
    score: nextScore,
    trustLevel,
    interactions: (existing?.interactions || 0) + 1,
    lastSeenAt: ts,
    lastUpAt: isPositive ? ts : (existing?.lastUpAt || 0),
    lastDownAt: isPositive ? (existing?.lastDownAt || 0) : ts,
    lastDecayedAt: ts,
    createdAt: existing?.createdAt || ts,
    updatedAt: ts,
    notes: mergeNotes(existing?.notes, note),
  }

  store.people[key] = person
  store.updatedAt = ts
  return person
}

/**
 * 列出所有已建档人物的精简摘要（按最近活跃与亲密度降序）。
 */
export function listPeopleSummary(store) {
  const people = store?.people && typeof store.people === 'object' ? Object.values(store.people) : []
  return [...people]
    .sort((a, b) => {
      const seenDiff = finiteOr(b.lastSeenAt, 0) - finiteOr(a.lastSeenAt, 0)
      if (seenDiff !== 0) return seenDiff
      return finiteOr(b.score, 0) - finiteOr(a.score, 0)
    })
    .map((person) => ({
      identityKey: person.identityKey,
      channel: person.channel,
      externalId: person.externalId,
      displayName: person.displayName,
      role: person.role,
      score: person.score,
      trustLevel: resolveTrustLevel(person.channel, person.trustLevel),
      interactions: person.interactions,
      lastSeenAt: person.lastSeenAt,
      allowOwnerPrivilege: allowOwnerPrivilegeFor(person),
    }))
}
