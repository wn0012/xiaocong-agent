'use strict';
// 记忆模块 v2：SQLite 落盘。只用 node 内置模块（node:sqlite / node:fs / node:path / node:url）。
//
// 与服务器 xiaocong-core/core/memory.js 同形态（CommonJS，可被 require），在 v1 基础上加四件事：
//  1) basis 来源分级：original（当事人原话）/ reported（转述）/ inferred（推断，缺省）。
//     取值范围由代码校验 —— SQLite 的 ADD COLUMN 不能给旧列补 CHECK，所以不为它重建表。
//  2) 墓碑软删：trash({id, reason}) 只把 status 置 'archived' 并写 trashed_at/trash_reason；
//     restore(id) 清墓碑。检索依旧只看 status='active'；任何路径都不 DELETE。
//  3) 审计：每次 write / trash / restore / rejected 追加一行到 memory-events.jsonl（默认与库同目录）。
//     审计写失败只 console.error 一行，绝不让主操作失败（记忆写不进去比少一行日志严重得多）。
//  4) 注入拒写：落库前调 lib/guard.mjs 的 scanInjection；命中则不写库，
//     返回 {ok:false, code:'INJECTION_BLOCKED', rule, message}，并写一行 op:'rejected' 审计。
//
// 一条硬约束：v1 的导出与行为全部保留（memoryWrite / memorySearch / memoryGet / memoryStats /
// normKey / openDb / MAX_CONTENT），只做加法：不改签名、不改已有返回字段的含义。
//
// ── v3（2026-11-29 记忆主体化，设计稿 记忆主体化-设计-v1.md）─────────────
// 甲方原话："我说的是不是分'人'，而是'主体'，比如 xx 家的猫、路边那棵大树也可以是主体。"
// 也就是说 subject = 实体（人/宠物/地点/物/组织/话题/虚拟角色/作品），**不是说话人**。
// v2 之前的错误：subject 列存的是说话人名，且缺省硬塞 '主人' —— 于是"所有记忆都记到主人名下"。
// v3 做四件事：
//  1) **说话人与主体分列**：memories 加 subject_key / extra_subjects / speaker_uin / speaker_name；
//     subject 列继续存主体的显示名（旧代码/旧查询照常能读）。
//  2) 新表 subjects（主体档案）：key 唯一，type 8 类，aliases 只记不自动合并（宁可两条，不要错并）。
//  3) 写入兜底链：subject > speakerName（标 subject_inferred）> 拒写 SUBJECT_REQUIRED。
//     默认值 '主人' 彻底删掉（这就是"都记到主人名下"的根因）。
//  4) cues 自动抽取（中文 2-gram + 英文词 + 数字/ID，去停用词，最多 12 个）+ encode_*（情绪编码）
//     真正写进库；检索按"主体优先 → 说话人次之 → 线索加分"排序，其他人主体的记忆照样返回，
//     但带 subject / subject_type，上层才说得出"这是主人的事"。
// 新增只读/写入 API：memorySubjectGet（围绕展开）、memorySubjectMerge（显式合并）、episodeWrite。
// 缺列仍然拒服务（MIGRATION_REQUIRED），绝不偷偷 ALTER：迁移必须单独一步（migrate.mjs）。
//
// ── v4（2026-11-29 主体关系 + 纠正入口）────────────────────────────────
// v3 只做到"某主体名下的记忆列表"，缺**主体之间的关系**与**纠正入口**：
// 甲方："主人—拥有→橘猫、橘猫—常去→路边那棵大树"；又说"那棵树叫老槐树"——这是改名/加别名，
// 不是新建一个主体。v4 做四件事：
//  1) 新表 subject_links：from_key —relation→ to_key，UNIQUE(from,to,relation) 让重复建关系幂等；
//     relation 只认 SUBJECT_RELATIONS 七个值，其余回落 'other' 并标 relationFallback。
//  2) 关系两端自动建档（缺就 upsert，type 缺省 thing），但**先按 key/显示名/别名解析**：
//     写得不一样的名字会落到已有主体上，绝不因为换个写法再建一个。
//  3) 纠正入口：subjectAlias（加别名，merge:true 走 memorySubjectMerge）、subjectRename
//     （改显示名，key 不变，旧名进别名）。改名/加别名之后 memoryWrite 也会先解析别名，
//     所以"以后说老槐树"依然记到同一个主体 —— 纠正不会在下一轮被悄悄推翻。
//     合并主体时 subject_links 跟着改指向（重复边去重、自环丢掉），绝不留悬空边。
//  4) subjectProfile：一次拿全的"围绕展开完整页"（主体 + 最近记忆 + 双向关系 + 别名 + 计数）。
// 不变约束：subject 列继续是显示名、subject_key 才是身份；同物异名不自动合并（宁可两条，不要错并）；
// 所有新函数坏输入一律返回错误对象/空数组，绝不抛。
//
// 与 v1 的两处工程差异（部署时必须知道，patch-plan.md 里有对应风险条目）：
//  a) 配置：v1 在文件顶部 `require('./config')`；这里改成惰性解析
//     （XIAOCONG_CONFIG → ./config → ../config → 兜底 XIAOCONG_MEMORY_DB / C:\xiaocong\memory\memory.db）。
//     服务器上 config.js 就在 memory.js 旁边，行为与 v1 完全一致；lab 目录里没有 config.js，
//     靠 opts.dbPath 走，不会在 require 阶段就炸掉。
//  b) 守卫是 ESM：Node ≥22.12 支持 require() 直接加载 ESM（本机 v24.21 实测 OK），所以同步的
//     memoryWrite 里也能拿到 scanInjection，单一真相源不变。若运行环境不支持，进程启动时
//     `await initGuard()` 预热一次即可；预热失败则【拒写】（GUARD_UNAVAILABLE，fail-closed），
//     运维可用 XIAOCONG_GUARD_FAIL_OPEN=1 临时放行（这是唯一绕过守卫的口子，且只有进程环境变量能设）。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');

const MAX_CONTENT = 20000;
const KINDS = ['event', 'preference', 'plan', 'relation', 'other'];
const SENS = ['public', 'private'];
const BASIS = ['original', 'reported', 'inferred'];
const DEFAULT_BASIS = 'inferred';
const MAX_TRASH_REASON = 500;
const AUDIT_FILE = 'memory-events.jsonl';

// v3 主体常量（甲方拍板：person/pet/place/thing/org/topic + character 虚拟角色 + work 作品）
const SUBJECT_TYPES = ['person', 'pet', 'place', 'thing', 'org', 'topic', 'character', 'work'];
const DEFAULT_SUBJECT_TYPE = 'thing'; // 未定型的不硬猜，先落 thing
const MAX_SUBJECT_NAME = 200;
const MAX_CUES = 12;
const MAX_CUE_SCAN = 60;
const MAX_EXTRA_SUBJECTS = 8;

// v4 主体关系：关系是主体之间的边，不是记忆字段（甲方："主人—拥有→橘猫、橘猫—常去→大槐树"）。
// 枚举外的值一律回落 'other' 并标 relationFallback（拼错一个词不该让整条关系写不进去）。
const SUBJECT_RELATIONS = ['owner_of', 'lives_in', 'often_at', 'likes', 'knows', 'part_of', 'other'];
const DEFAULT_RELATION = 'other';
const MAX_LINK_NAME = 40; // 关系两端的名字上限：>40 字基本是整句话，不像主体名，明确报错
const MAX_LINK_NOTE = 500;
// 8 类主体类型的口语/中文写法 → 规范值（工具入参归一用；她怎么叫都落到 8 类里）
const SUBJECT_TYPE_ALIASES = {
  人: 'person', 人物: 'person', 本人: 'person', 人类: 'person',
  宠物: 'pet', 动物: 'pet', 猫: 'pet', 狗: 'pet', 鸟: 'pet',
  地方: 'place', 地点: 'place', 场所: 'place', 场景: 'place',
  物: 'thing', 物品: 'thing', 东西: 'thing', 物件: 'thing',
  组织: 'org', 公司: 'org', 团队: 'org', 群体: 'org', 机构: 'org',
  话题: 'topic', 主题: 'topic', 概念: 'topic',
  角色: 'character', 虚拟角色: 'character', 人物形象: 'character',
  作品: 'work', 番: 'work', 番剧: 'work', 剧: 'work', 书: 'work',
};

// 中文停用 2-gram：只做"明显没信息量"的过滤，不追求语言学分词
const CUE_STOP = new Set([
  '我们', '你们', '他们', '她们', '它们', '咱们', '大家', '自己',
  '这个', '那个', '这些', '那些', '这样', '那样', '这种', '那种',
  '什么', '怎么', '为什么', '因为', '所以', '但是', '可是', '如果', '虽然', '不过',
  '就是', '不是', '还是', '也是', '已经', '可以', '可能', '应该', '需要', '觉得',
  '一个', '一下', '一点', '一些', '一样', '一直', '一起', '现在', '时候', '然后',
  '今天', '明天', '昨天', '刚才', '真的', '有点', '没有', '还有', '而且', '或者',
  '比如', '其实', '嗯嗯', '哈哈', '知道', '东西', '这么', '那么', '怎样', '如何',
  '的话', '是的', '对的', '好的', '行吧', '吧吧',
]);
// 单字停用（两个字都在这里 → 这个 2-gram 丢掉，免得 cues 全是"的了是在"）
const CUE_CHAR_STOP = new Set(Array.from('的了是在我你他她它们这那吗呢吧啊就也都很和与及或一个着过把被让给对从向说到得地么只又再还却却'));
// 英文停用词
const CUE_STOP_EN = new Set(['the', 'and', 'for', 'you', 'are', 'was', 'with', 'that', 'this', 'have', 'not', 'but', 'his', 'her', 'its', 'they', 'them', 'what', 'when', 'how', 'who', 'will', 'would', 'can', 'could', 'should', 'from', 'about', 'into', 'than', 'then', 'there', 'here', 'just', 'ok', 'yes', 'no']);

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memories (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  subject     TEXT    NOT NULL,
  content     TEXT    NOT NULL CHECK (length(content) BETWEEN 1 AND ${MAX_CONTENT}),
  kind        TEXT    NOT NULL DEFAULT 'event'
              CHECK (kind IN ('event','preference','plan','relation','other')),
  sensitivity TEXT    NOT NULL DEFAULT 'private'
              CHECK (sensitivity IN ('public','private')),
  importance  REAL    NOT NULL DEFAULT 0.5
              CHECK (importance >= 0.0 AND importance <= 1.0),
  about_self  INTEGER NOT NULL DEFAULT 0 CHECK (about_self IN (0,1)),
  status      TEXT    NOT NULL DEFAULT 'active'
              CHECK (status IN ('active','archived')),
  norm_key    TEXT    NOT NULL,
  source      TEXT    NOT NULL DEFAULT 'tool'
              CHECK (source IN ('tool','cli','import')),
  created_at  TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL,
  -- v2 三列与 migrate.mjs 的 DDL 逐字对齐：新库建出来就是 v2 形态；旧库靠迁移脚本补列。
  basis       TEXT    NOT NULL DEFAULT 'inferred',
  trashed_at  TEXT,
  trash_reason TEXT,
  -- 第二批（记忆架构 v2 §三）：编码强度 / 线索 / 想起次数。5 个 DEFAULT 列 + cues。
  encode_strength REAL NOT NULL DEFAULT 0.5,
  encode_arousal  REAL NOT NULL DEFAULT 0,
  encode_valence  REAL NOT NULL DEFAULT 0,
  last_access  TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  cues         TEXT,
  -- 第三批（记忆主体化 v3）：主体与说话人分列。subject 列继续存主体显示名（旧查询兼容）。
  subject_key      TEXT,
  extra_subjects   TEXT,   -- JSON 数组：次要主体 key
  speaker_uin      TEXT,
  speaker_name     TEXT,
  subject_inferred INTEGER NOT NULL DEFAULT 0,   -- 1 = 主体是拿说话人兜底推断出来的，不是她判的
  evidence_episode_ids TEXT                     -- JSON 数组：触发这条记忆的原文 episode_id 证据
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_memories_norm  ON memories(norm_key);
CREATE INDEX IF NOT EXISTS ix_memories_active ON memories(status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS ix_memories_subject ON memories(subject, created_at DESC);

-- v3 主体档案（设计稿 §三）：key 是规范化键，name 是显示名；同物异名只记别名、不自动合并。
CREATE TABLE IF NOT EXISTS subjects (
  id           INTEGER PRIMARY KEY,
  key          TEXT    NOT NULL UNIQUE,
  name         TEXT    NOT NULL,
  type         TEXT    NOT NULL DEFAULT 'thing',
  aliases      TEXT,   -- JSON 数组
  qq_uin       TEXT,   -- 仅 person：QQ 号
  owner_key    TEXT,   -- 仅 pet/thing：属于谁（subjects.key）
  note         TEXT,   -- 一句话印象
  first_seen   TEXT,
  last_seen    TEXT,
  memory_count INTEGER NOT NULL DEFAULT 0,
  visibility   TEXT    NOT NULL DEFAULT 'private'
);

-- v4 主体关系（与 migrate.mjs 的 DDL 逐字对齐）：有向边 + UNIQUE 让"重复建同一关系"幂等。
CREATE TABLE IF NOT EXISTS subject_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_key TEXT NOT NULL,           -- subjects.key
  to_key   TEXT NOT NULL,           -- subjects.key
  relation TEXT NOT NULL,           -- 'owner_of'|'lives_in'|'often_at'|'likes'|'knows'|'part_of'|'other'
  note     TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(from_key, to_key, relation)
);

-- 经历层 episodes：与 migrate.mjs / episodes-ingest.mjs 的 DDL 逐字对齐（桥每轮写一条）。
CREATE TABLE IF NOT EXISTS episodes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         TEXT NOT NULL,
  session_id TEXT,
  route      TEXT NOT NULL,
  actor      TEXT NOT NULL,
  text       TEXT NOT NULL,
  msg_id     TEXT,
  refs       TEXT,
  affect_v   REAL,
  affect_a   REAL,
  affect_d   REAL,
  tags       TEXT,
  created_at TEXT NOT NULL
);

-- 程序性记忆 skills（独立表，严禁混入 memories/episodes）
CREATE TABLE IF NOT EXISTS skills (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  scope             TEXT NOT NULL,
  kind              TEXT NOT NULL,
  text              TEXT NOT NULL,
  norm_key          TEXT NOT NULL UNIQUE,
  basis             TEXT NOT NULL,
  evidence_ep       TEXT,
  uses              INTEGER NOT NULL DEFAULT 0,
  wins              INTEGER NOT NULL DEFAULT 0,
  consecutive_fails INTEGER NOT NULL DEFAULT 0,
  stale_at          TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

-- 细化话题切片卡 digests（把上下文缓存交给本地储存）
CREATE TABLE IF NOT EXISTS digests (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  conv_key        TEXT NOT NULL,
  visibility      TEXT NOT NULL,
  started_at      TEXT NOT NULL,
  ended_at        TEXT NOT NULL,
  turn_count      INTEGER NOT NULL DEFAULT 0,
  summary         TEXT NOT NULL,
  quotes_json     TEXT NOT NULL DEFAULT '[]',
  open_threads    TEXT,
  episode_from_id INTEGER,
  episode_to_id   INTEGER,
  created_at      TEXT NOT NULL
);

-- episodes 中文三元组全文索引 + 自动同步触发器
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
`;

// 需要新列才能建的索引：必须在"列齐全"检查之后执行（旧库没迁移时先报 MIGRATION_REQUIRED，
// 而不是甩一句 no such column 让人猜）。
const POST_SCHEMA_SQL = `
CREATE INDEX IF NOT EXISTS ix_memories_subject_key ON memories(subject_key, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_memories_speaker ON memories(speaker_uin, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_memories_basis ON memories(basis);
CREATE INDEX IF NOT EXISTS ix_subjects_type ON subjects(type);
CREATE INDEX IF NOT EXISTS ix_links_from ON subject_links(from_key, relation);
CREATE INDEX IF NOT EXISTS ix_links_to   ON subject_links(to_key, relation);
CREATE INDEX IF NOT EXISTS ix_episodes_route_ts ON episodes(route, ts DESC);
CREATE INDEX IF NOT EXISTS ix_episodes_session ON episodes(session_id, ts DESC);
CREATE INDEX IF NOT EXISTS ix_episodes_msg ON episodes(session_id, msg_id);
CREATE INDEX IF NOT EXISTS ix_skills_scope_stale ON skills(scope, stale_at, wins DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS ix_skills_stale ON skills(stale_at, updated_at DESC);
CREATE INDEX IF NOT EXISTS ix_digests_conv_time ON digests(conv_key, ended_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS ix_digests_vis_time ON digests(visibility, ended_at DESC, id DESC);
`;

// 必需列：旧库没迁移时明确拒服务，绝不偷偷 ALTER（迁移必须单独一步、可回滚、可定位）。
const V2_COLUMNS = ['basis', 'trashed_at', 'trash_reason'];
// v3 依赖的列：第二批 6 个 + 主体化 5 个。缺任何一个都拒服务（写 cues/subject_key 会直接炸）。
const V3_COLUMNS = ['encode_strength', 'encode_arousal', 'encode_valence', 'last_access', 'access_count', 'cues', 'subject_key', 'extra_subjects', 'speaker_uin', 'speaker_name', 'subject_inferred'];
const REQUIRED_COLUMNS = V2_COLUMNS.concat(V3_COLUMNS);
// episodes 必需列（真实列名以 PRAGMA 为准；这里只校验写入用到的那些）
const EPISODE_COLUMNS = ['ts', 'session_id', 'route', 'actor', 'text', 'msg_id', 'refs', 'tags', 'created_at'];

// ---------------------------------------------------------------------------
// 配置：惰性解析，保持 v1 在服务器上的路径语义
// ---------------------------------------------------------------------------
let _cfg = null;
function loadCfg() {
  if (_cfg) return _cfg;
  const tries = [];
  if (process.env.XIAOCONG_CONFIG) tries.push(process.env.XIAOCONG_CONFIG);
  tries.push('./config', '../config');
  for (const t of tries) {
    try {
      const m = require(t);
      if (m && typeof m === 'object' && m.DB_PATH) {
        _cfg = m;
        return _cfg;
      }
    } catch (_) {
      /* 找不到继续试下一个；lab 目录本来就没有 config.js */
    }
  }
  _cfg = { DB_PATH: process.env.XIAOCONG_MEMORY_DB || path.join('C:\\xiaocong', 'memory', 'memory.db') };
  return _cfg;
}

function dbPathOf(opts = {}) {
  return opts.dbPath || loadCfg().DB_PATH;
}

function err(code, message) {
  return { ok: false, isError: true, code, message };
}

// ---------------------------------------------------------------------------
// 审计：一行一条 JSON，字段固定 {ts, op, id, kind, basis, source, by, reason}
// ---------------------------------------------------------------------------
function auditPath(dbPath, opts = {}) {
  return opts.auditPath || process.env.XIAOCONG_MEMORY_AUDIT || path.join(path.dirname(dbPath), AUDIT_FILE);
}

/**
 * 追加一行审计。永远不抛错：写不进去就 console.error 一行（主操作继续）。
 * @returns {boolean} 是否写成功
 */
function auditEvent(dbPath, event, opts = {}) {
  const file = auditPath(dbPath, opts);
  const row = {
    ts: new Date().toISOString(),
    op: event.op,
    id: event.id === undefined ? null : event.id,
    kind: event.kind === undefined ? null : event.kind,
    basis: event.basis === undefined ? null : event.basis,
    source: event.source === undefined ? null : event.source,
    by: event.by === undefined ? null : event.by,
    reason: event.reason === undefined ? null : event.reason,
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
    return true;
  } catch (e) {
    console.error(`[memory] 审计写入失败（${e.message}）：op=${row.op} id=${row.id} file=${file}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// 注入守卫：lib/guard.mjs（ESM，单一真相源）
// ---------------------------------------------------------------------------
let _guard = null;
let _guardSyncTried = false;
let _guardLoading = null;
const _guardErrors = [];

function guardCandidates() {
  const out = [];
  if (process.env.XIAOCONG_GUARD) out.push(process.env.XIAOCONG_GUARD);
  out.push('../lib/guard.mjs', './guard.mjs', './lib/guard.mjs');
  return out;
}

function guardErrorText() {
  return _guardErrors.length ? _guardErrors.slice(0, 3).join('; ') : '未尝试加载';
}

/** 同步路径：Node ≥22.12 的 require(ESM)。成功则缓存，失败返回 null。 */
function tryLoadGuardSync() {
  if (_guard) return _guard;
  if (_guardSyncTried) return null;
  _guardSyncTried = true;
  for (const c of guardCandidates()) {
    try {
      const m = require(c);
      if (m && typeof m.scanInjection === 'function' && typeof m.rejectMessage === 'function') {
        _guard = m;
        return m;
      }
      _guardErrors.push(`${c}: 没有 scanInjection`);
    } catch (e) {
      _guardErrors.push(`${c}: ${e && (e.code || e.message)}`);
    }
  }
  return null;
}

/**
 * 异步预热：同步 require 不通时（老 Node / 装载顺序问题）进程启动调一次。
 * 用法：await require('./memory-v2.cjs').initGuard()
 */
function initGuard() {
  if (_guard) return Promise.resolve(_guard);
  if (_guardLoading) return _guardLoading;
  _guardSyncTried = true;
  _guardLoading = (async () => {
    for (const c of guardCandidates()) {
      try {
        const abs = path.isAbsolute(c) ? c : path.resolve(__dirname, c);
        const m = await import(pathToFileURL(abs).href);
        if (m && typeof m.scanInjection === 'function' && typeof m.rejectMessage === 'function') {
          _guard = m;
          return m;
        }
        _guardErrors.push(`${c}: 没有 scanInjection`);
      } catch (e) {
        _guardErrors.push(`${c}: ${e && (e.code || e.message)}`);
      }
    }
    return null;
  })();
  return _guardLoading;
}

// ---------------------------------------------------------------------------
// 库
// ---------------------------------------------------------------------------
function openDb(dbPath, opts = {}) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    // 运行时用 WAL（并发读 + 崩溃安全）；建空态样板时可以关掉，免得留下 -wal/-shm 两件套
    db.exec(opts.wal === false ? 'PRAGMA journal_mode = DELETE' : 'PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = FULL');
    db.exec(SCHEMA_SQL);
    const cols = db.prepare('PRAGMA table_info(memories)').all().map((c) => c.name);
    const missing = REQUIRED_COLUMNS.filter((c) => !cols.includes(c));
    if (missing.length) {
      const e = new Error(
        `记忆库缺少 v3 列（${missing.join(', ')}）：先跑 memory/migrate.mjs --db <memory.db> --apply`
      );
      e.code = 'MIGRATION_REQUIRED';
      throw e;
    }
    db.exec(POST_SCHEMA_SQL);
    db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES ('schema','three-modules.memory/1')").run();
    db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES ('created_at',?)").run(new Date().toISOString());
    return db;
  } catch (e) {
    try {
      db.close();
    } catch (_) {
      /* 关不掉就算了，别再盖掉原错误 */
    }
    throw e;
  }
}

// 去重键：NFKC + 小写 + 空白折叠，保留标点（与 PC 侧 norm_key 口径一致）
function normKey(subject, content) {
  const n = (s) => String(s).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  return n(subject) + '\u001f' + n(content);
}

function escLike(s) {
  return s.replace(/[\\%_]/g, (m) => '\\' + m);
}

/** subjects.key 的规范化：NFKC + 小写 + 去掉所有空白（设计稿 §三："xx家的猫" ≠ "橘猫"）。 */
function normSubjectKey(name) {
  return String(name == null ? '' : name)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, '');
}

function tableCols(db, tableName) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map((c) => c.name));
  } catch (_) {
    return new Set();
  }
}

const VISIBILITY_GROUP_RE = /^group:(\d{3,20})$/;
const VISIBILITY_RANK = { public: 0, group: 1, owner_private: 2, private: 3 };

function normalizeSubjectVisibility(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (s === 'public' || s === 'owner_private' || s === 'private') return s;
  const m = s.match(VISIBILITY_GROUP_RE);
  if (m) return 'group:' + m[1];
  return null;
}

function visibilityRankOf(vis) {
  if (!vis) return VISIBILITY_RANK.private;
  if (vis === 'public') return VISIBILITY_RANK.public;
  if (vis === 'owner_private') return VISIBILITY_RANK.owner_private;
  if (VISIBILITY_GROUP_RE.test(vis)) return VISIBILITY_RANK.group;
  return VISIBILITY_RANK.private;
}

/**
 * 可见域只收紧不放宽：private(3) > owner_private(2) > group:<id>(1) > public(0)。
 * 两个不同群 group:A 与 group:B 发生交叉时，收紧为 private。
 * person 主体默认不放宽为 public。
 */
function mergeSubjectVisibility(currentVis, incomingVis, subjectType) {
  const cur = normalizeSubjectVisibility(currentVis) || 'private';
  const inc = normalizeSubjectVisibility(incomingVis);
  const typeNorm = String(subjectType || '').toLowerCase();
  if (!inc) {
    return typeNorm === 'person' && cur === 'public' ? 'private' : cur;
  }
  if (VISIBILITY_GROUP_RE.test(cur) && VISIBILITY_GROUP_RE.test(inc) && cur !== inc) {
    return 'private';
  }
  const rCur = visibilityRankOf(cur);
  const rInc = visibilityRankOf(inc);
  let merged = rInc >= rCur ? inc : cur;
  if (typeNorm === 'person' && merged === 'public') {
    merged = 'private';
  }
  return merged;
}

function normalizeEvidenceEpisodeIds(raw) {
  const arr = Array.isArray(raw) ? raw : raw === undefined || raw === null || raw === '' ? [] : [raw];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    if (item === undefined || item === null) continue;
    if (typeof item === 'number') {
      if (Number.isInteger(item) && item > 0) {
        const key = 'n:' + item;
        if (!seen.has(key)) {
          seen.add(key);
          out.push(item);
        }
      }
      continue;
    }
    const s = String(item).trim();
    if (!s || s === '0') continue;
    if (/^[1-9]\d*$/.test(s)) {
      const num = Number(s);
      const key = 'n:' + num;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(num);
      }
    } else {
      const key = 's:' + s;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(s.slice(0, 120));
      }
    }
  }
  return out.slice(0, 32);
}

/**
 * 引用保活：仅更新 last_access 与 access_count，绝不用于抬高检索排名。
 */
function touchMemoryAccess(db, ids, nowIso) {
  if (!Array.isArray(ids) || ids.length === 0) return;
  try {
    const cols = tableCols(db, 'memories');
    if (!cols.has('last_access') || !cols.has('access_count')) return;
    const stmt = db.prepare(
      "UPDATE memories SET last_access = ?, access_count = COALESCE(access_count, 0) + 1 WHERE id = ? AND status = 'active'"
    );
    for (const id of ids) {
      const n = Number(id);
      if (Number.isInteger(n) && n > 0) {
        stmt.run(nowIso, n);
      }
    }
  } catch (_) {
    // 只读检索场景下遇到写锁等异常时静默吞掉，绝不影响查询结果返回
  }
}

function parseJsonArray(raw) {
  if (Array.isArray(raw)) return raw.slice();
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch (_) {
    return [];
  }
}

/** 主体类型：合法值原样（小写），非法/缺失返回 null（由调用方决定兜底还是拒写）。 */
function normalizeSubjectType(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const t = String(raw).trim().toLowerCase();
  return SUBJECT_TYPES.includes(t) ? t : null;
}

/** QQ 号/UIN 统一成字符串（去掉空白；数字或数字串都接受）。 */
function normUin(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim().replace(/\s+/g, '');
  return s === '' ? null : s;
}

/**
 * cues 抽取：中文 2-gram + 英文词 + 数字/ID，去停用词、去重、最多 12 个。
 * 只做"撞线索"用的粗特征，不追求分词正确；坏输入一律返回 []（绝不抛）。
 *
 * 配额（为什么不是"中文排满 12 个就完事"）：中文里 2-gram 极多，长句一段就能吃光上限，
 * 结果英文名/QQ 号/日期这类**硬 ID 线索**全被挤掉。所以中文 2-gram 先占 8 格，
 * 英文词与数字优先插进来，剩下的格再回填中文 2-gram —— 类别顺序仍按设计稿。
 */
function extractCues(text, max = MAX_CUES) {
  const cap = Math.max(1, Math.min(Number(max) || MAX_CUES, MAX_CUE_SCAN));
  const s = String(text == null ? '' : text).normalize('NFKC');
  if (!s.trim()) return [];
  const zh = [];
  const en = [];
  const num = [];
  const isStopChar = (ch) => CUE_CHAR_STOP.has(ch);
  const keep = (raw, bucket, options = {}) => {
    const w = String(raw == null ? '' : raw).trim();
    if (w.length < 2) return;
    const k = w.toLowerCase();
    if (options.en ? CUE_STOP_EN.has(k) : CUE_STOP.has(k)) return;
    if (bucket.some((x) => x.toLowerCase() === k)) return;
    bucket.push(w);
  };
  // 1) 中文 2-gram（连续汉字串切片；两个字都是停用单字就丢）
  for (const m of s.matchAll(/[\u3400-\u9fff]+/g)) {
    const run = m[0];
    if (run.length === 2) {
      if (!(isStopChar(run[0]) && isStopChar(run[1]))) keep(run, zh);
      continue;
    }
    for (let i = 0; i + 2 <= run.length; i++) {
      const g = run.slice(i, i + 2);
      if (isStopChar(g[0]) && isStopChar(g[1])) continue;
      keep(g, zh);
    }
  }
  // 2) 英文词（≥2 字母，允许中间有数字/下划线）
  for (const m of s.matchAll(/[A-Za-z][A-Za-z0-9_'-]{1,23}/g)) keep(m[0], en, { en: true });
  // 3) 数字 / ID（≥2 位）
  for (const m of s.matchAll(/\d{2,}/g)) keep(m[0], num);

  const out = [];
  const seen = new Set();
  const emit = (list, quota) => {
    let n = 0;
    for (const w of list) {
      if (out.length >= cap || n >= quota) break;
      const k = w.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(w);
      n++;
    }
  };
  const zhQuota = cap >= 4 ? Math.max(1, Math.min(8, cap - 2)) : cap;
  emit(zh, zhQuota);
  emit(en, cap);
  emit(num, cap);
  emit(zh, cap);
  return out;
}

function rowToMemory(r) {
  const inferred = r.subject_inferred === undefined ? 0 : Number(r.subject_inferred) || 0;
  return {
    id: Number(r.id),
    // subject 保持显示名（旧查询/旧代码照旧能读）；主体身份以 subject_key 为准
    subject: r.subject === undefined || r.subject === null ? (r.subject_name || null) : r.subject,
    content: r.content,
    kind: r.kind,
    created_at: r.created_at,
    basis: r.basis || DEFAULT_BASIS,
    subject_key: r.subject_key === undefined ? null : r.subject_key,
    subject_type: r.subject_type === undefined ? null : r.subject_type,
    subject_inferred: inferred === 1,
    extra_subjects: parseJsonArray(r.extra_subjects),
    speaker_uin: r.speaker_uin === undefined ? null : r.speaker_uin,
    speaker_name: r.speaker_name === undefined ? null : r.speaker_name,
    cues: parseJsonArray(r.cues),
    evidence_episode_ids: r.evidence_episode_ids === undefined ? [] : normalizeEvidenceEpisodeIds(parseJsonArray(r.evidence_episode_ids)),
  };
}

function normBasis(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_BASIS;
  return String(raw).trim().toLowerCase();
}

function normBy(src, opts) {
  return String((src && src.by) || opts.by || 'xiaocong');
}

function normReason(raw) {
  const s = String(raw === undefined || raw === null ? '' : raw).trim();
  return s ? s.slice(0, MAX_TRASH_REASON) : '未注明原因';
}

// ---------------------------------------------------------------------------
// 主体档案（subjects）：写时自动建档，显示名/类型只补不覆盖
// ---------------------------------------------------------------------------
/**
 * 建/更新一个主体。已存在时：type 只做"thing → 显式类型"的升级（不拿默认值盖掉她判的类型），
 * qq_uin / owner_key / note 只填空值，last_seen 更新。永不抛（调用方在事务里，出错要能回滚）。
 * input.key 可选：改名后显示名的规范化和 key 不再一致（key 是身份，name 是显示名），
 * 调用方（关系端点/别名解析）已经知道该落到哪个 key 时就直接给，别让 key 被名字重新算一遍。
 */
function upsertSubject(db, input, now) {
  const name = String((input && input.name) || '').trim().slice(0, MAX_SUBJECT_NAME);
  const explicitKey = normSubjectKey(input && input.key ? input.key : '');
  const key = explicitKey || normSubjectKey(name);
  if (!key) return null;
  const type = normalizeSubjectType(input && input.type) || DEFAULT_SUBJECT_TYPE;
  const aliases = Array.isArray(input && input.aliases) ? input.aliases : parseJsonArray(input && input.aliases);
  const subCols = tableCols(db, 'subjects');
  const hasVis = subCols.has('visibility');
  const incomingVis = normalizeSubjectVisibility(input && input.visibility);
  const row = db.prepare(hasVis ? 'SELECT key,type,visibility FROM subjects WHERE key = ?' : 'SELECT key,type FROM subjects WHERE key = ?').get(key);
  if (row) {
    const nextType = row.type === DEFAULT_SUBJECT_TYPE && type !== DEFAULT_SUBJECT_TYPE ? type : row.type;
    if (hasVis) {
      const nextVis = mergeSubjectVisibility(row.visibility, incomingVis, nextType);
      db.prepare(
        `UPDATE subjects
            SET name = COALESCE(NULLIF(name, ''), ?1),
                type = ?2,
                qq_uin = COALESCE(qq_uin, ?3),
                owner_key = COALESCE(owner_key, ?4),
                note = COALESCE(note, ?5),
                aliases = ?6,
                last_seen = ?7,
                visibility = ?8
          WHERE key = ?9`
      ).run(name, nextType, normUin(input && input.qqUin), input && input.ownerKey ? String(input.ownerKey) : null, input && input.note ? String(input.note) : null, JSON.stringify(uniqueStrings(parseJsonArray(rowAliasesOf(db, key)).concat(aliases))), now, nextVis, key);
      return { key, name, type: nextType, visibility: nextVis, created: false };
    }
    db.prepare(
      `UPDATE subjects
          SET name = COALESCE(NULLIF(name, ''), ?1),
              type = ?2,
              qq_uin = COALESCE(qq_uin, ?3),
              owner_key = COALESCE(owner_key, ?4),
              note = COALESCE(note, ?5),
              aliases = ?6,
              last_seen = ?7
        WHERE key = ?8`
    ).run(name, nextType, normUin(input && input.qqUin), input && input.ownerKey ? String(input.ownerKey) : null, input && input.note ? String(input.note) : null, JSON.stringify(uniqueStrings(parseJsonArray(rowAliasesOf(db, key)).concat(aliases))), now, key);
    return { key, name, type: nextType, created: false };
  }
  const initVis = type === 'person' ? (incomingVis && incomingVis !== 'public' ? incomingVis : 'private') : (incomingVis || 'private');
  if (hasVis) {
    db.prepare(
      `INSERT INTO subjects (key,name,type,aliases,qq_uin,owner_key,note,first_seen,last_seen,memory_count,visibility)
       VALUES (?,?,?,?,?,?,?,?,?,0,?)`
    ).run(key, name, type, JSON.stringify(uniqueStrings(aliases)), normUin(input && input.qqUin), input && input.ownerKey ? String(input.ownerKey) : null, input && input.note ? String(input.note) : null, now, now, initVis);
    return { key, name, type, visibility: initVis, created: true };
  }
  db.prepare(
    `INSERT INTO subjects (key,name,type,aliases,qq_uin,owner_key,note,first_seen,last_seen,memory_count)
     VALUES (?,?,?,?,?,?,?,?,?,0)`
  ).run(key, name, type, JSON.stringify(uniqueStrings(aliases)), normUin(input && input.qqUin), input && input.ownerKey ? String(input.ownerKey) : null, input && input.note ? String(input.note) : null, now, now);
  return { key, name, type, created: true };
}

function rowAliasesOf(db, key) {
  const r = db.prepare('SELECT aliases FROM subjects WHERE key = ?').get(key);
  return r ? r.aliases : null;
}

function uniqueStrings(list) {
  const out = [];
  const seen = new Set();
  for (const v of list || []) {
    const s = String(v == null ? '' : v).trim();
    if (!s) continue;
    const k = s.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}

/** memory_count 口径：status='active' 且主主体是该 key 的记忆条数（从表里数，不靠累加，天然幂等）。 */
function recountSubject(db, key) {
  const r = db.prepare("SELECT COUNT(*) AS c FROM memories WHERE status = 'active' AND subject_key = ?").get(key);
  const n = Number(r ? r.c : 0);
  db.prepare('UPDATE subjects SET memory_count = ? WHERE key = ?').run(n, key);
  return n;
}

/**
 * 把"她给的写法"解析成 subjects.key：先按 key，再按显示名，最后扫别名。
 * 找不到就把规范化键原样返回（调用方据此判断 NOT_FOUND），绝不猜"应该是哪个"。
 */
function resolveSubjectKey(db, raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  const k = normSubjectKey(s);
  if (!k) return null;
  const direct = db.prepare('SELECT key FROM subjects WHERE key = ?').get(k);
  if (direct) return direct.key;
  const byName = db.prepare('SELECT key FROM subjects WHERE lower(name) = lower(?) LIMIT 1').get(s);
  if (byName) return byName.key;
  for (const row of db.prepare('SELECT key,aliases FROM subjects').all()) {
    for (const a of parseJsonArray(row.aliases)) {
      if (normSubjectKey(a) === k) return row.key;
    }
  }
  return k;
}

function subjectOut(row, extra = {}) {
  if (!row) return null;
  return Object.assign(
    {
      key: row.key,
      name: row.name,
      type: row.type,
      aliases: parseJsonArray(row.aliases),
      qq_uin: row.qq_uin === undefined ? null : row.qq_uin,
      owner_key: row.owner_key === undefined ? null : row.owner_key,
      note: row.note === undefined ? null : row.note,
      first_seen: row.first_seen === undefined ? null : row.first_seen,
      last_seen: row.last_seen === undefined ? null : row.last_seen,
      memory_count: Number(row.memory_count || 0),
      ...(row.visibility !== undefined ? { visibility: row.visibility || 'private' } : {}),
    },
    extra
  );
}

// 记忆行统一取这些列（含主体显示名/类型 join），免得每处手写一遍
function memorySelectSql(db) {
  const cols = tableCols(db, 'memories');
  const evExpr = cols.has('evidence_episode_ids') ? 'm.evidence_episode_ids' : 'NULL AS evidence_episode_ids';
  return `SELECT m.id, m.subject, m.content, m.kind, m.created_at, m.basis,
         m.subject_key, m.extra_subjects, m.speaker_uin, m.speaker_name, m.subject_inferred, m.cues,
         ${evExpr},
         s.name AS subject_name, s.type AS subject_type
    FROM memories m LEFT JOIN subjects s ON s.key = m.subject_key`;
}

// ---------------------------------------------------------------------------
// 写
// ---------------------------------------------------------------------------
function memoryWrite(input, opts = {}) {
  const dbPath = dbPathOf(opts);
  const src = input || {};
  const content = src.content;
  const by = normBy(src, opts);

  if (typeof content !== 'string' || content.length === 0) {
    return err('VALIDATION', '内容为空，这条记忆没有写成。');
  }
  if (Array.from(content).length > MAX_CONTENT) {
    return err('VALIDATION', `内容超过 ${MAX_CONTENT} 字，这条记忆没有写成。`);
  }
  const kind = src.kind || 'event';
  const sensitivity = src.sensitivity || 'private';
  const importance = src.importance === undefined ? 0.5 : Number(src.importance);
  const source = src.source || (opts.viaCli ? 'cli' : 'tool');
  const basis = normBasis(src.basis);

  if (!KINDS.includes(kind)) return err('VALIDATION', `kind 不合法（${kind}），这条记忆没有写成。`);
  if (!SENS.includes(sensitivity)) return err('VALIDATION', `sensitivity 不合法（${sensitivity}），这条记忆没有写成。`);
  if (!Number.isFinite(importance) || importance < 0 || importance > 1) {
    return err('VALIDATION', 'importance 必须在 0–1 之间，这条记忆没有写成。');
  }
  if (!BASIS.includes(basis)) {
    auditEvent(dbPath, { op: 'rejected', id: null, kind, basis: null, source, by, reason: `basis_invalid:${String(src.basis)}` }, opts);
    return err('VALIDATION', `basis 只能是 ${BASIS.join(' / ')}（收到 ${JSON.stringify(src.basis)}），这条记忆没有写成。`);
  }

  // 注入闸：在所有校验之后、开库之前（不碰库、不加锁）
  let guard = tryLoadGuardSync();
  if (!guard) {
    if (process.env.XIAOCONG_GUARD_FAIL_OPEN === '1') {
      console.error('[memory] 注入守卫不可用，XIAOCONG_GUARD_FAIL_OPEN=1 已放行本次写入（内容未扫描）。');
    } else {
      auditEvent(dbPath, { op: 'rejected', id: null, kind, basis, source, by, reason: 'guard_unavailable' }, opts);
      return err(
        'GUARD_UNAVAILABLE',
        `注入守卫没加载成功（${guardErrorText()}），这条记忆没有写成。修好 guard.mjs 后重启即可；应急可设 XIAOCONG_GUARD_FAIL_OPEN=1。`
      );
    }
  }
  if (guard) {
    let verdict;
    try {
      verdict = guard.scanInjection(content);
    } catch (e) {
      auditEvent(dbPath, { op: 'rejected', id: null, kind, basis, source, by, reason: 'guard_error' }, opts);
      return err('GUARD_UNAVAILABLE', `注入守卫执行失败（${e.message}），这条记忆没有写成。`);
    }
    if (verdict && verdict.blocked) {
      const rule = verdict.rule || 'unknown';
      const message = guard.rejectMessage(rule);
      // 拒写审计只记规则，不记正文（正文可能含私聊内容，别再抄一份进日志）
      auditEvent(dbPath, { op: 'rejected', id: null, kind, basis, source, by, reason: rule }, opts);
      return { ok: false, isError: true, code: 'INJECTION_BLOCKED', rule, message };
    }
  }

  // ---- 主体 / 说话人分离（v3 根因修复：绝对不再把说话人硬塞进 subject）----
  const nameOf = (v) => String(v === undefined || v === null ? '' : v).trim().slice(0, MAX_SUBJECT_NAME);
  const speakerName = nameOf(src.speakerName === undefined ? opts.speakerName : src.speakerName);
  const speakerUin = normUin(src.speakerUin === undefined ? opts.speakerUin : src.speakerUin);
  let subjectName = nameOf(src.subject);
  let subjectInferred = 0;
  if (!subjectName) {
    if (!speakerName) {
      auditEvent(dbPath, { op: 'rejected', id: null, kind, basis, source, by, reason: 'subject_required' }, opts);
      return {
        ok: false,
        isError: true,
        code: 'SUBJECT_REQUIRED',
        message:
          '这条记忆没写成：不知道它讲的是谁/什么。请传 subject（主体名，例如 "橘猫"、"主人"、"路边那棵大树"）+ subjectType；' +
          '若确实是在说说话人本人，至少传 speakerName（会标 subject_inferred:true）。代码不再默认记到"主人"名下。',
      };
    }
    subjectName = speakerName;
    subjectInferred = 1;
  }
  const typeRaw = normalizeSubjectType(src.subjectType);
  if (src.subjectType !== undefined && src.subjectType !== null && src.subjectType !== '' && !typeRaw) {
    return err('VALIDATION', `subjectType 不合法（${String(src.subjectType)}），只能是 ${SUBJECT_TYPES.join(' / ')}，这条记忆没有写成。`);
  }
  // 主体是"拿说话人兜底"来的 → 那必然是个人；她显式给 subject 却没给类型 → 按设计稿落 thing
  let subjectType = typeRaw || (subjectInferred ? 'person' : DEFAULT_SUBJECT_TYPE);
  let subjectKey = normSubjectKey(subjectName);
  if (!subjectKey) return err('SUBJECT_REQUIRED', '主体名规范化后为空，这条记忆没有写成。');

  // 次要主体（extra_subjects）：记忆里还提到谁/什么，只记 key，不改变主主体
  const extraIn = Array.isArray(src.extraSubjects)
    ? src.extraSubjects
    : typeof src.extraSubjects === 'string' && src.extraSubjects.trim() !== ''
      ? [src.extraSubjects]
      : [];
  const extras = [];
  for (const item of extraIn) {
    if (extras.length >= MAX_EXTRA_SUBJECTS) break;
    let rawName = '';
    let rawType = null;
    if (typeof item === 'string') rawName = item;
    else if (item && typeof item === 'object') {
      rawName = item.name || item.key || '';
      rawType = normalizeSubjectType(item.type);
    }
    const nm = nameOf(rawName);
    const nk2 = normSubjectKey(nm);
    if (!nk2 || nk2 === subjectKey) continue;
    if (extras.some((e) => e.key === nk2)) continue;
    extras.push({ key: nk2, name: nm, type: rawType || DEFAULT_SUBJECT_TYPE });
  }

  // cues：显式传了就按传的（空数组 = 明确不要线索）；没传就按规则抽
  let cues;
  if (src.cues === undefined || src.cues === null || src.cues === '') {
    cues = extractCues(content);
  } else if (Array.isArray(src.cues)) {
    cues = uniqueStrings(src.cues).slice(0, MAX_CUES);
  } else if (typeof src.cues === 'string') {
    const t = src.cues.trim();
    cues = uniqueStrings(t.startsWith('[') ? parseJsonArray(t) : t.split(/[,，;；\s]+/)).slice(0, MAX_CUES);
  } else {
    cues = [];
  }

  const evidenceIds = normalizeEvidenceEpisodeIds(
    src.evidenceEpisodeIds !== undefined ? src.evidenceEpisodeIds : (src.sourceEpisodeId !== undefined ? src.sourceEpisodeId : src.evidenceIds)
  );
  const explicitSubjectVis = normalizeSubjectVisibility(src.subjectVisibility !== undefined ? src.subjectVisibility : src.visibility);
  const derivedSubjectVis = explicitSubjectVis || (sensitivity === 'private' ? 'private' : (subjectType === 'person' ? 'private' : 'public'));

  // encode_*（情绪编码）：只接受她给的数字；不传就不写该列（落库时用 DB 默认，不瞎编）
  const numOrNull = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
  const strength = numOrNull(src.strength);
  const arousal = numOrNull(src.arousal);
  const valence = numOrNull(src.valence);
  if (strength !== null && (!Number.isFinite(strength) || strength < 0 || strength > 1)) {
    return err('VALIDATION', 'strength 必须在 0–1 之间，这条记忆没有写成。');
  }
  if (arousal !== null && (!Number.isFinite(arousal) || arousal < 0 || arousal > 1)) {
    return err('VALIDATION', 'arousal 必须在 0–1 之间，这条记忆没有写成。');
  }
  // 效价按列注释是 -1..1（负面额外加权），不是 0..1
  if (valence !== null && (!Number.isFinite(valence) || valence < -1 || valence > 1)) {
    return err('VALIDATION', 'valence 必须在 -1–1 之间，这条记忆没有写成。');
  }

  let db;
  try {
    db = openDb(dbPath);
  } catch (e) {
    return err('MEMORY_UNAVAILABLE', `记忆库打不开（${e.message}），这条记忆没有写成。`);
  }

  try {
    // v4 纠正入口闭环：主体名先解析到已有主体（key / 显示名 / 别名）。
    // 改名或加别名之后，"以后说老槐树"依然记到同一个主体，不会在下一轮悄悄长出一个新的。
    const resolvedSubject = resolveSubjectKey(db, subjectName);
    const resolvedRow = resolvedSubject ? db.prepare('SELECT key,name,type FROM subjects WHERE key = ?').get(resolvedSubject) : null;
    if (resolvedRow) {
      subjectKey = resolvedRow.key;
      subjectName = resolvedRow.name;
      if (!typeRaw) subjectType = normalizeSubjectType(resolvedRow.type) || subjectType;
    }
    const nk = normKey(subjectName, content);
    const memCols = tableCols(db, 'memories');
    const hasEvidenceCol = memCols.has('evidence_episode_ids');
    const hit = db.prepare(
      hasEvidenceCol
        ? 'SELECT id,basis,status,trashed_at,subject_key,subject_inferred,evidence_episode_ids FROM memories WHERE norm_key = ?'
        : 'SELECT id,basis,status,trashed_at,subject_key,subject_inferred FROM memories WHERE norm_key = ?'
    ).get(nk);
    if (hit) {
      const id = Number(hit.id);
      let mergedEvidence = hasEvidenceCol ? normalizeEvidenceEpisodeIds(parseJsonArray(hit.evidence_episode_ids)) : [];
      if (hasEvidenceCol && evidenceIds.length > 0) {
        const nextEv = normalizeEvidenceEpisodeIds(mergedEvidence.concat(evidenceIds));
        if (JSON.stringify(nextEv) !== JSON.stringify(mergedEvidence)) {
          try {
            db.prepare('UPDATE memories SET evidence_episode_ids = ?, updated_at = ? WHERE id = ?').run(
              JSON.stringify(nextEv),
              new Date().toISOString(),
              id
            );
            mergedEvidence = nextEv;
          } catch (_) {
            /* 补证据失败不影响重复判定 */
          }
        }
      }
      // 旧行（迁移前写的）subject_key 可能还是空：这次写入顺手把主体归属补齐，不插新行也不丢信息
      let hitSubject = hit.subject_key;
      if (!hitSubject) {
        try {
          db.exec('BEGIN IMMEDIATE');
          upsertSubject(db, { key: subjectKey, name: subjectName, type: subjectType, qqUin: subjectType === 'person' ? speakerUin : null }, new Date().toISOString());
          db.prepare(
            `UPDATE memories SET subject_key = ?, subject = ?, speaker_name = COALESCE(NULLIF(speaker_name, ''), ?), subject_inferred = ?
              WHERE id = ?`
          ).run(subjectKey, subjectName, speakerName || null, subjectInferred, id);
          recountSubject(db, subjectKey);
          db.exec('COMMIT');
          hitSubject = subjectKey;
        } catch (_) {
          try {
            db.exec('ROLLBACK');
          } catch (__) {
            /* 补齐失败不影响"重复"这个结论 */
          }
          hitSubject = subjectKey;
        }
      }
      // norm_key 的唯一索引是全表口径，墓碑行也占着这个键：不能"再插一条新的"，只能提示恢复。
      if (hit.status === 'archived') {
        return {
          ok: true,
          id,
          duplicate: true,
          archived: true,
          basis: hit.basis || DEFAULT_BASIS,
          subject: subjectName,
          subject_key: hitSubject,
          subject_type: subjectType,
          subject_inferred: Boolean(Number(hit.subject_inferred) === 1 || subjectInferred),
          message: `已存在相同记忆（id=${id}），它已被移入回收站；要它重新可见请用 restore(${id})。`,
        };
      }
      return {
        ok: true,
        id,
        duplicate: true,
        basis: hit.basis || DEFAULT_BASIS,
        subject: subjectName,
        subject_key: hitSubject,
        subject_type: subjectType,
        subject_inferred: Boolean(Number(hit.subject_inferred) === 1 || subjectInferred),
        evidence_episode_ids: mergedEvidence,
        message: `已存在相同记忆（id=${id}）；主体缺席的旧行顺手补齐了主体归属。`,
      };
    }
    const now = new Date().toISOString();
    const at = typeof src.at === 'string' && src.at.trim() ? src.at.trim() : now;
    // DB 里这三列是 NOT NULL DEFAULT（第二批迁移加的），所以"不传"= 不覆盖默认值，而不是写 NULL
    const encStrength = strength === null ? 0.5 : strength;
    const encArousal = arousal === null ? 0 : arousal;
    const encValence = valence === null ? 0 : valence;
    let id = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      upsertSubject(
        db,
        {
          // key 显式给：改名后显示名的规范键和身份键不再一致，不能让 upsert 拿名字重算 key 又建一个
          key: subjectKey,
          name: subjectName,
          type: subjectType,
          qqUin: subjectType === 'person' ? speakerUin : null,
          ownerKey: src.ownerKey,
          note: src.subjectNote,
          visibility: derivedSubjectVis,
        },
        now
      );
      for (const e of extras) {
        // 次要主体也走一遍别名解析：记忆里提到"老槐树"就是那棵大树，别再建一个主体
        const rk = resolveSubjectKey(db, e.name);
        const rrow = rk ? db.prepare('SELECT key,name,type FROM subjects WHERE key = ?').get(rk) : null;
        if (rrow) {
          e.key = rrow.key;
          e.name = rrow.name;
          if (e.type === DEFAULT_SUBJECT_TYPE) e.type = normalizeSubjectType(rrow.type) || e.type;
        }
        upsertSubject(db, { name: e.name, type: e.type, key: e.key }, now);
      }
      const insertCols = [
        'subject','content','kind','sensitivity','importance','about_self','status','norm_key','source','created_at','updated_at','basis',
        'subject_key','extra_subjects','speaker_uin','speaker_name','subject_inferred','cues','encode_strength','encode_arousal','encode_valence'
      ];
      const insertVals = [
        subjectName,
        content,
        kind,
        sensitivity,
        importance,
        src.about_self ? 1 : 0,
        'active',
        nk,
        source,
        at,
        now,
        basis,
        subjectKey,
        extras.length ? JSON.stringify(extras.map((e) => e.key)) : null,
        speakerUin,
        speakerName || null,
        subjectInferred,
        JSON.stringify(cues),
        encStrength,
        encArousal,
        encValence
      ];
      if (hasEvidenceCol) {
        insertCols.push('evidence_episode_ids');
        insertVals.push(evidenceIds.length ? JSON.stringify(evidenceIds) : null);
      }
      const info = db
        .prepare(
          `INSERT INTO memories (${insertCols.join(',')}) VALUES (${insertCols.map(() => '?').join(',')})`
        )
        .run(...insertVals);
      id = Number(info.lastInsertRowid);
      recountSubject(db, subjectKey);
      for (const e of extras) recountSubject(db, e.key);
      db.exec('COMMIT');
    } catch (e) {
      try {
        db.exec('ROLLBACK');
      } catch (_) {
        /* 回滚失败也别盖掉原错误 */
      }
      return err('WRITE_FAILED', `写入失败（${e.message}），这条记忆没有写成。`);
    }

    // 逐字回读：读不回来就等于没写成
    const back = db.prepare('SELECT content,basis,subject_key,speaker_name,cues,subject_inferred FROM memories WHERE id = ?').get(id);
    if (!back || back.content !== content) {
      return err('READBACK_FAILED', `写入后回读不一致（id=${id}），这条记忆没有写成。`);
    }
    if (back.basis !== basis) {
      return err('READBACK_FAILED', `写入后回读 basis 不一致（id=${id}，期望 ${basis}，实际 ${back.basis}）。`);
    }
    if (back.subject_key !== subjectKey) {
      return err('READBACK_FAILED', `写入后回读 subject_key 不一致（id=${id}，期望 ${subjectKey}，实际 ${back.subject_key}）。`);
    }
    auditEvent(dbPath, { op: 'write', id, kind, basis, source, by, reason: null }, opts);
    const sha256 = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
    return {
      ok: true,
      id,
      duplicate: false,
      basis,
      sha256,
      subject: subjectName,
      subject_key: subjectKey,
      subject_type: subjectType,
      subject_inferred: subjectInferred === 1,
      extra_subjects: extras.map((e) => e.key),
      speaker_name: speakerName || null,
      speaker_uin: speakerUin,
      cues,
      evidence_episode_ids: evidenceIds,
      encoding: { strength: encStrength, arousal: encArousal, valence: encValence, provided: { strength: strength !== null, arousal: arousal !== null, valence: valence !== null } },
      message: `已写入 id=${id}，并已逐字回读校验。主体=${subjectName}（${subjectType}${subjectInferred === 1 ? '，由说话人兜底推断' : ''}）。`,
    };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// 读（只取 status='active'，墓碑检索不到）
// ---------------------------------------------------------------------------
function memorySearch(query, limit = 10, opts = {}) {
  const dbPath = dbPathOf(opts);
  if (typeof query !== 'string' || query.trim() === '') return [];
  const lim = Math.max(1, Math.min(Number(limit) || 10, 50));
  let db;
  try {
    db = openDb(dbPath);
  } catch (e) {
    warnOnce(e);
    // 空库不抛异常：查不到就是空
    return [];
  }
  try {
    const q = query.normalize('NFKC').trim();
    const pat = '%' + escLike(q) + '%';
    const wantKey = opts.subjectKey ? resolveSubjectKey(db, opts.subjectKey) : null;
    const wantSpeakerUin = normUin(opts.speakerUin);
    const wantSpeakerName = String(opts.speakerName === undefined || opts.speakerName === null ? '' : opts.speakerName).trim();
    const includeOthers = opts.includeOthers !== false;
    // 多取一些再按"主体优先"重排：SQL 的 LIMIT 只负责圈候选，真正的顺序在 JS 里定
    const fetchLim = Math.min(Math.max(lim * 5, 60), 400);
    const rows = db
      .prepare(
        `${memorySelectSql(db)}
          WHERE m.status = 'active'
            AND (m.content LIKE ?1 ESCAPE '\\' OR m.subject LIKE ?2 ESCAPE '\\' OR m.cues LIKE ?3 ESCAPE '\\')
          ORDER BY m.created_at DESC, m.id DESC
          LIMIT ?4`
      )
      .all(pat, pat, pat, fetchLim);
    const qLower = q.toLowerCase();
    const qtokens = new Set(extractCues(q, MAX_CUE_SCAN).map((t) => t.toLowerCase()));
    const scoreOf = (r) => {
      let score = 0;
      // 1) 命中她问的那个主体 → 最前（"围绕展开"）
      if (wantKey && r.subject_key === wantKey) score += 1000;
      // 2) 命中当前说话人 → 次之（"这是你自己的事"）
      const rowUin = normUin(r.speaker_uin);
      if (wantSpeakerUin && rowUin === wantSpeakerUin) score += 300;
      else if (!wantSpeakerUin && wantSpeakerName && r.speaker_name === wantSpeakerName) score += 300;
      // 3) cues 撞词 → 加分
      let hits = 0;
      for (const c of parseJsonArray(r.cues)) {
        const cl = String(c).toLowerCase();
        if (!cl) continue;
        if (cl === qLower) hits += 3;
        else if (cl.length >= 2 && (qLower.includes(cl) || qtokens.has(cl))) hits += 1;
      }
      if (hits) score += Math.min(100, 25 * hits);
      return score;
    };
    // 4) includeOthers=false 时只留这个主体自己的（默认 true：别人的也返回，但带主体标注）
    let scored = rows.map((r) => ({ r, score: scoreOf(r) }));
    if (wantKey && includeOthers === false) scored = scored.filter((x) => x.r.subject_key === wantKey);
    // 铁律（防错记忆滚雪球）：排序严禁引用 access_count / last_access；引用仅作保活，不抬高检索排名。
    scored.sort(
      (a, b) =>
        b.score - a.score ||
        String(b.r.created_at || '').localeCompare(String(a.r.created_at || '')) ||
        Number(b.r.id) - Number(a.r.id)
    );
    const finalItems = scored.slice(0, lim).map((x) => rowToMemory(x.r));
    if (opts.touch !== false && finalItems.length > 0) {
      touchMemoryAccess(db, finalItems.map((m) => m.id), new Date().toISOString());
    }
    return finalItems;
  } finally {
    db.close();
  }
}

function memoryGet(id, opts = {}) {
  const dbPath = dbPathOf(opts);
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) {
    return { ok: true, memory: null, code: 'NOT_FOUND' };
  }
  let db;
  try {
    db = openDb(dbPath);
  } catch (e) {
    return err('MEMORY_UNAVAILABLE', `记忆库打不开（${e.message}），这条记忆没有读到。`);
  }
  try {
    const r = db.prepare(`${memorySelectSql(db)} WHERE m.id = ?`).get(n);
    if (!r) return { ok: true, memory: null, code: 'NOT_FOUND' };
    if (opts.touch !== false) {
      const st = db.prepare('SELECT status FROM memories WHERE id = ?').get(n);
      if (st && st.status === 'active') {
        touchMemoryAccess(db, [n], new Date().toISOString());
      }
    }
    return { ok: true, memory: rowToMemory(r) };
  } finally {
    db.close();
  }
}

function memoryStats(opts = {}) {
  const dbPath = dbPathOf(opts);
  let db;
  try {
    db = openDb(dbPath, { wal: opts.wal });
  } catch (e) {
    return { ok: false, isError: true, code: 'MEMORY_UNAVAILABLE', message: `记忆库打不开（${e.message}），统计没有读到。` };
  }
  try {
    const total = Number(db.prepare('SELECT count(*) AS c FROM memories').get().c);
    const maxId = Number(db.prepare('SELECT coalesce(max(id),0) AS m FROM memories').get().m);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((r) => r.name);
    const active = Number(db.prepare("SELECT count(*) AS c FROM memories WHERE status='active'").get().c);
    const trashed = Number(db.prepare('SELECT count(*) AS c FROM memories WHERE trashed_at IS NOT NULL').get().c);
    const byBasis = {};
    for (const r of db.prepare('SELECT basis, count(*) AS c FROM memories GROUP BY basis ORDER BY basis').all()) {
      byBasis[r.basis || DEFAULT_BASIS] = Number(r.c);
    }
    // v3 统计：主体数、各类型主体数、还没有主体的记忆（迁移前的旧数据）、经历条数
    const subjects = Number(db.prepare('SELECT count(*) AS c FROM subjects').get().c);
    const subjectTypes = {};
    for (const r of db.prepare('SELECT type, count(*) AS c FROM subjects GROUP BY type ORDER BY type').all()) {
      subjectTypes[r.type] = Number(r.c);
    }
    const withoutSubject = Number(db.prepare('SELECT count(*) AS c FROM memories WHERE subject_key IS NULL').get().c);
    // v4：关系条数 + 按关系词分布（表由 SCHEMA_SQL 保证存在）
    const links = Number(db.prepare('SELECT count(*) AS c FROM subject_links').get().c);
    const linkRelations = {};
    for (const r of db.prepare('SELECT relation, count(*) AS c FROM subject_links GROUP BY relation ORDER BY relation').all()) {
      linkRelations[r.relation] = Number(r.c);
    }
    let episodes = null;
    try {
      episodes = Number(db.prepare('SELECT count(*) AS c FROM episodes').get().c);
    } catch (_) {
      episodes = null;
    }
    let skills = null;
    try {
      const sTotal = Number(db.prepare('SELECT count(*) AS c FROM skills').get().c);
      const sActive = Number(db.prepare('SELECT count(*) AS c FROM skills WHERE stale_at IS NULL').get().c);
      skills = { total: sTotal, active: sActive, stale: sTotal - sActive };
    } catch (_) {
      skills = null;
    }
    let digests = null;
    try {
      digests = Number(db.prepare('SELECT count(*) AS c FROM digests').get().c);
    } catch (_) {
      digests = null;
    }
    return { ok: true, rows: total, maxId, tables, active, archived: total - active, trashed, byBasis, subjects, subjectTypes, withoutSubject, episodes, links, linkRelations, skills, digests };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// 墓碑软删（不用 DELETE）
// ---------------------------------------------------------------------------
function trash(input, opts = {}) {
  const src = input && typeof input === 'object' ? input : { id: input };
  const dbPath = dbPathOf(opts);
  const n = Number(src.id);
  const by = normBy(src, opts);
  const reason = normReason(src.reason !== undefined ? src.reason : opts.reason);

  if (!Number.isInteger(n) || n <= 0) return err('VALIDATION', 'id 不合法，这条记忆没有移入回收站。');

  let db;
  try {
    db = openDb(dbPath);
  } catch (e) {
    return err('MEMORY_UNAVAILABLE', `记忆库打不开（${e.message}），这条记忆没有移入回收站。`);
  }
  try {
    const row = db.prepare('SELECT id,kind,basis,source,status,trashed_at,subject_key,about_self,importance FROM memories WHERE id = ?').get(n);
    if (!row) return err('NOT_FOUND', `没有 id=${n} 这条记忆。`);
    const protectCore = Boolean(src.protectCore || opts.protectCore);
    if (protectCore && Number(row.about_self) === 1 && Number(row.importance) >= 0.9) {
      return err('CORE_MEMORY_PROTECTED', `id=${n} 属于核心承重记忆，不能在对话里直接撤销。`);
    }
    if (row.status === 'archived') {
      const alreadyTrashed = Boolean(row.trashed_at);
      return {
        ok: true,
        id: n,
        changed: false,
        already_trashed: alreadyTrashed,
        basis: row.basis || DEFAULT_BASIS,
        message: alreadyTrashed ? `id=${n} 已经在回收站里（${row.trashed_at}）。` : `id=${n} 已经是 archived（不是本模块移入回收站的）。`,
      };
    }
    const now = new Date().toISOString();
    const info = db
      .prepare("UPDATE memories SET status='archived', trashed_at=?, trash_reason=?, updated_at=? WHERE id = ? AND status='active'")
      .run(now, reason, now, n);
    if (Number(info.changes) === 0) {
      return err('CONFLICT', `id=${n} 的状态在写入过程中被改了，这次没有移入回收站。`);
    }
    // 主体档案的 memory_count 是"active 条数"，软删要跟着减
    if (row.subject_key) recountSubject(db, row.subject_key);
    auditEvent(dbPath, { op: 'trash', id: n, kind: row.kind, basis: row.basis, source: row.source, by, reason }, opts);
    return { ok: true, id: n, changed: true, trashed_at: now, trash_reason: reason, basis: row.basis || DEFAULT_BASIS, message: `id=${n} 已移入回收站（软删，行还在）。` };
  } finally {
    db.close();
  }
}

function restore(input, opts = {}) {
  const src = input && typeof input === 'object' ? input : { id: input };
  const dbPath = dbPathOf(opts);
  const n = Number(src.id);
  const by = normBy(src, opts);
  const reason = src.reason === undefined || src.reason === null ? null : String(src.reason).slice(0, MAX_TRASH_REASON);

  if (!Number.isInteger(n) || n <= 0) return err('VALIDATION', 'id 不合法，这条记忆没有恢复。');

  let db;
  try {
    db = openDb(dbPath);
  } catch (e) {
    return err('MEMORY_UNAVAILABLE', `记忆库打不开（${e.message}），这条记忆没有恢复。`);
  }
  try {
    const row = db.prepare('SELECT id,kind,basis,source,status,trashed_at,subject_key FROM memories WHERE id = ?').get(n);
    if (!row) return err('NOT_FOUND', `没有 id=${n} 这条记忆。`);
    if (row.status === 'active') {
      return { ok: true, id: n, changed: false, already_active: true, basis: row.basis || DEFAULT_BASIS, message: `id=${n} 本来就是 active，不用恢复。` };
    }
    const now = new Date().toISOString();
    const info = db
      .prepare("UPDATE memories SET status='active', trashed_at=NULL, trash_reason=NULL, updated_at=? WHERE id = ? AND status='archived'")
      .run(now, n);
    if (Number(info.changes) === 0) {
      return err('CONFLICT', `id=${n} 的状态在写入过程中被改了，这次没有恢复。`);
    }
    if (row.subject_key) recountSubject(db, row.subject_key);
    auditEvent(dbPath, { op: 'restore', id: n, kind: row.kind, basis: row.basis, source: row.source, by, reason }, opts);
    return { ok: true, id: n, changed: true, basis: row.basis || DEFAULT_BASIS, message: `id=${n} 已恢复（墓碑已清空）。` };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// v3：围绕展开（subject_get）、显式合并（subject_merge）、经历层写入（episode_write）
// ---------------------------------------------------------------------------
/**
 * 取一个主体的档案 + 它的记忆（这就是甲方说的"围绕展开"）：
 *   { ok, key, subject:{key,name,type,aliases,qq_uin,owner_key,note,first_seen,last_seen,memory_count,...}, memories:[...], counts }
 * 主主体命中排最前，extra_subjects 里提到它的排后面并标 matched_as:'extra'。
 * 主体不存在 → SUBJECT_NOT_FOUND（不猜、不自动建）。
 */
function memorySubjectGet(key, opts = {}) {
  const dbPath = dbPathOf(opts);
  const lim = Math.max(1, Math.min(Number(opts.limit) || 50, 200));
  const rawKey = String(key == null ? '' : key).trim();
  if (!rawKey) {
    return { ok: false, isError: true, code: 'SUBJECT_NOT_FOUND', key: null, subject: null, memories: [], message: '主体名/键为空，没有可展开的东西。' };
  }
  let db;
  try {
    db = openDb(dbPath);
  } catch (e) {
    return err('MEMORY_UNAVAILABLE', `记忆库打不开（${e.message}），这个主体没有读到。`);
  }
  try {
    const k = resolveSubjectKey(db, rawKey);
    const row = k ? db.prepare('SELECT * FROM subjects WHERE key = ?').get(k) : null;
    if (!row) {
      return {
        ok: false,
        isError: true,
        code: 'SUBJECT_NOT_FOUND',
        key: k,
        subject: null,
        memories: [],
        message: `没有"${rawKey}"这个主体。同物异名不自动合并；确认是同一物时显式调 memorySubjectMerge(from, into)。`,
      };
    }
    const primary = db
      .prepare(`${memorySelectSql(db)} WHERE m.status = 'active' AND m.subject_key = ?1 ORDER BY m.created_at DESC, m.id DESC LIMIT ?2`)
      .all(k, lim);
    const extraPat = '%"' + escLike(k) + '"%';
    const extraRows = db
      .prepare(`${memorySelectSql(db)} WHERE m.status = 'active' AND m.extra_subjects LIKE ?1 ESCAPE '\\' ORDER BY m.created_at DESC, m.id DESC LIMIT ?2`)
      .all(extraPat, lim);
    const memories = primary.map((r) => rowToMemory(r));
    const seen = new Set(memories.map((m) => m.id));
    for (const r of extraRows) {
      const m = rowToMemory(r);
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      m.matched_as = 'extra';
      memories.push(m);
    }
    const liveCount = Number(db.prepare("SELECT COUNT(*) AS c FROM memories WHERE status = 'active' AND subject_key = ?").get(k).c);
    const subject = subjectOut(row, { memory_count: liveCount, memory_count_stored: Number(row.memory_count || 0), live_count: liveCount });
    return { ok: true, key: k, subject, memories, counts: { primary: primary.length, extra: memories.length - primary.length, total: memories.length } };
  } finally {
    db.close();
  }
}

/**
 * 显式合并两个主体（她自己确认才调）：from 的记忆迁到 into，from 的名字/别名记成 into 的别名。
 * 绝不自动调用 —— 宁可两条，不要错并。
 */
function memorySubjectMerge(fromRaw, intoRaw, opts = {}) {
  const dbPath = dbPathOf(opts);
  const fromIn = String(fromRaw == null ? '' : fromRaw).trim();
  const intoIn = String(intoRaw == null ? '' : intoRaw).trim();
  if (!fromIn || !intoIn) return err('VALIDATION', '合并要传两个主体（from 与 into），这次没有改动。');
  let db;
  try {
    db = openDb(dbPath);
  } catch (e) {
    return err('MEMORY_UNAVAILABLE', `记忆库打不开（${e.message}），这次没有合并。`);
  }
  try {
    const fromKey = resolveSubjectKey(db, fromIn);
    const intoKey = resolveSubjectKey(db, intoIn);
    const fromRow = fromKey ? db.prepare('SELECT * FROM subjects WHERE key = ?').get(fromKey) : null;
    const intoRow = intoKey ? db.prepare('SELECT * FROM subjects WHERE key = ?').get(intoKey) : null;
    if (!fromRow) {
      return { ok: false, isError: true, code: 'SUBJECT_NOT_FOUND', message: `没有"${fromIn}"这个主体，这次没有合并。` };
    }
    if (!intoRow) {
      return { ok: false, isError: true, code: 'SUBJECT_NOT_FOUND', message: `没有"${intoIn}"这个主体，这次没有合并（不会自动新建）。` };
    }
    if (fromKey === intoKey) {
      return { ok: true, changed: false, from: subjectOut(fromRow), into: subjectOut(intoRow), moved: 0, message: '本来就是同一个主体，没有改动。' };
    }
    let moved = 0;
    let linksMoved = 0;
    let linksDropped = 0;
    const now = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      // 1) 主主体迁移。subject 列是显示名，跟着改成新主体名（subject_key 才是权威）
      const info = db.prepare('UPDATE memories SET subject_key = ?, subject = ?, updated_at = ? WHERE subject_key = ?').run(intoKey, intoRow.name, now, fromKey);
      moved = Number(info.changes);
      // 2) extra_subjects 里的旧 key 换成新 key（JSON 数组，逐行改，别用字符串替换）
      const extraPat = '%' + escLike(fromKey) + '%';
      for (const row of db.prepare("SELECT id, extra_subjects FROM memories WHERE extra_subjects LIKE ? ESCAPE '\\'").all(extraPat)) {
        const next = uniqueStrings(parseJsonArray(row.extra_subjects).map((x) => (normSubjectKey(x) === fromKey ? intoKey : x)));
        db.prepare('UPDATE memories SET extra_subjects = ? WHERE id = ?').run(next.length ? JSON.stringify(next) : null, row.id);
      }
      // 2.5) 关系表跟着换 key：指向旧主体的边改指向新主体。
      //      换完会撞 UNIQUE(from,to,relation) 的（两主体间已有同一条边）丢掉重复行；
      //      合并后 from==to 的自环没有意义，也丢掉 —— 绝不留悬空边指着已删除的 subjects 行。
      for (const l of db.prepare('SELECT id, from_key, to_key, relation FROM subject_links WHERE from_key = ? OR to_key = ?').all(fromKey, fromKey)) {
        const nextFrom = l.from_key === fromKey ? intoKey : l.from_key;
        const nextTo = l.to_key === fromKey ? intoKey : l.to_key;
        if (nextFrom === nextTo) {
          db.prepare('DELETE FROM subject_links WHERE id = ?').run(l.id);
          linksDropped++;
          continue;
        }
        const dup = db.prepare('SELECT id FROM subject_links WHERE from_key = ? AND to_key = ? AND relation = ?').get(nextFrom, nextTo, l.relation);
        if (dup) {
          db.prepare('DELETE FROM subject_links WHERE id = ?').run(l.id);
          linksDropped++;
          continue;
        }
        db.prepare('UPDATE subject_links SET from_key = ?, to_key = ? WHERE id = ?').run(nextFrom, nextTo, l.id);
        linksMoved++;
      }
      // 3) 旧名与旧别名并进 into，以后有人用旧名还能解析到
      const aliases = uniqueStrings(
        parseJsonArray(intoRow.aliases).concat([fromRow.name], parseJsonArray(fromRow.aliases), [fromIn])
      ).filter((a) => normSubjectKey(a) !== intoKey);
      db.prepare(
        'UPDATE subjects SET aliases = ?, last_seen = ?, owner_key = COALESCE(owner_key, ?), note = COALESCE(note, ?) WHERE key = ?'
      ).run(JSON.stringify(aliases), now, fromRow.owner_key === undefined ? null : fromRow.owner_key, fromRow.note === undefined ? null : fromRow.note, intoKey);
      // 4) 旧主体行删掉（只是主体档案，记忆行一条不动），并重算 memory_count
      db.prepare('DELETE FROM subjects WHERE key = ?').run(fromKey);
      recountSubject(db, intoKey);
      db.exec('COMMIT');
    } catch (e) {
      try {
        db.exec('ROLLBACK');
      } catch (_) {
        /* 回滚失败也别盖掉原错误 */
      }
      return err('MERGE_FAILED', `合并失败（${e.message}），这次没有改动。`);
    }
    const intoAfter = db.prepare('SELECT * FROM subjects WHERE key = ?').get(intoKey);
    auditEvent(dbPath, { op: 'subject_merge', id: null, kind: null, basis: null, source: null, by: normBy({ by: opts.by }, opts), reason: `${fromKey} -> ${intoKey}` }, opts);
    return {
      ok: true,
      changed: true,
      from: subjectOut(fromRow),
      into: subjectOut(intoAfter),
      moved,
      links_moved: linksMoved,
      links_dropped: linksDropped,
      aliases: parseJsonArray(intoAfter.aliases),
      message: `已把"${fromRow.name}"并入"${intoAfter.name}"：${moved} 条记忆换了主体，旧名与旧别名都记成别名了${linksMoved ? `；${linksMoved} 条关系改指向新主体` : ''}${linksDropped ? `，${linksDropped} 条重复/自环关系被合并掉` : ''}。`,
    };
  } finally {
    db.close();
  }
}

function sha16(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------------------
// v4：主体关系表（subject_links）+ 纠正入口（别名/改名）+ 围绕展开完整页
// ---------------------------------------------------------------------------
// 关系是"主体之间的边"，不是记忆字段：同一条关系只存一行（UNIQUE 保证），
// 记忆仍然挂在主体上（记忆是点上的事，关系是点与点之间的线）。
const LINK_SELECT = `SELECT l.id, l.from_key, l.to_key, l.relation, l.note, l.created_at,
       sf.name AS from_name, st.name AS to_name
  FROM subject_links l
  LEFT JOIN subjects sf ON sf.key = l.from_key
  LEFT JOIN subjects st ON st.key = l.to_key`;

function linkOut(r) {
  if (!r) return null;
  return {
    id: Number(r.id),
    from: r.from_key,
    from_name: r.from_name || r.from_key,
    to: r.to_key,
    to_name: r.to_name || r.to_key,
    relation: r.relation,
    note: r.note === undefined ? null : r.note,
    created_at: r.created_at === undefined ? null : r.created_at,
  };
}

/** VALIDATION 类错误（带上 field / reason，调用方一眼看出哪个入参不对）。 */
function fieldErr(code, message, extra) {
  return Object.assign({ ok: false, isError: true, code, message }, extra || {});
}

/** 关系值归一：枚举内原样，其余一律回落 other 并标记（拼错一个词不该让整条关系写不进去）。 */
function normRelation(raw) {
  const t = String(raw == null ? '' : raw).trim().toLowerCase();
  if (SUBJECT_RELATIONS.includes(t)) return { relation: t, fallback: false };
  return { relation: DEFAULT_RELATION, fallback: true };
}

/** 关系两端的名字校验：返回 {ok:true,name} 或 {ok:false,reason,message}。 */
function checkLinkName(raw, field) {
  if (raw !== undefined && raw !== null && typeof raw === 'object') {
    // 传数组/对象进来（工具入参写错）时宁可明确报错，也不要建一个叫 "[object Object]" 的主体
    return { ok: false, field, reason: 'type', message: `${field} 应该是主体名字符串，收到的是${Array.isArray(raw) ? '数组' : '对象'}` };
  }
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return { ok: false, field, reason: 'missing', message: `${field} 为空（关系要指到具体的主体名）` };
  const n = Array.from(s).length;
  if (n > MAX_LINK_NAME) return { ok: false, field, reason: 'too_long', message: `${field} 有 ${n} 字，超过 ${MAX_LINK_NAME} 字上限（不像主体名）` };
  return { ok: true, name: s };
}

/**
 * 这个名字是否已经属于**另一个**主体（key/显示名/别名任一命中）。
 * 用来在加别名、改名时挡住"悄悄吞并另一个主体" —— 真同名应该走显式合并（merge）。
 */
function findSubjectConflict(db, rawName, excludeKey) {
  const name = String(rawName == null ? '' : rawName).trim();
  const k = normSubjectKey(name);
  if (!k) return null;
  const direct = db.prepare('SELECT * FROM subjects WHERE key = ?').get(k);
  if (direct && direct.key !== excludeKey) return direct;
  const byName = db.prepare('SELECT * FROM subjects WHERE lower(name) = lower(?)').all(name);
  for (const r of byName) if (r.key !== excludeKey) return r;
  for (const row of db.prepare('SELECT * FROM subjects').all()) {
    if (row.key === excludeKey) continue;
    for (const a of parseJsonArray(row.aliases)) if (normSubjectKey(a) === k) return row;
  }
  return null;
}

/**
 * 关系端点主体的解析/补建：先按 key/显示名/别名找（找到就沿用它的 key 与显示名，
 * 绝不因为"写得不一样"再建一个）；找不到才 upsert 建档（type 缺省 thing）。
 * 类型只按"thing → 她给的更具体类型"升级，绝不覆盖她判过的类型。
 */
function ensureSubjectForLink(db, rawName, rawType, now) {
  const name = String(rawName == null ? '' : rawName).trim();
  const wanted = resolveSubjectKey(db, name);
  const row = wanted ? db.prepare('SELECT * FROM subjects WHERE key = ?').get(wanted) : null;
  if (row) {
    const type = normalizeSubjectType(rawType);
    if (type && type !== DEFAULT_SUBJECT_TYPE && row.type === DEFAULT_SUBJECT_TYPE) {
      db.prepare('UPDATE subjects SET type = ?, last_seen = ? WHERE key = ?').run(type, now, row.key);
      return { key: row.key, name: row.name, type, created: false };
    }
    db.prepare('UPDATE subjects SET last_seen = ? WHERE key = ?').run(now, row.key);
    return { key: row.key, name: row.name, type: row.type, created: false };
  }
  const up = upsertSubject(db, { name, type: normalizeSubjectType(rawType) || DEFAULT_SUBJECT_TYPE }, now);
  if (!up) return null;
  return { key: up.key, name: up.name, type: up.type, created: Boolean(up.created) };
}

/**
 * 建一条主体关系：subjectLink({from, to, relation, note?, fromType?, toType?})。
 * 两端主体缺了就自动建档；重复建同一 (from,to,relation) 幂等（created:false，不重复行）。
 * relation 不在枚举里 → 落 'other' 并标 relationFallback:true（她的话照样记下来）。
 */
function subjectLink(input, opts = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const dbPath = opts.dbPath || src.dbPath || dbPathOf(opts);
  const fromChk = checkLinkName(src.from === undefined ? src.from_key : src.from, 'from');
  if (!fromChk.ok) {
    return fieldErr('VALIDATION', `${fromChk.message}，这次关系没有写。`, { field: fromChk.field, reason: fromChk.reason });
  }
  const toChk = checkLinkName(src.to === undefined ? src.to_key : src.to, 'to');
  if (!toChk.ok) {
    return fieldErr('VALIDATION', `${toChk.message}，这次关系没有写。`, { field: toChk.field, reason: toChk.reason });
  }
  if (normSubjectKey(fromChk.name) === normSubjectKey(toChk.name)) {
    return fieldErr('VALIDATION', `from 与 to 是同一个主体（${fromChk.name}），自己跟自己不建关系，这次没有写。`, { field: 'to', reason: 'same_subject' });
  }
  const rel = normRelation(src.relation);
  const noteRaw = src.note === undefined || src.note === null ? '' : String(src.note).trim();
  const note = noteRaw ? noteRaw.slice(0, MAX_LINK_NOTE) : null;
  const by = normBy({ by: src.by }, opts);

  let db;
  try {
    db = openDb(dbPath);
  } catch (e) {
    return err('MEMORY_UNAVAILABLE', `记忆库打不开（${e.message}），这次关系没有写。`);
  }
  try {
    const now = new Date().toISOString();
    let fromSubj = null;
    let toSubj = null;
    let created = false;
    let linkRow = null;
    db.exec('BEGIN IMMEDIATE');
    try {
      fromSubj = ensureSubjectForLink(db, fromChk.name, src.fromType, now);
      toSubj = ensureSubjectForLink(db, toChk.name, src.toType, now);
      if (!fromSubj || !toSubj) throw new Error('关系端点主体建档失败');
      // 两个名字写得不一样、但别名解析到同一个主体 → 同一条自环，拒写（回滚掉刚建的主体）
      if (fromSubj.key === toSubj.key) {
        db.exec('ROLLBACK');
        return fieldErr('VALIDATION', `"${fromChk.name}" 与 "${toChk.name}" 解析到同一个主体（${fromSubj.name}），自己跟自己不建关系，这次没有写。`, { field: 'to', reason: 'same_subject' });
      }
      const exists = db
        .prepare('SELECT * FROM subject_links WHERE from_key = ? AND to_key = ? AND relation = ?')
        .get(fromSubj.key, toSubj.key, rel.relation);
      if (exists) {
        // 幂等：行不动；只有原来空着的 note 才补（绝不覆盖她先前写下的说明）
        if (note && !exists.note) db.prepare('UPDATE subject_links SET note = ? WHERE id = ?').run(note, exists.id);
        linkRow = db.prepare(`${LINK_SELECT} WHERE l.id = ?`).get(exists.id);
        created = false;
      } else {
        const info = db
          .prepare('INSERT INTO subject_links (from_key,to_key,relation,note,created_at) VALUES (?,?,?,?,?)')
          .run(fromSubj.key, toSubj.key, rel.relation, note, now);
        created = true;
        // owner_of 顺手补 subjects.owner_key（关系的唯一真相是这张表，档案字段只是跟上）
        if (rel.relation === 'owner_of') {
          db.prepare('UPDATE subjects SET owner_key = COALESCE(owner_key, ?) WHERE key = ?').run(fromSubj.key, toSubj.key);
        }
        linkRow = db.prepare(`${LINK_SELECT} WHERE l.id = ?`).get(Number(info.lastInsertRowid));
      }
      db.exec('COMMIT');
    } catch (e) {
      try {
        db.exec('ROLLBACK');
      } catch (_) {
        /* 回滚失败也别盖掉原错误 */
      }
      return err('WRITE_FAILED', `关系写入失败（${e.message}），这次关系没有写。`);
    }
    // 逐字回读：写不回来就等于没写成（和 memoryWrite 同一条规矩）
    const back = db.prepare('SELECT from_key,to_key,relation FROM subject_links WHERE id = ?').get(Number(linkRow.id));
    if (!back || back.from_key !== fromSubj.key || back.to_key !== toSubj.key || back.relation !== rel.relation) {
      return err('READBACK_FAILED', `关系写入后回读不一致（id=${linkRow.id}），这次关系没有写。`);
    }
    if (created) {
      auditEvent(dbPath, { op: 'subject_link', id: Number(linkRow.id), kind: null, basis: null, source: null, by, reason: `${fromSubj.key} -${rel.relation}-> ${toSubj.key}` }, opts);
    }
    return {
      ok: true,
      created,
      relation: rel.relation,
      relationFallback: rel.fallback,
      from: { key: fromSubj.key, name: fromSubj.name, type: fromSubj.type, created: fromSubj.created },
      to: { key: toSubj.key, name: toSubj.name, type: toSubj.type, created: toSubj.created },
      link: linkOut(linkRow),
      message: created
        ? `已记下关系：${fromSubj.name} —${rel.relation}→ ${toSubj.name}${rel.fallback ? '（关系词不在枚举里，记成 other）' : ''}。`
        : `这条关系本来就有（${fromSubj.name} —${rel.relation}→ ${toSubj.name}），没有重复写。`,
    };
  } finally {
    db.close();
  }
}

/**
 * 取一个主体的关系：subjectLinksOf({key, direction:'out'|'in'|'both'}) → [{from,from_name,to,to_name,relation,note}]。
 * 永远返回数组（坏输入/未知主体 → []），不做"猜一个给你"。
 */
function subjectLinksOf(input, opts = {}) {
  const src = typeof input === 'string' ? { key: input } : input && typeof input === 'object' ? input : {};
  const dbPath = opts.dbPath || src.dbPath || dbPathOf(opts);
  const rawKey = String(src.key == null ? '' : src.key).trim();
  if (!rawKey) return [];
  const dirRaw = String(src.direction == null ? '' : src.direction).trim().toLowerCase();
  const direction = dirRaw === 'out' || dirRaw === 'in' ? dirRaw : 'both';
  const lim = Math.max(1, Math.min(Number(src.limit === undefined ? opts.limit : src.limit) || 50, 200));
  let db;
  try {
    db = openDb(dbPath);
  } catch (e) {
    warnOnce(e);
    return [];
  }
  try {
    const k = resolveSubjectKey(db, rawKey);
    const row = k ? db.prepare('SELECT key FROM subjects WHERE key = ?').get(k) : null;
    if (!row) return [];
    const out = [];
    const seen = new Set();
    const push = (rows, marker) => {
      for (const r of rows) {
        const l = linkOut(r);
        if (seen.has(l.id)) continue;
        seen.add(l.id);
        l.direction = marker;
        out.push(l);
      }
    };
    if (direction === 'out' || direction === 'both') {
      push(db.prepare(`${LINK_SELECT} WHERE l.from_key = ? ORDER BY l.created_at DESC, l.id DESC LIMIT ?`).all(k, lim), 'out');
    }
    if (direction === 'in' || direction === 'both') {
      push(db.prepare(`${LINK_SELECT} WHERE l.to_key = ? ORDER BY l.created_at DESC, l.id DESC LIMIT ?`).all(k, lim), 'in');
    }
    return out;
  } finally {
    db.close();
  }
}

/** 把 alias 写进 subjects.aliases（幂等：已经在里面就 changed:false）。调用方已确认主主体存在。 */
function writeSubjectAlias(dbPath, key, aliasName, opts = {}) {
  let db;
  try {
    db = openDb(dbPath);
  } catch (e) {
    return err('MEMORY_UNAVAILABLE', `记忆库打不开（${e.message}），这次别名没有加。`);
  }
  try {
    const row = db.prepare('SELECT * FROM subjects WHERE key = ?').get(key);
    if (!row) return { ok: false, isError: true, code: 'SUBJECT_NOT_FOUND', message: `没有 key=${key} 这个主体，这次别名没有加。` };
    const aliases = parseJsonArray(row.aliases);
    const ak = normSubjectKey(aliasName);
    if (ak === row.key || aliases.some((a) => normSubjectKey(a) === ak)) {
      return {
        ok: true,
        changed: false,
        already: true,
        merged: false,
        key,
        name: row.name,
        aliases,
        added: null,
        message: `"${aliasName}" 本来就能指到"${row.name}"，没有改动。`,
      };
    }
    const next = uniqueStrings(aliases.concat([aliasName]));
    const now = new Date().toISOString();
    db.prepare('UPDATE subjects SET aliases = ?, last_seen = ? WHERE key = ?').run(JSON.stringify(next), now, key);
    auditEvent(dbPath, { op: 'subject_alias', id: null, kind: null, basis: null, source: null, by: normBy({ by: opts.by }, opts), reason: `${key} += ${aliasName}` }, opts);
    return {
      ok: true,
      changed: true,
      already: false,
      merged: false,
      key,
      name: row.name,
      aliases: next,
      added: aliasName,
      message: `已给"${row.name}"加上别名"${aliasName}"：以后说"${aliasName}"也指到它，不会新建主体。`,
    };
  } finally {
    db.close();
  }
}

/**
 * 加别名：subjectAlias({key, alias, merge?})。
 * 默认只加别名；merge:true 时若 alias 已经是一个**别的主体**，调 memorySubjectMerge(alias, key)
 * 把它并进来（这正是"那棵树叫老槐树"的纠正路径：先并掉错建的那个，再留别名）。
 * 不合并、又撞到别的主体 → ALIAS_CONFLICT（不写，别把两个主体搅在一起）。
 */
function subjectAlias(input, opts = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const dbPath = opts.dbPath || src.dbPath || dbPathOf(opts);
  if (src.key && typeof src.key === 'object') return fieldErr('VALIDATION', 'key 应该是主体名/键字符串，这次没有改动。', { field: 'key', reason: 'type' });
  if (src.alias && typeof src.alias === 'object') return fieldErr('VALIDATION', 'alias 应该是别名字符串，这次没有改动。', { field: 'alias', reason: 'type' });
  const keyRaw = String(src.key == null ? '' : src.key).trim();
  const aliasRaw = String(src.alias == null ? '' : src.alias).trim();
  if (!keyRaw) return fieldErr('VALIDATION', 'key 为空：要说明给哪个主体加别名，这次没有改动。', { field: 'key', reason: 'missing' });
  if (!aliasRaw) return fieldErr('VALIDATION', 'alias 为空：别名不能是空的，这次没有改动。', { field: 'alias', reason: 'missing' });
  if (Array.from(aliasRaw).length > MAX_SUBJECT_NAME) {
    return fieldErr('VALIDATION', `alias 超过 ${MAX_SUBJECT_NAME} 字，这次没有改动。`, { field: 'alias', reason: 'too_long' });
  }
  const merge = src.merge === true || src.merge === 1 || src.merge === 'true';
  const aliasKey = normSubjectKey(aliasRaw);
  if (!aliasKey) return fieldErr('VALIDATION', 'alias 规范化后为空，这次没有改动。', { field: 'alias', reason: 'missing' });

  let row = null;
  let conflict = null;
  let db;
  try {
    db = openDb(dbPath);
  } catch (e) {
    return err('MEMORY_UNAVAILABLE', `记忆库打不开（${e.message}），这次别名没有加。`);
  }
  try {
    const k = resolveSubjectKey(db, keyRaw);
    row = k ? db.prepare('SELECT * FROM subjects WHERE key = ?').get(k) : null;
    if (!row) {
      return {
        ok: false,
        isError: true,
        code: 'SUBJECT_NOT_FOUND',
        key: k || null,
        message: `没有"${keyRaw}"这个主体（不会为了加别名凭空建一个）。要么先写一条记忆把它建起来，要么用 memorySubjectMerge 显式合并。`,
      };
    }
    if (aliasKey !== row.key) conflict = findSubjectConflict(db, aliasRaw, row.key);
    // 非合并路径读完就关，交给 writeSubjectAlias 自己开一条连接写（不一连接同时读写）
  } finally {
    db.close();
  }
  if (merge) {
    if (!conflict) {
      // 这个写法还不是一个主体 → 直接当别名记下（没必要为了不存在的行去"合并"）
      return writeSubjectAlias(dbPath, row.key, aliasRaw, opts);
    }
    const m = memorySubjectMerge(conflict.key, row.key, opts);
    if (!m.ok) return m;
    return {
      ok: true,
      changed: m.changed,
      merged: true,
      moved: m.moved === undefined ? 0 : m.moved,
      key: row.key,
      name: m.into ? m.into.name : row.name,
      aliases: m.aliases || [],
      added: aliasRaw,
      from: m.from,
      into: m.into,
      message: m.changed
        ? `"${aliasRaw}" 原本是独立主体"${m.from ? m.from.name : aliasRaw}"，已并入"${m.into ? m.into.name : row.name}"（${m.moved} 条记忆换了主体）；旧名记成别名了。`
        : m.message,
    };
  }
  if (conflict) {
    return {
      ok: false,
      isError: true,
      code: 'ALIAS_CONFLICT',
      key: row.key,
      conflict: subjectOut(conflict),
      message: `"${aliasRaw}" 已经是另一个主体（${conflict.name}，${conflict.type}），没有往上加别名：那样"${aliasRaw}"会同时指向两个主体。如果它们是同一个东西，用 subjectAlias({key, alias, merge:true}) 显式合并。`,
    };
  }
  return writeSubjectAlias(dbPath, row.key, aliasRaw, opts);
}

/**
 * 改显示名：subjectRename({key, name})。
 * key 不变（它是身份，记忆的 subject_key 全指着它）；旧名进 aliases，按旧名仍能解析到；
 * memories.subject（显示名那一列）跟着改，保持"subject 列 = 显示名"这个不变量。
 */
function subjectRename(input, opts = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const dbPath = opts.dbPath || src.dbPath || dbPathOf(opts);
  if (src.key && typeof src.key === 'object') return fieldErr('VALIDATION', 'key 应该是主体名/键字符串，这次没有改。', { field: 'key', reason: 'type' });
  if (src.name && typeof src.name === 'object') return fieldErr('VALIDATION', 'name 应该是新名字字符串，这次没有改。', { field: 'name', reason: 'type' });
  const keyRaw = String(src.key == null ? '' : src.key).trim();
  const nameRaw = String(src.name == null ? '' : src.name).trim();
  if (!keyRaw) return fieldErr('VALIDATION', 'key 为空：要说明改哪个主体的名字，这次没有改。', { field: 'key', reason: 'missing' });
  if (!nameRaw) return fieldErr('VALIDATION', 'name 为空：新名字不能是空的（真不要这个名字请用合并，不是改成空）。', { field: 'name', reason: 'missing' });
  if (Array.from(nameRaw).length > MAX_SUBJECT_NAME) {
    return fieldErr('VALIDATION', `name 超过 ${MAX_SUBJECT_NAME} 字，这次没有改名。`, { field: 'name', reason: 'too_long' });
  }
  let db;
  try {
    db = openDb(dbPath);
  } catch (e) {
    return err('MEMORY_UNAVAILABLE', `记忆库打不开（${e.message}），这次没有改名。`);
  }
  try {
    const k = resolveSubjectKey(db, keyRaw);
    const row = k ? db.prepare('SELECT * FROM subjects WHERE key = ?').get(k) : null;
    if (!row) {
      return { ok: false, isError: true, code: 'SUBJECT_NOT_FOUND', key: k || null, message: `没有"${keyRaw}"这个主体，这次没有改名（改名不会新建主体）。` };
    }
    if (nameRaw === row.name) {
      return {
        ok: true,
        changed: false,
        already: true,
        key: row.key,
        name: row.name,
        aliases: parseJsonArray(row.aliases),
        message: `它的名字本来就是"${row.name}"，没有改动。`,
      };
    }
    const conflict = findSubjectConflict(db, nameRaw, row.key);
    if (conflict) {
      return {
        ok: false,
        isError: true,
        code: 'NAME_CONFLICT',
        key: row.key,
        conflict: subjectOut(conflict),
        message: `"${nameRaw}" 已经是另一个主体（${conflict.name}，${conflict.type}），这次没有改名：改名不会吞并它。两个名字指同一个东西请用 subjectAlias({key, alias:"${nameRaw}", merge:true})。`,
      };
    }
    const oldName = row.name;
    const aliases = uniqueStrings(parseJsonArray(row.aliases).concat([oldName])).filter((a) => a !== nameRaw);
    const now = new Date().toISOString();
    let memoriesUpdated = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE subjects SET name = ?, aliases = ?, last_seen = ? WHERE key = ?').run(nameRaw, JSON.stringify(aliases), now, row.key);
      const info = db.prepare('UPDATE memories SET subject = ?, updated_at = ? WHERE subject_key = ?').run(nameRaw, now, row.key);
      memoriesUpdated = Number(info.changes || 0);
      db.exec('COMMIT');
    } catch (e) {
      try {
        db.exec('ROLLBACK');
      } catch (_) {
        /* 回滚失败也别盖掉原错误 */
      }
      return err('WRITE_FAILED', `改名失败（${e.message}），这次没有改名。`);
    }
    const after = db.prepare('SELECT * FROM subjects WHERE key = ?').get(row.key);
    auditEvent(dbPath, { op: 'subject_rename', id: null, kind: null, basis: null, source: null, by: normBy({ by: opts.by }, opts), reason: `${row.key}: ${oldName} -> ${nameRaw}` }, opts);
    return {
      ok: true,
      changed: true,
      key: row.key,
      name: nameRaw,
      old_name: oldName,
      aliases,
      memories_updated: memoriesUpdated,
      subject: subjectOut(after),
      message: `已把"${oldName}"改名为"${nameRaw}"：key 不变（${row.key}），旧名"${oldName}"进了别名，按旧名仍能找到它；${memoriesUpdated} 条记忆的显示名同步改了。`,
    };
  } finally {
    db.close();
  }
}

/**
 * 围绕展开的**完整页**：一次拿全 {subject, memories(最近 N), links(out/in), aliases, counts}。
 * 这是"说起一个东西"时真正要喂给模型的那一页：它是谁、跟谁有关系、身上有哪些记忆。
 */
function subjectProfile(input, opts = {}) {
  const src = typeof input === 'string' ? { key: input } : input && typeof input === 'object' ? input : {};
  const dbPath = opts.dbPath || src.dbPath || dbPathOf(opts);
  const merged = Object.assign({}, opts, { dbPath });
  const lim = Math.max(1, Math.min(Number(src.limit === undefined ? opts.limit : src.limit) || 20, 200));
  const rawKey = String(src.key == null ? '' : src.key).trim();
  const emptyLinks = () => ({ out: [], in: [], both: [] });
  const zeroCounts = () => ({ memories: 0, memories_primary: 0, memories_extra: 0, links_out: 0, links_in: 0, links: 0, aliases: 0 });
  if (!rawKey) {
    return { ok: false, isError: true, code: 'SUBJECT_NOT_FOUND', key: null, subject: null, aliases: [], links: emptyLinks(), memories: [], counts: zeroCounts(), message: '主体名/键为空，没有可展开的东西。' };
  }
  const g = memorySubjectGet(rawKey, Object.assign({}, merged, { limit: lim }));
  if (!g.ok) {
    return {
      ok: false,
      isError: true,
      code: g.code || 'SUBJECT_NOT_FOUND',
      key: g.key === undefined ? null : g.key,
      subject: null,
      aliases: [],
      links: emptyLinks(),
      memories: [],
      counts: zeroCounts(),
      message: g.message,
    };
  }
  const outLinks = subjectLinksOf({ key: g.key, direction: 'out', limit: lim }, merged);
  const inLinks = subjectLinksOf({ key: g.key, direction: 'in', limit: lim }, merged);
  const both = outLinks.concat(inLinks);
  const aliases = g.subject && Array.isArray(g.subject.aliases) ? g.subject.aliases : [];
  const mems = g.memories || [];
  return {
    ok: true,
    key: g.key,
    subject: g.subject,
    aliases,
    // 出/入分开给：中文里就是"它拥有谁 / 谁拥有它"，方向说反了意思就反了
    links: { out: outLinks, in: inLinks, both },
    memories: mems,
    counts: {
      memories: mems.length,
      memories_primary: g.counts ? g.counts.primary : mems.length,
      memories_extra: g.counts ? g.counts.extra : 0,
      links_out: outLinks.length,
      links_in: inLinks.length,
      links: both.length,
      aliases: aliases.length,
    },
    message: `${g.subject.name}（${g.subject.type}）：${mems.length} 条记忆、${both.length} 条关系（出 ${outLinks.length} / 入 ${inLinks.length}）、${aliases.length} 个别名。`,
  };
}

/**
 * 8 类主体类型的合法值（供工具 schema 直接用）+ 口语别名归一表。
 * 返回的是数组（可直接当 JSON-schema 的 enum），数组上另挂 .types/.aliases/.count。
 */
function subjectTypeAliases() {
  const out = SUBJECT_TYPES.slice();
  out.types = SUBJECT_TYPES.slice();
  out.aliases = Object.assign({}, SUBJECT_TYPE_ALIASES);
  out.count = SUBJECT_TYPES.length;
  return out;
}

/** 把"她说的类型词"归一成 8 类之一（认中文口语别名；认不出返回 null，交给调用方兜底）。 */
function resolveSubjectType(raw) {
  const direct = normalizeSubjectType(raw);
  if (direct) return direct;
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  return SUBJECT_TYPE_ALIASES[s] || SUBJECT_TYPE_ALIASES[s.toLowerCase()] || null;
}

/** 会话 id 归一化：去掉可能存在的 'session-' 前缀（与 episodes-ingest.mjs 的口径一致）。 */
function normSessionId(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  return s.startsWith('session-') ? s.slice('session-'.length) : s;
}

function episodeValue(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * 经历层写入（桥每轮写一条；这里只提供 API + 幂等去重，不管调度）。
 * 真实列以 PRAGMA table_info(episodes) 为准：ts、session_id、route、actor、text、msg_id、refs、
 * affect_v/a/d、tags、created_at。
 * 幂等：同一 (session_id, msg_id) 已存在就跳过；msg_id 缺省用正文 SHA-256 前 16 位（与 episodes-ingest.mjs 同口径）。
 */
function episodeWrite(input, opts = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const dbPath = dbPathOf(opts);
  const text = typeof src.text === 'string' ? src.text : src.text === undefined || src.text === null ? '' : String(src.text);
  if (!text.trim()) return err('VALIDATION', '经历文本为空，这条经历没有写成。');
  if (Array.from(text).length > MAX_CONTENT) return err('VALIDATION', `经历超过 ${MAX_CONTENT} 字，这条经历没有写成。`);

  const meta = src.meta && typeof src.meta === 'object' && !Array.isArray(src.meta) ? src.meta : {};
  const sessionId = normSessionId(
    src.sessionKey === undefined ? (meta.sessionKey === undefined ? meta.session_id : meta.sessionKey) : src.sessionKey
  );
  const routeRaw = src.route === undefined ? (meta.route === undefined ? 'local' : meta.route) : src.route;
  const route = String(routeRaw == null ? '' : routeRaw).trim() || 'local';
  const actorRaw =
    src.speakerName === undefined
      ? src.actor === undefined
        ? meta.actor === undefined
          ? src.speakerUin === undefined
            ? meta.speakerUin === undefined
              ? 'owner'
              : meta.speakerUin
            : src.speakerUin
          : meta.actor
        : src.actor
      : src.speakerName;
  const actor = String(actorRaw == null ? '' : actorRaw).trim() || 'owner';
  const now = new Date().toISOString();
  const tsRaw = src.ts === undefined ? (meta.time === undefined ? meta.ts : meta.time) : src.ts;
  let ts = now;
  if (typeof tsRaw === 'string' && tsRaw.trim()) ts = tsRaw.trim();
  else if (typeof tsRaw === 'number' && Number.isFinite(tsRaw)) ts = new Date(tsRaw).toISOString();
  const msgId = String(src.msgId === undefined ? (meta.msgId === undefined ? (meta.msg_id === undefined ? sha16(text) : meta.msg_id) : meta.msgId) : src.msgId);
  const toJsonOrRaw = (v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'string') return v;
    try {
      return JSON.stringify(v);
    } catch (_) {
      return null;
    }
  };
  const refs = toJsonOrRaw(src.refs === undefined ? meta.refs : src.refs);
  const tags = toJsonOrRaw(src.tags === undefined ? meta.tags : src.tags) || '[]';
  const affectV = episodeValue(src.affectV === undefined ? meta.affect_v : src.affectV);
  const affectA = episodeValue(src.affectA === undefined ? meta.affect_a : src.affectA);
  const affectD = episodeValue(src.affectD === undefined ? meta.affect_d : src.affectD);

  let db;
  try {
    db = openDb(dbPath);
  } catch (e) {
    return err('MEMORY_UNAVAILABLE', `记忆库打不开（${e.message}），这条经历没有写成。`);
  }
  try {
    const epCols = db.prepare('PRAGMA table_info(episodes)').all().map((c) => c.name);
    const epMissing = EPISODE_COLUMNS.filter((c) => !epCols.includes(c));
    if (epMissing.length) {
      return err('MIGRATION_REQUIRED', `episodes 表缺少列（${epMissing.join(', ')}）：先跑 memory/migrate.mjs --db <memory.db> --apply，这条经历没有写成。`);
    }
    const dup = db.prepare('SELECT id, text FROM episodes WHERE session_id IS ? AND msg_id = ? LIMIT 1').get(sessionId, msgId);
    if (dup) {
      return { ok: true, id: Number(dup.id), duplicate: true, session_id: sessionId, msg_id: msgId, message: `这条经历已经记过（id=${dup.id}），没有重复写。` };
    }
    let id = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      const info = db
        .prepare(
          `INSERT INTO episodes (ts, session_id, route, actor, text, msg_id, refs, affect_v, affect_a, affect_d, tags, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(ts, sessionId, route, actor, text, msgId, refs, affectV, affectA, affectD, tags, now);
      id = Number(info.lastInsertRowid);
      db.exec('COMMIT');
    } catch (e) {
      try {
        db.exec('ROLLBACK');
      } catch (_) {
        /* 回滚失败也别盖掉原错误 */
      }
      return err('WRITE_FAILED', `经历写入失败（${e.message}），这条经历没有写成。`);
    }
    const back = db.prepare('SELECT text, session_id, msg_id FROM episodes WHERE id = ?').get(id);
    if (!back || back.text !== text) {
      return err('READBACK_FAILED', `经历写入后回读不一致（id=${id}），这条经历没有写成。`);
    }
    return { ok: true, id, duplicate: false, session_id: sessionId, msg_id: msgId, route, actor, ts, message: `已记下这条经历（id=${id}）。` };
  } finally {
    db.close();
  }
}

// 旧库没迁移时，memorySearch 会吞掉异常返回 []：至少在主进程日志里喊一次，别静默
let _migrationWarned = false;
function warnOnce(e) {
  if (_migrationWarned) return;
  if (e && e.code === 'MIGRATION_REQUIRED') {
    _migrationWarned = true;
    console.error(`[memory] ${e.message}`);
  }
}

module.exports = {
  // v1 原有导出（签名与语义不变）
  memoryWrite,
  memorySearch,
  memoryGet,
  memoryStats,
  normKey,
  openDb,
  dbPathOf,
  MAX_CONTENT,
  // v2 新增
  trash,
  restore,
  memoryTrash: trash,
  memoryRestore: restore,
  initGuard,
  auditPath,
  auditEvent,
  BASIS,
  DEFAULT_BASIS,
  MAX_TRASH_REASON,
  AUDIT_FILE,
  // v3 新增（记忆主体化）
  memorySubjectGet,
  memorySubjectMerge,
  episodeWrite,
  subjectGet: memorySubjectGet,
  subjectMerge: memorySubjectMerge,
  extractCues,
  normSubjectKey,
  normalizeSubjectType,
  SUBJECT_TYPES,
  DEFAULT_SUBJECT_TYPE,
  MAX_CUES,
  MAX_SUBJECT_NAME,
  MAX_EXTRA_SUBJECTS,
  // v4 新增（主体关系 + 纠正入口 + 围绕展开完整页）
  subjectLink,
  subjectLinksOf,
  subjectLinks: subjectLinksOf,
  subjectAlias,
  subjectRename,
  subjectProfile,
  subjectTypeAliases,
  resolveSubjectType,
  normRelation,
  SUBJECT_RELATIONS,
  DEFAULT_RELATION,
  SUBJECT_TYPE_ALIASES,
  MAX_LINK_NAME,
  MAX_LINK_NOTE,
  normalizeSubjectVisibility,
  mergeSubjectVisibility,
  normalizeEvidenceEpisodeIds,
};
