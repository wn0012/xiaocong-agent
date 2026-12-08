import { PROACTIVE_BANNED_RE } from './proactive-config.mjs'

/** 句末标点（中英文）+ 换行 —— 逐句判定的切分点。 */
const SENTENCE_END_CHARS = '。！？；!?;\n'
/** 句末紧跟的右括号/右引号一并算这一句（"（…。）" 才不会漏出一个"）"）。 */
const SENTENCE_TAIL_CHARS = '）)」』"”\'’'

/**
 * 按句切分（保留句末标点），并吸收紧跟的右括号/右引号。
 * @param {string} text
 * @returns {string[]}
 */
function splitScrubSentences(text) {
  const raw = String(text ?? '')
  const out = []
  let start = 0
  let i = 0
  while (i < raw.length) {
    if (!SENTENCE_END_CHARS.includes(raw[i])) {
      i += 1
      continue
    }
    let end = i + 1
    while (end < raw.length && SENTENCE_TAIL_CHARS.includes(raw[end])) end += 1
    out.push(raw.slice(start, end))
    start = end
    i = end
  }
  if (start < raw.length) out.push(raw.slice(start))
  return out
}

/**
 * 强内部标记：命中即**整句删除**。
 * 这几类是"模型一开口就不该说"的：记忆 id、rev、模块、插件、工具调用痕迹。
 */
const SCRUB_STRONG_RES = [
  /\bid\s*[=:：]\s*\d+/i, // id=6 / ID: 12
  /记忆\s*id/i, // 记忆 id / 记忆ID
  /记忆\s*#\s*\d+/, // 记忆#7（裸 #7 不算，必须紧跟"记忆"）
  /\bmemory_[a-z0-9_]+/i,
  /\bstate_[a-z0-9_]+/i,
  /\bmind_[a-z0-9_]+/i,
  /\brev\s*[=:：]/i, // rev=165
  /模块/,
  /插件/,
  /工具调用/,
  /工具返回/,
  /工具结果/,
  /工具名/,
]

/**
 * 内部名词：正常聊天里也可能出现（"这本书讲数据库"），
 * **必须同时命中一个动作词**才算内部话 —— 避免过度删除正常聊天。
 */
const SCRUB_NOUN_RE = /记忆库|数据库|sqlite|表结构|字段|schema|索引|主键|json|api|接口|工具/i

/** 动作词：自指"我刚写了/读了/更新了/返回了/版本/状态…"这类。 */
const SCRUB_ACTION_RE =
  /写|记|读|查|返回|调用|更新|版本|状态|保存|存储|检索|录入|回读|正常|自检|测试|执行|结果|跑/

/** 括号旁白：整段以"这句/这个/以上是/刚才那句"开头（再带内部词）→ 整句删。 */
const SCRUB_ASIDE_HEAD_RE = /^[\s"“”'‘’「『]*\s*(这句|这个|以上是|刚才那句)/

/**
 * 这句是不是"内部话"（纯函数、不抛错）。
 *
 * 三层判定：
 *   1. 命中强标记 → 是；
 *   2. 括号旁白（（这句…模块…））→ 是；
 *   3. 内部名词 **且** 动作词 → 是（"这本书讲数据库"没有动作词 → 不是）。
 *
 * @param {string} sentence
 * @returns {boolean}
 */
// 2026-11-29 甲方口径：不要"机器人味"——工具清单、代码块、路径、snake_case 标识符一律不许外露。
const SCRUB_CODE_RES = [
  /\`\`\`/, // 代码块
  /[A-Za-z]:\\/, // Windows 路径
  /\b[a-z][a-z0-9]*_[a-z][a-z0-9_]*\b/, // memory_search / state_get 这类标识符
  /\b(?:const|let|function|import|export|async|await)\b/,
  /\b(?:JSON|API)\b/,
  /https?:\/\//i,
]
const SCRUB_TOOL_LIST_RE = /(可用的?工具|工具只有|只有这些工具|工具清单|能用(?:的)?工具|能力清单|我这边没有.{0,8}工具)/
export const ABILITY_RULE =
  '[能力] 做不到就直说"这个我不会"或者"我做不到"，不要解释你有哪些工具、不要列举功能、不要说明系统怎么运作、不要贴代码。'

export function isInternalSentence(sentence) {
  const text = String(sentence ?? '').trim()
  if (!text) return false
  for (const re of SCRUB_STRONG_RES) if (re.test(text)) return true
  // 代码 / 路径 / 标识符 / 工具清单：一律算内部话
  for (const re of SCRUB_CODE_RES) if (re.test(text)) return true
  if (SCRUB_TOOL_LIST_RE.test(text)) return true

  // 括号旁白：只看括号里的内容，别把整条正常聊天 drag 进来
  for (const match of text.matchAll(/[（(]([^）)]{0,300})[）)]/g)) {
    const inner = String(match[1] ?? '').trim()
    if (!SCRUB_ASIDE_HEAD_RE.test(inner)) continue
    if (SCRUB_NOUN_RE.test(inner)) return true
    if (SCRUB_STRONG_RES.some((re) => re.test(inner))) return true
  }

  // 内部名词 + 动作词 才算（任务书 §B 的"为避免过度删除"口径）
  if (SCRUB_NOUN_RE.test(text) && SCRUB_ACTION_RE.test(text)) return true
  return false
}

/**
 * 出口清洗（task-14 §B）：按句删除内部话，返回 `{text, removed, chars}`。
 *
 * · 连续空行合并成一行；
 * · 整条都被删光 → `text: ''`（上层按"这一轮不说"处理，reason='scrubbed_internal'）。
 *
 * @param {string} input
 * @returns {{text: string, removed: number, chars: number}}
 */
export function scrubInternalDetailed(input) {
  const original = String(input ?? '')
  if (!original.trim()) return { text: '', removed: 0, chars: 0 }

  let removed = 0
  let chars = 0

  // ⓪ 代码块整段摘掉；内联反引号里若是标识符也摘掉，否则只去反引号
  const base = original
    .replace(/\`\`\`[\s\S]{0,4000}?\`\`\`/g, (whole) => {
      removed += 1
      chars += whole.length
      return ''
    })
    .replace(/\`([^\`\n]{1,80})\`/g, (whole, inner) => {
      const body = String(inner || '')
      if (/^[a-z][a-z0-9_]*$/i.test(body) || /[A-Za-z]:\\/.test(body)) {
        removed += 1
        chars += whole.length
        return ''
      }
      return body
    })

  // ① 先摘掉夹在正常话里的括号旁白（（这句…模块…）），别把同一句的正常话一起删了
  const raw = base.replace(/[（(]([^）)]{0,300})[）)]/g, (whole, inner) => {
    const body = String(inner ?? '').trim()
    if (!SCRUB_ASIDE_HEAD_RE.test(body)) return whole
    if (!SCRUB_NOUN_RE.test(body) && !SCRUB_STRONG_RES.some((re) => re.test(body))) return whole
    removed += 1
    chars += whole.length
    return ''
  })

  // ② 按句判定：命中内部话整句删除
  const kept = []
  for (const sentence of splitScrubSentences(raw)) {
    if (!sentence) continue
    if (!sentence.trim()) {
      kept.push(sentence)
      continue
    }
    if (isInternalSentence(sentence)) {
      removed += 1
      chars += sentence.trim().length
      continue
    }
    kept.push(sentence)
  }

  if (removed === 0) return { text: original.trim(), removed: 0, chars: 0 }
  const text = kept
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim()
  return { text, removed, chars }
}

/**
 * 出口清洗（只要文本）。整条都是内部话 → 返回空串。
 * @param {string} input
 * @returns {string}
 */
export function scrubInternal(input) {
  return scrubInternalDetailed(input).text
}

/**
 * 主动开话题的**二次出口清洗**（task-21 §B 的"结果过 [行为] 规范 + 出口清洗"）。
 *
 * 在普通出口清洗之上多一道：删掉"有人吗/大家在吗"这类凑人气的开场（任务书点名不许）。
 * 全删光就返回空串 —— 上层按"这一轮不说"处理（不降级成别的句子，宁可这次不主动）。
 *
 * @param {string} input 模型输出
 * @returns {{text: string, removed: number, banned: number, chars: number}}
 */
export function guardProactiveText(input) {
  const scrub = scrubInternalDetailed(input)
  const kept = []
  let banned = 0
  for (const sentence of splitScrubSentences(scrub.text)) {
    if (!sentence.trim()) continue
    if (PROACTIVE_BANNED_RE.test(sentence)) {
      banned += 1
      continue
    }
    kept.push(sentence)
  }
  const text = kept.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{2,}/g, '\n').trim()
  return { text, removed: scrub.removed, banned, chars: scrub.chars }
}

