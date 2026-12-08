import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { commit, materialize } from '../../xiaocong-state/index.js'
import {
  AutonomyEngine,
  buildAutonomyPrompt,
  computeDecisionIntervalMs,
  parseAndValidateDecision,
  readActivity,
  readInterests,
  readRecentActions,
} from '../lib/autonomy.mjs'
import { createDshDecider, mintDshCookie, readDshSecret } from '../lib/dsh-decider.mjs'
import { LifeRunner } from '../lib/runner.mjs'
import {
  MAX_ACTIVE_THOUGHTS,
  addThought,
  createEmptyThoughtStore,
  deferThought,
  describeThought,
  evaluateThoughtDecay,
  readThoughts,
  resolveThought,
  writeThoughts,
} from '../lib/thoughts.mjs'

const BASE_NOW = Date.parse('2026-12-02T01:00:00.000Z') // 09:00 UTC+8
const MINUTE = 60_000
const HOUR = 3_600_000

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function makeTempDirs(prefix = 'xc-s4s5-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const stateDir = path.join(root, 'state')
  const logDir = path.join(root, 'logs')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.mkdirSync(logDir, { recursive: true })
  return {
    root,
    stateDir,
    logDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  }
}

async function httpJson(url, options = {}) {
  const res = await fetch(url, options)
  const text = await res.text()
  return { status: res.status, body: JSON.parse(text) }
}

test('T01 describeThought 同一念头在不同时刻措辞必然不同，覆盖三段形态且区分 wantsToSpeak', () => {
  const thSilent = {
    id: 'th_1',
    content: '把书桌上的旧笔记理一理',
    bornAt: BASE_NOW,
    lastSeenAt: BASE_NOW,
    deferredCount: 0,
    wantsToSpeak: false,
    strength: 0.7,
    status: 'active',
  }
  const thSpeak = { ...thSilent, id: 'th_2', wantsToSpeak: true }

  const d5m = describeThought(thSilent, BASE_NOW + 5 * MINUTE)
  const d25m = describeThought(thSilent, BASE_NOW + 25 * MINUTE)
  const d2h = describeThought(thSilent, BASE_NOW + 2 * HOUR)
  const d8h = describeThought(thSilent, BASE_NOW + 8 * HOUR)
  const d26h = describeThought(thSilent, BASE_NOW + 26 * HOUR)

  assert.equal(d5m.phase, 'fresh')
  assert.equal(d25m.phase, 'fresh')
  assert.equal(d2h.phase, 'pending')
  assert.equal(d8h.phase, 'heavy')
  assert.equal(d26h.phase, 'heavy')

  const texts = new Set([d5m.text, d25m.text, d2h.text, d8h.text, d26h.text])
  assert.equal(texts.size, 5, '同一念头在不同时刻措辞必须各不相同')

  const speakDesc = describeThought(thSpeak, BASE_NOW + 5 * MINUTE)
  assert.notEqual(d5m.text, speakDesc.text)
  assert.ok(speakDesc.text.includes('想找机会说出来'))
  assert.ok(d5m.text.includes('只自己心里惦记着'))
})

test('T02 念头严禁 TTL 自动作废：经过 72 小时未闭合念头仍保留在 active 中', () => {
  const store = createEmptyThoughtStore()
  addThought(store, { id: 'th_old', content: '想去楼下买热豆浆', now: BASE_NOW })
  const after72h = describeThought(store.active[0], BASE_NOW + 72 * HOUR)
  assert.equal(store.active.length, 1)
  assert.equal(after72h.phase, 'heavy')
})

test('T03 闭合路径① resolveThought 解决闭合移入 closed 并留记录', () => {
  const store = createEmptyThoughtStore()
  addThought(store, { id: 'th_res', content: '给盆栽浇水', now: BASE_NOW })
  const closed = resolveThought(store, 'th_res', BASE_NOW + HOUR, '已经浇好了')
  assert.ok(closed)
  assert.equal(store.active.length, 0)
  assert.equal(store.closed.length, 1)
  assert.equal(store.closed[0].closeReason, 'resolved')
  assert.equal(store.closed[0].closeNote, '已经浇好了')
  assert.equal(store.closed[0].closedAt, BASE_NOW + HOUR)
})

test('T04 闭合路径② evaluateThoughtDecay 评价驱动降强，低于阈值沉入 closed', () => {
  const store = createEmptyThoughtStore()
  addThought(store, { id: 'th_dec', content: '纠结一件控制不了的小事', now: BASE_NOW, strength: 0.55 })

  const step1 = evaluateThoughtDecay(store, 'th_dec', { hopeless: true }, BASE_NOW + HOUR)
  assert.equal(step1.closed, false)
  assert.equal(store.active.length, 1)

  const step2 = evaluateThoughtDecay(
    store,
    'th_dec',
    { hopeless: true, uncontrollable: true },
    BASE_NOW + 2 * HOUR,
  )
  assert.equal(step2.closed, true)
  assert.equal(store.active.length, 0)
  assert.equal(store.closed.length, 1)
  assert.equal(store.closed[0].closeReason, 'decayed_by_evaluation')
})

test('T05 闭合路径③ 活跃超 MAX_ACTIVE_THOUGHTS(5) 时最弱项沉入 closed (capacity_evicted)', () => {
  const store = createEmptyThoughtStore()
  const strengths = [0.6, 0.35, 0.8, 0.7, 0.9]
  for (let i = 0; i < MAX_ACTIVE_THOUGHTS; i += 1) {
    addThought(store, {
      id: `th_${i}`,
      content: `念头${i}`,
      now: BASE_NOW + i * MINUTE,
      strength: strengths[i],
    })
  }
  assert.equal(store.active.length, MAX_ACTIVE_THOUGHTS)

  const res = addThought(store, {
    id: 'th_new',
    content: '新来的重要念头',
    now: BASE_NOW + 10 * MINUTE,
    strength: 0.75,
  })
  assert.equal(store.active.length, MAX_ACTIVE_THOUGHTS)
  assert.equal(res.evicted.length, 1)
  assert.equal(res.evicted[0].id, 'th_1')
  assert.equal(store.closed[0].closeReason, 'capacity_evicted')
})

test('T06 thoughts 原子持久化与 deferThought 累加推迟次数', () => {
  const { stateDir, cleanup } = makeTempDirs()
  try {
    const store = createEmptyThoughtStore()
    addThought(store, { id: 'th_def', content: '写一封长信', now: BASE_NOW })
    deferThought(store, 'th_def', BASE_NOW + 30 * MINUTE)
    writeThoughts(stateDir, store)

    const loaded = readThoughts(stateDir)
    assert.equal(loaded.active.length, 1)
    assert.equal(loaded.active[0].deferredCount, 1)
    const desc = describeThought(loaded.active[0], BASE_NOW + 31 * MINUTE)
    assert.equal(desc.phase, 'pending')
  } finally {
    cleanup()
  }
})

test('T07 T0 欠睡眠强制入睡（fatigue >= 0.90）：0.89 不强睡，>=0.90 直接进入 sleeping 且不叫模型', async () => {
  const { stateDir, logDir, cleanup } = makeTempDirs()
  try {
    let modelCalls = 0
    const engine = new AutonomyEngine({
      stateDir,
      logDir,
      decider: () => {
        modelCalls += 1
        return { action: 'nothing' }
      },
    })
    commit(stateDir, { events: [{ type: 'tick', at: BASE_NOW }], now: BASE_NOW })
    const mat = materialize(stateDir, BASE_NOW + 18 * HOUR)

    // 0.89 不触发强睡（会正常叫模型）
    const belowRes = await engine.step({ state: { ...mat.state, fatigue: 0.89 }, now: BASE_NOW + 18 * HOUR })
    assert.notEqual(belowRes.reason, 'forced_sleep')
    assert.equal(modelCalls, 1)

    // >= 0.90 触发强睡且不叫模型
    const late = BASE_NOW + 19 * HOUR
    const stepRes = await engine.step({ state: { ...mat.state, fatigue: 0.91 }, now: late })
    assert.equal(modelCalls, 1, '欠睡眠强制入睡绝不能叫模型')
    assert.equal(stepRes.reason, 'forced_sleep')
    assert.equal(stepRes.state.asleep, true)
    assert.equal(stepRes.activity.status, 'sleeping')
    const sleepHours = (stepRes.activity.wakeAlarmAt - late) / HOUR
    assert.ok(sleepHours >= 6 && sleepHours <= 8, `醒点应在 6-8h，实际 ${sleepHours}h`)
  } finally {
    cleanup()
  }
})

test('T08 T0 睡眠到点自动唤醒：now >= wakeAlarmAt 时生成 wake 回到 idle', async () => {
  const { stateDir, logDir, cleanup } = makeTempDirs()
  try {
    const engine = new AutonomyEngine({
      stateDir,
      logDir,
      decider: () => ({ action: 'nothing' }),
    })
    commit(stateDir, { events: [{ type: 'sleep_start', at: BASE_NOW }], now: BASE_NOW })
    const mat0 = materialize(stateDir, BASE_NOW)
    // 先让引擎记录 sleeping 与 wakeAlarmAt
    await engine.step({ state: mat0.state, now: BASE_NOW })
    const act = readActivity(stateDir)
    assert.equal(act.status, 'sleeping')

    const wakeAt = act.wakeAlarmAt + MINUTE
    const matWake = materialize(stateDir, wakeAt)
    const stepWake = await engine.step({ state: matWake.state, now: wakeAt })
    assert.equal(stepWake.state.asleep, false)
    assert.equal(stepWake.activity.status, 'idle')
  } finally {
    cleanup()
  }
})

test('T09 T0 决策权互斥：busy / sleeping / 外部对话冷却期内绝不叫模型', async () => {
  const { stateDir, logDir, cleanup } = makeTempDirs()
  try {
    let modelCalls = 0
    const engine = new AutonomyEngine({
      stateDir,
      logDir,
      externalCooldownMs: 5 * MINUTE,
      decider: () => {
        modelCalls += 1
        return { action: 'journal', title: '画画', durationMin: 30 }
      },
    })
    commit(stateDir, { events: [{ type: 'action_success', at: BASE_NOW }], now: BASE_NOW })
    const mat0 = materialize(stateDir, BASE_NOW)

    // 1) 外部事件冷却中（2 分钟前刚说过话）
    engine.recordExternalEvent(BASE_NOW)
    const rCool = await engine.step({ state: mat0.state, now: BASE_NOW + 2 * MINUTE })
    assert.equal(rCool.reason, 'external_cooldown')
    assert.equal(modelCalls, 0)

    // 2) 冷却过后触发一次进入 busy (30min)
    const tBusy = BASE_NOW + 10 * MINUTE
    const matBusy = materialize(stateDir, tBusy)
    await engine.step({ state: matBusy.state, now: tBusy })
    assert.equal(modelCalls, 1)
    assert.equal(readActivity(stateDir).status, 'busy')

    // 3) busy 未到期绝不叫模型
    const rBusy = await engine.step({
      state: materialize(stateDir, tBusy + 10 * MINUTE).state,
      now: tBusy + 10 * MINUTE,
    })
    assert.equal(rBusy.reason, 'busy')
    assert.equal(modelCalls, 1)

    // 4) sleeping 未到醒点绝不叫模型（先推进 10 小时让 fatigue > 0.25 再入睡，避免立刻因 restedEnough 醒来）
    const tSleep = tBusy + 10 * HOUR
    materialize(stateDir, tSleep)
    commit(stateDir, { events: [{ type: 'sleep_start', at: tSleep }], now: tSleep })
    const matSleep = materialize(stateDir, tSleep + 5 * MINUTE)
    const rSleep = await engine.step({ state: matSleep.state, now: tSleep + 5 * MINUTE })
    assert.equal(rSleep.reason, 'sleeping')
    assert.equal(modelCalls, 1)
  } finally {
    cleanup()
  }
})

test('T10 T1 备料纯中文输出：含时间戳、星期几、念头渲染与空动作提示，零 PAD/数值/黑话泄露', () => {
  const prompt = buildAutonomyPrompt({
    state: { P: 0.25, A: 0.4, D: 0.6, fatigue: 0.35, energy: 0.7, asleep: false, lastTickAt: BASE_NOW },
    now: BASE_NOW,
    thoughts: [{ id: 'th_a', content: '整理书架', bornAt: BASE_NOW - 2 * HOUR, deferredCount: 1, wantsToSpeak: false }],
    interests: { scores: { 看闲书: { score: 0.8, count: 2 } } },
  })
  assert.ok(prompt.includes('星期三'))
  assert.ok(prompt.includes('什么都不做是一等合法选择') || prompt.includes('完全正常的一等合法选择'))
  assert.ok(!/\b(PAD|fatigue|energy|goalEffect|control|intensity|T0|T1|T2)\b/i.test(prompt))
  assert.ok(!/0\.25|0\.35|0\.7/.test(prompt))
})

test('T11 T2 容错解析：nothing 不写 reason 合法；坏 JSON / 非法动作 / 超时一律当 nothing + 记告警', async () => {
  const okEmpty = parseAndValidateDecision('{"action":"nothing"}')
  assert.equal(okEmpty.ok, true)
  assert.equal(okEmpty.decision.action, 'nothing')
  assert.equal(okEmpty.warning, null)

  const badJson = parseAndValidateDecision('随便回了一句不是JSON的话')
  assert.equal(badJson.ok, false)
  assert.equal(badJson.decision.action, 'nothing')
  assert.equal(badJson.warning, 'decision_parse_failed')

  const badAction = parseAndValidateDecision('{"action":"hack_world"}')
  assert.equal(badAction.ok, false)
  assert.equal(badAction.decision.action, 'nothing')

  const { stateDir, logDir, cleanup } = makeTempDirs()
  try {
    const engine = new AutonomyEngine({
      stateDir,
      logDir,
      deciderTimeoutMs: 30,
      decider: () => new Promise((resolve) => setTimeout(() => resolve('{"action":"journal"}'), 200)),
    })
    const mat = materialize(stateDir, BASE_NOW)
    const res = await engine.step({ state: mat.state, now: BASE_NOW })
    assert.equal(res.reason, 'fallback_nothing')
    assert.equal(res.warning, 'decider_timeout')
    const logs = readRecentActions(logDir, 5)
    assert.equal(logs[0].kind, 'empty_action')
    assert.equal(logs[0].warning, 'decider_timeout')
  } finally {
    cleanup()
  }
})

test('T12 T3 硬限校验：durationMin 限幅（普通 10..180，睡眠 60..600）与文本截断', () => {
  const longTitle = '字'.repeat(120)
  const actClamp = parseAndValidateDecision(JSON.stringify({
    action: 'journal',
    title: longTitle,
    durationMin: 999,
  }))
  assert.equal(actClamp.ok, true)
  assert.equal(actClamp.decision.durationMin, 180)
  assert.equal(actClamp.decision.title.length, 80)

  const actLow = parseAndValidateDecision(JSON.stringify({
    action: 'journal',
    title: '短练',
    durationMin: 1,
  }))
  assert.equal(actLow.decision.durationMin, 10)

  const sleepClamp = parseAndValidateDecision(JSON.stringify({
    action: 'sleep',
    durationMin: 15,
  }))
  assert.equal(sleepClamp.decision.durationMin, 60)

  const sleepHigh = parseAndValidateDecision(JSON.stringify({
    action: 'sleep',
    durationMin: 1200,
  }))
  assert.equal(sleepHigh.decision.durationMin, 600)
})

test('T13 T4 执行回写：journal 结算更新 interests，wish 双写 journal+thoughts，reflect_thought 闭合念头', async () => {
  const { stateDir, logDir, cleanup } = makeTempDirs()
  try {
    let nextResp = '{"action":"wish","title":"想吃草莓大福","note":"楼下甜品店要是开门就好了","wantsToSpeak":true}'
    const engine = new AutonomyEngine({
      stateDir,
      logDir,
      decisionIntervalMs: 30 * MINUTE,
      decider: () => nextResp,
    })

    // 1) wish
    let t = BASE_NOW
    await engine.step({ state: materialize(stateDir, t).state, now: t })
    const thoughts1 = readThoughts(stateDir)
    assert.equal(thoughts1.active.length, 1)
    assert.equal(thoughts1.active[0].source, 'wish')
    assert.equal(thoughts1.active[0].wantsToSpeak, true)
    const wishId = thoughts1.active[0].id

    // 2) reflect_thought 解决闭合
    t += 40 * MINUTE
    nextResp = JSON.stringify({ action: 'reflect_thought', resolveThoughtId: wishId, note: '买到了' })
    await engine.step({ state: materialize(stateDir, t).state, now: t })
    const thoughts2 = readThoughts(stateDir)
    assert.equal(thoughts2.active.length, 0)
    assert.equal(thoughts2.closed.length, 1)

    // 3) journal 带 durationMin 并在到期后结算兴趣分
    t += 40 * MINUTE
    nextResp = JSON.stringify({ action: 'journal', title: '泡茶发呆', note: '安静喝了杯乌龙茶', durationMin: 20 })
    await engine.step({ state: materialize(stateDir, t).state, now: t })
    assert.equal(readActivity(stateDir).status, 'busy')

    t += 25 * MINUTE
    nextResp = '{"action":"nothing"}'
    await engine.step({ state: materialize(stateDir, t).state, now: t })
    const interests = readInterests(stateDir)
    assert.ok(interests.scores['泡茶发呆'], '活动结算后应更新兴趣分')
  } finally {
    cleanup()
  }
})

test('T14 T4 中途换事：busy 状态被 force 显式替换时，前件记 unfinished 转入 thoughts.json', async () => {
  const { stateDir, logDir, cleanup } = makeTempDirs()
  try {
    let reply = '{"action":"journal","title":"画水彩画","durationMin":60}'
    const engine = new AutonomyEngine({
      stateDir,
      logDir,
      decider: () => reply,
    })

    await engine.step({ state: materialize(stateDir, BASE_NOW).state, now: BASE_NOW })
    assert.equal(readActivity(stateDir).title, '画水彩画')

    reply = '{"action":"journal","title":"听黑胶唱片","durationMin":20}'
    await engine.step({
      state: materialize(stateDir, BASE_NOW + 10 * MINUTE).state,
      now: BASE_NOW + 10 * MINUTE,
      force: true,
    })
    assert.equal(readActivity(stateDir).title, '听黑胶唱片')
    const thoughts = readThoughts(stateDir)
    assert.equal(thoughts.active.length, 1)
    assert.equal(thoughts.active[0].source, 'unfinished')
    assert.ok(thoughts.active[0].content.includes('画水彩画'))
  } finally {
    cleanup()
  }
})

test('T15 dsh-decider：凭证读取、cookie 签名、mock fetch 完整回合及失败兜底', async () => {
  const { root, cleanup } = makeTempDirs('xc-dsh-')
  try {
    const secret = crypto.randomBytes(32).toString('base64url')
    const credPath = path.join(root, '.credentials.yaml')
    fs.writeFileSync(
      credPath,
      `records:\n  client-connection/browser-session:\n    secret: ${secret}\n`,
      'utf8',
    )
    const loaded = readDshSecret(credPath)
    assert.equal(loaded.byteLength, 32)
    const cookie = mintDshCookie('127.0.0.1:3080', loaded, BASE_NOW)
    assert.ok(cookie.startsWith('dsh-auth-'))

    let pageCount = 0
    const mockFetch = async (url, init) => {
      const endpoint = url.split('/api/')[1]
      const body = JSON.parse(init.body)
      if (endpoint === 'session/create') {
        assert.equal(body.payload.args.request.sessionId, 'life-autonomy-v2')
        return new Response(
          JSON.stringify({ type: 'server-response', result: { ok: true, value: { sessionId: 'life-autonomy-v2' } } }),
          { status: 200 },
        )
      }
      if (endpoint === 'session/prompt') {
        return new Response(
          JSON.stringify({ type: 'server-response', result: { ok: true, value: { accepted: true } } }),
          { status: 200 },
        )
      }
      if (endpoint === 'session/page') {
        const reqArgs = body.payload.args.request
        if (reqArgs.throughSeq === Number.MAX_SAFE_INTEGER) {
          const cur = pageCount === 0 ? 0 : 2
          return new Response(
            JSON.stringify({
              type: 'server-response',
              result: { ok: false, error: { code: 'OUT_OF_RANGE', message: `past cursor ${cur}` } },
            }),
            { status: 200 },
          )
        }
        if (pageCount === 0) {
          pageCount += 1
          return new Response(
            JSON.stringify({ type: 'server-response', result: { ok: true, value: { records: [] } } }),
            { status: 200 },
          )
        }
        return new Response(
          JSON.stringify({
            type: 'server-response',
            result: {
              ok: true,
              value: {
                records: [
                  { event: { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '{"action":"nothing"}' }] } } } },
                  { event: { type: 'turn/end', data: { turn: 1 } } },
                ],
              },
            },
          }),
          { status: 200 },
        )
      }
      return new Response('not found', { status: 404 })
    }

    const decider = createDshDecider({
      dshHome: root,
      pollMs: 5,
      timeoutMs: 2000,
      fetchImpl: mockFetch,
    })
    const okRes = await decider('测试提示词')
    assert.equal(okRes.ok, true)
    assert.equal(okRes.text, '{"action":"nothing"}')

    const failDecider = createDshDecider({
      dshHome: root,
      pollMs: 5,
      timeoutMs: 1000,
      fetchImpl: async () => {
        throw new Error('connect ECONNREFUSED')
      },
    })
    const failRes = await failDecider('测试提示词')
    assert.equal(failRes.ok, false)
    assert.ok(failRes.error.includes('ECONNREFUSED'))
  } finally {
    cleanup()
  }
})

test('T16 LifeRunner 集成：autonomyEnabled=true 时 tick 驱动自主，ingestEvents 触发外部冷却互斥', async () => {
  const { stateDir, logDir, cleanup } = makeTempDirs()
  let now = BASE_NOW
  let calls = 0
  const runner = new LifeRunner({
    stateDir,
    logDir,
    port: 0,
    clock: () => now,
    autonomyEnabled: true,
    decisionIntervalMs: 60 * MINUTE,
    externalCooldownMs: 5 * MINUTE,
    decider: () => {
      calls += 1
      return '{"action":"journal","title":"晒太阳"}'
    },
  })

  try {
    await runner.start()
    assert.equal(calls, 1)

    // 收到外部对话，进入 5 分钟冷却
    now += 61 * MINUTE
    await runner.ingestEvents({ type: 'spoken_to', actor: '主人', goalEffect: 0.4 }, now)

    now += 2 * MINUTE
    const tickDuringCooldown = await runner.tick(now)
    assert.equal(tickDuringCooldown.autonomy.reason, 'external_cooldown')
    assert.equal(calls, 1)

    now += 4 * MINUTE
    const tickAfterCooldown = await runner.tick(now)
    assert.equal(tickAfterCooldown.autonomy.triggered, true)
    assert.equal(calls, 2)
  } finally {
    await runner.stop()
    cleanup()
  }
})

test('T17 LifeRunner HTTP 端点：GET /life/status 与 POST /life/decide 正常响应且零原始 PAD 数值', async () => {
  const { stateDir, logDir, cleanup } = makeTempDirs()
  let now = BASE_NOW
  const runner = new LifeRunner({
    stateDir,
    logDir,
    port: 0,
    clock: () => now,
    autonomyEnabled: true,
    decider: () => '{"action":"wish","title":"想看海","note":"想去海边吹吹风","wantsToSpeak":true}',
  })

  try {
    const addr = await runner.start()
    const base = `http://${addr.host}:${addr.port}`

    const status1 = await httpJson(`${base}/life/status`)
    assert.equal(status1.status, 200)
    assert.equal(status1.body.ok, true)
    assert.equal(status1.body.activeThoughts.length, 1)
    assert.ok(!/"P"|"A"|"D"|"fatigue"|"energy"|"deltaP"/.test(JSON.stringify(status1.body)))

    const decideRes = await httpJson(`${base}/life/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ force: true, now: now + 5 * MINUTE }),
    })
    assert.equal(decideRes.status, 200)
    assert.equal(decideRes.body.ok, true)
    assert.equal(decideRes.body.triggered, true)
  } finally {
    await runner.stop()
    cleanup()
  }
})

test('T18 静态检查：thoughts.mjs / autonomy.mjs / dsh-decider.mjs 零 Math.random()，thoughts/autonomy 无 Date.now()', () => {
  const files = ['thoughts.mjs', 'autonomy.mjs', 'dsh-decider.mjs']
  for (const file of files) {
    const fileUrl = new URL(`../lib/${file}`, import.meta.url)
    const raw = fs.readFileSync(fileUrl, 'utf8')
    const codeOnly = raw.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
    assert.ok(!/\bMath\.random\s*\(/.test(codeOnly), `${file} 不得调用 Math.random()`)
    if (file !== 'dsh-decider.mjs') {
      assert.ok(!/\bDate\.now\s*\(/.test(codeOnly), `${file} 不得调用 Date.now()`)
    }
  }
})

test('T19 自适应决策间隔：60~120 分钟随状态连续浮动，平静/偏困趋近 120min、高波动/强惦记趋近 60min', async () => {
  const calmMs = computeDecisionIntervalMs({
    state: { P: 0, A: 0.25, fatigue: 0.2 },
    activeThoughts: [],
  })
  const tiredMs = computeDecisionIntervalMs({
    state: { P: 0.4, A: 0.6, fatigue: 0.85 },
    activeThoughts: [{ strength: 0.8 }],
  })
  const intenseMs = computeDecisionIntervalMs({
    state: { P: -0.7, A: 0.85, fatigue: 0.15 },
    activeThoughts: [{ strength: 0.95 }, { strength: 0.8 }],
  })

  assert.equal(calmMs, 120 * MINUTE)
  assert.ok(intenseMs >= 60 * MINUTE && intenseMs <= 120 * MINUTE)
  assert.ok(intenseMs < tiredMs, `清醒高波动(${intenseMs}) 应小于 偏困(${tiredMs})`)
  assert.ok(intenseMs < calmMs, `高波动强惦记(${intenseMs}) 应小于 平静(${calmMs})`)

  // 引擎未传固定 decisionIntervalMs 时，按 60~120min 动态控制节奏
  const { stateDir, logDir, cleanup } = makeTempDirs()
  try {
    let calls = 0
    const engine = new AutonomyEngine({
      stateDir,
      logDir,
      decider: () => {
        calls += 1
        return '{"action":"nothing"}'
      },
    })
    commit(stateDir, { events: [{ type: 'tick', at: BASE_NOW }], now: BASE_NOW })
    await engine.step({ state: { ...materialize(stateDir, BASE_NOW).state, P: 0, A: 0.25, fatigue: 0.2 }, now: BASE_NOW })
    assert.equal(calls, 1)

    // 70 分钟后仍处于平静状态（需要 120 分钟），不应触发
    const midRes = await engine.step({
      state: { ...materialize(stateDir, BASE_NOW + 70 * MINUTE).state, P: 0, A: 0.25, fatigue: 0.2 },
      now: BASE_NOW + 70 * MINUTE,
    })
    assert.equal(midRes.triggered, false)
    assert.equal(midRes.reason, 'interval_not_reached')
    assert.equal(midRes.effectiveIntervalMs, 120 * MINUTE)
    assert.equal(calls, 1)
  } finally {
    cleanup()
  }
})

test('T20 dsh-decider 兼容 dsh-0.2.2-rc.5 游标越界报错格式 session history cut ... exceeds N', async () => {
  const { root, cleanup } = makeTempDirs('xc-dsh-rc5-')
  try {
    const secret = crypto.randomBytes(32).toString('base64url')
    const credPath = path.join(root, '.credentials.yaml')
    fs.writeFileSync(
      credPath,
      `records:\n  client-connection/browser-session:\n    secret: ${secret}\n`,
      'utf8',
    )

    let prompted = false
    const mockFetch = async (url, init) => {
      const endpoint = url.split('/api/')[1]
      const body = JSON.parse(init.body)
      if (endpoint === 'session/create') {
        return new Response(
          JSON.stringify({ type: 'server-response', result: { ok: true, value: { sessionId: 'life-autonomy' } } }),
          { status: 200 },
        )
      }
      if (endpoint === 'session/prompt') {
        prompted = true
        return new Response(
          JSON.stringify({ type: 'server-response', result: { ok: true, value: { accepted: true } } }),
          { status: 200 },
        )
      }
      if (endpoint === 'session/page') {
        const reqArgs = body.payload.args.request
        if (reqArgs.throughSeq === Number.MAX_SAFE_INTEGER) {
          const cur = prompted ? 4 : 2
          return new Response(
            JSON.stringify({
              type: 'server-response',
              result: {
                ok: false,
                error: { code: 'OUT_OF_RANGE', message: `session history cut 9007199254740991 exceeds ${cur}` },
              },
            }),
            { status: 200 },
          )
        }
        if (!prompted) {
          return new Response(
            JSON.stringify({
              type: 'server-response',
              result: {
                ok: true,
                value: {
                  records: [
                    { event: { type: 'turn/end', data: { turn: 1 } } },
                  ],
                },
              },
            }),
            { status: 200 },
          )
        }
        return new Response(
          JSON.stringify({
            type: 'server-response',
            result: {
              ok: true,
              value: {
                records: [
                  { event: { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '{"action":"journal","title":"看窗外"}' }] } } } },
                  { event: { type: 'turn/end', data: { turn: 2 } } },
                ],
              },
            },
          }),
          { status: 200 },
        )
      }
      return new Response('not found', { status: 404 })
    }

    const decider = createDshDecider({
      dshHome: root,
      pollMs: 5,
      timeoutMs: 2000,
      fetchImpl: mockFetch,
    })
    const res = await decider('测试 rc5 游标格式')
    assert.equal(res.ok, true)
    assert.equal(res.text, '{"action":"journal","title":"看窗外"}')
  } finally {
    cleanup()
  }
})

let passed = 0
let failed = 0
for (const t of tests) {
  try {
    await t.fn()
    console.log(`PASS  ${t.name}`)
    passed += 1
  } catch (err) {
    console.error(`FAIL  ${t.name}`)
    console.error(err)
    failed += 1
  }
}

console.log(`\nTOTAL ${tests.length}  PASS ${passed}  FAIL ${failed}`)
if (failed > 0) process.exit(1)
