import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const digests = require('C:\\xiaocong\\dsh-home\\profiles\\web\\node_modules\\xiaocong-core\\core\\digests.js')

const dbPath = 'C:\\xiaocong\\memory\\memory.db'
const ownerUins = ['1000000001']

// 用例 1：2026-12-08T11:55:30Z 群聊 qq:g3000000001，主人直接 @/回复，应召回 19:54 私聊约定且含严禁泄露提示
const c1 = digests.recallForTurn(
  {
    convKey: 'qq:g3000000001',
    visibility: 'group:3000000001',
    isGroup: true,
    isOwner: true,
    isAddressed: true,
    ownerUins,
    senderName: '主人',
    senderUin: '1000000001',
    queryText: '今天在忙什么呢',
    nowMs: Date.parse('2026-12-08T11:55:30.000Z'),
  },
  { dbPath },
)
assert.ok(c1.stats.crossScene > 0, '用例1应召回跨场景记录')
assert.ok(c1.text.includes('展现一下聪明才智'), '用例1应包含私聊约定内容')
assert.ok(c1.text.includes('严禁在群里泄露或直接复述私聊隐私'), '用例1应包含严禁泄露提示')

// 用例 2：2026-12-08T11:56:24Z 群聊非主人发言，即使 isAddressed=true 也必须严格 0 注入
const c2 = digests.recallForTurn(
  {
    convKey: 'qq:g3000000001',
    visibility: 'group:3000000001',
    isGroup: true,
    isOwner: false,
    isAddressed: true,
    ownerUins,
    senderName: '群友甲',
    senderUin: '12345678',
    queryText: '展示成果就展示成果',
    nowMs: Date.parse('2026-12-08T11:56:24.000Z'),
  },
  { dbPath },
)
assert.equal(c2.stats.crossScene, 0, '用例2非主人群友必须 0 注入')
assert.ok(!c2.text.includes('私下聊过'), '用例2绝不可出现私聊背景标题')

// 用例 3：2026-12-08T11:55:30Z 群聊主人发言但未直接寻址 (isAddressed=false)，必须 0 注入
const c3 = digests.recallForTurn(
  {
    convKey: 'qq:g3000000001',
    visibility: 'group:3000000001',
    isGroup: true,
    isOwner: true,
    isAddressed: false,
    ownerUins,
    senderName: '主人',
    senderUin: '1000000001',
    queryText: '我去，我终于告一段落了',
    nowMs: Date.parse('2026-12-08T11:55:30.000Z'),
  },
  { dbPath },
)
assert.equal(c3.stats.crossScene, 0, '用例3未直接找小丛必须 0 注入')

// 用例 4：2026-12-08T11:56:51Z 主人私聊 qq:u1000000001，应召回 19:55-19:56 群聊原话
const c4 = digests.recallForTurn(
  {
    convKey: 'qq:u1000000001',
    visibility: 'owner_private',
    isGroup: false,
    isOwner: true,
    isAddressed: true,
    ownerUins,
    senderName: '主人',
    senderUin: '1000000001',
    queryText: '诶诶，你怎么在群里损我',
    nowMs: Date.parse('2026-12-08T11:56:51.000Z'),
  },
  { dbPath },
)
assert.ok(c4.stats.crossScene > 0, '用例4私聊应召回群聊原话')
assert.ok(c4.text.includes('展示成果环节说是') && c4.text.includes('行吧，那你展示'), '用例4应包含群聊问答原话')

// 用例 5：2026-12-08T11:57:00Z 伴侣端 hub:owner，应同时召回 QQ 私聊与 QQ 群聊记录
const c5 = digests.recallForTurn(
  {
    convKey: 'hub:owner',
    visibility: 'owner_private',
    isGroup: false,
    isOwner: true,
    isAddressed: true,
    ownerUins,
    senderName: '主人',
    senderUin: 'owner',
    queryText: '刚才群里怎么样',
    nowMs: Date.parse('2026-12-08T11:57:00.000Z'),
  },
  { dbPath },
)
assert.ok(c5.stats.crossScene >= 4, '用例5伴侣端应召回多条跨场景记录')
assert.ok(c5.text.includes('[QQ私聊]') && c5.text.includes('[QQ群 3000000001]'), '用例5应同时包含QQ私聊与QQ群记录')

// 用例 6：超时边界 2026-12-08T14:00:00Z（超 60 分钟），crossScene === 0
const c6 = digests.recallForTurn(
  {
    convKey: 'qq:u1000000001',
    visibility: 'owner_private',
    isGroup: false,
    isOwner: true,
    isAddressed: true,
    ownerUins,
    senderName: '主人',
    senderUin: '1000000001',
    queryText: '在干嘛',
    nowMs: Date.parse('2026-12-08T14:00:00.000Z'),
  },
  { dbPath },
)
assert.equal(c6.stats.crossScene, 0, '用例6超过 60 分钟应返回 0')

console.log('ALL_6_CROSS_SCENE_TESTS_PASSED', {
  c1: c1.stats.crossScene,
  c2: c2.stats.crossScene,
  c3: c3.stats.crossScene,
  c4: c4.stats.crossScene,
  c5: c5.stats.crossScene,
  c6: c6.stats.crossScene,
})
