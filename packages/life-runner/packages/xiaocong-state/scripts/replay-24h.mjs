// 最小回放示例：虚构的 24 小时时间戳序列，跑完状态层纯内核，输出每小时曲线摘要。
//
// 用途：
//   ① 证明"给一串假时钟时间戳，状态能从头算到尾"（D4 fake clock 回放的底子）；
//   ② 为 S1 后续验收（无消息 24 小时：状态在动、不跳变、重启接续）提供可直接跑的样例；
//   ③ 断言写死，输出可贴进报告。
//
// 运行：node scripts/replay-24h.mjs
// 本脚本只 import 本包 ../lib，不连 DSH、不连服务器、不读写生产目录。

import { pathToFileURL } from 'node:url'
import { HOUR_MS, TZ_OFFSET_MS, createInitialState, merge, snapshotOf } from '../index.js'

export const START = Date.parse('2026-11-30T00:00:00+08:00') // 固定基准时刻，不用 Date.now()

const at = (hours) => START + Math.round(hours * HOUR_MS)

export const EVENTS = [
  { seq: 1, at: at(7.0), type: 'wake', place: '服务器', doing: '刚醒', note: '闹钟' },
  { seq: 2, at: at(8.17), type: 'spoken_to', goalEffect: 0.7, intensity: 0.8, target: '主人' },
  { seq: 3, at: at(10.5), type: 'action_success', goalEffect: 0.8, intensity: 0.9, place: '书桌', doing: '写代码' },
  { seq: 4, at: at(13.67), type: 'interrupted', goalEffect: -0.7, intensity: 0.9, place: '书桌', doing: '写代码' },
  { seq: 5, at: at(16.08), type: 'action_failure', goalEffect: -0.6, intensity: 0.8, place: '书桌', doing: '修 bug' },
  { seq: 6, at: at(19.33), type: 'spoken_to', goalEffect: 0.9, intensity: 0.7, target: '主人' },
  { seq: 7, at: at(23.17), type: 'sleep_start', place: '服务器', doing: '睡觉' },
]

export const INITIAL = {
  P: -0.05,
  A: 0.2,
  D: 0.45,
  fatigue: 0.55,
  energy: 0.45,
  place: '服务器',
  doing: '睡觉',
  asleep: true,
}

const inBounds = (row) =>
  row.P >= -1 &&
  row.P <= 1 &&
  [row.A, row.D, row.fatigue, row.energy].every((v) => v >= 0 && v <= 1) &&
  [row.P, row.A, row.D, row.fatigue, row.energy].every(Number.isFinite)

/** 跑 24 小时：每整点算一次，返回锚点、事件、末态、逐小时曲线与断言结果。 */
export function runReplay() {
  const anchor = snapshotOf(createInitialState(START, INITIAL))
  const end = at(24)
  const final = merge(anchor, EVENTS, end)

  const rows = []
  for (let h = 0; h <= 24; h += 1) {
    const t = at(h)
    const merged = merge(anchor, EVENTS, t)
    const s = merged.state
    rows.push({
      hour: h,
      at: t,
      P: s.P,
      A: s.A,
      D: s.D,
      fatigue: s.fatigue,
      energy: s.energy,
      asleep: s.asleep,
      place: s.place,
      doing: s.doing,
      seq: s.mergedSeq,
    })
  }

  const checks = {
    bounds: rows.every(inBounds),
    deterministic: JSON.stringify(merge(anchor, EVENTS, end).state) === JSON.stringify(final.state),
    seqAdvanced: final.state.mergedSeq === EVENTS.length,
    // 13:40 被打断 → 14:00 的愉悦低于 13:00
    interruptedDropsP: rows[14].P < rows[13].P,
    // 睡了一夜 → 07:00 精力高于 00:00
    sleepRestoresEnergy: rows[7].energy > rows[0].energy,
    // 到 23:00 已经醒了一天 → 疲劳高于 08:00
    dayWeariness: rows[23].fatigue > rows[8].fatigue,
    // 全程不越界、无 NaN
    noNaN: rows.every((row) => Number.isFinite(row.P) && Number.isFinite(row.energy)),
  }

  return { anchor, events: EVENTS, final, rows, checks }
}

const fmt = (x, digits = 3) => (Number.isFinite(x) ? x.toFixed(digits) : String(x))

/** 把逐小时曲线排成表（报告/日志可直接用）。 */
export function formatTable(rows) {
  const head = ['时刻', 'P', 'A', 'D', '疲劳', '精力', '睡着', '处境'].join('\t')
  const lines = [head]
  for (const row of rows) {
    const hh = String(row.hour % 24).padStart(2, '0')
    lines.push(
      [
        `${hh}:00`,
        fmt(row.P),
        fmt(row.A),
        fmt(row.D),
        fmt(row.fatigue),
        fmt(row.energy),
        row.asleep ? '是' : '否',
        `${row.place || '-'} / ${row.doing || '-'}`,
      ].join('\t'),
    )
  }
  return lines.join('\n')
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
if (isMain) {
  const { final, rows, checks } = runReplay()
  // L2：打印层口径统一 —— 同一行里同时给"本地（UTC+8）"和 UTC，不再只给 ISO 却标"本地"。
  const localWall = new Date(START + TZ_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ')
  console.log('=== xiaocong-state · 24h 回放（虚构时间戳，纯内核，无 IO）===')
  console.log(`起始锚点：本地 ${localWall}（UTC+8）= ${new Date(START).toISOString()} UTC`)
  console.log(`事件 ${EVENTS.length} 条；末态 mergedSeq=${final.state.mergedSeq}`)
  console.log('下表「时刻」均为本地时间（UTC+8）。')
  console.log('')
  console.log(formatTable(rows))
  console.log('')
  console.log('--- 末态 ---')
  const s = final.state
  console.log(
    `P=${fmt(s.P)} A=${fmt(s.A)} D=${fmt(s.D)} fatigue=${fmt(s.fatigue)} energy=${fmt(s.energy)} asleep=${s.asleep} place=${s.place} doing=${s.doing}`,
  )
  console.log('')
  console.log('--- 断言 ---')
  for (const [name, ok] of Object.entries(checks)) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  const failed = Object.values(checks).filter((ok) => !ok)
  if (failed.length > 0) {
    console.error(`回放断言失败 ${failed.length} 条`)
    process.exit(1)
  }
  console.log('全部断言 PASS')
}
