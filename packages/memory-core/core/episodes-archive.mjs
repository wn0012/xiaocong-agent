import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const ARCHIVE_DEFAULTS = Object.freeze({
  retentionDays: 180,
  minKeepRows: 5000,
  minKeepPerRoute: 50,
  batchSize: 2000,
  requireDigestCovered: false,
})

const COLD_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS episodes (
  id          INTEGER PRIMARY KEY,
  ts          TEXT NOT NULL,
  session_id  TEXT,
  route       TEXT NOT NULL,
  actor       TEXT NOT NULL,
  text        TEXT NOT NULL,
  msg_id      TEXT,
  refs        TEXT,
  affect_v    REAL,
  affect_a    REAL,
  affect_d    REAL,
  tags        TEXT,
  created_at  TEXT NOT NULL,
  archived_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_cold_episodes_route_ts ON episodes(route, ts);
CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(
  text,
  content='episodes',
  content_rowid='id',
  tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS episodes_ai AFTER INSERT ON episodes BEGIN
  INSERT INTO episodes_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS episodes_ad AFTER DELETE ON episodes BEGIN
  INSERT INTO episodes_fts(episodes_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER IF NOT EXISTS episodes_au AFTER UPDATE ON episodes BEGIN
  INSERT INTO episodes_fts(episodes_fts, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO episodes_fts(rowid, text) VALUES (new.id, new.text);
END;
`

function yearOfIso(ts) {
  const m = /^(\d{4})/.exec(String(ts ?? ''))
  return m ? m[1] : String(new Date().getUTCFullYear())
}

function appendAudit(auditLogPath, entry) {
  if (!auditLogPath) return
  try {
    fs.mkdirSync(path.dirname(auditLogPath), { recursive: true })
    fs.appendFileSync(auditLogPath, JSON.stringify(entry) + '\n', 'utf8')
  } catch {}
}

export function rolloverEpisodes({
  dbPath,
  archiveDir,
  retentionDays = ARCHIVE_DEFAULTS.retentionDays,
  minKeepRows = ARCHIVE_DEFAULTS.minKeepRows,
  minKeepPerRoute = ARCHIVE_DEFAULTS.minKeepPerRoute,
  batchSize = ARCHIVE_DEFAULTS.batchSize,
  requireDigestCovered = ARCHIVE_DEFAULTS.requireDigestCovered,
  dryRun = false,
  now = Date.now(),
  auditLogPath = '',
} = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    throw new Error(`db_not_found:${dbPath}`)
  }
  const keepRows = Math.max(0, Number(minKeepRows) || 0)
  const keepPerRoute = Math.max(0, Number(minKeepPerRoute) || 0)
  const retDays = Math.max(1, Number(retentionDays) || ARCHIVE_DEFAULTS.retentionDays)
  const maxBatch = Math.max(1, Number(batchSize) || ARCHIVE_DEFAULTS.batchSize)
  const cutoffIso = new Date(now - retDays * 86400_000).toISOString()

  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 5000;')
    const totalRow = db.prepare('SELECT COUNT(*) AS cnt FROM episodes').get()
    const totalRows = Number(totalRow?.cnt ?? 0)

    if (totalRows <= keepRows) {
      const out = {
        ok: true,
        dryRun: Boolean(dryRun),
        totalRows,
        eligible: 0,
        archived: 0,
        remainingRows: totalRows,
        cutoffIso,
        reason: 'below_min_keep_rows',
        archives: [],
      }
      if (!dryRun) appendAudit(auditLogPath, { ts: new Date(now).toISOString(), ...out })
      return out
    }

    const maxDeletable = Math.min(totalRows - keepRows, maxBatch)
    const protectedMinIdByRoute = new Map()
    if (keepPerRoute > 0) {
      const routes = db.prepare('SELECT DISTINCT route FROM episodes').all()
      const tailStmt = db.prepare('SELECT id FROM episodes WHERE route = ? ORDER BY id DESC LIMIT ?')
      for (const r of routes) {
        const tail = tailStmt.all(r.route, keepPerRoute)
        if (tail.length > 0) {
          protectedMinIdByRoute.set(r.route, Number(tail[tail.length - 1].id))
        }
      }
    }

    const digestMaxByRoute = new Map()
    if (requireDigestCovered) {
      try {
        const dRows = db.prepare('SELECT conv_key, MAX(episode_to_id) AS maxId FROM digests WHERE episode_to_id IS NOT NULL GROUP BY conv_key').all()
        for (const d of dRows) {
          if (d.conv_key && Number.isFinite(Number(d.maxId))) {
            digestMaxByRoute.set(String(d.conv_key), Number(d.maxId))
          }
        }
      } catch {}
    }

    const oldRows = db.prepare(
      'SELECT id, ts, session_id, route, actor, text, msg_id, refs, affect_v, affect_a, affect_d, tags, created_at FROM episodes WHERE ts < ? ORDER BY id ASC',
    ).all(cutoffIso)

    const candidates = []
    for (const row of oldRows) {
      const id = Number(row.id)
      const routeMin = protectedMinIdByRoute.get(row.route)
      if (routeMin !== undefined && id >= routeMin) continue
      if (requireDigestCovered) {
        const dMax = digestMaxByRoute.get(row.route)
        if (dMax === undefined || id > dMax) continue
      }
      candidates.push(row)
      if (candidates.length >= maxDeletable) break
    }

    const eligible = candidates.length
    if (dryRun || eligible === 0) {
      const out = {
        ok: true,
        dryRun: Boolean(dryRun),
        totalRows,
        eligible,
        archived: 0,
        remainingRows: totalRows,
        cutoffIso,
        reason: eligible === 0 ? 'no_eligible_rows' : 'dry_run',
        archives: [],
      }
      return out
    }

    if (!archiveDir) throw new Error('archiveDir_required')
    fs.mkdirSync(archiveDir, { recursive: true })

    const byYear = new Map()
    for (const row of candidates) {
      const y = yearOfIso(row.ts)
      if (!byYear.has(y)) byYear.set(y, [])
      byYear.get(y).push(row)
    }

    const archivedAt = new Date(now).toISOString()
    const archives = []
    const verifiedIds = []

    for (const [year, rows] of byYear.entries()) {
      const coldPath = path.join(archiveDir, `episodes-${year}.db`)
      const coldDb = new DatabaseSync(coldPath)
      try {
        coldDb.exec('PRAGMA busy_timeout = 5000;')
        coldDb.exec(COLD_SCHEMA_SQL)
        const ins = coldDb.prepare(`
          INSERT OR IGNORE INTO episodes
            (id, ts, session_id, route, actor, text, msg_id, refs, affect_v, affect_a, affect_d, tags, created_at, archived_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        coldDb.exec('BEGIN IMMEDIATE;')
        try {
          for (const r of rows) {
            ins.run(
              r.id, r.ts, r.session_id ?? null, r.route, r.actor, r.text,
              r.msg_id ?? null, r.refs ?? null, r.affect_v ?? null, r.affect_a ?? null,
              r.affect_d ?? null, r.tags ?? null, r.created_at, archivedAt,
            )
          }
          coldDb.exec('COMMIT;')
        } catch (err) {
          try { coldDb.exec('ROLLBACK;') } catch {}
          throw err
        }

        const placeholders = rows.map(() => '?').join(',')
        const ids = rows.map((r) => Number(r.id))
        const chk = coldDb.prepare(`SELECT COUNT(*) AS cnt FROM episodes WHERE id IN (${placeholders})`).get(...ids)
        if (Number(chk?.cnt ?? 0) !== ids.length) {
          throw new Error(`cold_verify_mismatch:${year}:${chk?.cnt}!=${ids.length}`)
        }
        verifiedIds.push(...ids)
        archives.push({ year, file: coldPath, count: ids.length })
      } finally {
        coldDb.close()
      }
    }

    db.exec('BEGIN IMMEDIATE;')
    try {
      const delChunkSize = 500
      for (let i = 0; i < verifiedIds.length; i += delChunkSize) {
        const chunk = verifiedIds.slice(i, i + delChunkSize)
        const ph = chunk.map(() => '?').join(',')
        db.prepare(`DELETE FROM episodes WHERE id IN (${ph})`).run(...chunk)
      }
      db.exec('COMMIT;')
    } catch (err) {
      try { db.exec('ROLLBACK;') } catch {}
      throw err
    }

    try { db.exec('PRAGMA wal_checkpoint(PASSIVE);') } catch {}
    const afterRow = db.prepare('SELECT COUNT(*) AS cnt FROM episodes').get()
    const remainingRows = Number(afterRow?.cnt ?? 0)

    const result = {
      ok: true,
      dryRun: false,
      totalRows,
      eligible,
      archived: verifiedIds.length,
      remainingRows,
      cutoffIso,
      archives,
    }
    appendAudit(auditLogPath, { ts: archivedAt, ...result })
    return result
  } finally {
    db.close()
  }
}

export function searchArchivedEpisodes({ archiveDir, query, route = '', year = '', limit = 10 } = {}) {
  const q = String(query ?? '').trim()
  if (!q || !archiveDir || !fs.existsSync(archiveDir)) return []
  const maxRows = Math.max(1, Math.min(100, Number(limit) || 10))
  const files = fs.readdirSync(archiveDir)
    .filter((f) => /^episodes-\d{4}\.db$/.test(f) && (!year || f === `episodes-${year}.db`))
    .sort()
    .reverse()

  const hits = []
  for (const f of files) {
    if (hits.length >= maxRows) break
    const coldPath = path.join(archiveDir, f)
    const coldDb = new DatabaseSync(coldPath, { readOnly: true })
    try {
      const left = maxRows - hits.length
      let rows = []
      if (q.length >= 3) {
        const ftsQ = `"${q.replace(/"/g, '""')}"`
        const sql = route
          ? 'SELECT e.id, e.ts, e.route, e.actor, e.text, e.archived_at FROM episodes_fts f JOIN episodes e ON e.id = f.rowid WHERE episodes_fts MATCH ? AND e.route = ? ORDER BY e.id DESC LIMIT ?'
          : 'SELECT e.id, e.ts, e.route, e.actor, e.text, e.archived_at FROM episodes_fts f JOIN episodes e ON e.id = f.rowid WHERE episodes_fts MATCH ? ORDER BY e.id DESC LIMIT ?'
        rows = route ? coldDb.prepare(sql).all(ftsQ, route, left) : coldDb.prepare(sql).all(ftsQ, left)
      } else {
        const likeQ = `%${q}%`
        const sql = route
          ? 'SELECT id, ts, route, actor, text, archived_at FROM episodes WHERE text LIKE ? AND route = ? ORDER BY id DESC LIMIT ?'
          : 'SELECT id, ts, route, actor, text, archived_at FROM episodes WHERE text LIKE ? ORDER BY id DESC LIMIT ?'
        rows = route ? coldDb.prepare(sql).all(likeQ, route, left) : coldDb.prepare(sql).all(likeQ, left)
      }
      for (const r of rows) hits.push({ ...r, archiveFile: f })
    } catch {
    } finally {
      coldDb.close()
    }
  }
  return hits
}
