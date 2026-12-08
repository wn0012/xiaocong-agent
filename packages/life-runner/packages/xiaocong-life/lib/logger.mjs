// 采样日志追加写（UTF-8 无 BOM，永不清空）与事件日志安全归档。

import fs from 'node:fs'
import path from 'node:path'

import { pathsFor, readSnapshot } from '../../xiaocong-state/index.js'
import { formatLocalTime } from './clock-text.mjs'

const DEFAULT_MAX_BYTES = 1024 * 1024
const DEFAULT_MAX_LINES = 5000

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function appendDurable(filePath, text) {
  const fd = fs.openSync(filePath, 'a')
  try {
    fs.writeFileSync(fd, text, 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

function writeAtomic(filePath, text) {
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
 * 追加写入一条采样日志到 samples-YYYY-MM-DD.jsonl（UTF-8 无 BOM，永不清空）。
 * @param {string} logDir 日志目录
 * @param {object} entry 采样记录（必须包含有限毫秒时间戳 at / now / ts）
 */
export function appendSampleLog(logDir, entry) {
  if (typeof logDir !== 'string' || !logDir.trim()) {
    throw new TypeError('logDir 必须是非空路径字符串')
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new TypeError('entry 必须是对象')
  }
  const ts = entry.at ?? entry.now ?? entry.ts
  const { date } = formatLocalTime(ts)
  ensureDir(logDir)
  const filePath = path.join(logDir, `samples-${date}.jsonl`)
  const line = `${JSON.stringify(entry)}\n`
  appendDurable(filePath, line)
  return { ok: true, filePath, date }
}

function uniqueArchivePath(archiveDir, tag) {
  let candidate = path.join(archiveDir, `events-${tag}.jsonl`)
  let suffix = 1
  while (fs.existsSync(candidate)) {
    candidate = path.join(archiveDir, `events-${tag}-${suffix}.jsonl`)
    suffix += 1
  }
  return candidate
}

/**
 * 当 events.jsonl 超过体积或行数上限时，只归档 seq <= snapshot.seq 的已合并事件
 * 到 stateDir/archive/events-<ts>.jsonl；未合并事件与无法确认已合并的行原子保留、绝不丢失。
 */
export function rotateEventsIfNeeded(stateDir, opts = {}) {
  if (typeof stateDir !== 'string' || !stateDir.trim()) {
    throw new TypeError('stateDir 必须是非空路径字符串')
  }
  const maxBytes = Number.isFinite(Number(opts.maxBytes)) && Number(opts.maxBytes) > 0
    ? Number(opts.maxBytes)
    : DEFAULT_MAX_BYTES
  const maxLines = Number.isFinite(Number(opts.maxLines)) && Number(opts.maxLines) > 0
    ? Math.trunc(Number(opts.maxLines))
    : DEFAULT_MAX_LINES

  const p = pathsFor(stateDir)
  if (!fs.existsSync(p.eventLogPath)) {
    return { rotated: false, reason: 'no_file' }
  }

  const stat = fs.statSync(p.eventLogPath)
  const rawText = fs.readFileSync(p.eventLogPath, 'utf8')
  const rawLines = rawText
    .split('\n')
    .map((line) => line.replace(/^\uFEFF/, '').trim())
    .filter((line) => line.length > 0)

  if (stat.size <= maxBytes && rawLines.length <= maxLines) {
    return { rotated: false, reason: 'below_threshold', bytes: stat.size, lines: rawLines.length }
  }

  const snap = readSnapshot(stateDir)
  const mergedSeq = snap.anchor ? Number(snap.anchor.seq) || 0 : 0
  if (mergedSeq <= 0) {
    return { rotated: false, reason: 'no_merged_seq', bytes: stat.size, lines: rawLines.length }
  }

  const archivedLines = []
  const keptLines = []

  for (const line of rawLines) {
    let parsed = null
    try {
      parsed = JSON.parse(line)
    } catch {
      parsed = null
    }
    const seq = parsed && typeof parsed === 'object' ? Number(parsed.seq) : NaN
    if (Number.isFinite(seq) && seq <= mergedSeq) {
      archivedLines.push(line)
    } else {
      keptLines.push(line)
    }
  }

  if (archivedLines.length === 0) {
    return { rotated: false, reason: 'nothing_to_archive', mergedSeq, keptCount: keptLines.length }
  }

  const archiveDir = path.join(p.dir, 'archive')
  ensureDir(archiveDir)
  const tag = Number.isFinite(Number(opts.now)) ? Math.trunc(Number(opts.now)) : Date.now()
  const archivePath = uniqueArchivePath(archiveDir, tag)

  // 先写归档文件并 fsync，再原子替换原 events.jsonl，保证崩溃不丢未合并事件。
  writeAtomic(archivePath, `${archivedLines.join('\n')}\n`)
  const keptBody = keptLines.length > 0 ? `${keptLines.join('\n')}\n` : ''
  writeAtomic(p.eventLogPath, keptBody)

  return {
    rotated: true,
    archivePath,
    archivedCount: archivedLines.length,
    keptCount: keptLines.length,
    mergedSeq,
  }
}
