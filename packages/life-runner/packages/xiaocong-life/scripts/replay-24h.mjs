// 24 小时 fake clock 压缩回放脚本：
// 覆盖清醒演化、事件冲击加密心跳、平静回落、睡眠 8h 慢频、醒来、模拟停机 6h 重启对齐。
// 运行：node scripts/replay-24h.mjs

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { HOUR_MS, createInitialState, merge, snapshotOf } from '../../xiaocong-state/index.js'
import {
  LifeRunner,
  MAX_INTERVAL_DELTA_MS,
  MAX_INTERVAL_MS,
  MIN_INTERVAL_MS,
  SLEEP_INTERVAL_MS,
  formatLocalTime,
  renderStateSummary,
} from '../index.js'

const START = Date.parse('2026-12-02T07:00:00+08:00')
const MINUTE_MS = 60_000

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xc-life-replay-'))
const stateDir = path.join(tmpRoot, 'state')
const logDir = path.join(tmpRoot, 'logs')

let fakeNow = START
const runner = new LifeRunner({
  stateDir,
  logDir,
  port: 0,
  clock: () => fakeNow,
})

const timeline = []
const hourlyRows = []

function recordHourlyIfNeeded(res) {
  const relHour = Math.round((fakeNow - START) / HOUR_MS)
  const existing = hourlyRows.find((r) => r.relHour === relHour)
  if (!existing && Math.abs((fakeNow - START) - relHour * HOUR_MS) <= 15 * MINUTE_MS) {
    hourlyRows.push({
      relHour,
      time: formatLocalTime(fakeNow).label,
      P: res.state.P,
      A: res.state.A,
      D: res.state.D,
      fatigue: res.state.fatigue,
      energy: res.state.energy,
      asleep: res.state.asleep,
      intervalMin: Math.round(res.nextIntervalMs / MINUTE_MS),
    })
  }
}

try {
  // 1. 07:00 首拍冷启动（醒着）
  let res = await runner.tick(fakeNow)
  timeline.push({ at: fakeNow, intervalMs: res.nextIntervalMs, phase: 'wake-start' })
  recordHourlyIfNeeded(res)

  // 2. 07:00 -> 10:00 清醒平静演化（按动态间隔推进）
  while (fakeNow < START + 3 * HOUR_MS) {
    fakeNow = Math.min(fakeNow + res.nextIntervalMs, START + 3 * HOUR_MS)
    res = await runner.tick(fakeNow)
    timeline.push({ at: fakeNow, intervalMs: res.nextIntervalMs, phase: 'morning-calm' })
    recordHourlyIfNeeded(res)
  }

  // 3. 10:00 -> 11:30 连续事件冲击，触发加密心跳
  const shockIntervals = []
  for (let i = 0; i < 6; i += 1) {
    fakeNow += 10 * MINUTE_MS
    res = await runner.ingestEvents(
      {
        type: i % 2 === 0 ? 'interrupted' : 'action_failure',
        goalEffect: -0.9,
        intensity: 1.0,
        doing: '排查异常',
      },
      fakeNow,
    )
    shockIntervals.push(res.nextIntervalMs)
    timeline.push({ at: fakeNow, intervalMs: res.nextIntervalMs, phase: 'shock' })
    recordHourlyIfNeeded(res)
  }

  // 4. 11:30 -> 15:00 平静回落
  const calmRecoveryIntervals = []
  while (fakeNow < START + 8 * HOUR_MS) {
    fakeNow = Math.min(fakeNow + res.nextIntervalMs, START + 8 * HOUR_MS)
    res = await runner.tick(fakeNow)
    calmRecoveryIntervals.push(res.nextIntervalMs)
    timeline.push({ at: fakeNow, intervalMs: res.nextIntervalMs, phase: 'calm-recovery' })
    recordHourlyIfNeeded(res)
  }

  // 5. 15:00 -> 23:00 正常白天演化到睡前
  while (fakeNow < START + 16 * HOUR_MS) {
    fakeNow = Math.min(fakeNow + res.nextIntervalMs, START + 16 * HOUR_MS)
    res = await runner.tick(fakeNow)
    timeline.push({ at: fakeNow, intervalMs: res.nextIntervalMs, phase: 'afternoon' })
    recordHourlyIfNeeded(res)
  }

  // 6. 23:00 入睡 -> 睡 8 小时到次日 07:00
  res = await runner.ingestEvents({ type: 'sleep_start', doing: '睡觉' }, fakeNow)
  const sleepStartState = res.state
  const sleepIntervals = []
  while (fakeNow < START + 24 * HOUR_MS) {
    fakeNow = Math.min(fakeNow + res.nextIntervalMs, START + 24 * HOUR_MS)
    res = await runner.tick(fakeNow)
    sleepIntervals.push(res.nextIntervalMs)
    timeline.push({ at: fakeNow, intervalMs: res.nextIntervalMs, phase: 'sleep-8h' })
    recordHourlyIfNeeded(res)
  }
  const sleepEndState = res.state

  // 7. 次日 07:00 醒来
  res = await runner.ingestEvents({ type: 'wake', doing: '起床' }, fakeNow)
  timeline.push({ at: fakeNow, intervalMs: res.nextIntervalMs, phase: 'wake-again' })

  // 8. 模拟停机 6 小时重启对齐（直接跳到 +30h）
  const beforeDowntimeState = res.state
  fakeNow += 6 * HOUR_MS
  const restartRunner = new LifeRunner({
    stateDir,
    logDir,
    port: 0,
    clock: () => fakeNow,
  })
  const afterDowntimeRes = await restartRunner.tick(fakeNow)

  // 对比直接用纯内核 merge 对齐 6h 的结果，应完全一致
  const expectedMerged = merge(snapshotOf(beforeDowntimeState), [], fakeNow)

  // --- 自动断言 ---
  const minShock = Math.min(...shockIntervals)
  const maxRecovery = Math.max(...calmRecoveryIntervals)
  const finalSleepInterval = sleepIntervals[sleepIntervals.length - 1]

  for (const item of timeline) {
    assert.ok(
      item.intervalMs >= MIN_INTERVAL_MS && item.intervalMs <= MAX_INTERVAL_MS,
      `间隔越界: ${item.intervalMs}`,
    )
  }
  for (let i = 1; i < timeline.length; i += 1) {
    const diff = Math.abs(timeline[i].intervalMs - timeline[i - 1].intervalMs)
    assert.ok(
      diff <= MAX_INTERVAL_DELTA_MS,
      `间隔单次跳变超限: prev=${timeline[i - 1].intervalMs} curr=${timeline[i].intervalMs}`,
    )
  }

  assert.ok(minShock < 20 * MINUTE_MS, `事件冲击应加密心跳，实际最小间隔=${minShock / MINUTE_MS}min`)
  assert.ok(maxRecovery >= 25 * MINUTE_MS, `平静后应回落，实际最大恢复间隔=${maxRecovery / MINUTE_MS}min`)
  assert.equal(finalSleepInterval, SLEEP_INTERVAL_MS, '睡眠期应稳定在 30min 慢频')
  assert.ok(sleepEndState.energy > sleepStartState.energy, '睡眠 8h 精力应恢复')
  assert.ok(sleepEndState.fatigue < sleepStartState.fatigue, '睡眠 8h 疲劳应下降')

  for (const k of ['P', 'A', 'D', 'fatigue', 'energy']) {
    assert.ok(Number.isFinite(afterDowntimeRes.state[k]), `${k} 必须为有限数`)
    assert.ok(
      Math.abs(afterDowntimeRes.state[k] - expectedMerged.state[k]) < 1e-12,
      `停机 6h 重启对齐 ${k} 应与纯内核一致`,
    )
  }
  assert.ok(afterDowntimeRes.state.P >= -1 && afterDowntimeRes.state.P <= 1)
  assert.ok(afterDowntimeRes.state.energy >= 0 && afterDowntimeRes.state.energy <= 1)

  // 打印小时曲线表与摘要
  console.log('=== 24h Replay Hourly Curve ===')
  console.log(['时刻', 'P', 'A', 'D', '疲劳', '精力', '睡着', '心跳(min)'].join('\t'))
  for (const row of hourlyRows) {
    console.log(
      [
        row.time,
        row.P.toFixed(3),
        row.A.toFixed(3),
        row.D.toFixed(3),
        row.fatigue.toFixed(3),
        row.energy.toFixed(3),
        row.asleep ? '是' : '否',
        String(row.intervalMin),
      ].join('\t'),
    )
  }
  console.log('=== Replay Summary ===')
  console.log(`minShockInterval=${(minShock / MINUTE_MS).toFixed(1)}min`)
  console.log(`maxRecoveryInterval=${(maxRecovery / MINUTE_MS).toFixed(1)}min`)
  console.log(`sleepFinalInterval=${(finalSleepInterval / MINUTE_MS).toFixed(1)}min`)
  console.log(`afterDowntimeSummary=${renderStateSummary(afterDowntimeRes.state, fakeNow)}`)
  console.log('REPLAY_PASS')
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}
