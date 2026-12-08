import assert from 'node:assert/strict'
import { createHandsGroupSpeak } from './hands-group-speak.mjs'

function makeHarness(overrides = {}) {
  let now = Date.parse('2026-12-08T12:20:00.000Z')
  const sent = []
  const buffered = []
  const episodes = []
  let active = { messageType: 'private', userId: '1000000001' }

  const mod = createHandsGroupSpeak({
    getAllowedGroups: () => ['3000000003', '3000000001', '3000000002'],
    getObserveGroups: () => ['3000000002'],
    getOwnerUins: () => ['1000000001'],
    getActiveContext: () => active,
    groupProfileFor: async (gid) => {
      const names = {
        '3000000003': '小丛测试群',
        '3000000001': '示例群A',
        '3000000002': '观察群',
      }
      return { name: names[gid] || '' }
    },
    getRecentGroupId: () => '3000000001',
    scrubText: (text) => {
      if (text.includes('__BLOCK__')) return { text: '', blocked: true }
      return { text: text.replace(/memory_write/g, ''), blocked: false }
    },
    sendGroupChunks: async (gid, text) => {
      const pieces = text.split('\n').filter(Boolean)
      sent.push({ gid, pieces })
      return { sentIds: pieces.map((_, i) => String(1000 + sent.length * 10 + i)), pieces }
    },
    recordGroupBuffer: (gid, pieces) => buffered.push({ gid, pieces }),
    recordEpisode: async (ep) => episodes.push(ep),
    clock: () => now,
    ...overrides,
  })

  return {
    tool: mod.tools[0],
    sent,
    buffered,
    episodes,
    setActive: (v) => {
      active = v
    },
    advanceMs: (ms) => {
      now += ms
    },
  }
}

// 1. 主人私聊指定 group_id 成功发送并写入 buffer/episodes
{
  const h = makeHarness()
  const res = await h.tool.execute({ group_id: '3000000001', text: '哈喽\n我来啦', reason: '主人让我去群里打招呼' })
  assert.equal(res.ok, true)
  assert.equal(res.group_id, '3000000001')
  assert.equal(res.pieces, 2)
  assert.equal(h.sent.length, 1)
  assert.equal(h.buffered.length, 1)
  assert.equal(h.episodes.length, 1)
  assert.equal(h.episodes[0].callerMode, 'owner_private')
}

// 2. 主人私聊按 group_name 模糊匹配发送
{
  const h = makeHarness()
  const res = await h.tool.execute({ group_name: '示例群A', text: '大家好呀' })
  assert.equal(res.ok, true)
  assert.equal(res.group_id, '3000000001')
}

// 3. 主人私聊省略群号自动命中最近活跃白名单群
{
  const h = makeHarness()
  const res = await h.tool.execute({ text: '我来冒泡了' })
  assert.equal(res.ok, true)
  assert.equal(res.group_id, '3000000001')
}

// 4. action: list 返回白名单群名与群号，且不包含 observeGroups
{
  const h = makeHarness()
  const res = await h.tool.execute({ action: 'list' })
  assert.equal(res.ok, true)
  assert.equal(res.groups.length, 2)
  assert.ok(!res.groups.some((g) => g.group_id === '3000000002'))
}

// 5. 群聊场景硬拒绝
{
  const h = makeHarness()
  h.setActive({ messageType: 'group', groupId: '3000000001', userId: '1000000001' })
  const res = await h.tool.execute({ group_id: '3000000001', text: '跨群发' })
  assert.equal(res.ok, false)
  assert.equal(res.code, 'GROUP_CONTEXT_DENIED')
}

// 6. 陌生人私聊硬拒绝
{
  const h = makeHarness()
  h.setActive({ messageType: 'private', userId: '99999999' })
  const res = await h.tool.execute({ group_id: '3000000001', text: '冒充主人' })
  assert.equal(res.ok, false)
  assert.equal(res.code, 'OWNER_ONLY')
}

// 7. 非白名单群 & observeGroups 观察群硬拒绝
{
  const h = makeHarness()
  const r1 = await h.tool.execute({ group_id: '88888888', text: '未授权群' })
  assert.equal(r1.ok, false)
  assert.equal(r1.code, 'GROUP_NOT_ALLOWED')
  const r2 = await h.tool.execute({ group_id: '3000000002', text: '观察群' })
  assert.equal(r2.ok, false)
  assert.equal(r2.code, 'GROUP_NOT_ALLOWED')
}

// 8. 独处模式放行一次后，30 分钟冷却内拦截
{
  const h = makeHarness()
  h.setActive(null)
  const r1 = await h.tool.execute({ group_id: '3000000001', text: '独处冒泡' })
  assert.equal(r1.ok, true)
  assert.equal(r1.mode, 'solo')
  h.advanceMs(5 * 60_000)
  const r2 = await h.tool.execute({ group_id: '3000000001', text: '再来一次' })
  assert.equal(r2.ok, false)
  assert.equal(r2.code, 'COOLDOWN')
}

// 9. 内部词清洗拦截
{
  const h = makeHarness()
  const r1 = await h.tool.execute({ group_id: '3000000001', text: '__BLOCK__' })
  assert.equal(r1.ok, false)
  assert.equal(r1.code, 'SCRUB_BLOCKED')
  const r2 = await h.tool.execute({ group_id: '3000000001', text: 'memory_write' })
  assert.equal(r2.ok, false)
  assert.equal(r2.code, 'SCRUB_BLOCKED')
}

console.log('ALL_9_GROUP_SPEAK_TESTS_PASSED')
