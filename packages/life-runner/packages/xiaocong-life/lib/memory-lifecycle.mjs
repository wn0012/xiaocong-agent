// 长期记忆防膨胀（归档 + 留墓碑清理）与低频自我整理 / 窄带宽广播（S6 + S8）。
// 严格遵守：
// 1. 绝不修改 memory.db schema（只读 PRAGMA table_info(memories) 兼容实际列名）；
// 2. 严格低频（<= 1 次/天）；
// 3. 自我整理遵守惯性四原则：低频、稀疏(<=3条且必带evidenceIds)、承重墙只读(不碰AGENTS.md)、惯性(只加权重,>=3升级稳定自述)。

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const LIFECYCLE_FILENAME = 'memory-lifecycle.json'
export const TOMBSTONES_FILENAME = 'memory-tombstones.jsonl'
export const EPISODES_ARCHIVE_FILENAME = 'episodes-archive.jsonl'
export const SELF_NOTES_FILENAME = 'self-notes.json'

export const DAY_MS = 24 * 3600_000
export const DEFAULT_ARCHIVE_AFTER_DAYS = 90
export const DEFAULT_DELETE_AFTER_DAYS = 365
export const DEFAULT_EPISODE_RETENTION_DAYS = 90
export const DEFAULT_EPISODE_KEEP_RECENT = 2000
export const DEFAULT_EPISODE_ARCHIVE_BATCH = 2000
export const DEFAULT_MAINTENANCE_INTERVAL_MS = DAY_MS
export const MAX_SELF_UPDATES_PER_RUN = 3
export const STABLE_WEIGHT_THRESHOLD = 3
export const MAX_BROADCAST_LIMIT = 3
export const LOW_IMPORTANCE_THRESHOLD = 0.7
export const PROTECTED_MEMORY_RE = /承诺|约定|答应|说好|约好|雷点|底线|禁忌|绝不|千万别|不要提|重要时刻|纪念日|生日|来历|承重|删盘|改名|过敏|低血糖|服药/

/**
 * 重要类别永不归档/永不删除：
 * 1) importance >= 0.7
 * 2) about_self = 1
 * 3) kind = 'relation'
 * 4) content / cues 命中承诺/雷点/重要时刻/承重等保护关键词
 */
export function isProtectedMemory(row) {
  if (!row || typeof row !== 'object') return false
  const imp = Number(row.importance)
  if (Number.isFinite(imp) && imp >= LOW_IMPORTANCE_THRESHOLD) return true
  if (Number(row.about_self) === 1) return true
  if (String(row.kind || '').trim().toLowerCase() === 'relation') return true
  const hay = `${row.content ?? ''} ${row.cues ?? ''}`
  return PROTECTED_MEMORY_RE.test(hay)
}

function writeAtomic(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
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

function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

function parseTimeMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim())
    if (Number.isFinite(ms)) return ms
  }
  return null
}

function makeHint(content) {
  const clean = String(content ?? '').replace(/\s+/g, ' ').trim()
  const chars = Array.from(clean)
  if (chars.length <= 24) return clean
  return `${chars.slice(0, 24).join('')}…`
}

export function readLifecycleState(stateDir) {
  const filePath = path.join(stateDir, LIFECYCLE_FILENAME)
  const parsed = readJsonSafe(filePath, {})
  return {
    version: 1,
    lastMaintenanceAt: Number.isFinite(Number(parsed.lastMaintenanceAt)) ? Number(parsed.lastMaintenanceAt) : null,
    lastStats: parsed.lastStats && typeof parsed.lastStats === 'object' ? parsed.lastStats : null,
  }
}

export function writeLifecycleState(stateDir, data) {
  const filePath = path.join(stateDir, LIFECYCLE_FILENAME)
  const payload = {
    version: 1,
    lastMaintenanceAt: Number.isFinite(Number(data?.lastMaintenanceAt)) ? Number(data.lastMaintenanceAt) : null,
    lastStats: data?.lastStats ?? null,
  }
  writeAtomic(filePath, `${JSON.stringify(payload, null, 2)}\n`)
  return payload
}

/**
 * 长期记忆防膨胀维护：
 * 1) 严格低频（<=1次/天，未到 minIntervalMs 0 开销跳过）
 * 2) 兼容 PRAGMA table_info(memories) 实际列名，绝不改 schema
 * 3) 仅操作普通低重要度旧条目（importance < 0.7），绝不删重要条目或近期条目
 * 4) 清理超期已归档条目时，先向 memory-tombstones.jsonl 追加墓碑，再安全删除
 */
export function runMemoryMaintenance({
  memoryDbPath,
  stateDir,
  now = Date.now(),
  archiveAfterDays = DEFAULT_ARCHIVE_AFTER_DAYS,
  deleteAfterDays = DEFAULT_DELETE_AFTER_DAYS,
  episodeRetentionDays = DEFAULT_EPISODE_RETENTION_DAYS,
  episodeKeepRecent = DEFAULT_EPISODE_KEEP_RECENT,
  episodeArchiveBatch = DEFAULT_EPISODE_ARCHIVE_BATCH,
  minIntervalMs = DEFAULT_MAINTENANCE_INTERVAL_MS,
} = {}) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    throw new TypeError('stateDir 必须是非空路径字符串')
  }
  const nowMs = Number(now)
  if (!Number.isFinite(nowMs)) {
    throw new TypeError(`now 必须是有限毫秒时间戳，收到 ${String(now)}`)
  }

  const lifecycle = readLifecycleState(stateDir)
  if (
    lifecycle.lastMaintenanceAt !== null &&
    minIntervalMs > 0 &&
    nowMs - lifecycle.lastMaintenanceAt < minIntervalMs
  ) {
    return {
      ok: true,
      skipped: true,
      reason: 'cooldown',
      lastMaintenanceAt: lifecycle.lastMaintenanceAt,
      archivedCount: 0,
      deletedCount: 0,
      episodesArchivedCount: 0,
    }
  }

  if (typeof memoryDbPath !== 'string' || !memoryDbPath.trim() || !fs.existsSync(memoryDbPath.trim())) {
    return {
      ok: true,
      skipped: true,
      reason: 'db_missing',
      archivedCount: 0,
      deletedCount: 0,
      episodesArchivedCount: 0,
    }
  }

  const dbPath = memoryDbPath.trim()
  const archiveCutoffMs = nowMs - Math.max(1, Number(archiveAfterDays)) * DAY_MS
  const deleteCutoffMs = nowMs - Math.max(1, Number(deleteAfterDays)) * DAY_MS
  const nowIso = new Date(nowMs).toISOString()

  let db
  try {
    db = new DatabaseSync(dbPath)
  } catch (err) {
    return {
      ok: false,
      skipped: true,
      reason: 'db_open_failed',
      error: String(err?.message ?? err),
      archivedCount: 0,
      deletedCount: 0,
    }
  }

  let archivedCount = 0
  let deletedCount = 0
  let episodesArchivedCount = 0

  try {
    const colRows = db.prepare('PRAGMA table_info(memories)').all()
    if (!Array.isArray(colRows) || colRows.length === 0) {
      return { ok: true, skipped: true, reason: 'memories_table_missing', archivedCount: 0, deletedCount: 0, episodesArchivedCount: 0 }
    }
    const cols = new Set(colRows.map((c) => c.name))
    const required = ['id', 'status', 'importance', 'created_at']
    if (required.some((c) => !cols.has(c))) {
      return { ok: true, skipped: true, reason: 'memories_columns_missing', archivedCount: 0, deletedCount: 0, episodesArchivedCount: 0 }
    }

    const selectCols = ['id', 'status', 'importance', 'created_at']
    for (const optCol of ['subject', 'kind', 'content', 'about_self', 'cues', 'updated_at', 'trashed_at', 'trash_reason', 'last_access']) {
      if (cols.has(optCol)) selectCols.push(optCol)
    }

    const candidates = db
      .prepare(`SELECT ${selectCols.join(', ')} FROM memories WHERE importance < ?`)
      .all(LOW_IMPORTANCE_THRESHOLD)

    const toArchive = []
    const toDelete = []
    let protectedSkippedCount = 0

    for (const row of candidates) {
      const imp = Number(row.importance)
      if (!Number.isFinite(imp) || imp >= LOW_IMPORTANCE_THRESHOLD) continue
      if (isProtectedMemory(row)) {
        protectedSkippedCount += 1
        continue
      }

      if (row.status === 'active') {
        const refMs =
          parseTimeMs(row.last_access) ??
          parseTimeMs(row.updated_at) ??
          parseTimeMs(row.created_at)
        if (refMs !== null && refMs <= archiveCutoffMs) {
          toArchive.push(row)
        }
      } else if (row.status === 'archived') {
        const archivedRefMs =
          parseTimeMs(row.trashed_at) ??
          parseTimeMs(row.updated_at) ??
          parseTimeMs(row.created_at)
        if (archivedRefMs !== null && archivedRefMs <= deleteCutoffMs) {
          toDelete.push(row)
        }
      }
    }

    if (toArchive.length > 0) {
      const setParts = ["status = 'archived'"]
      if (cols.has('trashed_at')) setParts.push('trashed_at = COALESCE(trashed_at, ?)')
      if (cols.has('trash_reason')) setParts.push("trash_reason = COALESCE(trash_reason, 'lifecycle_archived')")
      if (cols.has('updated_at')) setParts.push('updated_at = ?')
      const updateSql = `UPDATE memories SET ${setParts.join(', ')} WHERE id = ? AND status = 'active' AND importance < ?`
      const stmt = db.prepare(updateSql)

      db.exec('BEGIN IMMEDIATE')
      try {
        for (const row of toArchive) {
          const params = []
          if (cols.has('trashed_at')) params.push(nowIso)
          if (cols.has('updated_at')) params.push(nowIso)
          params.push(row.id, LOW_IMPORTANCE_THRESHOLD)
          const info = stmt.run(...params)
          archivedCount += Number(info?.changes ?? 0)
        }
        db.exec('COMMIT')
      } catch (err) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // ignore
        }
        throw err
      }
    }

    if (toDelete.length > 0) {
      // 铁律：先写墓碑记录到 stateDir/memory-tombstones.jsonl，再安全删除
      const tombstonePath = path.join(stateDir, TOMBSTONES_FILENAME)
      fs.mkdirSync(stateDir, { recursive: true })
      const lines = toDelete.map((row) =>
        JSON.stringify({
          id: Number(row.id),
          subject: row.subject ?? null,
          kind: row.kind ?? null,
          archivedAt: row.trashed_at ?? row.updated_at ?? row.created_at ?? null,
          deletedAt: nowIso,
          hint: makeHint(row.content ?? ''),
        }),
      )
      fs.appendFileSync(tombstonePath, `${lines.join('\n')}\n`, 'utf8')

      const delStmt = db.prepare("DELETE FROM memories WHERE id = ? AND status = 'archived' AND importance < ?")
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const row of toDelete) {
          const info = delStmt.run(row.id, LOW_IMPORTANCE_THRESHOLD)
          deletedCount += Number(info?.changes ?? 0)
        }
        db.exec('COMMIT')
      } catch (err) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // ignore
        }
        throw err
      }
    }

    // episodes 滚动归档：仅当超出 keepRecent 且时间早于 retentionDays 时，先写 jsonl 留档再删除
    const epColRows = db.prepare('PRAGMA table_info(episodes)').all()
    if (Array.isArray(epColRows) && epColRows.length > 0) {
      const epCols = new Set(epColRows.map((c) => c.name))
      const hasTimeCol = epCols.has('ts') || epCols.has('created_at')
      if (epCols.has('id') && hasTimeCol) {
        const keepRecent = Math.max(0, Math.trunc(Number(episodeKeepRecent) || 0))
        const batchLimit = Math.max(1, Math.trunc(Number(episodeArchiveBatch) || DEFAULT_EPISODE_ARCHIVE_BATCH))
        const epCutoffMs = nowMs - Math.max(1, Number(episodeRetentionDays)) * DAY_MS
        const totalRow = db.prepare('SELECT COUNT(*) AS c FROM episodes').get()
        const totalEpisodes = Number(totalRow?.c ?? 0)
        if (totalEpisodes > keepRecent) {
          let keepMinId = Number.MAX_SAFE_INTEGER
          if (keepRecent > 0) {
            const boundary = db
              .prepare('SELECT id FROM episodes ORDER BY id DESC LIMIT 1 OFFSET ?')
              .get(keepRecent - 1)
            if (boundary && Number.isFinite(Number(boundary.id))) {
              keepMinId = Number(boundary.id)
            }
          }
          const epSelect = ['id']
          for (const c of ['ts', 'session_id', 'route', 'actor', 'text', 'affect_v', 'affect_a', 'affect_d', 'created_at']) {
            if (epCols.has(c)) epSelect.push(c)
          }
          const candidatesEp = db
            .prepare(`SELECT ${epSelect.join(', ')} FROM episodes WHERE id < ? ORDER BY id ASC LIMIT ?`)
            .all(keepMinId, batchLimit)
          const toArchiveEp = []
          for (const epRow of candidatesEp) {
            const refMs = parseTimeMs(epRow.ts) ?? parseTimeMs(epRow.created_at)
            if (refMs !== null && refMs <= epCutoffMs) {
              toArchiveEp.push(epRow)
            }
          }
          if (toArchiveEp.length > 0) {
            const epArchivePath = path.join(stateDir, EPISODES_ARCHIVE_FILENAME)
            fs.mkdirSync(stateDir, { recursive: true })
            const epLines = toArchiveEp.map((r) => JSON.stringify({ ...r, archivedAt: nowIso }))
            fs.appendFileSync(epArchivePath, `${epLines.join('\n')}\n`, 'utf8')

            const delEpStmt = db.prepare('DELETE FROM episodes WHERE id = ?')
            db.exec('BEGIN IMMEDIATE')
            try {
              for (const r of toArchiveEp) {
                const info = delEpStmt.run(r.id)
                episodesArchivedCount += Number(info?.changes ?? 0)
              }
              db.exec('COMMIT')
            } catch (err) {
              try {
                db.exec('ROLLBACK')
              } catch {
                // ignore
              }
              throw err
            }
          }
        }
      }
    }

    writeLifecycleState(stateDir, {
      lastMaintenanceAt: nowMs,
      lastStats: { archivedCount, deletedCount, episodesArchivedCount, protectedSkippedCount, at: nowIso },
    })

    return {
      ok: true,
      skipped: false,
      archivedCount,
      deletedCount,
      episodesArchivedCount,
      protectedSkippedCount,
      lastMaintenanceAt: nowMs,
    }
  } finally {
    db.close()
  }
}

export function createEmptySelfNotes() {
  return {
    version: 1,
    lastConsolidatedAt: null,
    notes: [],
  }
}

function normalizeEvidenceIds(raw) {
  if (!Array.isArray(raw)) return []
  return Array.from(
    new Set(raw.map((id) => (typeof id === 'string' || typeof id === 'number' ? String(id).trim() : '')).filter(Boolean)),
  )
}

function normalizeSelfNote(raw) {
  if (!raw || typeof raw !== 'object') return null
  const text = typeof raw.text === 'string' ? raw.text.trim() : ''
  const key = typeof raw.key === 'string' ? raw.key.trim() : ''
  const evidenceIds = normalizeEvidenceIds(raw.evidenceIds)
  if (!text || !key || evidenceIds.length === 0) return null

  const weight = Number.isFinite(Number(raw.weight)) ? Math.max(1, Math.trunc(Number(raw.weight))) : 1
  return {
    id: typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : `sn_${crypto.createHash('sha256').update(key).digest('hex').slice(0, 8)}`,
    key,
    text,
    tags: Array.isArray(raw.tags) ? raw.tags.map((t) => String(t).trim()).filter(Boolean) : [],
    weight,
    stable: weight >= STABLE_WEIGHT_THRESHOLD,
    evidenceIds,
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : null,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : null,
  }
}

export function readSelfNotes(stateDir) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    return createEmptySelfNotes()
  }
  const filePath = path.join(stateDir, SELF_NOTES_FILENAME)
  const parsed = readJsonSafe(filePath, null)
  if (!parsed) return createEmptySelfNotes()
  const notes = Array.isArray(parsed.notes) ? parsed.notes.map(normalizeSelfNote).filter(Boolean) : []
  return {
    version: 1,
    lastConsolidatedAt: Number.isFinite(Number(parsed.lastConsolidatedAt)) ? Number(parsed.lastConsolidatedAt) : null,
    notes,
  }
}

export function writeSelfNotes(stateDir, store) {
  const filePath = path.join(stateDir, SELF_NOTES_FILENAME)
  const normalized = {
    version: 1,
    lastConsolidatedAt: Number.isFinite(Number(store?.lastConsolidatedAt)) ? Number(store.lastConsolidatedAt) : null,
    notes: Array.isArray(store?.notes) ? store.notes.map(normalizeSelfNote).filter(Boolean) : [],
  }
  writeAtomic(filePath, `${JSON.stringify(normalized, null, 2)}\n`)
  return normalized
}

function buildCandidatesFromInputs(recentActions = [], interests = {}) {
  const candidates = []
  const seenKeys = new Set()

  const scores = interests && typeof interests.scores === 'object' ? interests.scores : {}
  const sortedInterests = Object.entries(scores)
    .filter(([key, val]) => key && val && Number(val.score) > 0.1 && Number(val.count) >= 1)
    .sort((a, b) => Number(b[1].score) - Number(a[1].score))

  for (const [key, val] of sortedInterests) {
    const cleanKey = `interest:${key.trim()}`
    if (seenKeys.has(cleanKey)) continue
    seenKeys.add(cleanKey)
    const evId = `interest:${key.trim()}@${val.updatedAt ?? val.count}`
    candidates.push({
      key: cleanKey,
      text: `独处时常会惦记着「${key.trim()}」，做起来心里比较踏实`,
      tags: ['独处', key.trim()],
      evidenceIds: [evId],
    })
  }

  const actions = Array.isArray(recentActions) ? [...recentActions].reverse() : []
  for (const item of actions) {
    if (!item || typeof item !== 'object') continue
    const act = typeof item.action === 'string' ? item.action.trim() : ''
    if (act !== 'journal' && act !== 'wish') continue
    const title = typeof item.title === 'string' ? item.title.trim() : ''
    if (!title) continue
    const cleanKey = `solo:${act}:${title}`
    if (seenKeys.has(cleanKey)) continue
    seenKeys.add(cleanKey)
    const evId = item.id ? String(item.id) : `action:${act}:${item.at ?? title}`
    candidates.push({
      key: cleanKey,
      text: act === 'wish' ? `心里一直留着一个念想：${title}` : `最近独处时写下过关于「${title}」的随想`,
      tags: ['独处', act, title],
      evidenceIds: [evId],
    })
  }

  return candidates
}

/**
 * 低频自我整理（落盘 stateDir/self-notes.json）：
 * - 低频：<= 1 次/天
 * - 稀疏：每次最多更新 <= 3 条，且必须带 evidenceIds
 * - 承重墙只读：绝不碰 AGENTS.md
 * - 惯性：只加权重（weight += 1），weight >= 3 才升级为稳定自述（stable: true）
 */
function syncStableNotesToMemories({ memoryDbPath, notes = [], nowIso }) {
  if (typeof memoryDbPath !== 'string' || !memoryDbPath.trim() || !fs.existsSync(memoryDbPath.trim())) {
    return 0
  }
  const stableNotes = Array.isArray(notes) ? notes.filter((n) => n && n.stable === true && n.text) : []
  if (stableNotes.length === 0) return 0

  let db
  let synced = 0
  try {
    db = new DatabaseSync(memoryDbPath.trim())
    const colRows = db.prepare('PRAGMA table_info(memories)').all()
    const cols = new Set(Array.isArray(colRows) ? colRows.map((c) => c.name) : [])
    const req = ['subject', 'content', 'kind', 'sensitivity', 'importance', 'about_self', 'status', 'norm_key', 'source', 'created_at', 'updated_at']
    if (req.some((c) => !cols.has(c))) return 0

    const insertCols = [...req]
    if (cols.has('basis')) insertCols.push('basis')
    if (cols.has('subject_key')) insertCols.push('subject_key')
    if (cols.has('evidence_episode_ids')) insertCols.push('evidence_episode_ids')
    const sql = `INSERT OR IGNORE INTO memories (${insertCols.join(', ')}) VALUES (${insertCols.map(() => '?').join(', ')})`
    const stmt = db.prepare(sql)

    db.exec('BEGIN IMMEDIATE')
    try {
      for (const note of stableNotes) {
        const cleanText = String(note.text).trim()
        const normKey = `小丛\u001f${cleanText}`
        const params = ['小丛', cleanText, 'other', 'private', 0.75, 1, 'active', normKey, 'cli', nowIso, nowIso]
        if (cols.has('basis')) params.push('original')
        if (cols.has('subject_key')) params.push('小丛')
        if (cols.has('evidence_episode_ids')) {
          params.push(JSON.stringify(Array.isArray(note.evidenceIds) ? note.evidenceIds : []))
        }
        const info = stmt.run(...params)
        synced += Number(info?.changes ?? 0)
      }
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // ignore
      }
      throw err
    }
    return synced
  } catch {
    return 0
  } finally {
    try {
      db?.close()
    } catch {
      // ignore
    }
  }
}

export function consolidateSelfNotes({
  stateDir,
  recentActions = [],
  interests = {},
  memoryDbPath = '',
  now = Date.now(),
  minIntervalMs = DAY_MS,
} = {}) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    throw new TypeError('stateDir 必须是非空路径字符串')
  }
  const nowMs = Number(now)
  if (!Number.isFinite(nowMs)) {
    throw new TypeError(`now 必须是有限毫秒时间戳，收到 ${String(now)}`)
  }

  const store = readSelfNotes(stateDir)
  if (
    store.lastConsolidatedAt !== null &&
    minIntervalMs > 0 &&
    nowMs - store.lastConsolidatedAt < minIntervalMs
  ) {
    return {
      ok: true,
      skipped: true,
      reason: 'cooldown',
      updatedCount: 0,
      store,
    }
  }

  const candidates = buildCandidatesFromInputs(recentActions, interests)
  const selected = candidates.filter((c) => c.evidenceIds.length > 0).slice(0, MAX_SELF_UPDATES_PER_RUN)

  let updatedCount = 0
  const byKey = new Map(store.notes.map((n) => [n.key, n]))

  for (const cand of selected) {
    const existing = byKey.get(cand.key)
    if (existing) {
      existing.weight += 1
      existing.stable = existing.weight >= STABLE_WEIGHT_THRESHOLD
      existing.evidenceIds = normalizeEvidenceIds([...existing.evidenceIds, ...cand.evidenceIds])
      existing.updatedAt = nowMs
      updatedCount += 1
    } else {
      const created = normalizeSelfNote({
        key: cand.key,
        text: cand.text,
        tags: cand.tags,
        weight: 1,
        evidenceIds: cand.evidenceIds,
        createdAt: nowMs,
        updatedAt: nowMs,
      })
      if (created) {
        store.notes.push(created)
        byKey.set(created.key, created)
        updatedCount += 1
      }
    }
  }

  store.lastConsolidatedAt = nowMs
  const saved = writeSelfNotes(stateDir, store)
  const syncedAboutSelfCount = syncStableNotesToMemories({
    memoryDbPath,
    notes: saved.notes,
    nowIso: new Date(nowMs).toISOString(),
  })

  return {
    ok: true,
    skipped: false,
    updatedCount,
    syncedAboutSelfCount,
    store: saved,
  }
}

/**
 * 窄带宽广播筛选：结合话题/情绪从 selfNotes 中筛出 <= 3 条带 evidenceIds 的高分自述。
 */
export function selectSelfBroadcast(selfNotes, { topic = '', moodBand = 'calm' } = {}, limit = MAX_BROADCAST_LIMIT) {
  const maxItems = Math.max(0, Math.min(MAX_BROADCAST_LIMIT, Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : MAX_BROADCAST_LIMIT))
  if (maxItems === 0) return []

  const rawList = Array.isArray(selfNotes) ? selfNotes : Array.isArray(selfNotes?.notes) ? selfNotes.notes : []
  const validNotes = rawList.map(normalizeSelfNote).filter(Boolean)
  if (validNotes.length === 0) return []

  const cleanTopic = typeof topic === 'string' ? topic.trim().toLowerCase() : ''
  const isLowMood = moodBand === 'low' || moodBand === 'bad' || moodBand === 'bottom'

  const scored = validNotes.map((note) => {
    let score = note.weight * 10 + (note.stable ? 25 : 0)
    if (cleanTopic) {
      const hay = `${note.key} ${note.text} ${note.tags.join(' ')}`.toLowerCase()
      const tokens = cleanTopic.split(/[\s,，。！？!?:：;；]+/).filter((t) => t.length >= 2)
      if (hay.includes(cleanTopic)) {
        score += 40
      } else {
        for (const tok of tokens) {
          if (hay.includes(tok)) score += 20
        }
      }
    }
    if (isLowMood && (note.text.includes('踏实') || note.text.includes('安静') || note.tags.includes('wish'))) {
      score += 5
    }
    return { note, score }
  })

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (b.note.weight !== a.note.weight) return b.note.weight - a.note.weight
    return (b.note.updatedAt ?? 0) - (a.note.updatedAt ?? 0)
  })

  return scored.slice(0, maxItems).map(({ note }) => ({
    id: note.id,
    key: note.key,
    text: note.text,
    weight: note.weight,
    stable: note.stable,
    evidenceIds: note.evidenceIds,
  }))
}
