#!/usr/bin/env node
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createBridge, resolveConfig } from '../index.js'
import {
  extractEffectiveTextLen,
  isAddressedToOther,
  isTooShortForUnsolicited,
} from '../lib/group-addressing.mjs'
import { TopicWindows, hasContinuationCue } from '../lib/topic.mjs'
import { LifeClient } from '../lib/life-client.mjs'

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

async function makeTempDir(prefix = 'xc-iso-life-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

function makeGroupMsg({
  selfId = '10001',
  groupId = 90001,
  userId = 20001,
  nickname = '群友A',
  text = '大家好',
  atTargets = [],
  replyToId = '',
  messageId = 1001,
  time = 1_764_662_400,
} = {}) {
  const segments = []
  if (replyToId) segments.push({ type: 'reply', data: { id: String(replyToId) } })
  for (const target of atTargets) segments.push({ type: 'at', data: { qq: String(target) } })
  segments.push({ type: 'text', data: { text } })
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: Number(selfId),
    group_id: groupId,
    user_id: userId,
    message_id: messageId,
    time,
    sender: { user_id: userId, nickname, card: nickname },
    message: segments,
    raw_message: text,
  }
}

function makeBridgeWithStubs({
  dir,
  fetchImpl,
  dshReply = '嗯嗯好呀',
  topicDecay = {},
  interestTopic = {},
  botNames = ['小丛'],
  selfId = '10001',
  mood = {},
} = {}) {
  const dshCalls = []
  const onebotSent = []
  const lifeClient = fetchImpl
    ? new LifeClient({
        baseUrl: 'http://127.0.0.1:3090',
        fetchImpl,
        getTimeoutMs: 500,
        postTimeoutMs: 500,
      })
    : undefined

  const { config } = resolveConfig({
    selfId,
    botNames,
    ownerUins: ['99999'],
    dataDir: dir,
    dshBaseUrl: 'http://127.0.0.1:3080',
    onebotWsUrl: 'ws://127.0.0.1:3001',
    fastLane: { enabled: false },
    debounce: { enabled: false },
    autoDistill: { enabled: false },
    episodes: { enabled: false },
    proactive: { enabled: false },
    topicDecay: {
      enabled: true,
      coldStartRate: 1,
      rng: () => 0,
      ...topicDecay,
    },
    interestTopic: {
      enabled: false,
      ...interestTopic,
    },
    mood: {
      enabled: true,
      lifeUrl: fetchImpl ? 'http://127.0.0.1:3090' : '',
      sidechannel: true,
      ...mood,
    },
  })

  const bridge = createBridge({
    config,
    logger: () => {},
    lifeClient,
    dsh: {
      turn: async (payload) => {
        dshCalls.push(payload)
        return { ok: true, reply: dshReply }
      },
    },
    transport: {
      isConnected: () => true,
      call: async (action, params) => {
        onebotSent.push({ action, params })
        return { message_id: 9000 + onebotSent.length }
      },
      close: () => {},
    },
  })

  return { bridge, dshCalls, onebotSent, lifeClient }
}

// 1
test('A-01 extractEffectiveTextLen 与 isTooShortForUnsolicited 边界', () => {
  assert.equal(extractEffectiveTextLen('[图片] [表情]  ！？...'), 0)
  assert.equal(extractEffectiveTextLen('哈哈哈哈！[图片]'), 4)
  assert.equal(extractEffectiveTextLen('hello, world!'), 10)
  assert.equal(extractEffectiveTextLen('今天天气真不错'), 7)

  assert.equal(isTooShortForUnsolicited('今天天气好', 'cold'), true) // 5 < 6
  assert.equal(isTooShortForUnsolicited('今天天气真好', 'cold'), false) // 6 >= 6
  assert.equal(isTooShortForUnsolicited('好呀！', 'other_continue'), true) // 2 < 4
  assert.equal(isTooShortForUnsolicited('我也觉得', 'other_continue'), false) // 4 >= 4
})

// 2
test('A-02 isAddressedToOther 硬否决 1 (@别人) 与 2 (引用回复别人)', () => {
  assert.deepEqual(
    isAddressedToOther({ messageType: 'private', atTargets: ['20002'], text: '你好' }, { selfId: '10001' }),
    { toOther: false, reason: null },
  )

  assert.deepEqual(
    isAddressedToOther({ messageType: 'group', atTargets: ['20002'], text: '你来看一下' }, { selfId: '10001' }),
    { toOther: true, reason: 'at_other' },
  )

  assert.deepEqual(
    isAddressedToOther(
      { messageType: 'group', atTargets: [], replyToId: '888', text: '同意你的看法' },
      { selfId: '10001', fromSelf: false },
    ),
    { toOther: true, reason: 'reply_other' },
  )

  assert.deepEqual(
    isAddressedToOther(
      { messageType: 'group', atTargets: [], replyToId: '888', text: '同意你的看法' },
      { selfId: '10001', fromSelf: true },
    ),
    { toOther: false, reason: null },
  )
})

// 3
test('A-03 isAddressedToOther 硬否决 3 (呼唤近期活跃群友含叠字)', () => {
  const speakers = ['雾蓝', '阿哲', 'A', '小丛']
  // 呼唤群友本名
  assert.deepEqual(
    isAddressedToOther(
      { messageType: 'group', displayName: '群友B', text: '雾蓝你今晚打游戏吗' },
      { selfId: '10001', botNames: ['小丛'], recentSpeakers: speakers },
    ),
    { toOther: true, reason: 'call_other_speaker', target: '雾蓝' },
  )
  // 呼唤叠字变体：雾蓝 -> 雾蓝蓝
  assert.deepEqual(
    isAddressedToOther(
      { messageType: 'group', displayName: '群友B', text: '雾蓝蓝在不在呀' },
      { selfId: '10001', botNames: ['小丛'], recentSpeakers: speakers },
    ),
    { toOther: true, reason: 'call_other_speaker', target: '雾蓝' },
  )
  // 整句提及 botNames 时不否决
  assert.deepEqual(
    isAddressedToOther(
      { messageType: 'group', displayName: '群友B', text: '雾蓝你看小丛也这么说' },
      { selfId: '10001', botNames: ['小丛'], recentSpeakers: speakers },
    ),
    { toOther: false, reason: null },
  )
  // 当前发言人自己喊自己或单字名不误伤
  assert.deepEqual(
    isAddressedToOther(
      { messageType: 'group', displayName: '雾蓝', text: '雾蓝今天好累' },
      { selfId: '10001', botNames: ['小丛'], recentSpeakers: speakers },
    ),
    { toOther: false, reason: null },
  )
})

// 4
test('A-04 hasContinuationCue 与 TopicWindows.inspect requireOverlap', () => {
  assert.equal(hasContinuationCue('那好吧？', ['今晚去吃火锅']), true)
  assert.equal(hasContinuationCue('那好吧？', ['今晚去吃火锅'], undefined, { requireOverlap: true }), false)
  assert.equal(hasContinuationCue('火锅我也想吃', ['今晚去吃火锅'], undefined, { requireOverlap: true }), true)

  let now = 1_000_000
  const tw = new TopicWindows({
    enabled: true,
    allowOtherSenders: true,
    now: () => now,
  })
  tw.noteReply({
    conversationKey: 'qq:g90001',
    senderUin: '20001',
    text: '今晚去吃火锅吗',
    replyText: '听起来不错呀',
    now,
    explicit: true,
  })
  now += 5_000
  // 其他人只发了“为什么？”无词重叠 → 不能接话（回到 cold）
  const noOverlap = tw.inspect({ conversationKey: 'qq:g90001', senderUin: '20002', text: '为什么？', now })
  assert.equal(noOverlap.mode, 'cold')
  assert.equal(noOverlap.reason, 'sender_changed_no_cue')

  // 其他人发了带词重叠的句子 → continue 且 otherSender: true
  const withOverlap = tw.inspect({ conversationKey: 'qq:g90001', senderUin: '20002', text: '火锅去哪家吃', now })
  assert.equal(withOverlap.mode, 'continue')
  assert.equal(withOverlap.otherSender, true)
})

// 5
test('A-05 桥级隔离：@别人 / 引用别人 / 喊群友名字 跳过 interestTopic 与 topicGateFor', async () => {
  const dir = await makeTempDir()
  let signalCalls = 0
  const { bridge, dshCalls } = makeBridgeWithStubs({
    dir,
    interestTopic: { enabled: true, groups: ['90001'] },
    fetchImpl: async (url) => {
      if (url.includes('/life/topic-signals')) {
        signalCalls += 1
        return { ok: true, json: async () => ({ ok: true, scope: 'group:90001', signals: [{ term: '火锅', weight: 0.9 }] }) }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    },
  })

  try {
    // 1) @别人
    const r1 = await bridge.handleEvent(makeGroupMsg({ atTargets: ['20002'], text: '快看这个火锅店', messageId: 1 }))
    assert.equal(r1.verdict, 'listened')
    assert.equal(r1.reason, 'addressed_to_other:at_other')
    assert.equal(signalCalls, 0)

    // 2) 群友雾蓝先发一条普通话，记录到 activity
    await bridge.handleEvent(makeGroupMsg({ userId: 20002, nickname: '雾蓝', text: '我刚下班', messageId: 2 }))
    signalCalls = 0
    // 另一人引用雾蓝的消息（非自己发）
    const r3 = await bridge.handleEvent(makeGroupMsg({ userId: 20003, nickname: '阿哲', replyToId: '2', text: '辛苦了吃火锅去', messageId: 3 }))
    assert.equal(r3.verdict, 'listened')
    assert.equal(r3.reason, 'addressed_to_other:reply_other')

    // 3) 呼唤近期活跃群友“雾蓝蓝”
    const r4 = await bridge.handleEvent(makeGroupMsg({ userId: 20003, nickname: '阿哲', text: '雾蓝蓝今晚吃火锅吗', messageId: 4 }))
    assert.equal(r4.verdict, 'listened')
    assert.equal(r4.reason, 'addressed_to_other:call_other_speaker')

    assert.equal(dshCalls.length, 0)
    assert.equal(signalCalls, 0)
  } finally {
    await bridge.stop()
  }
})

// 6
test('A-06 桥级短消息拦截：cold (<6) 与 other_continue (<4) 且不触发冷却', async () => {
  const dir = await makeTempDir()
  const { bridge, dshCalls } = makeBridgeWithStubs({
    dir,
    topicDecay: {
      enabled: true,
      allowOtherSenders: true,
      coldStartRate: 1,
      rng: () => 0,
    },
  })

  try {
    // cold < 6
    const r1 = await bridge.handleEvent(makeGroupMsg({ userId: 20001, text: '嗯嗯好呀！', messageId: 11 }))
    assert.equal(r1.verdict, 'listened')
    assert.equal(r1.reason, 'too_short_cold')
    assert.equal(r1.topic?.cooldownStarted, false)

    // 先由 20001 显式 @ 开启话题
    await bridge.handleEvent(
      makeGroupMsg({ userId: 20001, atTargets: ['10001'], text: '今晚吃火锅吗', messageId: 12 }),
    )
    assert.equal(dshCalls.length, 1)

    // 另一人 20002 接话但有效字数 < 4（“火锅？”有效长度=2）
    const r2 = await bridge.handleEvent(makeGroupMsg({ userId: 20002, text: '火锅？', messageId: 13 }))
    assert.equal(r2.verdict, 'listened')
    assert.equal(r2.reason, 'too_short_other_continue')
    assert.equal(r2.topic?.cooldownStarted, false)
    assert.equal(dshCalls.length, 1)
  } finally {
    await bridge.stop()
  }
})

// 7
test('A-07 桥级非显式唤醒放行注入 [群聊判断]，显式唤醒不注入', async () => {
  const dir = await makeTempDir()
  const { bridge, dshCalls } = makeBridgeWithStubs({
    dir,
    topicDecay: { enabled: true, coldStartRate: 1, rng: () => 0 },
  })

  try {
    // 显式唤醒 → 不注入 [群聊判断]
    await bridge.handleEvent(
      makeGroupMsg({ userId: 20001, atTargets: ['10001'], text: '今天天气真不错呀', messageId: 21 }),
    )
    assert.equal(dshCalls.length, 1)
    assert.ok(!dshCalls[0].text.includes('[群聊判断]'))

    // 非显式唤醒且有效长度 >= 6 放行 → 注入 [群聊判断]
    await bridge.handleEvent(
      makeGroupMsg({ userId: 20002, nickname: '路人', text: '今天天气真的超级好啊', messageId: 22 }),
    )
    assert.equal(dshCalls.length, 2)
    assert.ok(dshCalls[1].text.includes('[群聊判断]'))
    assert.ok(dshCalls[1].text.includes('静静旁听'))
  } finally {
    await bridge.stop()
  }
})

// 8
test('B-01 LifeClient.getPerson 30s 缓存、200 条淘汰与异常降级', async () => {
  let now = 10_000
  let calls = 0
  let shouldFail = false
  const client = new LifeClient({
    baseUrl: 'http://127.0.0.1:3090',
    clock: () => now,
    fetchImpl: async (url) => {
      calls += 1
      if (shouldFail) throw new Error('timeout')
      const u = new URL(url)
      const ext = u.searchParams.get('externalId')
      return {
        ok: true,
        json: async () => ({
          ok: true,
          context: `熟人(${ext})`,
          person: { externalId: ext, tier: 'friend' },
        }),
      }
    },
  })

  const p1 = await client.getPerson({ externalId: '1001', displayName: '张三' })
  assert.equal(p1.context, '熟人(1001)')
  assert.equal(calls, 1)

  // 29s 内走缓存
  now += 29_000
  const p1Cached = await client.getPerson({ externalId: '1001' })
  assert.equal(p1Cached.context, '熟人(1001)')
  assert.equal(calls, 1)

  // 超过 30s 重新请求
  now += 2_000
  await client.getPerson({ externalId: '1001' })
  assert.equal(calls, 2)

  // 超过 200 条淘汰最旧
  for (let i = 0; i < 205; i += 1) {
    await client.getPerson({ externalId: String(2000 + i) })
  }
  assert.equal(client._personCache.size, 200)

  // 异常降级返回 null
  shouldFail = true
  const failed = await client.getPerson({ externalId: '9999', bypassCache: true })
  assert.equal(failed, null)
})

// 9
test('B-02 LifeClient.recordInteraction 清缓存与失败静默降级', async () => {
  let shouldFail = false
  let interactPayload = null
  const client = new LifeClient({
    baseUrl: 'http://127.0.0.1:3090',
    fetchImpl: async (url, init) => {
      if (shouldFail) throw new Error('ECONNREFUSED')
      if (url.includes('/life/person/interact')) {
        interactPayload = JSON.parse(init.body)
        return { ok: true, json: async () => ({ ok: true }) }
      }
      return { ok: true, json: async () => ({ ok: true, context: '朋友' }) }
    },
  })

  await client.getPerson({ externalId: '5001' })
  assert.equal(client._personCache.has('qq:5001'), true)

  const res = await client.recordInteraction({
    externalId: '5001',
    displayName: '阿哲',
    positive: true,
    note: '聊得很开心',
  })
  assert.equal(res.ok, true)
  assert.equal(client._personCache.has('qq:5001'), false)
  assert.equal(interactPayload.channel, 'qq')
  assert.equal(interactPayload.externalId, '5001')
  assert.equal(interactPayload.positive, true)

  shouldFail = true
  const errRes = await client.recordInteraction({ externalId: '5001', positive: false })
  assert.deepEqual(errRes, { ok: false })
})

// 10
test('B-03 桥级关系同步：noteRelationSignals 调 recordInteraction 且 prompt 注入 [人物关系]', async () => {
  const dir = await makeTempDir()
  const interactions = []
  const { bridge, dshCalls } = makeBridgeWithStubs({
    dir,
    fetchImpl: async (url, init) => {
      if (url.includes('/life/person/interact')) {
        interactions.push(JSON.parse(init.body))
        return { ok: true, json: async () => ({ ok: true }) }
      }
      if (url.includes('/life/person?')) {
        return { ok: true, json: async () => ({ ok: true, context: '她是群里的老朋友，常一起聊猫' }) }
      }
      if (url.endsWith('/state')) {
        return { ok: true, json: async () => ({ ok: true, mood: { moodScore: 0, moodBand: 'calm' } }) }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    },
  })

  try {
    // 1) @ 她，触发 buildPromptText 注入 [人物关系]，并记下 pendingFollowUp
    await bridge.handleEvent(makeGroupMsg({ userId: 20001, nickname: '小王', atTargets: ['10001'], text: '你好呀', messageId: 31 }))
    assert.equal(dshCalls.length, 1)
    assert.ok(dshCalls[0].text.includes('[人物关系] 她是群里的老朋友，常一起聊猫'))

    // 2) 紧接着追问 → 正向 recordInteraction
    await bridge.handleEvent(makeGroupMsg({ userId: 20001, nickname: '小王', atTargets: ['10001'], text: '今天忙吗', messageId: 32 }))
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(interactions.some((i) => i.externalId === '20001' && i.positive === true))

    // 3) 负向表达不满 → 负向 recordInteraction
    await bridge.handleEvent(makeGroupMsg({ userId: 20001, nickname: '小王', atTargets: ['10001'], text: '闭嘴吧烦死了', messageId: 33 }))
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(interactions.some((i) => i.externalId === '20001' && i.positive === false))
  } finally {
    await bridge.stop()
  }
})

// 11
test('B-04 桥级 spoken_to 事件补充 channel=qq 与 externalId', async () => {
  const dir = await makeTempDir()
  const events = []
  const { bridge } = makeBridgeWithStubs({
    dir,
    dshReply: '好哒！\n[[feel:v=0.4,c=0.5,i=0.6,r=打招呼]]',
    fetchImpl: async (url, init) => {
      if (url.endsWith('/events')) {
        events.push(JSON.parse(init.body))
        return { ok: true, json: async () => ({ ok: true, appended: 1 }) }
      }
      if (url.endsWith('/state')) {
        return { ok: true, json: async () => ({ ok: true, mood: { moodScore: 0, moodBand: 'calm' } }) }
      }
      return { ok: true, json: async () => ({ ok: true }) }
    },
  })

  try {
    await bridge.handleEvent(makeGroupMsg({ userId: 34567, nickname: '测试君', atTargets: ['10001'], text: '在吗', messageId: 41 }))
    await new Promise((r) => setTimeout(r, 20))
    const spoken = events.find((e) => e.type === 'spoken_to')
    assert.ok(spoken)
    assert.equal(spoken.channel, 'qq')
    assert.equal(spoken.externalId, '34567')
  } finally {
    await bridge.stop()
  }
})

// 12
test('B-05 情绪唯一权威源：配置 lifeUrl 后 readMood 与 moodNowAsync 绝不读旧 statePath', async () => {
  const dir = await makeTempDir()
  const legacyStatePath = path.join(dir, 'legacy-state.json')
  await fs.writeFile(legacyStatePath, JSON.stringify({ mood: 0.99 }), 'utf8')

  const { bridge } = makeBridgeWithStubs({
    dir,
    mood: { statePath: legacyStatePath },
    fetchImpl: async () => {
      throw new Error('life-runner down')
    },
  })

  try {
    // 即使旧 statePath 存在且是 0.99，配置了 lifeUrl 时 readMood 也绝不读它，直接回退 calm
    const syncMood = bridge.readMood()
    assert.equal(syncMood.band, 'calm')
    assert.equal(syncMood.source, 'fallback')

    await bridge.handleEvent(makeGroupMsg({ userId: 20001, atTargets: ['10001'], text: '你好呀', messageId: 51 }))
    const afterMood = bridge.readMood()
    assert.equal(afterMood.band, 'calm')
    assert.equal(afterMood.source, 'fallback')
  } finally {
    await bridge.stop()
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
    console.error(`FAIL  ${name}\n${err?.stack ?? err}`)
  }
}
console.log(`\nTOTAL ${tests.length}  PASS ${passed}  FAIL ${failed}`)
if (failed > 0) process.exitCode = 1
