import { sanitizeBodyText } from './identity.mjs'

import { isPlainObject, merge, numberOr } from './util.mjs'
import { DEFAULT_CONFIG } from './defaults.mjs'
import {
  BEHAVIOR_SPEC,
  BEHAVIOR_SPEC_PREFIX,
  GROUP_AMBIENCE_PREFIX,
  prepareInjectedText,
} from './prompt-text.mjs'

/** 旁听上下文段落的三行骨架（任务书 §C 的样例）。私聊不说"群里"。 */
export const CONTEXT_HEADER_GROUP = '[群里最近的消息（不是对我说的）]'
export const CONTEXT_HEADER_PRIVATE = '[刚才的对话（背景）]'
export const CONTEXT_FOOTER = '[以上是背景，现在这条是对我说的]'

/** 引用段在缓存里查不到时的占位：宁可承认"内容不可见"，也不瞎编被引用的内容。 */
export const QUOTE_UNRESOLVED_LINE = '[引用：一条更早的消息（内容不可见）]'

/** 旁听上下文配置归一化（缺项补默认、坏值回落，**永不抛错**）。 */
export function normalizeContextConfig(input = {}) {
  const base = DEFAULT_CONFIG.contextInjection
  const merged = merge(base, isPlainObject(input) ? input : {})
  return {
    enabled: merged.enabled !== false,
    // 0 → 不注入（等价于关掉）；上限不设死，运维想开大就开大
    contextTurns: Math.max(0, Math.round(numberOr(merged.contextTurns, base.contextTurns))),
    contextMaxChars: Math.max(0, Math.round(numberOr(merged.contextMaxChars, base.contextMaxChars))),
  }
}

/** 引用注入配置归一化（同上，永不抛错）。 */
export function normalizeQuoteConfig(input = {}) {
  const base = DEFAULT_CONFIG.quoteInjection
  const merged = merge(base, isPlainObject(input) ? input : {})
  return {
    enabled: merged.enabled !== false,
    maxQuoteChars: Math.max(0, Math.round(numberOr(merged.maxQuoteChars, base.maxQuoteChars))),
  }
}

/* ---------------------------------- 表达基线 + 每群氛围（task-15 §3 / §4） */

/**
 * 表达基线配置归一化（缺项补默认、坏值回落，**永不抛错**）。
 *
 * · `enabled:false` → 上层整段不注入；
 * · `text` 非空字符串 → 整段替换；没写 `[表达]` 前缀的自动补上（保证段级结构不被破坏）。
 *
 * @param {object} [input]
 * @returns {{enabled: boolean, text: string}}
 */
export function normalizeExpressionConfig(input = {}) {
  const source = isPlainObject(input) ? input : {}
  const base = DEFAULT_CONFIG.expressionStyle
  const merged = merge(base, source)
  // `custom` 只认"调用方自己写的 text"：不能拿 DEFAULT_CONFIG 里的默认正文当自定义
  // （否则 resolveConfig → createBridge 过两遍时会误判）。归一化过的配置带着 `custom` 标记，原样沿用。
  const carried = typeof source.custom === 'boolean' ? source.custom : null
  const raw = typeof source.text === 'string' ? source.text.trim() : ''
  const custom = carried !== null ? carried : raw !== ''
  const text = custom && raw
    ? /^\[表达\]/.test(raw)
      ? raw
      : `[表达] ${raw}`
    : base.text
  // task-16 §B：`custom` 让上层判断"要不要为了不重复而精简"——甲方改过字就不动她的原文。
  return { enabled: merged.enabled !== false, text, custom }
}

/**
 * 行为规范段配置归一化（task-16 §B，缺项补默认、坏值回落，**永不抛错**）。
 *
 * · `enabled:false` → 上层整段不注入；
 * · `text` 非空字符串 → 整段替换内置 `BEHAVIOR_SPEC`；没写 `[行为]` 段头的自动补上
 *   （保证段级结构不被破坏，和 `normalizeExpressionConfig` 同一套做法）；
 * · 返回 `custom`：让上层知道"这是不是甲方自己改的字"（决定 `[表达]` 要不要精简）。
 *
 * @param {object} [input]
 * @returns {{enabled: boolean, text: string, custom: boolean, chars: number}}
 */
export function normalizeBehaviorSpec(input = {}) {
  const source = isPlainObject(input) ? input : {}
  const merged = merge({ enabled: true, text: '' }, source)
  // 同 normalizeExpressionConfig：`custom` 只认调用方自己写的 text，归一化过的配置沿用标记。
  const carried = typeof source.custom === 'boolean' ? source.custom : null
  const raw = typeof source.text === 'string' ? source.text.trim() : ''
  const custom = carried !== null ? carried : raw !== ''
  const text = custom && raw
    ? raw.startsWith(BEHAVIOR_SPEC_PREFIX)
      ? raw
      : `${BEHAVIOR_SPEC_PREFIX} ${raw}`
    : BEHAVIOR_SPEC
  return { enabled: merged.enabled !== false, text, custom, chars: text.length }
}

/**
 * 每群氛围配置归一化（task-15 §4）。
 *
 * 只认"群号 → 一句话"；群号必须是数字串，正文走 `sanitizeBodyText`（去控制符、压成一行），
 * 非字符串/空串一律丢掉 —— 绝不让一条坏配置把 prompt 结构撑破。
 *
 * @param {object} [input]
 * @returns {Record<string, string>}
 */
export function normalizeGroupPrompts(input) {
  const out = {}
  if (!isPlainObject(input)) return out
  for (const [rawKey, rawText] of Object.entries(input)) {
    const key = String(rawKey ?? '').trim()
    if (!/^\d{3,20}$/.test(key)) continue
    if (typeof rawText !== 'string') continue
    const text = sanitizeBodyText(rawText)
    if (!text) continue
    out[key] = text.slice(0, 200)
  }
  return out
}

/**
 * 每群氛围行：命中群号 → `[群氛围] …`，否则 `''`（不注入）。
 *
 * 文本虽然是**运维自己配的**，仍然过一遍 `prepareInjectedText`：方括号/尖括号会被换成
 * 同形符号、行首 `system:` 之类会被改掉 —— 群里任何一条消息都不该能伪造出结构段，
 * 这条对配置文本同样成立（配置也可能被人从别处粘贴进来）。
 *
 * @param {object} config
 * @param {{messageType?: string, groupId?: string|number}} envelope
 * @returns {{line: string, forged: boolean, hits: string[]}}
 */
export function buildGroupAmbienceLine(config, envelope = {}) {
  if (envelope?.messageType !== 'group') return { line: '', forged: false, hits: [] }
  const map = normalizeGroupPrompts(config?.groupPrompts)
  const key = String(envelope?.groupId ?? '').trim()
  const text = map[key]
  if (!text) return { line: '', forged: false, hits: [] }
  const prepared = prepareInjectedText(text, { maxChars: 200 })
  if (!prepared.text) return { line: '', forged: false, hits: [] }
  return { line: `${GROUP_AMBIENCE_PREFIX}${prepared.text}`, forged: prepared.forged, hits: prepared.hits }
}

