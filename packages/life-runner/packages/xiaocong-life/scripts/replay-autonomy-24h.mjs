// 无消息 24 小时 fake clock 压缩回放（S4+S5 自主循环验证）。
// 全程使用外部 fake clock，无外部对话输入，验证作息（强睡/唤醒）、空动作与日记/念头/兴趣演化，
// 自动断言全部关键不变量并打印 AUTONOMY_REPLAY_PASS。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { formatLocalTime } from '../lib/clock-text.mjs'
import { readActivity, readInterests, readRecentActions } from '../lib/autonomy.mjs'
import { LifeRunner } from '../lib/runner.mjs'
import { describeThought, readThoughts } from '../lib/thoughts.mjs'

const START_MS = Date.parse('2026-12-02T00:00:00.000Z') // 08:00 UTC+8
const MINUTE = 60_000
const STEP_MS = 15 * MINUTE
const TOTAL_STEPS = (24 * 60) / 15 // 96 步 = 24 小时

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xc-autonomy-replay-'))
const stateDir = path.join(root, 'state')
const logDir = path.join(root, 'logs')
fs.mkdirSync(stateDir, { recursive: true })
fs.mkdirSync(logDir, { recursive: true })

let fakeNow = START_MS
let decisionCount = 0

// 确定性策略脚本（零 Math.random()）：模拟一天中会选择发呆、写日记、许愿、整理念头
const scriptedDecisions = [
  '{"action":"journal","title":"早起整理书桌","note":"把昨天散落的贴纸收进铁盒里","durationMin":30,"expectation":"桌面清爽了心情也会轻快"}',
  '{"action":"nothing"}',
  '{"action":"wish","title":"想吃热乎的烤红薯","note":"冬天下午要是能捧着烤红薯就好了","wantsToSpeak":true}',
  '{"action":"nothing","reason":"午后有点犯懒，想安静待着"}',
  '{"action":"journal","title":"听轻音乐发呆","note":"窗外有点起风了","durationMin":20,"expectation":"能松弛下来"}',
  '{"action":"reflect_thought","note":"想起明天还要早起"}',
  '{"action":"nothing"}',
]

const runner = new LifeRunner({
  stateDir,
  logDir,
  port: 0,
  clock: () => fakeNow,
  autonomyEnabled: true,
  decisionIntervalMs: 90 * MINUTE,
  decider: (_prompt, ctx) => {
    const { hour } = formatLocalTime(ctx.now)
    if (hour >= 23 || hour < 5) {
      decisionCount += 1
      return '{"action":"sleep","title":"夜深了去睡觉","durationMin":420}'
    }
    const out = scriptedDecisions[decisionCount % scriptedDecisions.length]
    decisionCount += 1
    return out
  },
})

try {
  await runner.start()

  let sawSleep = false
  let sawWake = false
  let maxFatigue = 0
  let wasAsleep = false

  for (let i = 1; i <= TOTAL_STEPS; i += 1) {
    fakeNow = START_MS + i * STEP_MS
    const tickRes = await runner.tick(fakeNow)
    const s = tickRes.state
    if (s.fatigue > maxFatigue) maxFatigue = s.fatigue
    if (s.asleep) {
      sawSleep = true
      wasAsleep = true
    } else if (wasAsleep && !s.asleep) {
      sawWake = true
      wasAsleep = false
    }
    assert.ok(s.P >= -1 && s.P <= 1, 'P 越界')
    assert.ok(s.fatigue >= 0 && s.fatigue <= 1, 'fatigue 越界')
    assert.ok(s.energy >= 0 && s.energy <= 1, 'energy 越界')
  }

  const finalActivity = readActivity(stateDir)
  const thoughts = readThoughts(stateDir)
  const interests = readInterests(stateDir)
  const actions = readRecentActions(logDir, 100)

  assert.ok(sawSleep, '24h 无消息回放中应触发入睡')
  assert.ok(sawWake, '24h 无消息回放中应触发睡醒')
  assert.ok(maxFatigue >= 0.70, `应累计足够疲惫，maxFatigue=${maxFatigue}`)
  assert.ok(actions.some((a) => a.kind === 'empty_action'), '应包含 nothing 空动作记录')
  assert.ok(thoughts.active.length > 0, '应沉淀活跃念头')
  assert.ok(Object.keys(interests.scores).length > 0, '应积累兴趣分')

  // 验证念头在 24h 结束时的时间渲染
  const renderedThoughts = thoughts.active.map((t) => describeThought(t, fakeNow))
  assert.ok(renderedThoughts.every((t) => typeof t.text === 'string' && t.text.length > 0))

  console.log(
    JSON.stringify({
      steps: TOTAL_STEPS,
      decisionsCalled: decisionCount,
      actionLogCount: actions.length,
      activeThoughts: thoughts.active.length,
      interestKeys: Object.keys(interests.scores),
      finalActivityStatus: finalActivity.status,
      sawSleep,
      sawWake,
    }),
  )
  console.log('AUTONOMY_REPLAY_PASS')
} finally {
  await runner.stop()
  fs.rmSync(root, { recursive: true, force: true })
}
