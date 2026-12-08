import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import {
  LifeRunner,
  MAX_SOCIAL_PEOPLE,
  SOCIAL_RELATIONS_FILENAME,
  STRONG_CHANNELS,
  VALID_ROLES,
  allowOwnerPrivilegeFor,
  createEmptySocialStore,
  findPersonByIdentity,
  listPeopleSummary,
  normalizeIdentityKey,
  privacyScopeFor,
  readSocialRelations,
  recordPersonInteraction,
  renderPersonContext,
  resolveTrustLevel,
  upsertPerson,
  writeSocialRelations,
} from '../index.js'

const BASE_NOW = Date.parse('2026-12-03T08:00:00.000Z')
const DAY_MS = 86_400_000

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function makeTempEnv(prefix = 'xc-social-') {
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

function httpJson(url, { method = 'GET', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body)
    const headers = payload
      ? {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(payload, 'utf8'),
        }
      : {}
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
    if (payload) req.write(payload)
    req.end()
  })
}

test('T01 常量与 normalizeIdentityKey 归一化与空值防御', () => {
  assert.equal(SOCIAL_RELATIONS_FILENAME, 'social-relations.json')
  assert.equal(MAX_SOCIAL_PEOPLE, 500)
  assert.deepEqual(VALID_ROLES, ['owner', 'family', 'close', 'friend', 'neighbor', 'group', 'stranger'])
  assert.equal(STRONG_CHANNELS.has('qq'), true)

  assert.equal(normalizeIdentityKey('QQ', ' 10001 '), 'qq:10001')
  assert.equal(normalizeIdentityKey('WeChat', 12345), 'wechat:12345')
  assert.equal(normalizeIdentityKey('', '10001'), null)
  assert.equal(normalizeIdentityKey('qq', ''), null)
  assert.equal(normalizeIdentityKey('qq', null), null)
})

test('T02 resolveTrustLevel 强通道可保留 strong，弱通道一律 weak', () => {
  assert.equal(resolveTrustLevel('qq'), 'strong')
  assert.equal(resolveTrustLevel('QQ', 'strong'), 'strong')
  assert.equal(resolveTrustLevel('qq', 'weak'), 'weak')
  assert.equal(resolveTrustLevel('wechat'), 'weak')
  assert.equal(resolveTrustLevel('wechat', 'strong'), 'weak')
  assert.equal(resolveTrustLevel('telegram', 'strong'), 'weak')
  assert.equal(resolveTrustLevel(''), 'weak')
})

test('T03 allowOwnerPrivilegeFor 弱通道永不授予 owner 权限', () => {
  const qqOwner = { channel: 'qq', externalId: '10001', role: 'owner', trustLevel: 'strong' }
  const wechatClaimedOwner = { channel: 'wechat', externalId: 'wx_fake', role: 'owner', trustLevel: 'strong' }
  const qqFriend = { channel: 'qq', externalId: '20002', role: 'friend', trustLevel: 'strong' }

  assert.equal(allowOwnerPrivilegeFor(qqOwner, { channel: 'qq' }), true)
  assert.equal(allowOwnerPrivilegeFor(qqOwner, { channel: 'qq', trustLevel: 'weak' }), false)
  assert.equal(allowOwnerPrivilegeFor(qqOwner, { channel: 'wechat' }), false)
  assert.equal(allowOwnerPrivilegeFor(wechatClaimedOwner, { channel: 'wechat', trustLevel: 'strong' }), false)
  assert.equal(allowOwnerPrivilegeFor(qqFriend, { channel: 'qq' }), false)
  assert.equal(allowOwnerPrivilegeFor(null, { channel: 'qq' }), false)
})

test('T04 findPersonByIdentity 精确匹配优先且仅凭 displayName 不可冒充 owner', () => {
  const store = createEmptySocialStore()
  upsertPerson(store, { channel: 'qq', externalId: '10001', displayName: '小主', role: 'owner' }, BASE_NOW)
  upsertPerson(store, { channel: 'wechat', externalId: 'wx_001', displayName: '邻居老王', role: 'neighbor' }, BASE_NOW)

  const exactOwner = findPersonByIdentity(store, { channel: 'qq', externalId: '10001' })
  assert.equal(exactOwner?.role, 'owner')

  // 仅凭 displayName 查找主人，必须被拒绝（返回 null）
  const spoofByName = findPersonByIdentity(store, { channel: 'wechat', displayName: '小主' })
  assert.equal(spoofByName, null)

  // 同名但非精确 ID 且在强通道也不可仅凭 displayName 冒充 owner
  const spoofSameChannel = findPersonByIdentity(store, { channel: 'qq', displayName: '小主' })
  assert.equal(spoofSameChannel, null)

  // 普通非 owner 联系人可按 displayName 匹配
  const byName = findPersonByIdentity(store, { channel: 'wechat', displayName: '邻居老王' })
  assert.equal(byName?.identityKey, 'wechat:wx_001')
})

test('T05 privacyScopeFor 严格隔离 owner_private 并覆盖各角色作用域', () => {
  const qqOwner = { channel: 'qq', externalId: '10001', role: 'owner', trustLevel: 'strong' }
  assert.equal(privacyScopeFor(qqOwner, { channel: 'qq', chatType: 'private' }), 'owner_private')
  assert.equal(privacyScopeFor(qqOwner, { channel: 'qq', chatType: 'group', chatId: '888999' }), 'group:888999')
  assert.equal(privacyScopeFor(qqOwner, { channel: 'wechat', chatType: 'private' }), 'public')

  for (const role of ['family', 'close', 'friend', 'neighbor', 'group', 'stranger']) {
    const scope = privacyScopeFor({ channel: 'qq', externalId: `id_${role}`, role, trustLevel: 'strong' }, { channel: 'qq', chatType: 'private' })
    assert.notEqual(scope, 'owner_private')
    assert.equal(scope, role)
  }
})

test('T06 renderPersonContext 输出精简上下文与安全边界提示', () => {
  const ownerCtx = renderPersonContext(
    { channel: 'qq', externalId: '10001', displayName: '阿明', role: 'owner', score: 0.9, trustLevel: 'strong', interactions: 5 },
    { channel: 'qq' },
  )
  assert.match(ownerCtx, /主人/)
  assert.match(ownerCtx, /允许主人私密语境/)

  const weakOwnerCtx = renderPersonContext(
    { channel: 'wechat', externalId: 'wx_1', displayName: '阿明', role: 'owner', score: 0.9, trustLevel: 'weak', interactions: 2 },
    { channel: 'wechat' },
  )
  assert.match(weakOwnerCtx, /弱信任/)
  assert.match(weakOwnerCtx, /严禁授予主人权限/)

  const strangerCtx = renderPersonContext(null, { channel: 'wechat', displayName: '路人甲' })
  assert.match(strangerCtx, /陌生人/)
  assert.match(strangerCtx, /严格隔离主人私密信息/)
})

test('T07 writeSocialRelations 原子写入且超 MAX_SOCIAL_PEOPLE 裁剪保留 owner 与 family', () => {
  const env = makeTempEnv()
  try {
    const store = createEmptySocialStore()
    upsertPerson(store, { channel: 'qq', externalId: '10001', displayName: '主人', role: 'owner', lastSeenAt: BASE_NOW - 30 * DAY_MS }, BASE_NOW)
    upsertPerson(store, { channel: 'qq', externalId: '10002', displayName: '姐姐', role: 'family', lastSeenAt: BASE_NOW - 29 * DAY_MS }, BASE_NOW)

    for (let i = 0; i < MAX_SOCIAL_PEOPLE + 20; i += 1) {
      upsertPerson(
        store,
        {
          channel: 'qq',
          externalId: `200${String(i).padStart(4, '0')}`,
          displayName: `路人${i}`,
          role: 'stranger',
          lastSeenAt: BASE_NOW - (MAX_SOCIAL_PEOPLE + 20 - i) * 1000,
        },
        BASE_NOW,
      )
    }

    const written = writeSocialRelations(env.stateDir, store)
    assert.equal(Object.keys(written.people).length, MAX_SOCIAL_PEOPLE)

    const reloaded = readSocialRelations(env.stateDir)
    assert.equal(Object.keys(reloaded.people).length, MAX_SOCIAL_PEOPLE)
    assert.ok(reloaded.people['qq:10001'], '应保留 owner')
    assert.ok(reloaded.people['qq:10002'], '应保留 family')
  } finally {
    env.cleanup()
  }
})

test('T08 recordPersonInteraction 记录正负互动、冷落衰减且弱通道 roleHint 不提权', () => {
  const store = createEmptySocialStore()
  const p1 = recordPersonInteraction(
    store,
    { channel: 'wechat', externalId: 'wx_99', displayName: '测试君', roleHint: 'owner', positive: true, note: '打招呼' },
    BASE_NOW,
  )
  assert.equal(p1.role, 'group') // initial stranger 0.15 + 0.14*(0.85) = 0.269 -> 晋升 group，绝不是 owner
  assert.equal(p1.trustLevel, 'weak')
  assert.equal(p1.interactions, 1)
  assert.equal(allowOwnerPrivilegeFor(p1), false)

  const scoreAfterUp = p1.score
  const p2 = recordPersonInteraction(
    store,
    { channel: 'wechat', externalId: 'wx_99', positive: false, note: '冷淡回复' },
    BASE_NOW + 10 * DAY_MS,
  )
  assert.equal(p2.interactions, 2)
  assert.ok(p2.score < scoreAfterUp, '10天冷落叠加负面互动后分值应下降')
  assert.equal(listPeopleSummary(store).length, 1)
})

test('T09 LifeRunner HTTP 路由：upsert / interact / person / relations / status', async () => {
  const env = makeTempEnv()
  const runner = new LifeRunner({
    stateDir: env.stateDir,
    logDir: env.logDir,
    port: 0,
    clock: () => BASE_NOW,
  })

  try {
    const { host, port } = await runner.start()
    const base = `http://${host}:${port}`

    const upRes = await httpJson(`${base}/life/person/upsert`, {
      method: 'POST',
      body: { channel: 'qq', externalId: '10001', displayName: '主人大大', role: 'owner' },
    })
    assert.equal(upRes.status, 200)
    assert.equal(upRes.body.ok, true)
    assert.equal(upRes.body.allowOwnerPrivilege, true)
    assert.equal(upRes.body.privacyScope, 'owner_private')

    const interactRes = await httpJson(`${base}/life/person/interact`, {
      method: 'POST',
      body: { channel: 'wechat', externalId: 'wx_friend', displayName: '微信朋友', roleHint: 'friend', positive: true },
    })
    assert.equal(interactRes.status, 200)
    assert.equal(interactRes.body.person.interactions, 1)
    assert.equal(interactRes.body.allowOwnerPrivilege, false)

    const personOwnerRes = await httpJson(`${base}/life/person?channel=qq&externalId=10001&chatType=private`)
    assert.equal(personOwnerRes.status, 200)
    assert.equal(personOwnerRes.body.found, true)
    assert.equal(personOwnerRes.body.allowOwnerPrivilege, true)
    assert.equal(personOwnerRes.body.privacyScope, 'owner_private')

    const personGroupRes = await httpJson(`${base}/life/person?channel=qq&externalId=10001&chatType=group&chatId=998877`)
    assert.equal(personGroupRes.status, 200)
    assert.equal(personGroupRes.body.privacyScope, 'group:998877')

    const relRes = await httpJson(`${base}/life/relations`)
    assert.equal(relRes.status, 200)
    assert.equal(relRes.body.count, 2)

    const statusRes = await httpJson(`${base}/life/status`)
    assert.equal(statusRes.status, 200)
    assert.equal(statusRes.body.socialRelationCount, 2)
  } finally {
    await runner.stop()
    env.cleanup()
  }
})

test('T10 POST /events 带 channel 与 externalId 自动计算 relationWeight', async () => {
  const envOwner = makeTempEnv('xc-social-owner-')
  const envStranger = makeTempEnv('xc-social-stranger-')
  const runnerOwner = new LifeRunner({ stateDir: envOwner.stateDir, logDir: envOwner.logDir, port: 0, clock: () => BASE_NOW })
  const runnerStranger = new LifeRunner({ stateDir: envStranger.stateDir, logDir: envStranger.logDir, port: 0, clock: () => BASE_NOW })

  try {
    const a1 = await runnerOwner.start()
    const a2 = await runnerStranger.start()

    await httpJson(`http://${a1.host}:${a1.port}/life/person/upsert`, {
      method: 'POST',
      body: { channel: 'qq', externalId: '10001', displayName: '主人', role: 'owner', score: 0.9 },
    })

    const resOwner = await httpJson(`http://${a1.host}:${a1.port}/events`, {
      method: 'POST',
      body: {
        type: 'spoken_to',
        channel: 'qq',
        externalId: '10001',
        goalEffect: 0.6,
        intensity: 0.6,
        actor: '主人',
        reason: '夸奖',
      },
    })
    const resStranger = await httpJson(`http://${a2.host}:${a2.port}/events`, {
      method: 'POST',
      body: {
        type: 'spoken_to',
        channel: 'wechat',
        externalId: 'wx_unknown',
        goalEffect: 0.6,
        intensity: 0.6,
        actor: '陌生人',
        reason: '夸奖',
      },
    })

    assert.equal(resOwner.status, 200)
    assert.equal(resStranger.status, 200)
    assert.ok(
      resOwner.body.state.P > resStranger.body.state.P,
      `主人自动加权后 P(${resOwner.body.state.P}) 应高于陌生人(${resStranger.body.state.P})`,
    )
  } finally {
    await runnerOwner.stop()
    await runnerStranger.stop()
    envOwner.cleanup()
    envStranger.cleanup()
  }
})

let passed = 0
let failed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (err) {
    failed += 1
    console.error(`FAIL  ${name}`)
    console.error(err)
  }
}

console.log(`\nTOTAL ${tests.length}  PASS ${passed}  FAIL ${failed}`)
if (failed > 0) process.exit(1)
