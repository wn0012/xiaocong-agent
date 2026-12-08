import { isPlainObject, numberOr } from './util.mjs'

/** 经历层默认配置（任务书：`episodes: {enabled: true, maxTextChars: 500}`）。 */
export const EPISODES_DEFAULTS = Object.freeze({ enabled: true, maxTextChars: 500 })

/**
 * 经历层配置归一化（缺项补默认、坏值回落，**永不抛错**）。
 * @param {object} [input]
 */
export function normalizeEpisodesConfig(input = {}) {
  const src = isPlainObject(input) ? input : {}
  // 任务书里就一个布尔开关 + 截断长度，别的一律不认
  const maxTextChars = Math.round(numberOr(src.maxTextChars, EPISODES_DEFAULTS.maxTextChars))
  return {
    enabled: src.enabled !== false,
    maxTextChars: Math.max(20, maxTextChars),
  }
}

/**
 * `episodes` 真实列名 → 我们这一轮能填什么。
 *
 * **不猜列名**：打开库先 `PRAGMA table_info(episodes)`，按这张表把"认识的列"映射过去，
 * 不认识的列直接不写（交给数据库默认值）；认识的列里凡是 NOT NULL 且没默认值、
 * 我们又填不了的 → 老老实实禁用本功能并告警，不去撞 SQL 错误。
 *
 * 任务书要的内容（sessionKey / speakerUin / speakerName / role / text / at / meta）落点：
 *   session_id ← 会话键（DSH session id 有就用它，否则用 QQ 会话键）
 *   route      ← QQ 会话键（qq:g123456）
 *   actor      ← role（'user' | 'assistant'；"主体"那件事由 prompt 管，不做推断）
 *   text       ← 原话（截断 maxTextChars）
 *   ts/created_at ← ISO 时间
 *   msg_id     ← OneBot message_id（去重用）
 *   refs       ← JSON {speakerUin, speakerName, role, sessionKey, conversationKey}
 *   meta/tags  ← JSON {lane, verdict, wake}
 */
const EPISODE_COLUMN_KINDS = [
  [/^(ts|at|time|occurred_at|timestamp|created_at|created|inserted_at)$/, 'iso'],
  [/^(session_id|session_key|session|conversation_id|convo_id)$/, 'sessionKey'],
  [/^(route|conversation_key|conv)$/, 'conversationKey'],
  [/^(actor|speaker|role|who)$/, 'role'],
  [/^(text|content|body)$/, 'text'],
  [/^(msg_id|message_id|mid)$/, 'messageId'],
  [/^refs$/, 'refs'],
  [/^(meta|tags|extra|payload)$/, 'meta'],
  [/^affect_v$/, 'affectV'],
  [/^affect_a$/, 'affectA'],
  [/^affect_d$/, 'affectD'],
]

/** 列名 → 填值种类（`undefined` = 不认识，不写）。 */
function episodeColumnKind(column) {
  const name = String(column ?? '').toLowerCase()
  for (const [pattern, kind] of EPISODE_COLUMN_KINDS) {
    if (pattern.test(name)) return kind
  }
  return undefined
}

/**
 * 经历层写入器（task-18 §2）。
 *
 * 硬约束：
 *   · 打不开库 / 没有 `episodes` 表 / 填不了 NOT NULL 列 → **禁用** + 告警一次，不抛错；
 *   · 每次 `write()` 都 try/catch，**绝不影响回复**；
 *   · 去重键 `(sessionKey, role, messageId)`：有 messageId 时先查后写（INSERT OR IGNORE 兜底）；
 *   · 零外部依赖：`node:sqlite`（Node ≥22.5 内置），懒加载 —— 老 Node 上只是禁用，不炸插件。
 */
export class EpisodeStore {
  constructor({ dbPath = '', config = {}, logger = () => {}, clock = Date.now } = {}) {
    this.dbPath = String(dbPath ?? '')
    this.config = normalizeEpisodesConfig(config)
    this.clock = typeof clock === 'function' ? clock : Date.now
    this.logger = typeof logger === 'function' ? logger : () => {}
    this.db = null
    this.columns = []
    this.insertPlan = []
    this.insertSql = ''
    this.dedupeSql = ''
    this.dedupeKind = 'sessionKey'
    this.disabled = false
    this.reason = ''
    this._ready = null
    this._warned = false
    this.stats = { written: 0, deduped: 0, errors: 0 }
  }

  warn(message) {
    try {
      this.logger(message)
    } catch {
      /* 日志坏了也不能影响主链路 */
    }
  }

  warnOnce(message) {
    if (this._warned) return
    this._warned = true
    this.warn(message)
  }

  /** 禁用（只告警一次，后续 write 直接返回 false）。 */
  disable(reason) {
    if (!this.disabled) {
      this.disabled = true
      this.reason = String(reason ?? '')
      this.warnOnce(`经历层已禁用：${this.reason}`)
    }
    return false
  }

  /**
   * 打开库 + 探列（幂等；只做一次）。任何一步失败都走 `disable()`，**不抛错**。
   * 先用 `readOnly` 开一遍做结构探测：路径不存在时不会顺手建出一个空库。
   */
  open() {
    if (this._ready) return this._ready
    this._ready = (async () => {
      if (!this.config.enabled) return false
      if (!this.dbPath) return this.disable('memoryDbPath 为空')
      let DatabaseSync
      try {
        ;({ DatabaseSync } = await import('node:sqlite'))
      } catch (error) {
        return this.disable(`node:sqlite 不可用（${error?.message ?? error}）`)
      }
      if (typeof DatabaseSync !== 'function') return this.disable('node:sqlite 没有 DatabaseSync')

      let probe
      let info
      try {
        probe = new DatabaseSync(this.dbPath, { readOnly: true, timeout: 2_000 })
        info = probe.prepare('PRAGMA table_info(episodes)').all()
      } catch (error) {
        return this.disable(`打不开 ${this.dbPath}（${error?.message ?? error}）`)
      } finally {
        try {
          probe?.close()
        } catch {
          /* 关不掉也不影响：进程退出会回收 */
        }
      }

      this.columns = info.map((row) => String(row.name))
      if (this.columns.length === 0) return this.disable(`${this.dbPath} 里没有 episodes 表`)
      if (!this.columns.some((column) => episodeColumnKind(column) === 'text')) {
        return this.disable('episodes 表没有可写的正文字段（text/content/body）')
      }

      // 必须能填的列：NOT NULL、没默认值、不是主键自增
      const fillable = new Set(this.columns.filter((column) => episodeColumnKind(column) !== undefined))
      const blocked = info
        .filter((row) => Number(row.notnull) === 1 && (row.dflt_value === null || row.dflt_value === undefined) && Number(row.pk) === 0)
        .map((row) => String(row.name))
        .filter((name) => !fillable.has(name) || episodeColumnKind(name) === 'nullOnly')
      if (blocked.length > 0) {
        return this.disable(`episodes 有 NOT NULL 但填不了的列: ${blocked.join(',')}`)
      }

      this.insertPlan = this.columns
        .map((column) => ({ column, kind: episodeColumnKind(column) }))
        .filter((item) => item.kind !== undefined)
      this.insertSql = `INSERT OR IGNORE INTO episodes (${this.insertPlan.map((item) => item.column).join(', ')}) ` +
        `VALUES (${this.insertPlan.map(() => '?').join(', ')})`
      // 去重键 (sessionKey, role, messageId)：按**真实列名**拼（生产库就是 session_id/actor/msg_id，
      // 换一套列名也能对上；没有会话列时退到 route 列。三列缺任一 → 不做预查，只靠 INSERT OR IGNORE 兜底）
      const find = (kind) => this.insertPlan.find((item) => item.kind === kind)?.column
      const sessionCol = find('sessionKey')
      const routeCol = find('conversationKey')
      const keyCol = sessionCol ?? routeCol
      const roleCol = find('role')
      const messageCol = find('messageId')
      this.dedupeKind = sessionCol ? 'sessionKey' : 'conversationKey'
      this.dedupeSql =
        keyCol && roleCol && messageCol
          ? `SELECT id FROM episodes WHERE "${keyCol}" IS ? AND "${roleCol}" = ? AND "${messageCol}" = ? LIMIT 1`
          : ''

      try {
        this.db = new DatabaseSync(this.dbPath, { timeout: 2_000 })
        this.db.exec('PRAGMA busy_timeout = 2000')
      } catch (error) {
        this.db = null
        return this.disable(`打不开可写连接 ${this.dbPath}（${error?.message ?? error}）`)
      }
      return true
    })()
    return this._ready
  }

  /** 一列一值（不认识/填不了的列一律 null）。 */
  valueFor(kind, row) {
    switch (kind) {
      case 'iso':
        return row.iso
      case 'sessionKey':
        return row.sessionKey
      case 'conversationKey':
        return row.conversationKey
      case 'role':
        return row.role
      case 'text':
        return row.text
      case 'messageId':
        return row.messageId
      case 'refs':
        return row.refsJson
      case 'meta':
        return row.metaJson
      case 'affectV':
      case 'affectA':
      case 'affectD': {
        const n = Number(row[kind])
        return row[kind] !== null && row[kind] !== undefined && row[kind] !== '' && Number.isFinite(n) ? n : null
      }
      default:
        return null
    }
  }

  /**
   * 写一条经历。**永远不抛**：失败只计数 + 告警一次。
   *
   * @param {{sessionKey?: string, conversationKey?: string, role?: string, speakerUin?: string,
   *   speakerName?: string, text?: string, at?: number, messageId?: string|null, meta?: object,
   *   affectV?: number|null, affectA?: number|null, affectD?: number|null}} row
   * @returns {Promise<boolean>} true = 真写进去了
   */
  async write(row = {}) {
    if (!this.config.enabled) return false
    if (this.disabled) return false
    try {
      await this.open()
    } catch (error) {
      return this.disable(`初始化失败（${error?.message ?? error}）`)
    }
    if (this.disabled || !this.db) return false

    const at = Number.isFinite(Number(row?.at)) ? Number(row.at) : this.clock()
    const iso = new Date(at).toISOString()
    const role = String(row?.role ?? 'user') === 'assistant' ? 'assistant' : 'user'
    const messageId = row?.messageId === undefined || row?.messageId === null || String(row.messageId).trim() === ''
      ? null
      : String(row.messageId)
    const text = String(row?.text ?? '').slice(0, this.config.maxTextChars)
    const normAffect = (val, min, max) => {
      if (val === null || val === undefined || val === '') return null
      const n = Number(val)
      return Number.isFinite(n) ? Number(Math.max(min, Math.min(max, n)).toFixed(3)) : null
    }
    const prepared = {
      iso,
      sessionKey: String(row?.sessionKey ?? ''),
      conversationKey: String(row?.conversationKey ?? ''),
      role,
      text,
      messageId,
      refsJson: JSON.stringify({
        speakerUin: String(row?.speakerUin ?? ''),
        speakerName: String(row?.speakerName ?? ''),
        role,
        sessionKey: String(row?.sessionKey ?? ''),
        conversationKey: String(row?.conversationKey ?? ''),
      }),
      metaJson: JSON.stringify(isPlainObject(row?.meta) ? row.meta : {}),
      affectV: normAffect(row?.affectV, -1, 1),
      affectA: normAffect(row?.affectA, 0, 1),
      affectD: normAffect(row?.affectD, 0, 1),
    }

    try {
      if (this.dedupeSql && messageId) {
        const hit = this.db.prepare(this.dedupeSql).get(prepared[this.dedupeKind], role, messageId)
        if (hit) {
          this.stats.deduped += 1
          return false
        }
      }
      this.db.prepare(this.insertSql).run(...this.insertPlan.map((item) => this.valueFor(item.kind, prepared)))
      this.stats.written += 1
      return true
    } catch (error) {
      this.stats.errors += 1
      this.warnOnce(`episodes 写入失败（不影响回复）: ${error?.message ?? error}`)
      return false
    }
  }

  /** 运维/状态快照（不读库、不抛）。 */
  stats_snapshot() {
    return {
      enabled: this.config.enabled,
      db_path: this.dbPath || null,
      opened: Boolean(this.db),
      disabled: this.disabled,
      reason: this.reason || null,
      columns: this.columns.length,
      written: this.stats.written,
      deduped: this.stats.deduped,
      errors: this.stats.errors,
      max_text_chars: this.config.maxTextChars,
    }
  }

  close() {
    try {
      this.db?.close()
    } catch (error) {
      this.warn(`关闭 memory.db 失败: ${error?.message ?? error}`)
    }
    this.db = null
  }
}

/* ---- 出口清洗（task-14 §B）：硬兜底，必须在 decideSpeak 之前 ---- */

