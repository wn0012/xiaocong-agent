#!/usr/bin/env node
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { apply, createBridge, resolveConfig } from '../index.js'
import {
  DEFAULT_INTEREST_TOPIC,
  INTEREST_STOPWORDS,
  InterestCooldowns,
  extractSignalTerms,
  matchInterestSignals,
  normalizeInterestTopicConfig,
} from '../lib/interest-match.mjs'
import { LifeClient } from '../lib/life-client.mjs'

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

async function makeTempDir(prefix = 'xc-interest-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

function makeFakeTransport() {
  const sent = []
  let seq = 100
  return {
    connected: true,
    sent,
    async call(action, params) {
      seq += 1
      sent.push({ action, params })
      return { message_id: `bot-${seq}` }
    },
    close() {},
  }
}

function makeFakeDsh(replyText = '这个我也挺有兴趣的') {
  const calls = []
  return {
    calls,
    async turn(input) {
      calls.push(input)
      return {
        reply: typeof replyText === 'function' ? replyText(input, calls.length) : replyText,
        sessionId: 'fake-session-interest',
      }
    },
  }
}

function makeFakeSessionMap() {
  const map = new Map()
  return {
    async getOrCreate({ messageType, groupId, userUin }) {
      const key = messageType === 'group' ? `g:${groupId}` : `u:${userUin}`
      if (!map.has(key)) map.set(key, `sess-${key}`)
      return { sessionId: map.get(key) }
    },
    all() {
      return [...map.values()]
    },
    flush() {},
  }
}

function makeGroupMsg({
  selfId = '10001',
  groupId = '3000000003',
  userId = '20001',
  nickname = '群友A',
  text = '周末想去露营',
  messageId = 1001,
  time = 1_764_662_400,
} = {}) {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: Number(selfId),
    group_id: Number(groupId),
    user_id: Number(userId),
    message_id: messageId,
    time,
    sender: { user_id: Number(userId), nickname, card: nickname },
    message: [{ type: 'text', data: { text } }],
    raw_message: text,
  }
}

function makePrivateMsg({
  selfId = '10001',
  userId = '10000',
  nickname = '主人',
  text = '最近怎么样',
  messageId = 2001,
  time = 1_764_662_400,
} = {}) {
  return {
    post_type: 'message',
    message_type: 'private',
    self_id: Number(selfId),
    user_id: Number(userId),
    message_id: messageId,
    time,
    sender: { user_id: Number(userId), nickname },
    message: [{ type: 'text', data: { text } }],
    raw_message: text,
  }
}

test('01 normalizeInterestTopicConfig：默认关闭、速率边界与合法群号过滤', () => {
  const def = normalizeInterestTopicConfig()
  assert.equal(def.enabled, false)
  assert.deepEqual(def.groups, [])
  assert.equal(def.minBoostRate, DEFAULT_INTEREST_TOPIC.minBoostRate)
  assert.equal(def.maxBoostRate, DEFAULT_INTEREST_TOPIC.maxBoostRate)

  const norm = normalizeInterestTopicConfig({
    enabled: true,
    groups: ['3000000003', 3000000003, '12', 'abc', '123456789012345678901', '999888'],
    minBoostRate: 0.4,
    maxBoostRate: 0.2,
    cooldownMs: -10,
  })
  assert.equal(norm.enabled, true)
  assert.deepEqual(norm.groups, ['3000000003', '999888'])
  assert.equal(norm.minBoostRate, 0.4)
  assert.equal(norm.maxBoostRate, 0.4)
  assert.equal(norm.cooldownMs, 0)
})

test('02 停用词防误触：高频水群词不提取也不触发匹配', () => {
  assert.equal(INTEREST_STOPWORDS.has('哈哈'), true)
  assert.equal(INTEREST_STOPWORDS.has('测试'), true)
  assert.equal(INTEREST_STOPWORDS.has('小丛'), true)

  const stopwordSignals = [
    { kind: 'topic', text: '哈哈', visibility: 'public', weight: 0.9 },
    { kind: 'topic', text: '测试', visibility: 'public', weight: 0.9 },
    { kind: 'thought', text: '今天大家觉得小丛测试怎么样', visibility: 'group', weight: 0.8 },
  ]
  assert.deepEqual(extractSignalTerms(stopwordSignals[0]), [])
  assert.deepEqual(extractSignalTerms(stopwordSignals[1]), [])

  const res1 = matchInterestSignals('哈哈哈 好的收到', stopwordSignals)
  assert.equal(res1.matched, false)

  const res2 = matchInterestSignals('今天大家觉得小丛测试可以', stopwordSignals)
  assert.equal(res2.matched, false)
})

test('03 短词大小写不敏感子串命中与长句至少 2 个非停用词 token 命中', () => {
  const signals = [
    { kind: 'topic', text: 'Rust', aliases: ['异步编程'], visibility: 'public', weight: 0.5 },
    { kind: 'thought', text: '周末想去郊外露营看星星', visibility: 'group', weight: 0.8, wantsToSpeak: true },
  ]

  // 短词大小写不敏感
  const shortHit = matchInterestSignals('最近在学 rust 语言', signals)
  assert.equal(shortHit.matched, true)
  assert.equal(shortHit.signal.kind, 'topic')
  assert.ok(shortHit.matchedTerms.some((t) => t.toLowerCase() === 'rust'))
  assert.equal(shortHit.boostRate, 0.2)

  // 长句只命中 1 个 token（如仅命中"周末"）不触发
  const singleHit = matchInterestSignals('周末在家躺平', signals)
  assert.equal(singleHit.matched, false)

  // 长句命中 >= 2 个非停用词 token（如"露营"+"星星"）触发，且含 wantsToSpeak(+0.03)
  const multiHit = matchInterestSignals('这周去露营顺便看星星吧', signals)
  assert.equal(multiHit.matched, true)
  assert.equal(multiHit.signal.kind, 'thought')
  assert.equal(multiHit.boostRate, 0.25) // 0.15 + 0.1*0.8 + 0.03 = 0.26 -> clamped to 0.25
})

test('04 owner_private 二次防线：extractSignalTerms 与 matchInterestSignals 一律丢弃', () => {
  const privateSignal = {
    kind: 'thought',
    text: '主人偷偷买的生日礼物',
    aliases: ['生日礼物'],
    visibility: 'owner_private',
    weight: 1,
    wantsToSpeak: true,
  }
  assert.deepEqual(extractSignalTerms(privateSignal), [])
  const matched = matchInterestSignals('生日礼物买好了吗', [privateSignal])
  assert.equal(matched.matched, false)
  assert.equal(matched.signal, null)
})

test('05 InterestCooldowns：5 分钟冷却边界与清理', () => {
  const cd = new InterestCooldowns()
  const t0 = 1_764_662_400_000
  assert.equal(cd.isCooling('3000000003', t0), false)
  cd.markTriggered('3000000003', t0, 300_000)
  assert.equal(cd.isCooling('3000000003', t0 + 1000), true)
  assert.equal(cd.remainingMs('3000000003', t0 + 1000), 299_000)
  assert.equal(cd.isCooling('3000000003', t0 + 300_000), false)
  assert.equal(cd.remainingMs('3000000003', t0 + 300_000), 0)
  cd.markTriggered('3000000003', t0, 300_000)
  cd.clear()
  assert.equal(cd.isCooling('3000000003', t0 + 1000), false)
})

test('06 LifeClient：scope 缓存隔离 + getTopicSignals 缓存与不可达 fail-open', async () => {
  let now = 1_000_000
  const calls = []
  const client = new LifeClient({
    baseUrl: 'http://127.0.0.1:3090',
    cacheTtlMs: 10_000,
    clock: () => now,
    fetchImpl: async (url) => {
      calls.push(url)
      if (url.includes('/life/context')) {
        const u = new URL(url)
        const scope = u.searchParams.get('scope') || 'none'
        return {
          ok: true,
          json: async () => ({
            ok: true,
            thoughts: [{ summary: `scope=${scope}` }],
            selfHints: [],
          }),
        }
      }
      if (url.includes('/life/topic-signals')) {
        const u = new URL(url)
        const scope = u.searchParams.get('scope')
        return {
          ok: true,
          json: async () => ({
            ok: true,
            scope,
            signals: [{ kind: 'topic', text: '天文望远镜', visibility: 'group', weight: 0.7 }],
          }),
        }
      }
      return { ok: false, json: async () => ({ ok: false }) }
    },
  })

  // 相同 topic、不同 scope 缓存隔离
  const c1 = await client.getLifeContext('望远镜', { scope: 'group:3000000003' })
  const c2 = await client.getLifeContext('望远镜', { scope: 'owner_private' })
  const c3 = await client.getLifeContext('望远镜', { scope: 'group:3000000003' })
  assert.equal(c1.thoughts[0].summary, 'scope=group:3000000003')
  assert.equal(c2.thoughts[0].summary, 'scope=owner_private')
  assert.equal(c3.thoughts[0].summary, 'scope=group:3000000003')
  assert.equal(calls.filter((u) => u.includes('/life/context')).length, 2)

  // 不传 scope 保持兼容
  const c4 = await client.getLifeContext('你好')
  assert.equal(c4.thoughts[0].summary, 'scope=none')
  assert.equal(calls.at(-1), 'http://127.0.0.1:3090/life/context?topic=%E4%BD%A0%E5%A5%BD')

  // getTopicSignals 缓存 TTL=60s
  const s1 = await client.getTopicSignals('group:3000000003')
  const s2 = await client.getTopicSignals('group:3000000003')
  assert.equal(s1.signals[0].text, '天文望远镜')
  assert.equal(s2.signals[0].text, '天文望远镜')
  assert.equal(calls.filter((u) => u.includes('/life/topic-signals')).length, 1)

  now += 61_000
  await client.getTopicSignals('group:3000000003')
  assert.equal(calls.filter((u) => u.includes('/life/topic-signals')).length, 2)

  // 不可达 fail-open 返回 null
  const downClient = new LifeClient({
    baseUrl: 'http://127.0.0.1:3090',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED')
    },
  })
  assert.equal(await downClient.getTopicSignals('group:3000000003'), null)
})

test('07 桥级接线：3000000003 提权 + 情绪系数 e + 5分钟冷却 + [兴趣触发] prompt 注入 + 灰度隔离', async () => {
  const dir = await makeTempDir()
  const statePath = path.join(dir, 'state.json')
  // mood=0.55 → low 档，e = 0.75
  await fs.writeFile(statePath, JSON.stringify({ mood: 0.55 }), 'utf8')

  let now = 1_764_662_400_000
  const signalCalls = []
  const contextCalls = []
  const lifeClient = new LifeClient({
    baseUrl: 'http://127.0.0.1:3090',
    clock: () => now,
    fetchImpl: async (url) => {
      if (url.includes('/life/topic-signals')) {
        signalCalls.push(url)
        return {
          ok: true,
          json: async () => ({
            ok: true,
            signals: [
              { kind: 'topic', text: '老板私有秘密', visibility: 'owner_private', weight: 1 },
              { kind: 'topic', text: '咖啡豆', visibility: 'group', weight: 0.5 },
            ],
          }),
        }
      }
      if (url.includes('/life/context')) {
        contextCalls.push(url)
        return { ok: true, json: async () => ({ ok: true, thoughts: [], selfHints: [] }) }
      }
      if (url.includes('/state/summary')) {
        return { ok: true, json: async () => ({ ok: true, summary: '精神不错' }) }
      }
      if (url.includes('/state')) {
        return { ok: true, json: async () => ({ ok: true, mood: { moodScore: 0.55, moodBand: 'low', factor: 0.75 } }) }
      }
      if (url.includes('/events')) {
        return { ok: true, json: async () => ({ ok: true }) }
      }
      return { ok: false, json: async () => ({ ok: false }) }
    },
  })

  // boostRate = 0.15 + (0.25-0.15)*0.5 = 0.20；乘以 low(e=0.75) → rate = 0.15
  // 设 rng 返回 0.10（小于 0.15 必中，但大于 coldStartRate 0.05*0.75=0.0375）
  let rollVal = 0.10
  const dsh = makeFakeDsh('手冲咖啡豆我也刚买了一包')
  const transport = makeFakeTransport()
  const { config: resolved } = resolveConfig({
    selfId: '10001',
    ownerUins: ['10000'],
    botNames: ['小丛'],
    dataDir: dir,
    topicDecay: { enabled: true, coldStartRate: 0.05, rng: () => rollVal },
    interestTopic: {
      enabled: true,
      groups: ['3000000003'],
      minBoostRate: 0.15,
      maxBoostRate: 0.25,
      cooldownMs: 300_000,
    },
    mood: { enabled: true, statePath },
    episodes: { enabled: false },
    autoDistill: { enabled: false },
    relations: { enabled: false },
    proactive: { enabled: false },
  })

  const bridge = createBridge({
    config: resolved,
    transport,
    dsh,
    sessionMap: makeFakeSessionMap(),
    lifeClient,
    clock: () => now,
  })

  // 1) 非灰度群 3000000001：不拉 topic-signals，不提权（0.10 > 0.0375 旁听）
  const outGroupRes = await bridge.handleEvent(
    makeGroupMsg({ groupId: '3000000001', text: '最近买了新咖啡豆', messageId: 1 }),
  )
  assert.equal(outGroupRes.verdict, 'listened')
  assert.equal(signalCalls.length, 0)

  // 2) 灰度群 3000000003 命中 owner_private → 二次丢弃，不提权
  const privRes = await bridge.handleEvent(
    makeGroupMsg({ groupId: '3000000003', text: '听说老板私有秘密', messageId: 2 }),
  )
  assert.equal(privRes.verdict, 'listened')
  assert.equal(signalCalls.length, 1)

  // 3) 灰度群 3000000003 命中 "咖啡豆" → boost=0.20 * e(0.75) = 0.15 > roll(0.10) → 唤醒！
  const hitRes = await bridge.handleEvent(
    makeGroupMsg({ groupId: '3000000003', text: '大家喝什么咖啡豆', messageId: 3 }),
  )
  assert.equal(hitRes.verdict, 'sent')
  assert.equal(bridge.stats.interestTopicHit, 1)
  assert.equal(hitRes.topic.interestBoosted, true)
  assert.ok(Math.abs(hitRes.topic.rate - 0.15) < 1e-9)
  assert.equal(hitRes.topic.e, 0.75)
  assert.ok(dsh.calls[0].text.includes('[兴趣触发]'))
  assert.ok(dsh.calls[0].text.includes('咖啡豆'))
  assert.ok(contextCalls.some((u) => u.includes('scope=group%3A3000000003')))

  // 4) 5 分钟冷却内（推进 60s，先让 30s topic activeWindow 过期回到 cold）→ 跳过拉取，cooling += 1
  now += 60_000
  const coolingRes = await bridge.handleEvent(
    makeGroupMsg({ groupId: '3000000003', userId: '20002', text: '我也喜欢咖啡豆', messageId: 4 }),
  )
  assert.equal(coolingRes.verdict, 'listened')
  assert.equal(bridge.stats.interestTopicCooling, 1)
  assert.equal(signalCalls.length, 1) // 冷却中未发起新请求

  // 5) 冷却过期（再推进 250s，累计 310s > 300s），设 rollVal=0.99 抽签未中 → miss += 1，且不进 topicWindows 冷却
  now += 250_000
  rollVal = 0.99
  const missRes = await bridge.handleEvent(
    makeGroupMsg({ groupId: '3000000003', userId: '20003', text: '咖啡豆涨价了', messageId: 5 }),
  )
  assert.equal(missRes.verdict, 'listened')
  assert.equal(missRes.reason, 'cold_start_miss')
  assert.equal(bridge.stats.interestTopicMiss, 1)

  // 6) 私聊 scope 验证：主人传 owner_private，陌生人传 public
  await bridge.handleEvent(makePrivateMsg({ userId: '10000', text: '主人问候', messageId: 6 }))
  await bridge.handleEvent(makePrivateMsg({ userId: '30001', text: '陌生人问候', messageId: 7 }))
  assert.ok(contextCalls.some((u) => u.includes('scope=owner_private')))
  assert.ok(contextCalls.some((u) => u.includes('scope=public')))
})

test('08 life-runner 不可达 fail-open + status/启动日志暴露 interestTopic 状态', async () => {
  const dir = await makeTempDir()
  const logs = []
  const downLife = new LifeClient({
    baseUrl: 'http://127.0.0.1:39999',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED')
    },
  })
  const { config: downResolved } = resolveConfig({
    selfId: '10001',
    dataDir: dir,
    topicDecay: { enabled: true, coldStartRate: 0.05, rng: () => 0.9 },
    interestTopic: { enabled: true, groups: ['3000000003'] },
    episodes: { enabled: false },
    autoDistill: { enabled: false },
    relations: { enabled: false },
    proactive: { enabled: false },
  })
  const bridge = createBridge({
    config: downResolved,
    transport: makeFakeTransport(),
    dsh: makeFakeDsh('ok'),
    sessionMap: makeFakeSessionMap(),
    lifeClient: downLife,
  })
  const res = await bridge.handleEvent(
    makeGroupMsg({ groupId: '3000000003', text: '咖啡豆真香', messageId: 11 }),
  )
  assert.equal(res.verdict, 'listened')
  assert.equal(bridge.stats.interestTopicHit, 0)

  const origLog = console.log
  console.log = (...args) => logs.push(args.join(' '))
  let handle
  try {
    handle = apply(
      {},
      {
        selfId: '10001',
        dataDir: dir,
        onebotWsUrl: 'ws://127.0.0.1:0',
        interestTopic: { enabled: true, groups: ['3000000003'] },
        episodes: { enabled: false },
        autoDistill: { enabled: false },
        relations: { enabled: false },
        proactive: { enabled: false },
      },
    )
    const st = handle.status()
    assert.equal(st.interest_topic.enabled, true)
    assert.deepEqual(st.interest_topic.groups, ['3000000003'])
    assert.ok(logs.some((l) => l.includes('interestTopic=on') && l.includes('groups=[3000000003]')))
  } finally {
    console.log = origLog
    handle?.stop()
  }
})

let passed = 0
let failed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (err) {
    failed += 1
    console.error(`FAIL ${name}:`, err?.stack ?? err)
  }
}
console.log(`TOTAL ${tests.length} PASS ${passed} FAIL ${failed}`)
if (failed > 0) process.exitCode = 1
