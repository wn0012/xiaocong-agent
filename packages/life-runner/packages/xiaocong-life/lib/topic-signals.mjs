// 话题信号只读聚合（Stage 2）：
// 纯本地只读信号聚合，零模型调用，零 PAD/fatigue/energy/sleepDebt 原始状态数值，绝不修改 memory.db schema。

import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

import { readInterests } from './autonomy.mjs'
import {
  VISIBILITY_OWNER_PRIVATE,
  VISIBILITY_PUBLIC,
  isThoughtVisibleInScope,
  normalizeVisibility,
  readThoughts,
} from './thoughts.mjs'

const GROUP_SCOPE_RE = /^group:(\d{3,20})$/
const IGNORED_INTERESTS = new Set(['nothing', 'rest', 'sleep', 'idle', 'wake'])
const ALLOWED_PUBLIC_SUBJECT_TYPES = new Set([
  'topic',
  'work',
  'thing',
  'place',
  'pet',
  'org',
  'virtual',
])

function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  if (n < min) return min
  if (n > max) return max
  return n
}

function parseTimeMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim())
    if (Number.isFinite(ms)) return ms
  }
  return 0
}

function parseAliases(rawAliases) {
  if (Array.isArray(rawAliases)) {
    return Array.from(
      new Set(
        rawAliases
          .map((item) => (typeof item === 'string' ? item.trim() : ''))
          .filter(Boolean),
      ),
    )
  }
  if (typeof rawAliases === 'string' && rawAliases.trim()) {
    try {
      const parsed = JSON.parse(rawAliases)
      if (Array.isArray(parsed)) {
        return Array.from(
          new Set(
            parsed
              .map((item) => (typeof item === 'string' ? item.trim() : ''))
              .filter(Boolean),
          ),
        )
      }
    } catch {
      return []
    }
  }
  return []
}

function addToken(set, value) {
  if (typeof value !== 'string') return
  const trimmed = value.trim()
  if (!trimmed) return
  set.add(trimmed)
  set.add(trimmed.toLowerCase())
}

function hasToken(set, ...values) {
  for (const val of values) {
    if (typeof val !== 'string') continue
    const trimmed = val.trim()
    if (!trimmed) continue
    if (set.has(trimmed) || set.has(trimmed.toLowerCase())) {
      return true
    }
  }
  return false
}

/**
 * 归一化请求 scope：仅接受 'owner_private'、'public' 或 /^group:\d{3,20}$/，
 * 非法或空值一律回退 'public'。
 */
export function normalizeScope(rawScope) {
  if (typeof rawScope !== 'string') return VISIBILITY_PUBLIC
  const trimmed = rawScope.trim()
  if (trimmed === VISIBILITY_PUBLIC || trimmed === VISIBILITY_OWNER_PRIVATE) {
    return trimmed
  }
  if (GROUP_SCOPE_RE.test(trimmed)) {
    return trimmed
  }
  return VISIBILITY_PUBLIC
}

/**
 * 从 memory.db 只读读取可公开讨论的非人名主题（绝不修改 schema）。
 * 严密隐私过滤：只要某个主体拥有至少一条 active + private 记忆，整个主体一律排除。
 */
export function isSubjectVisibleInScope(visibility, groupId = null) {
  const vis = typeof visibility === 'string' ? visibility.trim() : ''
  if (vis === VISIBILITY_PUBLIC) return true
  const gm = vis.match(GROUP_SCOPE_RE)
  if (gm) {
    return Boolean(groupId && String(groupId).trim() === gm[1])
  }
  return false
}

export function readPublicTopicSubjects({ memoryDbPath, groupId = null, limit = 15 } = {}) {
  const maxItems = Math.max(0, Math.min(100, Math.trunc(Number(limit) || 15)))
  if (maxItems <= 0) return []
  if (typeof memoryDbPath !== 'string' || !memoryDbPath.trim()) return []

  const dbPath = memoryDbPath.trim()
  if (!fs.existsSync(dbPath)) return []

  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch {
    return []
  }

  try {
    const memColRows = db.prepare('PRAGMA table_info(memories)').all()
    if (!Array.isArray(memColRows) || memColRows.length === 0) return []
    const memCols = new Set(memColRows.map((c) => c.name))
    if (!memCols.has('subject') || !memCols.has('status') || !memCols.has('sensitivity')) {
      return []
    }

    const hasSubjectKey = memCols.has('subject_key')
    const hasAboutSelf = memCols.has('about_self')
    const hasImportance = memCols.has('importance')
    const hasUpdatedAt = memCols.has('updated_at')
    const hasCreatedAt = memCols.has('created_at')

    const subColRows = db.prepare('PRAGMA table_info(subjects)').all()
    const subCols = new Set(Array.isArray(subColRows) ? subColRows.map((c) => c.name) : [])
    const hasSubjectsTable = subCols.has('key') && subCols.has('type')

    // 1. 收集所有包含至少一条 active + private 记忆的主体标识
    const privateTokens = new Set()
    const privateSelect = hasSubjectKey ? 'subject, subject_key' : 'subject'
    const privateRows = db
      .prepare(`SELECT ${privateSelect} FROM memories WHERE status = 'active' AND sensitivity = 'private'`)
      .all()
    for (const row of privateRows) {
      addToken(privateTokens, row?.subject)
      if (hasSubjectKey) addToken(privateTokens, row?.subject_key)
    }

    // 读取 subjects 档案表（若存在）
    const subjectByKey = new Map()
    const subjectByName = new Map()
    const hasSubVis = subCols.has('visibility')
    if (hasSubjectsTable) {
      const subSelectCols = [
        'key',
        subCols.has('name') ? 'name' : 'key AS name',
        'type',
        subCols.has('aliases') ? 'aliases' : 'NULL AS aliases',
        subCols.has('last_seen') ? 'last_seen' : 'NULL AS last_seen',
        subCols.has('memory_count') ? 'memory_count' : '0 AS memory_count',
        ...(hasSubVis ? ['visibility'] : []),
      ]
      const subRows = db.prepare(`SELECT ${subSelectCols.join(', ')} FROM subjects`).all()
      for (const s of subRows) {
        const key = typeof s?.key === 'string' ? s.key.trim() : ''
        const name = typeof s?.name === 'string' ? s.name.trim() : ''
        if (!key) continue
        const info = {
          key,
          name: name || key,
          type: typeof s?.type === 'string' ? s.type.trim().toLowerCase() : '',
          aliases: parseAliases(s?.aliases),
          lastSeenMs: parseTimeMs(s?.last_seen),
          memoryCount: Number.isFinite(Number(s?.memory_count)) ? Math.max(0, Math.trunc(Number(s.memory_count))) : 0,
          visibility: hasSubVis ? (typeof s?.visibility === 'string' && s.visibility.trim() ? s.visibility.trim() : 'private') : VISIBILITY_PUBLIC,
        }
        subjectByKey.set(key.toLowerCase(), info)
        if (name) {
          subjectByName.set(name.toLowerCase(), info)
        }
        // 若主体名或 key 已出现在 private 集合，双向拉黑
        if (hasToken(privateTokens, key, name)) {
          addToken(privateTokens, key)
          addToken(privateTokens, name)
        }
      }
    }

    // 2. 仅聚合 active + public 的记忆，严格排除 privateSubjects 与 person
    const publicSelectCols = [
      'subject',
      hasSubjectKey ? 'subject_key' : 'NULL AS subject_key',
      hasAboutSelf ? 'about_self' : '0 AS about_self',
      hasImportance ? 'importance' : '0.5 AS importance',
      hasUpdatedAt ? 'updated_at' : 'NULL AS updated_at',
      hasCreatedAt ? 'created_at' : 'NULL AS created_at',
    ]
    const publicRows = db
      .prepare(`SELECT ${publicSelectCols.join(', ')} FROM memories WHERE status = 'active' AND sensitivity = 'public'`)
      .all()

    const aggregated = new Map()
    for (const row of publicRows) {
      const rawSubject = typeof row?.subject === 'string' ? row.subject.trim() : ''
      const rawSubjectKey = typeof row?.subject_key === 'string' ? row.subject_key.trim() : ''
      if (!rawSubject && !rawSubjectKey) continue

      if (hasToken(privateTokens, rawSubject, rawSubjectKey)) {
        continue
      }

      const subjectInfo =
        (rawSubjectKey && subjectByKey.get(rawSubjectKey.toLowerCase())) ||
        (rawSubject && subjectByKey.get(rawSubject.toLowerCase())) ||
        (rawSubject && subjectByName.get(rawSubject.toLowerCase())) ||
        null

      if (subjectInfo) {
        if (hasToken(privateTokens, subjectInfo.key, subjectInfo.name)) {
          continue
        }
        if (subjectInfo.type === 'person' || !ALLOWED_PUBLIC_SUBJECT_TYPES.has(subjectInfo.type)) {
          continue
        }
        if (hasSubVis && !isSubjectVisibleInScope(subjectInfo.visibility, groupId)) {
          continue
        }
      } else if (hasAboutSelf && Number(row?.about_self) !== 0) {
        continue
      }

      const canonicalKey = subjectInfo?.key || rawSubjectKey || rawSubject
      const groupKey = canonicalKey.toLowerCase()
      const displayText = subjectInfo?.name || rawSubject || canonicalKey
      const importance = clamp(row?.importance ?? 0.5, 0, 1)
      const rowTimeMs = Math.max(
        parseTimeMs(row?.updated_at),
        parseTimeMs(row?.created_at),
        subjectInfo?.lastSeenMs || 0,
      )

      const existing = aggregated.get(groupKey)
      if (!existing) {
        aggregated.set(groupKey, {
          key: canonicalKey,
          text: displayText,
          aliases: subjectInfo?.aliases || [],
          visibility: subjectInfo?.visibility || VISIBILITY_PUBLIC,
          publicCount: 1,
          subjectMemoryCount: subjectInfo?.memoryCount || 0,
          maxImportance: importance,
          importanceSum: importance,
          latestAtMs: rowTimeMs,
        })
      } else {
        existing.publicCount += 1
        existing.maxImportance = Math.max(existing.maxImportance, importance)
        existing.importanceSum += importance
        existing.latestAtMs = Math.max(existing.latestAtMs, rowTimeMs)
      }
    }

    const candidates = Array.from(aggregated.values()).map((item) => {
      const effectiveCount = Math.max(item.publicCount, item.subjectMemoryCount)
      const avgImportance = item.importanceSum / Math.max(1, item.publicCount)
      const countScore = Math.min(1, effectiveCount / 8)
      const weight = Number(
        clamp(item.maxImportance * 0.55 + avgImportance * 0.15 + countScore * 0.3, 0.05, 1).toFixed(4),
      )
      return {
        key: item.key,
        text: item.text,
        aliases: item.aliases,
        weight,
        kind: 'subject',
        visibility: item.visibility || VISIBILITY_PUBLIC,
        _latestAtMs: item.latestAtMs,
        _effectiveCount: effectiveCount,
        _maxImportance: item.maxImportance,
      }
    })

    candidates.sort((a, b) => {
      if (b._latestAtMs !== a._latestAtMs) return b._latestAtMs - a._latestAtMs
      if (b._effectiveCount !== a._effectiveCount) return b._effectiveCount - a._effectiveCount
      if (b._maxImportance !== a._maxImportance) return b._maxImportance - a._maxImportance
      return a.key.localeCompare(b.key)
    })

    return candidates.slice(0, maxItems).map(({ _latestAtMs, _effectiveCount, _maxImportance, ...pub }) => pub)
  } catch {
    return []
  } finally {
    try {
      db.close()
    } catch {
      // ignore close error
    }
  }
}

/**
 * 聚合当前兴趣、可见域过滤后的活跃念头与公开非人名记忆主体，输出扁平话题信号。
 */
export function buildTopicSignals({
  stateDir,
  memoryDbPath = '',
  scope = VISIBILITY_PUBLIC,
  now = Date.now(),
  minInterestScore = 0.52,
  maxSubjects = 15,
} = {}) {
  const normalizedScope = normalizeScope(scope)
  const generatedAt = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const minScore = Number.isFinite(Number(minInterestScore)) ? Number(minInterestScore) : 0.52

  // 1. 兴趣信号
  const rawScores = readInterests(stateDir)?.scores || {}
  const interests = []
  for (const [name, entry] of Object.entries(rawScores)) {
    const cleanName = typeof name === 'string' ? name.trim() : ''
    if (!cleanName || IGNORED_INTERESTS.has(cleanName.toLowerCase())) continue
    const score = Number(entry?.score)
    if (!Number.isFinite(score) || score < minScore) continue
    const count = Number.isFinite(Number(entry?.count)) ? Math.max(0, Math.trunc(Number(entry.count))) : 0
    interests.push({
      text: cleanName,
      weight: Number(clamp(score, 0, 1).toFixed(4)),
      count,
      kind: 'interest',
      visibility: VISIBILITY_PUBLIC,
    })
  }
  interests.sort((a, b) => {
    if (b.weight !== a.weight) return b.weight - a.weight
    if (b.count !== a.count) return b.count - a.count
    return a.text.localeCompare(b.text)
  })

  // 2. 念头信号（严格按可见域过滤）
  const activeThoughts = readThoughts(stateDir)?.active || []
  const thoughts = activeThoughts
    .filter((t) => isThoughtVisibleInScope(t, normalizedScope))
    .sort((a, b) => {
      if (Boolean(b.wantsToSpeak) !== Boolean(a.wantsToSpeak)) {
        return Number(Boolean(b.wantsToSpeak)) - Number(Boolean(a.wantsToSpeak))
      }
      if (Number(b.strength ?? 0) !== Number(a.strength ?? 0)) {
        return Number(b.strength ?? 0) - Number(a.strength ?? 0)
      }
      return Number(a.bornAt ?? 0) - Number(b.bornAt ?? 0)
    })
    .map((t) => ({
      id: t.id,
      text: t.content,
      weight: Number(clamp(t.strength ?? 0, 0, 1).toFixed(4)),
      wantsToSpeak: Boolean(t.wantsToSpeak),
      kind: 'thought',
      visibility: normalizeVisibility(t.visibility, t.source),
    }))

  // 3. 公开非人名记忆主体
  const groupId = normalizedScope.startsWith('group:') ? normalizedScope.slice('group:'.length) : null
  const subjects = readPublicTopicSubjects({
    memoryDbPath,
    groupId,
    limit: maxSubjects,
  })

  // 4. 合并扁平 signals
  const signals = [...thoughts, ...interests, ...subjects].sort((a, b) => {
    if (Number(b.weight ?? 0) !== Number(a.weight ?? 0)) {
      return Number(b.weight ?? 0) - Number(a.weight ?? 0)
    }
    return String(a.text ?? '').localeCompare(String(b.text ?? ''))
  })

  return {
    ok: true,
    scope: normalizedScope,
    generatedAt,
    interests,
    thoughts,
    subjects,
    signals,
  }
}
