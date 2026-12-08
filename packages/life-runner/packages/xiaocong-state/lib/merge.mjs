// 状态合成：merge(anchor, events, now) —— 纯函数，唯一合并者（D10 / 总纲 §6）。
//
// 判据：
//   总纲 §6「状态(now) = 合成(锚点状态, 事件序列, now)；时间与事件各走各的路，
//            由一个唯一的合并者按时间戳依次合并」
//   实现决策 D10「合并者按时间戳全序折叠：s=evolve(s,ev.t); s=inject(s,ev)，
//            最后 s=evolve(s,now)；不能把时间变化值与事件冲量相加」
//   实现决策 D2「停机后解析解一次算到 now」
//
// 为什么必须串行折叠：指数回落不可交换。
//   先被骂、再睡 8 小时 → 那口气已经落回去了；
//   先睡 8 小时、再被骂 → 那口气还在。
//   把「时间变化值」和「事件冲量」相加会把这两者算成同一个结果，直接违背 D10。

import { MAX_TICK_MS, assertTime, normalizeAnchor, normalizeState } from './model.mjs'
import { evolve } from './evolve.mjs'
import { inject } from './inject.mjs'

const eventSeq = (event, fallback) => {
  const n = Number(event && event.seq)
  return Number.isFinite(n) ? Math.floor(n) : fallback
}

/**
 * 合并。
 *
 * @param {object} anchorInput 锚点 {at, seq, state}（也接受裸状态对象）
 * @param {Array<object>} events 事件数组（每条至少有 at、type、seq；乱序没关系）
 * @param {number} now 合并到的真实毫秒时刻（由调用方给，绝不读钟）
 * @returns {{state:object, warnings:Array, applied:number, deferred:Array, mergedSeq:number, seqBehind:number}}
 *          seqBehind = seq 已合并过、但时间戳在锚点之后（晚到/序号复用）的事件条数，
 *          同时记一条 EVENT_SEQ_BEHIND 告警（M1：不静默丢弃）。
 */
export function merge(anchorInput, events = [], now, options = {}) {
  const anchor = normalizeAnchor(anchorInput)
  if (!anchor) {
    throw new TypeError('merge 需要一个锚点：{at, seq, state} 或一个状态对象')
  }
  const nowMs = assertTime(now, 'now')
  const warnings = []
  const deferred = []

  if (nowMs < anchor.at) {
    // 时钟倒流：连锚点时刻都还没到，不能倒着算。按 0 处理并告警。
    warnings.push({
      code: 'CLOCK_BACKWARDS',
      message: '合并目标 now 早于锚点时刻，按 0 处理，不倒退计算',
      anchorAt: anchor.at,
      now: nowMs,
      skewMs: anchor.at - nowMs,
    })
    return {
      state: normalizeState(anchor.state),
      warnings,
      applied: 0,
      deferred: Array.isArray(events) ? events.slice() : [],
      mergedSeq: anchor.seq,
      seqBehind: 0,
    }
  }

  // 归一化事件（不改传入数组/对象），并给缺 seq 的补一个位置号（store 会写 seq）。
  const list = Array.isArray(events) ? events : []
  const candidates = list
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => {
      if (!event || typeof event !== 'object') {
        warnings.push({ code: 'BAD_EVENT', message: '事件不是对象，已跳过', index })
        return false
      }
      return Number.isFinite(Number(event.at))
    })
  const withSeq = candidates.map(({ event, index }) => ({
    event,
    index,
    seq: eventSeq(event, anchor.seq + index + 1),
    at: Number(event.at),
  }))

  // 只合并"锚点之后、且已经发生"的事件；按时间戳全序（同一时刻按 seq）。
  // M1（S1a 补丁）：seq 已合并过、但时间戳在锚点之后的事件 = 晚到/序号复用。
  // 不能静默丢——记 EVENT_SEQ_BEHIND 并计数（最终由 materialize 落 warnings.jsonl）。
  const behind = withSeq.filter((item) => item.seq <= anchor.seq && item.at > anchor.at)
  if (behind.length > 0) {
    warnings.push({
      code: 'EVENT_SEQ_BEHIND',
      message: '事件序号不高于已合并序号、但时间戳在锚点之后（晚到/序号复用），未重复应用；请检查写者是否复用了 seq',
      count: behind.length,
      seqs: behind.map((item) => item.seq).slice(0, 20),
      anchorSeq: anchor.seq,
      anchorAt: anchor.at,
    })
  }

  const pending = withSeq
    .filter((item) => item.seq > anchor.seq)
    .sort((a, b) => a.at - b.at || a.seq - b.seq || a.index - b.index)

  if (options.lateEventPolicy && options.lateEventPolicy !== 'inject-at-cursor') {
    warnings.push({ code: 'BAD_OPTION', message: `不支持的 lateEventPolicy: ${options.lateEventPolicy}` })
  }

  let state = normalizeState(anchor.state)
  let applied = 0

  for (const item of pending) {
    if (item.at > nowMs) break // 排序后剩下的也都在未来，留给下一次合并
    if (item.at < state.lastTickAt) {
      // 事件时间早于当前游标（并发生产者乱序落盘/锚点之后补写）。
      // 不能倒着演化，只能把冲量注入在游标处——宁可顺序近似，也不丢事件。
      warnings.push({
        code: 'EVENT_BEFORE_CURSOR',
        message: '事件时间早于当前游标，已按游标时刻注入（不倒退演化）',
        seq: item.seq,
        eventAt: item.at,
        cursor: state.lastTickAt,
      })
    } else {
      const gap = item.at - state.lastTickAt
      const stepped = evolve(state, item.at, { align: gap > MAX_TICK_MS })
      warnings.push(...stepped.warnings)
      state = stepped.state
    }

    const injected = inject(state, item.event)
    warnings.push(...injected.warnings)
    state = injected.state
    state = { ...state, mergedSeq: Math.max(state.mergedSeq, item.seq) }
    applied += 1
  }

  // 未来事件不提前合并：留给下一次（快照的已合并序号不会越过它们）。
  for (const item of pending) {
    if (item.at > nowMs) deferred.push(item.event)
  }

  const gapToNow = nowMs - state.lastTickAt
  const tail = evolve(state, nowMs, { align: gapToNow > MAX_TICK_MS })
  warnings.push(...tail.warnings)
  state = tail.state

  return {
    state: normalizeState(state),
    warnings,
    applied,
    deferred,
    mergedSeq: state.mergedSeq,
    seqBehind: behind.length,
  }
}

/**
 * 崩溃恢复 = 读快照（锚点）→ 重放其后事件 → 对齐到 now。
 * 纯粹是 merge 的命名包装，单独存在是因为"恢复"是要被验收的动作（D10）。
 */
export function recover(snapshot, events = [], now) {
  const anchor = snapshot && snapshot.anchor ? normalizeAnchor(snapshot.anchor) : normalizeAnchor(snapshot)
  const merged = merge(anchor, events, now)
  return {
    ...merged,
    replayed: merged.applied,
    anchor: { at: anchor.at, seq: anchor.seq },
  }
}
