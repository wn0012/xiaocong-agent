import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { commit, materialize } from '../../xiaocong-state/index.js'
import {
  MAX_BACKGROUND_LEASE_MS,
  MAX_SUSPEND_AGE_MS,
  MIN_BACKGROUND_LEASE_MS,
} from '../lib/autonomy.mjs'
import {
  AutonomyEngine,
  DEFAULT_BACKGROUND_LEASE_MS,
  LifeRunner,
  buildAutonomyPrompt,
  createEmptyActivity,
  parseAndValidateDecision,
  pruneExpiredBackground,
  readActivity,
  readRecentActions,
  renderStateSummary,
  writeActivity,
} from '../index.js'

const BASE_NOW = Date.parse('2026-12-03T05:00:00.000Z')

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function makeTempEnv(prefix = 'xc-dual-track-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const stateDir = path.join(root, 'state')
  const logDir = path.join(root, 'logs')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.mkdirSync(logDir, { recursive: true })
  return {
    root,
    stateDir,
    logDir,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true })
    },
  }
}

function httpJson(url, method = 'GET', payload = null) {
  return new Promise((resolve, reject) => {
    const data = payload !== null ? JSON.stringify(payload) : null
    const headers = data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        try {
          resolve({ status: res.statusCode, body: JSON.parse(text) })
        } catch {
          resolve({ status: res.statusCode, body: text })
        }
      })
    })
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

test('T01 createEmptyActivity 与 readActivity 向后兼容并包含双轨字段', () => {
  const env = makeTempEnv()
  try {
    const empty = createEmptyActivity()
    assert.equal(empty.status, 'idle')
    assert.equal(empty.backgroundActivity, null)
    assert.equal(empty.suspendedForeground, null)

    // 旧版 activity.json 无双轨字段
    fs.writeFileSync(
      path.join(env.stateDir, 'activity.json'),
      JSON.stringify({ version: 1, status: 'busy', actionType: 'journal', title: '写随笔', startedAt: BASE_NOW }),
      'utf8',
    )
    const loaded = readActivity(env.stateDir)
    assert.equal(loaded.status, 'busy')
    assert.equal(loaded.title, '写随笔')
    assert.equal(loaded.backgroundActivity, null)
    assert.equal(loaded.suspendedForeground, null)
  } finally {
    env.cleanup()
  }
})

test('T02 pruneExpiredBackground 过期清理与租约 clamp / 续租延续 startedAt', () => {
  const env = makeTempEnv()
  try {
    const engine = new AutonomyEngine({
      stateDir: env.stateDir,
      logDir: env.logDir,
      commitFn: commit,
    })

    // 1. 写入并 clamp leaseMs (< MIN -> MIN, > MAX -> MAX)
    const r1 = engine.setBackgroundActivity(
      { source: 'whale', kind: 'explore', title: '逛白鲸镇广场', leaseMs: 1000 },
      BASE_NOW,
    )
    assert.equal(r1.ok, true)
    assert.equal(r1.backgroundActivity.startedAt, BASE_NOW)
    assert.equal(r1.backgroundActivity.leaseMs, MIN_BACKGROUND_LEASE_MS)
    assert.equal(r1.backgroundActivity.expiresAt, BASE_NOW + MIN_BACKGROUND_LEASE_MS)

    // 2. 同 source 同 title 续租延续原 startedAt
    const r2 = engine.setBackgroundActivity(
      { source: 'whale', kind: 'explore', title: '逛白鲸镇广场', leaseMs: 10 * 3_600_000 },
      BASE_NOW + 30_000,
    )
    assert.equal(r2.ok, true)
    assert.equal(r2.renewed, true)
    assert.equal(r2.backgroundActivity.startedAt, BASE_NOW)
    assert.equal(r2.backgroundActivity.leaseMs, MAX_BACKGROUND_LEASE_MS)

    // 3. pruneExpiredBackground 过期自动置 null
    const act = readActivity(env.stateDir)
    const p1 = pruneExpiredBackground(act, BASE_NOW + 60_000)
    assert.equal(p1.expired, false)
    const p2 = pruneExpiredBackground(act, r2.backgroundActivity.expiresAt + 1)
    assert.equal(p2.expired, true)
    assert.equal(p2.previous.title, '逛白鲸镇广场')
    assert.equal(act.backgroundActivity, null)

    // 4. 默认租约与按 source 清除
    const r3 = engine.setBackgroundActivity({ source: 'whale', kind: 'chat', title: '和镇民聊天' }, BASE_NOW)
    assert.equal(r3.backgroundActivity.leaseMs, DEFAULT_BACKGROUND_LEASE_MS)
    const r4 = engine.setBackgroundActivity({ clear: true, source: 'other' }, BASE_NOW + 1000)
    assert.equal(r4.backgroundActivity.title, '和镇民聊天')
    const r5 = engine.setBackgroundActivity({ clear: true, source: 'whale' }, BASE_NOW + 2000)
    assert.equal(r5.backgroundActivity, null)
  } finally {
    env.cleanup()
  }
})

test('T03 现实 sleeping 时拒绝非安全后台动作，允许 sleep/rest/idle/alarm', () => {
  const env = makeTempEnv()
  try {
    const engine = new AutonomyEngine({
      stateDir: env.stateDir,
      logDir: env.logDir,
      commitFn: commit,
    })
    const act = createEmptyActivity()
    act.status = 'sleeping'
    act.actionType = 'sleep'
    act.title = '去睡一觉'
    writeActivity(env.stateDir, act)

    const blocked = engine.setBackgroundActivity({ source: 'whale', kind: 'play', title: '打雪仗' }, BASE_NOW)
    assert.equal(blocked.ok, false)
    assert.equal(blocked.conflict, 'reality_sleeping')
    assert.equal(blocked.isSleeping, true)

    const allowed = engine.setBackgroundActivity({ source: 'whale', kind: 'rest', title: '在小屋打盹' }, BASE_NOW)
    assert.equal(allowed.ok, true)
    assert.equal(allowed.isSleeping, true)
    assert.equal(allowed.backgroundActivity.title, '在小屋打盹')
  } finally {
    env.cleanup()
  }
})

test('T04 suspendForegroundForChat 轻量挂起 busy、不碰 backgroundActivity、不破坏睡眠', () => {
  const env = makeTempEnv()
  try {
    const engine = new AutonomyEngine({
      stateDir: env.stateDir,
      logDir: env.logDir,
      commitFn: commit,
    })
    engine.setBackgroundActivity({ source: 'whale', kind: 'explore', title: '海边散步' }, BASE_NOW)

    const act = readActivity(env.stateDir)
    act.status = 'busy'
    act.actionType = 'journal'
    act.title = '画水彩画'
    act.startedAt = BASE_NOW
    act.plannedEndAt = BASE_NOW + 30 * 60_000
    writeActivity(env.stateDir, act)

    const res = engine.suspendForegroundForChat(BASE_NOW + 10 * 60_000, { reason: 'qq_message' })
    assert.equal(res.suspended, true)
    assert.equal(res.activity.status, 'idle')
    assert.equal(res.activity.backgroundActivity.title, '海边散步')
    assert.equal(res.suspendedForeground.title, '画水彩画')
    assert.equal(res.suspendedForeground.remainingMs, 20 * 60_000)

    const logs = readRecentActions(env.logDir, 10)
    assert.equal(logs[logs.length - 1].kind, 'suspended')

    // 睡眠态绝不被破坏
    const sleepAct = readActivity(env.stateDir)
    sleepAct.status = 'sleeping'
    sleepAct.actionType = 'sleep'
    writeActivity(env.stateDir, sleepAct)
    const resSleep = engine.suspendForegroundForChat(BASE_NOW + 12 * 60_000)
    assert.equal(resSleep.suspended, false)
    assert.equal(readActivity(env.stateDir).status, 'sleeping')
  } finally {
    env.cleanup()
  }
})

test('T05 step() 与 buildAutonomyPrompt() 支持 resume 恢复与超时自然放下', async () => {
  const env = makeTempEnv()
  try {
    const state = materialize(env.stateDir, BASE_NOW).state
    let decisionToReturn = { action: 'resume' }
    const engine = new AutonomyEngine({
      stateDir: env.stateDir,
      logDir: env.logDir,
      commitFn: commit,
      decider: async () => JSON.stringify(decisionToReturn),
    })

    engine.setBackgroundActivity({ source: 'whale', kind: 'fish', title: '湖边钓鱼' }, BASE_NOW)
    const act = readActivity(env.stateDir)
    act.status = 'busy'
    act.actionType = 'journal'
    act.title = '整理书架'
    act.startedAt = BASE_NOW
    act.plannedEndAt = BASE_NOW + 25 * 60_000
    writeActivity(env.stateDir, act)

    engine.suspendForegroundForChat(BASE_NOW + 5 * 60_000)

    // Prompt 含后台挂机、挂起前景与 - resume 选项
    const prompt = buildAutonomyPrompt({
      state,
      now: BASE_NOW + 10 * 60_000,
      activity: readActivity(env.stateDir),
    })
    assert.equal(prompt.includes('湖边钓鱼'), true)
    assert.equal(prompt.includes('整理书架'), true)
    assert.equal(prompt.includes('- resume：'), true)
    assert.equal(parseAndValidateDecision('{"action":"resume"}').ok, true)

    // 1. resume 恢复 busy 与剩余时长 (20min)
    const stepRes = await engine.step({ state, now: BASE_NOW + 15 * 60_000, force: true })
    assert.equal(stepRes.reason, 'resume')
    assert.equal(stepRes.activity.status, 'busy')
    assert.equal(stepRes.activity.title, '整理书架')
    assert.equal(stepRes.activity.plannedEndAt, BASE_NOW + 15 * 60_000 + 20 * 60_000)
    assert.equal(stepRes.activity.suspendedForeground, null)

    // 2. 再次挂起后，超过 MAX_SUSPEND_AGE_MS 自动自然放下
    engine.suspendForegroundForChat(BASE_NOW + 20 * 60_000)
    decisionToReturn = { action: 'nothing' }
    const expiredRes = await engine.step({
      state,
      now: BASE_NOW + 20 * 60_000 + MAX_SUSPEND_AGE_MS + 1000,
      force: true,
    })
    assert.equal(expiredRes.activity.suspendedForeground, null)
    const logs = readRecentActions(env.logDir, 20)
    assert.equal(logs.some((l) => l.kind === 'suspended_dropped' && l.reason === 'expired'), true)
  } finally {
    env.cleanup()
  }
})

test('T06 renderStateSummary 融入未过期 backgroundActivity 且零 PAD/数值泄露', () => {
  const state = {
    P: 0.25,
    A: 0.1,
    D: 0.1,
    fatigue: 0.3,
    energy: 0.7,
    sleepDebt: 0.1,
    asleep: false,
    doing: null,
    lastTickAt: BASE_NOW,
  }
  const activeText = renderStateSummary(state, BASE_NOW, {
    backgroundActivity: { title: '白鲸镇咖啡馆听歌', expiresAt: BASE_NOW + 60_000 },
  })
  assert.equal(activeText.includes('白鲸镇咖啡馆听歌'), true)
  assert.equal(/\b(fatigue|energy|sleepDebt|arousal|dominance|pleasure)\b/i.test(activeText), false)

  const expiredText = renderStateSummary(state, BASE_NOW + 120_000, {
    backgroundActivity: { title: '白鲸镇咖啡馆听歌', expiresAt: BASE_NOW + 60_000 },
  })
  assert.equal(expiredText.includes('白鲸镇咖啡馆听歌'), false)
})

test('T07 LifeRunner HTTP /life/status /life/background /state/summary 与 /events whale-community 不挂起', async () => {
  const env = makeTempEnv()
  try {
    let now = BASE_NOW
    materialize(env.stateDir, now)

    const runner = new LifeRunner({
      stateDir: env.stateDir,
      logDir: env.logDir,
      port: 0,
      disableLock: true,
      autonomyEnabled: true,
      clock: () => now,
    })
    const addr = await runner.start()
    const base = `http://${addr.host}:${addr.port}`

    try {
      // 1. POST /life/background 设置后台挂机
      const bgRes = await httpJson(`${base}/life/background`, 'POST', {
        source: 'whale',
        kind: 'explore',
        title: '逛白鲸镇集市',
        leaseMs: 600_000,
      })
      assert.equal(bgRes.status, 200)
      assert.equal(bgRes.body.ok, true)
      assert.equal(bgRes.body.backgroundActivity.title, '逛白鲸镇集市')

      // 2. GET /state/summary 融入后台挂机且零数值
      const sumRes = await httpJson(`${base}/state/summary`)
      assert.equal(sumRes.status, 200)
      assert.equal(sumRes.body.summary.includes('逛白鲸镇集市'), true)

      // 3. 写入 busy 前景后，先发 whale-community 事件 -> 不挂起前景
      const act = readActivity(env.stateDir)
      act.status = 'busy'
      act.actionType = 'journal'
      act.title = '写日记'
      act.startedAt = now
      act.plannedEndAt = now + 20 * 60_000
      writeActivity(env.stateDir, act)

      const whaleEv = await httpJson(`${base}/events`, 'POST', {
        type: 'spoken_to',
        actor: 'whale-community',
        at: now + 1000,
        valence: 0.2,
      })
      assert.equal(whaleEv.status, 200)
      assert.equal(readActivity(env.stateDir).status, 'busy')

      // 4. 发 QQ 用户 spoken_to -> 轻量挂起前景，保留 backgroundActivity
      const qqEv = await httpJson(`${base}/events`, 'POST', {
        type: 'spoken_to',
        actor: 'owner',
        at: now + 2000,
        valence: 0.3,
      })
      assert.equal(qqEv.status, 200)

      const statusRes = await httpJson(`${base}/life/status`)
      assert.equal(statusRes.status, 200)
      assert.equal(statusRes.body.isSleeping, false)
      assert.equal(statusRes.body.foregroundActivity.status, 'idle')
      assert.equal(statusRes.body.suspendedForeground.title, '写日记')
      assert.equal(statusRes.body.backgroundActivity.title, '逛白鲸镇集市')
    } finally {
      await runner.stop()
    }
  } finally {
    env.cleanup()
  }
})

let passed = 0
let failed = 0
for (const t of tests) {
  try {
    await t.fn()
    passed += 1
    console.log(`PASS  ${t.name}`)
  } catch (err) {
    failed += 1
    console.error(`FAIL  ${t.name}`)
    console.error(err)
  }
}

console.log(`\nTOTAL ${tests.length}  PASS ${passed}  FAIL ${failed}`)
if (failed > 0) process.exit(1)
