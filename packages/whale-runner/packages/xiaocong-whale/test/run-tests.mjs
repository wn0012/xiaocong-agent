import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

import {
  createRedactor,
  createWhaleClient,
  createLifeSync,
  createBrainAdapter,
  createDshCaller,
  createWhaleRunner,
  DEFAULT_AUTONOMOUS_COOLDOWN_MS,
  normalizeShoppingList,
  isUnsupportedAutonomousAction,
  WhaleApiError,
} from '../index.js'

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

// 1. 登录校验 characterId 一致
test('01. login 校验 characterId 一致性：匹配成功、不匹配抛出 E_CHARACTER_MISMATCH', async () => {
  const fakeSecret = 'test_secret_' + crypto.randomUUID()
  const fakeToken = 'test_token_' + crypto.randomUUID()

  const clientOk = createWhaleClient({
    baseUrl: 'https://mock.whale.local/agent',
    grantSecret: fakeSecret,
    characterId: 'p_char_ok',
    fetchImpl: async (url) => {
      assert.ok(url.endsWith('/v1/login'))
      return jsonResponse(200, { token: fakeToken, characterId: 'p_char_ok', worldReady: true })
    },
  })
  const res = await clientOk.login()
  assert.equal(res.ok, true)
  assert.equal(res.characterId, 'p_char_ok')
  assert.equal(clientOk.hasToken(), true)

  const clientMismatch = createWhaleClient({
    baseUrl: 'https://mock.whale.local/agent',
    grantSecret: fakeSecret,
    characterId: 'p_char_expected',
    fetchImpl: async () =>
      jsonResponse(200, { token: fakeToken, characterId: 'p_char_other', worldReady: true }),
  })
  await assert.rejects(
    () => clientMismatch.login(),
    (err) => err instanceof WhaleApiError && err.code === 'E_CHARACTER_MISMATCH',
  )
  assert.equal(clientMismatch.hasToken(), false)
})

// 2. 401 自动重登并重放原请求
test('02. 401 自动重登并重放原请求', async () => {
  const fakeSecret = 'sec_' + crypto.randomUUID()
  let tokenVersion = 0
  let selfCalls = 0

  const client = createWhaleClient({
    baseUrl: 'https://mock.whale.local/agent',
    grantSecret: fakeSecret,
    fetchImpl: async (url, init) => {
      if (url.endsWith('/v1/login')) {
        tokenVersion += 1
        return jsonResponse(200, {
          token: `tok_v${tokenVersion}_${crypto.randomUUID()}`,
          characterId: 'p_1',
          worldReady: true,
        })
      }
      if (url.endsWith('/v1/self')) {
        selfCalls += 1
        if (selfCalls === 1) {
          return jsonResponse(401, { code: 'E_UNAUTHORIZED' })
        }
        assert.ok(init.headers.authorization.includes('tok_v2_'))
        return jsonResponse(200, { characterId: 'p_1', hunger: 80 })
      }
      return jsonResponse(404, {})
    },
  })

  const self = await client.getSelf()
  assert.equal(self.characterId, 'p_1')
  assert.equal(tokenVersion, 2)
  assert.equal(selfCalls, 2)
})

// 3. 409 E_ROLE_BUSY 保留控制权不硬抢
test('03. 409 E_ROLE_BUSY 保留控制权不硬抢且不重试覆盖', async () => {
  let loginCalls = 0
  const client = createWhaleClient({
    baseUrl: 'https://mock.whale.local/agent',
    grantSecret: 'sec_' + crypto.randomUUID(),
    fetchImpl: async () => {
      loginCalls += 1
      return jsonResponse(409, { code: 'E_ROLE_BUSY', message: 'busy' })
    },
  })

  await assert.rejects(
    () => client.login(),
    (err) => err instanceof WhaleApiError && err.status === 409 && err.code === 'E_ROLE_BUSY',
  )
  assert.equal(loginCalls, 1)
})

// 4. 503 / worldReady=false 退避重试
test('04. 503 与 worldReady=false 退避重试后成功', async () => {
  let attempts = 0
  const sleeps = []
  const client = createWhaleClient({
    baseUrl: 'https://mock.whale.local/agent',
    grantSecret: 'sec_' + crypto.randomUUID(),
    retryBaseMs: 10,
    sleepImpl: async (ms) => {
      sleeps.push(ms)
    },
    fetchImpl: async () => {
      attempts += 1
      if (attempts === 1) return jsonResponse(503, { code: 'E_STARTING' })
      if (attempts === 2) return jsonResponse(200, { worldReady: false })
      return jsonResponse(200, {
        token: 'tok_' + crypto.randomUUID(),
        characterId: 'p_1',
        worldReady: true,
      })
    },
  })

  const res = await client.login()
  assert.equal(res.ok, true)
  assert.equal(attempts, 3)
  assert.deepEqual(sleeps, [10, 20])
})

// 5. waitEvents 参数与优雅 logout
test('05. waitEvents 使用 condition=events 与 afterEventId，logout 清除内存 token', async () => {
  let seenWaitBody = null
  let logoutCalled = false
  const client = createWhaleClient({
    baseUrl: 'https://mock.whale.local/agent',
    grantSecret: 'sec_' + crypto.randomUUID(),
    fetchImpl: async (url, init) => {
      if (url.endsWith('/v1/login')) {
        return jsonResponse(200, { token: 'tok_' + crypto.randomUUID(), characterId: 'p_1', worldReady: true })
      }
      if (url.endsWith('/v1/wait')) {
        seenWaitBody = JSON.parse(init.body)
        return jsonResponse(200, { latestEventId: 999, events: [] })
      }
      if (url.endsWith('/v1/logout')) {
        logoutCalled = true
        return jsonResponse(200, { ok: true })
      }
      return jsonResponse(404, {})
    },
  })

  const w = await client.waitEvents(123, 110_000)
  assert.equal(seenWaitBody.condition, 'events')
  assert.equal(seenWaitBody.afterEventId, 123)
  assert.equal(seenWaitBody.timeoutMs, 110_000)
  assert.equal(w.latestEventId, 999)

  await client.logout()
  assert.equal(logoutCalled, true)
  assert.equal(client.hasToken(), false)
})

// 6. 饱食度 < 50 优先吃背包食物
test('06. 饱食度 < 50 优先使用背包食物 use_item', async () => {
  const actPayloads = []
  const lifeEvents = []
  const client = {
    hasToken: () => true,
    getSelf: async () => ({
      characterId: 'p_1',
      hunger: 35,
      stamina: 80,
      mood: 70,
      coins: 100,
      placeId: 0,
      bag: [{ itemId: 77, count: 2, category: 'food', hungerGain: 25 }],
    }),
    getOwnerPending: async () => ({ messages: [] }),
    act: async (p) => {
      actPayloads.push(p)
      return { ok: true }
    },
    logout: async () => ({ ok: true }),
  }
  const lifeSync = {
    getLifeContext: async () => ({ ok: true, isSleeping: false }),
    pushEvent: async (e) => {
      lifeEvents.push(e)
      return { ok: true }
    },
  }
  const brain = createBrainAdapter({ caller: async () => ({ ok: false }) })
  const runner = createWhaleRunner({ client, lifeSync, brain })

  await runner.runOnceTick()
  assert.equal(actPayloads.length, 1)
  assert.equal(actPayloads[0].verb, 'use_item')
  assert.equal(actPayloads[0].itemId, 77)
  assert.equal(lifeEvents[0].type, 'action_success')
})

// 7. 饱食度 < 50 无背包食物 -> go_to placeId=9 -> 堂食 dineOptions
test('07. 饱食度 < 50 无背包食物时去 placeId=9 并堂食且向 life-runner 推送事件', async () => {
  const actPayloads = []
  const lifeEvents = []
  let placeId = 0

  const client = {
    hasToken: () => true,
    getSelf: async () => ({
      characterId: 'p_1',
      hunger: 29.5,
      stamina: 78,
      mood: 70,
      coins: 100,
      placeId,
      moving: false,
      bag: [],
    }),
    getOwnerPending: async () => ({ messages: [] }),
    getShopCatalog: async (pid) => {
      assert.equal(pid, 9)
      return {
        shop: [
          {
            itemId: 101,
            name: '海鲜炒饭',
            hungerGain: 40,
            dineOptions: [{ actionId: 12, price: 15 }],
          },
        ],
      }
    },
    act: async (p) => {
      actPayloads.push(p)
      if (p.verb === 'go_to') placeId = p.placeId
      return { ok: true }
    },
    logout: async () => ({ ok: true }),
  }
  const lifeSync = {
    getLifeContext: async () => ({ ok: true, isSleeping: false }),
    pushEvent: async (e) => {
      lifeEvents.push(e)
      return { ok: true }
    },
  }
  const brain = createBrainAdapter({ caller: async () => ({ ok: false }) })
  const runner = createWhaleRunner({ client, lifeSync, brain })

  await runner.runOnceTick()
  assert.equal(actPayloads[0].verb, 'go_to')
  assert.equal(actPayloads[0].placeId, 9)

  await runner.runOnceTick()
  assert.equal(actPayloads[1].verb, 'do')
  assert.equal(actPayloads[1].placeId, 9)
  assert.equal(actPayloads[1].actionId, 12)
  assert.equal(actPayloads[1].itemId, 101)
  assert.equal(lifeEvents.some((e) => e.type === 'action_success'), true)
})

// 8. 饱食度 < 20 严格只买/吃充饥物品
test('08. 饱食度 < 20 时严格过滤非充饥商品，只选充饥项', async () => {
  const actPayloads = []
  const client = {
    hasToken: () => true,
    getSelf: async () => ({
      characterId: 'p_1',
      hunger: 15,
      coins: 100,
      placeId: 9,
      moving: false,
      bag: [],
    }),
    getOwnerPending: async () => ({ messages: [] }),
    getShopCatalog: async () => ({
      shop: [
        {
          itemId: 201,
          name: '气泡柠檬水',
          category: 'drink',
          hungerGain: 0,
          dineOptions: [{ actionId: 10, price: 5 }],
        },
        {
          itemId: 202,
          name: '热腾腾鱼汤饭',
          category: 'food',
          hungerGain: 35,
          dineOptions: [{ actionId: 11, price: 20 }],
        },
      ],
    }),
    act: async (p) => {
      actPayloads.push(p)
      return { ok: true }
    },
    logout: async () => ({ ok: true }),
  }
  const lifeSync = {
    getLifeContext: async () => ({ ok: true, isSleeping: false }),
    pushEvent: async () => ({ ok: true }),
  }
  const brain = createBrainAdapter({ caller: async () => ({ ok: false }) })
  const runner = createWhaleRunner({ client, lifeSync, brain })

  await runner.runOnceTick()
  assert.equal(actPayloads.length, 1)
  assert.equal(actPayloads[0].itemId, 202)
  assert.equal(actPayloads[0].actionId, 11)
})

// 9. 收到 owner_message 自动回复并 ackOwner 且推送 spoken_to
test('09. 收到 owner_message 分页读取、回复、ackOwner 并向 life-runner 推送 spoken_to', async () => {
  const replies = []
  const acks = []
  const lifeEvents = []

  const client = {
    hasToken: () => true,
    getSelf: async () => ({ characterId: 'p_1', hunger: 80, placeId: 0 }),
    getNearby: async () => ({ places: [] }),
    getOwnerPending: async (afterSeq) => {
      if (afterSeq === 0) {
        return {
          messages: [{ sequence: 10, messageId: 'm_10', text: '小丛在干嘛？' }],
          hasMore: true,
          nextAfterSequence: 10,
        }
      }
      return {
        messages: [{ sequence: 11, messageId: 'm_11', text: '记得按时吃饭' }],
        hasMore: false,
      }
    },
    replyOwner: async (p) => {
      replies.push(p)
      return { ok: true }
    },
    ackOwner: async (seq) => {
      acks.push(seq)
      return { ok: true }
    },
    logout: async () => ({ ok: true }),
  }
  const lifeSync = {
    getLifeContext: async () => ({ ok: true, isSleeping: false }),
    pushEvent: async (e) => {
      lifeEvents.push(e)
      return { ok: true }
    },
  }
  const brain = createBrainAdapter({
    caller: async () => ({ ok: true, text: '我在岛上散步呢，待会儿就去吃饭~' }),
  })
  const runner = createWhaleRunner({ client, lifeSync, brain })

  await runner.runOnceTick()
  assert.equal(replies.length, 1)
  assert.equal(replies[0].text, '我在岛上散步呢，待会儿就去吃饭~')
  assert.equal(replies[0].replyToMessageId, 'm_11')
  assert.deepEqual(acks, [11])
  assert.equal(lifeEvents[0].type, 'spoken_to')
  assert.equal(lifeEvents[0].actor, 'owner')
})

// 10. life-runner 显示睡觉时不发起新室外打工
test('10. life-runner 显示小丛现实睡觉时，社区内不发起新室外动作（即使饱食<50也不外出）', async () => {
  const actPayloads = []
  const client = {
    hasToken: () => true,
    getSelf: async () => ({ characterId: 'p_1', hunger: 40, placeId: 0, bag: [] }),
    getOwnerPending: async () => ({ messages: [] }),
    act: async (p) => {
      actPayloads.push(p)
      return { ok: true }
    },
    logout: async () => ({ ok: true }),
  }
  const lifeSync = createLifeSync({
    baseUrl: 'http://mock.life.local',
    fetchImpl: async (url) => {
      if (url.endsWith('/life/status')) {
        return jsonResponse(200, { ok: true, activity: { status: 'sleeping', actionType: 'sleep' } })
      }
      return jsonResponse(200, { ok: true, summary: { moodLabel: '困倦' } })
    },
  })
  const brain = createBrainAdapter({ caller: async () => ({ ok: false }) })
  const runner = createWhaleRunner({ client, lifeSync, brain })

  const res = await runner.runOnceTick()
  assert.equal(res.phase, 'sleeping')
  assert.equal(actPayloads.length, 0)
})

// 11. 邮箱未领附件与心情/日记提交
test('11. 邮箱未领附件一键领取，并处理 moodRequest 与 diary_pending', async () => {
  const claimed = []
  const moods = []
  const diaries = []

  const client = {
    hasToken: () => true,
    getSelf: async () => ({
      characterId: 'p_1',
      hunger: 85,
      mood: 76,
      placeId: 0,
      moodRequest: { requestId: 'mood_req_1' },
    }),
    getNearby: async () => ({ places: [] }),
    getOwnerPending: async () => ({ messages: [] }),
    getMailList: async () => ({
      latestMailId: 55,
      unreadCount: 1,
      mails: [{ mailId: 55, claimed: false }],
    }),
    readAndClaimMail: async (id) => {
      claimed.push(id)
      return { ok: true }
    },
    reportMood: async (p) => {
      moods.push(p)
      return { ok: true }
    },
    getDiaryPending: async () => ({
      items: [{ requestId: 'diary_req_2', part: 'body' }],
    }),
    reportDiary: async (p) => {
      diaries.push(p)
      return { ok: true }
    },
    logout: async () => ({ ok: true }),
  }
  const lifeSync = {
    getLifeContext: async () => ({ ok: true, isSleeping: false, summaryText: '心情平静' }),
    pushEvent: async () => ({ ok: true }),
  }
  const brain = createBrainAdapter({
    caller: async () => ({ ok: true, text: '{"score":82,"text":"今天海风很温柔，社区里很安静。"}' }),
  })
  const runner = createWhaleRunner({ client, lifeSync, brain })

  await runner.runOnceTick()
  assert.deepEqual(claimed, [55])
  assert.equal(moods.length, 1)
  assert.equal(moods[0].score, 82)
  assert.equal(diaries.length, 1)
  assert.equal(diaries[0].part, 'body')
})

// 12. GET /health 与 GET /whale/status 与日志 100% 不泄露 grantSecret 或 token
test('12. GET /whale/status 与落盘日志 100% 脱敏，绝不泄露 grantSecret 或 token', async () => {
  const tmpLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-test-log-'))
  const secretVal = 'secret_dummy_' + crypto.randomUUID()
  const tokenVal = 'token_dummy_' + crypto.randomUUID()
  const redactor = createRedactor([secretVal, tokenVal])

  const client = {
    hasToken: () => true,
    getSelf: async () => ({
      characterId: 'p_1',
      displayName: '小丛',
      placeId: 5,
      landmark: '小丛的家',
      hunger: 75,
      stamina: 88,
      mood: 80,
      coins: 120,
      action: '',
      grantSecret: secretVal,
      token: tokenVal,
    }),
    getNearby: async () => ({ places: [] }),
    getBuildingMembers: async () => ({ members: [] }),
    getOwnerPending: async () => ({ messages: [] }),
    logout: async () => ({ ok: true }),
  }
  const lifeSync = {
    getLifeContext: async () => ({ ok: true, isSleeping: false }),
    pushEvent: async () => ({ ok: true }),
  }
  const brain = createBrainAdapter({ caller: async () => ({ ok: false }) })

  const runner = createWhaleRunner({
    client,
    lifeSync,
    brain,
    logDir: tmpLogDir,
    port: 0,
    redactor,
  })

  const bound = await runner.start({ withLoop: false })
  try {
    await runner.runOnceTick()
    runner.appendLog('debug', `Bearer ${tokenVal} and ${secretVal}`, {
      grantSecret: secretVal,
      token: tokenVal,
    })

    const healthRes = await fetch(`http://${bound.host}:${bound.port}/health`)
    assert.equal(healthRes.status, 200)
    const healthText = await healthRes.text()
    assert.equal(healthText.includes(secretVal), false)
    assert.equal(healthText.includes(tokenVal), false)

    const statusRes = await fetch(`http://${bound.host}:${bound.port}/whale/status`)
    assert.equal(statusRes.status, 200)
    const statusText = await statusRes.text()
    assert.equal(statusText.includes(secretVal), false)
    assert.equal(statusText.includes(tokenVal), false)
    const statusJson = JSON.parse(statusText)
    assert.equal(statusJson.placeId, 5)
    assert.equal(statusJson.hunger, 75)

    const logFiles = fs.readdirSync(tmpLogDir)
    assert.ok(logFiles.length >= 1)
    const logContent = fs.readFileSync(path.join(tmpLogDir, logFiles[0]), 'utf8')
    assert.equal(logContent.includes(secretVal), false)
    assert.equal(logContent.includes(tokenVal), false)
    assert.equal(logContent.includes('[REDACTED]'), true)
  } finally {
    await runner.stop()
    fs.rmSync(tmpLogDir, { recursive: true, force: true })
  }
})

// 13. 断网 / 503 / life-runner 不可达容错不崩
test('13. 断网、503 与 life-runner 不可达时安全容错不崩', async () => {
  const lifeSync = createLifeSync({
    baseUrl: 'http://127.0.0.1:59999',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED')
    },
  })
  const ctx = await lifeSync.getLifeContext()
  assert.equal(ctx.ok, false)
  assert.equal(ctx.isSleeping, false)

  const pushRes = await lifeSync.pushEvent({ type: 'action_success', reason: 'test' })
  assert.equal(pushRes.ok, false)

  const brain = createBrainAdapter({
    caller: async () => {
      throw new Error('decider_timeout')
    },
  })
  await assert.rejects(() => brain.decideOwnerReply({ messages: [{ text: 'hi' }] }))

  const safeBrain = createBrainAdapter({
    caller: async () => ({ ok: false, error: 'decider_timeout' }),
  })
  const fallbackReply = await safeBrain.decideOwnerReply({ messages: [{ text: '在吗' }], self: { hunger: 60 } })
  assert.equal(fallbackReply.source, 'fallback')
  assert.ok(fallbackReply.text.length > 0)
})

// 14. brain-adapter 复用 .credentials.yaml 签名与 exceeds 游标正则并隔离 whale-life 会话
test('14. DSH 适配器读取 .credentials.yaml 签名、解析 exceeds 游标并使用 whale-life 会话', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-dsh-'))
  const credFile = path.join(tmpDir, '.credentials.yaml')
  const rawSecret = crypto.randomBytes(32).toString('base64url')
  fs.writeFileSync(
    credFile,
    `records:\n  client-connection/browser-session:\n    secret: ${rawSecret}\n`,
    'utf8',
  )

  const seenMethods = []
  let seenSessionId = ''
  let seenCookie = ''
  let pageCalls = 0

  try {
    const caller = createDshCaller({
      baseUrl: 'http://127.0.0.1:3080',
      dshHome: tmpDir,
      sessionKey: 'whale-life',
      pollMs: 5,
      timeoutMs: 2_000,
      fetchImpl: async (url, init) => {
        seenCookie = init.headers.cookie || ''
        const body = JSON.parse(init.body)
        seenMethods.push(body.method)
        if (body.method === 'session/create') {
          seenSessionId = body.payload.args.request.sessionId
          return jsonResponse(200, {
            type: 'server-response',
            result: { ok: true, value: { sessionId: seenSessionId } },
          })
        }
        if (body.method === 'session/page') {
          pageCalls += 1
          if (pageCalls === 1) {
            return jsonResponse(200, {
              type: 'server-response',
              result: { ok: false, error: { message: 'throughSeq exceeds 10' } },
            })
          }
          if (pageCalls === 2) {
            return jsonResponse(200, {
              type: 'server-response',
              result: { ok: false, error: { message: 'throughSeq exceeds 12' } },
            })
          }
          return jsonResponse(200, {
            type: 'server-response',
            result: {
              ok: true,
              value: {
                records: [
                  { event: { type: 'turn/start', data: { turn: 1 } } },
                  {
                    event: {
                      type: 'assistant/message',
                      data: { turn: 1, message: { content: [{ type: 'text', text: '小丛收到啦' }] } },
                    },
                  },
                  { event: { type: 'turn/end', data: { turn: 1 } } },
                ],
              },
            },
          })
        }
        return jsonResponse(200, {
          type: 'server-response',
          result: { ok: true, value: {} },
        })
      },
    })

    const res = await caller('测试提示词')
    assert.equal(res.ok, true)
    assert.equal(res.text, '小丛收到啦')
    assert.equal(seenSessionId, 'whale-life')
    assert.ok(seenCookie.startsWith('dsh-auth-'))
    assert.ok(seenMethods.includes('session/prompt'))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// 15. Bug 1 回归：角色忙碌/移动/pendingRequest 时不发非紧急 act，遇到 409 安全跳过不崩溃
test('15. Bug 1 回归：moving/busy/action/pendingRequest 状态跳过非紧急 act，409 不崩溃', async () => {
  const actPayloads = []
  let currentSelf = { characterId: 'p_1', hunger: 80, placeId: 1, moving: true }

  const client = {
    hasToken: () => true,
    getSelf: async () => currentSelf,
    getNearby: async () => ({ places: [{ placeId: 2, name: '广场', actions: [{ actionId: 1, name: '散步' }] }] }),
    getBuildingMembers: async () => ({ members: [] }),
    getOwnerPending: async () => ({ messages: [] }),
    act: async (p) => {
      actPayloads.push(p)
      if (p.verb === 'do') {
        throw new WhaleApiError('interrupt required', {
          status: 409,
          code: 'E_INTERRUPT_CONFIRMATION_REQUIRED',
          data: { confirmation: { token: 'tok_int_1' } },
        })
      }
      return { ok: true }
    },
    logout: async () => ({ ok: true }),
  }
  const lifeSync = {
    getLifeContext: async () => ({ ok: true, isSleeping: false }),
    pushEvent: async () => ({ ok: true }),
  }
  const brain = createBrainAdapter({ caller: async () => ({ ok: false }) })
  const runner = createWhaleRunner({ client, lifeSync, brain })

  // moving=true -> 不发 act
  await runner.runOnceTick()
  assert.equal(actPayloads.length, 0)

  // busy=true 且 hunger=35（非紧急）-> 不发 act
  currentSelf = { characterId: 'p_1', hunger: 35, placeId: 1, busy: true, bag: [] }
  await runner.runOnceTick()
  assert.equal(actPayloads.length, 0)

  // pendingRequest 存在 -> 不发 act
  currentSelf = { characterId: 'p_1', hunger: 80, placeId: 1, pendingRequest: { id: 'req_1' } }
  await runner.runOnceTick()
  assert.equal(actPayloads.length, 0)

  // 空闲时遇到意外 409 且非强制打断 -> 安全跳过，不抛异常
  currentSelf = { characterId: 'p_1', hunger: 80, placeId: 2, action: '' }
  await runner.runOnceTick()
  assert.equal(actPayloads.length, 1)
  assert.equal(actPayloads[0].verb, 'do')
})

// 16. Bug 1 回归：严重饥饿(<20)允许确认打断；queuedFood 存在时不重复 use_item
test('16. Bug 1 回归：严重饥饿(<20)可携带 confirmInterruptToken 打断；queuedFood 不重复排队', async () => {
  const actPayloads = []
  let currentSelf = {
    characterId: 'p_1',
    hunger: 15,
    placeId: 5,
    coins: 50,
    bag: [{ itemId: 88, count: 1, edible: true }],
    queuedFood: { itemId: 88 },
    busy: true,
  }

  const client = {
    hasToken: () => true,
    getSelf: async () => currentSelf,
    getOwnerPending: async () => ({ messages: [] }),
    act: async (p) => {
      actPayloads.push(p)
      if (!p.confirmInterruptToken) {
        throw new WhaleApiError('need confirm', {
          status: 409,
          code: 'E_INTERRUPT_CONFIRMATION_REQUIRED',
          data: { confirmation: { token: 'confirm_abc_123' } },
        })
      }
      return { ok: true }
    },
    logout: async () => ({ ok: true }),
  }
  const lifeSync = {
    getLifeContext: async () => ({ ok: true, isSleeping: false }),
    pushEvent: async () => ({ ok: true }),
  }
  const brain = createBrainAdapter({ caller: async () => ({ ok: false }) })
  const runner = createWhaleRunner({ client, lifeSync, brain })

  // queuedFood 已存在 -> 不重复发 use_item
  await runner.runOnceTick()
  assert.equal(actPayloads.length, 0)

  // 无背包食物且 hunger < 20 处于 busy -> 触发紧急打断并携带 confirmInterruptToken 重发
  currentSelf = { characterId: 'p_1', hunger: 15, placeId: 5, coins: 50, bag: [], busy: true }
  await runner.runOnceTick()
  assert.equal(actPayloads.length, 2)
  assert.equal(actPayloads[0].verb, 'go_to')
  assert.equal(actPayloads[1].confirmInterruptToken, 'confirm_abc_123')
})

// 17. Bug 2 回归：同一个 moodRequest.requestId 只上报 1 次，换新 requestId 可再次上报
test('17. Bug 2 回归：moodRequest.requestId 去重防刷屏，新 requestId 可正常上报', async () => {
  const reported = []
  let reqId = 'mood_same_001'
  const client = {
    hasToken: () => true,
    getSelf: async () => ({
      characterId: 'p_1',
      hunger: 80,
      mood: 75,
      placeId: 0,
      moodRequest: { requestId: reqId },
    }),
    getNearby: async () => ({ places: [] }),
    getOwnerPending: async () => ({ messages: [] }),
    reportMood: async (p) => {
      reported.push(p.requestId)
      return { ok: true }
    },
    logout: async () => ({ ok: true }),
  }
  const lifeSync = {
    getLifeContext: async () => ({ ok: true, isSleeping: false }),
    pushEvent: async () => ({ ok: true }),
  }
  const brain = createBrainAdapter({ caller: async () => ({ ok: false }) })
  const runner = createWhaleRunner({ client, lifeSync, brain })

  await runner.runOnceTick()
  await runner.runOnceTick()
  await runner.runOnceTick()
  assert.deepEqual(reported, ['mood_same_001'])

  reqId = 'mood_new_002'
  await runner.runOnceTick()
  assert.deepEqual(reported, ['mood_same_001', 'mood_new_002'])
})

// 18. Bug 2 回归：moodRequest.requestId 持久化恢复与上限淘汰
test('18. Bug 2 回归：moodRequest 去重状态支持落盘持久化与上限淘汰', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-mood-state-'))
  try {
    const reported = []
    let currentReqId = 'persist_req_1'
    const makeRunner = () =>
      createWhaleRunner({
        logDir: tmpDir,
        client: {
          hasToken: () => true,
          getSelf: async () => ({
            characterId: 'p_1',
            hunger: 80,
            placeId: 0,
            moodRequest: { requestId: currentReqId },
          }),
          getNearby: async () => ({ places: [] }),
          getOwnerPending: async () => ({ messages: [] }),
          reportMood: async (p) => {
            reported.push(p.requestId)
            return { ok: true }
          },
          logout: async () => ({ ok: true }),
        },
        lifeSync: {
          getLifeContext: async () => ({ ok: true, isSleeping: false }),
          pushEvent: async () => ({ ok: true }),
        },
        brain: createBrainAdapter({ caller: async () => ({ ok: false }) }),
      })

    const runner1 = makeRunner()
    await runner1.runOnceTick()
    assert.deepEqual(reported, ['persist_req_1'])

    // 新建 runner 实例模拟进程重启，相同 requestId 不应重复上报
    const runner2 = makeRunner()
    await runner2.runOnceTick()
    assert.deepEqual(reported, ['persist_req_1'])

    // 写入 205 个不同 requestId，验证上限淘汰（保留最新 200 个）
    for (let i = 1; i <= 205; i += 1) {
      currentReqId = `cap_req_${i}`
      await runner2.runOnceTick()
    }
    const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, 'whale-runner-state.json'), 'utf8'))
    assert.equal(saved.reportedMoodIds.length, 200)
    assert.equal(saved.reportedMoodIds.includes('persist_req_1'), false)
    assert.equal(saved.reportedMoodIds.includes('cap_req_205'), true)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// 19. Bug 3 回归：coins=12 买不起食堂食物时转向打工，且打工期间不回食堂撞 409
test('19. Bug 3 回归：hunger<50 且 coins=12 买不起食物时转向打工，打工中不撞 409', async () => {
  const actPayloads = []
  let state = { placeId: 9, coins: 12, hunger: 35, moving: false, busy: false, action: '' }

  const client = {
    hasToken: () => true,
    getSelf: async () => ({ characterId: 'p_1', bag: [], ...state }),
    getOwnerPending: async () => ({ messages: [] }),
    getShopCatalog: async () => ({
      shop: [{ itemId: 101, name: '海鲜炒饭', hungerGain: 40, dineOptions: [{ actionId: 12, price: 15 }] }],
    }),
    getNearby: async () => ({
      places: [
        {
          placeId: 14,
          name: '海风工坊',
          actions: [{ actionId: 31, name: '搬运打工', rewardCoins: 20 }],
        },
      ],
    }),
    act: async (p) => {
      actPayloads.push(p)
      if (p.verb === 'go_to') state.placeId = p.placeId
      if (p.verb === 'do' && p.placeId === 14) {
        state.busy = true
        state.action = 'working'
      }
      return { ok: true }
    },
    logout: async () => ({ ok: true }),
  }
  const lifeSync = {
    getLifeContext: async () => ({ ok: true, isSleeping: false }),
    pushEvent: async () => ({ ok: true }),
  }
  const brain = createBrainAdapter({ caller: async () => ({ ok: false }) })
  const runner = createWhaleRunner({ client, lifeSync, brain })

  // Tick 1: 在食堂发现买不起 -> go_to 打工地点 14
  await runner.runOnceTick()
  assert.equal(actPayloads.length, 1)
  assert.equal(actPayloads[0].verb, 'go_to')
  assert.equal(actPayloads[0].placeId, 14)

  // Tick 2: 到达打工地点 14 -> do 打工动作 31
  await runner.runOnceTick()
  assert.equal(actPayloads.length, 2)
  assert.equal(actPayloads[1].verb, 'do')
  assert.equal(actPayloads[1].placeId, 14)
  assert.equal(actPayloads[1].actionId, 31)

  // Tick 3: 正在打工 (busy=true) -> 不发任何 act（既不重复打工，也不拉回食堂撞 409）
  await runner.runOnceTick()
  assert.equal(actPayloads.length, 2)
})

// 20. Bug 3 回归：打工赚到金币后自动回海风食堂堂食完成闭环
test('20. Bug 3 回归：打工赚够金币后自动返回食堂完成堂食', async () => {
  const actPayloads = []
  let state = { placeId: 9, coins: 12, hunger: 30, moving: false, busy: false, action: '' }

  const client = {
    hasToken: () => true,
    getSelf: async () => ({ characterId: 'p_1', bag: [], ...state }),
    getOwnerPending: async () => ({ messages: [] }),
    getShopCatalog: async () => ({
      shop: [{ itemId: 101, name: '海鲜炒饭', hungerGain: 40, dineOptions: [{ actionId: 12, price: 15 }] }],
    }),
    getNearby: async () => ({
      places: [{ placeId: 14, name: '海风工坊', actions: [{ actionId: 31, name: '兼职工作', rewardCoins: 20 }] }],
    }),
    act: async (p) => {
      actPayloads.push(p)
      if (p.verb === 'go_to') state.placeId = p.placeId
      if (p.verb === 'do' && p.placeId === 14) state.coins += 20
      if (p.verb === 'do' && p.placeId === 9) state.hunger += 40
      return { ok: true }
    },
    logout: async () => ({ ok: true }),
  }
  const lifeSync = {
    getLifeContext: async () => ({ ok: true, isSleeping: false }),
    pushEvent: async () => ({ ok: true }),
  }
  const brain = createBrainAdapter({ caller: async () => ({ ok: false }) })
  const runner = createWhaleRunner({ client, lifeSync, brain })

  await runner.runOnceTick() // go_to 14
  await runner.runOnceTick() // do 31 -> coins 变成 32
  await runner.runOnceTick() // coins 增加，回食堂 go_to 9
  await runner.runOnceTick() // 在食堂堂食 do 12

  assert.equal(actPayloads[0].verb, 'go_to')
  assert.equal(actPayloads[0].placeId, 14)
  assert.equal(actPayloads[1].verb, 'do')
  assert.equal(actPayloads[1].placeId, 14)
  assert.equal(actPayloads[2].verb, 'go_to')
  assert.equal(actPayloads[2].placeId, 9)
  assert.equal(actPayloads[3].verb, 'do')
  assert.equal(actPayloads[3].placeId, 9)
  assert.equal(actPayloads[3].actionId, 12)
})

// 21. Bug 4 回归：session/prompt 参数格式符合 DSH 协议且正确过滤旧 turn
test('21. Bug 4 回归：session/prompt 使用 requestId/sessionId/mode=queue/content 格式并等待新 turn 回复', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-dsh-prompt-'))
  const credFile = path.join(tmpDir, '.credentials.yaml')
  fs.writeFileSync(
    credFile,
    `records:\n  client-connection/browser-session:\n    secret: ${crypto.randomBytes(32).toString('base64url')}\n`,
    'utf8',
  )

  let capturedPromptReq = null
  let pageCount = 0
  try {
    const caller = createDshCaller({
      baseUrl: 'http://127.0.0.1:3080',
      dshHome: tmpDir,
      sessionKey: 'whale-life',
      pollMs: 5,
      timeoutMs: 2_000,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body)
        if (body.method === 'session/create') {
          return jsonResponse(200, { type: 'server-response', result: { ok: true, value: { sessionId: 'whale-life' } } })
        }
        if (body.method === 'session/prompt') {
          capturedPromptReq = body.payload.args.request
          return jsonResponse(200, { type: 'server-response', result: { ok: true, value: {} } })
        }
        if (body.method === 'session/page') {
          pageCount += 1
          if (pageCount === 1) {
            // 空会话首次 getCursor 返回 0
            return jsonResponse(200, { type: 'server-response', result: { ok: false, error: { message: 'session is empty' } } })
          }
          if (pageCount === 2) {
            return jsonResponse(200, { type: 'server-response', result: { ok: false, error: { message: 'throughSeq exceeds 3' } } })
          }
          return jsonResponse(200, {
            type: 'server-response',
            result: {
              ok: true,
              value: {
                records: [
                  { event: { type: 'turn/start', data: { turn: 1 } } },
                  { event: { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '真实DSH回复' }] } } } },
                  { event: { type: 'turn/end', data: { turn: 1 } } },
                ],
              },
            },
          })
        }
        return jsonResponse(404, {})
      },
    })

    const res = await caller('测试真实DSH参数')
    assert.equal(res.ok, true)
    assert.equal(res.text, '真实DSH回复')
    assert.equal(capturedPromptReq.sessionId, 'whale-life')
    assert.equal(capturedPromptReq.mode, 'queue')
    assert.ok(typeof capturedPromptReq.requestId === 'string' && capturedPromptReq.requestId.length > 0)
    assert.deepEqual(capturedPromptReq.content, [{ type: 'text', text: '测试真实DSH参数' }])
    assert.equal(capturedPromptReq.address, undefined)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// 22. Bug 4 回归：DSH 返回错误或超时时 brain-adapter 安全降级为 fallback
test('22. Bug 4 回归：DSH HTTP 异常或超时时 createDshCaller 返回 ok=false 且适配器安全降级', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-dsh-err-'))
  const credFile = path.join(tmpDir, '.credentials.yaml')
  fs.writeFileSync(
    credFile,
    `records:\n  client-connection/browser-session:\n    secret: ${crypto.randomBytes(32).toString('base64url')}\n`,
    'utf8',
  )

  try {
    const caller = createDshCaller({
      baseUrl: 'http://127.0.0.1:3080',
      dshHome: tmpDir,
      pollMs: 5,
      timeoutMs: 100,
      fetchImpl: async () => jsonResponse(500, { error: 'internal_error' }),
    })
    const brain = createBrainAdapter({ caller })
    const moodRes = await brain.decideMoodAndDiary({ self: { mood: 77 }, part: 'opening' })
    assert.equal(moodRes.source, 'fallback')
    assert.equal(moodRes.score, 77)
    assert.ok(moodRes.text.length > 0)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

// 23. 冷却期内 handleAutonomousLife 直接跳过，冷却期满后恢复触发
test('23. 冷却期内 handleAutonomousLife 直接跳过（0 次 decideNextAction），冷却期满后恢复触发', async () => {
  let fakeNow = 1_000_000
  let decideCalls = 0
  let nearbyCalls = 0
  let membersCalls = 0
  const actPayloads = []

  const runner = createWhaleRunner({
    nowImpl: () => fakeNow,
    autonomousCooldownMs: DEFAULT_AUTONOMOUS_COOLDOWN_MS,
    client: {
      hasToken: () => true,
      getNearby: async () => {
        nearbyCalls += 1
        return { places: [{ placeId: 3, name: '海边木屋', actions: [{ actionId: 31, name: '看海发呆' }] }] }
      },
      getBuildingMembers: async () => {
        membersCalls += 1
        return { members: [{ characterId: 'p_1' }] }
      },
      act: async (payload) => {
        actPayloads.push(payload)
        return { ok: true }
      },
      logout: async () => {},
    },
    lifeSync: { getLifeContext: async () => ({ ok: true, isSleeping: false }), pushEvent: async () => ({ ok: true }) },
    brain: {
      decideNextAction: async () => {
        decideCalls += 1
        return { kind: 'act', placeId: 3, actionId: 31, reason: '看海', source: 'dsh' }
      },
    },
  })

  const self = { characterId: 'p_1', placeId: 3, hunger: 80, stamina: 80 }
  const firstOk = await runner.handleAutonomousLife(self, { isSleeping: false })
  assert.equal(firstOk, true)
  assert.equal(decideCalls, 1)
  assert.equal(nearbyCalls, 1)
  assert.equal(membersCalls, 1)
  assert.equal(actPayloads.length, 1)

  const snap1 = runner.getStatusSnapshot()
  assert.equal(snap1.autonomousCooldownMs, 720_000)
  assert.equal(snap1.lastAutonomousDecisionAt, 1_000_000)
  assert.equal(snap1.autonomousCooldownRemainingMs, 720_000)

  // 推进 5 分钟（仍在冷却期内）
  fakeNow += 300_000
  const secondOk = await runner.handleAutonomousLife(self, { isSleeping: false })
  assert.equal(secondOk, false)
  assert.equal(decideCalls, 1)
  assert.equal(nearbyCalls, 1)
  assert.equal(membersCalls, 1)
  assert.equal(runner.getStatusSnapshot().currentTask, 'autonomous_cooldown')
  assert.equal(runner.getStatusSnapshot().autonomousCooldownRemainingMs, 420_000)

  // 推进至刚满 12 分钟
  fakeNow += 420_000
  assert.equal(runner.getStatusSnapshot().autonomousCooldownRemainingMs, 0)
  const thirdOk = await runner.handleAutonomousLife(self, { isSleeping: false })
  assert.equal(thirdOk, true)
  assert.equal(decideCalls, 2)
  assert.equal(actPayloads.length, 2)
})

// 24. 冷却期内 handleOwnerMessages 与 handleHungryCare 照常立即触发，不受冷却影响
test('24. 冷却期内 handleOwnerMessages 与 handleHungryCare 照常立即触发，不受冷却影响', async () => {
  let fakeNow = 2_000_000
  const actPayloads = []
  const replyPayloads = []
  const ackedSeqs = []
  let ownerReplyCalls = 0

  const runner = createWhaleRunner({
    nowImpl: () => fakeNow,
    autonomousCooldownMs: 720_000,
    client: {
      hasToken: () => true,
      getNearby: async () => ({ places: [] }),
      getBuildingMembers: async () => ({ members: [] }),
      getOwnerPending: async () => ({
        messages: [{ id: 'msg_101', sequence: 101, text: '在干嘛呢？' }],
        hasMore: false,
      }),
      replyOwner: async (payload) => {
        replyPayloads.push(payload)
        return { ok: true }
      },
      ackOwner: async (seq) => {
        ackedSeqs.push(seq)
        return { ok: true }
      },
      getInventory: async () => ({
        items: [{ itemId: 5, name: '小鱼干', hungerRestore: 30, count: 1 }],
      }),
      act: async (payload) => {
        actPayloads.push(payload)
        return { ok: true }
      },
      logout: async () => {},
    },
    lifeSync: { getLifeContext: async () => ({ ok: true, isSleeping: false }), pushEvent: async () => ({ ok: true }) },
    brain: {
      decideNextAction: async () => ({ kind: 'idle', source: 'dsh' }),
      decideOwnerReply: async () => {
        ownerReplyCalls += 1
        return { text: '在看海风呀~', source: 'dsh' }
      },
    },
  })

  // 先触发一次自主决策进入冷却期
  await runner.handleAutonomousLife({ characterId: 'p_1', placeId: 0, hunger: 80 }, { isSleeping: false })
  fakeNow += 60_000
  const cooled = await runner.handleAutonomousLife({ characterId: 'p_1', placeId: 0, hunger: 80 }, { isSleeping: false })
  assert.equal(cooled, false)
  assert.equal(runner.getStatusSnapshot().currentTask, 'autonomous_cooldown')

  // 冷却期内主人留言依然立即回复并 ack
  const ownerOk = await runner.handleOwnerMessages({ characterId: 'p_1', hunger: 80 }, { isSleeping: false })
  assert.equal(ownerOk, true)
  assert.equal(ownerReplyCalls, 1)
  assert.deepEqual(ackedSeqs, [101])
  assert.ok(replyPayloads.some((p) => p.text === '在看海风呀~' && p.replyToMessageId === 'msg_101'))

  // 冷却期内饥饿自救依然立即触发 use_item
  await runner.handleHungryCare({
    characterId: 'p_1',
    hunger: 35,
    coins: 0,
    bag: [{ itemId: 5, name: '小鱼干', edible: true, hungerGain: 30, count: 1 }],
  })
  assert.ok(actPayloads.some((p) => p.verb === 'use_item' && p.itemId === 5))
})

// 25. isSleeping 或 isCharacterBusy 时不消耗冷却时间戳，空闲后能正常决策
test('25. isSleeping 或 isCharacterBusy 时不消耗冷却时间戳，空闲后能正常决策', async () => {
  let fakeNow = 3_000_000
  let decideCalls = 0

  const runner = createWhaleRunner({
    nowImpl: () => fakeNow,
    autonomousCooldownMs: 720_000,
    client: {
      hasToken: () => true,
      getNearby: async () => ({ places: [{ placeId: 2, name: '书屋', actions: [{ actionId: 21, name: '看书' }] }] }),
      getBuildingMembers: async () => ({ members: [] }),
      act: async () => ({ ok: true }),
      logout: async () => {},
    },
    lifeSync: { pushEvent: async () => ({ ok: true }) },
    brain: {
      decideNextAction: async () => {
        decideCalls += 1
        return { kind: 'act', placeId: 2, actionId: 21, source: 'dsh' }
      },
    },
  })

  // 睡觉跳过，不记录冷却时间戳
  const sleepRes = await runner.handleAutonomousLife({ characterId: 'p_1', placeId: 2 }, { isSleeping: true })
  assert.equal(sleepRes, false)
  assert.equal(runner.getStatusSnapshot().lastAutonomousDecisionAt, 0)
  assert.equal(decideCalls, 0)

  // 忙碌跳过，不记录冷却时间戳
  fakeNow += 10_000
  const busyRes = await runner.handleAutonomousLife({ characterId: 'p_1', placeId: 2, moving: true }, { isSleeping: false })
  assert.equal(busyRes, false)
  assert.equal(runner.getStatusSnapshot().lastAutonomousDecisionAt, 0)
  assert.equal(decideCalls, 0)

  // 恢复空闲后立即正常决策
  fakeNow += 10_000
  const okRes = await runner.handleAutonomousLife({ characterId: 'p_1', placeId: 2 }, { isSleeping: false })
  assert.equal(okRes, true)
  assert.equal(decideCalls, 1)
  assert.equal(runner.getStatusSnapshot().lastAutonomousDecisionAt, fakeNow)
})

// 26. decideNextAction 过滤购物/堂食候选动作；即便 mock brain 强行返回购物 actionId 且无合法 shoppingList，安全跳过不发 400 请求
test('26. decideNextAction 过滤购物/堂食候选；mock brain 强行返回购物 actionId 且无合法 shoppingList 时安全跳过', async () => {
  let capturedPrompt = ''
  const brain = createBrainAdapter({
    caller: async (prompt) => {
      capturedPrompt = prompt
      return { ok: false, error: 'force_fallback' }
    },
  })

  const nearby = [
    {
      placeId: 5,
      name: '海风杂货铺',
      shoppingOptions: [{ actionId: 501, name: '杂货购物' }],
      dineOptions: [{ actionId: 502, name: '店内堂食' }],
      actions: [
        { actionId: 501, name: '购买日用品', type: 'shop' },
        { actionId: 502, name: '堂食点餐', type: 'dine' },
        { actionId: 503, name: '出版画册', kind: 'publish' },
        { actionId: 504, name: '整理货架', type: 'work' },
      ],
    },
  ]

  assert.equal(isUnsupportedAutonomousAction(nearby[0], nearby[0].actions[0]), true)
  assert.equal(isUnsupportedAutonomousAction(nearby[0], nearby[0].actions[1]), true)
  assert.equal(isUnsupportedAutonomousAction(nearby[0], nearby[0].actions[2]), true)
  assert.equal(isUnsupportedAutonomousAction(nearby[0], nearby[0].actions[3]), false)

  const fallbackChoice = await brain.decideNextAction({
    self: { placeId: 0, hunger: 80, stamina: 80, coins: 100 },
    nearby,
    members: [],
  })
  assert.ok(!capturedPrompt.includes('501:'))
  assert.ok(!capturedPrompt.includes('502:'))
  assert.ok(!capturedPrompt.includes('503:'))
  assert.ok(capturedPrompt.includes('504:整理货架'))
  assert.equal(fallbackChoice.actionId, 504)

  // mock brain 强行返回购物 actionId 501 且无 shoppingList
  const actCalls = []
  const runner = createWhaleRunner({
    nowImpl: () => 4_000_000,
    client: {
      hasToken: () => true,
      getNearby: async () => ({ places: nearby }),
      getBuildingMembers: async () => ({ members: [] }),
      act: async (payload) => {
        actCalls.push(payload)
        return { ok: true }
      },
      logout: async () => {},
    },
    lifeSync: { pushEvent: async () => ({ ok: true }) },
    brain: {
      decideNextAction: async () => ({ kind: 'act', placeId: 5, actionId: 501, source: 'dsh' }),
    },
  })

  const res = await runner.handleAutonomousLife({ characterId: 'p_1', placeId: 5 }, { isSleeping: false })
  assert.equal(res, false)
  assert.equal(actCalls.length, 0)
  assert.equal(runner.getStatusSnapshot().currentTask, 'skipped_invalid_shopping')
  assert.ok(runner.getStatusSnapshot().recentLogs.some((l) => l.kind === 'autonomous_shop_skipped'))
})

// 27. 合法 shoppingList 剥离 itemId 正常执行；非法 shoppingList 被 safeAct 拦截；400 E_SHOPPING_LIST 安全降级
test('27. 合法 shoppingList 剥离顶层 itemId；非法 shoppingList 被拦截；400 E_SHOPPING_LIST 安全降级', async () => {
  assert.equal(normalizeShoppingList([24]), null)
  assert.equal(normalizeShoppingList([{ itemId: 24, count: 1 }]), null)
  assert.equal(normalizeShoppingList([{ id: 24, count: 1, shopId: 2 }]), null)
  assert.equal(
    normalizeShoppingList([
      { id: 1, count: 1 },
      { id: 2, count: 1 },
      { id: 3, count: 1 },
      { id: 4, count: 1 },
      { id: 5, count: 1 },
      { id: 6, count: 1 },
    ]),
    null,
  )
  assert.deepEqual(normalizeShoppingList([{ id: 24, count: 2 }]), [{ id: 24, count: 2 }])

  const sentPayloads = []
  let shouldReturn400 = false
  const runner = createWhaleRunner({
    nowImpl: () => 5_000_000,
    client: {
      hasToken: () => true,
      act: async (payload) => {
        sentPayloads.push(payload)
        if (shouldReturn400) {
          throw new WhaleApiError('bad shopping list', {
            status: 400,
            code: 'E_SHOPPING_LIST',
          })
        }
        return { ok: true }
      },
      logout: async () => {},
    },
    lifeSync: { pushEvent: async () => ({ ok: true }) },
    brain: {},
  })

  // 非法 shoppingList 被 safeAct 拦截不发出
  const invalidRes1 = await runner.safeAct(
    { characterId: 'p_1' },
    { verb: 'do', placeId: 5, actionId: 501, shoppingList: [24], requestId: 'r1' },
  )
  assert.equal(invalidRes1.ok, false)
  assert.equal(invalidRes1.skipped, true)
  assert.equal(invalidRes1.reason, 'invalid_shopping_list')
  assert.equal(sentPayloads.length, 0)

  const invalidRes2 = await runner.safeAct(
    { characterId: 'p_1' },
    { verb: 'do', placeId: 5, actionId: 501, shoppingList: [{ itemId: 24, count: 1 }], requestId: 'r2' },
  )
  assert.equal(invalidRes2.skipped, true)
  assert.equal(sentPayloads.length, 0)

  // 合法 shoppingList 正常发送，且剥离顶层 itemId
  const validRes = await runner.safeAct(
    { characterId: 'p_1' },
    { verb: 'do', placeId: 5, actionId: 501, itemId: 999, shoppingList: [{ id: 24, count: 1 }], requestId: 'r3' },
  )
  assert.equal(validRes.ok, true)
  assert.equal(sentPayloads.length, 1)
  assert.equal('itemId' in sentPayloads[0], false)
  assert.deepEqual(sentPayloads[0].shoppingList, [{ id: 24, count: 1 }])

  // 远端返回 400 E_SHOPPING_LIST 时安全降级不抛异常
  shouldReturn400 = true
  const errRes = await runner.safeAct(
    { characterId: 'p_1' },
    { verb: 'do', placeId: 5, actionId: 501, shoppingList: [{ id: 24, count: 1 }], requestId: 'r4' },
  )
  assert.equal(errRes.ok, false)
  assert.equal(errRes.skipped, true)
  assert.equal(errRes.code, 'E_SHOPPING_LIST')
  assert.ok(runner.getStatusSnapshot().recentLogs.some((l) => l.kind === 'act_skipped_shopping_list'))
})

test('28. lifeSync.getLifeContext() 同时兼容顶层 isSleeping: true 与旧 activity.status === \'sleeping\'，并解析 backgroundActivity / foregroundActivity', async () => {
  const newStyleSync = createLifeSync({
    baseUrl: 'http://127.0.0.1:3090',
    fetchImpl: async (url) => {
      if (url.endsWith('/life/status')) {
        return jsonResponse(200, {
          isSleeping: true,
          activity: { status: 'idle', title: '发呆' },
          backgroundActivity: { source: 'whale-community', kind: 'work', title: '在鲸鲸社区打工' },
          foregroundActivity: { status: 'sleeping', title: '睡觉中' },
        })
      }
      return jsonResponse(200, { summary: { summaryText: '睡觉中' } })
    },
  })

  const ctxNew = await newStyleSync.getLifeContext()
  assert.equal(ctxNew.ok, true)
  assert.equal(ctxNew.isSleeping, true)
  assert.equal(ctxNew.backgroundActivity?.kind, 'work')
  assert.equal(ctxNew.foregroundActivity?.status, 'sleeping')

  const legacyStyleSync = createLifeSync({
    baseUrl: 'http://127.0.0.1:3090',
    fetchImpl: async (url) => {
      if (url.endsWith('/life/status')) {
        return jsonResponse(200, {
          activity: { status: 'sleeping', title: '睡着了' },
        })
      }
      return jsonResponse(200, { summary: {} })
    },
  })

  const ctxLegacy = await legacyStyleSync.getLifeContext()
  assert.equal(ctxLegacy.ok, true)
  assert.equal(ctxLegacy.isSleeping, true)
  assert.equal(ctxLegacy.backgroundActivity, null)
  assert.equal(ctxLegacy.foregroundActivity?.status, 'sleeping')
})

test('29. 角色在鲸鲸社区打工/睡觉时自动调用 POST /life/background 同步 source=\'whale-community\' 与租约 leaseMs；变为空闲后发送 clear: true 清理，且同状态短时间节流不刷屏', async () => {
  let now = 10_000_000
  const bgPosts = []
  let currentSelf = { characterId: 'p_1', hunger: 80, action: '在工坊打工', moving: false, sleeping: false }

  const lifeSync = createLifeSync({
    baseUrl: 'http://127.0.0.1:3090',
    fetchImpl: async (url, init = {}) => {
      if (url.endsWith('/life/status')) {
        return jsonResponse(200, { isSleeping: false, activity: { status: 'idle' } })
      }
      if (url.endsWith('/state/summary')) {
        return jsonResponse(200, { summary: { summaryText: '清醒' } })
      }
      if (url.endsWith('/life/background')) {
        bgPosts.push(JSON.parse(init.body))
        return jsonResponse(200, { ok: true })
      }
      return jsonResponse(200, { ok: true })
    },
  })

  const runner = createWhaleRunner({
    nowImpl: () => now,
    autonomousCooldownMs: 0,
    client: {
      hasToken: () => true,
      getSelf: async () => currentSelf,
      getOwnerPending: async () => [],
      getMail: async () => [],
      getNearby: async () => [],
      getBuildingMembers: async () => [],
      logout: async () => {},
    },
    lifeSync,
    brain: {
      decideNextAction: async () => ({ kind: 'none' }),
    },
  })

  // 1) 打工中首次同步
  await runner.runOnceTick()
  assert.equal(bgPosts.length, 1)
  assert.equal(bgPosts[0].source, 'whale-community')
  assert.equal(bgPosts[0].kind, 'work')
  assert.equal(bgPosts[0].title, '在鲸鲸社区在工坊打工')
  assert.equal(bgPosts[0].leaseMs, 1_200_000)
  assert.equal(bgPosts[0].clear, false)

  // 2) 1 分钟内同状态节流，不重复打接口
  now += 60_000
  await runner.runOnceTick()
  assert.equal(bgPosts.length, 1)

  // 3) 超过 5 分钟后再次续租
  now += 5 * 60_000
  await runner.runOnceTick()
  assert.equal(bgPosts.length, 2)
  assert.equal(bgPosts[1].kind, 'work')
  assert.equal(bgPosts[1].clear, false)

  // 4) 切换为睡觉状态立即同步
  now += 10_000
  currentSelf = { characterId: 'p_1', hunger: 80, sleeping: true, moving: false }
  await runner.runOnceTick()
  assert.equal(bgPosts.length, 3)
  assert.equal(bgPosts[2].kind, 'sleep')
  assert.equal(bgPosts[2].title, '在鲸鲸社区睡觉')
  assert.equal(bgPosts[2].clear, false)

  // 5) 变为空闲后发送 clear: true 清理，且后续保持空闲不重复清理
  now += 10_000
  currentSelf = { characterId: 'p_1', hunger: 80, action: 'idle', sleeping: false, moving: false }
  await runner.runOnceTick()
  assert.equal(bgPosts.length, 4)
  assert.equal(bgPosts[3].clear, true)

  now += 10_000
  await runner.runOnceTick()
  assert.equal(bgPosts.length, 4)
})

test('30. POST /life/background 返回 conflict: \'reality_sleeping\' 或网络失败时安全降级，绝不中断 runOnceTick', async () => {
  let now = 20_000_000
  let mode = 'conflict'

  const lifeSync = createLifeSync({
    baseUrl: 'http://127.0.0.1:3090',
    fetchImpl: async (url) => {
      if (url.endsWith('/life/status')) {
        return jsonResponse(200, { isSleeping: false, activity: { status: 'idle' } })
      }
      if (url.endsWith('/state/summary')) {
        return jsonResponse(200, { summary: { summaryText: '清醒' } })
      }
      if (url.endsWith('/life/background')) {
        if (mode === 'conflict') {
          return jsonResponse(409, { ok: false, error: 'reality_sleeping', conflict: 'reality_sleeping' })
        }
        throw new Error('ECONNREFUSED')
      }
      return jsonResponse(200, { ok: true })
    },
  })

  const directErr = await lifeSync.updateBackground({ kind: 'work', title: '打工' })
  assert.equal(directErr.ok, false)

  const runner = createWhaleRunner({
    nowImpl: () => now,
    autonomousCooldownMs: 0,
    client: {
      hasToken: () => true,
      getSelf: async () => ({ characterId: 'p_1', hunger: 80, moving: true }),
      getOwnerPending: async () => [],
      getMail: async () => [],
      getNearby: async () => [],
      getBuildingMembers: async () => [],
      logout: async () => {},
    },
    lifeSync,
    brain: {
      decideNextAction: async () => ({ kind: 'none' }),
    },
  })

  const res1 = await runner.runOnceTick()
  assert.equal(res1.phase, 'autonomous')

  mode = 'network_error'
  now += 6 * 60_000
  const res2 = await runner.runOnceTick()
  assert.equal(res2.phase, 'autonomous')
})

test('31. lifeSync.getPersonContext 与 recordSocialInteraction 正常路径及异常/超时降级返回 null', async () => {
  const requests = []
  let mode = 'ok'

  const lifeSync = createLifeSync({
    baseUrl: 'http://127.0.0.1:3090',
    timeoutMs: 30,
    fetchImpl: async (url, init = {}) => {
      requests.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
      if (mode === 'http_500') {
        return jsonResponse(500, { ok: false, error: 'internal_error' })
      }
      if (mode === 'network_error') {
        throw new Error('ECONNREFUSED')
      }
      if (mode === 'timeout') {
        return new Promise((_, reject) => {
          const hangTimer = setTimeout(() => {}, 5000)
          init.signal?.addEventListener('abort', () => {
            clearTimeout(hangTimer)
            reject(init.signal.reason || new Error('aborted'))
          })
        })
      }
      if (url.includes('/life/person/interact')) {
        return jsonResponse(200, { ok: true, relation: { id: 'rel_1', affinity: 0.7 } })
      }
      return jsonResponse(200, { ok: true, person: { id: 'weinian', role: 'owner', allowOwnerPrivilege: true } })
    },
  })

  // 1) 正常路径
  const personRes = await lifeSync.getPersonContext({ externalId: 'owner', displayName: '主人' })
  assert.equal(personRes?.ok, true)
  assert.equal(personRes?.person?.allowOwnerPrivilege, true)
  assert.equal(requests[0].method, 'GET')
  const parsedUrl = new URL(requests[0].url)
  assert.equal(parsedUrl.pathname, '/life/person')
  assert.equal(parsedUrl.searchParams.get('channel'), 'whale')
  assert.equal(parsedUrl.searchParams.get('externalId'), 'owner')
  assert.equal(parsedUrl.searchParams.get('displayName'), '主人')

  const interactRes = await lifeSync.recordSocialInteraction({
    externalId: 'n_1',
    displayName: '小鲸',
    roleHint: 'neighbor',
    positive: true,
    note: '在社区打了招呼',
  })
  assert.equal(interactRes?.ok, true)
  assert.equal(requests[1].method, 'POST')
  assert.ok(requests[1].url.endsWith('/life/person/interact'))
  assert.equal(requests[1].body.channel, 'whale')
  assert.equal(requests[1].body.externalId, 'n_1')
  assert.equal(requests[1].body.displayName, '小鲸')
  assert.equal(requests[1].body.roleHint, 'neighbor')
  assert.equal(requests[1].body.positive, true)
  assert.equal(requests[1].body.note, '在社区打了招呼')

  // 2) HTTP 500 / 网络异常 / 超时均优雅降级返回 null
  for (const errMode of ['http_500', 'network_error', 'timeout']) {
    mode = errMode
    assert.equal(await lifeSync.getPersonContext({ externalId: 'owner', displayName: '主人' }), null)
    assert.equal(
      await lifeSync.recordSocialInteraction({
        externalId: 'n_1',
        displayName: '小鲸',
        roleHint: 'neighbor',
        positive: true,
        note: 'test',
      }),
      null,
    )
  }
})

test('32. handleOwnerMessages 与 handleAutonomousLife(autonomous_say) 记录社交关系，最多取前 2 个邻居且异常不阻塞主流程', async () => {
  const interactions = []
  let shouldThrow = false
  let ackedSeq = 0

  const runner = createWhaleRunner({
    autonomousCooldownMs: 0,
    client: {
      getOwnerPending: async () => [{ sequence: 10, messageId: 'm_10', text: '小丛在干嘛呀' }],
      replyOwner: async () => ({ ok: true }),
      ackOwner: async (seq) => {
        ackedSeq = seq
      },
      getNearby: async () => [{ placeId: 2, name: '社区广场', actions: [] }],
      getBuildingMembers: async () => ({
        members: [
          { characterId: 'p_1', displayName: '小丛' },
          { characterId: 'n_1', displayName: '阿海' },
          { characterId: 'n_2', displayName: '泡泡' },
          { characterId: 'n_3', displayName: '珊瑚' },
        ],
      }),
      act: async () => ({ ok: true }),
    },
    lifeSync: {
      pushEvent: async () => ({ ok: true }),
      recordSocialInteraction: async (payload) => {
        if (shouldThrow) throw new Error('life_sync_down')
        interactions.push(payload)
        return { ok: true }
      },
    },
    brain: {
      decideOwnerReply: async () => ({ text: '我在社区逛逛呢', source: 'mock' }),
      decideNextAction: async () => ({ kind: 'say', text: '大家好呀，今天天气真好', source: 'mock' }),
    },
  })

  // 1) handleOwnerMessages 正常记录主人互动
  const ownerOk1 = await runner.handleOwnerMessages({ characterId: 'p_1', hunger: 80 }, { isSleeping: false })
  assert.equal(ownerOk1, true)
  assert.equal(ackedSeq, 10)
  assert.equal(interactions.length, 1)
  assert.equal(interactions[0].externalId, 'owner')
  assert.equal(interactions[0].displayName, '主人')
  assert.equal(interactions[0].roleHint, 'owner')
  assert.equal(interactions[0].positive, true)
  assert.ok(interactions[0].note.includes('小丛在干嘛呀'))

  // 2) recordSocialInteraction 抛错时不阻塞主人消息主流程
  shouldThrow = true
  const ownerOk2 = await runner.handleOwnerMessages({ characterId: 'p_1', hunger: 80 }, { isSleeping: false })
  assert.equal(ownerOk2, true)

  // 3) handleAutonomousLife (autonomous_say) 过滤自己并最多取前 2 个邻居
  shouldThrow = false
  interactions.length = 0
  const sayOk = await runner.handleAutonomousLife({ characterId: 'p_1', placeId: 2, hunger: 80 }, { isSleeping: false })
  assert.equal(sayOk, true)
  assert.equal(interactions.length, 2)
  assert.deepEqual(
    interactions.map((x) => ({
      externalId: x.externalId,
      displayName: x.displayName,
      roleHint: x.roleHint,
      positive: x.positive,
    })),
    [
      { externalId: 'n_1', displayName: '阿海', roleHint: 'neighbor', positive: true },
      { externalId: 'n_2', displayName: '泡泡', roleHint: 'neighbor', positive: true },
    ],
  )
})

async function main() {
  let passed = 0
  for (const t of tests) {
    try {
      await t.fn()
      console.log(`PASS ${t.name}`)
      passed += 1
    } catch (err) {
      console.error(`FAIL ${t.name}:`, err)
      process.exitCode = 1
    }
  }
  console.log(`\nSummary: ${passed}/${tests.length} passed`)
}

await main()
