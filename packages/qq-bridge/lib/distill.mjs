// xiaocong-bridge · 自动提炼（task-19）
//
// 目的：从 `episodes`（每轮自动写的经历流水）里，用**确定性规则**提炼出 `memories`
// （蒸馏记忆）。这样用户**不需要说"记住"**，她也能积累。
//
// 边界（和任务书一致）：
//   · 规则是纯函数（distillEpisode / distillEpisodes），不调 LLM、不碰库、无副作用；
//   · 状态类 AutoDistiller 只做四件事：读 episodes → 过触发水位 → 调 memoryWrite → 推水位；
//   · **失败隔离**：库打不开 / memoryWrite 缺失 / 写入被拒 / 抛错，全部吞掉（告警一次），
//     不抛、不推进水位、不影响回复；
//   · 纯测试友好：dbPath / statePath / clock / memoryWriter 全部可注入，
//     测试只用临时目录里的临时库，**绝不碰生产 memory.db**。
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

export const AUTO_DISTILL_DEFAULTS = Object.freeze({
  enabled: true,
  everyN: 20,
  everyMs: 30 * 60 * 1000,
  minNew: 5,
  maxPerRun: 10,
})

/** content 上限（任务书：200 字）。 */
export const MAX_CONTENT_CHARS = 200
/** 一次最多扫多少条未提炼 episode（防止库里积压几十万条时一次读爆）。 */
const MAX_SCAN = 500
/** 去重口径：同一主体 + 去掉空白后的前 12 字。 */
const DEDUPE_PREFIX = 12

/** 触发词（任务书 §B 规则 1）。 */
const PREFERENCE_TRIGGER = /我最?喜欢|我最?讨厌|我(也)?爱|我习惯|我一般|我不吃|我养了|我家(有|的)|我在追/
/** 触发词（规则 2）。 */
const PLAN_TRIGGER = /明天|下周|以后|答应|说好|约好|打算/
/** 触发词（规则 3）。 */
const EVENT_TRIGGER = /今天|昨天|刚才|刚|最近/
/** 强度：含强调词 → 0.7，否则 0.4（"最近"里的"最"不算，见任务书测试口径）。 */
const STRENGTH_RE = /特别|非常|超|最(?!近)|恨|讨厌|爱/
/** 实体截断边界：取到的 1–8 字里遇到这些词就停（否则会把"最近不吃饭"一起吞进主体）。 */
const ENTITY_STOP_WORDS = [
  '最近', '今天', '昨天', '明天', '现在', '平时', '一直', '有点', '不太',
  '特别', '非常', '喜欢', '讨厌', '习惯', '一般',
  '不', '很', '太', '挺', '超', '最', '爱', '养',
  '吃', '喝', '睡', '去', '来', '在', '是', '有', '了', '的', '会', '要',
  '都', '也', '还', '就', '刚', '每', '总', '老', '和', '跟', '给', '把',
  '被', '让', '能', '想', '说', '看', '玩', '买',
]
/** 主体类型推断（任务书 §B：宠物 > 地点 > 作品 > 人名 > thing）。 */
const PET_RE = /猫|狗|仓鼠|鸟|鱼|宠物/
const PLACE_RE = /树|海|山|河|路|公园|店/
const WORK_RE = /番|剧|电影|书|歌|游戏|漫画|综艺/
const HAN_NAME_RE = /^[\u4e00-\u9fa5]{2,4}$/

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function numberOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function safeJson(text) {
  if (isPlainObject(text)) return text
  if (typeof text !== 'string' || text.trim() === '') return {}
  try {
    const parsed = JSON.parse(text)
    return isPlainObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * 自动提炼配置归一化（缺项补默认、坏值回落，**永不抛错**）。
 * @param {object} [input]
 */
export function normalizeAutoDistillConfig(input = {}) {
  const src = isPlainObject(input) ? input : {}
  return {
    enabled: src.enabled !== false,
    everyN: Math.max(1, Math.round(numberOr(src.everyN, AUTO_DISTILL_DEFAULTS.everyN))),
    everyMs: Math.max(0, numberOr(src.everyMs, AUTO_DISTILL_DEFAULTS.everyMs)),
    minNew: Math.max(1, Math.round(numberOr(src.minNew, AUTO_DISTILL_DEFAULTS.minNew))),
    maxPerRun: Math.max(1, Math.round(numberOr(src.maxPerRun, AUTO_DISTILL_DEFAULTS.maxPerRun))),
  }
}

/**
 * 触发判定（纯函数，测试可单独验证水位口径）。
 *
 * 任一满足即跑：
 *   1) 未提炼条数 ≥ everyN；
 *   2) 距上次 ≥ everyMs **且** 未提炼条数 ≥ minNew。
 *
 * @param {{config: object, state?: object, newCount: number, now: number}} input
 * @returns {{run: boolean, reason: 'disabled'|'no_new'|'every_n'|'every_ms'|'below_threshold'}}
 */
export function shouldDistill({ config, state, newCount, now } = {}) {
  const cfg = normalizeAutoDistillConfig(config)
  if (!cfg.enabled) return { run: false, reason: 'disabled' }
  const count = Math.max(0, Math.round(numberOr(newCount, 0)))
  if (count <= 0) return { run: false, reason: 'no_new' }
  if (count >= cfg.everyN) return { run: true, reason: 'every_n' }
  const lastRunAt = Math.max(0, numberOr(state?.lastRunAt, 0))
  const at = numberOr(now, 0)
  if (at - lastRunAt >= cfg.everyMs && count >= cfg.minNew) return { run: true, reason: 'every_ms' }
  return { run: false, reason: 'below_threshold' }
}

/**
 * episode 行归一化（不猜：生产 DDL 是 ts/session_id/route/actor/text/refs/tags，
 * 这里只读需要的字段，缺了就回空，不抛错）。
 */
export function normalizeEpisodeRow(row = {}) {
  const src = isPlainObject(row) ? row : {}
  const refs = safeJson(src.refs)
  const tags = safeJson(src.tags)
  const rawActor = String(src.actor ?? src.role ?? 'user').toLowerCase()
  const parseAffect = (v) => {
    if (v === null || v === undefined || v === '') return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return {
    id: Math.max(0, Math.round(numberOr(src.id ?? src.episodeId, 0))),
    ts: String(src.ts ?? src.at ?? src.created_at ?? ''),
    actor: rawActor === 'assistant' ? 'assistant' : 'user',
    text: String(src.text ?? src.content ?? '').trim(),
    speakerName: String(src.speakerName ?? refs.speakerName ?? '').trim(),
    speakerUin: String(src.speakerUin ?? refs.speakerUin ?? '').trim(),
    route: String(src.route ?? refs.conversationKey ?? ''),
    refs,
    tags,
    affectV: parseAffect(src.affect_v ?? src.affectV),
    affectA: parseAffect(src.affect_a ?? src.affectA),
    affectD: parseAffect(src.affect_d ?? src.affectD),
  }
}

function trimEntity(raw) {
  let s = String(raw ?? '').trim()
  if (!s) return ''
  // 去掉开头数量词（"有一只橘猫" → "橘猫"）
  s = s.replace(/^(?:一|两|三|几|这|那)?(?:只|条|棵|个|本|部|位|种)/, '')
  // 遇到谓词/助词/时间词就截断（最早出现的位置，0 也算 → 交回上层判断）
  let cut = s.length
  for (const word of ENTITY_STOP_WORDS) {
    const index = s.indexOf(word)
    if (index >= 0 && index < cut) cut = index
  }
  s = s.slice(0, cut)
  // 收尾：去掉残留的"的/了/，"
  s = s.replace(/[的了是为，,、\s]+$/g, '').trim()
  return Array.from(s).slice(0, 12).join('')
}

function inferSubjectType(subject, source) {
  if (source === 'title') return 'work'
  if (PET_RE.test(subject)) return 'pet'
  if (PLACE_RE.test(subject)) return 'place'
  if (WORK_RE.test(subject)) return 'work'
  if (HAN_NAME_RE.test(subject)) return 'person'
  return 'thing'
}

/**
 * 主体抽取（任务书 §B 规则 1 的顺序）。
 *
 * 返回 `{subject, subjectType, source, full}`；抽不到返回 null。
 * source 只影响 content 改写：`family` 才做「我家X → <说话人>家的X」。
 */
export function extractEntity(text) {
  const raw = String(text ?? '')
  const patterns = [
    { source: 'family', re: /我家(那只|这个|的)?([^，。！？,.!?；;：:\s]{1,8})/ },
    { source: 'that', re: /那只([^，。！？,.!?；;：:\s]{1,6})/ },
    { source: 'tree', re: /那棵([^，。！？,.!?；;：:\s]{1,6})/ },
    { source: 'title', re: /《([^》]{1,20})》/ },
    { source: 'counter', re: /那个(番|剧|电影|书|游戏|角色)/ },
  ]
  for (const { source, re } of patterns) {
    const match = raw.match(re)
    if (!match) continue
    let subject
    if (source === 'counter') {
      // 任务书：`那个(番|剧|电影|书|游戏|角色)` 取**整段**（"那个番"），不做实体裁词
      subject = `那个${match[1]}`
    } else {
      subject = trimEntity(match[source === 'family' ? 2 : 1])
    }
    // "我家有一只橘猫"：我家后面紧跟"有"时，主体其实在"有"之后
    if (!subject && source === 'family') {
      const afterHave = raw.match(/我家有([^，。！？,.!?；;：:\s]{1,8})/)
      if (afterHave) subject = trimEntity(afterHave[1])
    }
    if (!subject) continue
    return {
      subject,
      subjectType: inferSubjectType(subject, source),
      source,
      full: match[0],
    }
  }
  return null
}

function stripSpeakerPrefix(text, speakerName) {
  let s = String(text ?? '').trim()
  if (!speakerName) return s
  const escaped = String(speakerName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  try {
    s = s.replace(new RegExp(`^\\s*${escaped}\\s*(?:说|说道|表示|：|:)\\s*`), '')
  } catch {
    /* 名字里有怪字符匹配不了就算了，正文原样留着 */
  }
  return s
}

/**
 * content 规范化：`<说话人>：<原话>` → 第三人称陈述句。
 * 只做**结构改写**（去前缀 / 我家→<人名>家的 / 我→<人名> / 时间状语前补主语），
 * 不加工、不评论、不加语气。
 */
export function normalizeContent(text, speakerName = '', entity = null, kind = 'event') {
  const name = String(speakerName ?? '').trim() || '对方'
  let s = stripSpeakerPrefix(text, name)
  // 去掉指令式前缀（"记住：" / "帮我记一下" / "别忘了"）——记忆正文不该带命令。
  // 2026-11-29 实测：自动提炼第一条产出是「记住：主人家的橘猫最近不吃饭」，前缀被一起落库了。
  s = s.replace(/^\s*(?:请|你|帮我|帮忙|要)?\s*(?:记住|记得|记一下|记下|记着|别忘了|别忘记)\s*[:：,，、]?\s*/u, '')
  if (entity && entity.source === 'family') {
    // 只替换"我家(那只/的/有)…"这截前缀，**不碰后面的正文**：
    // 我家的橘猫最近不吃饭 → 主人家的橘猫最近不吃饭
    s = s.replace(/我家(?:那只|这个|的|有)?(?:一|两|三|几)?(?:只|条|棵|个|本|部)?/, `${name}家的`)
  }
  s = s.replace(/^我(?!们)/, name)
  if (kind !== 'preference' && !s.startsWith(name) && /^(今天|昨天|刚才|刚刚|刚|最近|明天|后天|下周|以后)/.test(s)) {
    s = `${name}${s}`
  }
  s = s.replace(/\s+/g, ' ').trim()
  return Array.from(s).slice(0, MAX_CONTENT_CHARS).join('')
}

export function inferVisibilityFromRoute(route, ownerUins = []) {
  const r = String(route ?? '').trim()
  if (!r) return 'private'
  const gm = r.match(/^(?:qq:g|group:)(\d{3,20})$/i)
  if (gm) return `group:${gm[1]}`
  const um = r.match(/^qq:u(\d{3,20})$/i)
  if (um) {
    const owners = Array.isArray(ownerUins) ? ownerUins.map((u) => String(u).trim()) : []
    return owners.includes(um[1]) ? 'owner_private' : 'private'
  }
  return 'private'
}

function makeDraft({
  content,
  kind,
  subject,
  subjectType,
  subjectVisibility,
  speakerName,
  speakerUin,
  strength,
  arousal,
  valence,
  links,
  sourceEpisodeId,
  reason,
}) {
  const draft = {
    content,
    kind,
    subject: String(subject ?? '').slice(0, 40) || '对方',
    subjectType,
    speakerName: String(speakerName ?? ''),
    sourceEpisodeId: Math.max(0, Math.round(numberOr(sourceEpisodeId, 0))),
    reason,
  }
  if (subjectVisibility) draft.subjectVisibility = subjectVisibility
  if (speakerUin) draft.speakerUin = String(speakerUin)
  if (Number.isFinite(strength)) draft.strength = strength
  if (Number.isFinite(arousal)) draft.arousal = arousal
  if (Number.isFinite(valence)) draft.valence = valence
  if (Array.isArray(links) && links.length > 0) draft.links = links
  return draft
}

/**
 * 结合 episodes.affect_v/a 与文本强调词计算编码深浅（encode_strength/arousal/valence）。
 * 无情绪字段时：preference 严格保持旧 0.4/0.7 兼容，plan/event 给出差异化强度（不再全卡 0.5）。
 */
export function computeEncodeMetrics(ep = {}, { kind = 'event', text = '', baseStrength } = {}) {
  const hasEmotion = Number.isFinite(ep?.affectV) || Number.isFinite(ep?.affectA)
  const strongWord = STRENGTH_RE.test(String(text ?? ''))
  if (!hasEmotion) {
    if (kind === 'preference') {
      return { strength: Number.isFinite(baseStrength) ? baseStrength : strongWord ? 0.7 : 0.4 }
    }
    if (kind === 'plan') {
      return { strength: strongWord ? 0.68 : 0.55 }
    }
    return { strength: strongWord ? 0.65 : 0.42 }
  }

  const v = Math.max(-1, Math.min(1, Number.isFinite(ep.affectV) ? ep.affectV : 0))
  const a = Math.max(0, Math.min(1, Number.isFinite(ep.affectA) ? ep.affectA : 0.3))
  const emotionImpact = Math.min(1, Math.abs(v) * 0.6 + a * 0.4)
  let base = kind === 'preference' ? (strongWord ? 0.7 : 0.4) : kind === 'plan' ? 0.55 : 0.42
  if (strongWord && base < 0.62) base = 0.62
  const strength = Number(Math.max(0.35, Math.min(0.95, base * 0.55 + (0.35 + emotionImpact * 0.6) * 0.45)).toFixed(2))
  return {
    strength,
    arousal: Number(a.toFixed(3)),
    valence: Number(v.toFixed(3)),
  }
}

/**
 * 高置信度确定性主体关系抽取（供 subjectLink 写入 subject_links）。
 */
export function extractLinksFromEpisode(ep = {}, entity = null) {
  const name = String(ep?.speakerName ?? '').trim()
  const text = String(ep?.text ?? '').trim()
  if (!name || name === '对方' || !text) return []

  const links = []
  const seen = new Set()
  const pushLink = (to, toType, relation) => {
    const target = String(to ?? '').trim()
    if (!target || target === name) return
    const key = `${name}|${target}|${relation}`
    if (seen.has(key)) return
    seen.add(key)
    links.push({
      from: name,
      to: target,
      fromType: 'person',
      toType: toType || 'thing',
      relation,
      note: '聊天提及',
    })
  }

  if (entity && entity.subject) {
    if (entity.source === 'family' || /我养了/.test(text)) {
      pushLink(entity.subject, entity.subjectType, 'owner_of')
    }
    if (/(?:我最?喜欢|我(?:也)?爱|我在追)/.test(text) && !/讨厌|不喜欢/.test(text)) {
      pushLink(entity.subject, entity.subjectType, 'likes')
    }
  }

  const cleanPlaceName = (raw) =>
    String(raw ?? '')
      .trim()
      .replace(/(?:里面|里头|里|那边|这边|附近|的|了)+$/g, '')
      .trim()

  const liveMatch = text.match(/我住在([^，。！？,.!?；;：:\s]{2,12})/)
  if (liveMatch) {
    const place = cleanPlaceName(liveMatch[1])
    if (place) pushLink(place, 'place', 'lives_in')
  }

  const oftenMatch = text.match(/我常去([^，。！？,.!?；;：:\s]{2,12})/)
  if (oftenMatch) {
    const place = cleanPlaceName(oftenMatch[1])
    if (place) pushLink(place, 'place', 'often_at')
  }

  return links
}

/**
 * 单条 episode → 最多 1 条记忆草案（按优先级：偏好 > 计划 > 事件 > 不产）。
 *
 * @param {object} row episodes 行（或 normalizeEpisodeRow 之后的对象）
 * @param {{includeAssistant?: boolean}} [options]
 * @returns {object|null}
 */
export function distillEpisode(row = {}, options = {}) {
  const ep = normalizeEpisodeRow(row)
  if (!ep.text) return null
  // 她自己说的那半条不提炼：那是"她说过什么"，不是关于用户/她世界的事实
  if (ep.actor === 'assistant' && options.includeAssistant !== true) return null
  const name = ep.speakerName || '对方'
  const text = ep.text
  const subjectVisibility = inferVisibilityFromRoute(ep.route, options.ownerUins)

  // 1. 偏好
  if (PREFERENCE_TRIGGER.test(text)) {
    const entity = extractEntity(text)
    const subject = entity?.subject || name
    const subjectType = entity?.subjectType || 'person'
    const baseStrength = STRENGTH_RE.test(text) ? 0.7 : 0.4
    const encode = computeEncodeMetrics(ep, { kind: 'preference', text, baseStrength })
    const links = extractLinksFromEpisode(ep, entity)
    return makeDraft({
      content: normalizeContent(text, name, entity, 'preference'),
      kind: 'preference',
      subject,
      subjectType,
      subjectVisibility,
      speakerName: name,
      speakerUin: ep.speakerUin,
      strength: encode.strength,
      arousal: encode.arousal,
      valence: encode.valence,
      links,
      sourceEpisodeId: ep.id,
      reason: 'preference',
    })
  }

  // 2. 计划 / 承诺（主体取说话人）
  if (PLAN_TRIGGER.test(text)) {
    const entity = extractEntity(text)
    const encode = computeEncodeMetrics(ep, { kind: 'plan', text })
    const links = extractLinksFromEpisode(ep, entity)
    return makeDraft({
      content: normalizeContent(text, name, entity, 'plan'),
      kind: 'plan',
      subject: name,
      subjectType: 'person',
      subjectVisibility,
      speakerName: name,
      speakerUin: ep.speakerUin,
      strength: encode.strength,
      arousal: encode.arousal,
      valence: encode.valence,
      links,
      sourceEpisodeId: ep.id,
      reason: 'plan',
    })
  }

  // 3. 事件（长度 ≥ 8，主体取说话人；抽到实体就用实体）
  if (EVENT_TRIGGER.test(text) && Array.from(text).length >= 8) {
    const entity = extractEntity(text)
    const encode = computeEncodeMetrics(ep, { kind: 'event', text })
    const links = extractLinksFromEpisode(ep, entity)
    return makeDraft({
      content: normalizeContent(text, name, entity, 'event'),
      kind: 'event',
      subject: entity?.subject || name,
      subjectType: entity?.subjectType || 'person',
      subjectVisibility,
      speakerName: name,
      speakerUin: ep.speakerUin,
      strength: encode.strength,
      arousal: encode.arousal,
      valence: encode.valence,
      links,
      sourceEpisodeId: ep.id,
      reason: 'event',
    })
  }

  // 4. 其它（寒暄/语气词/日常应答）不产
  return null
}

/**
 * 一批 episode → 记忆草案（本次草案内去重）。
 *
 * @param {object[]} rows
 * @param {{includeAssistant?: boolean}} [options]
 * @returns {{drafts: object[], scanned: number, skipped: number, deduped: number}}
 */
export function distillEpisodes(rows = [], options = {}) {
  const list = Array.isArray(rows) ? rows : []
  const includeAssistant = options.includeAssistant === true
  const drafts = []
  const seen = new Set()
  let skipped = 0
  let deduped = 0
  for (const row of list) {
    let draft = null
    try {
      draft = distillEpisode(row, { includeAssistant })
    } catch {
      draft = null
    }
    if (!draft) {
      skipped += 1
      continue
    }
    const fingerprint = String(draft.content ?? '').replace(/\s+/g, '').slice(0, DEDUPE_PREFIX)
    const key = `${draft.subject}|${fingerprint}`
    if (seen.has(key)) {
      deduped += 1
      continue
    }
    seen.add(key)
    drafts.push(draft)
  }
  return { drafts, scanned: list.length, skipped, deduped }
}

/**
 * 用 `createRequire` 加载 memoryWrite（生产是 CJS 的 `xiaocong-core/core/memory.js`，
 * 路径由配置 `memoryModulePath` 覆盖）。失败返回原因，**不抛**。
 *
 * @param {string} modulePath
 * @returns {{ok: true, writer: (input: object) => object} | {ok: false, reason: string}}
 */
export function loadMemoryWriter(modulePath) {
  if (!modulePath) return { ok: false, reason: 'memoryModulePath 为空' }
  let mod
  try {
    // 懒加载：只有真要写的时候才 require，测试/启动都不碰这个模块
    const require = createRequire(import.meta.url)
    mod = require(String(modulePath))
  } catch (error) {
    return { ok: false, reason: `${modulePath} 加载失败（${error?.message ?? error}）` }
  }
  const candidate =
    typeof mod?.memoryWrite === 'function'
      ? mod.memoryWrite
      : typeof mod?.default?.memoryWrite === 'function'
        ? mod.default.memoryWrite
        : null
  if (!candidate) return { ok: false, reason: `${modulePath} 没导出 memoryWrite` }
  const linkCandidate =
    typeof mod?.subjectLink === 'function'
      ? mod.subjectLink
      : typeof mod?.default?.subjectLink === 'function'
        ? mod.default.subjectLink
        : null
  return {
    ok: true,
    writer: (input) => candidate(input),
    linkWriter: linkCandidate ? (input) => linkCandidate(input) : null,
  }
}

/** 触发后写状态文件用的空水位。 */
function emptyState() {
  return { lastEpisodeId: 0, lastRunAt: 0, distilledCount: 0 }
}

/**
 * 自动提炼器（薄状态）：
 *   · 每轮 episode 写完 + 5 分钟定时器调用 `checkAndRun()`；
 *   · 水位落盘 `dataDir/distill-state.json`：{lastEpisodeId, lastRunAt, distilledCount}；
 *   · 只有**这一批全部写成功**才推进 lastEpisodeId（失败下次重试；memory 侧有 norm_key 去重，重试安全）。
 */
export class AutoDistiller {
  constructor({
    dbPath = '',
    statePath = '',
    memoryModulePath = '',
    config = {},
    memoryWriter = null,
    linkWriter = null,
    logger = () => {},
    clock = Date.now,
    includeAssistant = false,
    fsImpl = fs,
  } = {}) {
    this.dbPath = String(dbPath ?? '')
    this.statePath = String(statePath ?? '')
    this.memoryModulePath = String(memoryModulePath ?? '')
    this.config = normalizeAutoDistillConfig(config)
    this.memoryWriter = typeof memoryWriter === 'function' ? memoryWriter : null
    this.linkWriter = typeof linkWriter === 'function' ? linkWriter : null
    this.logger = typeof logger === 'function' ? logger : () => {}
    this.clock = typeof clock === 'function' ? clock : Date.now
    this.includeAssistant = includeAssistant === true
    this.fs = fsImpl && typeof fsImpl.readFileSync === 'function' ? fsImpl : fs
    this.warned = new Set()
    this.lastRun = null
    this._writer = this.memoryWriter
    this._linkWriter = this.linkWriter
    this._writerResolved = Boolean(this.memoryWriter)
    this._writerReason = ''
  }

  warnOnce(message) {
    const key = String(message ?? '')
    if (this.warned.has(key)) return
    this.warned.add(key)
    try {
      this.logger(key)
    } catch {
      /* 日志坏了也不能影响主链路 */
    }
  }

  loadState() {
    const base = emptyState()
    if (!this.statePath) return base
    let raw
    try {
      raw = this.fs.readFileSync(this.statePath, 'utf8')
    } catch {
      return base // 还没跑过 / 读不到 → 从 0 开始
    }
    try {
      const data = JSON.parse(raw)
      if (!isPlainObject(data)) return base
      return {
        lastEpisodeId: Math.max(0, Math.round(numberOr(data.lastEpisodeId, 0))),
        lastRunAt: Math.max(0, numberOr(data.lastRunAt, 0)),
        distilledCount: Math.max(0, Math.round(numberOr(data.distilledCount, 0))),
      }
    } catch {
      this.warnOnce('distill-state.json 不是合法 JSON（水位从 0 重来）')
      return base
    }
  }

  saveState(state) {
    if (!this.statePath) return false
    const payload = {
      lastEpisodeId: Math.max(0, Math.round(numberOr(state?.lastEpisodeId, 0))),
      lastRunAt: Math.max(0, numberOr(state?.lastRunAt, 0)),
      distilledCount: Math.max(0, Math.round(numberOr(state?.distilledCount, 0))),
    }
    try {
      this.fs.mkdirSync(path.dirname(this.statePath), { recursive: true })
      this.fs.writeFileSync(this.statePath, JSON.stringify(payload, null, 2), 'utf8')
      return true
    } catch (error) {
      this.warnOnce(`水位落盘失败（下次会重看一遍，memory 侧去重兜底）: ${error?.message ?? error}`)
      return false
    }
  }

  /** 懒加载 memoryWrite：加载失败只告警一次，返回 null（调用方按"这批没写成"处理）。 */
  resolveWriter() {
    if (this._writerResolved) return this._writer
    this._writerResolved = true
    if (typeof this.memoryWriter === 'function') {
      this._writer = this.memoryWriter
      this._linkWriter = this.linkWriter
      return this._writer
    }
    const loaded = loadMemoryWriter(this.memoryModulePath)
    if (!loaded.ok) {
      this._writerReason = loaded.reason
      this.warnOnce(`自动提炼已跳过：${loaded.reason}`)
      this._writer = null
      this._linkWriter = null
      return null
    }
    this._writer = loaded.writer
    this._linkWriter = this.linkWriter ?? loaded.linkWriter ?? null
    return this._writer
  }

  /** 读 `id > lastEpisodeId` 的 episode 行（只读打开，读不到只返回原因，不抛）。 */
  async readNewEpisodes(lastEpisodeId) {
    if (!this.dbPath) return { ok: false, reason: 'no_db_path' }
    let DatabaseSync
    try {
      ;({ DatabaseSync } = await import('node:sqlite'))
    } catch (error) {
      return { ok: false, reason: `node:sqlite 不可用（${error?.message ?? error}）` }
    }
    if (typeof DatabaseSync !== 'function') return { ok: false, reason: 'node:sqlite 没有 DatabaseSync' }
    let db
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true, timeout: 2_000 })
    } catch (error) {
      return { ok: false, reason: `打不开 ${this.dbPath}（${error?.message ?? error}）` }
    }
    try {
      const rows = db
        .prepare('SELECT * FROM episodes WHERE id > ? ORDER BY id ASC LIMIT ?')
        .all(Math.max(0, Math.round(numberOr(lastEpisodeId, 0))), MAX_SCAN)
        .map((row) => ({ ...row }))
      return { ok: true, rows }
    } catch (error) {
      return { ok: false, reason: `读 episodes 失败（${error?.message ?? error}）` }
    } finally {
      try {
        db.close()
      } catch {
        /* 关不掉不影响结论 */
      }
    }
  }

  /**
   * 只检查 + 只在触发条件下提炼。**永远不抛**。
   *
   * @param {{force?: boolean}} [options] force=true 跳过水位判定（运维单次补提炼用）
   * @returns {Promise<object>} {ran, reason, scanned, produced, written, deduped, skipped, failed, ...}
   */
  async run({ force = false } = {}) {
    const zero = { scanned: 0, produced: 0, written: 0, deduped: 0, skipped: 0, failed: 0 }
    const finish = (result) => {
      this.lastRun = result
      return result
    }
    try {
      if (!this.config.enabled) {
        return finish({ ran: false, reason: 'disabled', ...zero })
      }
      const state = this.loadState()
      const now = this.clock()
      const read = await this.readNewEpisodes(state.lastEpisodeId)
      if (!read.ok) {
        this.warnOnce(`自动提炼暂不可用：${read.reason}`)
        return finish({ ran: false, reason: read.reason, ...zero, lastEpisodeId: state.lastEpisodeId })
      }
      const rows = read.rows
      if (rows.length === 0) {
        return finish({ ran: false, reason: 'no_new', ...zero, lastEpisodeId: state.lastEpisodeId })
      }
      const trigger = shouldDistill({ config: this.config, state, newCount: rows.length, now })
      if (!trigger.run && force !== true) {
        return finish({
          ran: false,
          reason: trigger.reason,
          ...zero,
          scanned: rows.length,
          new: rows.length,
          lastEpisodeId: state.lastEpisodeId,
        })
      }

      let distilled
      try {
        distilled = distillEpisodes(rows, { includeAssistant: this.includeAssistant })
      } catch (error) {
        this.warnOnce(`提炼规则执行失败: ${error?.message ?? error}`)
        return finish({ ran: false, reason: 'rule_error', ...zero, scanned: rows.length, lastEpisodeId: state.lastEpisodeId })
      }

      const drafts = distilled.drafts.slice(0, this.config.maxPerRun)
      let written = 0
      let failed = 0
      let duplicates = 0
      let linksWritten = 0
      if (drafts.length > 0) {
        const writer = this.resolveWriter()
        if (!writer) {
          failed = drafts.length
        } else {
          for (const draft of drafts) {
            try {
              const result = writer({
                content: draft.content,
                kind: draft.kind,
                subject: draft.subject,
                subjectType: draft.subjectType,
                subjectVisibility: draft.subjectVisibility,
                speakerName: draft.speakerName,
                speakerUin: draft.speakerUin,
                cues: draft.cues,
                strength: draft.strength,
                arousal: draft.arousal,
                valence: draft.valence,
                evidenceEpisodeIds: draft.sourceEpisodeId > 0 ? [draft.sourceEpisodeId] : [],
              })
              if (result && result.ok === false) {
                failed += 1
                this.warnOnce(`提炼写入被拒（${result.code ?? 'unknown'}）：${result.message ?? ''}`)
              } else {
                written += 1
                if (result?.duplicate) duplicates += 1
                if (Array.isArray(draft.links) && draft.links.length > 0 && typeof this._linkWriter === 'function') {
                  for (const link of draft.links) {
                    try {
                      const linkRes = this._linkWriter(link)
                      if (!linkRes || linkRes.ok !== false) {
                        if (linkRes?.created !== false) linksWritten += 1
                      }
                    } catch (linkErr) {
                      this.warnOnce(`主体关系写入失败（已吞掉）: ${linkErr?.message ?? linkErr}`)
                    }
                  }
                }
              }
            } catch (error) {
              failed += 1
              this.warnOnce(`提炼写入抛错: ${error?.message ?? error}`)
            }
          }
        }
      }

      // 只有这一批全部成功（含"没有可写的"）才推进水位；
      // 有失败就不推，下次重试（memory 的 norm_key 保证重试不会重复落库）。
      // 被 maxPerRun 截断时只推到"最后一条真写了的草案"，后面的行留到下一次。
      const maxScannedId = rows.reduce((max, row) => Math.max(max, Math.round(numberOr(row.id, 0))), state.lastEpisodeId)
      const capped = distilled.drafts.length > drafts.length
      let advanceTo = state.lastEpisodeId
      if (failed === 0) {
        advanceTo = capped
          ? Math.max(state.lastEpisodeId, Math.round(numberOr(drafts[drafts.length - 1].sourceEpisodeId, 0)))
          : maxScannedId
        this.saveState({
          lastEpisodeId: advanceTo,
          lastRunAt: now,
          distilledCount: Math.max(0, Math.round(numberOr(state.distilledCount, 0))) + written,
        })
      }

      return finish({
        ran: true,
        trigger: trigger.run ? trigger.reason : 'forced',
        scanned: distilled.scanned,
        produced: distilled.drafts.length,
        written,
        linksWritten,
        duplicates,
        deduped: distilled.deduped,
        skipped: distilled.skipped,
        failed,
        capped: distilled.drafts.length - drafts.length,
        lastEpisodeId: advanceTo,
        advanced: failed === 0,
      })
    } catch (error) {
      // 兜底：连自己的 bug 都不许影响回复
      this.warnOnce(`自动提炼异常（已吞掉）: ${error?.message ?? error}`)
      return finish({ ran: false, reason: 'error', ...zero })
    }
  }

  /** 定时器/每轮写完调用的入口（语义同 run）。 */
  async checkAndRun() {
    return this.run()
  }

  /** 运维用只读快照（qq_bridge_status 的 autoDistill 段）。 */
  state_snapshot() {
    const state = this.loadState()
    return {
      enabled: this.config.enabled,
      every_n: this.config.everyN,
      every_ms: this.config.everyMs,
      min_new: this.config.minNew,
      max_per_run: this.config.maxPerRun,
      db_path: this.dbPath || null,
      memory_module: this.memoryModulePath || null,
      state: {
        last_episode_id: state.lastEpisodeId,
        last_run_at: state.lastRunAt ? new Date(state.lastRunAt).toISOString() : null,
        distilled_count: state.distilledCount,
      },
      last_run: this.lastRun ? { ...this.lastRun } : null,
      writer_error: this._writerReason || null,
    }
  }

  /** 停止（本类不持有定时器/长连接；桥的 stop() 统一调用，语义留白）。 */
  stop() {}
}
