/**
 * 分条发送（task-16 §A）：把一段回复切成 1–2 条「意群」，像人一条一句地发。
 *
 * 甲方原话："她太人机"的真身之一是**一次一大段、不分条**。这里只做纯切分，不碰 IO：
 *   · 先按句末标点（`。！？!?~…`）和换行切成句子；
 *   · 贪心合并成 ≤maxChunks 条，每条尽量 ≤maxCharsPerChunk 字；
 *   · **绝不硬拆句子**：一条要么是整句，要么是若干整句合并；
 *   · 单句本身已超长（>maxCharsPerChunk）→ 该条单独成条，不切。
 *
 * 零外部依赖；坏输入（null / 数字 / 空串 / 怪参数）一律降级、**永不抛错**。
 * 约束来源：任务书 §A；结构参考「定」的【分条与节奏】（学结构，不抄字）。
 */

/** 分条配置默认值（与 DEFAULT_CONFIG.burst 同形，方便单独单测）。 */
export const BURST_DEFAULTS = {
  enabled: true,
  maxChunks: 2,
  maxCharsPerChunk: 60,
  minGapMs: 800,
  maxGapMs: 1500,
  // 自由分条的新字段（splitOnNewline / privateMaxChunks / groupMaxChunks）刻意不放进默认值：
  // 没配 = 完全沿用旧行为，且默认值/归一化结果与改造前同形（旧单测按形状比对）。
}

/** 句末标点：出现这些字符就算一句说完（连续出现整体算一个句末，如 `……`、`？！`）。 */
const TERMINATORS = '。！？!?~…'

/** 句末常跟的收尾引号/括号：跟着前一句走，不单独成句。 */
const CLOSERS = '”"』」）)】》'

function numberOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/**
 * 按句末标点/换行切句（保留标点与收尾引号）。
 *
 * @param {string} text
 * @returns {string[]} 句子列表（每项已 trim，空句已丢弃）
 */
export function splitSentences(text) {
  const source = typeof text === 'string' ? text : String(text ?? '')
  const out = []
  let buf = ''
  const flush = () => {
    const trimmed = buf.trim()
    if (trimmed) out.push(trimmed)
    buf = ''
  }
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '\n' || ch === '\r') {
      flush()
      continue
    }
    buf += ch
    if (TERMINATORS.includes(ch)) {
      // `！！`、`？！`、`……` 这类连写整体算一个句末，不要切出空句/半个标点
      while (i + 1 < source.length && TERMINATORS.includes(source[i + 1])) {
        buf += source[i + 1]
        i += 1
      }
      while (i + 1 < source.length && CLOSERS.includes(source[i + 1])) {
        buf += source[i + 1]
        i += 1
      }
      flush()
    }
  }
  flush()
  return out
}

/** 合并两句时用不用补换行：前一句没以句末标点收尾（例如是换行切出来的）就补一个。 */
function joinSentences(head, next) {
  if (!head) return next
  const last = head[head.length - 1]
  return TERMINATORS.includes(last) || CLOSERS.includes(last) ? head + next : `${head}\n${next}`
}

/**
 * 自由分条（按换行）：她写了几行就发几条；单行过长再按句末标点贪心切；
 * 总数超过 maxChunks 时，多出来的行并进最后一条（不丢字）。
 */
function splitBurstByNewline(value, maxChunks, maxChars) {
  const lines = value
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
  const pieces = []
  for (const line of lines) {
    if (line.length <= maxChars) {
      pieces.push(line)
      continue
    }
    // 超长的一行：再按句末标点贪心合并（每条尽量 ≤maxChars，不硬拆句子）
    const sentences = splitSentences(line)
    if (sentences.length <= 1) {
      pieces.push(line)
      continue
    }
    let current = ''
    for (const sentence of sentences) {
      if (!current) {
        current = sentence
        continue
      }
      const merged = joinSentences(current, sentence)
      if (merged.length <= maxChars) {
        current = merged
      } else {
        pieces.push(current)
        current = sentence
      }
    }
    if (current) pieces.push(current)
  }
  if (pieces.length === 0) return []
  if (pieces.length <= maxChunks) return pieces
  const head = pieces.slice(0, Math.max(0, maxChunks - 1))
  const tail = pieces.slice(Math.max(0, maxChunks - 1)).join('\n')
  return [...head, tail]
}

/**
 * 核心切分（纯函数、导出、可单测）。
 *
 * @param {string} text 一段回复
 * @param {{maxChunks?: number, maxCharsPerChunk?: number}} [options]
 * @returns {string[]} 1–maxChunks 条；空输入/纯空白 → `[]`
 */
export function splitBurst(text, options = {}) {
  const source = typeof text === 'string' ? text : String(text ?? '')
  const value = source.trim()
  if (!value) return []

  const opts = options !== null && typeof options === 'object' ? options : {}
  const maxChunks = Math.max(1, Math.floor(numberOr(opts.maxChunks, BURST_DEFAULTS.maxChunks)))
  const maxChars = Math.max(1, Math.floor(numberOr(opts.maxCharsPerChunk, BURST_DEFAULTS.maxCharsPerChunk)))

  // 只有一句（或压根没有句末标点）→ 原样一条，绝不切
  if (opts.splitOnNewline === true) {
    return splitBurstByNewline(value, maxChunks, maxChars)
  }
  const sentences = splitSentences(value)
  if (sentences.length <= 1) return [value]
  if (maxChunks === 1) return [value]

  const chunks = []
  let current = ''
  for (const sentence of sentences) {
    if (!current) {
      current = sentence
      continue
    }
    // 已经到「最后一条」的额度：剩余句子全部并进最后一条（不再切，也不丢字）
    const atLastSlot = chunks.length === maxChunks - 1
    if (atLastSlot) {
      current = joinSentences(current, sentence)
      continue
    }
    const merged = joinSentences(current, sentence)
    if (merged.length <= maxChars) {
      current = merged
      continue
    }
    chunks.push(current)
    current = sentence
  }
  if (current) chunks.push(current)
  return chunks
}

/**
 * 分条配置归一化：缺项补默认、坏值回落、min/max 反了就掰正，**永不抛错**。
 *
 * @param {object} [input]
 * @returns {{enabled: boolean, maxChunks: number, maxCharsPerChunk: number, minGapMs: number, maxGapMs: number}}
 */
export function normalizeBurstConfig(input = {}) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const enabled = source.enabled !== false
  const maxChunks = Math.max(1, Math.round(numberOr(source.maxChunks, BURST_DEFAULTS.maxChunks)))
  const maxCharsPerChunk = Math.max(
    1,
    Math.round(numberOr(source.maxCharsPerChunk, BURST_DEFAULTS.maxCharsPerChunk)),
  )
  const minGapMs = Math.max(0, Math.round(numberOr(source.minGapMs, BURST_DEFAULTS.minGapMs)))
  const rawMaxGap = Math.max(0, Math.round(numberOr(source.maxGapMs, BURST_DEFAULTS.maxGapMs)))
  // maxGap < minGap 的坏配置：以 minGap 为准（宁可慢一点，也不要出现"负间隔"）
  const maxGapMs = Math.max(minGapMs, rawMaxGap)
  const splitOnNewline = source.splitOnNewline === true
  const posIntOrNull = (value) => {
    const n = Number(value)
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : null
  }
  const privateMaxChunks = posIntOrNull(source.privateMaxChunks)
  const groupMaxChunks = posIntOrNull(source.groupMaxChunks)
  // 新字段只在真的配了的时候才出现：没配 → 返回值与改造前完全同形（旧单测的 deepEqual 不受影响）
  const out = { enabled, maxChunks, maxCharsPerChunk, minGapMs, maxGapMs }
  if (splitOnNewline) out.splitOnNewline = true
  if (privateMaxChunks) out.privateMaxChunks = privateMaxChunks
  if (groupMaxChunks) out.groupMaxChunks = groupMaxChunks
  return out
}

/**
 * 按会话类型取条数上限：私聊/群聊各自的硬顶（没配就沿用 maxChunks）。
 *
 * @param {object} burstConfig
 * @param {{messageType?: string}} [envelope]
 */
export function resolveBurstForEnvelope(burstConfig, envelope = {}) {
  const cfg = normalizeBurstConfig(burstConfig)
  if (envelope?.messageType === 'private' && cfg.privateMaxChunks) {
    return { ...cfg, maxChunks: cfg.privateMaxChunks }
  }
  if (envelope?.messageType === 'group' && cfg.groupMaxChunks) {
    return { ...cfg, maxChunks: cfg.groupMaxChunks }
  }
  return cfg
}

/**
 * 条间随机间隔（毫秒）：落 [minGapMs, maxGapMs]，rng 可注入（测试可复现）。
 * 坏 rng（NaN / 越界）→ 取中点，绝不产生 NaN 延时。
 *
 * @param {() => number} [rng]
 * @param {{minGapMs?: number, maxGapMs?: number}} [config]
 * @returns {number}
 */
export function burstGapMs(rng = Math.random, config = {}) {
  const cfg = normalizeBurstConfig(config)
  const roll = typeof rng === 'function' ? Number(rng()) : Number.NaN
  const safe = Number.isFinite(roll) && roll >= 0 && roll < 1 ? roll : 0.5
  return Math.round(cfg.minGapMs + safe * (cfg.maxGapMs - cfg.minGapMs))
}

/**
 * 把发言闸切好的 chunks 展开成"真正要发出去的条"。
 *
 * `enabled:false` → 原样返回 chunks（行为等同改造前，一个字符都不动）。
 *
 * @param {string[]} chunks
 * @param {object} [options] 分条配置 + `enabled`
 * @returns {string[]}
 */
export function planBurstChunks(chunks, options = {}) {
  const cfg = normalizeBurstConfig(options)
  const list = Array.isArray(chunks) ? chunks : []
  const pieces = []
  for (const chunk of list) {
    if (typeof chunk !== 'string' || !chunk.trim()) continue
    const parts = cfg.enabled ? splitBurst(chunk, cfg) : [chunk]
    for (const part of parts) pieces.push(part)
  }
  return pieces
}
