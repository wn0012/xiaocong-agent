import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { materialize } from '../../xiaocong-state/index.js'
import {
  LifeRunner,
  VISIBILITY_OWNER_PRIVATE,
  VISIBILITY_PUBLIC,
  addThought,
  buildTopicSignals,
  describeThought,
  isThoughtVisibleInScope,
  normalizeScope,
  normalizeVisibility,
  readPublicTopicSubjects,
  readThoughts,
  writeInterests,
  writeThoughts,
} from '../index.js'

const BASE_NOW = Date.parse('2026-12-03T04:00:00.000Z')

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function makeTempEnv(prefix = 'xc-topic-signals-') {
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
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true })
    },
  }
}

function httpJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'GET' }, (res) => {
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
    req.end()
  })
}

function createFullMemoryDb(dbPath) {
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      subject TEXT NOT NULL,
      subject_key TEXT,
      content TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'event',
      sensitivity TEXT NOT NULL DEFAULT 'private',
      importance REAL NOT NULL DEFAULT 0.5,
      about_self INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      norm_key TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'tool',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE subjects (
      id INTEGER PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'thing',
      aliases TEXT,
      last_seen TEXT,
      memory_count INTEGER NOT NULL DEFAULT 0
    );
  `)
  return db
}

test('T01 normalizeVisibility 显式值与 fail-closed 来源推断', () => {
  assert.equal(normalizeVisibility('public', 'owner_dm'), VISIBILITY_PUBLIC)
  assert.equal(normalizeVisibility('owner_private', 'self'), VISIBILITY_OWNER_PRIVATE)
  assert.equal(normalizeVisibility('group:3000000003', 'self'), 'group:3000000003')

  // 缺省推断：私密来源
  assert.equal(normalizeVisibility(undefined, 'owner_chat'), VISIBILITY_OWNER_PRIVATE)
  assert.equal(normalizeVisibility('', 'DM_session'), VISIBILITY_OWNER_PRIVATE)
  assert.equal(normalizeVisibility(null, 'private-note'), VISIBILITY_OWNER_PRIVATE)

  // 缺省推断：群聊来源
  assert.equal(normalizeVisibility(undefined, 'group:3000000003'), 'group:3000000003')

  // 缺省推断：公共独处/社区来源
  for (const src of ['self', 'wish', 'reflect', 'autonomy', 'whale', 'whale-community', 'journal']) {
    assert.equal(normalizeVisibility(undefined, src), VISIBILITY_PUBLIC)
  }

  // fail-closed：未知来源一律回退 owner_private
  assert.equal(normalizeVisibility(undefined, 'unfinished'), VISIBILITY_OWNER_PRIVATE)
  assert.equal(normalizeVisibility(undefined, 'unknown-plugin'), VISIBILITY_OWNER_PRIVATE)
  assert.equal(normalizeVisibility('invalid-vis', ''), VISIBILITY_OWNER_PRIVATE)
})

test('T02 isThoughtVisibleInScope 精确隔离不同可见域', () => {
  const pub = { id: '1', content: 'pub', source: 'self', visibility: 'public' }
  const priv = { id: '2', content: 'priv', source: 'owner', visibility: 'owner_private' }
  const grpA = { id: '3', content: 'grpA', source: 'group:3000000003', visibility: 'group:3000000003' }
  const legacyUnknown = { id: '4', content: 'legacy', source: 'mystery' }

  // owner_private 可看全部
  assert.equal(isThoughtVisibleInScope(pub, 'owner_private'), true)
  assert.equal(isThoughtVisibleInScope(priv, 'owner_private'), true)
  assert.equal(isThoughtVisibleInScope(grpA, 'owner_private'), true)
  assert.equal(isThoughtVisibleInScope(legacyUnknown, 'owner_private'), true)

  // group:3000000003 只能看 public + 本群
  assert.equal(isThoughtVisibleInScope(pub, 'group:3000000003'), true)
  assert.equal(isThoughtVisibleInScope(grpA, 'group:3000000003'), true)
  assert.equal(isThoughtVisibleInScope(priv, 'group:3000000003'), false)
  assert.equal(isThoughtVisibleInScope(legacyUnknown, 'group:3000000003'), false)

  // 其他群只能看 public
  assert.equal(isThoughtVisibleInScope(pub, 'group:3000000001'), true)
  assert.equal(isThoughtVisibleInScope(grpA, 'group:3000000001'), false)
  assert.equal(isThoughtVisibleInScope(priv, 'group:3000000001'), false)

  // public scope 只能看 public
  assert.equal(isThoughtVisibleInScope(pub, 'public'), true)
  assert.equal(isThoughtVisibleInScope(grpA, 'public'), false)
  assert.equal(isThoughtVisibleInScope(priv, 'public'), false)
})

test('T03 thoughts 持久化与 describeThought 携带 visibility 且向后兼容旧文件', () => {
  const env = makeTempEnv()
  try {
    // 写入无 visibility 的旧格式 thoughts.json
    fs.writeFileSync(
      path.join(env.stateDir, 'thoughts.json'),
      JSON.stringify({
        version: 1,
        active: [
          { id: 'old_pub', content: '想画画', bornAt: BASE_NOW - 60_000, source: 'wish', strength: 0.7 },
          { id: 'old_priv', content: '主人交代的私事', bornAt: BASE_NOW - 60_000, source: 'owner_dm', strength: 0.8 },
        ],
        closed: [],
      }),
      'utf8',
    )

    const loaded = readThoughts(env.stateDir)
    assert.equal(loaded.active[0].visibility, 'public')
    assert.equal(loaded.active[1].visibility, 'owner_private')

    const { thought } = addThought(loaded, {
      id: 'grp_t',
      content: '群里约好周末看电影',
      now: BASE_NOW,
      wantsToSpeak: true,
      source: 'group:3000000003',
    })
    assert.equal(thought.visibility, 'group:3000000003')
    writeThoughts(env.stateDir, loaded)

    const reloaded = readThoughts(env.stateDir)
    const grpItem = reloaded.active.find((t) => t.id === 'grp_t')
    assert.equal(grpItem.visibility, 'group:3000000003')
    assert.equal(describeThought(grpItem, BASE_NOW + 10_000).visibility, 'group:3000000003')
  } finally {
    env.cleanup()
  }
})

test('T04 normalizeScope 仅放行合法域，非法值回退 public', () => {
  assert.equal(normalizeScope('public'), 'public')
  assert.equal(normalizeScope('owner_private'), 'owner_private')
  assert.equal(normalizeScope('group:3000000003'), 'group:3000000003')
  assert.equal(normalizeScope(''), 'public')
  assert.equal(normalizeScope(null), 'public')
  assert.equal(normalizeScope('group:12'), 'public')
  assert.equal(normalizeScope('group:abc'), 'public')
  assert.equal(normalizeScope('admin'), 'public')
})

test('T05 readPublicTopicSubjects 对缺失库、缺表、缺列安全返回 [] 且不改 schema', () => {
  const env = makeTempEnv()
  try {
    assert.deepEqual(readPublicTopicSubjects({ memoryDbPath: '' }), [])
    assert.deepEqual(readPublicTopicSubjects({ memoryDbPath: path.join(env.root, 'missing.db') }), [])

    // 只有空库（无 memories 表）
    const db = new DatabaseSync(env.dbPath)
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)')
    db.close()
    assert.deepEqual(readPublicTopicSubjects({ memoryDbPath: env.dbPath }), [])

    // 缺少 sensitivity 列
    const db2Path = path.join(env.root, 'partial.db')
    const db2 = new DatabaseSync(db2Path)
    db2.exec('CREATE TABLE memories (id INTEGER PRIMARY KEY, subject TEXT, status TEXT)')
    db2.close()
    assert.deepEqual(readPublicTopicSubjects({ memoryDbPath: db2Path }), [])
  } finally {
    env.cleanup()
  }
})

test('T06 readPublicTopicSubjects 严密排除 private 主体与 person，保留公开非人名主题', () => {
  const env = makeTempEnv()
  try {
    const db = createFullMemoryDb(env.dbPath)
    const insertSub = db.prepare(
      'INSERT INTO subjects (id, key, name, type, aliases, last_seen, memory_count) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    const insertMem = db.prepare(
      `INSERT INTO memories (subject, subject_key, content, kind, sensitivity, importance, about_self, status, norm_key, source, created_at, updated_at)
       VALUES (?, ?, ?, 'event', ?, ?, ?, ?, ?, 'tool', ?, ?)`,
    )

    // 主体 1：topic，纯 public -> 应保留
    insertSub.run(1, 'topic:astronomy', '天文观测', 'topic', JSON.stringify(['观星', '望远镜']), '2026-12-03T02:00:00.000Z', 4)
    insertMem.run('天文观测', 'topic:astronomy', '最近对猎户座很感兴趣', 'public', 0.8, 0, 'active', 'n1', '2026-12-03T01:00:00.000Z', '2026-12-03T02:00:00.000Z')

    // 主体 2：work，既有 public 又有 active private -> 必须整组排除！
    insertSub.run(2, 'work:secret-diary', '秘密画册', 'work', JSON.stringify(['画册']), '2026-12-03T03:00:00.000Z', 5)
    insertMem.run('秘密画册', 'work:secret-diary', '公开提过喜欢水彩画册', 'public', 0.9, 0, 'active', 'n2', '2026-12-03T02:00:00.000Z', '2026-12-03T02:30:00.000Z')
    insertMem.run('秘密画册', 'work:secret-diary', '里面写着不想让群友知道的话', 'private', 0.95, 0, 'active', 'n3', '2026-12-03T03:00:00.000Z', '2026-12-03T03:00:00.000Z')

    // 主体 3：person，即使 public 也必须排除
    insertSub.run(3, 'person:alice', 'Alice', 'person', '[]', '2026-12-03T03:30:00.000Z', 6)
    insertMem.run('Alice', 'person:alice', 'Alice 喜欢喝咖啡', 'public', 0.85, 0, 'active', 'n4', '2026-12-03T03:30:00.000Z', '2026-12-03T03:30:00.000Z')

    // 主体 4：无 subjects 行但 about_self = 0 且 public -> 应保留
    insertMem.run('手冲咖啡', null, '手冲咖啡水温控制很有意思', 'public', 0.65, 0, 'active', 'n5', '2026-12-03T01:30:00.000Z', '2026-12-03T01:30:00.000Z')

    // 主体 5：无 subjects 行且 about_self = 1 -> 应排除
    insertMem.run('小丛秘密', null, '只属于自己的感受', 'public', 0.7, 1, 'active', 'n6', '2026-12-03T03:40:00.000Z', '2026-12-03T03:40:00.000Z')

    // 主体 6：archived 的 private 不应污染（仅 active + private 排除），验证 archived public 也不被聚合
    insertSub.run(6, 'place:library', '旧图书馆', 'place', '[]', '2026-12-02T10:00:00.000Z', 2)
    insertMem.run('旧图书馆', 'place:library', '去过旧图书馆', 'public', 0.6, 0, 'active', 'n7', '2026-12-02T10:00:00.000Z', '2026-12-02T10:00:00.000Z')
    insertMem.run('旧图书馆', 'place:library', '已归档隐私', 'private', 0.5, 0, 'archived', 'n8', '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z')

    db.close()

    const subjects = readPublicTopicSubjects({ memoryDbPath: env.dbPath, limit: 10 })
    const keys = subjects.map((s) => s.key)
    assert.equal(keys.includes('topic:astronomy'), true)
    assert.equal(keys.includes('手冲咖啡'), true)
    assert.equal(keys.includes('place:library'), true)
    assert.equal(keys.includes('work:secret-diary'), false)
    assert.equal(keys.includes('person:alice'), false)
    assert.equal(keys.includes('小丛秘密'), false)

    const astro = subjects.find((s) => s.key === 'topic:astronomy')
    assert.deepEqual(astro.aliases, ['观星', '望远镜'])
    assert.equal(astro.kind, 'subject')
    assert.equal(astro.visibility, 'public')
  } finally {
    env.cleanup()
  }
})

test('T07 buildTopicSignals 聚合信号、过滤隐私与无用兴趣、零 PAD 数值泄露', () => {
  const env = makeTempEnv()
  try {
    writeInterests(env.stateDir, {
      version: 1,
      scores: {
        nothing: { score: 0.9, count: 5 },
        sleep: { score: 0.85, count: 4 },
        rest: { score: 0.8, count: 3 },
        星空摄影: { score: 0.78, count: 3 },
        冷门词: { score: 0.41, count: 1 },
      },
    })

    const store = readThoughts(env.stateDir)
    addThought(store, { id: 't_pub', content: '想拍一组冬季星空', now: BASE_NOW, wantsToSpeak: true, strength: 0.75, source: 'wish' })
    addThought(store, { id: 't_grp', content: '群里约的周末桌游', now: BASE_NOW, wantsToSpeak: false, strength: 0.7, source: 'group:3000000003' })
    addThought(store, { id: 't_priv', content: '主人给的私密提醒', now: BASE_NOW, wantsToSpeak: true, strength: 0.9, source: 'owner_dm' })
    writeThoughts(env.stateDir, store)

    const db = createFullMemoryDb(env.dbPath)
    db.prepare(
      `INSERT INTO subjects (id, key, name, type, aliases, last_seen, memory_count) VALUES (1, 'topic:tea', '乌龙茶', 'topic', '["岩茶"]', '2026-12-03T02:00:00.000Z', 3)`,
    ).run()
    db.prepare(
      `INSERT INTO memories (subject, subject_key, content, kind, sensitivity, importance, about_self, status, norm_key, source, created_at, updated_at)
       VALUES ('乌龙茶', 'topic:tea', '喜欢炭焙乌龙茶', 'preference', 'public', 0.7, 0, 'active', 'm1', 'tool', '2026-12-03T02:00:00.000Z', '2026-12-03T02:00:00.000Z')`,
    ).run()
    db.close()

    const grpRes = buildTopicSignals({
      stateDir: env.stateDir,
      memoryDbPath: env.dbPath,
      scope: 'group:3000000003',
      now: BASE_NOW,
    })

    assert.equal(grpRes.ok, true)
    assert.equal(grpRes.scope, 'group:3000000003')
    assert.equal(grpRes.generatedAt, BASE_NOW)
    assert.deepEqual(grpRes.interests.map((i) => i.text), ['星空摄影'])
    assert.deepEqual(grpRes.thoughts.map((t) => t.id), ['t_pub', 't_grp'])
    assert.deepEqual(grpRes.subjects.map((s) => s.key), ['topic:tea'])
    assert.equal(grpRes.signals.length, 4)

    // 严格零原始状态数值泄露
    const serialized = JSON.stringify(grpRes)
    assert.equal(/\b(fatigue|energy|sleepDebt|arousal|dominance|pleasure)\b/i.test(serialized), false)
    assert.equal(/"[PAD]":/.test(serialized), false)
  } finally {
    env.cleanup()
  }
})

test('T08 LifeRunner HTTP /life/context(scope) 与 /life/topic-signals 接线正常', async () => {
  const env = makeTempEnv()
  try {
    materialize(env.stateDir, BASE_NOW)

    const store = readThoughts(env.stateDir)
    addThought(store, { id: 't_priv', content: '私密念头', now: BASE_NOW, wantsToSpeak: true, strength: 0.95, source: 'owner_dm' })
    addThought(store, { id: 't_grp', content: '本群念头', now: BASE_NOW, wantsToSpeak: true, strength: 0.8, source: 'group:3000000003' })
    addThought(store, { id: 't_pub', content: '公开念头', now: BASE_NOW, wantsToSpeak: false, strength: 0.6, source: 'self' })
    writeThoughts(env.stateDir, store)

    writeInterests(env.stateDir, {
      version: 1,
      scores: { 吉他: { score: 0.72, count: 2 } },
    })

    const runner = new LifeRunner({
      stateDir: env.stateDir,
      logDir: env.logDir,
      memoryDbPath: env.dbPath,
      port: 0,
      disableLock: true,
      clock: () => BASE_NOW,
    })
    const addr = await runner.start()
    try {
      // 1. 不带 scope 的 /life/context 保持原行为
      const ctxDefault = await httpJson(`http://${addr.host}:${addr.port}/life/context`)
      assert.equal(ctxDefault.status, 200)
      assert.equal(ctxDefault.body.thoughts[0].id, 't_priv')

      // 2. 带 scope 的 /life/context 过滤 owner_private 并附带 visibility
      const ctxScoped = await httpJson(`http://${addr.host}:${addr.port}/life/context?scope=group:3000000003`)
      assert.equal(ctxScoped.status, 200)
      assert.deepEqual(ctxScoped.body.thoughts.map((t) => t.id), ['t_grp', 't_pub'])
      assert.equal(ctxScoped.body.thoughts[0].visibility, 'group:3000000003')
      assert.equal(ctxScoped.body.thoughts[1].visibility, 'public')

      // 3. /life/topic-signals
      const sigRes = await httpJson(`http://${addr.host}:${addr.port}/life/topic-signals?scope=group:3000000003`)
      assert.equal(sigRes.status, 200)
      assert.equal(sigRes.body.ok, true)
      assert.equal(sigRes.body.scope, 'group:3000000003')
      assert.deepEqual(sigRes.body.thoughts.map((t) => t.id), ['t_grp', 't_pub'])
      assert.deepEqual(sigRes.body.interests.map((i) => i.text), ['吉他'])
      const raw = JSON.stringify(sigRes.body)
      assert.equal(/\b(fatigue|energy|sleepDebt|arousal|dominance|pleasure)\b/i.test(raw), false)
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
