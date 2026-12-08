import fs from 'node:fs'
import path from 'node:path'
import { localDayKey } from './proactive-config.mjs'

/**
 * 独处主动私聊主人（owner-outreach）。
 *
 * 设计原则（总纲第一原则：系统只决定「能不能」，不决定「要不要」）：
 *   · 「要不要找主人聊、聊什么、分几条」完全由她自己决定，这里**不做任何定时打卡、不替她写话**；
 *   · 这里只管「能不能」：只允许发给配置里的主人（ownerUins[0]）、出口清洗内部话、
 *     防刷屏/防封号的速率硬顶（冷却 + 每小时 + 每日），其余一概不限（含夜间）。
 *
 * 零外部依赖；所有 IO 都由调用方注入，方便单测；任何异常都降级成结构化失败、绝不抛错。
 */

export const OWNER_OUTREACH_DEFAULTS = Object.freeze({
  enabled: true,
  /** 两次主动私聊之间的最短间隔（毫秒）：防死循环 / 防刷屏。 */
  minGapMs: 10 * 60_000,
  /** 滚动 1 小时内最多几次。 */
  maxPerHour: 3,
  /** 每个自然日最多几次。 */
  dailyCap: 12,
  /** 单次主动私聊正文的字符上限（超出截断）。 */
  maxTextChars: 1200,
})

function numberOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 配置归一化：缺项补默认、坏值回落，永不抛错。 */
export function normalizeOwnerOutreachConfig(input = {}) {
  const source = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const d = OWNER_OUTREACH_DEFAULTS
  return {
    enabled: source.enabled !== false,
    minGapMs: Math.max(0, Math.round(numberOr(source.minGapMs, d.minGapMs))),
    maxPerHour: Math.max(1, Math.round(numberOr(source.maxPerHour, d.maxPerHour))),
    dailyCap: Math.max(1, Math.round(numberOr(source.dailyCap, d.dailyCap))),
    maxTextChars: Math.max(20, Math.round(numberOr(source.maxTextChars, d.maxTextChars))),
  }
}

const HOUR_MS = 60 * 60_000

/** 速率账本：落盘 dataDir/owner-outreach.json；文件损坏 → 当空账本，永不抛错。 */
export class OwnerOutreachLedger {
  constructor({ filePath = '', clock = () => Date.now(), logger = () => {} } = {}) {
    this.filePath = String(filePath || '')
    this.clock = typeof clock === 'function' ? clock : () => Date.now()
    this.logger = typeof logger === 'function' ? logger : () => {}
    this.state = { version: 1, day: '', dayCount: 0, recentStamps: [], lastSentAt: 0 }
    this._load()
  }

  _load() {
    if (!this.filePath) return
    try {
      if (!fs.existsSync(this.filePath)) return
      const raw = fs.readFileSync(this.filePath, 'utf8').replace(/^\uFEFF/, '')
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') return
      this.state = {
        version: 1,
        day: typeof parsed.day === 'string' ? parsed.day : '',
        dayCount: Math.max(0, Math.round(numberOr(parsed.dayCount, 0))),
        recentStamps: Array.isArray(parsed.recentStamps)
          ? parsed.recentStamps.map(Number).filter((n) => Number.isFinite(n))
          : [],
        lastSentAt: Math.max(0, numberOr(parsed.lastSentAt, 0)),
      }
    } catch (error) {
      this.logger(`[outreach] 账本读取失败（按空账本处理）: ${error?.message ?? error}`)
    }
  }

  _rollDay(now) {
    const key = localDayKey(now)
    if (this.state.day !== key) {
      this.state.day = key
      this.state.dayCount = 0
    }
  }

  _prune(now) {
    this.state.recentStamps = this.state.recentStamps.filter((t) => now - t < HOUR_MS)
  }

  snapshot(now = this.clock()) {
    this._rollDay(now)
    this._prune(now)
    return {
      day: this.state.day,
      dayCount: this.state.dayCount,
      hourCount: this.state.recentStamps.length,
      lastSentAt: this.state.lastSentAt,
    }
  }

  /** 检查速率硬顶；通过返回 {ok:true}，否则返回 {ok:false, reason, retryAfterSec?}。 */
  check(cfg, now = this.clock()) {
    this._rollDay(now)
    this._prune(now)
    const sinceLast = this.state.lastSentAt > 0 ? now - this.state.lastSentAt : Infinity
    if (sinceLast < cfg.minGapMs) {
      return { ok: false, reason: 'min_gap', retryAfterSec: Math.ceil((cfg.minGapMs - sinceLast) / 1000) }
    }
    if (this.state.recentStamps.length >= cfg.maxPerHour) {
      const oldest = Math.min(...this.state.recentStamps)
      return { ok: false, reason: 'hourly_cap', retryAfterSec: Math.ceil((HOUR_MS - (now - oldest)) / 1000) }
    }
    if (this.state.dayCount >= cfg.dailyCap) {
      return { ok: false, reason: 'daily_cap' }
    }
    return { ok: true }
  }

  record(now = this.clock()) {
    this._rollDay(now)
    this._prune(now)
    this.state.dayCount += 1
    this.state.recentStamps.push(now)
    this.state.lastSentAt = now
    this._save()
  }

  _save() {
    if (!this.filePath) return
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
      const tmp = `${this.filePath}.tmp.${process.pid}`
      fs.writeFileSync(tmp, JSON.stringify(this.state), 'utf8')
      fs.renameSync(tmp, this.filePath)
    } catch (error) {
      this.logger(`[outreach] 账本写入失败（已忽略）: ${error?.message ?? error}`)
    }
  }
}

/**
 * 组装「独处主动私聊主人」能力。
 *
 * @param {{
 *   config?: object,
 *   ledger: OwnerOutreachLedger,
 *   getOwnerUin: () => string,
 *   scrubText: (text: string) => {text: string},
 *   sendPrivateChunks: (ownerUin: string, text: string) => Promise<{sentIds: string[], sentTexts: string[]}>,
 *   recordEpisode?: (input: {conversationKey: string, ownerUin: string, text: string, reason: string}) => Promise<void>,
 *   clock?: () => number,
 *   logger?: (msg: string) => void,
 * }} deps
 */
export function createOwnerOutreach(deps = {}) {
  const cfg = normalizeOwnerOutreachConfig(deps.config)
  const ledger = deps.ledger
  const clock = typeof deps.clock === 'function' ? deps.clock : () => Date.now()
  const logger = typeof deps.logger === 'function' ? deps.logger : () => {}
  const counters = { attempts: 0, sent: 0, blocked: 0, failed: 0, lastReason: '' }

  async function dmOwner({ text, reason = '' } = {}) {
    counters.attempts += 1
    const fail = (why, extra = {}) => {
      counters.blocked += 1
      counters.lastReason = why
      return { ok: false, reason: why, ...extra }
    }
    try {
      if (!cfg.enabled) return fail('disabled')
      const ownerUin = String(deps.getOwnerUin?.() ?? '').trim()
      if (!/^\d{3,20}$/.test(ownerUin)) return fail('no_owner_uin')

      let raw = String(text ?? '').trim()
      if (!raw) return fail('empty_text')
      if (raw.length > cfg.maxTextChars) raw = raw.slice(0, cfg.maxTextChars)

      const scrubbed = String(deps.scrubText?.(raw)?.text ?? '').trim()
      if (!scrubbed) return fail('scrubbed_internal')

      const now = clock()
      const gate = ledger.check(cfg, now)
      if (!gate.ok) return fail(gate.reason, gate.retryAfterSec !== undefined ? { retry_after_sec: gate.retryAfterSec } : {})

      let sent
      try {
        sent = await deps.sendPrivateChunks(ownerUin, scrubbed)
      } catch (error) {
        counters.failed += 1
        counters.lastReason = 'send_error'
        logger(`[outreach] 发送失败: ${error?.message ?? error}`)
        return { ok: false, reason: 'send_error', error: String(error?.message ?? error) }
      }
      const sentTexts = Array.isArray(sent?.sentTexts) ? sent.sentTexts : []
      if (sentTexts.length === 0) {
        counters.failed += 1
        counters.lastReason = 'send_failed'
        return { ok: false, reason: 'send_failed' }
      }

      ledger.record(clock())
      counters.sent += 1
      counters.lastReason = 'sent'
      logger(`[outreach] 独处主动私聊主人成功 (${sentTexts.length} 条)`)
      try {
        await deps.recordEpisode?.({
          conversationKey: `qq:u${ownerUin}`,
          ownerUin,
          text: sentTexts.join('\n'),
          reason: String(reason ?? ''),
        })
      } catch (error) {
        logger(`[outreach] 经历写入失败（不影响已发送）: ${error?.message ?? error}`)
      }
      return {
        ok: true,
        target: 'owner',
        sent_count: sentTexts.length,
        sent_ids: Array.isArray(sent?.sentIds) ? sent.sentIds : [],
      }
    } catch (error) {
      counters.failed += 1
      counters.lastReason = 'unexpected_error'
      return { ok: false, reason: 'unexpected_error', error: String(error?.message ?? error) }
    }
  }

  function stats() {
    return {
      enabled: cfg.enabled,
      min_gap_min: Math.round(cfg.minGapMs / 60_000),
      max_per_hour: cfg.maxPerHour,
      daily_cap: cfg.dailyCap,
      ledger: ledger?.snapshot?.() ?? null,
      ...counters,
    }
  }

  return { dmOwner, stats, config: cfg }
}
