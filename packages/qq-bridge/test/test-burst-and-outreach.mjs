import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  BURST_DEFAULTS,
  normalizeBurstConfig,
  planBurstChunks,
  resolveBurstForEnvelope,
  splitBurst,
} from '../lib/burst.mjs'
import {
  OwnerOutreachLedger,
  createOwnerOutreach,
  normalizeOwnerOutreachConfig,
} from '../lib/owner-outreach.mjs'

// ---------------------------------------------------------------- burst
// 1. 默认 splitOnNewline=false → 与旧行为一致
assert.equal(BURST_DEFAULTS.splitOnNewline, undefined, '新字段不在默认值里（默认等于旧行为）')
assert.equal(BURST_DEFAULTS.privateMaxChunks, undefined)
const oldStyle = '好的。\n我知道了。\n明天见。\n晚安。'
const oldOut = splitBurst(oldStyle, { maxChunks: 2, maxCharsPerChunk: 60 })
assert.equal(oldOut.length, 1, '短话在旧模式下仍然合成 1 条')

// 2. splitOnNewline=true：几行发几条
const four = '你在吗\n我刚看到个好玩的\n发你看看\n等我一下'
const freeOut = splitBurst(four, { maxChunks: 8, maxCharsPerChunk: 80, splitOnNewline: true })
assert.deepEqual(freeOut, ['你在吗', '我刚看到个好玩的', '发你看看', '等我一下'])

// 3. 私聊 10 行受 8 条硬顶：多出来的并进最后一条，不丢字
const ten = Array.from({ length: 10 }, (_, i) => `第${i + 1}句`).join('\n')
const privCfg = resolveBurstForEnvelope({ splitOnNewline: true, privateMaxChunks: 8, groupMaxChunks: 4, maxCharsPerChunk: 80 }, { messageType: 'private' })
assert.equal(privCfg.maxChunks, 8)
const privOut = splitBurst(ten, privCfg)
assert.equal(privOut.length, 8)
assert.equal(privOut.join('\n').replace(/\s+/g, ''), ten.replace(/\s+/g, ''), '私聊不丢字')

// 4. 群聊 6 行受 4 条硬顶
const six = Array.from({ length: 6 }, (_, i) => `群${i + 1}`).join('\n')
const grpCfg = resolveBurstForEnvelope({ splitOnNewline: true, privateMaxChunks: 8, groupMaxChunks: 4 }, { messageType: 'group' })
assert.equal(grpCfg.maxChunks, 4)
const grpOut = splitBurst(six, grpCfg)
assert.equal(grpOut.length, 4)
assert.equal(grpOut.join('\n'), six, '群聊不丢字')

// 5. resolveBurstForEnvelope：没配上限 → 沿用 maxChunks
const plain = resolveBurstForEnvelope({ maxChunks: 3 }, { messageType: 'private' })
assert.equal(plain.maxChunks, 3)
assert.equal(normalizeBurstConfig({ privateMaxChunks: 'abc' }).privateMaxChunks ?? null, null)
assert.equal(normalizeBurstConfig({ privateMaxChunks: 8.9 }).privateMaxChunks, 8)
assert.deepEqual(
  Object.keys(normalizeBurstConfig({})).sort(),
  ['enabled', 'maxCharsPerChunk', 'maxChunks', 'maxGapMs', 'minGapMs'],
  '没配新字段时返回值与改造前同形',
)

// 6. planBurstChunks 端到端：自由分条 + 超长单行再按句切
const longLine = '这是第一句比较长的话，用来凑够字数。' + '这是第二句同样比较长的话，用来凑够字数。'.repeat(2)
const planned = planBurstChunks([`先说一句\n${longLine}`], { splitOnNewline: true, maxChunks: 6, maxCharsPerChunk: 40 })
assert.ok(planned.length >= 3, `长行应被继续切开，实际 ${planned.length}`)
assert.equal(planned.join('').replace(/\s+/g, ''), `先说一句${longLine}`.replace(/\s+/g, ''))

// 7. 空输入不抛错
assert.deepEqual(splitBurst('', { splitOnNewline: true }), [])
assert.deepEqual(splitBurst('   \n  ', { splitOnNewline: true }), [])

// ---------------------------------------------------------------- owner-outreach
function makeEnv({ ownerUin = '1000000001', config = {}, filePath = '', sendImpl = null } = {}) {
  const clockRef = { now: Date.UTC(2026, 11, 8, 2, 0, 0) }
  const sentCalls = []
  const episodes = []
  const ledger = new OwnerOutreachLedger({ filePath, clock: () => clockRef.now })
  const outreach = createOwnerOutreach({
    config,
    ledger,
    getOwnerUin: () => ownerUin,
    scrubText: (t) => ({ text: /记忆库|模块/.test(t) ? '' : t }),
    sendPrivateChunks: async (uin, text) => {
      sentCalls.push({ uin, text })
      if (sendImpl) return sendImpl(uin, text)
      const sentTexts = text.split('\n').filter(Boolean)
      return { sentIds: sentTexts.map((_, i) => String(sentCalls.length * 10 + i)), sentTexts }
    },
    recordEpisode: async (e) => {
      episodes.push(e)
    },
    clock: () => clockRef.now,
  })
  return { outreach, clockRef, sentCalls, episodes, ledger }
}

const cfg = normalizeOwnerOutreachConfig({})
assert.equal(cfg.minGapMs, 10 * 60_000)
assert.equal(cfg.maxPerHour, 3)
assert.equal(cfg.dailyCap, 12)

// 1. 正常发送多条私聊 + 写经历 + 账本持久化
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-outreach-test-'))
const ledgerFile = path.join(tmpDir, 'owner-outreach.json')
{
  const env = makeEnv({ filePath: ledgerFile })
  const r = await env.outreach.dmOwner({ text: '在吗\n刚看到个好玩的', reason: '想分享' })
  assert.equal(r.ok, true)
  assert.equal(r.target, 'owner')
  assert.equal(r.sent_count, 2)
  assert.equal(env.sentCalls.length, 1)
  assert.equal(env.sentCalls[0].uin, '1000000001')
  assert.equal(env.episodes.length, 1)
  assert.equal(env.episodes[0].conversationKey, 'qq:u1000000001')
  assert.equal(env.episodes[0].reason, '想分享')
  // 重建账本实例：次数要记得
  const ledger2 = new OwnerOutreachLedger({ filePath: ledgerFile, clock: () => env.clockRef.now })
  assert.equal(ledger2.snapshot(env.clockRef.now).dayCount, 1)
  assert.equal(ledger2.snapshot(env.clockRef.now).hourCount, 1)
}

// 2. 内部话整条被清洗拦截
{
  const env = makeEnv()
  const r = await env.outreach.dmOwner({ text: '我把这事写进记忆库了' })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'scrubbed_internal')
  assert.equal(env.sentCalls.length, 0)
}

// 3. 冷却内二次发送 → min_gap；过了冷却可再发
{
  const env = makeEnv()
  assert.equal((await env.outreach.dmOwner({ text: '第一条' })).ok, true)
  env.clockRef.now += 5 * 60_000
  const r2 = await env.outreach.dmOwner({ text: '第二条' })
  assert.equal(r2.ok, false)
  assert.equal(r2.reason, 'min_gap')
  assert.ok(r2.retry_after_sec > 0)
  env.clockRef.now += 6 * 60_000
  assert.equal((await env.outreach.dmOwner({ text: '第二条' })).ok, true)
}

// 4. 同小时第 4 次 → hourly_cap（把冷却调小，只测小时顶）
{
  const env = makeEnv({ config: { minGapMs: 1000, maxPerHour: 3, dailyCap: 50 } })
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await env.outreach.dmOwner({ text: `第${i}条` })).ok, true)
    env.clockRef.now += 5 * 60_000
  }
  const r4 = await env.outreach.dmOwner({ text: '第4条' })
  assert.equal(r4.ok, false)
  assert.equal(r4.reason, 'hourly_cap')
  // 过一小时后恢复
  env.clockRef.now += 60 * 60_000
  assert.equal((await env.outreach.dmOwner({ text: '第5条' })).ok, true)
}

// 5. 同日超 dailyCap → daily_cap；跨天恢复
{
  const env = makeEnv({ config: { minGapMs: 1000, maxPerHour: 99, dailyCap: 2 } })
  assert.equal((await env.outreach.dmOwner({ text: 'a' })).ok, true)
  env.clockRef.now += 5000
  assert.equal((await env.outreach.dmOwner({ text: 'b' })).ok, true)
  env.clockRef.now += 5000
  const r3 = await env.outreach.dmOwner({ text: 'c' })
  assert.equal(r3.ok, false)
  assert.equal(r3.reason, 'daily_cap')
  env.clockRef.now += 24 * 60 * 60_000
  assert.equal((await env.outreach.dmOwner({ text: 'd' })).ok, true)
}

// 6. 没配 owner → no_owner_uin；空文本 → empty_text；发送失败 → 不记账本
{
  const env = makeEnv({ ownerUin: '' })
  assert.equal((await env.outreach.dmOwner({ text: '你好' })).reason, 'no_owner_uin')
  const env2 = makeEnv()
  assert.equal((await env2.outreach.dmOwner({ text: '   ' })).reason, 'empty_text')
  const env3 = makeEnv({ sendImpl: async () => ({ sentIds: [], sentTexts: [] }) })
  const r = await env3.outreach.dmOwner({ text: '你好' })
  assert.equal(r.reason, 'send_failed')
  env.clockRef.now += 0
  assert.equal(env3.ledger.snapshot().dayCount, 0, '没发出去不能记次数')
  const env4 = makeEnv({ sendImpl: async () => { throw new Error('boom') } })
  const r4 = await env4.outreach.dmOwner({ text: '你好' })
  assert.equal(r4.reason, 'send_error')
}

// 7. disabled → 不发
{
  const env = makeEnv({ config: { enabled: false } })
  assert.equal((await env.outreach.dmOwner({ text: '你好' })).reason, 'disabled')
}

// 8. 账本损坏 → 当空账本，不抛错
{
  const bad = path.join(tmpDir, 'bad.json')
  fs.writeFileSync(bad, '{not json', 'utf8')
  const l = new OwnerOutreachLedger({ filePath: bad })
  assert.equal(l.snapshot().dayCount, 0)
}

fs.rmSync(tmpDir, { recursive: true, force: true })
console.log('BURST_OUTREACH_TESTS_PASSED')
