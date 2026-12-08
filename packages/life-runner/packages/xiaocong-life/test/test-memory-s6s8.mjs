import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

import { commit, materialize } from '../../xiaocong-state/index.js'
import { AutonomyEngine } from '../lib/autonomy.mjs'
import { MemoryBridge, createMemoryBridge } from '../lib/memory-bridge.mjs'
import {
  DAY_MS,
  LIFECYCLE_FILENAME,
  SELF_NOTES_FILENAME,
  TOMBSTONES_FILENAME,
  consolidateSelfNotes,
  readLifecycleState,
  readSelfNotes,
  runMemoryMaintenance,
  selectSelfBroadcast,
} from '../lib/memory-lifecycle.mjs'
import { LifeRunner } from '../lib/runner.mjs'
import { addThought, readThoughts, writeThoughts } from '../lib/thoughts.mjs'

const require = createRequire(import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MEMORY_MODULE_PATH = path.resolve(__dirname, '../../xiaocong-core/core/memory.js')

const BASE_NOW = Date.parse('2026-12-02T04:00:00.000Z') // 12:00 UTC+8

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function makeTempEnv(prefix = 'xc-s6s8-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const stateDir = path.join(root, 'state')
  const logDir = path.join(root, 'logs')
  const dbPath = path.join(root, 'memory.db')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.mkdirSync(logDir, { recursive: true })
  return {
    root,
    stateDir,
    logDir,
    dbPath,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  }
}

async function httpJson(url, options = {}) {
  const res = await fetch(url, options)
  const text = await res.text()
  return { status: res.status, body: JSON.parse(text) }
}

test('T01 MemoryBridge 未配置或模块缺失时安全降级为 noop', () => {
  const emptyBridge = createMemoryBridge()
  assert.equal(emptyBridge.isEnabled(), false)
  const r1 = emptyBridge.recordSoloEpisode({ action: 'journal', title: '随记', note: '今天晒太阳了', at: BASE_NOW })
  assert.equal(r1.ok, false)
  assert.equal(r1.skipped, true)

  const missingBridge = createMemoryBridge({
    memoryModulePath: path.join(os.tmpdir(), 'not-exists-memory.js'),
    memoryDbPath: path.join(os.tmpdir(), 'not-exists.db'),
  })
  assert.equal(missingBridge.isEnabled(), false)
  const r2 = missingBridge.recordSoloEpisode({ action: 'wish', title: '愿望', note: '想去海边看日落', at: BASE_NOW })
  assert.equal(r2.ok, false)
  assert.equal(r2.skipped, true)
})

test('T02 MemoryBridge 将 journal 写入 episodes 与 memories（带 solo 路由与 affect_v/a/d）', () => {
  const env = makeTempEnv()
  try {
    const bridge = new MemoryBridge({
      memoryModulePath: MEMORY_MODULE_PATH,
      memoryDbPath: env.dbPath,
    })
    assert.equal(bridge.isEnabled(), true)

    const res = bridge.recordSoloEpisode({
      action: 'journal',
      title: '阳台上晒太阳',
      note: '下午的阳光暖洋洋的，很舒服',
      at: BASE_NOW,
      state: { P: 0.42, A: 0.18, D: 0.61 },
      tags: ['afternoon'],
    })
    assert.equal(res.ok, true)
    assert.equal(res.episodeResult?.ok, true)
    assert.equal(res.memoryResult?.ok, true)

    const db = new DatabaseSync(env.dbPath)
    try {
      const ep = db.prepare('SELECT * FROM episodes ORDER BY id DESC LIMIT 1').get()
      assert.equal(ep.session_id, 'life:solo')
      assert.equal(ep.route, 'solo')
      assert.equal(ep.actor, 'self')
      assert.ok(ep.text.includes('阳台上晒太阳'))
      assert.ok(Math.abs(ep.affect_v - 0.42) < 1e-4)
      assert.ok(Math.abs(ep.affect_a - 0.18) < 1e-4)
      assert.ok(Math.abs(ep.affect_d - 0.61) < 1e-4)

      const mem = db.prepare('SELECT * FROM memories ORDER BY id DESC LIMIT 1').get()
      assert.equal(mem.subject, '小丛')
      assert.equal(mem.kind, 'event')
      assert.equal(mem.basis, 'original')
      assert.ok(mem.content.includes('阳台上晒太阳'))
    } finally {
      db.close()
    }
  } finally {
    env.cleanup()
  }
})

test('T03 MemoryBridge 将 wish 写入 memories(kind=plan) 且重复写入不产生重复记忆', () => {
  const env = makeTempEnv()
  try {
    const bridge = createMemoryBridge({
      memoryModulePath: MEMORY_MODULE_PATH,
      memoryDbPath: env.dbPath,
    })

    const r1 = bridge.recordSoloEpisode({
      action: 'wish',
      title: '去海边看星星',
      note: '等有空的时候想去海边吹吹风看星星',
      at: BASE_NOW,
      state: { P: 0.3, A: 0.2, D: 0.5 },
    })
    assert.equal(r1.ok, true)
    assert.equal(r1.memoryResult?.ok, true)

    const r2 = bridge.recordSoloEpisode({
      action: 'wish',
      title: '去海边看星星',
      note: '等有空的时候想去海边吹吹风看星星',
      at: BASE_NOW + 60_000,
      state: { P: 0.3, A: 0.2, D: 0.5 },
    })
    assert.equal(r2.ok, true)
    assert.equal(r2.memoryResult?.duplicate, true)

    const db = new DatabaseSync(env.dbPath)
    try {
      const count = db.prepare("SELECT COUNT(*) AS c FROM memories WHERE kind = 'plan'").get().c
      assert.equal(count, 1)
    } finally {
      db.close()
    }
  } finally {
    env.cleanup()
  }
})

test('T04 MemoryBridge 将 sleep_start / wake / resolve_thought 写入 episodes 而不污染 memories', () => {
  const env = makeTempEnv()
  try {
    const bridge = createMemoryBridge({
      memoryModulePath: MEMORY_MODULE_PATH,
      memoryDbPath: env.dbPath,
    })

    const rSleep = bridge.recordSoloEpisode({
      action: 'sleep_start',
      title: '早点休息',
      note: '好好睡一觉',
      at: BASE_NOW,
      state: { P: 0.1, A: -0.2, D: 0.4 },
    })
    const rWake = bridge.recordSoloEpisode({
      action: 'wake',
      title: '睡醒了',
      note: '睡够醒来',
      at: BASE_NOW + 8 * 3600_000,
      state: { P: 0.25, A: 0.1, D: 0.5 },
    })
    const rResolve = bridge.recordSoloEpisode({
      action: 'resolve_thought',
      title: '记得问主人那本书',
      note: '已经聊完放下了',
      at: BASE_NOW + 9 * 3600_000,
      state: { P: 0.35, A: 0.15, D: 0.55 },
    })

    assert.equal(rSleep.ok, true)
    assert.equal(rWake.ok, true)
    assert.equal(rResolve.ok, true)
    assert.equal(rSleep.memoryResult, null)
    assert.equal(rWake.memoryResult, null)
    assert.equal(rResolve.memoryResult, null)

    const db = new DatabaseSync(env.dbPath)
    try {
      const epCount = db.prepare("SELECT COUNT(*) AS c FROM episodes WHERE route = 'solo'").get().c
      const memCount = db.prepare('SELECT COUNT(*) AS c FROM memories').get().c
      assert.equal(epCount, 3)
      assert.equal(memCount, 0)
    } finally {
      db.close()
    }
  } finally {
    env.cleanup()
  }
})

test('T05 AutonomyEngine T4 执行 journal / wish / 闭合惦记 / sleep / wake 自动调用 memoryBridge', async () => {
  const env = makeTempEnv()
  try {
    let currentState = materialize(env.stateDir, BASE_NOW).state
    const bridge = createMemoryBridge({
      memoryModulePath: MEMORY_MODULE_PATH,
      memoryDbPath: env.dbPath,
    })

    const store = readThoughts(env.stateDir)
    const { thought: th } = addThought(store, { content: '记得问主人周末安排', now: BASE_NOW - 10_000, wantsToSpeak: true })
    writeThoughts(env.stateDir, store)

    const queue = [
      { action: 'journal', title: '写点日记', note: '窗外下雨了，听雨声很安静', expectation: '放松心情' },
      { action: 'wish', title: '想去植物园', note: '想找个晴天去植物园逛逛' },
      { action: 'reflect_thought', resolveThoughtId: th.id, note: '已经记在心里准备好了' },
      { action: 'sleep', title: '午睡一会儿', durationMin: 90, expectation: '补充精力' },
    ]

    const engine = new AutonomyEngine({
      stateDir: env.stateDir,
      logDir: env.logDir,
      decisionIntervalMs: 1000,
      externalCooldownMs: 0,
      minDecisionCooldownMs: 0,
      decider: async () => queue.shift() || { action: 'nothing' },
      commitFn: commit,
      memoryBridge: bridge,
    })

    currentState = (await engine.step({ state: currentState, now: BASE_NOW + 10_000, force: true })).state
    currentState = (await engine.step({ state: currentState, now: BASE_NOW + 20_000, force: true })).state
    currentState = (await engine.step({ state: currentState, now: BASE_NOW + 30_000, force: true })).state
    currentState = (await engine.step({ state: currentState, now: BASE_NOW + 40_000, force: true })).state
    // 推进到睡眠闹钟之后触发 auto_wake
    await engine.step({ state: currentState, now: BASE_NOW + 40_000 + 100 * 60_000 })

    const db = new DatabaseSync(env.dbPath)
    try {
      const eps = db.prepare("SELECT text FROM episodes WHERE route = 'solo' ORDER BY id ASC").all()
      const texts = eps.map((e) => e.text).join('\n')
      assert.ok(eps.length >= 5, `预期至少 5 条 solo episode，实际 ${eps.length}: ${texts}`)
      assert.ok(texts.includes('写点日记'))
      assert.ok(texts.includes('想去植物园'))
      assert.ok(texts.includes('放下一件惦记'))
      assert.ok(texts.includes('午睡一会儿'))
      assert.ok(texts.includes('醒来了'))

      const memCount = db.prepare('SELECT COUNT(*) AS c FROM memories').get().c
      assert.equal(memCount, 2)
    } finally {
      db.close()
    }
  } finally {
    env.cleanup()
  }
})

test('T06 runMemoryMaintenance 严格低频（<24h 冷却期内跳过并记录 lastMaintenanceAt）', () => {
  const env = makeTempEnv()
  try {
    const memMod = require(MEMORY_MODULE_PATH)
    memMod.memoryWrite(
      { subject: '小丛', subjectType: 'person', content: '测试初始化库', kind: 'event', basis: 'original' },
      { dbPath: env.dbPath },
    )

    const r1 = runMemoryMaintenance({ memoryDbPath: env.dbPath, stateDir: env.stateDir, now: BASE_NOW })
    assert.equal(r1.ok, true)
    assert.equal(r1.skipped, false)

    const lifecycle = readLifecycleState(env.stateDir)
    assert.equal(lifecycle.lastMaintenanceAt, BASE_NOW)
    assert.ok(fs.existsSync(path.join(env.stateDir, LIFECYCLE_FILENAME)))

    // 12 小时后再次调用应被冷却跳过
    const r2 = runMemoryMaintenance({ memoryDbPath: env.dbPath, stateDir: env.stateDir, now: BASE_NOW + 12 * 3600_000 })
    assert.equal(r2.ok, true)
    assert.equal(r2.skipped, true)
    assert.equal(r2.reason, 'cooldown')

    // 24 小时后可以再次执行
    const r3 = runMemoryMaintenance({ memoryDbPath: env.dbPath, stateDir: env.stateDir, now: BASE_NOW + DAY_MS })
    assert.equal(r3.ok, true)
    assert.equal(r3.skipped, false)
  } finally {
    env.cleanup()
  }
})

test('T07 runMemoryMaintenance 归档超 90 天普通低重要度旧条目，保护重要条目与近期条目', () => {
  const env = makeTempEnv()
  try {
    const memMod = require(MEMORY_MODULE_PATH)
    memMod.memoryWrite({ subject: '小丛', subjectType: 'person', content: '普通旧记忆', kind: 'event', importance: 0.4, basis: 'original' }, { dbPath: env.dbPath })
    memMod.memoryWrite({ subject: '小丛', subjectType: 'person', content: '重要旧记忆', kind: 'event', importance: 0.85, basis: 'original' }, { dbPath: env.dbPath })
    memMod.memoryWrite({ subject: '小丛', subjectType: 'person', content: '普通新记忆', kind: 'event', importance: 0.4, basis: 'original' }, { dbPath: env.dbPath })

    const oldIso = new Date(BASE_NOW - 100 * DAY_MS).toISOString()
    const recentIso = new Date(BASE_NOW - 10 * DAY_MS).toISOString()
    const db = new DatabaseSync(env.dbPath)
    try {
      db.prepare("UPDATE memories SET created_at = ?, updated_at = ? WHERE content IN ('普通旧记忆', '重要旧记忆')").run(oldIso, oldIso)
      db.prepare("UPDATE memories SET created_at = ?, updated_at = ? WHERE content = '普通新记忆'").run(recentIso, recentIso)
    } finally {
      db.close()
    }

    const res = runMemoryMaintenance({ memoryDbPath: env.dbPath, stateDir: env.stateDir, now: BASE_NOW })
    assert.equal(res.ok, true)
    assert.equal(res.archivedCount, 1)
    assert.equal(res.deletedCount, 0)

    const db2 = new DatabaseSync(env.dbPath)
    try {
      const rows = db2.prepare('SELECT content, status FROM memories ORDER BY id ASC').all()
      const byContent = Object.fromEntries(rows.map((r) => [r.content, r.status]))
      assert.equal(byContent['普通旧记忆'], 'archived')
      assert.equal(byContent['重要旧记忆'], 'active')
      assert.equal(byContent['普通新记忆'], 'active')
    } finally {
      db2.close()
    }
  } finally {
    env.cleanup()
  }
})

test('T08 runMemoryMaintenance 清理超 365 天已归档普通旧条目：先写墓碑再删除，保护高重要度', () => {
  const env = makeTempEnv()
  try {
    const memMod = require(MEMORY_MODULE_PATH)
    memMod.memoryWrite({ subject: '小丛', subjectType: 'person', content: '超期已归档普通记忆A', kind: 'event', importance: 0.3, basis: 'original' }, { dbPath: env.dbPath })
    memMod.memoryWrite({ subject: '小丛', subjectType: 'person', content: '超期已归档重要记忆B', kind: 'event', importance: 0.9, basis: 'original' }, { dbPath: env.dbPath })

    const ancientIso = new Date(BASE_NOW - 400 * DAY_MS).toISOString()
    const db = new DatabaseSync(env.dbPath)
    try {
      db.prepare("UPDATE memories SET status = 'archived', trashed_at = ?, created_at = ?, updated_at = ?").run(ancientIso, ancientIso, ancientIso)
    } finally {
      db.close()
    }

    const res = runMemoryMaintenance({ memoryDbPath: env.dbPath, stateDir: env.stateDir, now: BASE_NOW })
    assert.equal(res.ok, true)
    assert.equal(res.deletedCount, 1)

    const tombstonePath = path.join(env.stateDir, TOMBSTONES_FILENAME)
    assert.ok(fs.existsSync(tombstonePath))
    const lines = fs.readFileSync(tombstonePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(lines.length, 1)
    assert.equal(lines[0].subject, '小丛')
    assert.equal(lines[0].kind, 'event')
    assert.ok(lines[0].hint.includes('超期已归档普通记忆A'))
    assert.ok(lines[0].archivedAt)
    assert.ok(lines[0].deletedAt)

    const db2 = new DatabaseSync(env.dbPath)
    try {
      const remaining = db2.prepare('SELECT content FROM memories').all()
      assert.equal(remaining.length, 1)
      assert.equal(remaining[0].content, '超期已归档重要记忆B')
    } finally {
      db2.close()
    }
  } finally {
    env.cleanup()
  }
})

test('T09 runMemoryMaintenance 绝不改 schema 且缺列时安全降级', () => {
  const env = makeTempEnv()
  try {
    const db = new DatabaseSync(env.dbPath)
    db.exec('CREATE TABLE memories (id INTEGER PRIMARY KEY, content TEXT)')
    db.close()

    const res = runMemoryMaintenance({ memoryDbPath: env.dbPath, stateDir: env.stateDir, now: BASE_NOW })
    assert.equal(res.ok, true)
    assert.equal(res.skipped, true)
    assert.equal(res.reason, 'memories_columns_missing')
  } finally {
    env.cleanup()
  }
})

test('T10 consolidateSelfNotes 遵守低频(<=1次/天)与稀疏(每次<=3条且必带evidenceIds)', () => {
  const env = makeTempEnv()
  try {
    const interests = {
      scores: {
        画画: { score: 0.8, count: 3, updatedAt: BASE_NOW },
        看雨: { score: 0.7, count: 2, updatedAt: BASE_NOW },
        散步: { score: 0.65, count: 2, updatedAt: BASE_NOW },
        泡茶: { score: 0.6, count: 2, updatedAt: BASE_NOW },
      },
    }
    const recentActions = [
      { action: 'journal', title: '写日记', at: BASE_NOW - 1000 },
      { action: 'wish', title: '看星星', at: BASE_NOW - 2000 },
    ]

    const r1 = consolidateSelfNotes({ stateDir: env.stateDir, recentActions, interests, now: BASE_NOW })
    assert.equal(r1.ok, true)
    assert.equal(r1.skipped, false)
    assert.ok(r1.updatedCount <= 3)
    assert.equal(r1.store.notes.length, 3)
    for (const n of r1.store.notes) {
      assert.ok(Array.isArray(n.evidenceIds) && n.evidenceIds.length > 0)
      assert.equal(n.weight, 1)
      assert.equal(n.stable, false)
    }

    // 同一天再次调用必须跳过
    const r2 = consolidateSelfNotes({ stateDir: env.stateDir, recentActions, interests, now: BASE_NOW + 3600_000 })
    assert.equal(r2.skipped, true)
    assert.equal(r2.reason, 'cooldown')
  } finally {
    env.cleanup()
  }
})

test('T11 consolidateSelfNotes 遵守惯性(只加权重，>=3升级稳定自述)且不碰 AGENTS.md', () => {
  const env = makeTempEnv()
  try {
    const interests = {
      scores: {
        看书: { score: 0.85, count: 4, updatedAt: BASE_NOW },
      },
    }

    consolidateSelfNotes({ stateDir: env.stateDir, recentActions: [], interests, now: BASE_NOW })
    consolidateSelfNotes({ stateDir: env.stateDir, recentActions: [], interests, now: BASE_NOW + DAY_MS })
    const r3 = consolidateSelfNotes({ stateDir: env.stateDir, recentActions: [], interests, now: BASE_NOW + 2 * DAY_MS })

    assert.equal(r3.store.notes.length, 1)
    assert.equal(r3.store.notes[0].weight, 3)
    assert.equal(r3.store.notes[0].stable, true)
    assert.ok(fs.existsSync(path.join(env.stateDir, SELF_NOTES_FILENAME)))
    assert.equal(fs.existsSync(path.join(env.stateDir, 'AGENTS.md')), false)
  } finally {
    env.cleanup()
  }
})

test('T12 selectSelfBroadcast 过滤无 evidenceIds 脏数据，优先稳定自述与话题命中且最多 3 条', () => {
  const notes = [
    { id: 'sn_bad', key: 'k0', text: '无证据不应该出现', weight: 10, stable: true, evidenceIds: [] },
    { id: 'sn_1', key: 'interest:泡茶', text: '喜欢安静泡茶', weight: 2, stable: false, tags: ['泡茶'], evidenceIds: ['ev1'] },
    { id: 'sn_2', key: 'interest:看书', text: '喜欢在窗边看书', weight: 4, stable: true, tags: ['看书'], evidenceIds: ['ev2'] },
    { id: 'sn_3', key: 'interest:散步', text: '喜欢傍晚出去散步', weight: 3, stable: true, tags: ['散步'], evidenceIds: ['ev3'] },
    { id: 'sn_4', key: 'interest:画画', text: '喜欢画画', weight: 3, stable: true, tags: ['画画'], evidenceIds: ['ev4'] },
  ]

  const picked = selectSelfBroadcast(notes, { topic: '看书', moodBand: 'calm' }, 5)
  assert.equal(picked.length, 3)
  assert.equal(picked[0].id, 'sn_2')
  assert.ok(picked.every((item) => Array.isArray(item.evidenceIds) && item.evidenceIds.length > 0))
  assert.ok(!picked.some((item) => item.id === 'sn_bad'))
})

test('T13 LifeRunner.tick 顺带触发低频维护检查与自我整理（冷却期内跳过）', async () => {
  const env = makeTempEnv()
  try {
    const memMod = require(MEMORY_MODULE_PATH)
    memMod.memoryWrite({ subject: '小丛', subjectType: 'person', content: 'tick维护测试记忆', kind: 'event', basis: 'original' }, { dbPath: env.dbPath })

    let fakeNow = BASE_NOW
    const runner = new LifeRunner({
      stateDir: env.stateDir,
      logDir: env.logDir,
      port: 0,
      disableLock: true,
      clock: () => fakeNow,
      memoryModulePath: MEMORY_MODULE_PATH,
      memoryDbPath: env.dbPath,
    })

    const t1 = await runner.tick(fakeNow)
    assert.equal(t1.maintenance.skipped, false)
    assert.equal(t1.selfConsolidation.skipped, false)

    fakeNow += 30 * 60_000
    const t2 = await runner.tick(fakeNow)
    assert.equal(t2.maintenance.skipped, true)
    assert.equal(t2.maintenance.reason, 'cooldown')
    assert.equal(t2.selfConsolidation.skipped, true)
    assert.equal(t2.selfConsolidation.reason, 'cooldown')
  } finally {
    env.cleanup()
  }
})

test('T14 GET /life/context 优先 wantsToSpeak、最多 2 条惦记 + 最多 3 条带 evidenceIds 的 selfHints', async () => {
  const env = makeTempEnv()
  try {
    let fakeNow = BASE_NOW
    materialize(env.stateDir, fakeNow)

    const store = readThoughts(env.stateDir)
    addThought(store, { content: '普通念头A', now: fakeNow - 20 * 60_000, wantsToSpeak: false, strength: 0.9 })
    addThought(store, { content: '想跟主人说的话B', now: fakeNow - 30 * 60_000, wantsToSpeak: true, strength: 0.6 })
    addThought(store, { content: '想跟主人说的话C', now: fakeNow - 10 * 60_000, wantsToSpeak: true, strength: 0.8 })
    writeThoughts(env.stateDir, store)

    fs.writeFileSync(
      path.join(env.stateDir, SELF_NOTES_FILENAME),
      JSON.stringify({
        version: 1,
        lastConsolidatedAt: fakeNow,
        notes: [
          { id: 'n1', key: 'k1', text: '喜欢在阳台晒太阳', weight: 3, stable: true, tags: ['太阳'], evidenceIds: ['e1'] },
          { id: 'n2', key: 'k2', text: '喜欢听下雨声', weight: 2, stable: false, tags: ['下雨'], evidenceIds: ['e2'] },
          { id: 'n3', key: 'k3', text: '喜欢泡乌龙茶', weight: 3, stable: true, tags: ['茶'], evidenceIds: ['e3'] },
          { id: 'n4', key: 'k4', text: '喜欢看旧书', weight: 4, stable: true, tags: ['书'], evidenceIds: ['e4'] },
        ],
      }),
    )

    const runner = new LifeRunner({
      stateDir: env.stateDir,
      logDir: env.logDir,
      port: 0,
      disableLock: true,
      clock: () => fakeNow,
    })

    const addr = await runner.start()
    try {
      const { status, body } = await httpJson(`http://${addr.host}:${addr.port}/life/context?topic=${encodeURIComponent('下雨')}`)
      assert.equal(status, 200)
      assert.equal(body.ok, true)
      assert.equal(body.thoughts.length, 2)
      assert.equal(body.thoughts[0].wantsToSpeak, true)
      assert.equal(body.thoughts[1].wantsToSpeak, true)
      assert.ok(body.thoughts[0].temporalPhrase)

      assert.equal(body.selfHints.length, 3)
      assert.ok(body.selfHints.every((h) => Array.isArray(h.evidenceIds) && h.evidenceIds.length > 0))
    } finally {
      await runner.stop()
    }
  } finally {
    env.cleanup()
  }
})

test('T15 GET /life/context 严格零原始 PAD / fatigue / energy 数值与字段名泄露', async () => {
  const env = makeTempEnv()
  try {
    const fakeNow = BASE_NOW
    commit(env.stateDir, {
      events: [{ type: 'spoken_to', at: fakeNow - 1000, relationWeight: 1.2, intensity: 0.4, valence: 0.3 }],
      now: fakeNow,
    })
    const store = readThoughts(env.stateDir)
    addThought(store, { content: '记得明天看天气预报', now: fakeNow - 15 * 60_000, wantsToSpeak: true })
    writeThoughts(env.stateDir, store)

    const runner = new LifeRunner({
      stateDir: env.stateDir,
      logDir: env.logDir,
      port: 0,
      disableLock: true,
      clock: () => fakeNow,
    })
    const addr = await runner.start()
    try {
      const { status, body } = await httpJson(`http://${addr.host}:${addr.port}/life/context`)
      assert.equal(status, 200)
      const raw = JSON.stringify(body)
      assert.equal(/\b(fatigue|energy|arousal|dominance|pleasure|moodScore)\b/i.test(raw), false)
      assert.equal(/"[PAD]":/.test(raw), false)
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
