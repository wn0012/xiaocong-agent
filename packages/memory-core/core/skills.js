'use strict';

// core/skills.js —— 第三步 3-C：程序性记忆（skills 独立表，严禁混入 memories/episodes）
// 三道写闸：
//   1. basis 必须为 'verified'（外部确认成功）或 'taught'（主人显式教导）
//   2. 必须提供非空 evidence_ep 依据
//   3. 单次最多 3 条、每条 4~300 字、禁止保存凭据/密钥
// 淘汰机制：连续 2 次 feedback(outcome='fail') 自动标记 stale_at 停止注入。

const { openDb, dbPathOf, auditEvent } = require('./memory.js');

const SKILL_KINDS = ['procedure', 'pitfall', 'preference', 'shortcut'];
const SKILL_BASIS = ['verified', 'taught'];
const MAX_SKILL_TEXT = 300;
const MIN_SKILL_TEXT = 4;
const MAX_BATCH_LEARN = 3;
const STALE_AFTER_FAILS = 2;

const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{16,}/,
  /Bearer\s+[A-Za-z0-9._-]{16,}/i,
  /(api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*\S+/i,
  /ghp_[A-Za-z0-9]{20,}/,
];

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function normScope(raw) {
  const s = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .slice(0, 40);
  return s || 'general';
}

function normSkillKey(scope, text) {
  const nScope = normScope(scope);
  const nText = String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return `${nScope}\u001f${nText}`;
}

function containsSecret(text) {
  const s = String(text ?? '');
  return SECRET_PATTERNS.some((re) => re.test(s));
}

function escLike(s) {
  return String(s).replace(/[\\%_]/g, (c) => `\\${c}`);
}

function rowToSkill(r) {
  if (!r) return null;
  return {
    id: Number(r.id),
    scope: r.scope,
    kind: r.kind,
    text: r.text,
    basis: r.basis,
    evidence_ep: r.evidence_ep || '',
    uses: Number(r.uses || 0),
    wins: Number(r.wins || 0),
    consecutive_fails: Number(r.consecutive_fails || 0),
    stale_at: r.stale_at || null,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

/**
 * 写入或更新程序性记忆（落实三道写闸）。
 */
function skillLearn(input = {}, opts = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const isBatch = Array.isArray(src.items);
  const rawItems = isBatch ? src.items : [src];

  if (rawItems.length === 0) {
    return fail('EMPTY_ITEMS', '至少需要提供 1 条程序性经验');
  }
  if (rawItems.length > MAX_BATCH_LEARN) {
    return fail('BATCH_LIMIT_EXCEEDED', `单次最多沉淀 ${MAX_BATCH_LEARN} 条程序性经验，当前传入 ${rawItems.length} 条`);
  }

  const normalized = [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const it = rawItems[i] && typeof rawItems[i] === 'object' ? rawItems[i] : {};
    const basis = String(it.basis ?? src.basis ?? '').trim();
    if (!SKILL_BASIS.includes(basis)) {
      return fail(
        'VALIDATION_BASIS',
        `第 ${i + 1} 条 basis 非法（仅允许 verified 或 taught，当前为 "${basis || '空'}"）`
      );
    }

    const evidence = String(it.evidence_ep ?? src.evidence_ep ?? '').trim();
    if (evidence.length < 2 || evidence.length > 200) {
      return fail(
        'MISSING_EVIDENCE',
        `第 ${i + 1} 条缺少有效 evidence_ep（需 2~200 字说明外部成功依据或主人教导来源）`
      );
    }

    const text = String(it.text ?? '').trim();
    if (text.length < MIN_SKILL_TEXT || text.length > MAX_SKILL_TEXT) {
      return fail(
        'VALIDATION_TEXT',
        `第 ${i + 1} 条 text 长度必须在 ${MIN_SKILL_TEXT}~${MAX_SKILL_TEXT} 字之间（当前 ${text.length} 字）`
      );
    }

    if (containsSecret(text) || containsSecret(evidence)) {
      return fail('PRIVACY_BLOCKED', '程序性经验禁止保存凭据或密钥');
    }

    const rawKind = it.kind ?? src.kind;
    let kind = 'procedure';
    if (rawKind !== undefined && rawKind !== null && String(rawKind).trim() !== '') {
      const k = String(rawKind).trim();
      if (!SKILL_KINDS.includes(k)) {
        return fail('VALIDATION_KIND', `第 ${i + 1} 条 kind 非法（仅允许 ${SKILL_KINDS.join('/')}）`);
      }
      kind = k;
    }

    const scope = normScope(it.scope ?? src.scope);
    normalized.push({
      scope,
      kind,
      text,
      norm_key: normSkillKey(scope, text),
      basis,
      evidence_ep: evidence,
    });
  }

  const dbPath = dbPathOf(opts);
  let db;
  try {
    db = openDb(dbPath, { wal: opts.wal });
  } catch (e) {
    return fail('MEMORY_UNAVAILABLE', `记忆库打不开：${e.message}`);
  }

  const now = new Date().toISOString();
  const results = [];
  try {
    db.exec('BEGIN IMMEDIATE');
    const findStmt = db.prepare('SELECT * FROM skills WHERE norm_key = ?');
    const insertStmt = db.prepare(`
      INSERT INTO skills (scope, kind, text, norm_key, basis, evidence_ep, uses, wins, consecutive_fails, stale_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, NULL, ?, ?)
    `);
    const updateStmt = db.prepare(`
      UPDATE skills
      SET kind = ?, basis = ?, evidence_ep = ?, stale_at = NULL, consecutive_fails = 0, updated_at = ?
      WHERE id = ?
    `);
    const getByIdStmt = db.prepare('SELECT * FROM skills WHERE id = ?');

    for (const item of normalized) {
      const existing = findStmt.get(item.norm_key);
      if (existing) {
        updateStmt.run(item.kind, item.basis, item.evidence_ep, now, existing.id);
        const row = rowToSkill(getByIdStmt.get(existing.id));
        results.push({ action: 'updated', id: row.id, skill: row });
      } else {
        const info = insertStmt.run(
          item.scope,
          item.kind,
          item.text,
          item.norm_key,
          item.basis,
          item.evidence_ep,
          now,
          now
        );
        const row = rowToSkill(getByIdStmt.get(info.lastInsertRowid));
        results.push({ action: 'inserted', id: row.id, skill: row });
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    return fail('INTERNAL', `写入 skills 失败：${e.message}`);
  } finally {
    db.close();
  }

  auditEvent(dbPath, {
    type: 'skill_learn',
    count: results.length,
    ids: results.map((r) => r.id),
  }, opts);

  const out = { ok: true, count: results.length, results };
  if (!isBatch && results.length === 1) {
    out.id = results[0].id;
    out.action = results[0].action;
    out.skill = results[0].skill;
  }
  return out;
}

/**
 * 检索程序性记忆（默认过滤掉已自动淘汰的 stale_at 行）。
 */
function skillSearch(input = {}, opts = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const dbPath = dbPathOf(opts);
  let db;
  try {
    db = openDb(dbPath, { wal: opts.wal });
  } catch (e) {
    return fail('MEMORY_UNAVAILABLE', `记忆库打不开：${e.message}`);
  }

  try {
    const conds = [];
    const params = [];

    if (!src.includeStale) {
      conds.push('stale_at IS NULL');
    }
    if (src.scope !== undefined && src.scope !== null && String(src.scope).trim() !== '') {
      conds.push('scope = ?');
      params.push(normScope(src.scope));
    }
    if (src.kind !== undefined && src.kind !== null && String(src.kind).trim() !== '') {
      conds.push('kind = ?');
      params.push(String(src.kind).trim());
    }
    const queryStr = String(src.query ?? '').trim();
    if (queryStr) {
      const words = queryStr.split(/\s+/).filter(Boolean).slice(0, 5);
      for (const w of words) {
        const pat = `%${escLike(w)}%`;
        conds.push("(text LIKE ? ESCAPE '\\' OR scope LIKE ? ESCAPE '\\')");
        params.push(pat, pat);
      }
    }

    const limit = Math.max(1, Math.min(30, Number(src.limit) || 8));
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const sql = `
      SELECT * FROM skills
      ${where}
      ORDER BY wins DESC, uses DESC, updated_at DESC, id DESC
      LIMIT ?
    `;
    const rows = db.prepare(sql).all(...params, limit).map(rowToSkill);
    return { ok: true, count: rows.length, skills: rows };
  } finally {
    db.close();
  }
}

/**
 * 记录技能使用反馈；连续 2 次 fail 自动标记 stale_at 停止注入。
 */
function skillFeedback(input = {}, opts = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const id = Number(src.id);
  if (!Number.isInteger(id) || id <= 0) {
    return fail('VALIDATION_ID', 'id 必须为正整数');
  }
  const outcome = String(src.outcome ?? '').trim();
  if (outcome !== 'win' && outcome !== 'fail') {
    return fail('VALIDATION_OUTCOME', 'outcome 仅允许 win 或 fail');
  }

  const dbPath = dbPathOf(opts);
  let db;
  try {
    db = openDb(dbPath, { wal: opts.wal });
  } catch (e) {
    return fail('MEMORY_UNAVAILABLE', `记忆库打不开：${e.message}`);
  }

  const now = new Date().toISOString();
  let autoStaled = false;
  let updatedSkill = null;
  try {
    const existing = db.prepare('SELECT * FROM skills WHERE id = ?').get(id);
    if (!existing) {
      return fail('NOT_FOUND', `未找到 id=${id} 的程序性经验`);
    }

    if (outcome === 'win') {
      db.prepare(`
        UPDATE skills
        SET uses = uses + 1, wins = wins + 1, consecutive_fails = 0, stale_at = NULL, updated_at = ?
        WHERE id = ?
      `).run(now, id);
    } else {
      const nextFails = Number(existing.consecutive_fails || 0) + 1;
      const shouldStale = nextFails >= STALE_AFTER_FAILS && !existing.stale_at;
      autoStaled = shouldStale;
      const nextStaleAt = existing.stale_at || (shouldStale ? now : null);
      db.prepare(`
        UPDATE skills
        SET uses = uses + 1, consecutive_fails = ?, stale_at = ?, updated_at = ?
        WHERE id = ?
      `).run(nextFails, nextStaleAt, now, id);
    }

    updatedSkill = rowToSkill(db.prepare('SELECT * FROM skills WHERE id = ?').get(id));
  } finally {
    db.close();
  }

  auditEvent(dbPath, {
    type: 'skill_feedback',
    id,
    outcome,
    autoStaled,
    note: src.note ? String(src.note).slice(0, 120) : undefined,
  }, opts);

  return {
    ok: true,
    id,
    outcome,
    autoStaled,
    skill: updatedSkill,
  };
}

/**
 * 统计 skills 表概况。
 */
function skillStats(opts = {}) {
  const dbPath = dbPathOf(opts);
  let db;
  try {
    db = openDb(dbPath, { wal: opts.wal });
  } catch (e) {
    return fail('MEMORY_UNAVAILABLE', `记忆库打不开：${e.message}`);
  }

  try {
    const total = Number(db.prepare('SELECT count(*) AS c FROM skills').get().c);
    const active = Number(db.prepare('SELECT count(*) AS c FROM skills WHERE stale_at IS NULL').get().c);
    const byScope = {};
    for (const r of db.prepare('SELECT scope, count(*) AS c FROM skills WHERE stale_at IS NULL GROUP BY scope ORDER BY scope').all()) {
      byScope[r.scope] = Number(r.c);
    }
    const byBasis = {};
    for (const r of db.prepare('SELECT basis, count(*) AS c FROM skills GROUP BY basis ORDER BY basis').all()) {
      byBasis[r.basis] = Number(r.c);
    }
    return {
      ok: true,
      total,
      active,
      stale: total - active,
      byScope,
      byBasis,
    };
  } finally {
    db.close();
  }
}

module.exports = {
  SKILL_KINDS,
  SKILL_BASIS,
  MAX_SKILL_TEXT,
  MIN_SKILL_TEXT,
  MAX_BATCH_LEARN,
  STALE_AFTER_FAILS,
  normScope,
  normSkillKey,
  skillLearn,
  skillSearch,
  skillFeedback,
  skillStats,
};
