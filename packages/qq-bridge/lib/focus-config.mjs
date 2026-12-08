import { isPlainObject, merge, numberOr } from './util.mjs'
import { DEFAULT_CONFIG } from './defaults.mjs'

/**
 * 专注窗口配置归一化（缺项补默认、坏值回落，**永不抛错**）。
 * resolveConfig 与 createBridge 都会调用它，所以单独测 createBridge 时也不会缺字段。
 *
 * @param {object} [input]
 */
export function normalizeFocusConfig(input = {}) {
  const base = DEFAULT_CONFIG.focus
  const merged = merge(base, isPlainObject(input) ? input : {})
  const out = { ...merged }

  out.enabled = merged.enabled !== false
  out.maxConcurrent = Math.max(1, Math.round(numberOr(merged.maxConcurrent, base.maxConcurrent)))
  out.warnTtlMin = Math.max(0, numberOr(merged.warnTtlMin, base.warnTtlMin))

  const nightFactor = Number(merged.nightFactor)
  out.nightFactor = Number.isFinite(nightFactor) && nightFactor > 0 && nightFactor <= 1
    ? nightFactor
    : base.nightFactor

  const closeLine = typeof merged.closeLine === 'string' ? merged.closeLine.trim() : ''
  out.closeLine = closeLine || base.closeLine

  out.tickIntervalMs = Math.max(50, numberOr(merged.tickIntervalMs, base.tickIntervalMs))
  out.suspendRecoverMin = Math.max(1, numberOr(merged.suspendRecoverMin, base.suspendRecoverMin))
  out.resumeRecoverMin = Math.max(1, numberOr(merged.resumeRecoverMin, base.resumeRecoverMin))

  // 接话门（task-10）：缺项补默认、坏值回落；lookback/minOverlap 至少 1
  out.relevanceGate = merged.relevanceGate !== false
  out.minOverlap = Math.max(1, Math.round(numberOr(merged.minOverlap, base.minOverlap)))
  out.lookback = Math.max(1, Math.round(numberOr(merged.lookback, base.lookback)))

  // 线程额度：只收 close/friend/group/none 的正数；主人额度固定不限（状态机内部处理）
  const quotas = {}
  const source = isPlainObject(merged.quotaByTier) ? merged.quotaByTier : {}
  for (const tier of ['close', 'friend', 'group', 'none']) {
    const value = Number(source[tier])
    if (Number.isFinite(value) && value >= 0) quotas[tier] = Math.floor(value)
  }
  out.quotaByTier = quotas
  return out
}

/**
 * 配置里的 `quotaByTier: {group: 8}` → 状态机要的 `{group: {quota: 8}}`。
 * lib/focus.mjs 只接受**对象 patch**（`typeof patch !== 'object'` 会被跳过），
 * 所以这里做一次形状转换，任务书/README 里的数字写法才真的生效。
 */
export function focusTierPatches(quotaByTier = {}) {
  const patches = {}
  for (const [rawTier, value] of Object.entries(isPlainObject(quotaByTier) ? quotaByTier : {})) {
    const n = Number(value)
    if (!Number.isFinite(n) || n < 0) continue
    patches[rawTier] = { quota: Math.floor(n) }
  }
  return patches
}

/* ------------------------------- task-20：情绪读数 / 关系增减的判定 */

/**
 * 问句/请求词：思路与 `lib/fast-lane.mjs` 的 `REQUEST_RE` 一致（"在问东西/在要东西"），
 * 但**词表内联在本文件**——零依赖、不改 lib（约束：只改 index.js 与 run-tests.mjs）。
 * 命中即"这条该接"，窗口内免 @ 时直接进 LLM。
 */
const FOCUS_REQUEST_RE =
  /(帮|看看|看一下|看下|查|搜|写|发|记|说|讲|告诉|为什么|怎么|什么|哪|谁|多少|几个|能不能|可不可以|可以|要不要|是不是|会不会|有没有|在吗|在不在|有空|问一下|请教|麻烦)/

/** 英文停用词：窗口内重叠判定要忽略，否则 "the/you" 一重合就误判成相关。 */
const EN_STOPWORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'am', 'do', 'does', 'did',
  'to', 'of', 'and', 'or', 'but', 'in', 'on', 'at', 'for', 'with', 'from', 'by', 'as',
  'i', 'me', 'my', 'we', 'us', 'you', 'your', 'he', 'she', 'it', 'they', 'them', 'this',
  'that', 'these', 'those', 'there', 'here', 'ok', 'okay', 'yes', 'no', 'haha', 'hahaha',
  'hi', 'hello', 'lol', 'pls', 'plz', 'thx', 'thanks',
])

/**
 * 中文语气/虚词字。只用来丢掉"整串都是语气"的 2-gram 与单字（规则：两个字都是虚词才丢），
 * 实词（明天/项目/评审）一个都不会被丢。
 */
const ZH_STOP_CHARS = new Set(
  '的了是在我你您他她它们咱啊呀吧呢吗嘛哦噢嗯哈呵嘿嘻嘎额嗷咦就都也还很太又再才要会能可该和跟与及或但而且所以因为如果这那个些有没不一上下里中对给让把被从到向于之把啦咯诶欸'.split(''),
)

/** 纯笑声/语气 2-gram（哈哈 / 嘿嘿 / 嗯嗯 / 哦哦…）：典型"旁听料"，不该算话题词。 */
const FOCUS_FILLER_RE = /^(哈|呵|嘿|嘻|嘎|哦|噢|嗯|额|嗷|咦|啊|啦|咯|诶|欸)+$/

/**
 * 窗口内相关性判定的分词器（纯函数，零依赖）。
 *
 * 规则（任务书 §接话门）：
 *   · 英文按单词；单个字母丢弃；英文停用词丢弃；
 *   · 数字 / ID 原样保留（群号、时间、订单号这类实体最容易重合）；
 *   · 中文按连续 CJK 串做 **2-gram 重叠滑窗**；纯语气/笑声 gram 丢弃；单字串只在不是语气字时保留；
 *   · `[CQ:...]`、`[表情]`/`[图片]` 这类占位先剥掉，免得把标记当词。
 *
 * @param {string} text
 * @returns {Set<string>}
 */
export function tokenizeFocusText(text = '') {
  const cleaned = String(text ?? '')
    .replace(/\[CQ:[^\]]*\]/gi, ' ')
    .replace(/\[[^\]\n]{0,16}\]/g, ' ')
    .toLowerCase()

  const tokens = new Set()

  // 英文按单词（允许内部数字/下划线，如 user_42 / abc123）
  for (const match of cleaned.matchAll(/[a-z][a-z0-9_]*/g)) {
    const word = match[0]
    if (word.length < 2 || EN_STOPWORDS.has(word)) continue
    tokens.add(word)
  }

  // 数字 / ID 原样
  for (const match of cleaned.matchAll(/\d+/g)) tokens.add(match[0])

  // 中文：连续 CJK 串 → 2-gram（重叠滑窗）
  for (const match of cleaned.matchAll(/[\u3400-\u4dbf\u4e00-\u9fff]+/g)) {
    const run = match[0]
    if (run.length === 1) {
      if (!ZH_STOP_CHARS.has(run)) tokens.add(run)
      continue
    }
    for (let i = 0; i + 2 <= run.length; i += 1) {
      const gram = run.slice(i, i + 2)
      if (ZH_STOP_CHARS.has(gram[0]) && ZH_STOP_CHARS.has(gram[1])) continue
      if (FOCUS_FILLER_RE.test(gram)) continue
      tokens.add(gram)
    }
  }

  return tokens
}

/**
 * 接话门判定（纯函数，可直接单测）。
 *
 * 直接接：含 `？`/`?` → question；命中请求词 → request；
 *        与 `recentTexts`（最近 lookback 轮窗口主人的话）去重后重叠 ≥ minOverlap → overlap。
 * 只旁听：都不满足 → not_relevant（listened_only=true，调用方只 touch 续期、不进 LLM）。
 *
 * @param {{text?: string, recentTexts?: string[], minOverlap?: number}} [input]
 * @returns {{gate: 'question'|'request'|'overlap'|'not_relevant', overlap: number, listened_only: boolean}}
 */
export function judgeFocusRelevance(input = {}) {
  const text = String(input.text ?? '')
  const minOverlap = Math.max(1, Math.round(numberOr(input.minOverlap, DEFAULT_CONFIG.focus.minOverlap)))

  const tokens = tokenizeFocusText(text)
  const recentTokens = new Set()
  for (const item of Array.isArray(input.recentTexts) ? input.recentTexts : []) {
    for (const token of tokenizeFocusText(item)) recentTokens.add(token)
  }

  let overlap = 0
  for (const token of tokens) if (recentTokens.has(token)) overlap += 1

  let gate = 'not_relevant'
  if (/[？?]/.test(text)) gate = 'question'
  else if (FOCUS_REQUEST_RE.test(text)) gate = 'request'
  else if (overlap >= minOverlap) gate = 'overlap'

  return { gate, overlap, listened_only: gate === 'not_relevant' }
}

