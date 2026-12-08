// T0-T4 精简自主循环（S4+S5 归一化整合）：
// 决策权互斥 + 欠睡眠强制入睡/到点唤醒 + 纯中文备料 + 容错空动作兜底 + 日记/念头/兴趣积累。
// 零 Math.random()，绝不向模型提示词或状态摘要泄露 PAD / fatigue / energy 原始数值。

import fs from 'node:fs'
import path from 'node:path'

import { commit } from '../../xiaocong-state/index.js'
import { formatLocalTime } from './clock-text.mjs'
import { readEmotionTraces } from './emotion-trace.mjs'
import { renderStateSummary } from './projection.mjs'
import {
  addThought,
  deferThought,
  describeThought,
  readThoughts,
  resolveThought,
  writeThoughts,
} from './thoughts.mjs'

export const ACTIVITY_FILENAME = 'activity.json'
export const JOURNAL_FILENAME = 'journal.jsonl'
export const INTERESTS_FILENAME = 'interests.json'

export const DEFAULT_DECISION_INTERVAL_MS = 90 * 60_000
export const DEFAULT_DECISION_MIN_MS = 60 * 60_000
export const DEFAULT_DECISION_MAX_MS = 120 * 60_000
export const DEFAULT_EXTERNAL_COOLDOWN_MS = 5 * 60_000
export const DEFAULT_MIN_DECISION_COOLDOWN_MS = 15 * 60_000
export const DEFAULT_DECIDER_TIMEOUT_MS = 45_000
export const DEFAULT_BACKGROUND_LEASE_MS = 30 * 60_000
export const MIN_BACKGROUND_LEASE_MS = 60_000
export const MAX_BACKGROUND_LEASE_MS = 2 * 3_600_000
export const MAX_SUSPEND_AGE_MS = 4 * 3_600_000

export const VALID_ACTIONS = Object.freeze([
  'nothing',
  'sleep',
  'journal',
  'reflect_thought',
  'wish',
  'resume',
])

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000

function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  if (n < min) return min
  if (n > max) return max
  return n
}

function writeAtomic(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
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

function appendDurable(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const fd = fs.openSync(filePath, 'a')
  try {
    fs.writeFileSync(fd, text, 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

function truncateText(value, maxLen) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed.length <= maxLen) return trimmed
  return trimmed.slice(0, maxLen)
}

export function createEmptyActivity() {
  return {
    version: 1,
    status: 'idle',
    actionType: null,
    title: null,
    expectation: null,
    startedAt: null,
    plannedEndAt: null,
    wakeAlarmAt: null,
    lastDecisionAt: null,
    lastExternalEventAt: null,
    startedState: null,
    backgroundActivity: null,
    suspendedForeground: null,
  }
}

function optionalFiniteNumber(val) {
  if (val === null || val === undefined || val === '') return null
  const n = Number(val)
  return Number.isFinite(n) ? n : null
}

function normalizeBackgroundActivity(raw) {
  if (!raw || typeof raw !== 'object') return null
  const title = typeof raw.title === 'string' ? raw.title.trim() : ''
  const kind = typeof raw.kind === 'string' && raw.kind.trim() ? raw.kind.trim() : 'activity'
  const source = typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim() : 'external'
  const expiresAt = optionalFiniteNumber(raw.expiresAt)
  if (!title && expiresAt === null) return null
  return {
    source,
    kind,
    title: title || kind,
    startedAt: optionalFiniteNumber(raw.startedAt),
    updatedAt: optionalFiniteNumber(raw.updatedAt),
    expiresAt,
    leaseMs: optionalFiniteNumber(raw.leaseMs),
    meta: raw.meta && typeof raw.meta === 'object' ? raw.meta : null,
  }
}

function normalizeSuspendedForeground(raw) {
  if (!raw || typeof raw !== 'object') return null
  const title = typeof raw.title === 'string' ? raw.title.trim() : ''
  const actionType = typeof raw.actionType === 'string' ? raw.actionType.trim() : null
  if (!title && !actionType) return null
  return {
    actionType,
    title: title || actionType || '未完的事',
    expectation: typeof raw.expectation === 'string' ? raw.expectation : null,
    startedAt: optionalFiniteNumber(raw.startedAt),
    suspendedAt: optionalFiniteNumber(raw.suspendedAt),
    remainingMs: optionalFiniteNumber(raw.remainingMs),
    reason: typeof raw.reason === 'string' ? raw.reason : 'chat_interrupt',
    startedState: raw.startedState && typeof raw.startedState === 'object' ? raw.startedState : null,
  }
}

/**
 * 纯函数：清理已过期的 backgroundActivity 租约，防断线锁死。
 */
export function pruneExpiredBackground(activity, nowMs) {
  if (!activity || typeof activity !== 'object' || !activity.backgroundActivity) {
    return { expired: false, previous: null }
  }
  const nowNum = Number(nowMs)
  const expiresAt = Number(activity.backgroundActivity.expiresAt)
  if (!Number.isFinite(expiresAt) || (Number.isFinite(nowNum) && nowNum >= expiresAt)) {
    const previous = activity.backgroundActivity
    activity.backgroundActivity = null
    return { expired: true, previous }
  }
  return { expired: false, previous: null }
}

export function readActivity(stateDir) {
  const filePath = path.join(stateDir, ACTIVITY_FILENAME)
  if (!fs.existsSync(filePath)) return createEmptyActivity()
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw)
    const status = ['idle', 'busy', 'sleeping'].includes(parsed?.status) ? parsed.status : 'idle'
    return {
      version: 1,
      status,
      actionType: typeof parsed?.actionType === 'string' ? parsed.actionType : null,
      title: typeof parsed?.title === 'string' ? parsed.title : null,
      expectation: typeof parsed?.expectation === 'string' ? parsed.expectation : null,
      startedAt: optionalFiniteNumber(parsed?.startedAt),
      plannedEndAt: optionalFiniteNumber(parsed?.plannedEndAt),
      wakeAlarmAt: optionalFiniteNumber(parsed?.wakeAlarmAt),
      lastDecisionAt: optionalFiniteNumber(parsed?.lastDecisionAt),
      lastExternalEventAt: optionalFiniteNumber(parsed?.lastExternalEventAt),
      startedState: parsed?.startedState && typeof parsed.startedState === 'object' ? parsed.startedState : null,
      backgroundActivity: normalizeBackgroundActivity(parsed?.backgroundActivity),
      suspendedForeground: normalizeSuspendedForeground(parsed?.suspendedForeground),
    }
  } catch {
    return createEmptyActivity()
  }
}

export function writeActivity(stateDir, activity) {
  const filePath = path.join(stateDir, ACTIVITY_FILENAME)
  writeAtomic(filePath, `${JSON.stringify(activity, null, 2)}\n`)
  return activity
}

export function readInterests(stateDir) {
  const filePath = path.join(stateDir, INTERESTS_FILENAME)
  if (!fs.existsSync(filePath)) return { version: 1, scores: {} }
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw)
    const scores = parsed?.scores && typeof parsed.scores === 'object' ? parsed.scores : {}
    return { version: 1, scores }
  } catch {
    return { version: 1, scores: {} }
  }
}

export function writeInterests(stateDir, interests) {
  const filePath = path.join(stateDir, INTERESTS_FILENAME)
  writeAtomic(filePath, `${JSON.stringify(interests, null, 2)}\n`)
  return interests
}

export function appendJournalEntry(stateDir, entry) {
  const filePath = path.join(stateDir, JOURNAL_FILENAME)
  appendDurable(filePath, `${JSON.stringify(entry)}\n`)
  return filePath
}

export function appendActionLog(logDir, entry) {
  const { date } = formatLocalTime(entry.at)
  const filePath = path.join(logDir, `actions-${date}.jsonl`)
  appendDurable(filePath, `${JSON.stringify(entry)}\n`)
  return filePath
}

export function readRecentActions(logDir, limit = 5) {
  if (!fs.existsSync(logDir)) return []
  const files = fs
    .readdirSync(logDir)
    .filter((f) => /^actions-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
    .sort()
  const collected = []
  for (let i = files.length - 1; i >= 0 && collected.length < limit; i -= 1) {
    const raw = fs.readFileSync(path.join(logDir, files[i]), 'utf8')
    const lines = raw
      .split('\n')
      .map((l) => l.replace(/^\uFEFF/, '').trim())
      .filter(Boolean)
    for (let j = lines.length - 1; j >= 0 && collected.length < limit; j -= 1) {
      try {
        collected.push(JSON.parse(lines[j]))
      } catch {
        // 忽略损坏行
      }
    }
  }
  return collected.reverse()
}

/**
 * 纯函数 T1 备料：绝不含 PAD / fatigue / energy 原始数值与设计黑话。
 */
export function buildAutonomyPrompt({
  state,
  prevState = null,
  now,
  traces = [],
  thoughts = [],
  interests = {},
  activity = null,
} = {}) {
  const timeInfo = formatLocalTime(now)
  const activeBg =
    activity?.backgroundActivity &&
    Number.isFinite(Number(activity.backgroundActivity.expiresAt)) &&
    Number(now) < Number(activity.backgroundActivity.expiresAt)
      ? activity.backgroundActivity
      : null
  const summary = renderStateSummary(state, now, { prevState, traces, backgroundActivity: activeBg })

  const activeThoughts = Array.isArray(thoughts) ? thoughts : []
  const thoughtLines = activeThoughts.length > 0
    ? activeThoughts.map((t) => {
        const desc = describeThought(t, now)
        return `- [${desc.id}] ${desc.text}`
      })
    : ['- 眼下心里没有特别挂念的未完事项']

  const interestEntries = Object.entries(interests?.scores || {})
    .sort((a, b) => (b[1]?.score ?? 0) - (a[1]?.score ?? 0))
    .slice(0, 3)
  const interestText = interestEntries.length > 0
    ? interestEntries.map(([k, v]) => `${k}（偏爱程度 ${Math.round((v?.score ?? 0.5) * 10)} 成）`).join('、')
    : '暂时还没有特别固定的偏好'

  const statusParts = []
  if (activity?.status === 'busy' && activity?.title) {
    statusParts.push(`刚才手头正做着「${activity.title}」`)
  } else {
    statusParts.push('此刻手头没有正在忙的事')
  }
  if (activeBg?.title) {
    statusParts.push(`后台正挂机进行着「${activeBg.title}」`)
  }
  if (activity?.suspendedForeground?.title) {
    statusParts.push(`刚才因聊天先搁在一旁、还可接着做的事：「${activity.suspendedForeground.title}」`)
  }
  const statusNote = statusParts.join('；')

  const optionLines = [
    '- nothing：什么都不做，安静待着（这是完全正常的一等合法选择，不写理由也完全可以）',
    '- sleep：去睡一觉休息',
    '- journal：在独处小本本里随手记几句，或找件小事做做',
    '- reflect_thought：梳理、推进或放下某件心头惦记的事',
    '- wish：记下一个眼下还做不到、但心里想念着的小愿望',
  ]
  if (activity?.suspendedForeground?.title) {
    optionLines.push(`- resume：接着做刚才因聊天搁下的「${activity.suspendedForeground.title}」`)
  }

  return [
    `现在是 ${timeInfo.label}。`,
    `你的真实体感：${summary}`,
    `当前状态：${statusNote}。`,
    '',
    '心头还在惦记的事：',
    ...thoughtLines,
    '',
    `平素比较合心意的小事：${interestText}。`,
    '',
    '你可以自由决定接下来做什么，可选方向：',
    ...optionLines,
    '',
    '另外，独处时如果你有兴致，也可以随时用 QQ 空间工具（qzone_feeds / qzone_publish / qzone_like / qzone_comment / qzone_delete）逛逛空间或发条说说；',
    '发说说或评论只需注意保护个人隐私与不泄露系统内部信息，其余题材与频次完全随心，不想发就不发，绝不用为了打卡而发；用完工具后再输出 JSON 决策。',
    '也可以用 browser_open / browser_act 打开自己的云主机浏览器上网逛逛网页、看帖子或查资料（遇到验证码、登录扫码或支付页面就停下，不要硬绕）。',
    '如果独处时忽然想到主人、想分享刚看到的东西，或者单纯想找他聊两句，也可以直接用 qq_dm_owner 给他发 QQ 私聊（想分几条发就用换行分开，一行一条）；' + '不想找人聊就完全不用发，绝不为了打卡而发；发完再输出 JSON 决策。',
    '',
    '请只输出一个 JSON 对象，格式如：',
    '{"action":"nothing"}',
    '或：',
    '{"action":"journal","title":"记两句随想","note":"...","durationMin":20,"expectation":"心里能更踏实些"}',
  ].join('\n')
}

function extractJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw
  }
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text) return null

  try {
    const direct = JSON.parse(text)
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct
  } catch {
    // 尝试剥离 markdown 代码块或提取首个 {...}
  }

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced && fenced[1]) {
    try {
      const parsed = JSON.parse(fenced[1].trim())
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      // 继续尝试括号匹配
    }
  }

  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      return null
    }
  }
  return null
}

/**
 * T2 + T3：容错解析与硬限校验。任何解析失败/非法动作一律当 nothing + 记告警，绝不替她补动作。
 */
export function parseAndValidateDecision(rawOutput) {
  const parsed = extractJsonObject(rawOutput)
  if (!parsed) {
    return {
      ok: false,
      warning: 'decision_parse_failed',
      decision: { action: 'nothing', reason: '', isEmptyAction: true },
    }
  }

  const rawAction = typeof parsed.action === 'string' ? parsed.action.trim() : ''
  if (!VALID_ACTIONS.includes(rawAction)) {
    return {
      ok: false,
      warning: `invalid_action:${rawAction || 'empty'}`,
      decision: { action: 'nothing', reason: '', isEmptyAction: true },
    }
  }

  if (rawAction === 'nothing') {
    return {
      ok: true,
      warning: null,
      decision: {
        action: 'nothing',
        reason: truncateText(parsed.reason || '', 200),
        isEmptyAction: true,
      },
    }
  }

  let durationMin = null
  if (rawAction === 'sleep') {
    const rawMin = Number(parsed.durationMin)
    durationMin = Number.isFinite(rawMin) ? Math.round(clamp(rawMin, 60, 600)) : 420
  } else if (parsed.durationMin !== undefined && parsed.durationMin !== null && parsed.durationMin !== '') {
    const rawMin = Number(parsed.durationMin)
    if (Number.isFinite(rawMin)) {
      durationMin = Math.round(clamp(rawMin, 10, 180))
    }
  }

  return {
    ok: true,
    warning: null,
    decision: {
      action: rawAction,
      title: truncateText(parsed.title || '', 80),
      note: truncateText(parsed.note || '', 500),
      durationMin,
      expectation: truncateText(parsed.expectation || '', 120),
      reason: truncateText(parsed.reason || '', 200),
      thoughtId: typeof parsed.thoughtId === 'string' ? parsed.thoughtId.trim() : null,
      resolveThoughtId: typeof parsed.resolveThoughtId === 'string' ? parsed.resolveThoughtId.trim() : null,
      wantsToSpeak: Boolean(parsed.wantsToSpeak),
      isEmptyAction: false,
    },
  }
}

function computeNaturalSleepMs(fatigue) {
  const f = clamp(fatigue ?? 0.9, 0.5, 1)
  // 确定性映射 6h..8h，零 Math.random()
  return Math.round((6 + clamp((f - 0.5) * 4, 0, 2)) * HOUR_MS)
}

function updateInterestScore(interests, key, deltaP) {
  if (!key) return null
  const existing = interests.scores[key] || { score: 0.5, count: 0, updatedAt: 0 }
  const shift = deltaP >= 0.03 ? 0.08 : deltaP <= -0.03 ? -0.06 : 0.02
  const nextScore = Number(clamp(existing.score + shift, 0.05, 1).toFixed(4))
  return {
    key,
    prevScore: existing.score,
    nextScore,
    count: existing.count + 1,
  }
}

/**
 * 纯确定性连续函数：根据当下状态与活跃惦记计算空闲自主决策间隔（默认 60~120 分钟）。
 * 平静/偏困时趋近 maxMs (120 分钟)，情绪起伏大或有强活跃惦记时趋近 minMs (60 分钟)。
 */
export function computeDecisionIntervalMs({
  state,
  activeThoughts = [],
  minMs = DEFAULT_DECISION_MIN_MS,
  maxMs = DEFAULT_DECISION_MAX_MS,
} = {}) {
  const lo = Math.max(60_000, Number(minMs) || DEFAULT_DECISION_MIN_MS)
  const hi = Math.max(lo, Number(maxMs) || DEFAULT_DECISION_MAX_MS)
  if (lo === hi) return lo

  const p = Number(state?.P ?? 0)
  const a = Number(state?.A ?? 0.3)
  const f = Number(state?.fatigue ?? 0.2)

  const moodDrive = clamp(Math.abs(p) * 0.55 + Math.max(0, a - 0.35) * 0.65, 0, 1)
  const thoughts = Array.isArray(activeThoughts) ? activeThoughts : []
  let maxStrength = 0
  for (const t of thoughts) {
    const s = Number(t?.strength ?? 0)
    if (Number.isFinite(s) && s > maxStrength) maxStrength = s
  }
  const thoughtDrive = thoughts.length > 0
    ? clamp(maxStrength * 0.8 + Math.min(0.2, thoughts.length * 0.05), 0, 1)
    : 0

  const activeDrive = clamp(0.6 * moodDrive + 0.4 * thoughtDrive, 0, 1)
  const fatigueBrake = clamp((f - 0.5) * 0.8, 0, 0.5)
  const netDrive = clamp(activeDrive * (1 - fatigueBrake), 0, 1)

  return Math.round(hi - netDrive * (hi - lo))
}

export class AutonomyEngine {
  constructor({
    stateDir,
    logDir,
    decisionIntervalMs = null,
    decisionIntervalMinMs = DEFAULT_DECISION_MIN_MS,
    decisionIntervalMaxMs = DEFAULT_DECISION_MAX_MS,
    externalCooldownMs = DEFAULT_EXTERNAL_COOLDOWN_MS,
    minDecisionCooldownMs = DEFAULT_MIN_DECISION_COOLDOWN_MS,
    deciderTimeoutMs = DEFAULT_DECIDER_TIMEOUT_MS,
    decider = null,
    commitFn = commit,
    memoryBridge = null,
  } = {}) {
    this.stateDir = stateDir
    this.logDir = logDir
    this.decisionIntervalMs = Number.isFinite(Number(decisionIntervalMs)) && Number(decisionIntervalMs) > 0
      ? Number(decisionIntervalMs)
      : null
    this.decisionIntervalMinMs = Number.isFinite(Number(decisionIntervalMinMs)) && Number(decisionIntervalMinMs) > 0
      ? Number(decisionIntervalMinMs)
      : DEFAULT_DECISION_MIN_MS
    this.decisionIntervalMaxMs = Number.isFinite(Number(decisionIntervalMaxMs)) && Number(decisionIntervalMaxMs) >= this.decisionIntervalMinMs
      ? Number(decisionIntervalMaxMs)
      : Math.max(this.decisionIntervalMinMs, DEFAULT_DECISION_MAX_MS)
    this.externalCooldownMs = Number.isFinite(Number(externalCooldownMs)) && Number(externalCooldownMs) >= 0
      ? Number(externalCooldownMs)
      : DEFAULT_EXTERNAL_COOLDOWN_MS
    this.minDecisionCooldownMs = Number.isFinite(Number(minDecisionCooldownMs)) && Number(minDecisionCooldownMs) >= 0
      ? Number(minDecisionCooldownMs)
      : DEFAULT_MIN_DECISION_COOLDOWN_MS
    this.deciderTimeoutMs = Number.isFinite(Number(deciderTimeoutMs)) && Number(deciderTimeoutMs) > 0
      ? Number(deciderTimeoutMs)
      : DEFAULT_DECIDER_TIMEOUT_MS
    this.decider = typeof decider === 'function' ? decider : null
    this.commitFn = commitFn
    this.memoryBridge = memoryBridge && typeof memoryBridge.recordSoloEpisode === 'function' ? memoryBridge : null
  }

  _recordMemoryEpisode(payload) {
    if (!this.memoryBridge) return null
    try {
      return this.memoryBridge.recordSoloEpisode(payload)
    } catch {
      return null
    }
  }

  recordExternalEvent(nowMs) {
    const activity = readActivity(this.stateDir)
    activity.lastExternalEventAt = nowMs
    writeActivity(this.stateDir, activity)
    return activity
  }

  /**
   * QQ 来消息时轻量挂起前景并保留进度（不碰 backgroundActivity，绝不破坏睡眠态）。
   */
  suspendForegroundForChat(nowMs, { reason = 'chat_interrupt' } = {}) {
    const ts = Number(nowMs)
    if (!Number.isFinite(ts)) {
      throw new TypeError(`nowMs 必须是有限毫秒时间戳，收到 ${String(nowMs)}`)
    }
    const activity = readActivity(this.stateDir)
    activity.lastExternalEventAt = ts

    if (activity.status !== 'busy') {
      writeActivity(this.stateDir, activity)
      return { suspended: false, reason: activity.status, activity }
    }

    const remainingMs = activity.plannedEndAt !== null
      ? Math.max(0, Number(activity.plannedEndAt) - ts)
      : null
    const suspended = {
      actionType: activity.actionType,
      title: activity.title || activity.actionType || '未完的事',
      expectation: activity.expectation,
      startedAt: activity.startedAt,
      suspendedAt: ts,
      remainingMs,
      reason: typeof reason === 'string' && reason.trim() ? reason.trim() : 'chat_interrupt',
      startedState: activity.startedState,
    }

    activity.suspendedForeground = suspended
    activity.status = 'idle'
    activity.actionType = null
    activity.title = null
    activity.expectation = null
    activity.startedAt = null
    activity.plannedEndAt = null
    activity.startedState = null
    writeActivity(this.stateDir, activity)

    appendActionLog(this.logDir, {
      at: ts,
      localTime: formatLocalTime(ts).label,
      kind: 'suspended',
      action: suspended.actionType,
      title: suspended.title,
      remainingMs,
      reason: suspended.reason,
    })

    return { suspended: true, suspendedForeground: suspended, activity }
  }

  /**
   * 写入/续租/清除带租约的后台挂机轨（backgroundActivity）。
   * 若现实处于 sleeping 且 kind 不在 {sleep, rest, idle, alarm} 内，拒绝覆盖并返回 conflict: 'reality_sleeping'。
   */
  setBackgroundActivity(input, nowMs) {
    const ts = Number(nowMs)
    if (!Number.isFinite(ts)) {
      throw new TypeError(`nowMs 必须是有限毫秒时间戳，收到 ${String(nowMs)}`)
    }
    const activity = readActivity(this.stateDir)
    pruneExpiredBackground(activity, ts)

    const isClear =
      input === null ||
      input === undefined ||
      input?.clear === true ||
      (typeof input?.kind === 'string' && input.kind.trim().toLowerCase() === 'idle')

    if (isClear) {
      const targetSource = typeof input?.source === 'string' && input.source.trim() ? input.source.trim() : null
      if (!targetSource || activity.backgroundActivity?.source === targetSource) {
        activity.backgroundActivity = null
      }
      writeActivity(this.stateDir, activity)
      return {
        ok: true,
        cleared: true,
        isSleeping: activity.status === 'sleeping',
        backgroundActivity: activity.backgroundActivity,
      }
    }

    const kind = typeof input?.kind === 'string' && input.kind.trim() ? input.kind.trim() : 'activity'
    const sleepSafeKinds = new Set(['sleep', 'rest', 'idle', 'alarm'])
    if (activity.status === 'sleeping' && !sleepSafeKinds.has(kind.toLowerCase())) {
      writeActivity(this.stateDir, activity)
      return {
        ok: false,
        conflict: 'reality_sleeping',
        isSleeping: true,
        backgroundActivity: activity.backgroundActivity,
      }
    }

    const source = typeof input?.source === 'string' && input.source.trim() ? input.source.trim() : 'external'
    const title = truncateText(typeof input?.title === 'string' ? input.title : kind, 80) || kind
    const rawLease = Number(input?.leaseMs)
    const leaseMs = Number.isFinite(rawLease)
      ? Math.round(clamp(rawLease, MIN_BACKGROUND_LEASE_MS, MAX_BACKGROUND_LEASE_MS))
      : DEFAULT_BACKGROUND_LEASE_MS

    const sameBg =
      activity.backgroundActivity &&
      activity.backgroundActivity.source === source &&
      activity.backgroundActivity.title === title
    const startedAt =
      sameBg && Number.isFinite(Number(activity.backgroundActivity.startedAt))
        ? Number(activity.backgroundActivity.startedAt)
        : ts

    activity.backgroundActivity = {
      source,
      kind,
      title,
      startedAt,
      updatedAt: ts,
      expiresAt: ts + leaseMs,
      leaseMs,
      meta: input?.meta && typeof input.meta === 'object' ? input.meta : null,
    }
    writeActivity(this.stateDir, activity)

    return {
      ok: true,
      renewed: Boolean(sameBg),
      isSleeping: activity.status === 'sleeping',
      backgroundActivity: activity.backgroundActivity,
    }
  }

  _settleBusyActivity(activity, state, nowMs, { interrupted = false } = {}) {
    const prevP = Number(activity.startedState?.P ?? state.P ?? 0)
    const currP = Number(state.P ?? 0)
    const deltaP = Number((currP - prevP).toFixed(4))

    let interestUpdate = null
    if (!interrupted && activity.actionType) {
      const interests = readInterests(this.stateDir)
      const key = activity.title || activity.actionType
      interestUpdate = updateInterestScore(interests, key, deltaP)
      if (interestUpdate) {
        interests.scores[key] = {
          score: interestUpdate.nextScore,
          count: interestUpdate.count,
          updatedAt: nowMs,
        }
        writeInterests(this.stateDir, interests)
      }
    }

    if (interrupted && activity.title) {
      const store = readThoughts(this.stateDir)
      addThought(store, {
        content: `刚才做到一半被打断的事：${activity.title}`,
        now: nowMs,
        wantsToSpeak: false,
        strength: 0.7,
        source: 'unfinished',
      })
      writeThoughts(this.stateDir, store)
    }

    appendActionLog(this.logDir, {
      at: nowMs,
      localTime: formatLocalTime(nowMs).label,
      kind: interrupted ? 'unfinished' : 'settled',
      action: activity.actionType,
      title: activity.title,
      expectation: activity.expectation,
      deltaP,
      interestUpdate,
    })

    activity.status = 'idle'
    activity.actionType = null
    activity.title = null
    activity.expectation = null
    activity.startedAt = null
    activity.plannedEndAt = null
    activity.startedState = null
    return { deltaP, interestUpdate }
  }

  /**
   * 执行一步自主循环（T0 -> T1 -> T2 -> T3 -> T4）。
   * 返回 { triggered, reason, state, activity, decision, warning }。
   */
  async step({ state, prevState = null, now, force = false } = {}) {
    const nowMs = Number(now)
    let currentState = state
    let activity = readActivity(this.stateDir)
    let justWokeUp = false
    let justFinishedActivity = false

    // 双轨前置清理：过期后台租约 & 超时挂起前景自然放下
    pruneExpiredBackground(activity, nowMs)
    if (activity.suspendedForeground) {
      const suspendedAt = Number(activity.suspendedForeground.suspendedAt)
      if (!Number.isFinite(suspendedAt) || nowMs - suspendedAt > MAX_SUSPEND_AGE_MS) {
        const dropped = activity.suspendedForeground
        activity.suspendedForeground = null
        appendActionLog(this.logDir, {
          at: nowMs,
          localTime: formatLocalTime(nowMs).label,
          kind: 'suspended_dropped',
          action: dropped.actionType,
          title: dropped.title,
          reason: 'expired',
        })
      }
    }

    // 同步外部状态变化：若 state 醒着但 activity 还是 sleeping，或反之
    if (!currentState.asleep && activity.status === 'sleeping') {
      activity.status = 'idle'
      activity.wakeAlarmAt = null
      activity.startedAt = null
      activity.plannedEndAt = null
      justWokeUp = true
    }

    // T0-1: 睡眠到点或睡够自动唤醒
    if (currentState.asleep) {
      const alarmReached = activity.wakeAlarmAt !== null && nowMs >= activity.wakeAlarmAt
      const restedEnough = Number(currentState.fatigue) <= 0.15
      if (alarmReached || restedEnough) {
        const res = this.commitFn(this.stateDir, {
          events: [{ type: 'wake', at: nowMs, doing: null }],
          now: nowMs,
        })
        currentState = res.state
        activity.status = 'idle'
        activity.actionType = null
        activity.title = null
        activity.wakeAlarmAt = null
        activity.startedAt = null
        activity.plannedEndAt = null
        justWokeUp = true
        appendActionLog(this.logDir, {
          at: nowMs,
          localTime: formatLocalTime(nowMs).label,
          kind: 'auto_wake',
          reason: alarmReached ? 'wake_alarm' : 'rested_enough',
        })
        this._recordMemoryEpisode({
          action: 'wake',
          title: '睡醒了',
          note: alarmReached ? '到点自然醒来' : '睡够了醒来',
          at: nowMs,
          state: currentState,
          tags: ['auto_wake'],
        })
      } else {
        if (activity.status !== 'sleeping') {
          activity.status = 'sleeping'
          activity.wakeAlarmAt = activity.wakeAlarmAt ?? (nowMs + computeNaturalSleepMs(currentState.fatigue))
        }
        writeActivity(this.stateDir, activity)
        if (!force) {
          return { triggered: false, reason: 'sleeping', state: currentState, activity }
        }
      }
    }

    // T0-2: 欠睡眠强制入睡（fatigue >= 0.90，不叫模型）
    if (!currentState.asleep && Number(currentState.fatigue) >= 0.90) {
      if (activity.status === 'busy') {
        this._settleBusyActivity(activity, currentState, nowMs, { interrupted: true })
      }
      const sleepMs = computeNaturalSleepMs(currentState.fatigue)
      const res = this.commitFn(this.stateDir, {
        events: [{ type: 'sleep_start', at: nowMs, doing: '睡觉' }],
        now: nowMs,
      })
      currentState = res.state
      activity.status = 'sleeping'
      activity.actionType = 'sleep'
      activity.title = '困得不行去睡了'
      activity.startedAt = nowMs
      activity.plannedEndAt = nowMs + sleepMs
      activity.wakeAlarmAt = nowMs + sleepMs
      writeActivity(this.stateDir, activity)
      appendActionLog(this.logDir, {
        at: nowMs,
        localTime: formatLocalTime(nowMs).label,
        kind: 'forced_sleep',
        action: 'sleep',
        durationMin: Math.round(sleepMs / MINUTE_MS),
      })
      this._recordMemoryEpisode({
        action: 'sleep_start',
        title: activity.title,
        note: '疲劳过高自然睡着了',
        at: nowMs,
        state: currentState,
        tags: ['forced_sleep'],
      })
      return {
        triggered: true,
        reason: 'forced_sleep',
        state: currentState,
        activity,
        decision: { action: 'sleep', durationMin: Math.round(sleepMs / MINUTE_MS) },
      }
    }

    // T0-3: busy 活动到期结算
    if (activity.status === 'busy') {
      if (activity.plannedEndAt !== null && nowMs >= activity.plannedEndAt) {
        this._settleBusyActivity(activity, currentState, nowMs, { interrupted: false })
        justFinishedActivity = true
      } else if (!force) {
        writeActivity(this.stateDir, activity)
        return { triggered: false, reason: 'busy', state: currentState, activity }
      }
    }

    // T0-4: 决策权互斥（非 force 模式下，外部事件冷却期绝不叫模型）
    if (!force && activity.lastExternalEventAt !== null) {
      const sinceExt = nowMs - activity.lastExternalEventAt
      if (sinceExt >= 0 && sinceExt < this.externalCooldownMs) {
        writeActivity(this.stateDir, activity)
        return { triggered: false, reason: 'external_cooldown', state: currentState, activity }
      }
    }

    const thoughtStore = readThoughts(this.stateDir)

    // T0-5: 空闲触发节奏检查（支持固定覆盖，否则在 [minMs, maxMs] 随状态自然浮动）
    if (!force) {
      const sinceLast = activity.lastDecisionAt === null
        ? Infinity
        : Math.max(0, nowMs - activity.lastDecisionAt)
      const effectiveIntervalMs = this.decisionIntervalMs !== null
        ? this.decisionIntervalMs
        : computeDecisionIntervalMs({
            state: currentState,
            activeThoughts: thoughtStore.active,
            minMs: this.decisionIntervalMinMs,
            maxMs: this.decisionIntervalMaxMs,
          })
      const transitionReady = (justWokeUp || justFinishedActivity) && sinceLast >= this.minDecisionCooldownMs
      const intervalReady = sinceLast >= effectiveIntervalMs
      if (!transitionReady && !intervalReady) {
        writeActivity(this.stateDir, activity)
        return {
          triggered: false,
          reason: 'interval_not_reached',
          effectiveIntervalMs,
          state: currentState,
          activity,
        }
      }
    }

    if (!this.decider) {
      writeActivity(this.stateDir, activity)
      return { triggered: false, reason: 'no_decider', state: currentState, activity }
    }

    // T1: 备料（零模型）
    const interests = readInterests(this.stateDir)
    const traces = readEmotionTraces(this.stateDir)
    const prompt = buildAutonomyPrompt({
      state: currentState,
      prevState,
      now: nowMs,
      traces,
      thoughts: thoughtStore.active,
      interests,
      activity,
    })

    // T2: 调用 decider 并超时兜底
    let rawResult = null
    let deciderError = null
    try {
      const callPromise = Promise.resolve(this.decider(prompt, {
        now: nowMs,
        force,
        activity,
        activeThoughts: thoughtStore.active,
      }))
      const timeoutPromise = new Promise((_, reject) => {
        const t = setTimeout(() => reject(new Error('decider_timeout')), this.deciderTimeoutMs)
        if (typeof t.unref === 'function') t.unref()
      })
      rawResult = await Promise.race([callPromise, timeoutPromise])
      if (rawResult && typeof rawResult === 'object' && rawResult.ok === false) {
        deciderError = rawResult.error || 'decider_failed'
        rawResult = null
      } else if (rawResult && typeof rawResult === 'object' && typeof rawResult.text === 'string') {
        rawResult = rawResult.text
      }
    } catch (err) {
      deciderError = err?.message || 'decider_exception'
      rawResult = null
    }

    // T2+T3: 容错解析与硬限校验
    const validated = deciderError
      ? {
          ok: false,
          warning: deciderError,
          decision: { action: 'nothing', reason: '', isEmptyAction: true },
        }
      : parseAndValidateDecision(rawResult)

    const decision = validated.decision
    const warning = validated.warning
    activity.lastDecisionAt = nowMs

    // T4: 执行与回写
    // 若 busy 中途被 force 显式替换，前件记 unfinished 转入 thoughts.json
    if (activity.status === 'busy' && decision.action !== 'nothing') {
      this._settleBusyActivity(activity, currentState, nowMs, { interrupted: true })
    }

    if (decision.action === 'resume') {
      if (activity.suspendedForeground) {
        const sf = activity.suspendedForeground
        const remainingMs = Number.isFinite(Number(sf.remainingMs)) && Number(sf.remainingMs) > 0
          ? Number(sf.remainingMs)
          : (decision.durationMin ? decision.durationMin * MINUTE_MS : 20 * MINUTE_MS)
        activity.status = 'busy'
        activity.actionType = sf.actionType || 'journal'
        activity.title = sf.title || '继续刚才的事'
        activity.expectation = sf.expectation || ''
        activity.startedAt = nowMs
        activity.plannedEndAt = nowMs + remainingMs
        activity.startedState = sf.startedState || { P: Number(currentState.P ?? 0) }
        activity.suspendedForeground = null
        writeActivity(this.stateDir, activity)
        appendActionLog(this.logDir, {
          at: nowMs,
          localTime: formatLocalTime(nowMs).label,
          kind: 'resumed',
          action: activity.actionType,
          title: activity.title,
          remainingMs,
          warning,
        })
        return { triggered: true, reason: 'resume', state: currentState, activity, decision, warning }
      }

      writeActivity(this.stateDir, activity)
      appendActionLog(this.logDir, {
        at: nowMs,
        localTime: formatLocalTime(nowMs).label,
        kind: 'empty_action',
        action: 'nothing',
        reason: 'no_suspended_foreground',
        warning,
      })
      return {
        triggered: true,
        reason: 'nothing',
        state: currentState,
        activity,
        decision: { action: 'nothing', reason: 'no_suspended_foreground', isEmptyAction: true },
        warning,
      }
    }

    if (decision.action !== 'nothing' && activity.suspendedForeground) {
      const dropped = activity.suspendedForeground
      activity.suspendedForeground = null
      appendActionLog(this.logDir, {
        at: nowMs,
        localTime: formatLocalTime(nowMs).label,
        kind: 'suspended_dropped',
        action: dropped.actionType,
        title: dropped.title,
        reason: `replaced_by_${decision.action}`,
      })
    }

    if (decision.action === 'nothing') {
      writeActivity(this.stateDir, activity)
      appendActionLog(this.logDir, {
        at: nowMs,
        localTime: formatLocalTime(nowMs).label,
        kind: 'empty_action',
        action: 'nothing',
        reason: decision.reason || '',
        warning,
      })
      return {
        triggered: true,
        reason: warning ? 'fallback_nothing' : 'nothing',
        state: currentState,
        activity,
        decision,
        warning,
      }
    }

    if (decision.action === 'sleep') {
      const sleepMs = decision.durationMin * MINUTE_MS
      const res = this.commitFn(this.stateDir, {
        events: [{ type: 'sleep_start', at: nowMs, doing: decision.title || '睡觉' }],
        now: nowMs,
      })
      currentState = res.state
      activity.status = 'sleeping'
      activity.actionType = 'sleep'
      activity.title = decision.title || '去睡一觉'
      activity.expectation = decision.expectation || '好好休息一下'
      activity.startedAt = nowMs
      activity.plannedEndAt = nowMs + sleepMs
      activity.wakeAlarmAt = nowMs + sleepMs
      writeActivity(this.stateDir, activity)
      appendActionLog(this.logDir, {
        at: nowMs,
        localTime: formatLocalTime(nowMs).label,
        kind: 'action',
        action: 'sleep',
        title: activity.title,
        durationMin: decision.durationMin,
        expectation: activity.expectation,
        warning,
      })
      this._recordMemoryEpisode({
        action: 'sleep_start',
        title: activity.title,
        note: activity.expectation,
        at: nowMs,
        state: currentState,
      })
      return { triggered: true, reason: 'sleep', state: currentState, activity, decision, warning }
    }

    if (decision.action === 'journal') {
      const title = decision.title || '独处随记'
      const note = decision.note || decision.reason || title
      appendJournalEntry(this.stateDir, {
        at: nowMs,
        localTime: formatLocalTime(nowMs).label,
        type: 'journal',
        title,
        note,
        expectation: decision.expectation || '',
      })

      const prevP = Number(currentState.P ?? 0)
      const res = this.commitFn(this.stateDir, {
        events: [{
          type: 'action_success',
          at: nowMs,
          doing: title,
          goalEffect: 0.25,
          control: 0.75,
          intensity: 0.35,
        }],
        now: nowMs,
      })
      currentState = res.state
      const deltaP = Number((currentState.P - prevP).toFixed(4))

      if (decision.durationMin) {
        activity.status = 'busy'
        activity.actionType = 'journal'
        activity.title = title
        activity.expectation = decision.expectation || ''
        activity.startedAt = nowMs
        activity.plannedEndAt = nowMs + decision.durationMin * MINUTE_MS
        activity.startedState = { P: prevP }
        writeActivity(this.stateDir, activity)
        appendActionLog(this.logDir, {
          at: nowMs,
          localTime: formatLocalTime(nowMs).label,
          kind: 'action_started',
          action: 'journal',
          title,
          durationMin: decision.durationMin,
          expectation: activity.expectation,
          deltaP,
          warning,
        })
      } else {
        const interestsData = readInterests(this.stateDir)
        const interestUpdate = updateInterestScore(interestsData, title, deltaP)
        if (interestUpdate) {
          interestsData.scores[title] = {
            score: interestUpdate.nextScore,
            count: interestUpdate.count,
            updatedAt: nowMs,
          }
          writeInterests(this.stateDir, interestsData)
        }
        writeActivity(this.stateDir, activity)
        appendActionLog(this.logDir, {
          at: nowMs,
          localTime: formatLocalTime(nowMs).label,
          kind: 'action',
          action: 'journal',
          title,
          expectation: decision.expectation || '',
          deltaP,
          interestUpdate,
          warning,
        })
      }
      this._recordMemoryEpisode({
        action: 'journal',
        title,
        note,
        at: nowMs,
        state: currentState,
      })
      return { triggered: true, reason: 'journal', state: currentState, activity, decision, warning }
    }

    if (decision.action === 'wish') {
      const title = decision.title || decision.note || '一个小愿望'
      const note = decision.note || title
      appendJournalEntry(this.stateDir, {
        at: nowMs,
        localTime: formatLocalTime(nowMs).label,
        type: 'wish',
        title,
        note,
      })
      addThought(thoughtStore, {
        content: note,
        now: nowMs,
        wantsToSpeak: decision.wantsToSpeak,
        strength: 0.72,
        source: 'wish',
      })
      writeThoughts(this.stateDir, thoughtStore)
      writeActivity(this.stateDir, activity)
      appendActionLog(this.logDir, {
        at: nowMs,
        localTime: formatLocalTime(nowMs).label,
        kind: 'action',
        action: 'wish',
        title,
        note,
        warning,
      })
      this._recordMemoryEpisode({
        action: 'wish',
        title,
        note,
        at: nowMs,
        state: currentState,
      })
      return { triggered: true, reason: 'wish', state: currentState, activity, decision, warning }
    }

    if (decision.action === 'reflect_thought') {
      let resolvedThought = null
      if (decision.resolveThoughtId) {
        resolvedThought = resolveThought(thoughtStore, decision.resolveThoughtId, nowMs, decision.note || '')
      } else if (decision.thoughtId) {
        deferThought(thoughtStore, decision.thoughtId, nowMs)
      } else if (decision.note || decision.title) {
        addThought(thoughtStore, {
          content: decision.note || decision.title,
          now: nowMs,
          wantsToSpeak: decision.wantsToSpeak,
          strength: 0.65,
          source: 'reflect',
        })
      }
      writeThoughts(this.stateDir, thoughtStore)
      writeActivity(this.stateDir, activity)
      appendActionLog(this.logDir, {
        at: nowMs,
        localTime: formatLocalTime(nowMs).label,
        kind: 'action',
        action: 'reflect_thought',
        title: decision.title || '',
        thoughtId: decision.thoughtId,
        resolveThoughtId: decision.resolveThoughtId,
        warning,
      })
      if (decision.resolveThoughtId) {
        this._recordMemoryEpisode({
          action: 'resolve_thought',
          title: resolvedThought?.content || decision.title || '放下一件惦记',
          note: decision.note || resolvedThought?.content || '',
          at: nowMs,
          state: currentState,
          tags: ['thought_resolved'],
        })
      }
      return { triggered: true, reason: 'reflect_thought', state: currentState, activity, decision, warning }
    }

    writeActivity(this.stateDir, activity)
    return { triggered: true, reason: decision.action, state: currentState, activity, decision, warning }
  }
}
