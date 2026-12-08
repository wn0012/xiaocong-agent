#!/usr/bin/env node
/**
 * xiaocong-bridge 群聊上线前改造单测（test-group-readiness.mjs）
 *
 * 覆盖：
 *   1. 正向群白名单（allowGroups / normalizeAllowGroups / proactiveTick / status）
 *   2. 连发合批防抖（MessageDebouncer / 桥级合批 / maxMessages / maxWaitMs / 跳过直通 / stop 清理）
 *   3. 话题衰减升级（allowOtherSenders / otherSenderRateFactor / softTail / noteReply）
 *   4. 快车道升级（seedMode: 'rotate' 轮换 / runFastLane 写回 buffer 上下文缓冲）
 *   5. focus.enabled=false 无固定收尾句
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_CONFIG,
  QuotaRetryQueue,
  apply,
  createBridge,
  normalizeAllowGroups,
  resolveConfig,
} from '../index.js'
import { MessageDebouncer, normalizeDebounceConfig } from '../lib/debounce.mjs'
import { FastLane } from '../lib/fastlane.mjs'
import { TopicWindows } from '../lib/topic.mjs'

const SELF_ID = '10001'
const OWNER_UIN = '10000'
const ALLOW_GROUP = '3000000003'
const BLOCK_GROUP = '999888777'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function makeTempDir(prefix = 'xc-group-ready-') {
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

function makeFakeDsh(replyText = '收到啦') {
  const calls = []
  return {
    calls,
    async turn(input) {
      calls.push(input)
      return {
        reply: typeof replyText === 'function' ? replyText(input, calls.length) : replyText,
        sessionId: 'fake-session',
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
    flush() {
      return Promise.resolve()
    },
  }
}

function makeFakeSink() {
  const rows = []
  return {
    rows,
    async append(row) {
      rows.push(row)
    },
    flush() {
      return Promise.resolve()
    },
  }
}

function groupMsg({
  groupId = ALLOW_GROUP,
  userId = '20001',
  messageId = `m-${Math.random().toString(36).slice(2, 8)}`,
  text = '',
  atSelf = false,
  atOther = null,
  replyToId = null,
  nickname = '群友A',
} = {}) {
  const message = []
  if (replyToId) message.push({ type: 'reply', data: { id: String(replyToId) } })
  if (atOther) message.push({ type: 'at', data: { qq: String(atOther) } })
  if (atSelf) message.push({ type: 'at', data: { qq: SELF_ID } })
  if (text) message.push({ type: 'text', data: { text } })
  return {
    post_type: 'message',
    message_type: 'group',
    group_id: Number(groupId),
    user_id: Number(userId),
    message_id: messageId,
    time: Math.floor(Date.now() / 1000),
    sender: { user_id: Number(userId), nickname },
    message,
  }
}

function privateMsg({ userId = '20002', messageId = `pm-${Math.random().toString(36).slice(2, 8)}`, text = '你好' } = {}) {
  return {
    post_type: 'message',
    message_type: 'private',
    user_id: Number(userId),
    message_id: messageId,
    time: Math.floor(Date.now() / 1000),
    sender: { user_id: Number(userId), nickname: '私聊友' },
    message: [{ type: 'text', data: { text } }],
  }
}

function buildTestBridge(configOverrides = {}, { replyText = '嗯嗯，明白', nowFn = null } = {}) {
  const now = nowFn ?? (() => Date.now())
  const { config } = resolveConfig({
    selfId: SELF_ID,
    ownerUins: [OWNER_UIN],
    botNames: ['小葱'],
    fastLane: { enabled: false },
    topicDecay: { enabled: false },
    focus: { enabled: false },
    episodes: { enabled: false },
    autoDistill: { enabled: false },
    relations: { enabled: false },
    mood: { enabled: false },
    groupVibe: { enabled: false },
    burst: { enabled: false },
    ...configOverrides,
  })
  const transport = makeFakeTransport()
  const dsh = makeFakeDsh(replyText)
  const audit = makeFakeSink()
  const decisions = makeFakeSink()
  const bridge = createBridge({
    config,
    transport,
    dsh,
    sessionMap: makeFakeSessionMap(),
    audit,
    decisions,
    clock: now,
    logger: () => {},
    onError: () => {},
  })
  return { bridge, transport, dsh, audit, decisions, config }
}

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

// ── 1. 正向群白名单（allowGroups） ──────────────────────────────────────────

test('1.1 normalizeAllowGroups 归一化与默认值兼容', () => {
  assert.equal(DEFAULT_CONFIG.allowGroups, null)
  assert.equal(normalizeAllowGroups(null), null)
  assert.equal(normalizeAllowGroups(undefined), null)
  assert.deepEqual(normalizeAllowGroups([]), [])
  assert.deepEqual(normalizeAllowGroups(['3000000003', 3000000001, '3000000003', 'bad#id', '12']), [
    '3000000003',
    '3000000001',
  ])

  const { config, warnings } = resolveConfig({ allowGroups: ['3000000003', 'bad'] })
  assert.deepEqual(config.allowGroups, ['3000000003'])
  assert.ok(warnings.some((w) => w.includes('allowGroups')))
})

test('1.2 allowGroups 拦截非白名单群，放行白名单群与私聊', async () => {
  const tmpDir = await makeTempDir()
  try {
    const { bridge, transport, dsh, decisions } = buildTestBridge({
      dataDir: tmpDir,
      allowGroups: [ALLOW_GROUP],
    })

    // 非白名单群 @ 她 → 直接拦截
    const rBlocked = await bridge.handleEvent(
      groupMsg({ groupId: BLOCK_GROUP, atSelf: true, text: '帮我查一下', messageId: 'blk-1' }),
    )
    assert.equal(rBlocked.verdict, 'blocked')
    assert.equal(rBlocked.reason, 'not_in_allow_groups')
    assert.equal(bridge.stats.groupBlocked, 1)
    assert.equal(dsh.calls.length, 0)
    assert.equal(transport.sent.length, 0)
    const lastDecision = decisions.rows[decisions.rows.length - 1]
    assert.equal(lastDecision.verdict, 'blocked')
    assert.equal(lastDecision.reason, 'not_in_allow_groups')

    // 白名单群 @ 她 → 正常回复
    const rAllowed = await bridge.handleEvent(
      groupMsg({ groupId: ALLOW_GROUP, atSelf: true, text: '今天天气怎么样', messageId: 'alw-1' }),
    )
    assert.equal(rAllowed.verdict, 'sent')
    assert.equal(dsh.calls.length, 1)
    assert.equal(transport.sent.filter((s) => s.action === 'send_group_msg').length, 1)

    // 私聊 → 不受 allowGroups 限制
    const rPrivate = await bridge.handleEvent(privateMsg({ text: '私聊找你', messageId: 'pm-1' }))
    assert.equal(rPrivate.verdict, 'sent')
    assert.equal(dsh.calls.length, 2)
    assert.equal(transport.sent.filter((s) => s.action === 'send_private_msg').length, 1)

    bridge.stop()
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('1.3 proactiveTick 跳过非白名单群且 qq_bridge_status 可见 allow_groups 与 group_blocked', async () => {
  const tmpDir = await makeTempDir()
  let now = new Date('2026-12-03T14:00:00+08:00').getTime()
  try {
    const { bridge, dsh, transport } = buildTestBridge(
      {
        dataDir: tmpDir,
        allowGroups: [ALLOW_GROUP],
        proactive: {
          enabled: true,
          silenceMin: 10,
          minRecentMsgs: 2,
          dailyCap: 2,
          quietHours: [23, 7],
          checkIntervalMs: 600_000,
        },
      },
      { nowFn: () => now },
    )

    // 两个群都有活跃度（通过 activity.note 模拟 2 条消息，绕开 blocked 拦截以便验证 proactiveTick 自身过滤）
    bridge.activity.note({ key: `qq:g${BLOCK_GROUP}`, at: now, uin: '20001', name: 'A', text: '聊点啥' })
    bridge.activity.note({ key: `qq:g${BLOCK_GROUP}`, at: now + 1000, uin: '20002', name: 'B', text: '测试话题' })
    bridge.activity.note({ key: `qq:g${ALLOW_GROUP}`, at: now, uin: '20001', name: 'A', text: '白名单群' })
    bridge.activity.note({ key: `qq:g${ALLOW_GROUP}`, at: now + 1000, uin: '20002', name: 'B', text: '周末去爬山' })

    // 推进 15 分钟冷场
    now += 15 * 60_000
    const results = await bridge.proactiveTick(now)
    assert.equal(results.length, 1)
    assert.equal(results[0].verdict, 'sent')
    assert.equal(dsh.calls.length, 1)
    assert.equal(dsh.calls[0].identity.group_id, ALLOW_GROUP)
    assert.equal(transport.sent.filter((s) => s.action === 'send_group_msg').length, 1)

    // 通过 apply 验证 qq_bridge_status 字段
    const tools = []
    const app = apply(
      {
        tools: { register: (def) => tools.push(def) },
        effect: () => {},
      },
      {
        selfId: SELF_ID,
        dataDir: tmpDir,
        allowGroups: [ALLOW_GROUP],
        proactive: { enabled: false },
      },
    )
    const st = app.status()
    assert.deepEqual(st.allow_groups, [ALLOW_GROUP])
    assert.equal(st.group_blocked, 0)
    await app.stop()
    bridge.stop()
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

// ── 2. 连发合批防抖（debounce） ────────────────────────────────────────────

test('2.1 MessageDebouncer 合批 text/atTargets/唤醒优先级，maxMessages 立即 flush，stop 不泄漏', async () => {
  const cfg = normalizeDebounceConfig({ enabled: true, windowMs: 200, maxWaitMs: 600, maxMessages: 3 })
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.maxMessages, 3)

  const debouncer = new MessageDebouncer({
    enabled: true,
    windowMs: 120,
    maxWaitMs: 500,
    maxMessages: 3,
    selfId: SELF_ID,
    isBotMessage: (id) => id === 'bot-1',
  })

  // 3 条连发到达 maxMessages → 立即 flush，无需等 windowMs
  const p1 = debouncer.push('qq:g1#u1', {
    msg: { text: '第一句', atTargets: ['99999'], replyToId: null, segments: [{ type: 'at', data: { qq: '99999' } }, { type: 'text', data: { text: '第一句' } }] },
    envelope: { text: '第一句', atTargets: ['99999'], replyToId: null, claims: [], flags: [] },
  })
  const p2 = debouncer.push('qq:g1#u1', {
    msg: { text: '第二句', atTargets: [SELF_ID], replyToId: 'bot-1', segments: [{ type: 'reply', data: { id: 'bot-1' } }, { type: 'at', data: { qq: SELF_ID } }, { type: 'text', data: { text: '第二句' } }] },
    envelope: { text: '第二句', atTargets: [SELF_ID], replyToId: 'bot-1', claims: [], flags: [] },
  })
  const p3 = debouncer.push('qq:g1#u1', {
    msg: { text: '第三句', atTargets: [], replyToId: null, segments: [{ type: 'text', data: { text: '第三句' } }] },
    envelope: { text: '第三句', atTargets: [], replyToId: null, claims: [], flags: [] },
  })

  const [r1, r2, r3] = await Promise.all([p1, p2, p3])
  assert.equal(r1.batched, true)
  assert.equal(r2.batched, true)
  assert.equal(r3.batched, false)
  assert.equal(r3.batchedCount, 3)
  assert.equal(r3.item.msg.text, '第一句\n第二句\n第三句')
  assert.deepEqual(r3.item.msg.atTargets, ['99999', SELF_ID])
  assert.equal(r3.item.msg.replyToId, 'bot-1')
  assert.equal(r3.item.msg.segments[0].type, 'at')
  assert.equal(r3.item.msg.segments[0].data.qq, SELF_ID)

  // stop() 清理挂起 timer
  const pPending = debouncer.push('qq:g1#u2', {
    msg: { text: '挂起测试', atTargets: [], replyToId: null, segments: [{ type: 'text', data: { text: '挂起测试' } }] },
    envelope: { text: '挂起测试', atTargets: [], replyToId: null, claims: [], flags: [] },
  })
  assert.equal(debouncer.pending.size, 1)
  const cleared = debouncer.stop()
  assert.equal(cleared, 1)
  assert.equal(debouncer.pending.size, 0)
  const rStopped = await pPending
  assert.equal(rStopped.stopped, true)
})

test('2.2 桥级连发防抖：同人连发仅调 1 次 DSH 并记录 batchedCount，旁观/拦截跳过直通', async () => {
  const tmpDir = await makeTempDir()
  try {
    const { bridge, dsh, decisions } = buildTestBridge({
      dataDir: tmpDir,
      allowGroups: [ALLOW_GROUP],
      observeGroups: ['777666555'],
      debounce: { enabled: true, windowMs: 60, maxWaitMs: 200, maxMessages: 6 },
    })

    // 非白名单群跳过防抖立即拦截
    const blk = await bridge.handleEvent(groupMsg({ groupId: BLOCK_GROUP, atSelf: true, text: '拦截我', messageId: 'db-blk' }))
    assert.equal(blk.verdict, 'blocked')

    // 同一人连发 2 条（第一条 @她，第二条补充问题）
    const p1 = bridge.handleEvent(groupMsg({ groupId: ALLOW_GROUP, userId: '20001', atSelf: true, text: '小葱', messageId: 'db-1' }))
    await delay(10)
    const p2 = bridge.handleEvent(groupMsg({ groupId: ALLOW_GROUP, userId: '20001', atSelf: false, text: '帮我看下这个报错', messageId: 'db-2' }))

    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.verdict, 'batched')
    assert.equal(r1.lane, 'none')
    assert.equal(r1.reason, 'debounced_merged')
    assert.equal(r2.verdict, 'sent')
    assert.equal(r2.batchedCount, 2)
    assert.equal(dsh.calls.length, 1)
    assert.ok(dsh.calls[0].text.includes('小葱') && dsh.calls[0].text.includes('帮我看下这个报错'))
    const flushedDecision = decisions.rows.find((d) => d.verdict === 'sent')
    assert.equal(flushedDecision.batched_count, 2)

    bridge.stop()
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

// ── 3. 话题衰减升级（allowOtherSenders + softTail） ─────────────────────────

test('3.1 allowOtherSenders=true 允许同群其他人顺嘴接茬并折扣概率，noteReply 正常续话题', () => {
  let now = 1_000_000
  const twDefault = new TopicWindows({ now: () => now })
  twDefault.noteReply({
    conversationKey: 'qq:g1',
    senderUin: 'u1',
    text: '周末去爬山吗',
    replyText: '听起来不错呀',
    explicit: true,
    now,
  })
  const defaultOther = twDefault.inspect({
    conversationKey: 'qq:g1',
    senderUin: 'u2',
    text: '那我也去？',
    now: now + 5000,
  })
  assert.equal(defaultOther.mode, 'cold')
  assert.equal(defaultOther.reason, 'sender_changed')

  const tw = new TopicWindows({
    now: () => now,
    activeWindowMs: 75_000,
    cooldownMs: 45_000,
    rates: [1, 0.8, 0.55, 0.35],
    maxTurns: 4,
    coldStartRate: 0,
    allowOtherSenders: true,
    otherSenderRateFactor: 0.7,
    softTail: true,
  })
  tw.noteReply({
    conversationKey: 'qq:g1',
    senderUin: 'u1',
    text: '周末去爬山吗',
    replyText: '听起来不错呀',
    explicit: true,
    now,
  })

  // 同群其他人 u2 带接话词且与上文有词重叠 → mode='continue' 且概率乘 0.7
  const otherInspect = tw.inspect({
    conversationKey: 'qq:g1',
    senderUin: 'u2',
    text: '周末我也去爬山？',
    now: now + 5000,
  })
  assert.equal(otherInspect.mode, 'continue')
  assert.ok(Math.abs(otherInspect.rate - 0.7) < 1e-6)
  assert.equal(otherInspect.otherSender, true)

  // u2 回复后 noteReply 推进轮次并更新 lastText / lastReplyText
  const r2 = tw.noteReply({
    conversationKey: 'qq:g1',
    senderUin: 'u2',
    text: '周末我也去爬山？',
    replyText: '好呀一起',
    explicit: false,
    now: now + 6000,
  })
  assert.equal(r2.action, 'advanced')
  assert.equal(r2.turn, 1)
  assert.equal(tw.topics.get('qq:g1').lastText, '周末我也去爬山？')
  assert.equal(tw.topics.get('qq:g1').lastReplyText, '好呀一起')
})

test('3.2 softTail=true 满 maxTurns 后保持最后一档平滑衰减，仅抽签未中才进冷却', () => {
  let now = 2_000_000
  const tw = new TopicWindows({
    now: () => now,
    rates: [1, 0.8, 0.55, 0.35],
    maxTurns: 4,
    softTail: true,
    allowOtherSenders: true,
  })
  tw.noteReply({ conversationKey: 'qq:g1', senderUin: 'u1', text: 'hi', replyText: 'hey', explicit: true, now })
  for (let i = 1; i <= 5; i += 1) {
    now += 1000
    const res = tw.noteReply({ conversationKey: 'qq:g1', senderUin: 'u1', text: '那然后呢', replyText: '继续', now })
    assert.equal(res.action, 'advanced')
    assert.ok(tw.cooldownLeft('qq:g1', now) === 0, 'softTail 不应硬进冷却')
  }
  const inspectTail = tw.inspect({ conversationKey: 'qq:g1', senderUin: 'u1', text: '所以呢？', now: now + 1000 })
  assert.equal(inspectTail.mode, 'continue')
  assert.ok(Math.abs(inspectTail.rate - 0.35) < 1e-6)

  // 抽签未中时自然 decay 进冷却
  const decayed = tw.decay({ conversationKey: 'qq:g1', now: now + 1000, reason: 'draw_miss' })
  assert.equal(decayed.closed, true)
  assert.ok(tw.cooldownLeft('qq:g1', now + 1000) > 0)
})

// ── 4. 快车道轮换 + 写缓冲 ─────────────────────────────────────────────────

test('4.1 FastLane seedMode=rotate 按计数+分钟桶滚动，runFastLane 成功后写入 buffer', async () => {
  let now = 1_700_000_000_000
  const stable = new FastLane({ enabled: true, seedMode: 'stable', now: () => now })
  const pStable1 = stable.decide({ text: '小葱', names: ['小葱'], addressed: true, senderUin: '20001', conversationKey: 'qq:g1', now }).phrase
  stable.recordFast({ senderUin: '20001', conversationKey: 'qq:g1', now })
  const pStable2 = stable.decide({ text: '小葱', names: ['小葱'], addressed: true, senderUin: '20001', conversationKey: 'qq:g1', now }).phrase
  assert.equal(pStable1, pStable2)

  const rotate = new FastLane({ enabled: true, seedMode: 'rotate', perPersonWindowCap: 10, now: () => now })
  const seen = new Set()
  for (let i = 0; i < 4; i += 1) {
    const d = rotate.decide({
      text: '哈喽',
      names: ['小葱'],
      addressed: true,
      senderUin: '20001',
      conversationKey: `qq:g${i}`,
      now: now + i * 60_000,
    })
    assert.equal(d.lane, 'fast')
    seen.add(d.phrase)
    rotate.recordFast({ senderUin: '20001', conversationKey: `qq:g${i}`, now: now + i * 60_000 })
  }
  assert.ok(seen.size >= 2, `rotate 模式应轮换短语，实际仅 ${[...seen].join(',')}`)

  // 桥级验证：runFastLane 成功后用户打招呼和她的短回话都进入 buffer
  const tmpDir = await makeTempDir()
  try {
    const { bridge, dsh } = buildTestBridge({
      dataDir: tmpDir,
      fastLane: { enabled: true, seedMode: 'rotate' },
    })
    const res = await bridge.handleEvent(groupMsg({ groupId: ALLOW_GROUP, userId: '20001', atSelf: true, text: '哈喽' }))
    assert.equal(res.verdict, 'sent')
    assert.equal(res.lane, 'fast')
    assert.equal(dsh.calls.length, 0)
    const buf = bridge.buffer.toArray(`qq:g${ALLOW_GROUP}`)
    assert.equal(buf.length, 2)
    assert.equal(buf[0].senderUin, '20001')
    assert.equal(buf[0].text, '哈喽')
    assert.equal(buf[1].senderUin, SELF_ID)
    assert.equal(buf[1].text, res.reply)
    bridge.stop()
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

// ── 5. focus.enabled=false 无固定收尾句 ────────────────────────────────────

test('5.1 focus.enabled=false 时不建专注窗口且不发固定收尾句', async () => {
  const tmpDir = await makeTempDir()
  try {
    const { bridge, transport } = buildTestBridge({
      dataDir: tmpDir,
      focus: { enabled: false, closeLine: '' },
    })
    const r = await bridge.handleEvent(groupMsg({ groupId: ALLOW_GROUP, userId: '20001', atSelf: true, text: '聊聊' }))
    assert.equal(r.verdict, 'sent')
    assert.equal(r.focus?.active, false)
    assert.equal(bridge.focusStats().active, 0)
    assert.ok(!transport.sent.some((s) => JSON.stringify(s.params).includes('我先去忙会儿')))
    bridge.stop()
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

// ── 6. 待回队列防误杀 & 投递状态同步提示 & 未发出不写假经历 ────────────────

test('6.1 QuotaRetryQueue 等锁延迟 5 秒（queueMs + 5000）不再误杀丢弃', () => {
  let now = 1_000_000
  const rq = new QuotaRetryQueue({ queueMs: 60_000, ttlGraceMs: 60_000, now: () => now })
  rq.push('qq:u1', { envelope: { conversationKey: 'qq:u1' }, text: '上一条待回', queuedAt: now })
  // 模拟定时器到点后恰好前面有一轮 LLM 占锁 5 秒
  now += 65_000
  const taken = rq.take('qq:u1')
  assert.equal(taken.dropped, 0, 'queueMs + 5000 不应被误杀')
  assert.equal(taken.items.length, 1)
  assert.equal(taken.items[0].text, '上一条待回')

  // 真超过 queueMs + ttlGraceMs 才超时丢弃，且返回 droppedItems
  rq.push('qq:u1', { envelope: { conversationKey: 'qq:u1' }, text: '真超时条', queuedAt: now })
  now += 125_000
  const expired = rq.take('qq:u1')
  assert.equal(expired.dropped, 1)
  assert.equal(expired.droppedItems.length, 1)
  assert.equal(expired.droppedItems[0].text, '真超时条')
})

test('6.2 回复排队中或发送失败时下轮 prompt 注入 [投递提示]，消费后下下轮不重复', async () => {
  const tmpDir = await makeTempDir()
  try {
    let now = 2_000_000
    let failSend = false
    const dshCalls = []
    const transport = {
      connected: true,
      sent: [],
      async call(action, params) {
        if (failSend) throw new Error('network_down')
        this.sent.push({ action, params })
        return { message_id: `m-${this.sent.length}` }
      },
      close() {},
    }
    const bridge = createBridge({
      config: {
        selfId: SELF_ID,
        ownerUins: [OWNER_UIN],
        botNames: ['小葱'],
        dataDir: tmpDir,
        allowGroups: [ALLOW_GROUP],
        fastLane: { enabled: false },
        focus: { enabled: false },
        debounce: { enabled: false },
        rateLimit: { perMinute: 1, perHour: 20, ownerUnlimited: false, queueMs: 60_000, queueMax: 3 },
        burst: { enabled: false },
        episodes: { enabled: false },
        autoDistill: { enabled: false },
      },
      transport,
      dsh: {
        async turn({ text }) {
          dshCalls.push(text)
          return { ok: true, reply: `回复-${dshCalls.length}` }
        },
      },
      clock: () => now,
      setTimer: (fn) => {
        const t = setTimeout(fn, 60_000)
        t.unref?.()
        return t
      },
    })

    // 第 1 条正常发出，占满 perMinute=1
    const r1 = await bridge.handleEvent(groupMsg({ groupId: ALLOW_GROUP, userId: '20001', atSelf: true, text: '第一句', messageId: 'm1' }))
    assert.equal(r1.verdict, 'sent')

    // 模拟发送失败（send_error）——应记录 unsentNotices
    now += 70_000
    failSend = true
    const rFail = await bridge.handleEvent(groupMsg({ groupId: ALLOW_GROUP, userId: '20001', atSelf: true, text: '第二句', messageId: 'm2' }))
    assert.equal(rFail.verdict, 'send_error')

    // 恢复发送，第 3 轮应收到上轮 send_error 的 [投递提示]
    failSend = false
    const rRecover = await bridge.handleEvent(groupMsg({ groupId: ALLOW_GROUP, userId: '20001', atSelf: true, text: '第三句', messageId: 'm3' }))
    assert.equal(rRecover.verdict, 'sent')
    assert.ok(dshCalls[2].includes('[投递提示]') && dshCalls[2].includes('消息发送失败'))

    // 第 4 轮（unsentNotices 已消费且无排队）不再重复注入 [投递提示]
    now += 70_000
    const rClean = await bridge.handleEvent(groupMsg({ groupId: ALLOW_GROUP, userId: '20001', atSelf: true, text: '第四句', messageId: 'm4' }))
    assert.equal(rClean.verdict, 'sent')
    assert.ok(!dshCalls[3].includes('[投递提示]'))

    // 连续发 2 条撞限流进入 retryQueue（排队中），紧接着追问必须提示仍在限流排队中
    const rQ = await bridge.handleEvent(groupMsg({ groupId: ALLOW_GROUP, userId: '20001', atSelf: true, text: '第五句', messageId: 'm5' }))
    assert.equal(rQ.verdict, 'queued')
    const rAskWhileQueued = await bridge.handleEvent(groupMsg({ groupId: ALLOW_GROUP, userId: '20001', atSelf: true, text: '第六句追问', messageId: 'm6' }))
    assert.equal(rAskWhileQueued.verdict, 'queued')
    assert.ok(dshCalls[5].includes('[投递提示]') && dshCalls[5].includes('仍在限流排队中尚未发出'))

    bridge.stop()
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('6.3 未实际发出的回复（send_error）不在 episodes 中写假 assistant 记录', async () => {
  const tmpDir = await makeTempDir()
  try {
    const written = []
    const bridge = createBridge({
      config: {
        selfId: SELF_ID,
        ownerUins: [OWNER_UIN],
        botNames: ['小葱'],
        dataDir: tmpDir,
        allowGroups: [ALLOW_GROUP],
        fastLane: { enabled: false },
        focus: { enabled: false },
        debounce: { enabled: false },
        burst: { enabled: false },
        episodes: { enabled: true },
        autoDistill: { enabled: false },
      },
      transport: {
        connected: true,
        async call() {
          throw new Error('send_boom')
        },
        close() {},
      },
      dsh: {
        async turn() {
          return { ok: true, reply: '假装发出的回复' }
        },
      },
      episodeStore: {
        async write(row) {
          written.push(row)
          return { written: true }
        },
      },
    })

    const r = await bridge.handleEvent(groupMsg({ groupId: ALLOW_GROUP, userId: '20001', atSelf: true, text: '在吗', messageId: 'ep-1' }))
    assert.equal(r.verdict, 'send_error')
    assert.equal(written.length, 1, '仅写入 user 行，不写入未发出的 assistant 行')
    assert.equal(written[0].role, 'user')
    bridge.stop()
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

// ── 执行器 ──────────────────────────────────────────────────────────────────

let passed = 0
let failed = 0
for (const t of tests) {
  const started = Date.now()
  try {
    await t.fn()
    passed += 1
    console.log(`PASS  ${t.name} (${Date.now() - started}ms)`)
  } catch (err) {
    failed += 1
    console.error(`FAIL  ${t.name}: ${err?.stack ?? err}`)
  }
}
console.log(`\nTOTAL ${tests.length} PASS ${passed} FAIL ${failed}`)
if (failed > 0) process.exitCode = 1
