export function renderConsoleHtml({ title = '小丛' } = {}) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<title>${title}</title>
<style>
  :root { color-scheme: dark; --bg:#0f1218; --card:#171c26; --sub:#11151d; --bd:#273042; --fg:#e6edf7; --mut:#8b99b0; --acc:#5da9ff; --ok:#3dd68c; --warn:#f7b955; --err:#ff6b7a; }
  * { box-sizing:border-box; }
  html, body { height:100%; margin:0; background:var(--bg); color:var(--fg); font-family:system-ui,-apple-system,"Segoe UI",sans-serif; }
  body { display:flex; flex-direction:column; padding:12px; gap:12px; overflow:hidden; }
  header { display:flex; flex-wrap:wrap; gap:8px; align-items:center; justify-content:space-between; background:var(--card); border:1px solid var(--bd); border-radius:12px; padding:10px 14px; flex-shrink:0; }
  .brand { display:flex; align-items:center; gap:8px; font-weight:700; font-size:15px; }
  .dot { width:9px; height:9px; border-radius:999px; background:var(--mut); display:inline-block; }
  .dot.ok { background:var(--ok); box-shadow:0 0 8px rgba(61,214,140,.6); }
  .dot.paused { background:var(--err); }
  .pill { display:inline-block; padding:3px 10px; border-radius:999px; font-size:12px; background:#212836; color:var(--mut); }
  .pill.ok { background:rgba(61,214,140,.15); color:var(--ok); }
  .pill.warn { background:rgba(247,185,85,.15); color:var(--warn); }
  .pill.paused { background:rgba(255,107,122,.18); color:var(--err); }
  .row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
  button { background:var(--acc); color:#071321; border:none; border-radius:8px; padding:7px 12px; font-weight:600; cursor:pointer; font-size:13px; min-height:34px; }
  button.sec { background:#242c3b; color:var(--fg); }
  button.warn { background:var(--warn); color:#1f1403; }
  button.danger { background:var(--err); color:#1a0608; }
  .mainGrid { flex:1; min-height:0; display:grid; grid-template-columns:1.05fr 1fr; gap:12px; }
  .col { display:flex; flex-direction:column; gap:12px; min-height:0; overflow:auto; }
  .card { background:var(--card); border:1px solid var(--bd); border-radius:12px; padding:12px; display:flex; flex-direction:column; gap:10px; }
  .chatCard { min-height:0; height:100%; }
  h2 { margin:0; font-size:14px; }
  .screen { min-height:170px; background:#090b10; border:1px dashed var(--bd); border-radius:8px; display:flex; align-items:center; justify-content:center; overflow:hidden; padding:8px; text-align:center; color:var(--mut); font-size:13px; }
  .screen img, .screen canvas { max-width:100%; max-height:280px; border-radius:6px; }
  .lifeBox { background:var(--sub); border:1px solid var(--bd); border-radius:8px; padding:10px; font-size:13px; line-height:1.55; }
  .lifeBox .mut { color:var(--mut); font-size:12px; }
  input[type=text], select { background:#0c1017; color:var(--fg); border:1px solid var(--bd); border-radius:8px; padding:8px 10px; font:inherit; }
  input[type=text] { flex:1; min-width:140px; }
  .chat { flex:1; min-height:220px; background:#0b0e14; border:1px solid var(--bd); border-radius:8px; padding:10px; overflow:auto; display:flex; flex-direction:column; gap:8px; }
  .msg { max-width:88%; padding:8px 11px; border-radius:10px; font-size:13px; line-height:1.5; white-space:pre-wrap; word-break:break-word; }
  .msg.me { align-self:flex-end; background:#1e3554; color:#eaf3ff; }
  .msg.bot { align-self:flex-start; background:#1c2330; border:1px solid #2b3548; }
  .msg.auto { align-self:flex-start; background:#232033; border:1px solid #3c345e; }
  .msg.sys { align-self:center; background:transparent; color:var(--mut); font-size:12px; padding:2px 6px; }
  .tag { font-size:11px; color:var(--mut); margin-left:6px; }
  .settingsDrawer { display:none; flex-direction:column; gap:12px; background:var(--card); border:1px solid var(--bd); border-radius:12px; padding:12px; max-height:70vh; overflow:auto; flex-shrink:0; }
  .settingsDrawer.open { display:flex; }
  .tabBar { display:none; }
  @media (max-width: 760px) {
    body { padding:8px; padding-bottom:calc(62px + env(safe-area-inset-bottom)); gap:8px; }
    header { padding:8px 10px; }
    .hideSm { display:none !important; }
    .mainGrid { display:block; flex:1; min-height:0; overflow:auto; }
    .col { height:100%; overflow:auto; }
    .pane { display:none !important; }
    body[data-tab="chat"] .paneChat { display:flex !important; height:100%; }
    body[data-tab="watch"] .paneWatch { display:flex !important; }
    body[data-tab="share"] .paneShare { display:flex !important; }
    body[data-tab="settings"] .paneSettings { display:flex !important; max-height:none; }
    .tabBar { display:grid; grid-template-columns:repeat(4,1fr); gap:6px; position:fixed; left:0; right:0; bottom:0; padding:6px 10px calc(6px + env(safe-area-inset-bottom)); background:#121722; border-top:1px solid var(--bd); z-index:20; }
    .tabBtn { background:transparent; color:var(--mut); font-weight:500; border-radius:8px; padding:8px 4px; min-height:40px; }
    .tabBtn.active { background:#212a3b; color:var(--acc); font-weight:700; }
  }
</style>
</head>
<body data-tab="chat">
<header>
  <div class="row">
    <div class="brand">
      <span id="connDot" class="dot"></span>
      <span>小丛</span>
    </div>
    <span id="wsState" class="pill">连接中…</span>
    <span id="paceState" class="pill hideSm">陪看中</span>
    <span id="memState" class="pill hideSm">记忆 0 轮</span>
  </div>
  <div class="row">
    <button id="btnSound" class="sec">声音: 开</button>
    <button id="btnMask" class="sec">隐私黑屏</button>
    <button id="btnSettings" class="sec hideSm">设定</button>
    <button id="btnPause" class="danger">暂停</button>
  </div>
</header>

<section id="settingsDrawer" class="settingsDrawer pane paneSettings">
  <div class="row" style="justify-content:space-between">
    <h2>伴侣设定与高级管理</h2>
    <div class="row">
      <button id="btnArchive" class="sec">沉淀本场记忆</button>
      <button id="btnStudioToggle" class="sec">高级：声音工坊</button>
    </div>
  </div>
  <div class="row" style="font-size:12px;color:var(--mut)">
    <label><input id="chkAuto" type="checkbox" checked /> 画面大变化时自动搭话</label>
    <label>自动搭话冷却 <span id="cdVal">45</span>s <input id="rngCd" type="range" min="30" max="90" step="5" value="45" style="vertical-align:middle" /></label>
    <span id="voiceInfo" class="mut">声线状态读取中…</span>
    <span id="usageInfo" class="mut">本场估算: ¥0.000</span>
  </div>
  <div class="row" style="font-size:12px;color:var(--mut);border-top:1px solid var(--bd);padding-top:8px">
    <button id="btnLiveToggle" class="sec">方案 B：Gemini Live 极速模式</button>
    <span id="liveInfo">未开启（主力方案 A 运行中，15 分钟自动熔断保护）</span>
  </div>
  <div id="studioCard" class="col" style="display:none;border-top:1px solid var(--bd);padding-top:10px">
    <div class="row" style="justify-content:space-between">
      <strong style="font-size:13px">声音工坊（MiniMax 创造声音 → Fish Audio s3-pro 高表现力）</strong>
      <div id="studioPresets" class="row"></div>
    </div>
    <div class="row">
      <input id="vsName" type="text" placeholder="声线名称，如：清甜日常版" style="max-width:190px" />
      <input id="vsPrompt" type="text" placeholder="用中文描述小丛的嗓音、年龄、语速和说话感觉…" />
    </div>
    <div class="row">
      <input id="vsPreviewText" type="text" placeholder="捏声试听台词（纯中文口语）…" />
      <button id="btnDesign">创造声音</button>
      <span id="vsStatus" style="font-size:12px;color:var(--mut)"></span>
    </div>
    <div class="row" style="border-top:1px solid var(--bd);padding-top:8px">
      <input id="abText" type="text" value="嗯……怎么说呢，这波操作真绝了，(chuckle) <#0.3#> 等会儿歇一下再接着打。" />
      <button id="btnAbMm" class="sec">MiniMax 盲听</button>
      <button id="btnAbFish" class="sec">Fish s3-pro 盲听</button>
      <audio id="abAudio" controls style="height:30px"></audio>
    </div>
    <div style="font-size:11px;color:var(--mut)">自然标签提示（跨引擎自动转译）：(chuckle)/[chuckle]、(sighs)/[sigh]、(laughs)/[laugh]、(emm)、&lt;#0.3#&gt;；Fish 另支持 [whisper]、[soft]、&lt;whisper&gt;悄悄话&lt;/whisper&gt;。</div>
    <div id="vsList" class="col" style="gap:8px;max-height:240px;overflow:auto"></div>
    <div style="border-top:1px solid var(--bd);padding-top:8px">
      <div class="row" style="margin-bottom:6px">
        <strong style="font-size:12px">Fish 真人中文女声库（备选盲听）</strong>
        <input id="fishQuery" type="text" value="女" placeholder="关键词，如：少女、温柔" style="max-width:180px" />
        <button id="btnFishSearch" class="sec">搜索</button>
      </div>
      <div id="fishLibList" class="col" style="gap:6px;max-height:200px;overflow:auto"></div>
    </div>
  </div>
</section>

<div class="mainGrid">
  <div class="col">
    <section class="card pane paneWatch">
      <div class="row" style="justify-content:space-between">
        <h2>她在做什么</h2>
        <div class="row">
          <select id="watchMode" style="font-size:12px;padding:5px 8px">
            <option value="auto">智能画面</option>
            <option value="desktop">云主机桌面</option>
            <option value="edge">她的浏览器</option>
            <option value="qr">帮她扫码</option>
          </select>
          <button id="btnWatch">看她画面</button>
          <button id="btnOnce" class="sec">看一眼</button>
        </div>
      </div>
      <div id="lifeCard" class="lifeBox">正在感受她此刻的状态…</div>
      <div id="watchMeta" style="font-size:12px;color:var(--mut)">未开启实时看屏（0 消耗）</div>
      <div id="screenBox" class="screen">点击「看一眼」或「看她画面」查看云端画面</div>
    </section>

    <section class="card pane paneShare">
      <div class="row" style="justify-content:space-between">
        <h2>共享我的屏幕</h2>
        <button id="btnShare">开始共享屏幕</button>
      </div>
      <div id="shareMeta" style="font-size:12px;color:var(--mut)">未开启共享（仅电脑浏览器可用）</div>
      <div id="shareBox" class="screen">点击「开始共享屏幕」让她陪看你的屏幕（可随时一键隐私黑屏）</div>
    </section>
  </div>

  <section class="card chatCard pane paneChat">
    <div class="row" style="justify-content:space-between">
      <h2>和她说话</h2>
      <div class="row">
        <span id="callState" style="font-size:12px;color:var(--mut)"></span>
        <span id="chatHint" style="font-size:12px;color:var(--mut)">她会直接用声音回答你</span>
      </div>
    </div>
    <div id="chatLog" class="chat"></div>
    <div class="row">
      <button id="btnCall" class="sec">连续连麦</button>
      <input id="utterance" type="text" placeholder="说点什么，共享屏幕时她会看见画面…" />
      <button id="btnMic" class="sec">语音</button>
      <button id="btnSend">发送</button>
    </div>
  </section>
</div>

<nav class="tabBar">
  <button class="tabBtn active" data-go="chat">聊天</button>
  <button class="tabBtn" data-go="watch">看她</button>
  <button class="tabBtn" data-go="share">共享</button>
  <button class="tabBtn" data-go="settings">设定</button>
</nav>

<script>
const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:'
const basePath = location.pathname.replace(/[/]+$/, '')
const qToken = new URLSearchParams(location.search).get('token')
const tkQ = qToken ? '?token=' + encodeURIComponent(qToken) : ''
const wsUrl = wsProto + '//' + location.host + basePath + '/ws' + tkQ
let ws = null, watching = false, paused = false, masked = false
let soundOn = localStorage.getItem('xc_sound') !== '0'
let shareStream = null, shareTimer = null, prevThumb = null, nativeSharing = false
let audioChunks = [], audioType = 'audio/mpeg'
const audioQueue = []
let playingAudio = false, currentAudio = null, currentAudioUrl = ''
let callActive = false, callStream = null, callCtx = null, callTimer = null, callRec = null, callRecChunks = []
let callSpeaking = false, callSpeechSince = 0, callSilenceSince = 0, callNoiseFloor = 0.015
let liveActive = false
const $ = (id) => document.getElementById(id)

function syncSoundUi() {
  $('btnSound').textContent = soundOn ? '声音: 开' : '声音: 静音'
  $('btnSound').className = soundOn ? 'sec' : 'warn'
  $('chatHint').textContent = soundOn ? '她会直接用声音回答你' : '已静音（仅文字回复）'
}
syncSoundUi()

function interruptAudio() {
  audioChunks = []
  while (audioQueue.length > 0) {
    const u = audioQueue.shift()
    try { URL.revokeObjectURL(u) } catch {}
  }
  if (currentAudio) {
    try { currentAudio.pause() } catch {}
    currentAudio = null
  }
  if (currentAudioUrl) {
    try { URL.revokeObjectURL(currentAudioUrl) } catch {}
    currentAudioUrl = ''
  }
  playingAudio = false
}

function playNextAudio() {
  if (playingAudio || audioQueue.length === 0) return
  playingAudio = true
  const url = audioQueue.shift()
  currentAudioUrl = url
  const a = new Audio(url)
  currentAudio = a
  const done = () => {
    if (currentAudio === a) currentAudio = null
    if (currentAudioUrl === url) currentAudioUrl = ''
    try { URL.revokeObjectURL(url) } catch {}
    playingAudio = false
    playNextAudio()
  }
  a.onended = done
  a.onerror = done
  a.play().catch(done)
}

function openTab(tab) {
  const valid = ['chat', 'watch', 'share', 'settings'].includes(tab) ? tab : 'chat'
  document.body.setAttribute('data-tab', valid)
  document.querySelectorAll('.tabBtn').forEach((b) => {
    b.className = b.getAttribute('data-go') === valid ? 'tabBtn active' : 'tabBtn'
  })
  if (window.innerWidth > 760) {
    if (valid === 'settings') $('settingsDrawer').classList.add('open')
    else $('settingsDrawer').classList.remove('open')
  }
}

document.querySelectorAll('.tabBtn').forEach((b) => {
  b.onclick = () => openTab(b.getAttribute('data-go'))
})

function addMsg(kind, text, tagText) {
  const div = document.createElement('div')
  div.className = 'msg ' + kind
  div.textContent = text
  if (tagText) {
    const sp = document.createElement('span')
    sp.className = 'tag'
    sp.textContent = tagText
    div.appendChild(sp)
  }
  $('chatLog').appendChild(div)
  $('chatLog').scrollTop = $('chatLog').scrollHeight
}

function updateMem(m) {
  if (!m) return
  $('memState').textContent = '记忆 ' + (m.totalTurns || 0) + ' 轮 / 归档 ' + (m.digestCount || 0)
}

function updatePace(p) {
  if (!p) return
  paused = !!p.paused
  masked = !!p.masked
  $('paceState').textContent = paused ? '已暂停' : '陪看中'
  $('paceState').className = paused ? 'pill paused hideSm' : 'pill hideSm'
  $('connDot').className = paused ? 'dot paused' : (ws && ws.readyState === 1 ? 'dot ok' : 'dot')
  $('btnPause').textContent = paused ? '恢复' : '暂停'
  $('btnMask').textContent = masked ? '黑屏: 开' : '隐私黑屏'
  $('btnMask').className = masked ? 'warn' : 'sec'
  if (typeof p.autoCommentEnabled === 'boolean') $('chkAuto').checked = p.autoCommentEnabled
  if (p.cooldownMs) {
    const s = Math.round(p.cooldownMs / 1000)
    $('rngCd').value = String(s)
    $('cdVal').textContent = String(s)
  }
}

function renderLife(life) {
  if (!life) return
  const awake = life.isSleeping ? '睡觉中' : '醒着'
  const band = life.band || 'calm'
  const fg = life.foregroundTitle || '无前景专注'
  const bg = life.backgroundTitle || '无后台挂机'
  const thoughts = Array.isArray(life.activeThoughts) && life.activeThoughts.length ? life.activeThoughts.join('；') : '暂无明显惦记'
  $('lifeCard').innerHTML =
    '<div><strong>此刻：</strong>' + awake + ' · 心情 ' + band + '</div>' +
    '<div class="mut">前景：' + fg + ' ｜ 后台：' + bg + '</div>' +
    (life.summary ? '<div class="mut">状态：' + life.summary + '</div>' : '') +
    '<div class="mut">惦记：' + thoughts + '</div>'
}

function renderFrame(p) {
  if (p.life) renderLife(p.life)
  $('watchMeta').textContent = '来源: ' + (p.source || '-') + (p.title ? ' | ' + p.title : '')
  if (p.data) {
    $('screenBox').innerHTML = '<img alt="screen" src="data:' + (p.mediaType || 'image/jpeg') + ';base64,' + p.data + '" />'
  } else {
    $('screenBox').textContent = (p.title || '暂无画面') + (p.summary ? ' — ' + p.summary : '')
  }
}

async function refreshLife() {
  try {
    const r = await fetch(basePath + '/api/life' + tkQ)
    if (r.ok) renderLife(await r.json())
  } catch {}
}

function connect() {
  ws = new WebSocket(wsUrl)
  ws.onopen = () => {
    $('wsState').textContent = '在线'
    $('wsState').className = 'pill ok'
    $('connDot').className = paused ? 'dot paused' : 'dot ok'
    ws.send(JSON.stringify({ v: 1, type: 'hello', payload: { deviceName: navigator.userAgent.includes('Android') ? 'Android-App' : 'PC-Client', platform: navigator.userAgent.includes('Android') ? 'android' : 'win' } }))
  }
  ws.onerror = () => addMsg('sys', '连接异常，正在重连…')
  ws.onclose = () => {
    $('wsState').textContent = '重连中'
    $('wsState').className = 'pill'
    $('connDot').className = 'dot'
    setTimeout(connect, 3000)
  }
  ws.onmessage = (ev) => {
    let msg
    try { msg = JSON.parse(ev.data) } catch { return }
    const p = msg.payload || {}
    if (msg.type === 'hello.ack') {
      if (p.tts) $('voiceInfo').textContent = '当前声音: ' + p.tts.activeProvider + (p.tts.model ? ' / ' + p.tts.model : '')
      if (p.usage) $('usageInfo').textContent = '本场估算: ¥' + Number(p.usage.estimatedRmb || 0).toFixed(3)
      if (p.live) updateLiveUi(p.live)
      updatePace(p.pace)
      updateMem(p.memory)
      if (p.life) renderLife(p.life)
    } else if (msg.type === 'usage.state') {
      $('usageInfo').textContent = '本场估算: ¥' + Number(p.estimatedRmb || 0).toFixed(3)
    } else if (msg.type === 'live.state') {
      updateLiveUi(p)
    } else if (msg.type === 'user.transcript') {
      addMsg('me', p.text, p.hadImage ? '[语音·含画面]' : '[语音]')
      if (callActive) $('callState').textContent = '聆听中…'
    } else if (msg.type === 'watch.frame') {
      renderFrame(p)
    } else if (msg.type === 'mode.state') {
      updatePace(p)
    } else if (msg.type === 'memory.state') {
      updateMem(p)
    } else if (msg.type === 'tts.state') {
      $('voiceInfo').textContent = '当前声音: ' + (p.activeProvider || '-') + (p.model ? ' / ' + p.model : '')
    } else if (msg.type === 'session.archived') {
      updateMem(p.memory)
      addMsg('sys', p.ok ? '已将本场陪看沉淀为长期摘要' : '记忆归档跳过：' + (p.archived?.reason || '暂无新对话'))
    } else if (msg.type === 'assistant.text') {
      const kind = p.isAutoComment ? 'auto' : 'bot'
      const tag = (p.isAutoComment ? '[搭话] ' : '') + (p.hadImage ? '[含画面] ' : '')
      addMsg(kind, p.text, tag.trim())
    } else if (msg.type === 'assistant.audio.start') {
      audioChunks = []
      audioType = p.contentType || 'audio/mpeg'
    } else if (msg.type === 'assistant.audio.chunk') {
      const bin = atob(p.data || '')
      const arr = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
      audioChunks.push(arr)
    } else if (msg.type === 'assistant.audio.end') {
      if (soundOn && audioChunks.length > 0) {
        const blob = new Blob(audioChunks, { type: audioType })
        audioQueue.push(URL.createObjectURL(blob))
        playNextAudio()
      }
      audioChunks = []
    } else if (msg.type === 'error') {
      addMsg('sys', '提示: ' + (p.message || p.code))
    }
  }
}

async function startShare() {
  if (nativeSharing) {
    window.AndroidBridge?.stopScreenShare?.()
    return
  }
  if (shareStream) { stopShare(); return }
  if (window.AndroidBridge && typeof window.AndroidBridge.startScreenShare === 'function') {
    window.AndroidBridge.startScreenShare()
    return
  }
  if (!navigator.mediaDevices?.getDisplayMedia) {
    addMsg('sys', '当前设备不支持浏览器屏幕共享')
    return
  }
  try {
    shareStream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 2 }, audio: false })
  } catch (e) {
    addMsg('sys', '未开启屏幕共享：' + (e?.message || '已取消'))
    return
  }
  const video = document.createElement('video')
  video.srcObject = shareStream
  video.muted = true
  await video.play()
  const canvas = document.createElement('canvas')
  const tCanvas = document.createElement('canvas')
  tCanvas.width = 32; tCanvas.height = 18
  const ctx = canvas.getContext('2d')
  const tCtx = tCanvas.getContext('2d')
  prevThumb = null
  $('btnShare').textContent = '停止共享'
  $('shareBox').innerHTML = ''
  $('shareBox').appendChild(canvas)

  const pump = () => {
    if (!shareStream) return
    if (masked) {
      $('shareMeta').textContent = '隐私黑屏开启（已暂停传帧）'
      return
    }
    const vw = video.videoWidth || 960, vh = video.videoHeight || 540
    const scale = Math.min(1, 960 / vw)
    canvas.width = Math.round(vw * scale)
    canvas.height = Math.round(vh * scale)
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
    tCtx.drawImage(video, 0, 0, 32, 18)
    const cur = tCtx.getImageData(0, 0, 32, 18).data
    let diff = 0
    if (prevThumb) {
      for (let i = 0; i < cur.length; i += 4) diff += Math.abs(cur[i] - prevThumb[i]) + Math.abs(cur[i+1] - prevThumb[i+1]) + Math.abs(cur[i+2] - prevThumb[i+2])
      diff = diff / (32 * 18 * 3 * 255)
    } else {
      diff = 0.35
    }
    prevThumb = new Uint8Array(cur)
    const b64 = canvas.toDataURL('image/jpeg', 0.65).split(',')[1] || ''
    $('shareMeta').textContent = '共享中 ' + canvas.width + 'x' + canvas.height + ' | 变化度 ' + diff.toFixed(2)
    if (ws && ws.readyState === 1 && b64) {
      ws.send(JSON.stringify({ v: 1, type: 'screen.frame', payload: { data: b64, mediaType: 'image/jpeg', width: canvas.width, height: canvas.height, changeScore: Number(diff.toFixed(3)), appTitle: '屏幕共享', allowAutoComment: $('chkAuto').checked, wantAudio: soundOn } }))
    }
  }
  shareStream.getVideoTracks()[0].onended = stopShare
  pump()
  shareTimer = setInterval(pump, 2000)
}

function stopShare() {
  if (nativeSharing) {
    nativeSharing = false
    window.AndroidBridge?.stopScreenShare?.()
  }
  if (shareTimer) { clearInterval(shareTimer); shareTimer = null }
  if (shareStream) { shareStream.getTracks().forEach((t) => t.stop()); shareStream = null }
  prevThumb = null
  $('btnShare').textContent = '开始共享屏幕'
  $('shareMeta').textContent = '未开启共享'
  $('shareBox').textContent = '已停止屏幕共享'
}

function pushNativeFrame(b64, width, height, changeScore) {
  nativeSharing = true
  $('btnShare').textContent = '停止共享'
  if (masked) {
    $('shareMeta').textContent = '隐私黑屏开启（已暂停传帧）'
    return
  }
  $('shareMeta').textContent = '手机共享中 ' + width + 'x' + height + ' | 变化度 ' + Number(changeScore || 0).toFixed(2)
  $('shareBox').innerHTML = '<img alt="share" src="data:image/jpeg;base64,' + b64 + '" />'
  if (ws && ws.readyState === 1 && b64) {
    ws.send(JSON.stringify({ v: 1, type: 'screen.frame', payload: { data: b64, mediaType: 'image/jpeg', width: Number(width) || 720, height: Number(height) || 1280, changeScore: Number(changeScore) || 0, appTitle: '手机屏幕共享', allowAutoComment: $('chkAuto').checked, wantAudio: soundOn } }))
  }
}

function onNativeShareState(active, message) {
  nativeSharing = !!active
  $('btnShare').textContent = nativeSharing ? '停止共享' : '开始共享屏幕'
  $('shareMeta').textContent = message || (nativeSharing ? '手机共享中' : '未开启共享')
  if (!nativeSharing) $('shareBox').textContent = '已停止屏幕共享'
}

function updateLiveUi(st) {
  liveActive = !!st.active
  $('btnLiveToggle').textContent = liveActive ? '关闭方案 B（切回方案 A）' : '方案 B：Gemini Live 极速模式'
  $('btnLiveToggle').className = liveActive ? 'warn' : 'sec'
  if (st.errorMessage) {
    $('liveInfo').textContent = st.errorMessage
    return
  }
  if (st.stopReason === 'max_duration_fuse') {
    $('liveInfo').textContent = '已触发 15 分钟自动熔断，已切回方案 A'
    return
  }
  if (!st.configured) {
    $('liveInfo').textContent = '未配置 Gemini Key（主力方案 A 正常可用）'
    return
  }
  if (liveActive) {
    const left = Math.max(0, Math.round((st.maxSessionSec || 900) - (st.elapsedSec || 0)))
    $('liveInfo').textContent = 'Live 已开启 · 已用 ' + (st.elapsedSec || 0) + 's · 熔断倒计时 ' + left + 's'
  } else {
    $('liveInfo').textContent = '已就绪（按需开启，15 分钟自动熔断保护）'
  }
}

$('btnLiveToggle').onclick = () => {
  if (!ws || ws.readyState !== 1) return
  ws.send(JSON.stringify({ v: 1, type: liveActive ? 'live.stop' : 'live.start', payload: { wantAudio: soundOn } }))
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader()
    fr.onload = () => resolve(String(fr.result || '').split(',')[1] || '')
    fr.onerror = reject
    fr.readAsDataURL(blob)
  })
}

async function startContinuousCall() {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    addMsg('sys', '当前环境不支持连续连麦，请用单次语音或打字')
    return
  }
  try {
    callStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
  } catch (e) {
    addMsg('sys', '无法开启麦克风：' + (e?.message || '权限被拒绝'))
    return
  }
  callActive = true
  callSpeaking = false
  callSpeechSince = 0
  callSilenceSince = 0
  callNoiseFloor = 0.015
  $('btnCall').textContent = '挂断连麦'
  $('btnCall').className = 'danger'
  $('callState').textContent = '聆听中…'

  const AC = window.AudioContext || window.webkitAudioContext
  callCtx = new AC()
  const src = callCtx.createMediaStreamSource(callStream)
  const analyser = callCtx.createAnalyser()
  analyser.fftSize = 1024
  src.connect(analyser)
  const buf = new Float32Array(analyser.fftSize)
  const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
    ? 'audio/webm;codecs=opus'
    : (MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : '')

  const beginUtterance = () => {
    callSpeaking = true
    callSpeechSince = Date.now()
    callRecChunks = []
    interruptAudio()
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ v: 1, type: 'voice.barge_in', payload: {} }))
    $('callState').textContent = '听到你说话…'
    callRec = mimeType ? new MediaRecorder(callStream, { mimeType }) : new MediaRecorder(callStream)
    callRec.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) callRecChunks.push(ev.data) }
    callRec.onstop = async () => {
      const durSec = (Date.now() - callSpeechSince) / 1000
      const recMime = callRec?.mimeType || mimeType || 'audio/webm'
      const chunks = callRecChunks.slice()
      callRecChunks = []
      if (!callActive || durSec < 0.45 || chunks.length === 0) {
        if (callActive) $('callState').textContent = '聆听中…'
        return
      }
      $('callState').textContent = '转写中…'
      try {
        const b64 = await blobToBase64(new Blob(chunks, { type: recMime }))
        if (b64 && ws && ws.readyState === 1) {
          ws.send(JSON.stringify({ v: 1, type: 'voice.audio', payload: { data: b64, mimeType: recMime, durationSec: Number(durSec.toFixed(2)), wantAudio: soundOn } }))
        }
      } catch {}
    }
    callRec.start(200)
  }

  let highSince = 0
  callTimer = setInterval(() => {
    if (!callActive) return
    analyser.getFloatTimeDomainData(buf)
    let sum = 0
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i]
    const rms = Math.sqrt(sum / buf.length)
    const now = Date.now()
    const thresh = Math.max(0.025, callNoiseFloor * 2.4)
    if (!callSpeaking) {
      callNoiseFloor = callNoiseFloor * 0.96 + rms * 0.04
      if (rms > thresh) {
        if (!highSince) highSince = now
        if (now - highSince >= 200) {
          highSince = 0
          beginUtterance()
        }
      } else {
        highSince = 0
      }
    } else {
      if (rms > thresh * 0.75) {
        callSilenceSince = 0
      } else {
        if (!callSilenceSince) callSilenceSince = now
        if (now - callSilenceSince >= 950) {
          callSpeaking = false
          callSilenceSince = 0
          try { if (callRec && callRec.state !== 'inactive') callRec.stop() } catch {}
        }
      }
    }
  }, 50)
}

function stopContinuousCall() {
  callActive = false
  callSpeaking = false
  if (callTimer) { clearInterval(callTimer); callTimer = null }
  try { if (callRec && callRec.state !== 'inactive') callRec.stop() } catch {}
  callRec = null
  if (callCtx) { callCtx.close().catch(() => {}); callCtx = null }
  if (callStream) { callStream.getTracks().forEach((t) => t.stop()); callStream = null }
  $('btnCall').textContent = '连续连麦'
  $('btnCall').className = 'sec'
  $('callState').textContent = ''
}

$('btnCall').onclick = () => { if (callActive) stopContinuousCall(); else startContinuousCall() }

function currentWatchMode() { return $('watchMode').value || 'auto' }
function reverseFrameUrl() {
  const mode = encodeURIComponent(currentWatchMode())
  return basePath + '/api/reverse-frame?mode=' + mode + (qToken ? '&token=' + encodeURIComponent(qToken) : '')
}

function setMasked(next) {
  masked = Boolean(next)
  $('btnMask').textContent = masked ? '黑屏: 开' : '隐私黑屏'
  $('btnMask').className = masked ? 'warn' : 'sec'
  if (ws && ws.readyState === 1 && masked) {
    ws.send(JSON.stringify({ v: 1, type: 'screen.frame', payload: { masked: true } }))
  }
  return masked
}

function toggleMask() { return setMasked(!masked) }
function toggleSound() {
  soundOn = !soundOn
  localStorage.setItem('xc_sound', soundOn ? '1' : '0')
  syncSoundUi()
  return soundOn
}
function togglePause() {
  if (!ws || ws.readyState !== 1) return paused
  ws.send(JSON.stringify({ v: 1, type: 'mode.switch', payload: { paused: !paused } }))
  return !paused
}

$('btnShare').onclick = startShare
$('btnWatch').onclick = () => {
  if (!ws || ws.readyState !== 1) return
  watching = !watching
  ws.send(JSON.stringify({ v: 1, type: watching ? 'watch.subscribe' : 'watch.unsubscribe', payload: { fps: 1.0, mode: currentWatchMode() } }))
  $('btnWatch').textContent = watching ? '停止看屏' : '看她画面'
  if (!watching) $('watchMeta').textContent = '已停止看屏订阅（0 消耗）'
}
$('watchMode').onchange = async () => {
  if (watching && ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ v: 1, type: 'watch.subscribe', payload: { fps: 1.0, mode: currentWatchMode() } }))
  } else {
    const r = await fetch(reverseFrameUrl())
    if (r.ok) renderFrame(await r.json())
  }
}
$('btnOnce').onclick = async () => {
  const r = await fetch(reverseFrameUrl())
  if (r.ok) renderFrame(await r.json())
}
$('btnSound').onclick = toggleSound
$('btnMask').onclick = toggleMask
$('btnPause').onclick = togglePause
$('btnSettings').onclick = () => {
  const isOpen = $('settingsDrawer').classList.toggle('open')
  if (isOpen && $('studioCard').style.display !== 'none') loadStudio()
}
$('btnArchive').onclick = () => {
  if (!ws || ws.readyState !== 1) return
  ws.send(JSON.stringify({ v: 1, type: 'session.archive', payload: {} }))
}
$('chkAuto').onchange = () => {
  if (!ws || ws.readyState !== 1) return
  ws.send(JSON.stringify({ v: 1, type: 'pace.config', payload: { autoCommentEnabled: $('chkAuto').checked } }))
}
$('rngCd').oninput = () => { $('cdVal').textContent = $('rngCd').value }
$('rngCd').onchange = () => {
  if (!ws || ws.readyState !== 1) return
  ws.send(JSON.stringify({ v: 1, type: 'pace.config', payload: { cooldownMs: Number($('rngCd').value) * 1000 } }))
}

function sendUtterance() {
  if (!ws || ws.readyState !== 1) return
  const text = $('utterance').value.trim()
  if (!text) return
  addMsg('me', text, shareStream && !masked ? '[附带屏幕]' : '')
  ws.send(JSON.stringify({ v: 1, type: 'voice.utterance', payload: { text, wantAudio: soundOn } }))
  $('utterance').value = ''
}
$('btnSend').onclick = sendUtterance
$('utterance').onkeydown = (e) => { if (e.key === 'Enter') sendUtterance() }

$('btnMic').onclick = () => {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition
  if (!SR) { addMsg('sys', '当前环境不支持语音转文字，请直接打字'); return }
  const rec = new SR()
  rec.lang = 'zh-CN'
  rec.interimResults = false
  $('btnMic').textContent = '聆听中…'
  rec.onresult = (ev) => {
    const txt = ev.results?.[0]?.[0]?.transcript || ''
    if (txt) { $('utterance').value = txt; sendUtterance() }
  }
  rec.onerror = (ev) => addMsg('sys', '语音识别未成功：' + (ev.error || 'unknown'))
  rec.onend = () => { $('btnMic').textContent = '语音' }
  rec.start()
}

async function loadStudio() {
  try {
    const r = await fetch(basePath + '/api/voice-studio/list' + tkQ)
    if (!r.ok) return
    const data = await r.json()
    if (data.active) {
      $('voiceInfo').textContent = '当前声音: ' + data.active.activeProvider + (data.active.model ? ' / ' + data.active.model : '')
    }
    const pBox = $('studioPresets')
    pBox.innerHTML = ''
    for (const pr of (data.presets || [])) {
      const b = document.createElement('button')
      b.className = 'sec'
      b.textContent = pr.label
      b.onclick = () => {
        $('vsName').value = pr.label
        $('vsPrompt').value = pr.prompt
        $('vsPreviewText').value = pr.previewText
      }
      pBox.appendChild(b)
    }
    const listBox = $('vsList')
    listBox.innerHTML = ''
    for (const s of (data.samples || [])) {
      const row = document.createElement('div')
      row.className = 'lifeBox row'
      row.style.justifyContent = 'space-between'
      const info = document.createElement('div')
      info.innerHTML = '<strong>' + s.name + '</strong> <span class="mut">[' + s.provider + '] ' + (s.referenceId || s.voiceId || '') + '</span>'
      const ops = document.createElement('div')
      ops.className = 'row'
      const au = document.createElement('audio')
      au.controls = true
      au.style.height = '28px'
      au.src = basePath + '/api/voice-studio/audio/' + encodeURIComponent(s.id) + tkQ
      ops.appendChild(au)
      if ((s.provider === 'minimax' && s.voiceId) || (s.provider === 'fish' && s.referenceId)) {
        const btnTry = document.createElement('button')
        btnTry.className = 'sec'
        btnTry.textContent = '用下面台词盲听'
        btnTry.onclick = () => abPreview(s.provider, s.provider === 'minimax' ? { voiceId: s.voiceId, label: s.name } : { referenceId: s.referenceId, label: s.name })
        ops.appendChild(btnTry)
      }
      const btnUse = document.createElement('button')
      btnUse.textContent = '设为线上声音'
      btnUse.onclick = async () => {
        const ar = await fetch(basePath + '/api/voice-studio/activate' + tkQ, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider: s.provider, voiceId: s.voiceId, referenceId: s.referenceId }),
        })
        if (ar.ok) { $('vsStatus').textContent = '已热切换线上声音为: ' + s.name; loadStudio() }
      }
      ops.appendChild(btnUse)
      if (s.provider === 'minimax' && s.voiceId && s.kind === 'design') {
        const btnRef = document.createElement('button')
        btnRef.className = 'sec'
        btnRef.textContent = '制20s母带'
        btnRef.onclick = async () => {
          $('vsStatus').textContent = '正在合成 20s 克隆母带…'
          const rr = await fetch(basePath + '/api/voice-studio/render-ref' + tkQ, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ voiceId: s.voiceId, name: s.name + ' 母带' }),
          })
          $('vsStatus').textContent = rr.ok ? '母带已生成' : '母带生成失败'
          loadStudio()
        }
        ops.appendChild(btnRef)
      }
      if (s.provider === 'minimax') {
        const btnFish = document.createElement('button')
        btnFish.className = 'sec'
        btnFish.textContent = '导入Fish'
        btnFish.onclick = async () => {
          $('vsStatus').textContent = '正在上传样本到 Fish…'
          const fr = await fetch(basePath + '/api/voice-studio/clone-fish' + tkQ, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sampleId: s.id, title: s.name }),
          })
          const fj = await fr.json().catch(() => ({}))
          $('vsStatus').textContent = fr.ok ? '已导入 Fish！ref=' + (fj.sample?.referenceId || '') : '导入失败: ' + (fj.reason || fr.status)
          loadStudio()
        }
        ops.appendChild(btnFish)
      }
      const btnDel = document.createElement('button')
      btnDel.className = 'danger'
      btnDel.textContent = '删除'
      btnDel.onclick = async () => {
        const dr = await fetch(basePath + '/api/voice-studio/delete' + tkQ, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: s.id }),
        })
        if (dr.ok) { $('vsStatus').textContent = '已删除: ' + s.name; loadStudio() }
      }
      ops.appendChild(btnDel)
      row.appendChild(info)
      row.appendChild(ops)
      listBox.appendChild(row)
    }
  } catch {}
}

$('btnStudioToggle').onclick = () => {
  const show = $('studioCard').style.display === 'none'
  $('studioCard').style.display = show ? 'flex' : 'none'
  if (show) loadStudio()
}
$('btnDesign').onclick = async () => {
  const prompt = $('vsPrompt').value.trim()
  if (!prompt) { $('vsStatus').textContent = '请先点一个配方或输入声音描述'; return }
  $('vsStatus').textContent = '正在调用 MiniMax 创造声音…'
  const r = await fetch(basePath + '/api/voice-studio/design' + tkQ, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: $('vsName').value.trim(), prompt, previewText: $('vsPreviewText').value.trim() }),
  })
  const j = await r.json().catch(() => ({}))
  $('vsStatus').textContent = r.ok ? '创造成功！voiceId=' + (j.sample?.voiceId || '') : '失败: ' + (j.reason || r.status)
  loadStudio()
}
async function abPreview(provider, opts) {
  const text = $('abText').value.trim()
  if (!text) return
  const o = typeof opts === 'string' ? { referenceId: opts } : (opts || {})
  const label = o.label ? (' [' + o.label + ']') : ''
  $('vsStatus').textContent = '正在用 ' + provider + label + ' 试听…'
  const r = await fetch(basePath + '/api/tts/preview' + tkQ, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, provider, voiceId: o.voiceId, referenceId: o.referenceId }),
  })
  if (!r.ok) {
    const err = await r.json().catch(() => ({}))
    $('vsStatus').textContent = err.message || err.reason || (provider + ' 试听失败')
    return
  }
  const blob = await r.blob()
  $('abAudio').src = URL.createObjectURL(blob)
  $('abAudio').play().catch(() => {})
  $('vsStatus').textContent = provider + label + ' 试听中 (' + (r.headers.get('X-TTS-Emotion') || '') + ')'
}
$('btnAbMm').onclick = () => abPreview('minimax')
$('btnAbFish').onclick = () => abPreview('fish')
$('btnFishSearch').onclick = async () => {
  const q = $('fishQuery').value.trim() || '女'
  $('vsStatus').textContent = '正在搜索 Fish 真人中文女声库…'
  const sep = tkQ ? '&' : '?'
  const r = await fetch(basePath + '/api/voice-studio/fish-library' + tkQ + sep + 'q=' + encodeURIComponent(q))
  const j = await r.json().catch(() => ({}))
  if (!r.ok) { $('vsStatus').textContent = '搜索失败: ' + (j.reason || r.status); return }
  const box = $('fishLibList')
  box.innerHTML = ''
  for (const item of (j.items || [])) {
    const row = document.createElement('div')
    row.className = 'lifeBox row'
    row.style.justifyContent = 'space-between'
    const info = document.createElement('div')
    info.innerHTML = '<strong>' + item.title + '</strong> <span class="mut">热度 ' + item.taskCount + ' · ' + item.description + '</span>'
    const ops = document.createElement('div')
    ops.className = 'row'
    const bTry = document.createElement('button')
    bTry.className = 'sec'
    bTry.textContent = '用上面台词试听'
    bTry.onclick = () => abPreview('fish', { referenceId: item.referenceId, label: item.title })
    const bUse = document.createElement('button')
    bUse.textContent = '设为线上 Fish 声线'
    bUse.onclick = async () => {
      const ar = await fetch(basePath + '/api/voice-studio/activate' + tkQ, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'fish', referenceId: item.referenceId }),
      })
      if (ar.ok) { $('vsStatus').textContent = '已切换线上 Fish 声线: ' + item.title; loadStudio() }
    }
    ops.appendChild(bTry)
    ops.appendChild(bUse)
    row.appendChild(info)
    row.appendChild(ops)
    box.appendChild(row)
  }
  $('vsStatus').textContent = '找到 ' + (j.items || []).length + ' 个候选女声'
}

window.__XIAOCONG_CLIENT__ = {
  toggleMask,
  setMasked,
  toggleSound,
  togglePause,
  openTab,
  pushNativeFrame,
  onNativeShareState,
  interruptAudio,
  getState: () => ({ masked, paused, soundOn, watching, callActive, liveActive, nativeSharing }),
}

connect()
refreshLife()
setInterval(refreshLife, 15000)
</script>
</body>
</html>`
}
