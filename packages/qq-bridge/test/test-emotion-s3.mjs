#!/usr/bin/env node
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createBridge, resolveConfig } from '../index.js'
import { extractEmotionSidechannel, fallbackFeelingFor } from '../lib/emotion-sidechannel.mjs'
import { LifeClient, relationWeightForBridge } from '../lib/life-client.mjs'

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

async function makeTempDir(prefix = 'xc-bridge-s3-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

function makeGroupAtEvent({
  selfId = '10001',
  groupId = 90001,
  userId = 20001,
  nickname = '群友A',
  text = '今天怎么样',
  messageId = 1001,
  time = 1_764_662_400,
} = {}) {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: Number(selfId),
    group_id: groupId,
    user_id: userId,
    message_id: messageId,
    time,
    sender: { user_id: userId, nickname, card: nickname },
    message: [
      { type: 'at', data: { qq: selfId } },
      { type: 'text', data: { text: ` ${text}` } },
    ],
    raw_message: `[CQ:at,qq=${selfId}] ${text}`,
  }
}

function createMockFetch({ stateData, summaryText, failAll = false, onPostEvent = null } = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
    if (failAll) {
      throw new Error('ECONNREFUSED')
    }
    if (url.endsWith('/state/summary')) {
      return {
        ok: true,
        json: async () => ({ ok: true, summary: summaryText ?? '现在是 2026-12-02 星期三 下午 15:00，醒着。头脑还算清醒，精力还算稳当，心境平和，节奏平稳。' }),
      }
    }
    if (url.endsWith('/state')) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          state: { P: -0.75, A: 0.5, D: 0.4 },
          mood: stateData?.mood ?? { moodScore: 0.8, moodBand: 'bad', factor: 0.45 },
          traces: stateData?.traces ?? [],
        }),
      }
    }
    if (url.endsWith('/events')) {
      const payload = init.body ? JSON.parse(init.body) : null
      if (onPostEvent) onPostEvent(payload)
      return {
        ok: true,
        json: async () => ({ ok: true, appended: 1 }),
      }
    }
    return { ok: false, json: async () => ({ ok: false }) }
  }
  return { fetchImpl, calls }
}

// 1. 完整侧通道格式解析与 100% 剥离
test('S3-01 侧通道完整格式解析并 100% 剥离', () => {
  const res = extractEmotionSidechannel('好吧，我知道了。\n[[feel:v=-0.65,c=0.3,i=0.8,r=被主人凶了一句]]')
  assert.equal(res.stripped, true)
  assert.equal(res.text, '好吧，我知道了。')
  assert.equal(res.feeling.goalEffect, -0.65)
  assert.equal(res.feeling.control, 0.3)
  assert.equal(res.feeling.intensity, 0.8)
  assert.equal(res.feeling.reason, '被主人凶了一句')
  assert.doesNotMatch(res.text, /feel|\[\[|\]\]/)
})

// 2. 全角标点 / 空格 / 字段缺省兼容
test('S3-02 侧通道兼容全角冒号/逗号/部分字段缺省', () => {
  const res = extractEmotionSidechannel('嗯哼～ 【【feel：v=0.4，r=被夸开心了】】')
  assert.equal(res.stripped, true)
  assert.equal(res.text, '嗯哼～')
  assert.equal(res.feeling.goalEffect, 0.4)
  assert.equal(res.feeling.control, 0.5)
  assert.equal(res.feeling.intensity, 0.45)
  assert.equal(res.feeling.reason, '被夸开心了')
})

// 3. 残缺未闭合尾巴 100% 剥离绝不泄露
test('S3-03 残缺未闭合侧通道尾巴 100% 剥离绝不泄露', () => {
  const res = extractEmotionSidechannel('先去忙吧 [[feel:v=-0.3,c=0.4,i=0.6,r=被打断')
  assert.equal(res.stripped, true)
  assert.equal(res.text, '先去忙吧')
  assert.equal(res.feeling.goalEffect, -0.3)
  assert.doesNotMatch(res.text, /feel|\[\[/)

  const brokenOnly = extractEmotionSidechannel('好的呀 [[feel')
  assert.equal(brokenOnly.stripped, true)
  assert.equal(brokenOnly.text, '好的呀')
})

// 4. 多处标记 100% 剥离且取最后有效评价
test('S3-04 多处侧通道标记 100% 剥离且取最后有效评价', () => {
  const res = extractEmotionSidechannel('第一句[[feel:v=0.1]]，第二句[[feel:v=0.7,i=0.9,r=聊得很开心]]')
  assert.equal(res.stripped, true)
  assert.equal(res.text, '第一句，第二句')
  assert.equal(res.feeling.goalEffect, 0.7)
  assert.equal(res.feeling.reason, '聊得很开心')
})

// 5. 无侧通道时零额外调用兜底
test('S3-05 fallbackFeelingFor 零额外调用给出温和默认评价', () => {
  const negOwner = fallbackFeelingFor({ dissatisfied: true, isOwner: true, text: '好吧' })
  const negOther = fallbackFeelingFor({ dissatisfied: true, isOwner: false, text: '好吧' })
  const normal = fallbackFeelingFor({ dissatisfied: false, isOwner: false, text: '今天天气不错呀' })

  assert.ok(negOwner.goalEffect < negOther.goalEffect)
  assert.ok(negOther.goalEffect < 0)
  assert.ok(normal.goalEffect > 0 && normal.intensity <= 0.3)
})

// 6. LifeClient 10s 内存缓存与失败静默降级
test('S3-06 LifeClient 缓存命中不重复请求，断线静默返回 null', async () => {
  let now = 1_000_000
  const mock = createMockFetch()
  const client = new LifeClient({
    baseUrl: 'http://127.0.0.1:3090',
    fetchImpl: mock.fetchImpl,
    clock: () => now,
    cacheTtlMs: 10_000,
  })

  const s1 = await client.getSummary()
  const s2 = await client.getSummary()
  assert.ok(s1 && s1.includes('星期三'))
  assert.equal(s1, s2)
  assert.equal(mock.calls.length, 1)

  now += 15_000
  await client.getSummary()
  assert.equal(mock.calls.length, 2)

  const broken = new LifeClient({
    baseUrl: 'http://127.0.0.1:3090',
    fetchImpl: createMockFetch({ failAll: true }).fetchImpl,
  })
  assert.equal(await broken.getState(), null)
  assert.equal(await broken.getSummary(), null)
  const postRes = await broken.postEvent({ type: 'spoken_to' })
  assert.equal(postRes.ok, false)
})

// 7. 未配置 lifeUrl 时向后兼容（不注入 [状态] / [心情标注]）
test('S3-07 未配置 mood.lifeUrl 时 buildPromptText 不注入状态与侧通道说明', async () => {
  const dir = await makeTempDir()
  try {
    const { config } = resolveConfig({
      selfId: '10001',
      ownerUins: ['10000'],
      dataDir: dir,
      mood: { enabled: true, statePath: path.join(dir, 'missing.json') },
    })
    const bridge = createBridge({
      config,
      dsh: { turn: async () => ({ reply: '你好' }) },
      transport: { isConnected: () => true, call: async () => ({}) },
    })
    const prompt = await bridge.buildPromptText({
      messageType: 'group',
      groupId: 90001,
      senderUin: '20001',
      displayName: '路人',
      text: '你好',
      isOwner: false,
      flags: [],
      atTargets: [],
      claims: [],
    })
    assert.doesNotMatch(prompt, /\[状态\]|\[心情标注\]/)
    await bridge.flush?.()
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

// 8. 启用 lifeUrl 后 buildPromptText 注入含日期星期几的 [状态] 且 readMood 使用派生心情
test('S3-08 启用 lifeUrl 后注入含日期星期几的 [状态] 且 readMood 使用 life-runner 派生心情', async () => {
  const dir = await makeTempDir()
  const mock = createMockFetch({
    stateData: { mood: { moodScore: 0.8, moodBand: 'bad', factor: 0.45 } },
    summaryText: '现在是 2026-12-02 星期三 下午 15:20，醒着。头脑还算清醒，精力还算稳当，心里有点委屈闷闷的。',
  })
  try {
    const { config } = resolveConfig({
      selfId: '10001',
      ownerUins: ['10000'],
      dataDir: dir,
      mood: { enabled: true, lifeUrl: 'http://127.0.0.1:3090', sidechannel: true },
    })
    const sent = []
    const prompts = []
    const bridge = createBridge({
      config,
      fetchImpl: mock.fetchImpl,
      dsh: {
        turn: async (req) => {
          prompts.push(req.text)
          return { reply: '嗯，怎么了' }
        },
      },
      transport: {
        isConnected: () => true,
        call: async (action, params) => {
          if (action === 'send_group_msg' || action === 'send_private_msg') {
            sent.push({ action, params })
          }
          return { message_id: 1 }
        },
      },
    })

    await bridge.handleEvent(makeGroupAtEvent({ userId: 20001, text: '在干嘛' }))
    assert.equal(prompts.length, 1)
    assert.match(prompts[0], /\[状态\] 现在是 2026-12-02 星期三 下午 15:20/)
    assert.match(prompts[0], /\[心情标注\]/)
    const mood = bridge.readMood()
    assert.equal(mood.source, 'life')
    assert.equal(mood.band, 'bad')
    assert.equal(mood.e, 0.45)
    assert.equal(sent.length, 1)
    await bridge.flush?.()
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

// 9. 回复后剥离侧通道并向 mock life-runner 发送带关系权重的 POST /events（主人 vs 陌生人权重不同）
test('S3-09 回复后剥离 [[feel:...]] 不外发，且向 life-runner 发送差异化关系权重事件', async () => {
  const dir = await makeTempDir()
  const postedEvents = []
  const mock = createMockFetch({
    onPostEvent: (ev) => postedEvents.push(ev),
  })
  try {
    const { config } = resolveConfig({
      selfId: '10001',
      ownerUins: ['10000'],
      dataDir: dir,
      mood: { enabled: true, lifeUrl: 'http://127.0.0.1:3090', sidechannel: true },
    })
    const sentTexts = []
    const bridge = createBridge({
      config,
      fetchImpl: mock.fetchImpl,
      dsh: {
        turn: async () => ({
          reply: '我知道啦！[[feel:v=0.7,c=0.8,i=0.75,r=被夸了]]',
        }),
      },
      transport: {
        isConnected: () => true,
        call: async (action, params) => {
          if (action === 'send_group_msg' || action === 'send_private_msg') {
            const text = (params.message || []).map((seg) => seg?.data?.text || '').join('')
            sentTexts.push(text)
          }
          return { message_id: sentTexts.length }
        },
      },
    })

    // 主人发言
    await bridge.handleEvent(makeGroupAtEvent({ userId: 10000, nickname: '主人', text: '今天表现不错', messageId: 1 }))
    // 陌生人发言
    await bridge.handleEvent(makeGroupAtEvent({ userId: 30001, nickname: '路人甲', text: '今天表现不错', messageId: 2 }))

    // 等待异步 postEvent 完成
    await new Promise((r) => setTimeout(r, 30))

    assert.equal(sentTexts.length, 2)
    for (const txt of sentTexts) {
      assert.equal(txt, '我知道啦！')
      assert.doesNotMatch(txt, /feel|\[\[|\]\]/)
    }

    assert.equal(postedEvents.length, 2)
    const ownerEv = postedEvents[0]
    const strangerEv = postedEvents[1]
    assert.equal(ownerEv.actor, '主人')
    assert.equal(ownerEv.reason, '被夸了')
    assert.equal(strangerEv.actor, '路人甲')
    assert.ok(ownerEv.relationWeight >= 1.3, `主人权重应 >=1.3，实际 ${ownerEv.relationWeight}`)
    assert.ok(strangerEv.relationWeight <= 0.9, `陌生人/群友权重应 <=0.9，实际 ${strangerEv.relationWeight}`)
    assert.ok(ownerEv.relationWeight > strangerEv.relationWeight)
    await bridge.flush?.()
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

// 10. 无侧通道输出时兜底上报，且 life-runner 断线时聊天照常发出不报错
test('S3-10 无侧通道兜底上报，且 life-runner 断线时聊天照常发出不报错', async () => {
  const dir = await makeTempDir()
  const brokenMock = createMockFetch({ failAll: true })
  try {
    const { config } = resolveConfig({
      selfId: '10001',
      ownerUins: ['10000'],
      dataDir: dir,
      mood: { enabled: true, lifeUrl: 'http://127.0.0.1:3090', sidechannel: true },
    })
    const sent = []
    const errors = []
    const bridge = createBridge({
      config,
      fetchImpl: brokenMock.fetchImpl,
      onError: (e) => errors.push(e),
      dsh: { turn: async () => ({ reply: '在呢，怎么了？' }) },
      transport: {
        isConnected: () => true,
        call: async (action, params) => {
          if (action === 'send_group_msg' || action === 'send_private_msg') {
            sent.push(params)
          }
          return { message_id: 99 }
        },
      },
    })

    const res = await bridge.handleEvent(makeGroupAtEvent({ userId: 20001, text: '在吗小丛', messageId: 10 }))
    assert.equal(res.verdict, 'sent')
    assert.equal(sent.length, 1)
    assert.equal(errors.length, 0)
    const mood = bridge.readMood()
    assert.equal(mood.band, 'calm')
    assert.equal(mood.e, 1)
    assert.ok(relationWeightForBridge({ isOwner: true }) > relationWeightForBridge({ tier: 'stranger' }))
    await bridge.flush?.()
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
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
