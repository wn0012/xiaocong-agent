'use strict';

// core/digests.js —— 细化话题切片（digests）+ FTS5 原话冷库检索 + 时段原话回捞 + 零额外 LLM 成本自动召回
// 修复版：
//   1. 短期记忆（近 48h）与关键词相关长期记忆彻底分槽，不再被高权重长期设定挤死；
//   2. 识别“昨晚/昨天/今早/前天/明天”时间指代词，按北京时间窗口回捞本会话真实原话；
//   3. 重启后提供 getTailEpisodes 暖衔接，切片优先挑选高信息量事件/地点/计划句。

const { openDb, dbPathOf } = require('./memory.js');

const STOP_WORDS = new Set([
  '我们', '你们', '他们', '她们', '它们', '这个', '那个', '什么', '怎么', '为什么',
  '是不是', '有没有', '可以', '不能', '应该', '这样', '那样', '现在', '刚才', '今天',
  '昨天', '明天', '时候', '一下', '一点', '自己', '大家', '知道', '觉得', '感觉',
  '还是', '就是', '因为', '所以', '然后', '或者', '但是', '不过', '而且', '如果',
  '已经', '正在', '没有', '不是', '还有', '这么', '那么', '哈哈', '哈哈哈', '呵呵',
  '干啥', '干嘛', '提醒', '记得', '昨晚', '前天', '今早', '早上', '晚上',
]);

const OPEN_THREAD_RE = /[？?]|明天|待会|一会儿|一会|记得|回头|下次|答应|约定|等下|晚点|之后再|改天/;
const TRIVIAL_REPLY_RE = /^(嗯+|哦+|好+|行+|哈哈+|嘿嘿+|收到|好的|嗯嗯|噢+|啊+|哇+|ok|OK|\[图片\]|\[表情\])[!！。.~～\s]*$/;
const EVENT_SIGNAL_RE = /去|吃|买|医院|复查|网吧|通宵|睡|疼|肿|明天|下班|上班|答应|记得|外卖|回家|坐车|晕车|血糖|药|店|电影|游戏/;

function escLike(s) {
  return String(s).replace(/[\\%_]/g, (c) => `\\${c}`);
}

function cleanLine(s, maxLen = 120) {
  const one = String(s ?? '').replace(/\s+/g, ' ').trim();
  if (!one) return '';
  if (one.length <= maxLen) return one;
  return `${one.slice(0, maxLen)}…`;
}

function formatShortTime(isoStr) {
  const s = String(isoStr ?? '');
  const ms = Date.parse(s);
  if (Number.isFinite(ms)) {
    const bj = new Date(ms + 8 * 3600_000).toISOString();
    return `${bj.slice(5, 10)} ${bj.slice(11, 16)}`;
  }
  const m = s.match(/(\d{2}-\d{2})[T ](\d{2}:\d{2})/);
  if (m) return `${m[1]} ${m[2]}`;
  return s.slice(0, 16);
}

function scoreEpisodeLine(text, actor) {
  const s = String(text ?? '').trim();
  if (!s || TRIVIAL_REPLY_RE.test(s)) return -1;
  let score = Math.min(s.length, 80) / 20;
  if (EVENT_SIGNAL_RE.test(s)) score += 6;
  if (OPEN_THREAD_RE.test(s)) score += 3;
  if (actor === 'user') score += 1.5;
  return score;
}

/**
 * 重建 episodes_fts 全文索引（幂等）。
 */
function rebuildEpisodesFts(opts = {}) {
  const dbPath = dbPathOf(opts);
  const db = openDb(dbPath, { wal: opts.wal });
  try {
    db.exec("INSERT INTO episodes_fts(episodes_fts) VALUES('rebuild')");
    const count = Number(db.prepare('SELECT count(*) AS c FROM episodes').get().c);
    return { ok: true, episodes: count };
  } finally {
    db.close();
  }
}

/**
 * 写入一条细化话题切片到 digests（幂等防重）。
 */
function writeDigest(input = {}, opts = {}) {
  const convKey = String(input.conv_key ?? input.convKey ?? '').trim();
  const visibility = String(input.visibility ?? 'public').trim() || 'public';
  const summary = cleanLine(input.summary, 420);
  if (!convKey || !summary) {
    return { ok: false, code: 'VALIDATION', message: 'conv_key 与 summary 不能为空' };
  }

  const startedAt = String(input.started_at ?? input.startedAt ?? new Date().toISOString());
  const endedAt = String(input.ended_at ?? input.endedAt ?? startedAt);
  const turnCount = Math.max(0, Number(input.turn_count ?? input.turnCount ?? 0) | 0);
  const quotes = Array.isArray(input.quotes)
    ? input.quotes.map((q) => cleanLine(q, 120)).filter(Boolean).slice(0, 4)
    : [];
  const openThreads = cleanLine(input.open_threads ?? input.openThreads ?? '', 180) || null;
  const fromId = input.episode_from_id ?? input.episodeFromId ?? null;
  const toId = input.episode_to_id ?? input.episodeToId ?? null;

  const dbPath = dbPathOf(opts);
  const db = openDb(dbPath, { wal: opts.wal });
  const now = new Date().toISOString();
  try {
    if (toId !== null && toId !== undefined) {
      const dup = db
        .prepare('SELECT id FROM digests WHERE conv_key = ? AND episode_to_id = ? LIMIT 1')
        .get(convKey, Number(toId));
      if (dup) {
        return { ok: true, skipped: true, id: Number(dup.id) };
      }
    }
    const info = db
      .prepare(`
        INSERT INTO digests (
          conv_key, visibility, started_at, ended_at, turn_count,
          summary, quotes_json, open_threads, episode_from_id, episode_to_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        convKey,
        visibility,
        startedAt,
        endedAt,
        turnCount,
        summary,
        JSON.stringify(quotes),
        openThreads,
        fromId !== null && fromId !== undefined ? Number(fromId) : null,
        toId !== null && toId !== undefined ? Number(toId) : null,
        now
      );
    const id = Number(info.lastInsertRowid);
    return {
      ok: true,
      skipped: false,
      id,
      digest: {
        id,
        conv_key: convKey,
        visibility,
        started_at: startedAt,
        ended_at: endedAt,
        turn_count: turnCount,
        summary,
        quotes,
        open_threads: openThreads,
        episode_from_id: fromId,
        episode_to_id: toId,
      },
    };
  } finally {
    db.close();
  }
}

/**
 * 确定性零 LLM 成本从 episodes 提炼最近一段话题切片，并返回最后几轮原话用于新会话暖衔接。
 */
function buildDigestFromEpisodes(
  { route, visibility = 'public', limit = 48, excludeAfterId = null, bridgeTurns = 6 } = {},
  opts = {}
) {
  const convKey = String(route ?? '').trim();
  if (!convKey) {
    return { ok: false, code: 'VALIDATION', message: 'route 不能为空' };
  }

  const dbPath = dbPathOf(opts);
  const db = openDb(dbPath, { wal: opts.wal });
  let rows = [];
  let lastToId = excludeAfterId !== null && excludeAfterId !== undefined ? Number(excludeAfterId) : null;
  try {
    if (lastToId === null) {
      const prev = db
        .prepare('SELECT episode_to_id FROM digests WHERE conv_key = ? AND episode_to_id IS NOT NULL ORDER BY id DESC LIMIT 1')
        .get(convKey);
      if (prev && prev.episode_to_id !== null) {
        lastToId = Number(prev.episode_to_id);
      }
    }
    const fetchLimit = Math.max(12, Math.min(120, Number(limit) || 48));
    rows = db
      .prepare('SELECT id, ts, actor, text FROM episodes WHERE route = ? ORDER BY id DESC LIMIT ?')
      .all(convKey, fetchLimit)
      .reverse();
  } finally {
    db.close();
  }

  const tailCount = Math.max(2, (Number(bridgeTurns) || 6) * 2);
  const tailEpisodes = rows.slice(-tailCount).map((r) => ({
    id: Number(r.id),
    ts: r.ts,
    actor: r.actor,
    text: cleanLine(r.text, 220),
  }));

  const freshRows = lastToId !== null ? rows.filter((r) => Number(r.id) > lastToId) : rows;
  if (freshRows.length === 0) {
    return { ok: true, skipped: true, reason: 'no_new_episodes', tailEpisodes };
  }

  const startedAt = String(freshRows[0].ts);
  const endedAt = String(freshRows[freshRows.length - 1].ts);
  const userCount = freshRows.filter((r) => r.actor === 'user').length;
  const turnCount = Math.max(1, userCount || Math.ceil(freshRows.length / 2));

  // 优先挑选含事件/地点/计划的高信息量句子，同时按原顺序拼接
  const scored = freshRows
    .map((r, idx) => ({
      idx,
      actor: r.actor,
      text: cleanLine(r.text, 120),
      score: scoreEpisodeLine(r.text, r.actor),
    }))
    .filter((x) => x.text && x.score >= 0);

  const pickedSummary = [...scored]
    .sort((a, b) => b.score - a.score)
    .slice(0, 7)
    .sort((a, b) => a.idx - b.idx);

  const pickedQuotes = [...scored]
    .filter((x) => x.text.length >= 6)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .sort((a, b) => a.idx - b.idx);

  const openList = [];
  for (const r of freshRows) {
    const t = cleanLine(r.text, 100);
    if (t && OPEN_THREAD_RE.test(t) && openList.length < 2) {
      openList.push(`${r.actor === 'assistant' ? '我' : '对方'}: ${cleanLine(t, 70)}`);
    }
  }

  const summary =
    pickedSummary.length > 0
      ? cleanLine(
          pickedSummary.map((x) => `${x.actor === 'assistant' ? '我' : '对方'}: ${cleanLine(x.text, 55)}`).join('；'),
          420
        )
      : cleanLine(freshRows.map((r) => cleanLine(r.text, 40)).filter(Boolean).slice(0, 4).join(' / '), 420) || '日常简短对话';

  const quotes = pickedQuotes.map((x) => `${x.actor === 'assistant' ? '我' : '对方'}「${cleanLine(x.text, 90)}」`);

  const saved = writeDigest(
    {
      conv_key: convKey,
      visibility,
      started_at: startedAt,
      ended_at: endedAt,
      turn_count: turnCount,
      summary,
      quotes,
      open_threads: openList.join('；'),
      episode_from_id: Number(freshRows[0].id),
      episode_to_id: Number(freshRows[freshRows.length - 1].id),
    },
    opts
  );

  return {
    ...saved,
    tailEpisodes,
  };
}

/**
 * 获取本会话最新几条原话（用于 DSH 重启后暖衔接，不依赖内存缓存）。
 */
function getTailEpisodes({ route, limit = 6 } = {}, opts = {}) {
  const convKey = String(route ?? '').trim();
  if (!convKey) return [];
  const dbPath = dbPathOf(opts);
  const db = openDb(dbPath, { wal: opts.wal });
  try {
    const lim = Math.max(2, Math.min(20, Number(limit) || 6));
    return db
      .prepare('SELECT id, ts, actor, text FROM episodes WHERE route = ? ORDER BY id DESC LIMIT ?')
      .all(convKey, lim)
      .reverse()
      .map((r) => ({
        id: Number(r.id),
        ts: r.ts,
        actor: r.actor,
        text: cleanLine(r.text, 220),
      }));
  } finally {
    db.close();
  }
}

/**
 * 读取指定会话最近的话题切片。
 */
function getRecentDigests({ convKey, limit = 3 } = {}, opts = {}) {
  const key = String(convKey ?? '').trim();
  if (!key) return { ok: true, digests: [] };

  const dbPath = dbPathOf(opts);
  const db = openDb(dbPath, { wal: opts.wal });
  try {
    const lim = Math.max(1, Math.min(10, Number(limit) || 3));
    const rows = db
      .prepare('SELECT * FROM digests WHERE conv_key = ? ORDER BY ended_at DESC, id DESC LIMIT ?')
      .all(key, lim)
      .map((r) => {
        let quotes = [];
        try {
          quotes = JSON.parse(r.quotes_json || '[]');
        } catch {
          quotes = [];
        }
        return {
          id: Number(r.id),
          conv_key: r.conv_key,
          visibility: r.visibility,
          started_at: r.started_at,
          ended_at: r.ended_at,
          turn_count: Number(r.turn_count || 0),
          summary: r.summary,
          quotes: Array.isArray(quotes) ? quotes : [],
          open_threads: r.open_threads || '',
        };
      });
    return { ok: true, digests: rows };
  } finally {
    db.close();
  }
}

/**
 * 解析中文时间指代词为北京时间（UTC+8）对应的起止 UTC ISO 时间窗口。
 */
function resolveTimeWindow(queryText, nowMs = Date.now()) {
  const q = String(queryText ?? '');
  if (!q) return null;

  const bjNow = new Date(nowMs + 8 * 3600_000);
  const y = bjNow.getUTCFullYear();
  const m = bjNow.getUTCMonth();
  const d = bjNow.getUTCDate();
  const bjMidnightUtcMs = Date.UTC(y, m, d, 0, 0, 0) - 8 * 3600_000;
  const HOUR = 3600_000;
  const DAY = 24 * HOUR;

  if (/昨晚|昨天晚上|昨夜|昨儿晚/.test(q)) {
    return {
      label: '昨晚至今早',
      startIso: new Date(bjMidnightUtcMs - DAY + 17 * HOUR).toISOString(),
      endIso: new Date(bjMidnightUtcMs + 8.5 * HOUR).toISOString(),
      planFocused: false,
    };
  }
  if (/昨天|昨日|昨儿/.test(q)) {
    return {
      label: '昨天至今早',
      startIso: new Date(bjMidnightUtcMs - DAY).toISOString(),
      endIso: new Date(bjMidnightUtcMs + 8.5 * HOUR).toISOString(),
      planFocused: false,
    };
  }
  if (/前天/.test(q)) {
    return {
      label: '前天',
      startIso: new Date(bjMidnightUtcMs - 2 * DAY).toISOString(),
      endIso: new Date(bjMidnightUtcMs - DAY).toISOString(),
      planFocused: false,
    };
  }
  if (/今早|今天早上|上午|早上/.test(q)) {
    return {
      label: '今天上午',
      startIso: new Date(bjMidnightUtcMs + 5 * HOUR).toISOString(),
      endIso: new Date(bjMidnightUtcMs + 13 * HOUR).toISOString(),
      planFocused: false,
    };
  }
  if (/下午|刚才/.test(q)) {
    return {
      label: '最近几小时',
      startIso: new Date(nowMs - 6 * HOUR).toISOString(),
      endIso: new Date(nowMs).toISOString(),
      planFocused: false,
    };
  }
  if (/明天|后天|要干啥|干啥去|计划|安排/.test(q)) {
    return {
      label: '近36小时提及的安排/经过',
      startIso: new Date(nowMs - 36 * HOUR).toISOString(),
      endIso: new Date(nowMs).toISOString(),
      planFocused: true,
    };
  }
  return null;
}

/**
 * 严格按 route 隔离，按时间窗口回捞本会话高信息量原话（解决“昨晚我干啥了”无关键词可搜的痛点）。
 */
function searchEpisodesByTimeWindow(
  { route, queryText, nowMs = Date.now(), limit = 8 } = {},
  opts = {}
) {
  const convRoute = String(route ?? '').trim();
  const win = resolveTimeWindow(queryText, nowMs);
  if (!convRoute || !win) {
    return { ok: true, label: '', lines: [] };
  }

  const dbPath = dbPathOf(opts);
  const db = openDb(dbPath, { wal: opts.wal });
  let rows = [];
  try {
    rows = db
      .prepare(`
        SELECT id, ts, actor, text FROM episodes
        WHERE route = ? AND ts >= ? AND ts <= ?
        ORDER BY id ASC
        LIMIT 120
      `)
      .all(convRoute, win.startIso, win.endIso);
  } finally {
    db.close();
  }

  if (rows.length === 0) {
    return { ok: true, label: win.label, lines: [] };
  }

  const scored = rows
    .map((r, idx) => {
      let score = scoreEpisodeLine(r.text, r.actor);
      if (win.planFocused && /明天|后天|复查|医院|去|安排|准备|晚上/.test(r.text || '')) {
        score += 4;
      }
      return {
        idx,
        ts: r.ts,
        actor: r.actor,
        text: cleanLine(r.text, 100),
        score,
      };
    })
    .filter((x) => x.text && x.score >= 0);

  const cap = Math.max(2, Math.min(10, Number(limit) || 8));
  const selected = [...scored]
    .sort((a, b) => b.score - a.score)
    .slice(0, cap)
    .sort((a, b) => a.idx - b.idx);

  return {
    ok: true,
    label: win.label,
    lines: selected.map((x) => `[${formatShortTime(x.ts)}] ${x.actor === 'assistant' ? '我' : '对方'}: ${x.text}`),
  };
}

function extractQueryTerms(queryText) {
  const text = String(queryText ?? '')
    .replace(/\[[^\]]+\]/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .trim();
  if (!text) return [];

  const rawTokens = text.match(/[\u4e00-\u9fa5]{2,8}|[A-Za-z0-9_]{3,20}/g) || [];
  const terms = [];
  const seen = new Set();

  for (const tok of rawTokens) {
    const pieces = /^[\u4e00-\u9fa5]{5,}$/.test(tok)
      ? [tok.slice(0, 3), tok.slice(-3)]
      : [tok];
    for (const p of pieces) {
      const t = p.trim();
      if (t.length < 2 || STOP_WORDS.has(t) || seen.has(t)) continue;
      seen.add(t);
      terms.push(t);
      if (terms.length >= 4) return terms;
    }
  }
  return terms;
}

/**
 * 严格按 route 隔离检索历史原话（FTS5 trigram + LIKE 补充），并带出前后语境。
 */
function searchEpisodesContext(
  { query, route, limit = 2, window = 1, excludeRecentIds = 12 } = {},
  opts = {}
) {
  const convRoute = String(route ?? '').trim();
  const terms = extractQueryTerms(query);
  if (!convRoute || terms.length === 0) {
    return { ok: true, snippets: [] };
  }

  const dbPath = dbPathOf(opts);
  const db = openDb(dbPath, { wal: opts.wal });
  try {
    let maxEligibleId = Number.MAX_SAFE_INTEGER;
    if (excludeRecentIds > 0) {
      const bound = db
        .prepare('SELECT id FROM episodes WHERE route = ? ORDER BY id DESC LIMIT 1 OFFSET ?')
        .get(convRoute, Math.max(0, Number(excludeRecentIds) - 1));
      if (!bound) {
        return { ok: true, snippets: [] };
      }
      maxEligibleId = Number(bound.id) - 1;
    }

    const hitIds = [];
    const seenHit = new Set();
    const lim = Math.max(1, Math.min(5, Number(limit) || 2));

    for (const term of terms) {
      if (hitIds.length >= lim) break;
      let rows = [];
      if (term.length >= 3) {
        const ftsQ = `"${term.replace(/"/g, '')}"`;
        try {
          rows = db
            .prepare(`
              SELECT e.id
              FROM episodes_fts f
              JOIN episodes e ON e.id = f.rowid
              WHERE episodes_fts MATCH ? AND e.route = ? AND e.id <= ?
              ORDER BY e.id DESC
              LIMIT 4
            `)
            .all(ftsQ, convRoute, maxEligibleId);
        } catch {
          rows = [];
        }
      }
      if (rows.length === 0) {
        rows = db
          .prepare(`
            SELECT id FROM episodes
            WHERE route = ? AND id <= ? AND text LIKE ? ESCAPE '\\'
            ORDER BY id DESC
            LIMIT 4
          `)
          .all(convRoute, maxEligibleId, `%${escLike(term)}%`);
      }
      for (const r of rows) {
        const id = Number(r.id);
        if (!seenHit.has(id)) {
          seenHit.add(id);
          hitIds.push(id);
          if (hitIds.length >= lim) break;
        }
      }
    }

    const win = Math.max(0, Math.min(3, Number(window) || 1));
    const snippets = [];
    for (const hitId of hitIds) {
      const ctxRows = db
        .prepare(`
          SELECT id, ts, actor, text FROM episodes
          WHERE route = ? AND id BETWEEN ? AND ?
          ORDER BY id ASC
        `)
        .all(convRoute, hitId - win, hitId + win);
      if (ctxRows.length > 0) {
        snippets.push({
          hitId,
          ts: ctxRows[0].ts,
          lines: ctxRows.map((c) => `${c.actor === 'assistant' ? '我' : '对方'}: ${cleanLine(c.text, 100)}`),
        });
      }
    }
    return { ok: true, snippets };
  } finally {
    db.close();
  }
}

/**
 * 每轮零额外 LLM 调用的本地储存召回器（严格隐私隔离 + 短期/长期记忆分槽）。
 */

function formatCrossSceneTime(isoStr) {
  const short = formatShortTime(isoStr);
  return short.length >= 11 ? short.slice(6, 11) : short;
}

function formatCrossSceneSource(route, ownerSet) {
  const r = String(route ?? '').trim();
  if (r === 'hub:owner') return '陪看伴侣';
  if (r.startsWith('qq:g')) return `QQ群 ${r.slice(4)}`;
  if (r.startsWith('qq:u')) {
    const uin = r.slice(4);
    return ownerSet.has(uin) ? 'QQ私聊' : '私聊';
  }
  return r || '别处';
}

function parseCrossSceneSpeaker(actor, refsJson) {
  if (actor === 'assistant') return '我';
  if (refsJson) {
    try {
      const parsed = JSON.parse(refsJson);
      const name = cleanLine(parsed?.speakerName ?? '', 24);
      if (name) return name;
    } catch {}
  }
  return '对方';
}

/**
 * 跨场景实时短期记忆联动（纯 SQLite 毫秒级查询，零额外 LLM 成本）：
 * - 主人私聊 / Hub 陪看：看近 60 分钟内其他会话（各 QQ 群 / 陪看 / 私聊，不含 solo）最后 10 条；
 * - 群聊：仅当「已验证主人 + 直接寻址(@/回复/叫名字)」时，看近 30 分钟主人私聊/陪看最后 6 条，且加严禁泄露标记；
 * - 非主人或非直接找小丛：严格 0 注入，不查私聊表。
 */
function getCrossSceneEpisodes(
  {
    convKey = '',
    isGroup = false,
    isOwner = false,
    isAddressed = false,
    ownerUins = [],
    senderUin = '',
    nowMs = Date.now(),
    ownerWindowMs = 60 * 60_000,
    ownerLimit = 10,
    groupOwnerWindowMs = 30 * 60_000,
    groupOwnerLimit = 6,
  } = {},
  opts = {}
) {
  const key = String(convKey ?? '').trim();
  if (!key || !isOwner) {
    return { ok: true, mode: 'none', windowMinutes: 0, lines: [] };
  }

  let mode = 'none';
  let windowMs = 0;
  let limit = 0;
  if (!isGroup) {
    mode = 'owner_all';
    windowMs = Math.max(60_000, Number(ownerWindowMs) || 60 * 60_000);
    limit = Math.max(1, Math.min(20, Number(ownerLimit) || 10));
  } else if (isGroup && isAddressed) {
    mode = 'group_owner_private';
    windowMs = Math.max(60_000, Number(groupOwnerWindowMs) || 30 * 60_000);
    limit = Math.max(1, Math.min(12, Number(groupOwnerLimit) || 6));
  } else {
    return { ok: true, mode: 'none', windowMinutes: 0, lines: [] };
  }

  const ownerSet = new Set((Array.isArray(ownerUins) ? ownerUins : []).map((u) => String(u).trim()).filter(Boolean));
  if (senderUin && String(senderUin).trim()) ownerSet.add(String(senderUin).trim());

  const sinceIso = new Date(nowMs - windowMs).toISOString();
  const untilIso = new Date(nowMs).toISOString();
  const dbPath = dbPathOf(opts);
  const db = openDb(dbPath, { wal: opts.wal });
  try {
    let rows = [];
    if (mode === 'owner_all') {
      rows = db
        .prepare(`
          SELECT id, ts, route, actor, text, refs
          FROM episodes
          WHERE route != ? AND route != 'solo' AND ts >= ? AND ts <= ?
          ORDER BY id DESC
          LIMIT ?
        `)
        .all(key, sinceIso, untilIso, limit);
    } else {
      const allowedRoutes = ['hub:owner', ...[...ownerSet].map((u) => `qq:u${u}`)];
      const placeholders = allowedRoutes.map(() => '?').join(', ');
      rows = db
        .prepare(`
          SELECT id, ts, route, actor, text, refs
          FROM episodes
          WHERE route IN (${placeholders}) AND route != ? AND ts >= ? AND ts <= ?
          ORDER BY id DESC
          LIMIT ?
        `)
        .all(...allowedRoutes, key, sinceIso, untilIso, limit);
    }
    const lines = rows
      .reverse()
      .map((r) => {
        const txt = cleanLine(r.text, 90);
        if (!txt) return '';
        const hhmm = formatCrossSceneTime(r.ts);
        const src = formatCrossSceneSource(r.route, ownerSet);
        const sp = parseCrossSceneSpeaker(r.actor, r.refs);
        return `[${hhmm}][${src}] ${sp}: ${txt}`;
      })
      .filter(Boolean);
    return {
      ok: true,
      mode,
      windowMinutes: Math.round(windowMs / 60_000),
      lines,
    };
  } catch {
    return { ok: true, mode, windowMinutes: Math.round(windowMs / 60_000), lines: [] };
  } finally {
    db.close();
  }
}

function recallForTurn(
  {
    convKey,
    visibility = 'public',
    isGroup = false,
    isOwner = false,
    isAddressed = false,
    ownerUins = [],
    senderName = '',
    senderUin = '',
    queryText = '',
    maxChars = 2200,
    nowMs = Date.now(),
  } = {},
  opts = {}
) {
  const key = String(convKey ?? '').trim();
  if (!key) return { ok: true, text: '', stats: { crossScene: 0, digests: 0, recentMemories: 0, memories: 0, episodes: 0, timeLines: 0 } };

  const digestsRes = getRecentDigests({ convKey: key, limit: 2 }, opts);
  const digests = digestsRes.digests || [];

  const terms = extractQueryTerms(queryText);
  const dbPath = dbPathOf(opts);
  const db = openDb(dbPath, { wal: opts.wal });
  let recentMemories = [];
  let keywordMemories = [];
  try {
    const visConds = ["m.status = 'active'", 'm.trashed_at IS NULL'];
    const visParams = [];
    if (isGroup) {
      visConds.push("coalesce(s.visibility, 'public') IN ('public', ?)");
      visParams.push(String(visibility || key));
    } else if (!isOwner) {
      visConds.push("coalesce(s.visibility, 'public') != 'owner_private'");
    } else {
      visConds.push("coalesce(s.visibility, 'public') NOT LIKE 'group:%'");
    }

    // 槽位 A：近 48 小时短期记忆（按时间倒序，绝不被早期高权重设定挤死）
    const since48hIso = new Date(nowMs - 48 * 3600_000).toISOString();
    const rawRecent = db
      .prepare(`
        SELECT m.id, m.subject, m.kind, m.content, m.created_at
        FROM memories m
        LEFT JOIN subjects s ON m.subject_key = s.key
        WHERE ${visConds.join(' AND ')} AND m.created_at >= ?
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT 14
      `)
      .all(...visParams, since48hIso);

    let soloSeen = false;
    const pickedIds = new Set();
    for (const r of rawRecent) {
      if (String(r.content || '').includes('独处随记')) {
        if (soloSeen) continue;
        soloSeen = true;
      }
      recentMemories.push(r);
      pickedIds.add(Number(r.id));
      if (recentMemories.length >= 5) break;
    }

    // 槽位 B：仅在提取到有效实词时匹配长期记忆（不再用 OR sender 无条件拉高权重设定）
    if (terms.length > 0) {
      const kwConds = [...visConds];
      const kwParams = [...visParams];
      if (pickedIds.size > 0) {
        kwConds.push(`m.id NOT IN (${[...pickedIds].join(',')})`);
      }
      const matchParts = [];
      for (const t of terms.slice(0, 3)) {
        const pat = `%${escLike(t)}%`;
        matchParts.push("(m.content LIKE ? ESCAPE '\\' OR m.subject LIKE ? ESCAPE '\\' OR coalesce(m.cues,'') LIKE ? ESCAPE '\\')");
        kwParams.push(pat, pat, pat);
      }
      kwConds.push(`(${matchParts.join(' OR ')})`);

      keywordMemories = db
        .prepare(`
          SELECT m.id, m.subject, m.kind, m.content
          FROM memories m
          LEFT JOIN subjects s ON m.subject_key = s.key
          WHERE ${kwConds.join(' AND ')}
          ORDER BY m.importance DESC, m.id DESC
          LIMIT 3
        `)
        .all(...kwParams);
    }
  } catch {
    recentMemories = [];
    keywordMemories = [];
  } finally {
    db.close();
  }

  // 时段原话回捞（针对“昨晚/昨天/明天”等时间问句）
  const timeWinRes = searchEpisodesByTimeWindow(
    { route: key, queryText, nowMs, limit: 7 },
    opts
  );

  // 跨场景实时短期记忆联动（QQ私聊 ↔ QQ群 ↔ 陪看伴侣）
  const crossRes = getCrossSceneEpisodes(
    { convKey: key, isGroup, isOwner, isAddressed, ownerUins, senderUin, nowMs },
    opts
  );

  // 关键词 FTS5 冷库回捞
  const epRes = searchEpisodesContext(
    { query: queryText, route: key, limit: 2, window: 1, excludeRecentIds: 12 },
    opts
  );
  const snippets = epRes.snippets || [];

  const blocks = [];
  if (timeWinRes.lines.length > 0) {
    blocks.push(`对应时段原话回顾（${timeWinRes.label}）：\n${timeWinRes.lines.map((l) => `- ${l}`).join('\n')}`);
  }
  if (crossRes.lines.length > 0) {
    const crossTitle =
      crossRes.mode === 'group_owner_private'
        ? `刚才和主人私下聊过的背景（近${crossRes.windowMinutes}分钟，仅供你自己心里有数，严禁在群里泄露或直接复述私聊隐私）：`
        : `刚在别处发生过的对话（近${crossRes.windowMinutes}分钟）：`;
    blocks.push(`${crossTitle}\n${crossRes.lines.map((l) => `- ${l}`).join('\n')}`);
  }
  if (recentMemories.length > 0) {
    const lines = recentMemories.map((m) => `- [${formatShortTime(m.created_at)}] ${m.subject || '近况'}: ${cleanLine(m.content, 95)}`);
    blocks.push(`近期记忆（48小时内）：\n${lines.join('\n')}`);
  }
  if (digests.length > 0) {
    const lines = digests.map((d) => {
      const span = `${formatShortTime(d.started_at)}~${formatShortTime(d.ended_at)}`;
      const q = d.quotes?.length ? `｜原话: ${d.quotes.slice(0, 2).join(' / ')}` : '';
      const op = d.open_threads ? `｜未完: ${d.open_threads}` : '';
      return `- [${span}] ${d.summary}${q}${op}`;
    });
    blocks.push(`近期话题切片：\n${lines.join('\n')}`);
  }
  if (keywordMemories.length > 0) {
    const lines = keywordMemories.map((m) => `- ${m.subject || '相关'}: ${cleanLine(m.content, 90)}`);
    blocks.push(`相关长期记忆：\n${lines.join('\n')}`);
  }
  if (snippets.length > 0) {
    const lines = snippets.map((s) => `- [${formatShortTime(s.ts)}] ${s.lines.join(' ｜ ')}`);
    blocks.push(`更早原话片段：\n${lines.join('\n')}`);
  }

  if (blocks.length === 0) {
    return {
      ok: true,
      text: '',
      stats: { crossScene: 0, digests: 0, recentMemories: 0, memories: 0, episodes: 0, timeLines: 0 },
    };
  }

  let body = `[本地记忆召回]\n${blocks.join('\n')}`;
  const cap = Math.max(200, Number(maxChars) || 2200);
  if (body.length > cap) {
    body = `${body.slice(0, cap - 1)}…`;
  }

  return {
    ok: true,
    text: body,
    stats: {
      crossScene: crossRes.lines.length,
      digests: digests.length,
      recentMemories: recentMemories.length,
      memories: keywordMemories.length,
      episodes: snippets.length,
      timeLines: timeWinRes.lines.length,
    },
  };
}

module.exports = {
  rebuildEpisodesFts,
  writeDigest,
  buildDigestFromEpisodes,
  getTailEpisodes,
  getRecentDigests,
  resolveTimeWindow,
  searchEpisodesByTimeWindow,
  searchEpisodesContext,
  getCrossSceneEpisodes,
  recallForTurn,
};
