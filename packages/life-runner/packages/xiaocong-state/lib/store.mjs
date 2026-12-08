// 持久化边界：事件日志 + 快照 + 崩溃恢复（唯一写者 D5）。
//
// 判据：
//   实现决策 D10「事件先落盘，再合并；快照只是缓存；快照内容 = {锚点状态, 锚点时刻, 已合并事件序号}；
//                 崩溃恢复 = 读快照 → 重放之后的事件 → 对齐到 now」
//   实现决策 D5「state 的唯一写者；写快照 + 事件日志追加，不写『累加 tick 的结果』」
//   审计 P4-02「保留原子写 + last-good + WAL 的可靠性机制（资产），只换业务字段」
//
// 本文件是整个包里**唯一**碰文件系统的地方。纯内核（model/circadian/evolve/inject/merge）
// 一行 IO 都没有；这样"状态算得对不对"可以脱机回放，"落盘可不可靠"单独测。
//
// 时钟规则：本文件也不读取系统当前时间。所有时刻由调用方传给 materialize/commit，
// savedAt 由调用方可选传入（不传就不写）。这样同一串事件在任何时候回放结果一致。

import fs from 'node:fs'
import path from 'node:path'

import {
  STATE_SCHEMA,
  assertTime,
  createInitialState,
  normalizeAnchor,
  normalizeState,
  snapshotOf,
} from './model.mjs'
import { merge } from './merge.mjs'

export const SNAPSHOT_SCHEMA = 'xiaocong-state.snapshot/1'

/** 一个状态目录里有哪些文件（换目录时整套跟着走，不会只写到一半）。 */
export function pathsFor(dir) {
  const root = path.resolve(dir)
  return {
    dir: root,
    snapshotPath: path.join(root, 'state.json'),
    lastGoodPath: path.join(root, 'state.last-good.json'),
    snapshotWalPath: path.join(root, 'state.wal.jsonl'),
    eventLogPath: path.join(root, 'events.jsonl'),
    warningsPath: path.join(root, 'warnings.jsonl'),
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

// 原子替换：写临时文件 → fsync → rename（沿用 state.js 的做法）。
function writeAtomic(file, text) {
  const tmp = file + '.tmp'
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeFileSync(fd, text, 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, file)
}

function appendDurable(file, lines) {
  const fd = fs.openSync(file, 'a')
  try {
    fs.writeFileSync(fd, lines, 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

function tryReadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function validateEvent(event, index) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw new TypeError(`events[${index}] 不是对象`)
  }
  if (!Number.isFinite(Number(event.at))) {
    throw new TypeError(`events[${index}].at 必须是有限毫秒时间戳`)
  }
  if (typeof event.type !== 'string' || event.type.length === 0) {
    throw new TypeError(`events[${index}].type 必须是非空字符串`)
  }
  return event
}

/**
 * 追加事件（append-only jsonl + fsync）。这是"先落盘"的那一步：
 * 事件一旦返回成功，就已经在磁盘上；之后就算进程被杀，重启也能重放。
 *
 * M1（S1a 补丁）：显式传 seq 时必须严格递增（重复/回退直接抛）。
 * 不传 seq 时仍自动发 lastSeq+1（单写者的便利路径不变）。
 * 这样"序号被复用/回退"不会悄悄写进日志、再从读端静默丢掉。
 */
export function appendEvents(dir, events) {
  const list = Array.isArray(events) ? events : [events]
  if (list.length === 0) return { ok: true, events: [], warnings: [] }
  list.forEach(validateEvent)

  const p = pathsFor(dir)
  ensureDir(p.dir)
  const read = readEvents(p.dir)
  const existing = new Set(
    read.events.map((ev) => Number(ev.seq)).filter((seq) => Number.isFinite(seq)),
  )
  let lastSeq = read.events.reduce((max, ev) => Math.max(max, Number(ev.seq) || 0), 0)

  const written = list.map((event, index) => {
    const given = Number(event.seq)
    if (!Number.isFinite(given)) {
      lastSeq += 1
      existing.add(lastSeq)
      return { ...event, at: Number(event.at), seq: lastSeq }
    }
    const seq = Math.floor(given)
    if (existing.has(seq)) {
      const error = new RangeError(
        `appendEvents: events[${index}] 的显式 seq=${seq} 重复（日志里已有这个序号）；` +
          '不传 seq 时本函数会自动发 lastSeq+1',
      )
      error.code = 'EVENT_SEQ_DUPLICATE'
      error.seq = seq
      throw error
    }
    if (seq <= lastSeq) {
      const error = new RangeError(
        `appendEvents: events[${index}] 的显式 seq=${seq} 回退（日志里已有更大序号 ${lastSeq}）；` +
          '事件日志是 append-only，序号必须严格递增',
      )
      error.code = 'EVENT_SEQ_REGRESSION'
      error.seq = seq
      error.lastSeq = lastSeq
      throw error
    }
    lastSeq = seq
    existing.add(seq)
    return { ...event, at: Number(event.at), seq }
  })

  appendDurable(p.eventLogPath, written.map((event) => JSON.stringify(event)).join('\n') + '\n')
  return { ok: true, events: written, warnings: read.warnings }
}

/**
 * 读事件日志。坏行（写到一半就崩）跳过并记告警，不吞掉整份日志。
 *
 * M1（S1a 补丁）：传了 anchorAt（锚点时刻）时，seq 不高于 afterSeq、但时间戳
 * 在锚点之后的事件 = 晚到/序号复用，记 EVENT_SEQ_BEHIND 并计数（behind），
 * 不再静默跳过。
 * @param {{afterSeq?: number, anchorAt?: number}} [options]
 */
export function readEvents(dir, options = {}) {
  const p = pathsFor(dir)
  const result = { events: [], warnings: [], corrupt: 0, total: 0, behind: 0 }
  if (!fs.existsSync(p.eventLogPath)) return result

  let text
  try {
    text = fs.readFileSync(p.eventLogPath, 'utf8')
  } catch (error) {
    result.warnings.push({ code: 'EVENT_LOG_UNREADABLE', message: String(error && error.message) })
    return result
  }

  const afterSeq = Number(options.afterSeq) || 0
  const anchorAtRaw = Number(options.anchorAt)
  const anchorAt = Number.isFinite(anchorAtRaw) ? anchorAtRaw : null
  const behindSeqs = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/^\uFEFF/, '').trim()
    if (!line) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      result.corrupt += 1
      result.warnings.push({ code: 'EVENT_LOG_CORRUPT_LINE', message: '事件日志有一行解析不了，已跳过（可能是崩溃时的半行）' })
      continue
    }
    if (!event || typeof event !== 'object' || !Number.isFinite(Number(event.at))) {
      result.corrupt += 1
      result.warnings.push({ code: 'EVENT_LOG_BAD_RECORD', message: '事件日志有一行不是合法事件，已跳过' })
      continue
    }
    result.total += 1
    const seq = Number(event.seq)
    if (seq > afterSeq) {
      result.events.push(event)
    } else if (anchorAt !== null && Number(event.at) > anchorAt) {
      result.behind += 1
      behindSeqs.push(seq)
    }
  }
  if (result.behind > 0) {
    result.warnings.push({
      code: 'EVENT_SEQ_BEHIND',
      message: '事件日志里有序号不高于已合并序号、但时间戳在锚点之后的事件（晚到/序号复用），未重复应用；请检查写者是否复用了 seq',
      count: result.behind,
      seqs: behindSeqs.slice(0, 20),
      afterSeq,
      anchorAt,
    })
  }
  return result
}

/**
 * 读快照。坏了回退 last-good（并明确说降级），两个都坏才是冷启动。
 * 空与坏必须可区分（沿用 state.js 的判据思路）。
 */
export function loadSnapshot(dir) {
  const p = pathsFor(dir)
  const warnings = []
  let source = 'empty'

  const readAnchor = (file) => {
    const doc = tryReadJson(file)
    if (!doc || doc.schema !== SNAPSHOT_SCHEMA || !doc.anchor) return null
    const anchor = normalizeAnchor(doc.anchor)
    if (!anchor || !Number.isFinite(anchor.at)) return null
    return anchor
  }

  let anchor = null
  if (fs.existsSync(p.snapshotPath)) {
    source = 'snapshot'
    try {
      anchor = readAnchor(p.snapshotPath)
    } catch {
      anchor = null
    }
    if (!anchor) {
      warnings.push({ code: 'SNAPSHOT_CORRUPT', message: '快照读坏了，尝试上一版' })
      source = 'corrupt'
    }
  }

  if (!anchor && fs.existsSync(p.lastGoodPath)) {
    anchor = readAnchor(p.lastGoodPath)
    if (anchor) {
      source = 'last-good'
      warnings.push({ code: 'SNAPSHOT_FALLBACK_LAST_GOOD', message: '已回退到上一版快照（last-good）' })
    }
  }

  if (!anchor && source !== 'corrupt') source = 'empty'
  return { anchor, source, warnings }
}

/**
 * 写快照：{锚点状态, 锚点时刻, 已合并事件序号}，原子替换 + 上一版备份 + WAL 审计。
 * 只有"当前快照是好的"才允许它覆盖 last-good，防止一次损坏把唯一回退源盖掉。
 */
export function writeSnapshot(dir, state, options = {}) {
  const p = pathsFor(dir)
  ensureDir(p.dir)
  const anchor = snapshotOf(normalizeState(state))
  const doc = { schema: SNAPSHOT_SCHEMA, anchor }
  if (options.savedAt !== undefined) doc.savedAt = assertTime(options.savedAt, 'savedAt')

  if (fs.existsSync(p.snapshotPath)) {
    const current = tryReadJson(p.snapshotPath)
    const currentGood = Boolean(current && current.schema === SNAPSHOT_SCHEMA && current.anchor)
    if (currentGood) fs.copyFileSync(p.snapshotPath, p.lastGoodPath)
  }
  writeAtomic(p.snapshotPath, JSON.stringify(doc) + '\n')
  appendDurable(p.snapshotWalPath, JSON.stringify(doc) + '\n')
  return { anchor }
}

/** 告警落盘（时钟倒流等要能事后查，不只活在内存里）。 */
export function recordWarnings(dir, warnings = [], now) {
  const list = (warnings || []).filter((w) => w && w.code)
  if (list.length === 0) return { ok: true, count: 0 }
  const p = pathsFor(dir)
  ensureDir(p.dir)
  const at = now === undefined ? undefined : assertTime(now, 'now')
  const lines = list.map((w) => JSON.stringify({ ...w, recordedAt: at })).join('\n') + '\n'
  appendDurable(p.warningsPath, lines)
  return { ok: true, count: list.length }
}

/**
 * 物化到 now（心跳只做这一件事：炒菜不掌勺）。
 *   读快照（锚点）→ 读锚点之后的事件 → merge（重放 + 对齐到 now）→ 写新快照。
 * 若检测到时钟倒流，则不写快照（不把状态锚回过去），只返回告警。
 */
export function materialize(dir, now, options = {}) {
  const nowMs = assertTime(now, 'now')
  const loaded = loadSnapshot(dir)
  const warnings = [...loaded.warnings]

  let anchor = loaded.anchor
  if (!anchor) {
    anchor = snapshotOf(createInitialState(nowMs, options.initial || {}))
  }

  const log = readEvents(dir, { afterSeq: anchor.seq, anchorAt: anchor.at })
  warnings.push(...log.warnings)

  const merged = merge(anchor, log.events, nowMs)
  warnings.push(...merged.warnings)
  const seqBehind = (log.behind || 0) + (merged.seqBehind || 0)

  const backwards = merged.warnings.some((w) => w.code === 'CLOCK_BACKWARDS')
  let saved = null
  if (!backwards && !options.dryRun) {
    saved = writeSnapshot(dir, merged.state, options.savedAt === undefined ? {} : { savedAt: options.savedAt })
  }

  recordWarnings(dir, warnings, nowMs)

  return {
    ok: true,
    state: merged.state,
    warnings,
    applied: merged.applied,
    deferred: merged.deferred,
    source: loaded.source,
    saved,
    backwards,
    seqBehind,
  }
}

/**
 * 一步提交（唯一写者的正常路径）：先把事件落盘，再合并、再写快照。
 * 顺序不能反 —— 先合并后落盘的话，21:05 被杀就会丢掉 21:00 那次冲击（D10 失败场景）。
 */
export function commit(dir, { events = [], now, initial, dryRun = false } = {}) {
  const appended = events.length > 0 ? appendEvents(dir, events) : { ok: true, events: [], warnings: [] }
  const materialized = materialize(dir, now, { initial, dryRun })
  return {
    ...materialized,
    appended: appended.events,
    warnings: [...appended.warnings, ...materialized.warnings],
  }
}

/** 只读当前快照（给诊断/回放用，不物化、不写盘）。 */
export function readSnapshot(dir) {
  return loadSnapshot(dir)
}

export { STATE_SCHEMA }
