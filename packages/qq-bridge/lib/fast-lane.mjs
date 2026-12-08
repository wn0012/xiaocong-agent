// 快车道（fast lane）：被叫名字时用本地短语秒回，不调 LLM
//
// 甲方思路：「群聊里喊名字能很快简短回复，不占用 LLM；只有输出有意义的文字才调用 LLM。」
// 这是真人行为：被叫一声先"嗯？/在"，再听你要说什么。
//
// 三道闸（全过才走快答）：
//   ① 唤醒了：消息里有点名她（@ 或 名字整词）
//   ② 只是招呼：去掉名字后**剩余 ≤6 字**、不含问句、不含请求动词（且属于招呼白名单）
//   ③ 冷却允许：同一人 5 分钟内只快答 1 次；单群 ≤2 条/小时
//
// 快答内容的三条铁律（写进测试）：
//   · 只表示在场，**不陈述事实**（不说"我记下了""今天几号"）
//   · **不做承诺**（不说"我帮你看""我马上"）
//   · **不含"好的/知道了我"这类宣告**（会和"宣告≠做到"打架）
//
// 升级：快答之后对方 10 分钟内又说话 → 强制走 LLM（避免她一直"嗯嗯"）。

export const FAST = {
  maxRestChars: 6,
  perPersonCooldownMin: 5, // 旧口径（间隔式），保留兼容
  perPersonWindowMin: 5, // 新口径：同一人 5 分钟窗口内最多 perPersonWindowCap 次
  perPersonWindowCap: 2,
  perGroupHourCap: 5, // 单群 5 次/小时
  escalateWindowMin: 5,
}

/**
 * 窗口配额：在 windowMin 分钟内，允许的次数是否还没用完（stamps 为该对象的快答时间戳）。
 * 2026-11-28 甲方口径：同一人「2/5」、单群「5/1（小时）」。
 * @param {{stamps?:number[], now?:number, windowMin?:number, cap?:number}} input
 */
export function allowInWindow({ stamps = [], now = Date.now(), windowMin = 5, cap = 2 } = {}) {
  const t = Number(now) || Date.now()
  const win = Math.max(0, Number(windowMin) || 0) * 60_000
  const limit = Math.max(1, Math.floor(Number(cap) || 1))
  const recent = (Array.isArray(stamps) ? stamps : []).filter((s) => Number.isFinite(s) && t - s < win)
  return { ok: recent.length < limit, used: recent.length, cap: limit, recent }
}

/** 纯招呼白名单（去掉名字后允许命中的形态） */
const GREETING_RE = /^(在吗|在么|在不在|在嘛|人呢|人呐|你人呢|你在哪|在哪呢|出来|出来呀|出来一下|喂|嗨|哈喽|hello|hi|嗨嗨|小丛|丛|来了吗|醒醒)$/i

/** 请求/实质内容信号（命中就走 LLM） */
const REQUEST_RE = /(帮|看看|看一下|查|搜|写|发|记|说|讲|告诉|为什么|怎么|什么|哪|谁|多少|能不能|可以|要不要|是不是|会不会)/

/** 去掉名字与被点名的痕迹，返回剩余正文 */
export function stripBotName(text, names = []) {
  let s = String(text ?? '')
  s = s.replace(/\u2005/g, ' ') // QQ 的 @ 占位符
  for (const n of names) {
    const name = String(n ?? '').trim()
    if (!name) continue
    s = s.split(name).join(' ')
  }
  return s
    .replace(/[@＠]\S*/g, ' ')          // @xxx
    .replace(/[「」【】\[\]（）()《》"'“”]/g, ' ')
    .replace(/[\s,，.。!！~～、;；:：]+/g, '')
    .trim()
}

/**
 * 分类这一条消息该走哪条路。
 * @param {{text:string, names?:string[], addressed?:boolean}} input
 * @returns {{lane:'fast'|'llm'|'none', reason:string, rest:string}}
 */
export function classify({ text, names = [], addressed = false } = {}) {
  const raw = String(text ?? '')
  const hitName = addressed || names.some((n) => String(n ?? '').trim().length > 0 && raw.includes(String(n).trim()))
  if (!hitName) return { lane: 'none', reason: 'not_addressed', rest: '' }

  const rest = stripBotName(raw, names)

  // 只是叫了她一声（没有别的内容）
  if (rest.length === 0) return { lane: 'fast', reason: 'name_only', rest }

  // 招呼白名单
  if (GREETING_RE.test(rest)) return { lane: 'fast', reason: 'greeting', rest }

  // 问句 / 请求 / 太长 → LLM
  if (/[?？]/.test(raw)) return { lane: 'llm', reason: 'question', rest }
  if (REQUEST_RE.test(rest)) return { lane: 'llm', reason: 'request', rest }
  if (rest.length > FAST.maxRestChars) return { lane: 'llm', reason: 'too_long', rest }

  // 短但不在白名单：保守走 LLM（宁可多花一次，也别答错）
  return { lane: 'llm', reason: 'unknown_short', rest }
}

/** 冷却与配额 */
export function canFastReply({ now = Date.now(), lastReplyAt = 0, repliesThisHour = 0, groupHourCap = FAST.perGroupHourCap, cooldownMin = FAST.perPersonCooldownMin } = {}) {
  const t = Number(now) || Date.now()
  const last = Number(lastReplyAt) || 0
  if (last > 0 && t - last < cooldownMin * 60_000) {
    return { ok: false, reason: 'person_cooldown', waitMs: cooldownMin * 60_000 - (t - last) }
  }
  if (Number(repliesThisHour) >= Number(groupHourCap)) return { ok: false, reason: 'group_hour_cap' }
  return { ok: true, reason: 'ok' }
}

/** 快答之后对方又说话 → 强制升级 */
export function shouldEscalate({ now = Date.now(), lastFastAt = 0, windowMin = FAST.escalateWindowMin } = {}) {
  const t = Number(now) || Date.now()
  const last = Number(lastFastAt) || 0
  if (last <= 0) return { escalate: false, reason: 'no_recent_fast' }
  const within = t - last < windowMin * 60_000
  return { escalate: within, reason: within ? 'followup_after_fast' : 'window_passed' }
}

/** 短语池：按时段 / 关系 / 情绪取。都不含事实、承诺、宣告。 */
export const PHRASE_POOLS = {
  day: {
    owner: ['在呢', '嗯，我在', '怎么啦', '在，你说'],
    close: ['在', '嗯？', '我在', '来了'],
    group: ['嗯？', '在', '怎么了', '诶'],
  },
  night: {
    owner: ['嗯…在', '在的', '还没睡呀', '嗯？'],
    close: ['在', '嗯…', '怎么了'],
    group: ['嗯…', '在', '？'],
  },
}

/** 情绪差的时候更短更淡（只影响选词，不影响是否快答） */
const FLAT_PHRASES = ['嗯', '在', '…']

/**
 * 选一句快答。
 * @param {{hour?:number, relationship?:'owner'|'close'|'group', moodBand?:string, seed?:number}} input
 * @returns {string} 一定会返回非空短语
 */
export function pickPhrase({ hour = 12, relationship = 'group', moodBand = 'calm', seed = 0 } = {}) {
  const h = Number.isFinite(Number(hour)) ? Number(hour) : 12
  const slot = h >= 23 || h < 7 ? 'night' : 'day'
  const rel = ['owner', 'close', 'group'].includes(relationship) ? relationship : 'group'
  if (moodBand === 'bottom' || moodBand === 'bad') {
    const pool = FLAT_PHRASES
    return pool[Math.abs(Math.floor(seed)) % pool.length]
  }
  const pool = PHRASE_POOLS[slot][rel]
  return pool[Math.abs(Math.floor(seed)) % pool.length]
}

/** 自检：一段文案里有没有"承诺/宣告/事实"（给测试和评审用） */
export function isSafePhrase(text) {
  const s = String(text ?? '')
  const banned = /(记下|记住|记好|帮|马上|稍等|等一下|知道|好的|收到|几号|今天|明天|查|搜|发|告诉)/
  return s.length > 0 && !banned.test(s)
}
