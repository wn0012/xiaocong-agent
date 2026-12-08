// 独处经历与记忆库桥接（S6）：
// 严格只调用现有 xiaocong-core/core/memory.js 导出的 episodeWrite / memoryWrite，
// 绝不修改 memory.db schema；未配置或模块缺失时安全降级为 noop。

import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)

const EPISODE_ACTIONS = new Set([
  'journal',
  'wish',
  'resolve_thought',
  'sleep_start',
  'sleep',
  'wake',
])

const MEMORY_ACTIONS = new Set(['journal', 'wish'])

function shortHash(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 10)
}

function finiteOrNull(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Number(n.toFixed(4)) : null
}

function clipText(text, maxChars = 240) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  const arr = Array.from(clean)
  if (arr.length <= maxChars) return clean
  return `${arr.slice(0, maxChars - 1).join('')}…`
}

function loadMemoryModule(memoryModulePath) {
  if (typeof memoryModulePath !== 'string' || !memoryModulePath.trim()) {
    return null
  }
  const resolved = path.resolve(memoryModulePath.trim())
  if (!fs.existsSync(resolved)) {
    return null
  }
  try {
    const mod = require(resolved)
    if (!mod || typeof mod.episodeWrite !== 'function' || typeof mod.memoryWrite !== 'function') {
      return null
    }
    return mod
  } catch {
    return null
  }
}

function buildEpisodeText(action, title, note) {
  const t = clipText(title, 60)
  const n = clipText(note, 180)
  if (action === 'journal') {
    if (t && n && n !== t) return `独处随记「${t}」：${n}`
    return `独处随记：${t || n || '随手记了几句'}`
  }
  if (action === 'wish') {
    if (t && n && n !== t) return `心里记下小愿望「${t}」：${n}`
    return `心里记下小愿望：${t || n || '有个小念想'}`
  }
  if (action === 'resolve_thought') {
    if (n && n !== t) return `放下一件惦记：${n}`
    return `放下一件惦记：${t || '心里轻快了些'}`
  }
  if (action === 'sleep_start' || action === 'sleep') {
    return `独处休息：${t || '去睡一觉'}`
  }
  if (action === 'wake') {
    return `醒来了：${n || t || '新的一段清醒时间'}`
  }
  return clipText(`${t}${n && n !== t ? `：${n}` : ''}`, 200)
}

function buildMemoryContent(action, title, note) {
  const t = clipText(title, 60)
  const n = clipText(note, 180)
  if (action === 'wish') {
    if (t && n && n !== t) return `小丛的小愿望（${t}）：${n}`
    return `小丛的小愿望：${n || t}`
  }
  if (t && n && n !== t) return `小丛独处随记（${t}）：${n}`
  return `小丛独处随记：${n || t}`
}

export class MemoryBridge {
  constructor({ memoryModulePath = '', memoryDbPath = '' } = {}) {
    this.memoryModulePath = typeof memoryModulePath === 'string' ? memoryModulePath.trim() : ''
    this.memoryDbPath = typeof memoryDbPath === 'string' ? memoryDbPath.trim() : ''
    this._mod = null
    this._loaded = false
    this._recentKeys = new Set()
  }

  _ensureModule() {
    if (!this._loaded) {
      this._loaded = true
      this._mod = loadMemoryModule(this.memoryModulePath)
    }
    return this._mod
  }

  isEnabled() {
    if (!this.memoryDbPath) return false
    return Boolean(this._ensureModule())
  }

  /**
   * 将有意义的独处动作写入 episodes 表，并对值得长期记住的 journal/wish 写入 memories 表。
   * 未配置或出错时安全降级，绝不抛异常。
   */
  recordSoloEpisode({ action, title = '', note = '', at = Date.now(), state = null, tags = [] } = {}) {
    const normalizedAction = typeof action === 'string' ? action.trim() : ''
    if (!EPISODE_ACTIONS.has(normalizedAction)) {
      return { ok: false, skipped: true, reason: 'unsupported_action' }
    }

    const mod = this._ensureModule()
    if (!mod || !this.memoryDbPath) {
      return { ok: false, skipped: true, reason: 'unconfigured_or_missing' }
    }

    const atMs = Number.isFinite(Number(at)) ? Number(at) : Date.now()
    const text = buildEpisodeText(normalizedAction, title, note)
    if (!text) {
      return { ok: false, skipped: true, reason: 'empty_text' }
    }

    const msgId = `solo:${normalizedAction}:${atMs}:${shortHash(text)}`
    const mergedTags = Array.from(
      new Set([
        'solo',
        normalizedAction,
        ...(Array.isArray(tags) ? tags.map((x) => String(x || '').trim()).filter(Boolean) : []),
      ]),
    )

    let episodeResult = null
    try {
      episodeResult = mod.episodeWrite(
        {
          ts: new Date(atMs).toISOString(),
          sessionKey: 'life:solo',
          route: 'solo',
          actor: 'self',
          text,
          msgId,
          affectV: finiteOrNull(state?.P),
          affectA: finiteOrNull(state?.A),
          affectD: finiteOrNull(state?.D),
          tags: mergedTags,
        },
        { dbPath: this.memoryDbPath },
      )
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err), episodeResult: null, memoryResult: null }
    }

    let memoryResult = null
    if (MEMORY_ACTIONS.has(normalizedAction)) {
      const rawBasisText = `${String(title || '').trim()}${String(note || '').trim()}`
      if (Array.from(rawBasisText).length >= 4) {
        const memContent = buildMemoryContent(normalizedAction, title, note)
        const dedupKey = `${normalizedAction}:${memContent}`
        if (this._recentKeys.has(dedupKey)) {
          memoryResult = { ok: true, duplicate: true, skippedByCache: true }
        } else {
          try {
            memoryResult = mod.memoryWrite(
              {
                subject: '小丛',
                subjectType: 'person',
                content: memContent,
                kind: normalizedAction === 'wish' ? 'plan' : 'event',
                basis: 'original',
                importance: normalizedAction === 'wish' ? 0.55 : 0.45,
                source: 'tool',
                at: new Date(atMs).toISOString(),
                ...(episodeResult?.ok && Number(episodeResult.id) > 0 ? { evidenceEpisodeIds: [Number(episodeResult.id)] } : {}),
              },
              { dbPath: this.memoryDbPath },
            )
            if (memoryResult?.ok) {
              this._recentKeys.add(dedupKey)
              if (this._recentKeys.size > 200) {
                const first = this._recentKeys.values().next().value
                this._recentKeys.delete(first)
              }
            }
          } catch (err) {
            memoryResult = { ok: false, error: String(err?.message ?? err) }
          }
        }
      }
    }

    return {
      ok: Boolean(episodeResult?.ok),
      episodeResult,
      memoryResult,
    }
  }
}

export function createMemoryBridge(options = {}) {
  return new MemoryBridge(options)
}
