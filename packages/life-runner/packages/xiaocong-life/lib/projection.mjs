// 纯函数自然中文体感投影：绝不泄露 PAD / fatigue / energy 原始数值或内部字段名。
// 严禁使用随机数或近义词抽签池。

import { formatLocalTime } from './clock-text.mjs'
import { filterActiveTraces } from './emotion-trace.mjs'

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const CHINESE_HOURS = ['零', '一', '两', '三', '四', '五', '六']

function describeFatigue(fatigue) {
  const f = Number(fatigue)
  if (!Number.isFinite(f)) return '状态说不太清'
  if (f >= 0.8) return '困得眼皮直打架'
  if (f >= 0.6) return '有点犯困'
  if (f >= 0.35) return '略微有一点疲意'
  return '头脑还算清醒'
}

function describeEnergy(energy) {
  const e = Number(energy)
  if (!Number.isFinite(e)) return '力气一般'
  if (e >= 0.75) return '精力充沛'
  if (e >= 0.5) return '精力还算稳当'
  if (e >= 0.3) return '精力有些跟不上'
  return '整个人比较乏力'
}

/**
 * 区分情绪质地：烦躁/窝火 vs 委屈/低落 vs 雀跃/明朗 vs 平和/沉静。
 */
function describeMood(P, A, D) {
  const p = Number(P)
  const a = Number(A)
  const d = Number(D)

  if (p <= -0.4) {
    if (a >= 0.45) {
      return d >= 0.45
        ? '心里烦躁窝火，有点压不住火气'
        : '心里又急又恼，有些烦躁不安'
    }
    if (d <= 0.4) {
      return '心里委屈又低落，略微有点无力感'
    }
    return '情绪比较低落，心里沉甸甸的'
  }

  if (p <= -0.12) {
    if (a >= 0.45) {
      return '心里有点烦躁，不太想被打扰'
    }
    if (d <= 0.4) {
      return '心里有点委屈闷闷的，提不起劲'
    }
    return '心里有点闷闷的，节奏偏沉'
  }

  if (p >= 0.4) {
    if (a >= 0.45) {
      return d >= 0.6
        ? '心情雀跃明朗，心里挺有底气'
        : '心情雀跃明朗，整个人轻快极了'
    }
    return d >= 0.65
      ? '心情挺好、有些明朗，心里挺有底气'
      : '心情挺好、有些明朗'
  }

  if (p >= 0.12) {
    if (a >= 0.55) return '心情还算舒展，精神头挺足'
    if (a <= 0.25) return '心情还算舒展，安安静静、很沉静'
    return '心情还算舒展，节奏平稳'
  }

  // 中性平和区间 (-0.12 < p < 0.12)
  if (a >= 0.65) return '心境还算平和，只是整个人有点紧绷亢奋'
  if (a <= 0.25) return '心境平和，安安静静、很沉静'
  return '心境平和，节奏平稳'
}

function describeTrend(prevState, currState) {
  if (!prevState || typeof prevState !== 'object') return ''
  const prevP = Number(prevState.P)
  const currP = Number(currState.P)
  if (!Number.isFinite(prevP) || !Number.isFinite(currP)) return ''

  const dp = currP - prevP
  if (dp >= 0.05) {
    return prevP <= -0.08 ? '比刚才缓和了些，心情有所回升' : '心情比刚才更明朗了些'
  }
  if (dp <= -0.05) {
    return currP <= -0.08 ? '比刚才更低落了些' : '心情比刚才沉了些'
  }
  if (Math.abs(currP) >= 0.15) {
    return '这份心境还在平稳持续'
  }
  return ''
}

function formatRelativeAgo(atMs, nowMs) {
  const elapsed = Math.max(0, nowMs - atMs)
  if (elapsed < 3 * MINUTE_MS) return '刚才'
  if (elapsed < 15 * MINUTE_MS) return '几分钟前'
  if (elapsed < 25 * MINUTE_MS) return '十几分钟前'
  if (elapsed < 45 * MINUTE_MS) return '半小时前'
  if (elapsed < 90 * MINUTE_MS) return '一个来小时前'
  const hours = Math.min(6, Math.max(1, Math.round(elapsed / HOUR_MS)))
  const word = CHINESE_HOURS[hours] ?? '几'
  return `${word}小时前`
}

function describeTraces(traces, nowMs) {
  const active = filterActiveTraces(traces, nowMs, 2)
  if (active.length === 0) return ''

  const parts = active.map((t) => {
    const ago = formatRelativeAgo(Number(t.at), nowMs)
    const actor = typeof t.actor === 'string' ? t.actor.trim() : ''
    const reason = typeof t.reason === 'string' ? t.reason.trim() : ''
    if (actor && reason) return `${ago}${actor}${reason}`
    if (reason) return `${ago}${reason}`
    if (actor) return `${ago}和${actor}聊过`
    return t.deltaP >= 0 ? `${ago}有件顺心的事` : `${ago}有件不太顺心的事`
  })

  return `还受${parts.join('；')}的影响`
}

/**
 * 将状态渲染为纯自然中文体感投影（含本地时间、星期几、睡没睡、困意/精力体感、情绪基调体感）。
 * 可选传入 context = { prevState, traces }，结合真实变化趋势与未淡出活跃余味。
 * 严禁出现 PAD / fatigue / energy 原始数值或内部字段名。
 */
export function renderStateSummary(state, now, context = null) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('state 必须是对象')
  }
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Number(state.lastTickAt)
  const timeInfo = formatLocalTime(nowMs)
  const sleepText = state.asleep ? '正在睡觉' : '醒着'
  const doingText = typeof state.doing === 'string' && state.doing.trim()
    ? `，正在${state.doing.trim()}`
    : ''
  const fatigueText = describeFatigue(state.fatigue)
  const energyText = describeEnergy(state.energy)
  const moodText = describeMood(state.P, state.A, state.D)

  const extra = []
  if (context && typeof context === 'object') {
    const bg = context.backgroundActivity
    const bgTitle = typeof bg?.title === 'string' ? bg.title.trim() : ''
    const bgExpiresAt = Number(bg?.expiresAt)
    if (bgTitle && (!Number.isFinite(bgExpiresAt) || nowMs < bgExpiresAt)) {
      extra.push(`后台正挂机「${bgTitle}」`)
    }
    const trendText = describeTrend(context.prevState, state)
    if (trendText) extra.push(trendText)
    const traceText = describeTraces(context.traces, nowMs)
    if (traceText) extra.push(traceText)
  }

  const tailText = extra.length > 0 ? `，${extra.join('，')}` : ''
  return `现在是 ${timeInfo.label}，${sleepText}${doingText}。${fatigueText}，${energyText}，${moodText}${tailText}。`
}
