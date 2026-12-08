// 配额改造单测（独立文件，避免和 run-tests.mjs 的并发编辑冲突）
// node test/test-quota.mjs
import { strict as assert } from 'node:assert'
import { ReplyQuota, decideSpeak } from '../lib/speak.mjs'

let pass = 0, fail = 0
const failures = []
function t(name, fn) {
  try { fn(); pass++; console.log('PASS  ' + name) }
  catch (e) { fail++; failures.push({ name, m: String(e?.message ?? e) }); console.log('FAIL  ' + name + '\n      ' + (e?.message ?? e)) }
}
const T0 = 1_000_000

t('向后兼容：canSend(now)/status(now)/record(now) 仍按全局桶工作', () => {
  const q = new ReplyQuota({ perMinute: 2, perHour: 3, now: () => T0 })
  assert.equal(q.canSend(T0), true)
  q.record(T0)
  q.record(T0)
  assert.equal(q.canSend(T0), false, '2 条/分用完')
  assert.equal(q.status(T0).minute, 2)
  assert.equal(q.status(T0).key, '*')
})

t('按会话分桶：群和私聊互不挤占', () => {
  const q = new ReplyQuota({ perMinute: 1, perHour: 10, now: () => T0 })
  q.record('qq:g1', T0)
  assert.equal(q.canSend('qq:g1', { now: T0 }), false, '群已用满')
  assert.equal(q.canSend('qq:u10001', { now: T0 }), true, '私聊不受影响')
  assert.equal(q.canSend('qq:g2', { now: T0 }), true, '另一个群也不受影响')
})

t('按会话分桶：各自计数独立', () => {
  const q = new ReplyQuota({ perMinute: 5, perHour: 20, now: () => T0 })
  q.record('qq:g1', T0); q.record('qq:g1', T0); q.record('qq:u1', T0)
  assert.equal(q.status('qq:g1', T0).minute, 2)
  assert.equal(q.status('qq:u1', T0).minute, 1)
  assert.equal(q.status('qq:g9', T0).minute, 0)
})

t('主人豁免：不受 perHour / perMinute，只受 ownerPerMinute 硬顶', () => {
  const q = new ReplyQuota({ perMinute: 3, perHour: 5, ownerPerMinute: 4, ownerPerHour: Infinity, now: () => T0 })
  // 先用掉远超普通配额的次数（模拟主人连着聊）
  for (let i = 0; i < 5; i++) q.record('qq:g1', T0)
  assert.equal(q.canSend('qq:g1', { now: T0, owner: false }), false, '普通人早超了')
  assert.equal(q.canSend('qq:g1', { now: T0, owner: true }), false, '主人也受每分钟硬顶（4 条）')
  const q2 = new ReplyQuota({ perMinute: 3, perHour: 5, ownerPerMinute: 4, now: () => T0 })
  for (let i = 0; i < 3; i++) q2.record('qq:g1', T0)
  assert.equal(q2.canSend('qq:g1', { now: T0, owner: true }), true, '主人 3 条时仍可发（硬顶 4）')
})

t('decideSpeak：主人豁免生效，且 key 分桶', () => {
  const cfg = { quietMarker: '[SILENT]', maxReplyChars: 1800 }
  const q = new ReplyQuota({ perMinute: 1, perHour: 2, ownerPerMinute: 4, now: () => T0 })
  q.record('qq:u1', T0)
  const asStranger = decideSpeak({ raw: '在的', config: cfg, quota: q, now: T0, key: 'qq:u1', owner: false })
  assert.equal(asStranger.speak, false, '普通人被配额挡')
  assert.ok(asStranger.reason.startsWith('quota:'), asStranger.reason)
  const asOwner = decideSpeak({ raw: '在的', config: cfg, quota: q, now: T0, key: 'qq:u1', owner: true })
  assert.equal(asOwner.speak, true, '主人不受每小时配额限制')
})

t('decideSpeak：ownerUnlimited=false 时主人不再豁免', () => {
  const cfg = { quietMarker: '[SILENT]', ownerUnlimited: false }
  const q = new ReplyQuota({ perMinute: 1, perHour: 1, now: () => T0 })
  q.record('qq:u1', T0)
  const r = decideSpeak({ raw: '在的', config: cfg, quota: q, now: T0, key: 'qq:u1', owner: true })
  assert.equal(r.speak, false)
})

t('静默标记仍然优先于配额', () => {
  const cfg = { quietMarker: '[SILENT]' }
  const q = new ReplyQuota({ perMinute: 9, perHour: 9, now: () => T0 })
  const r = decideSpeak({ raw: '嗯 [SILENT]', config: cfg, quota: q, now: T0, key: 'k' })
  assert.equal(r.speak, false)
  assert.equal(r.reason, 'quiet-marker')
})

t('过期戳会剪掉：一小时后额度自动恢复', () => {
  const q = new ReplyQuota({ perMinute: 1, perHour: 2, now: () => T0 })
  q.record('qq:g1', T0)
  assert.equal(q.canSend('qq:g1', { now: T0 }), false)
  assert.equal(q.canSend('qq:g1', { now: T0 + 61_000 }), true, '一分钟后就恢复')
  assert.equal(q.status('qq:g1', T0 + 61_000).hour, 1, '小时内仍计 1 条')
})

t('键过多时不无限增长（maxKeys 兜底）', () => {
  const q = new ReplyQuota({ perMinute: 5, perHour: 10, maxKeys: 3, now: () => T0 })
  for (const k of ['a', 'b', 'c', 'd', 'e']) q.record(k, T0)
  assert.ok(q.stampsByKey.size <= 4, 'size=' + q.stampsByKey.size)
})

t('脏输入防御：undefined/null/NaN 不抛错', () => {
  const q = new ReplyQuota({ now: () => T0 })
  for (const k of [undefined, null, NaN, '', 0]) {
    assert.doesNotThrow(() => q.record(k, T0))
    assert.doesNotThrow(() => q.status(k, T0))
    assert.doesNotThrow(() => q.canSend(k, { now: T0 }))
  }
})

console.log('\nTOTAL ' + (pass + fail) + '  PASS ' + pass + '  FAIL ' + fail)
if (fail > 0) { for (const f of failures) console.log('  - ' + f.name + ': ' + f.m); process.exit(1) }
