import assert from 'node:assert/strict'
import { createHandsVoice } from '../lib/hands-voice.mjs'

let now = 1_700_000_000_000
const sent = []
const hv = createHandsVoice({
  transport: {
    call: async (action, params) => {
      sent.push({ action, params })
      return { message_id: 9001 }
    },
  },
  getOwnerUins: () => ['10001'],
  getActiveContext: () => ({ messageType: 'private', userId: '20002' }),
  fetchImpl: async () => new Response(Buffer.from('FAKE_MP3_BYTES'), {
    status: 200,
    headers: { 'X-TTS-Provider': 'fish' },
  }),
  clock: () => now,
})

const tool = hv.tools[0]
assert.equal(tool.name, 'qq_send_voice')

// 1. 正常私聊合成并发送 record base64://
const r1 = await tool.execute({ text: '哎呀我刚忙完呢，你吃晚饭没？[[feel:v=0.4]]' })
assert.equal(r1.ok, true)
assert.equal(r1.target, 'private:20002')
assert.equal(r1.provider, 'fish')
assert.equal(sent.length, 1)
assert.equal(sent[0].action, 'send_private_msg')
assert.equal(sent[0].params.message[0].type, 'record')
assert.ok(sent[0].params.message[0].data.file.startsWith('base64://'))

// 2. 冷却拦截
const rCool = await tool.execute({ text: '再说一句看看' })
assert.equal(rCool.ok, false)
assert.equal(rCool.code, 'COOLDOWN')

// 3. 字数过短/过长拦截
now += 65_000
const rShort = await tool.execute({ text: '嗯嗯' })
assert.equal(rShort.ok, false)
assert.equal(rShort.code, 'TEXT_LENGTH')

const rLong = await tool.execute({ text: '字'.repeat(245) })
assert.equal(rLong.ok, false)
assert.equal(rLong.code, 'TEXT_LENGTH')

// 4. 群聊（非主人）拦截 PRIVATE_ONLY
const hvGroup = createHandsVoice({
  transport: { call: async () => ({}) },
  getOwnerUins: () => ['10001'],
  getActiveContext: () => ({ messageType: 'group', groupId: '88888', userId: '30003' }),
  fetchImpl: async () => new Response(Buffer.from('X'), { status: 200 }),
  clock: () => now,
})
const rGroup = await hvGroup.tools[0].execute({ text: '在群里发语音试试' })
assert.equal(rGroup.ok, false)
assert.equal(rGroup.code, 'PRIVATE_ONLY')

const rStrangers = await hvGroup.tools[0].execute({ text: '给陌生人发一条', user_id: '99999' })
assert.equal(rStrangers.ok, false)
assert.equal(rStrangers.code, 'PRIVATE_ONLY')

// 5. 日上限拦截（30 条/日）
const hvCap = createHandsVoice({
  transport: { call: async () => ({ message_id: 1 }) },
  getOwnerUins: () => ['10001'],
  getActiveContext: () => ({ messageType: 'private', userId: '10001' }),
  fetchImpl: async () => new Response(Buffer.from('X'), { status: 200 }),
  clock: () => now,
})
for (let i = 0; i < 30; i += 1) {
  now += i > 0 && i % 10 === 0 ? 3_660_000 : 65_000
  const okRes = await hvCap.tools[0].execute({ text: `第${i + 1}条测试语音内容` })
  assert.equal(okRes.ok, true)
}
now += 65_000
const rCap = await hvCap.tools[0].execute({ text: '第31条应该被拦截' })
assert.equal(rCap.ok, false)
assert.equal(rCap.code, 'DAILY_CAP')

// 6. Hub 500 优雅降级不抛错
const hvErr = createHandsVoice({
  transport: { call: async () => ({}) },
  getOwnerUins: () => ['10001'],
  fetchImpl: async () => new Response('fail', { status: 500 }),
  clock: () => now,
})
const rErr = await hvErr.tools[0].execute({ text: '声音服务挂了也能优雅降级' })
assert.equal(rErr.ok, false)
assert.equal(rErr.code, 'VOICE_HUB_UNAVAILABLE')

console.log('HANDS_VOICE_TESTS_PASSED')
