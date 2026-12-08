import assert from 'node:assert/strict'
import { buildEnvelope, normalizeMessageEvent } from '../lib/identity.mjs'
import { mergeDebouncedItems } from '../lib/debounce.mjs'
import {
  applyQuotedSelfWake,
  buildInlineQuote,
  findQuotedEntry,
  normalizeQuoteText,
} from '../lib/quote-resolve.mjs'

const SELF_ID = '2000000001'

// 1. 真实 Anchor 引用段解析（含 data.qq）
const rawAnchorEvent = {
  post_type: 'message',
  message_type: 'group',
  group_id: '3000000001',
  message_id: '9000001',
  time: 1796603531,
  sender: { user_id: '4000000001', nickname: '群友甲', card: '' },
  message: [
    {
      type: 'reply',
      data: {
        id: '9000000',
        text: '这条测试消息怎么从昨天发到今天还没发完？',
        name: '群友乙',
        qq: '111222333',
      },
    },
    { type: 'at', data: { qq: '4000000002' } },
    { type: 'text', data: { text: '哈哈确实' } },
  ],
}
const msg = normalizeMessageEvent(rawAnchorEvent, SELF_ID)
assert.equal(msg.hasReply, true)
assert.equal(msg.replyToId, '9000000')
assert.equal(msg.replyText, '这条测试消息怎么从昨天发到今天还没发完？')
assert.equal(msg.replyName, '群友乙')
assert.equal(msg.replyUin, '111222333')
const env = buildEnvelope(msg, { selfId: SELF_ID, ownerUins: [] })
assert.equal(env.hasReply, true)
assert.equal(env.replyName, '群友乙')
assert.equal(env.replyUin, '111222333')

// 2. 文本引用 + 名字/QQ号匹配命中缓存（含占位符归一化）
const selfNames = new Set(['小丛', 'test A'])
const entries = [
  {
    messageId: '100',
    conversationKey: 'qq:g3000000001',
    senderUin: '999888777',
    displayName: '别人',
    isSelf: false,
    text: '这条测试消息怎么从昨天发到今天还没发完？',
    images: [],
  },
  {
    messageId: '101',
    conversationKey: 'qq:g3000000001',
    senderUin: '111222333',
    displayName: '群友乙',
    isSelf: false,
    text: '这条测试消息怎么从昨天发到今天还没发完？ [图片]',
    images: [{ file: 'a.jpg', url: 'https://example.com/a.jpg' }],
  },
  {
    messageId: '102',
    conversationKey: 'qq:g3000000001',
    senderUin: SELF_ID,
    displayName: '小丛',
    isSelf: true,
    text: '哈哈哈这个表情包太有意思了',
    images: [],
  },
  {
    messageId: '103',
    conversationKey: 'qq:g3000000001',
    senderUin: SELF_ID,
    displayName: '小丛',
    isSelf: true,
    text: '[图片]',
    images: [{ file: 'self.jpg', url: 'https://example.com/self.jpg' }],
  },
]
assert.equal(normalizeQuoteText('你好 [图片]\n世界'), '你好世界')
const hitText = findQuotedEntry(entries, {
  conversationKey: 'qq:g3000000001',
  replyText: '这条测试消息怎么从昨天发到今天还没发完？',
  replyName: '群友乙',
  replyUin: '111222333',
  selfId: SELF_ID,
  selfNames,
  isPrivate: false,
})
assert.equal(hitText?.messageId, '101')

// 3. 图片引用（text 为空）：有 replyUin 时按 senderUin 精准命中（不看昵称）
const hitGroupImgByUin = findQuotedEntry(entries, {
  conversationKey: 'qq:g3000000001',
  replyText: '',
  replyName: '群友乙改名了',
  replyUin: '111222333',
  selfId: SELF_ID,
  selfNames,
  isPrivate: false,
})
assert.equal(hitGroupImgByUin?.messageId, '101')

// 无 replyUin 时退回昵称匹配：群聊名字不匹配则 null
const missGroupImg = findQuotedEntry(entries, {
  conversationKey: 'qq:g3000000001',
  replyText: '',
  replyName: '不存在的群友',
  selfId: SELF_ID,
  selfNames,
  isPrivate: false,
})
assert.equal(missGroupImg, null)

// 4. 冒充防护：群友昵称为「小丛」、replyUin 为别人 -> fromSelf=false，且不会匹配到小丛自己的条目
const spoofInline = buildInlineQuote({
  replyText: '',
  replyName: '小丛',
  replyUin: '88888888',
  selfId: SELF_ID,
  selfNames,
})
assert.equal(spoofInline.fromSelf, false)
const spoofImgHit = findQuotedEntry(entries, {
  conversationKey: 'qq:g3000000001',
  replyText: '',
  replyName: '小丛',
  replyUin: '88888888',
  selfId: SELF_ID,
  selfNames,
  isPrivate: false,
})
assert.equal(spoofImgHit, null)

// 5. 私聊图片引用兜底（含 replyUin）
const privEntries = [
  {
    messageId: '201',
    conversationKey: 'qq:u1000000001',
    senderUin: '1000000001',
    displayName: '主人',
    isSelf: false,
    text: '[图片]',
    images: [{ file: 'p1.jpg' }],
  },
  {
    messageId: '202',
    conversationKey: 'qq:u1000000001',
    senderUin: SELF_ID,
    displayName: '小丛',
    isSelf: true,
    text: '[图片]',
    images: [{ file: 'p2.jpg' }],
  },
]
const privHit = findQuotedEntry(privEntries, {
  conversationKey: 'qq:u1000000001',
  replyText: '',
  replyName: 'test A', // 旧缓存昵称兜底场景
  replyUin: SELF_ID,
  selfId: SELF_ID,
  selfNames,
  isPrivate: true,
})
assert.equal(privHit?.messageId, '202')

// 6. replyUin === selfId 且 replyName 为旧缓存昵称 'test A' -> fromSelf=true 且触发唤醒
const selfInlineByUin = buildInlineQuote({
  replyText: '刚醒呢，还有点犯困',
  replyName: 'test A', // 旧缓存昵称，不靠它认人
  replyUin: SELF_ID,
  selfId: SELF_ID,
  selfNames: new Set(['小丛']), // 故意不含 'test A'，验证纯靠 QQ 号识别
})
assert.equal(selfInlineByUin.fromSelf, true)
const woken = applyQuotedSelfWake({ wake: false, reasons: [], veto: null }, selfInlineByUin)
assert.equal(woken.wake, true)
assert.ok(woken.reasons.includes('reply'))
const vetoed = applyQuotedSelfWake({ wake: false, reasons: [], veto: 'first_at_not_self' }, selfInlineByUin)
assert.equal(vetoed.wake, false)

// 7. mergeDebouncedItems 保留 replyUin 与 reply 段的 data.qq（含 id 为空串）
const rawNoId = {
  post_type: 'message',
  message_type: 'private',
  message_id: '301',
  time: 1796603540,
  sender: { user_id: '1000000001', nickname: '主人' },
  message: [
    { type: 'reply', data: { id: '', text: '这是刚才那句', name: '小丛', qq: SELF_ID } },
    { type: 'text', data: { text: '第一句' } },
  ],
}
const rawPlain = {
  post_type: 'message',
  message_type: 'private',
  message_id: '302',
  time: 1796603542,
  sender: { user_id: '1000000001', nickname: '主人' },
  message: [{ type: 'text', data: { text: '第二句' } }],
}
const m1 = normalizeMessageEvent(rawNoId, SELF_ID)
const m2 = normalizeMessageEvent(rawPlain, SELF_ID)
const e1 = buildEnvelope(m1, { selfId: SELF_ID, ownerUins: ['1000000001'] })
const e2 = buildEnvelope(m2, { selfId: SELF_ID, ownerUins: ['1000000001'] })
const merged = mergeDebouncedItems([{ msg: m1, envelope: e1 }, { msg: m2, envelope: e2 }], { selfId: SELF_ID })
assert.equal(merged.envelope.hasReply, true)
assert.equal(merged.envelope.replyText, '这是刚才那句')
assert.equal(merged.envelope.replyName, '小丛')
assert.equal(merged.envelope.replyUin, SELF_ID)
assert.equal(merged.msg.segments[0].type, 'reply')
assert.equal(merged.msg.segments[0].data.text, '这是刚才那句')
assert.equal(merged.msg.segments[0].data.qq, SELF_ID)

console.log('QUOTE_FIX_TESTS_PASSED')
