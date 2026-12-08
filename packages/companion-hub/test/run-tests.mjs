import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isAllowedClientIp, checkAuth, redactSensitive } from '../lib/security.mjs'
import { PaceController } from '../lib/pace-controller.mjs'
import { ReverseViewer } from '../lib/reverse-viewer.mjs'
import { FishAudioTtsProvider, MiniMaxTtsProvider, TtsDiskCache, TtsManager, adaptExpressionTags, enrichExpressionForVoice, resolveVoiceEmotion, stripFeelAndInternal } from '../lib/tts-adapter.mjs'
import { AsrManager, FishAudioAsrProvider } from '../lib/asr-adapter.mjs'
import { GeminiLiveManager } from '../lib/gemini-live.mjs'
import { parseClientMessage } from '../lib/protocol.mjs'
import { createHubServer } from '../bin/hub-server.mjs'
import { createDesktopGrabber } from '../bin/desktop-grabber.mjs'
import { VoiceStudio } from '../lib/voice-studio.mjs'
import { renderConsoleHtml } from '../lib/web-console.mjs'
import { MemorySync } from '../lib/memory-sync.mjs'
import { BrainBridge } from '../lib/brain-bridge.mjs'

let passed = 0
async function run(name, fn) {
  await fn()
  passed += 1
  console.log(`PASS ${passed} ${name}`)
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaocong-hub-test-'))

try {
  await run('security IP 守卫与凭据脱敏', async () => {
    assert.equal(isAllowedClientIp('127.0.0.1'), true)
    assert.equal(isAllowedClientIp('::ffff:100.64.0.10'), true)
    assert.equal(isAllowedClientIp('100.64.0.1'), true)
    assert.equal(isAllowedClientIp('100.127.255.254'), true)
    assert.equal(isAllowedClientIp('189.105.64.101'), false)
    assert.equal(isAllowedClientIp('192.168.1.5'), false)
    assert.equal(checkAuth({ headers: { authorization: 'Bearer abc' }, url: '/' }, 'abc').ok, true)
    assert.equal(checkAuth({ headers: {}, url: '/?token=abc' }, 'abc').ok, true)
    assert.equal(checkAuth({ headers: {}, url: '/' }, 'abc').ok, false)
    assert.equal(redactSensitive('token=secret123 Bearer myjwt'), 'token=*** Bearer ***')
  })

  await run('pace-controller 遮罩清空与冷却控制', async () => {
    let now = 100_000
    const pace = new PaceController({ cooldownMs: 45_000, minChangeScore: 0.25, clock: () => now })
    const r1 = pace.ingestFrame({ data: 'AQID', changeScore: 0.5 })
    assert.equal(r1.triggerAutoComment, true)
    pace.markAutoComment(now)
    now += 10_000
    assert.equal(pace.ingestFrame({ data: 'AQID', changeScore: 0.8 }).triggerAutoComment, false)
    assert.ok(pace.getAttachableFrame())
    const masked = pace.ingestFrame({ data: 'AQID', masked: true })
    assert.equal(masked.reason, 'masked')
    assert.equal(pace.getAttachableFrame(), null)
    pace.setMode({ paused: true })
    assert.equal(pace.canAcceptUtterance().ok, false)
  })

  await run('tts-adapter 情感映射、MiniMax SSE 流解析与 72h 缓存', async () => {
    const stripped = stripFeelAndInternal('哈哈太逗了\n[[feel:v=0.7,c=0.2,i=0.6,r=开心]]')
    assert.equal(stripped.text, '哈哈太逗了')
    assert.equal(stripped.feel.v, 0.7)
    const emo = resolveVoiceEmotion({ feel: stripped.feel })
    assert.equal(emo.emotion, 'happy')
    assert.equal(emo.speed, 1.04)

    let calls = 0
    const sse = [
      'data: {"data":{"audio":"49443301","status":1}}',
      'data: {"data":{"audio":"49443302","status":1}}',
      'data: {"data":{"audio":"99999999","status":2},"extra_info":{"audio_length":100}}',
    ].join('\n') + '\n'
    const provider = new MiniMaxTtsProvider({
      apiKey: 'test-only-dummy',
      fetchImpl: async () => {
        calls += 1
        return new Response(new ReadableStream({
          start(c) { c.enqueue(new TextEncoder().encode(sse)); c.close() },
        }), { status: 200 })
      },
    })
    const mgr = new TtsManager({
      providers: [provider],
      preferred: 'minimax',
      cache: new TtsDiskCache({ cacheDir: path.join(tmpDir, 'audio') }),
    })
    const out1 = []
    for await (const x of mgr.synthesizeStream({ text: '测试语音', feel: stripped.feel })) out1.push(x.chunk)
    assert.equal(Buffer.concat(out1).toString('hex'), '4944330149443302')
    assert.equal(calls, 1)

    const out2 = []
    for await (const x of mgr.synthesizeStream({ text: '测试语音', feel: stripped.feel })) {
      assert.equal(x.cacheHit, true)
      out2.push(x.chunk)
    }
    assert.equal(calls, 1)
    assert.equal(Buffer.concat(out2).toString('hex'), '4944330149443302')
  })

  await run('reverse-viewer 无人订阅零定时器与三级降级', async () => {
    const shotDir = path.join(tmpDir, 'shots')
    fs.mkdirSync(shotDir, { recursive: true })
    const rv = new ReverseViewer({
      cdpPort: 59999,
      screenshotDir: shotDir,
      getLifeSummary: async () => '正在发呆',
      fetchImpl: async () => { throw new Error('offline') },
    })
    assert.equal(rv._timer, null)
    const idle = await rv.captureOnce()
    assert.equal(idle.source, 'idle')
    assert.equal(idle.summary, '正在发呆')
    fs.writeFileSync(path.join(shotDir, 'shot.png'), Buffer.from('PNGDATA'))
    const fileRes = await rv.captureOnce()
    assert.equal(fileRes.source, 'browser-file')
    assert.equal(Buffer.from(fileRes.data, 'base64').toString(), 'PNGDATA')
  })

  await run('hub-server 拒绝 0.0.0.0 与端到端 WS 陪看+流式音频', async () => {
    assert.throws(() => createHubServer({ host: '0.0.0.0', port: 0 }), /安全护栏/)
    const hub = createHubServer({
      host: '127.0.0.1',
      port: 0,
      audioCacheDir: path.join(tmpDir, 'hub-cache'),
      ttsSecretFile: path.join(tmpDir, 'none-tts.json'),
      hubSecretFile: path.join(tmpDir, 'none-hub.json'),
      minimaxApiKey: '',
      fishApiKey: '',
      pingIntervalMs: 0,
      brainBridge: {
        getLifeState: async () => ({ band: 'good', moodScore: 0.5, summary: '心情不错' }),
        chatTurn: async ({ text, images }) => ({
          reply: `收到：${text}（附图${images.length}张）`,
          silent: false,
          feel: { v: 0.6 },
          mood: { band: 'good', moodScore: 0.5 },
        }),
      },
      reverseViewer: new ReverseViewer({
        cdpPort: 59999,
        screenshotDir: path.join(tmpDir, 'empty'),
        getLifeSummary: async () => '看网页中',
        fetchImpl: async () => { throw new Error('no') },
      }),
    })
    const { host, port } = await hub.start()
    try {
      const h = await fetch(`http://${host}:${port}/health`)
      assert.equal(h.status, 200)
      const hJson = await h.json()
      assert.equal(hJson.ok, true)

      const got = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://${host}:${port}/ws`)
        const events = []
        const timer = setTimeout(() => reject(new Error('ws_timeout')), 5000)
        ws.addEventListener('open', () => {
          ws.send(JSON.stringify({ v: 1, type: 'hello', id: 'h1', payload: { deviceName: 'TestPC', platform: 'win' } }))
          ws.send(JSON.stringify({ v: 1, type: 'screen.frame', payload: { data: 'AQID', allowAutoComment: false } }))
          ws.send(JSON.stringify({ v: 1, type: 'voice.utterance', id: 'u1', payload: { text: '看下画面', wantAudio: true } }))
        })
        ws.addEventListener('message', (ev) => {
          const msg = JSON.parse(String(ev.data))
          events.push(msg)
          if (msg.type === 'assistant.audio.end') {
            clearTimeout(timer)
            ws.close()
            resolve(events)
          }
        })
        ws.addEventListener('error', (e) => reject(e))
      })

      assert.ok(got.some((e) => e.type === 'hello.ack'))
      const txt = got.find((e) => e.type === 'assistant.text')
      assert.ok(txt?.payload?.text.includes('附图1张'))
      assert.ok(got.some((e) => e.type === 'assistant.audio.start' && e.payload.provider === 'mock'))
      assert.ok(got.filter((e) => e.type === 'assistant.audio.chunk').length >= 1)
    } finally {
      await hub.stop()
    }
  })

  await run('web-console 内联脚本语法校验', async () => {
    const html = renderConsoleHtml()
    const m = /<script>([\s\S]*?)<\/script>/.exec(html)
    assert.ok(m && m[1], 'missing inline script')
    new Function(m[1])
  })

  await run('pace-controller 动态配置与自动吐槽开关', async () => {
    let now = 200_000
    const pace = new PaceController({ cooldownMs: 45_000, minChangeScore: 0.25, clock: () => now })
    pace.setConfig({ autoCommentEnabled: false, cooldownMs: 10_000 })
    assert.equal(pace.cooldownMs, 15_000)
    assert.equal(pace.ingestFrame({ data: 'AQID', changeScore: 0.9 }).triggerAutoComment, false)
    pace.setConfig({ autoCommentEnabled: true })
    assert.equal(pace.ingestFrame({ data: 'AQID', changeScore: 0.9 }).triggerAutoComment, true)
    pace.ingestFrame({ masked: true })
    assert.equal(pace.masked, true)
    assert.equal(pace.getAttachableFrame(), null)
  })

  await run('memory-sync 写 episodes、满轮自动归档与 WS session.archive', async () => {
    const written = []
    const digested = []
    const mem = new MemorySync({
      dbPath: path.join(tmpDir, 'mock.db'),
      autoDigestEvery: 2,
      episodeStore: { write: async (row) => { written.push(row); return true }, close: () => {} },
      digestsMod: {
        recallForTurn: () => ({ ok: true, text: '[回忆] 之前一起看过游戏画面' }),
        buildDigestFromEpisodes: (arg) => { digested.push(arg); return { ok: true, id: 1 } },
      },
    })
    assert.match(await mem.recall({ queryText: '游戏' }), /看过游戏画面/)
    await mem.recordTurn({ userText: '看我这波操作', assistantText: '厉害呀', hasImage: true })
    assert.equal(written.length, 2)
    assert.equal(written[0].conversationKey, 'hub:owner')
    assert.match(written[0].text, /^\[屏幕画面\]/)
    await mem.recordTurn({ userText: '下一把', assistantText: '冲' })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(digested.length, 1)
    assert.equal(digested[0].visibility, 'owner_private')
    assert.equal(mem.stats().digestCount, 1)
  })

  await run('brain-bridge 聚合生活状态与 reverse-viewer 附带 life', async () => {
    const bb = new BrainBridge({
      lifeUrl: 'http://127.0.0.1:39999',
      fetchImpl: async (url) => {
        if (url.endsWith('/state')) return new Response(JSON.stringify({ mood: { band: 'good', moodScore: 0.6 }, energy: 0.8 }), { status: 200 })
        if (url.endsWith('/state/summary')) return new Response(JSON.stringify({ summary: '精神不错' }), { status: 200 })
        return new Response(JSON.stringify({ isSleeping: false, backgroundActivity: { title: '逛鲸鲸社区' }, activeThoughts: ['想看电影'] }), { status: 200 })
      },
    })
    const rv = new ReverseViewer({
      cdpPort: 59999,
      screenshotDir: path.join(tmpDir, 'no-shots'),
      getLifeSnapshot: () => bb.getLifeState(),
      fetchImpl: async () => { throw new Error('offline') },
    })
    const frame = await rv.captureOnce()
    assert.equal(frame.source, 'idle')
    assert.equal(frame.life.band, 'good')
    assert.equal(frame.life.backgroundTitle, '逛鲸鲸社区')
    assert.deepEqual(frame.life.activeThoughts, ['想看电影'])
  })

  await run('reverse-viewer 4 源切换 (qr / desktop / auto 降级)', async () => {
    const qrPath = path.join(tmpDir, 'qr.png')
    fs.writeFileSync(qrPath, Buffer.from('QRPNG'))
    const grabber = createDesktopGrabber({
      host: '127.0.0.1',
      port: 0,
      minIntervalMs: 0,
      grabImpl: async () => Buffer.from('JPGDATA'),
    })
    const { host, port } = await grabber.start()
    try {
      const rv = new ReverseViewer({
        cdpPort: 59999,
        screenshotDir: path.join(tmpDir, 'no-shots'),
        desktopGrabberUrl: `http://${host}:${port}/grab`,
        qrFilePath: qrPath,
        fetchImpl: async (u, opts) => (String(u).includes('/json/list') ? Promise.reject(new Error('no_cdp')) : fetch(u, opts)),
      })
      const qrRes = await rv.captureOnce({ mode: 'qr' })
      assert.equal(qrRes.source, 'anchor-qr')
      assert.equal(Buffer.from(qrRes.data, 'base64').toString(), 'QRPNG')

      const deskRes = await rv.captureOnce({ mode: 'desktop' })
      assert.equal(deskRes.source, 'desktop')
      assert.equal(Buffer.from(deskRes.data, 'base64').toString(), 'JPGDATA')

      const autoRes = await rv.captureOnce({ mode: 'auto' })
      assert.equal(autoRes.source, 'desktop')
    } finally {
      await grabber.stop()
    }
  })

  await run('voice-studio MiniMax 捏声 -> Fish 克隆 -> 热切换闭环', async () => {
    const secPath = path.join(tmpDir, 'tts-secret.json')
    fs.writeFileSync(secPath, JSON.stringify({
      provider: 'mock',
      minimax: { apiKey: 'dummy-mm-key', designEndpoint: 'https://api.minimaxi.com/v1/voice_design' },
      fish: { apiKey: 'dummy-fish-key', modelEndpoint: 'https://api.fish.audio/model' },
    }))
    const mgr = new TtsManager({
      providers: [
        new MiniMaxTtsProvider({ apiKey: 'dummy-mm-key' }),
        new FishAudioTtsProvider({ apiKey: 'dummy-fish-key' }),
      ],
      preferred: 'mock',
    })
    const studio = new VoiceStudio({
      studioDir: path.join(tmpDir, 'studio'),
      ttsSecretFile: secPath,
      ttsManager: mgr,
      fetchImpl: async (url) => {
        if (String(url).includes('voice_design')) {
          return new Response(JSON.stringify({ base_resp: { status_code: 0 }, voice_id: 'mm_custom_1', trial_audio: '4944330102' }), { status: 200 })
        }
        if (String(url).includes('/model')) {
          return new Response(JSON.stringify({ _id: 'fish_ref_999' }), { status: 200 })
        }
        throw new Error('unexpected_url:' + url)
      },
    })
    const designed = await studio.designWithMiniMax({ name: '清甜版', prompt: '清甜女生' })
    assert.equal(designed.voiceId, 'mm_custom_1')
    assert.equal(studio.readSampleAudio(designed.id).toString('hex'), '4944330102')

    const cloned = await studio.cloneToFish({ sampleId: designed.id, title: '小丛Fish' })
    assert.equal(cloned.referenceId, 'fish_ref_999')

    const active = studio.activate({ provider: 'fish', referenceId: cloned.referenceId })
    assert.equal(active.activeProvider, 'fish')
    assert.equal(active.voiceId, 'fish_ref_999')
    // 确认密钥未丢失且 status 不泄露密钥
    const saved = JSON.parse(fs.readFileSync(secPath, 'utf8'))
    assert.equal(saved.minimax.apiKey, 'dummy-mm-key')
    assert.equal(JSON.stringify(active).includes('dummy'), false)
  })

  await run('voice-studio 删除样本、Fish 声库搜索与无 ref 拦截', async () => {
    const secPath = path.join(tmpDir, 'tts-secret2.json')
    fs.writeFileSync(secPath, JSON.stringify({ provider: 'fish', fish: { apiKey: 'dummy-fish' } }))
    const stDir = path.join(tmpDir, 'studio2')
    const mgr = new TtsManager({ providers: [new FishAudioTtsProvider({ apiKey: 'dummy-fish' })], preferred: 'fish' })
    const studio = new VoiceStudio({
      studioDir: stDir,
      ttsSecretFile: secPath,
      ttsManager: mgr,
      fetchImpl: async (url) => {
        if (String(url).includes('/model?')) {
          return new Response(JSON.stringify({ items: [{ _id: 'ref_1', title: '日常少女', task_count: 100 }] }), { status: 200 })
        }
        return new Response(JSON.stringify({ base_resp: { status_code: 0 }, voice_id: 'v1', trial_audio: '4944' }), { status: 200 })
      },
    })
    fs.mkdirSync(stDir, { recursive: true })
    fs.writeFileSync(path.join(stDir, 'a.mp3'), Buffer.from('MP3'))
    studio._writeCatalog([
      { id: 's1', name: 'A', provider: 'minimax', audioFile: 'a.mp3' },
      { id: 's2', name: 'B', provider: 'fish', audioFile: 'a.mp3' },
    ])
    studio.deleteSample('s1')
    assert.equal(fs.existsSync(path.join(stDir, 'a.mp3')), true)
    studio.deleteSample('s2')
    assert.equal(fs.existsSync(path.join(stDir, 'a.mp3')), false)
    const libs = await studio.searchFishLibrary({ query: '少女' })
    assert.equal(libs[0].referenceId, 'ref_1')

    const hub = createHubServer({
      host: '127.0.0.1',
      port: 0,
      ttsSecretFile: secPath,
      hubSecretFile: path.join(tmpDir, 'none-hub2.json'),
      minimaxApiKey: '',
      fishApiKey: 'dummy-fish',
      pingIntervalMs: 0,
      brainBridge: { getLifeState: async () => ({ band: 'calm', moodScore: 0, summary: '' }), chatTurn: async () => ({ silent: true }) },
    })
    const { host, port } = await hub.start()
    try {
      const r = await fetch(`http://${host}:${port}/api/tts/preview`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '你好', provider: 'fish' }),
      })
      assert.equal(r.status, 400)
      const j = await r.json()
      assert.equal(j.reason, 'fish_reference_required')
    } finally {
      await hub.stop()
    }
  })

  await run('tts-adapter 跨引擎自然标签转译与 MiniMax 情绪防压制', async () => {
    const mm1 = adaptExpressionTags('（chuckle） 真绝了 [laugh] [whisper] <#0.3#> <soft>轻轻</soft>', 'minimax')
    assert.equal(mm1.hasInlineTags, true)
    assert.equal(mm1.text, '(chuckle) 真绝了 (laughs) <#0.3#> 轻轻')

    const fa1 = adaptExpressionTags('(chuckle) 【sigh】 (sighs) <#0.3#> <soft> <whisper>悄悄说</whisper>', 'fish')
    assert.equal(fa1.hasInlineTags, true)
    assert.equal(fa1.text, '[chuckle] [sigh] [sigh] …… [soft] <whisper>悄悄说</whisper>')

    let capturedBody = null
    const mmProv = new MiniMaxTtsProvider({
      apiKey: 'test-only-dummy',
      fetchImpl: async (_url, init) => {
        capturedBody = JSON.parse(init.body)
        return new Response(new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('data: {"data":{"audio":"49443301","status":1}}\n'))
            c.close()
          },
        }), { status: 200 })
      },
    })
    const mgr = new TtsManager({ providers: [mmProv], preferred: 'minimax' })
    const metas = []
    for await (const item of mgr.synthesizeStream({
      text: '真绝了 [chuckle] <#0.3#>',
      mood: { band: 'calm', moodScore: 0 },
    })) {
      metas.push(item)
    }
    assert.equal(metas[0].emotion, 'auto')
    assert.equal(capturedBody.language_boost, 'Chinese')
    assert.equal(capturedBody.text, '真绝了 (chuckle) <#0.3#>')
    assert.equal(capturedBody.voice_setting.emotion, undefined)
  })

  await run('voice-profile、/api/voice/speak 与双端正式 UI 校验', async () => {
    assert.equal(enrichExpressionForVoice('困死了', { provider: 'fish', mood: { band: 'calm', sleepiness: 0.8 } }), '[soft] 困死了')
    assert.equal(enrichExpressionForVoice('今天开心', { provider: 'fish', mood: { band: 'good' } }), '今天开心')
    assert.equal(enrichExpressionForVoice('[chuckle] 哈哈', { provider: 'fish', mood: { band: 'bottom' } }), '[chuckle] 哈哈')

    const html = renderConsoleHtml()
    assert.ok(html.includes('window.__XIAOCONG_CLIENT__'))
    assert.ok(html.includes('id="btnSound"'))
    assert.equal(html.includes('合成语音播报'), false)

    const hub = createHubServer({
      host: '127.0.0.1',
      port: 0,
      downloadsDir: path.join(tmpDir, 'no-downloads'),
      ttsSecretFile: path.join(tmpDir, 'none-tts3.json'),
      hubSecretFile: path.join(tmpDir, 'none-hub3.json'),
      minimaxApiKey: '',
      fishApiKey: '',
      pingIntervalMs: 0,
      brainBridge: { getLifeState: async () => ({ band: 'good', moodScore: 0.5, summary: '精神不错' }), chatTurn: async () => ({ silent: true }) },
    })
    const { host, port } = await hub.start()
    try {
      const profRes = await fetch(`http://${host}:${port}/api/voice/profile`)
      assert.equal(profRes.status, 200)
      const profJson = await profRes.json()
      assert.equal(profJson.ok, true)
      assert.equal(profJson.profile.displayName, '小丛的声音')

      const spkRes = await fetch(`http://${host}:${port}/api/voice/speak`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '我在呢' }),
      })
      assert.equal(spkRes.status, 200)
      const buf = Buffer.from(await spkRes.arrayBuffer())
      assert.ok(buf.length > 44)

      const dlRes = await fetch(`http://${host}:${port}/download/Xiaocong-Android.apk`)
      assert.equal(dlRes.status, 404)
    } finally {
      await hub.stop()
    }
  })

  await run('ASR 转写、Gemini Live 熔断、协议与连续连麦 UI 校验', async () => {
    assert.equal(parseClientMessage(JSON.stringify({ v: 1, type: 'voice.audio', payload: { data: 'AA==' } })).ok, true)
    assert.equal(parseClientMessage(JSON.stringify({ v: 1, type: 'voice.barge_in', payload: {} })).ok, true)
    assert.equal(parseClientMessage(JSON.stringify({ v: 1, type: 'live.start', payload: {} })).ok, true)

    const asr = new AsrManager({
      provider: new FishAudioAsrProvider({
        apiKey: 'dummy-fish',
        fetchImpl: async () => new Response(JSON.stringify({ text: '小丛在吗', duration: 1.8 }), { status: 200 }),
      }),
    })
    assert.equal(asr.isConfigured(), true)
    const tr = await asr.transcribe({ buffer: Buffer.from('WEBM'), mimeType: 'audio/webm', durationSec: 1.8 })
    assert.equal(tr.text, '小丛在吗')
    assert.equal(asr.status().totalCalls, 1)

    const liveNoKey = new GeminiLiveManager({ secretFile: path.join(tmpDir, 'none-gemini.json'), apiKey: '' })
    const denied = await liveNoKey.start()
    assert.equal(denied.ok, false)
    assert.equal(denied.reason, 'gemini_key_missing')

    const fakeWs = { sent: [], closed: false, addEventListener: () => {}, send: (d) => fakeWs.sent.push(d), close: () => { fakeWs.closed = true } }
    const liveOk = new GeminiLiveManager({
      secretFile: path.join(tmpDir, 'none-gemini2.json'),
      apiKey: 'dummy-gemini',
      wsFactory: () => fakeWs,
    })
    let stoppedReason = ''
    const st = await liveOk.start({ onStop: ({ reason }) => { stoppedReason = reason } })
    assert.equal(st.ok, true)
    assert.equal(liveOk.sendAudio('AAAA'), true)
    assert.equal(liveOk.sendFrame('BBBB'), true)
    liveOk.stop('manual_test')
    assert.equal(stoppedReason, 'manual_test')
    assert.equal(fakeWs.closed, true)

    const html = renderConsoleHtml()
    assert.ok(html.includes('id="btnCall"'))
    assert.ok(html.includes('pushNativeFrame'))
    assert.ok(html.includes('id="btnLiveToggle"'))
  })

  console.log('HUB_ALL_TESTS_PASSED')
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
