// lib/interest-match.mjs —— 纯本地 0 成本兴趣匹配 + 概率提权 + 冷却 + 隐私二次防线
//
// 不做任何网络/LLM 调用；坏输入不抛错，失败静默降级。

export const DEFAULT_INTEREST_TOPIC = Object.freeze({
  enabled: false,
  groups: [],
  minBoostRate: 0.15,
  maxBoostRate: 0.25,
  cooldownMs: 300_000,
  cacheTtlMs: 60_000,
  minTokenLen: 2,
})

const VALID_GROUP_ID_RE = /^\d{3,20}$/

/** 高频水群停用词集（统一小写），防止日常水群误触发。 */
export const INTEREST_STOPWORDS = new Set([
  '哈哈',
  '哈哈哈',
  '哈哈哈哈',
  '好的',
  '好吧',
  '收到',
  '大家',
  '今天',
  '明天',
  '昨天',
  '一下',
  '什么',
  '怎么',
  '觉得',
  '可以',
  '真的',
  '这个',
  '那个',
  '已经',
  '知道',
  '现在',
  '时候',
  '问题',
  '意思',
  '测试',
  '小丛',
  '测试体',
  '就是',
  '还是',
  '不是',
  '没有',
  '因为',
  '所以',
  '如果',
  '但是',
  '然后',
  '这么',
  '那么',
  '自己',
  '我们',
  '你们',
  '他们',
  '其实',
  '感觉',
  '应该',
  '可能',
  '确实',
  '嗯嗯',
  '哦哦',
  '谢谢',
  '谢谢你',
  '有人吗',
  '在吗',
  '你好',
  '早上好',
  '晚上好',
  '晚安',
])

const STOPWORDS_STRIP_RE = new RegExp(
  [...INTEREST_STOPWORDS]
    .sort((a, b) => b.length - a.length)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|'),
  'gi',
)

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function isStopword(term) {
  const clean = String(term ?? '').trim().toLowerCase()
  if (!clean) return true
  return INTEREST_STOPWORDS.has(clean)
}

/**
 * 归一化 interestTopic 配置：
 * - minBoostRate <= maxBoostRate 且在 [0, 1]
 * - groups 仅保留 3-20 位数字群号字符串（去重）
 */
export function normalizeInterestTopicConfig(input = {}) {
  const base = DEFAULT_INTEREST_TOPIC
  const source = isPlainObject(input) ? input : {}

  const enabled = source.enabled === true
  const rawGroups = Array.isArray(source.groups) ? source.groups : []
  const groupSet = new Set()
  for (const item of rawGroups) {
    const s = String(item ?? '').trim()
    if (VALID_GROUP_ID_RE.test(s)) {
      groupSet.add(s)
    }
  }

  let minBoostRate = clampNumber(source.minBoostRate, base.minBoostRate, 0, 1)
  let maxBoostRate = clampNumber(source.maxBoostRate, base.maxBoostRate, 0, 1)
  if (minBoostRate > maxBoostRate) {
    maxBoostRate = minBoostRate
  }

  const cooldownMs = Math.round(clampNumber(source.cooldownMs, base.cooldownMs, 0, 24 * 60 * 60_000))
  const cacheTtlMs = Math.round(clampNumber(source.cacheTtlMs, base.cacheTtlMs, 0, 24 * 60 * 60_000))
  const minTokenLen = Math.round(clampNumber(source.minTokenLen, base.minTokenLen, 1, 10))

  return {
    enabled,
    groups: [...groupSet],
    minBoostRate,
    maxBoostRate,
    cooldownMs,
    cacheTtlMs,
    minTokenLen,
  }
}

/**
 * 内置分词器：英文词、数字、中文 2-gram（过滤停用词与过短词）。
 */
function tokenizeInterestText(text = '', minTokenLen = 2, customTokenize = null) {
  const out = new Set()
  if (typeof customTokenize === 'function') {
    try {
      const res = customTokenize(String(text ?? ''))
      if (res && typeof res[Symbol.iterator] === 'function') {
        for (const t of res) {
          const clean = String(t ?? '').trim().toLowerCase()
          if (clean.length >= minTokenLen && !isStopword(clean)) {
            out.add(clean)
          }
        }
        return out
      }
    } catch {
      // 回落内置分词
    }
  }

  const cleaned = String(text ?? '').toLowerCase().replace(STOPWORDS_STRIP_RE, ' ')
  for (const match of cleaned.matchAll(/[a-z][a-z0-9_]+/g)) {
    const w = match[0]
    if (w.length >= minTokenLen && !isStopword(w)) out.add(w)
  }
  for (const match of cleaned.matchAll(/\d+/g)) {
    const d = match[0]
    if (d.length >= minTokenLen && !isStopword(d)) out.add(d)
  }
  for (const match of cleaned.matchAll(/[\u3400-\u4dbf\u4e00-\u9fff]+/g)) {
    const run = match[0]
    if (run.length < minTokenLen) continue
    if (run.length === 1) {
      if (!isStopword(run)) out.add(run)
      continue
    }
    for (let i = 0; i + 2 <= run.length; i += 1) {
      const gram = run.slice(i, i + 2)
      if (gram.length >= minTokenLen && !isStopword(gram)) {
        out.add(gram)
      }
    }
  }
  return out
}

/**
 * 从单条信号提取可匹配词条（带可见域二次兜底）。
 * - owner_private 一律丢弃返回 []
 */
export function extractSignalTerms(signal, { minTokenLen = 2, tokenize = null } = {}) {
  if (!signal || typeof signal !== 'object') return []
  if (signal.visibility === 'owner_private') return []

  const minLen = Math.max(1, Math.round(clampNumber(minTokenLen, 2, 1, 10)))
  const terms = new Set()

  const shortCandidates = []
  if (typeof signal.text === 'string' && signal.text.trim()) {
    const t = signal.text.trim()
    if (t.length <= 12) shortCandidates.push(t)
  }
  for (const field of ['term', 'topic', 'subject']) {
    if (typeof signal[field] === 'string' && signal[field].trim()) {
      const t = signal[field].trim()
      if (t.length <= 12) shortCandidates.push(t)
    }
  }
  for (const listField of ['aliases', 'keywords', 'terms']) {
    if (Array.isArray(signal[listField])) {
      for (const item of signal[listField]) {
        if (typeof item === 'string' && item.trim()) {
          const t = item.trim()
          if (t.length <= 12) shortCandidates.push(t)
        }
      }
    }
  }

  for (const item of shortCandidates) {
    const clean = item.toLowerCase()
    if (clean.length >= minLen && !isStopword(clean)) {
      terms.add(clean)
    }
  }

  const mainText = typeof signal.text === 'string' ? signal.text.trim() : ''
  if (mainText.length > 8) {
    const tokens = tokenizeInterestText(mainText, minLen, tokenize)
    for (const tok of tokens) {
      terms.add(tok)
    }
  }

  return [...terms]
}

function collectShortTerms(signal, minLen) {
  const list = []
  const pushIfShort = (raw) => {
    if (typeof raw !== 'string') return
    const t = raw.trim()
    if (t.length >= minLen && t.length <= 12 && !isStopword(t)) {
      list.push(t)
    }
  }

  // 主文本若为短词（<=12 且非 >8 长句，或 9-12 也可作完整短语）
  if (typeof signal.text === 'string') {
    const t = signal.text.trim()
    if (t.length >= minLen && t.length <= 12 && !isStopword(t)) {
      list.push(t)
    }
  }
  for (const field of ['term', 'topic', 'subject']) {
    pushIfShort(signal[field])
  }
  for (const listField of ['aliases', 'keywords', 'terms']) {
    if (Array.isArray(signal[listField])) {
      for (const item of signal[listField]) pushIfShort(item)
    }
  }
  return list
}

function computeBoostRate(signal, minBoostRate, maxBoostRate) {
  const minR = clampNumber(minBoostRate, DEFAULT_INTEREST_TOPIC.minBoostRate, 0, 1)
  let maxR = clampNumber(maxBoostRate, DEFAULT_INTEREST_TOPIC.maxBoostRate, 0, 1)
  if (minR > maxR) maxR = minR

  const weight = clampNumber(signal?.weight, 0.5, 0, 1)
  const wantsBonus = signal?.wantsToSpeak === true ? 0.03 : 0
  const raw = minR + (maxR - minR) * weight + wantsBonus
  return Number(clampNumber(raw, minR, minR, maxR).toFixed(4))
}

/**
 * 将消息文本与兴趣信号列表进行本地 0 成本匹配。
 */
export function matchInterestSignals(
  messageText,
  signals,
  {
    minBoostRate = DEFAULT_INTEREST_TOPIC.minBoostRate,
    maxBoostRate = DEFAULT_INTEREST_TOPIC.maxBoostRate,
    minTokenLen = DEFAULT_INTEREST_TOPIC.minTokenLen,
    tokenize = null,
  } = {},
) {
  const empty = { matched: false, boostRate: 0, matchedTerms: [], signal: null }
  const msg = String(messageText ?? '').trim()
  if (!msg) return empty

  const list = Array.isArray(signals)
    ? signals
    : Array.isArray(signals?.signals)
      ? signals.signals
      : []
  if (list.length === 0) return empty

  const minLen = Math.max(1, Math.round(clampNumber(minTokenLen, 2, 1, 10)))
  const msgLower = msg.toLowerCase()
  const msgTokens = tokenizeInterestText(msg, minLen, tokenize)
  // 若消息本身剔除停用词后没有任何有效内容，且整句也在停用词中，直接不匹配
  if (msgTokens.size === 0 && isStopword(msgLower)) {
    return empty
  }

  let best = null

  for (const sig of list) {
    if (!sig || typeof sig !== 'object') continue
    // 可见域二次兜底：owner_private 一律丢弃
    if (sig.visibility === 'owner_private') continue

    const mainText = typeof sig.text === 'string' ? sig.text.trim() : ''
    const mainLower = mainText.toLowerCase()
    const matchedSet = new Set()

    // 1. 短词 / 主题名 / 别名（2-12 字符）：过滤停用词后直接子串命中（大小写不敏感）
    const shortTerms = collectShortTerms(sig, minLen)
    for (const term of shortTerms) {
      if (msgLower.includes(term.toLowerCase())) {
        matchedSet.add(term)
      }
    }

    // 2. 长句（如 thought.text > 8 字）：完整短语命中 或 至少命中 2 个不同非停用词 token
    if (mainText.length > 8) {
      if (mainLower.length >= minLen && !isStopword(mainLower) && msgLower.includes(mainLower)) {
        matchedSet.add(mainText)
      } else {
        const sigTokens = tokenizeInterestText(mainText, minLen, tokenize)
        const tokenHits = []
        for (const tok of sigTokens) {
          if (msgTokens.has(tok) || msgLower.includes(tok)) {
            tokenHits.push(tok)
          }
        }
        if (tokenHits.length >= 2) {
          for (const tok of tokenHits) matchedSet.add(tok)
        }
      }
    }

    if (matchedSet.size === 0) continue

    const weight = clampNumber(sig.weight, 0.5, 0, 1)
    const boostRate = computeBoostRate(sig, minBoostRate, maxBoostRate)
    const matchedTerms = [...matchedSet]

    if (
      !best ||
      boostRate > best.boostRate ||
      (boostRate === best.boostRate && matchedTerms.length > best.matchedTerms.length)
    ) {
      best = {
        matched: true,
        boostRate,
        matchedTerms,
        signal: {
          kind: typeof sig.kind === 'string' && sig.kind ? sig.kind : 'topic',
          text: mainText,
          visibility: typeof sig.visibility === 'string' && sig.visibility ? sig.visibility : 'public',
          weight,
        },
      }
    }
  }

  return best ?? empty
}

/**
 * 群级兴趣触发冷却管理器（默认 5 分钟）。
 */
export class InterestCooldowns {
  constructor({ now = Date.now } = {}) {
    this.now = typeof now === 'function' ? now : Date.now
    this.untilByGroup = new Map()
  }

  remainingMs(groupId, now = this.now()) {
    const key = String(groupId ?? '').trim()
    if (!key) return 0
    const until = this.untilByGroup.get(key)
    if (until === undefined) return 0
    const at = Number.isFinite(Number(now)) ? Number(now) : this.now()
    if (at >= until) {
      this.untilByGroup.delete(key)
      return 0
    }
    return until - at
  }

  isCooling(groupId, now = this.now()) {
    return this.remainingMs(groupId, now) > 0
  }

  markTriggered(groupId, now = this.now(), cooldownMs = DEFAULT_INTEREST_TOPIC.cooldownMs) {
    const key = String(groupId ?? '').trim()
    if (!key) return 0
    const at = Number.isFinite(Number(now)) ? Number(now) : this.now()
    const ms = Math.max(0, Math.round(clampNumber(cooldownMs, DEFAULT_INTEREST_TOPIC.cooldownMs, 0, 24 * 60 * 60_000)))
    if (ms <= 0) {
      this.untilByGroup.delete(key)
      return 0
    }
    const until = at + ms
    this.untilByGroup.set(key, until)
    return until
  }

  clear() {
    this.untilByGroup.clear()
  }
}
