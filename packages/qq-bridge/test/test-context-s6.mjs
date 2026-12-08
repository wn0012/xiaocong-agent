#!/usr/bin/env node
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createBridge, resolveConfig } from '../index.js'
import { LifeClient } from '../lib/life-client.mjs'

const DUMMY_DSH = { turn: async () => ({ reply: '嗯' }) }
const DUMMY_TRANSPORT = { isConnected: () => true, call: async () => ({ message_id: 1 }) }

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

async function makeTempDir(prefix = 'xc-bridge-s6-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

function makeEnvelope({ content = '今天天气真好，出去走走吗', messageType = 'private' } = {}) {
  return {
    messageType,
    conversationKey: messageType === 'private' ? 'private:20001' : 'group:90001',
    groupId: messageType === 'group' ? 90001 : null,
    senderUin: '20001',
    senderName: '主人',
    displayName: '主人',
    isOwner: true,
    claims: [],
    content,
    text: content,
    rawMessage: content,
    messageId: '1001',
    time: 1_764_662_400,
    mentionsMe: true,
  }
}

function createContextMockFetch({
  thoughts = [],
  selfHints = [],
  summaryText = '现在是 2026-12-02 星期三 下午 15:00，醒着。心境平和。',
  failContext = false,
  delayContextMs = 0,
} = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' })
    if (url.includes('/state/summary')) {
      return {
        ok: true,
        json: async () => ({ ok: true, summary: summaryText }),
      }
    }
    if (url.includes('/state')) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          state: { P: 0.2, A: 0.1, D: 0.5 },
          mood: { moodScore: 0.1, moodBand: 'calm', factor: 1 },
          traces: [],
        }),
      }
    }
    if (url.includes('/life/context')) {
      if (delayContextMs > 0) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, delayContextMs)
          init.signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(new Error('Aborted'))
          })
        })
      }
      if (failContext) {
        throw new Error('ECONNREFUSED')
      }
      return {
        ok: true,
        json: async () => ({ ok: true, thoughts, selfHints }),
      }
    }
    return { ok: false, json: async () => ({ ok: false }) }
  }
  return { fetchImpl, calls }
}

test('S6-01 LifeClient.getLifeContext 正常拉取并走 10s 缓存', async () => {
  let fakeNow = 100_000
  const { fetchImpl, calls } = createContextMockFetch({
    thoughts: [{ id: 't1', summary: '半小时前：记得问主人那本书', wantsToSpeak: true }],
    selfHints: [{ id: 's1', text: '喜欢在阳台晒太阳', evidenceIds: ['ev1'] }],
  })

  const client = new LifeClient({
    baseUrl: 'http://127.0.0.1:3090',
    fetchImpl,
    cacheTtlMs: 10_000,
    clock: () => fakeNow,
  })

  const r1 = await client.getLifeContext('书')
  assert.equal(r1.thoughts.length, 1)
  assert.equal(r1.selfHints.length, 1)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].url.includes('/life/context?topic='))

  fakeNow += 5000
  const r2 = await client.getLifeContext('书')
  assert.equal(r2.thoughts.length, 1)
  assert.equal(calls.length, 1)

  fakeNow += 6000
  await client.getLifeContext('书')
  assert.equal(calls.length, 2)
})

test('S6-02 LifeClient.getLifeContext 断线或失败时静默返回 null', async () => {
  const { fetchImpl } = createContextMockFetch({ failContext: true })
  const client = new LifeClient({
    baseUrl: 'http://127.0.0.1:3090',
    fetchImpl,
  })

  const res = await client.getLifeContext('天气')
  assert.equal(res, null)
})

test('S6-03 buildPromptText 在 [状态] 之后注入 [惦记] 与 [自知]', async () => {
  const dir = await makeTempDir()
  try {
    const { fetchImpl } = createContextMockFetch({
      thoughts: [
        { id: 't1', summary: '刚才冒出来的念头：想和主人聊聊周末去看海', wantsToSpeak: true },
      ],
      selfHints: [
        { id: 's1', text: '喜欢晴天出去散步', evidenceIds: ['e1'] },
        { id: 's2', text: '最近常在阳台上晒太阳', evidenceIds: ['e2'] },
      ],
    })
    const lifeClient = new LifeClient({ baseUrl: 'http://127.0.0.1:3090', fetchImpl })
    const bridge = createBridge({
      config: resolveConfig({
        selfId: '10001',
        stateDir: dir,
        mood: { enabled: true, lifeUrl: 'http://127.0.0.1:3090', sidechannel: true },
      }),
      lifeClient,
      dsh: DUMMY_DSH,
      transport: DUMMY_TRANSPORT,
    })

    const prompt = await bridge.buildPromptText(makeEnvelope())
    const stateIdx = prompt.indexOf('[状态]')
    const thoughtIdx = prompt.indexOf('[惦记]')
    const selfIdx = prompt.indexOf('[自知]')

    assert.ok(stateIdx >= 0)
    assert.ok(thoughtIdx > stateIdx)
    assert.ok(selfIdx > thoughtIdx)
    assert.ok(prompt.includes('想和主人聊聊周末去看海'))
    assert.ok(prompt.includes('自然顺口提起，不必硬扯'))
    assert.ok(prompt.includes('喜欢晴天出去散步；最近常在阳台上晒太阳'))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('S6-04 buildPromptText 无惦记或无命中时不注入 [惦记] / [自知]', async () => {
  const dir = await makeTempDir()
  try {
    const { fetchImpl } = createContextMockFetch({ thoughts: [], selfHints: [] })
    const lifeClient = new LifeClient({ baseUrl: 'http://127.0.0.1:3090', fetchImpl })
    const bridge = createBridge({
      config: resolveConfig({
        selfId: '10001',
        stateDir: dir,
        mood: { enabled: true, lifeUrl: 'http://127.0.0.1:3090', sidechannel: false },
      }),
      lifeClient,
      dsh: DUMMY_DSH,
      transport: DUMMY_TRANSPORT,
    })

    const prompt = await bridge.buildPromptText(makeEnvelope())
    assert.ok(prompt.includes('[状态]'))
    assert.equal(prompt.includes('[惦记]'), false)
    assert.equal(prompt.includes('[自知]'), false)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('S6-05 未配置 lifeUrl 时不请求 /life/context 且兼容原行为', async () => {
  const dir = await makeTempDir()
  try {
    const { fetchImpl, calls } = createContextMockFetch({
      thoughts: [{ id: 't1', summary: '不该出现' }],
    })
    const lifeClient = new LifeClient({ baseUrl: '', fetchImpl })
    const bridge = createBridge({
      config: resolveConfig({
        selfId: '10001',
        stateDir: dir,
        mood: { enabled: true, lifeUrl: '', statePath: path.join(dir, 'nonexistent.json') },
      }),
      lifeClient,
      dsh: DUMMY_DSH,
      transport: DUMMY_TRANSPORT,
    })

    const prompt = await bridge.buildPromptText(makeEnvelope())
    assert.equal(calls.length, 0)
    assert.equal(prompt.includes('[惦记]'), false)
    assert.equal(prompt.includes('[自知]'), false)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('S6-06 buildPromptText 严格限幅 thoughts <= 2 且 selfHints <= 3', async () => {
  const dir = await makeTempDir()
  try {
    const { fetchImpl } = createContextMockFetch({
      thoughts: [
        { id: 't1', summary: '念头一' },
        { id: 't2', summary: '念头二' },
        { id: 't3', summary: '念头三不该出现' },
      ],
      selfHints: [
        { id: 's1', text: '自知一', evidenceIds: ['e1'] },
        { id: 's2', text: '自知二', evidenceIds: ['e2'] },
        { id: 's3', text: '自知三', evidenceIds: ['e3'] },
        { id: 's4', text: '自知四不该出现', evidenceIds: ['e4'] },
      ],
    })
    const lifeClient = new LifeClient({ baseUrl: 'http://127.0.0.1:3090', fetchImpl })
    const bridge = createBridge({
      config: resolveConfig({
        selfId: '10001',
        stateDir: dir,
        mood: { enabled: true, lifeUrl: 'http://127.0.0.1:3090' },
      }),
      lifeClient,
      dsh: DUMMY_DSH,
      transport: DUMMY_TRANSPORT,
    })

    const prompt = await bridge.buildPromptText(makeEnvelope())
    assert.ok(prompt.includes('念头一；念头二'))
    assert.equal(prompt.includes('念头三不该出现'), false)
    assert.ok(prompt.includes('自知一；自知二；自知三'))
    assert.equal(prompt.includes('自知四不该出现'), false)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('S6-07 LifeClient.getLifeContext 不同 topic 独立缓存', async () => {
  const { fetchImpl, calls } = createContextMockFetch({
    thoughts: [],
    selfHints: [{ id: 's1', text: '自知', evidenceIds: ['e1'] }],
  })
  const client = new LifeClient({ baseUrl: 'http://127.0.0.1:3090', fetchImpl })
  await client.getLifeContext('猫')
  await client.getLifeContext('猫')
  await client.getLifeContext('雨')
  assert.equal(calls.length, 2)
  assert.ok(calls[0].url.includes(encodeURIComponent('猫')))
  assert.ok(calls[1].url.includes(encodeURIComponent('雨')))
})

test('S6-08 getLifeContext 超时时静默降级，buildPromptText 仍正常返回', async () => {
  const dir = await makeTempDir()
  try {
    const { fetchImpl } = createContextMockFetch({ delayContextMs: 600 })
    const lifeClient = new LifeClient({
      baseUrl: 'http://127.0.0.1:3090',
      fetchImpl,
      getTimeoutMs: 80,
    })
    const bridge = createBridge({
      config: resolveConfig({
        selfId: '10001',
        stateDir: dir,
        mood: { enabled: true, lifeUrl: 'http://127.0.0.1:3090' },
      }),
      lifeClient,
      dsh: DUMMY_DSH,
      transport: DUMMY_TRANSPORT,
    })

    const prompt = await bridge.buildPromptText(makeEnvelope())
    assert.ok(prompt.includes('[状态]'))
    assert.equal(prompt.includes('[惦记]'), false)
    assert.equal(prompt.includes('[自知]'), false)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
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
