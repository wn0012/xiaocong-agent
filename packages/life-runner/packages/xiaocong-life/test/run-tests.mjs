// xiaocong-life 单测套件（>= 20 条实质单测）。
// 运行：node test/run-tests.mjs

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  HOUR_MS,
  commit,
  createInitialState,
  inject,
  materialize,
  readSnapshot,
} from '../../xiaocong-state/index.js'
import {
  BASE_INTERVAL_MS,
  LifeRunner,
  MAX_INTERVAL_DELTA_MS,
  MAX_INTERVAL_MS,
  MIN_INTERVAL_MS,
  SLEEP_INTERVAL_MS,
  TRACE_MAX_COUNT,
  TRACE_TTL_MS,
  appendEmotionTrace,
  appendSampleLog,
  computeChangeRatePerHour,
  deriveMoodView,
  evaluateInteraction,
  filterActiveTraces,
  formatLocalTime,
  nextIntervalMs,
  periodOfHour,
  rawIntervalForRate,
  readEmotionTraces,
  relationWeightFor,
  renderStateSummary,
  rotateEventsIfNeeded,
} from '../index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(__dirname, '..')

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function makeTempDir(prefix = 'xc-life-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function httpJson(url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url)
    const method = options.method || 'GET'
    const body = options.body !== undefined ? options.body : null
    const headers = { ...(options.headers || {}) }
    if (body !== null && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json'
    }
    if (body !== null && !headers['Content-Length']) {
      headers['Content-Length'] = Buffer.byteLength(body, 'utf8')
    }

    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method,
        headers,
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json = null
          try {
            json = JSON.parse(text)
          } catch {
            json = null
          }
          resolve({ status: res.statusCode, text, json })
        })
      },
    )
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

// 1. clock-text: 星期几与日期计算
test('T01 formatLocalTime 准确计算本地日期、星期几与 HH:mm', () => {
  // 2026-12-02 是星期三
  const ms = Date.parse('2026-12-02T20:35:00+08:00')
  const info = formatLocalTime(ms)
  assert.equal(info.date, '2026-12-02')
  assert.equal(info.weekday, '星期三')
  assert.equal(info.hhmm, '20:35')
  assert.equal(info.period, '晚上')
  assert.equal(info.label, '2026-12-02 星期三 晚上 20:35')

  // 跨午夜：UTC 17:00 = UTC+8 次日 01:00（星期四）
  const cross = formatLocalTime(Date.parse('2026-12-02T17:00:00Z'))
  assert.equal(cross.date, '2026-12-03')
  assert.equal(cross.weekday, '星期四')
  assert.equal(cross.period, '深夜')

  assert.throws(() => formatLocalTime(NaN), TypeError)
})

// 2. clock-text: 全 7 个时段覆盖与无 Date.now 静态检查
test('T02 clock-text 覆盖全 7 个时段且纯模块无 Date.now()', () => {
  const expected = new Set(['凌晨', '上午', '中午', '下午', '傍晚', '晚上', '深夜'])
  const seen = new Set()
  for (let h = 0; h < 24; h += 1) {
    seen.add(periodOfHour(h))
  }
  for (const p of expected) {
    assert.ok(seen.has(p), `缺少时段: ${p}`)
  }

  for (const rel of ['lib/clock-text.mjs', 'lib/scheduler.mjs', 'lib/projection.mjs']) {
    const src = fs.readFileSync(path.join(PKG_ROOT, rel), 'utf8')
    assert.equal(/\bDate\.now\s*\(/.test(src), false, `${rel} 不得调用 Date.now()`)
    assert.equal(/\bnew\s+Date\s*\(\s*\)/.test(src), false, `${rel} 不得无参调用 new Date()`)
  }
})

// 3. scheduler: computeChangeRatePerHour 防自我共振
test('T03 computeChangeRatePerHour 按小时归一化防共振且 elapsedMs<=0 返回 0', () => {
  const s0 = createInitialState(1000, { P: 0, A: 0.3, D: 0.5, fatigue: 0.2, energy: 0.8 })
  const s1 = { ...s0, P: 0.2, A: 0.4 } // 变化固定幅度
  const r15 = computeChangeRatePerHour(s0, s1, 15 * 60_000)
  const r30 = computeChangeRatePerHour(s0, s1, 30 * 60_000)
  // 同样绝对变化在 30min 内发生，速率应恰好是 15min 内发生的一半
  assert.ok(Math.abs(r15 - 2 * r30) < 1e-12)
  assert.equal(computeChangeRatePerHour(s0, s1, 0), 0)
  assert.equal(computeChangeRatePerHour(s0, s1, -5000), 0)
})

// 4. scheduler: rawIntervalForRate 单调递减有界、无阈值跳跃
test('T04 rawIntervalForRate 清醒时连续单调递减有界 [5min, 30min]', () => {
  assert.equal(rawIntervalForRate(0, false), MAX_INTERVAL_MS)
  assert.equal(rawIntervalForRate(-1, false), MAX_INTERVAL_MS)

  const mid = rawIntervalForRate(0.6, false)
  assert.ok(Math.abs(mid - BASE_INTERVAL_MS) <= 1000, `中等变化应约 15min，实际=${mid}`)

  const rates = [0, 0.1, 0.3, 0.6, 1.2, 2.5, 6.0, 20.0, 100.0]
  let prev = Infinity
  for (const r of rates) {
    const v = rawIntervalForRate(r, false)
    assert.ok(v >= MIN_INTERVAL_MS && v <= MAX_INTERVAL_MS, `越界: ${v}`)
    assert.ok(v <= prev, `非单调递减: rate=${r}, v=${v}, prev=${prev}`)
    prev = v
  }
  assert.ok(rawIntervalForRate(100, false) < 5.5 * 60_000, '剧烈变化应逼近 5min')
})

// 5. scheduler: 睡着固定 30min
test('T05 rawIntervalForRate 睡着固定返回 SLEEP_INTERVAL_MS (30min)', () => {
  for (const r of [0, 0.5, 5.0, 50.0]) {
    assert.equal(rawIntervalForRate(r, true), SLEEP_INTERVAL_MS)
  }
})

// 6. scheduler: nextIntervalMs 单次变动平滑限幅 <= 5min
test('T06 nextIntervalMs 对间隔做平滑限幅（单次变动 <= 5min）', () => {
  const s0 = createInitialState(0, { P: 0, A: 0.3, D: 0.5, fatigue: 0.2, energy: 0.8 })
  const sShock = { ...s0, P: -0.9, A: 0.95, D: 0.05, fatigue: 0.9, energy: 0.1 }
  const next1 = nextIntervalMs({
    prevState: s0,
    nextState: sShock,
    elapsedMs: 5 * 60_000,
    prevIntervalMs: MAX_INTERVAL_MS,
  })
  assert.equal(next1, MAX_INTERVAL_MS - MAX_INTERVAL_DELTA_MS)

  const next2 = nextIntervalMs({
    prevState: s0,
    nextState: s0,
    elapsedMs: 5 * 60_000,
    prevIntervalMs: MIN_INTERVAL_MS,
  })
  assert.equal(next2, MIN_INTERVAL_MS + MAX_INTERVAL_DELTA_MS)
})

// 7. projection: 自然中文体感零数值泄露
test('T07 renderStateSummary 输出纯中文体感，零 PAD/fatigue/energy 数值与字段名泄露', () => {
  const now = Date.parse('2026-12-02T14:20:00+08:00')
  const state = createInitialState(now, {
    P: 0.37,
    A: 0.72,
    D: 0.81,
    fatigue: 0.64,
    energy: 0.28,
    asleep: false,
    doing: '写代码',
  })
  const text = renderStateSummary(state, now)
  assert.ok(text.includes('星期三'))
  assert.ok(text.includes('2026-12-02'))
  assert.ok(text.includes('14:20'))
  assert.ok(text.includes('醒着'))

  // 禁止出现内部字段名或小数数值
  assert.equal(/\b(PAD|fatigue|energy|lastTickAt|mergedSeq|schema)\b/i.test(text), false)
  assert.equal(/\b[PAD]\s*[=:]/i.test(text), false)
  assert.equal(/\d+\.\d+/.test(text), false, `不应包含小数数值: ${text}`)
})

// 8. projection: 睡眠与不同体感档位可区分
test('T08 renderStateSummary 能区分睡眠与不同情绪/疲劳档位', () => {
  const now = Date.parse('2026-12-02T23:30:00+08:00')
  const sleeping = createInitialState(now, { asleep: true, fatigue: 0.85, energy: 0.25, P: -0.5 })
  const awake = createInitialState(now, { asleep: false, fatigue: 0.1, energy: 0.9, P: 0.6 })
  const sText = renderStateSummary(sleeping, now)
  const aText = renderStateSummary(awake, now)
  assert.ok(sText.includes('正在睡觉'))
  assert.ok(aText.includes('醒着'))
  assert.notEqual(sText, aText)
})

// 9. logger: appendSampleLog UTF-8 无 BOM、永不清空
test('T09 appendSampleLog 追加写入 samples-YYYY-MM-DD.jsonl（UTF-8 无 BOM）', () => {
  const logDir = makeTempDir('xc-life-log-')
  try {
    const t1 = Date.parse('2026-12-02T10:00:00+08:00')
    const t2 = Date.parse('2026-12-02T10:15:00+08:00')
    const r1 = appendSampleLog(logDir, { at: t1, tag: 'first' })
    const r2 = appendSampleLog(logDir, { at: t2, tag: 'second' })
    assert.equal(r1.filePath, r2.filePath)
    assert.ok(r1.filePath.endsWith('samples-2026-12-02.jsonl'))

    const buf = fs.readFileSync(r1.filePath)
    assert.equal(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, false, '不得包含 UTF-8 BOM')

    const lines = buf.toString('utf8').trim().split('\n')
    assert.equal(lines.length, 2)
    assert.equal(JSON.parse(lines[0]).tag, 'first')
    assert.equal(JSON.parse(lines[1]).tag, 'second')
  } finally {
    fs.rmSync(logDir, { recursive: true, force: true })
  }
})

// 10. logger: 未超阈值不归档
test('T10 rotateEventsIfNeeded 低于阈值时不触发归档', () => {
  const dir = makeTempDir('xc-life-rot-skip-')
  try {
    const t0 = Date.parse('2026-12-02T10:00:00+08:00')
    commit(dir, { events: [{ type: 'spoken_to', at: t0, intensity: 0.5 }], now: t0 })
    const res = rotateEventsIfNeeded(dir, { maxBytes: 1024 * 1024, maxLines: 100, now: t0 })
    assert.equal(res.rotated, false)
    assert.equal(res.reason, 'below_threshold')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 11. logger: 安全归档已合并事件、绝不丢失未合并事件
test('T11 rotateEventsIfNeeded 只归档 seq<=snapshot.seq，未合并事件原子保留', () => {
  const dir = makeTempDir('xc-life-rot-')
  try {
    const t0 = Date.parse('2026-12-02T10:00:00+08:00')
    // 先写入并合并 5 条事件（snapshot.seq = 5）
    const events1 = Array.from({ length: 5 }, (_, i) => ({
      type: 'spoken_to',
      at: t0 + i * 1000,
      intensity: 0.3,
    }))
    commit(dir, { events: events1, now: t0 + 5000 })

    // 再直接向 events.jsonl 追加 2 条尚未合并的事件（seq=6, 7），但快照仍在 seq=5
    const evPath = path.join(dir, 'events.jsonl')
    fs.appendFileSync(
      evPath,
      [
        JSON.stringify({ seq: 6, at: t0 + 6000, type: 'action_success', intensity: 0.8 }),
        JSON.stringify({ seq: 7, at: t0 + 7000, type: 'wake' }),
      ].join('\n') + '\n',
      'utf8',
    )

    const rot = rotateEventsIfNeeded(dir, { maxBytes: 10, maxLines: 3, now: t0 + 8000 })
    assert.equal(rot.rotated, true)
    assert.equal(rot.archivedCount, 5)
    assert.equal(rot.keptCount, 2)
    assert.ok(fs.existsSync(rot.archivePath))

    const keptLines = fs.readFileSync(evPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.deepEqual(
      keptLines.map((e) => e.seq),
      [6, 7],
    )

    // 之后再 materialize 仍能把保留下来的 seq 6, 7 合并进去
    const mat = materialize(dir, t0 + 9000)
    assert.equal(mat.state.mergedSeq, 7)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 12. runner: 单实例 PID 锁拦双开，stop 后释放
test('T12 LifeRunner 单实例 PID 锁拦截双开，stop 后释放锁', async () => {
  const dir = makeTempDir('xc-life-lock-')
  const stateDir = path.join(dir, 'state')
  const logDir = path.join(dir, 'logs')
  const now = Date.parse('2026-12-02T12:00:00+08:00')

  const r1 = new LifeRunner({ stateDir, logDir, port: 0, clock: () => now })
  const r2 = new LifeRunner({ stateDir, logDir, port: 0, clock: () => now })
  try {
    await r1.start()
    await assert.rejects(() => r2.start(), (err) => err.code === 'RUNNER_ALREADY_RUNNING')
    await r1.stop()
    assert.equal(fs.existsSync(path.join(stateDir, '.runner.lock')), false)

    // 释放后新实例可以正常启动
    await r2.start()
    await r2.stop()
  } finally {
    await r1.stop().catch(() => {})
    await r2.stop().catch(() => {})
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 13. runner: stale lock 自动接管
test('T13 LifeRunner 自动清理已退出进程的 stale lock', async () => {
  const dir = makeTempDir('xc-life-stale-')
  const stateDir = path.join(dir, 'state')
  const logDir = path.join(dir, 'logs')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(
    path.join(stateDir, '.runner.lock'),
    JSON.stringify({ pid: 99999999, startedAt: 0 }) + '\n',
    'utf8',
  )

  const runner = new LifeRunner({
    stateDir,
    logDir,
    port: 0,
    clock: () => Date.parse('2026-12-02T12:00:00+08:00'),
  })
  try {
    await runner.start()
    const lockData = JSON.parse(fs.readFileSync(path.join(stateDir, '.runner.lock'), 'utf8'))
    assert.equal(lockData.pid, process.pid)
  } finally {
    await runner.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 14. runner: 非本地 host 拒绝绑定
test('T14 LifeRunner 拒绝绑定非本地回环 host', () => {
  assert.throws(
    () => new LifeRunner({ stateDir: 'a', logDir: 'b', host: '0.0.0.0' }),
    RangeError,
  )
})

// 15. runner: HTTP GET /health, /state, /state/summary
test('T15 HTTP GET /health /state /state/summary 正常返回且 summary 零数值', async () => {
  const dir = makeTempDir('xc-life-http-')
  const now = Date.parse('2026-12-02T15:10:00+08:00')
  const runner = new LifeRunner({
    stateDir: path.join(dir, 'state'),
    logDir: path.join(dir, 'logs'),
    port: 0,
    clock: () => now,
  })
  try {
    const addr = await runner.start()
    const base = `http://${addr.host}:${addr.port}`

    const health = await httpJson(`${base}/health`)
    assert.equal(health.status, 200)
    assert.equal(health.json.ok, true)
    assert.equal(health.json.pid, process.pid)

    const st = await httpJson(`${base}/state`)
    assert.equal(st.status, 200)
    assert.equal(st.json.ok, true)
    assert.ok(typeof st.json.state.P === 'number')

    const sum = await httpJson(`${base}/state/summary`)
    assert.equal(sum.status, 200)
    assert.equal(sum.json.ok, true)
    assert.ok(sum.json.summary.includes('星期三'))
    assert.equal(/\d+\.\d+/.test(sum.json.summary), false)
    assert.equal(/\b(PAD|fatigue|energy)\b/i.test(sum.json.summary), false)
  } finally {
    await runner.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 16. runner: HTTP POST /events 写入事件并推进状态
test('T16 HTTP POST /events 写入事件后更新快照与间隔', async () => {
  const dir = makeTempDir('xc-life-post-')
  let now = Date.parse('2026-12-02T16:00:00+08:00')
  const runner = new LifeRunner({
    stateDir: path.join(dir, 'state'),
    logDir: path.join(dir, 'logs'),
    port: 0,
    clock: () => now,
  })
  try {
    const addr = await runner.start()
    const base = `http://${addr.host}:${addr.port}`

    now += 5 * 60_000
    const res = await httpJson(`${base}/events`, {
      method: 'POST',
      body: JSON.stringify({
        events: [{ type: 'action_failure', goalEffect: -0.9, intensity: 1.0, doing: '调试' }],
      }),
    })
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.state.mergedSeq, 1)
    assert.equal(res.json.state.doing, '调试')
    assert.ok(res.json.nextIntervalMs < MAX_INTERVAL_MS)
  } finally {
    await runner.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 17. runner: HTTP 异常处理（413 / 400 / 404）
test('T17 HTTP 异常处理：超 64KB 返回 413、坏 JSON/缺字段返回 400、未知路由返回 404', async () => {
  const dir = makeTempDir('xc-life-err-')
  const now = Date.parse('2026-12-02T16:00:00+08:00')
  const runner = new LifeRunner({
    stateDir: path.join(dir, 'state'),
    logDir: path.join(dir, 'logs'),
    port: 0,
    clock: () => now,
  })
  try {
    const addr = await runner.start()
    const base = `http://${addr.host}:${addr.port}`

    const bigBody = JSON.stringify({ type: 'spoken_to', pad: 'x'.repeat(70 * 1024) })
    const r413 = await httpJson(`${base}/events`, { method: 'POST', body: bigBody })
    assert.equal(r413.status, 413)

    const r400a = await httpJson(`${base}/events`, { method: 'POST', body: '{bad-json' })
    assert.equal(r400a.status, 400)

    const r400b = await httpJson(`${base}/events`, { method: 'POST', body: JSON.stringify({ note: 'no type' }) })
    assert.equal(r400b.status, 400)

    const r404 = await httpJson(`${base}/unknown`)
    assert.equal(r404.status, 404)
  } finally {
    await runner.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 18. runner: 并发 POST /events 串行单写者不冲突不丢事件
test('T18 并发 POST /events 走串行单写者，seq 连续无丢失', async () => {
  const dir = makeTempDir('xc-life-conc-')
  const now = Date.parse('2026-12-02T18:00:00+08:00')
  const runner = new LifeRunner({
    stateDir: path.join(dir, 'state'),
    logDir: path.join(dir, 'logs'),
    port: 0,
    clock: () => now,
  })
  try {
    const addr = await runner.start()
    const base = `http://${addr.host}:${addr.port}`

    const reqs = Array.from({ length: 10 }, (_, i) =>
      httpJson(`${base}/events`, {
        method: 'POST',
        body: JSON.stringify({ type: 'spoken_to', at: now - (10 - i) * 10, intensity: 0.4 }),
      }),
    )
    const results = await Promise.all(reqs)
    for (const r of results) {
      assert.equal(r.status, 200)
      assert.equal(r.json.ok, true)
    }

    const snap = readSnapshot(path.join(dir, 'state'))
    assert.equal(snap.anchor.seq, 10)
  } finally {
    await runner.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 19. runner: 停机 6h 恢复对齐
test('T19 停机 6h 后重启首拍自动对齐，状态连续且不越界', async () => {
  const dir = makeTempDir('xc-life-crash-')
  const stateDir = path.join(dir, 'state')
  const logDir = path.join(dir, 'logs')
  let now = Date.parse('2026-12-02T10:00:00+08:00')

  const r1 = new LifeRunner({ stateDir, logDir, port: 0, clock: () => now })
  await r1.start()
  await r1.ingestEvents({ type: 'sleep_start', doing: '午休' }, now + 60_000)
  const before = readSnapshot(stateDir).anchor.state
  await r1.stop()

  // 停机 6 小时后重启
  now += 6 * HOUR_MS
  const r2 = new LifeRunner({ stateDir, logDir, port: 0, clock: () => now })
  try {
    await r2.start()
    const after = readSnapshot(stateDir).anchor.state
    assert.equal(after.lastTickAt, now)
    assert.equal(after.asleep, true)
    assert.ok(after.energy > before.energy)
    assert.ok(after.fatigue < before.fatigue)
  } finally {
    await r2.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 20. runner: stop() 清理 HTTP 与定时器
test('T20 stop() 关闭 HTTP 监听并释放锁', async () => {
  const dir = makeTempDir('xc-life-stop-')
  const now = Date.parse('2026-12-02T12:00:00+08:00')
  const runner = new LifeRunner({
    stateDir: path.join(dir, 'state'),
    logDir: path.join(dir, 'logs'),
    port: 0,
    clock: () => now,
  })
  const addr = await runner.start()
  await runner.stop()
  await assert.rejects(() => httpJson(`http://${addr.host}:${addr.port}/health`))
  fs.rmSync(dir, { recursive: true, force: true })
})

// 21. bin/life-runner.mjs: 真实子进程启动与优雅退出
test('T21 bin/life-runner.mjs 子进程按环境变量启动并响应 /health', async () => {
  const dir = makeTempDir('xc-life-bin-')
  const stateDir = path.join(dir, 'state')
  const logDir = path.join(dir, 'logs')
  const binPath = path.join(PKG_ROOT, 'bin', 'life-runner.mjs')

  const child = spawn(process.execPath, [binPath], {
    env: {
      ...process.env,
      XIAOCONG_STATE_DIR: stateDir,
      XIAOCONG_LOG_DIR: logDir,
      XIAOCONG_LIFE_PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  try {
    const port = await new Promise((resolve, reject) => {
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => reject(new Error(`启动超时: stdout=${stdout} stderr=${stderr}`)), 5000)
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8')
        const m = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/)
        if (m) {
          clearTimeout(timer)
          resolve(Number(m[1]))
        }
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8')
      })
      child.once('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`子进程提前退出 code=${code}, stderr=${stderr}`))
      })
    })

    const health = await httpJson(`http://127.0.0.1:${port}/health`)
    assert.equal(health.status, 200)
    assert.equal(health.json.ok, true)
    assert.ok(fs.existsSync(path.join(stateDir, 'state.json')))
  } finally {
    child.kill('SIGTERM')
    await new Promise((resolve) => child.once('exit', resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 22. relationWeightFor 映射关系权重与 score 微调
test('T22 relationWeightFor 准确区分 owner/close/group/stranger 并支持 score 微调', () => {
  const owner = relationWeightFor({ isOwner: true, score: 0.75 })
  const close = relationWeightFor({ tier: 'close', score: 0.75 })
  const group = relationWeightFor({ tier: 'group', score: 0.35 })
  const stranger = relationWeightFor({ tier: 'stranger', score: 0.15 })
  assert.ok(owner > close && close > group && group > stranger)
  assert.ok(owner >= 1.3 && owner <= 1.45)
  assert.ok(stranger >= 0.45 && stranger <= 0.65)
  const highOwner = relationWeightFor({ isOwner: true, score: 0.98 })
  assert.ok(highOwner > owner)
})

// 23. 同一负面事件对主人 vs 陌生人产生显著不同情绪波动
test('T23 同一负面事件对主人 vs 陌生人产生显著不同负向情绪冲击', () => {
  const base = createInitialState(1_700_000_000_000)
  const ownerEvent = evaluateInteraction({
    type: 'spoken_to',
    goalEffect: -0.7,
    control: 0.25,
    intensity: 0.65,
    relationWeight: relationWeightFor({ isOwner: true, score: 0.85 }),
    actor: '主人',
    reason: '说了重话',
  })
  const strangerEvent = evaluateInteraction({
    type: 'spoken_to',
    goalEffect: -0.7,
    control: 0.25,
    intensity: 0.65,
    relationWeight: relationWeightFor({ tier: 'stranger', score: 0.15 }),
    actor: '路人',
    reason: '说了重话',
  })

  const ownerRes = inject(base, ownerEvent)
  const strangerRes = inject(base, strangerEvent)
  const ownerDrop = base.P - ownerRes.state.P
  const strangerDrop = base.P - strangerRes.state.P

  assert.ok(ownerDrop > 0, `主人负面冲击应降低 P，实际 ${ownerDrop}`)
  assert.ok(strangerDrop > 0, `陌生人负面冲击应降低 P，实际 ${strangerDrop}`)
  assert.ok(ownerDrop > strangerDrop * 1.8, `主人冲击(${ownerDrop})应显著大于陌生人(${strangerDrop})`)
})

// 24. 同一正面事件对主人 vs 陌生人产生显著不同正向波动
test('T24 同一正面事件对主人 vs 陌生人产生显著不同正向情绪提升', () => {
  const base = createInitialState(1_700_000_000_000)
  const ownerEvent = evaluateInteraction({
    type: 'spoken_to',
    goalEffect: 0.6,
    control: 0.7,
    intensity: 0.6,
    relationWeight: relationWeightFor({ isOwner: true }),
    actor: '主人',
    reason: '夸了我',
  })
  const strangerEvent = evaluateInteraction({
    type: 'spoken_to',
    goalEffect: 0.6,
    control: 0.7,
    intensity: 0.6,
    relationWeight: relationWeightFor({ tier: 'stranger' }),
    actor: '路人',
    reason: '夸了我',
  })

  const ownerRise = inject(base, ownerEvent).state.P - base.P
  const strangerRise = inject(base, strangerEvent).state.P - base.P
  assert.ok(ownerRise > strangerRise * 1.8, `主人正向提升(${ownerRise})应显著大于陌生人(${strangerRise})`)
})

// 25. 温和负面 spoken_to 不会被正基底抵消
test('T25 温和负面 spoken_to 自动避开正基底抵消，真实拉低 P', () => {
  const base = createInitialState(1_700_000_000_000)
  const mildNeg = evaluateInteraction({
    type: 'spoken_to',
    goalEffect: -0.3,
    control: 0.35,
    intensity: 0.6,
    relationWeight: 1.0,
    actor: '群友',
    reason: '敷衍了一句',
  })
  const res = inject(base, mildNeg)
  assert.ok(res.state.P < base.P, `温和负面评价应拉低 P，实际 ${base.P} -> ${res.state.P}`)
})

// 26. 负面情绪后收到正向哄慰事件能真实回升且趋势渲染出现缓和/回升表述
test('T26 负面情绪后收到正向哄慰能真实回升且趋势渲染含缓和/回升表述', () => {
  const now = Date.UTC(2026, 11, 2, 6, 30)
  const lowState = { ...createInitialState(now - 60_000), P: -0.45, A: 0.35, D: 0.3 }
  const comfortEvent = evaluateInteraction({
    type: 'spoken_to',
    goalEffect: 0.85,
    control: 0.75,
    intensity: 0.8,
    relationWeight: relationWeightFor({ isOwner: true }),
    actor: '主人',
    reason: '认真哄了我',
  })
  const nextRes = inject(lowState, comfortEvent)
  assert.ok(nextRes.state.P > lowState.P + 0.08, '哄慰后 P 应明显回升')

  const summary = renderStateSummary(nextRes.state, now, {
    prevState: lowState,
    traces: [{ at: now - 30_000, actor: '主人', reason: '认真哄了我', deltaP: 0.12, strength: 0.5 }],
  })
  assert.match(summary, /缓和|回升/)
  assert.match(summary, /刚才主人认真哄了我/)
})

// 27. 区分烦躁/窝火（低P高A）与委屈/低落（低P低D）
test('T27 projection 准确区分烦躁/窝火（低P高A）与委屈/低落（低P低D）', () => {
  const now = Date.UTC(2026, 11, 2, 7, 0)
  const base = createInitialState(now)
  const irritated = { ...base, P: -0.5, A: 0.7, D: 0.6 }
  const aggrieved = { ...base, P: -0.5, A: 0.3, D: 0.25 }

  const irritatedText = renderStateSummary(irritated, now)
  const aggrievedText = renderStateSummary(aggrieved, now)

  assert.match(irritatedText, /烦躁|窝火/)
  assert.doesNotMatch(irritatedText, /委屈/)
  assert.match(aggrievedText, /委屈|无力/)
  assert.doesNotMatch(aggrievedText, /窝火/)
})

// 28. 雀跃/明朗与平和/沉静情绪质地渲染
test('T28 projection 区分雀跃/明朗与平和/沉静情绪质地', () => {
  const now = Date.UTC(2026, 11, 2, 7, 0)
  const base = createInitialState(now)
  const cheerful = renderStateSummary({ ...base, P: 0.55, A: 0.6, D: 0.7 }, now)
  const serene = renderStateSummary({ ...base, P: 0.02, A: 0.15, D: 0.5 }, now)

  assert.match(cheerful, /雀跃明朗/)
  assert.match(serene, /心境平和.*沉静/)
})

// 29. 活跃余味带相对时间且超 6 小时自动淡出
test('T29 活跃余味带相对时间（刚才/十几分钟前/半小时前）且超 6 小时自动淡出', () => {
  const baseNow = Date.UTC(2026, 11, 2, 10, 0)
  const state = { ...createInitialState(baseNow), P: -0.25, A: 0.35, D: 0.35 }

  const s1 = renderStateSummary(state, baseNow, {
    traces: [{ at: baseNow - 60_000, actor: '主人', reason: '有点敷衍', deltaP: -0.1, strength: 0.5 }],
  })
  assert.match(s1, /刚才主人有点敷衍/)

  const s2 = renderStateSummary(state, baseNow, {
    traces: [{ at: baseNow - 18 * 60_000, actor: '主人', reason: '有点敷衍', deltaP: -0.1, strength: 0.5 }],
  })
  assert.match(s2, /十几分钟前主人有点敷衍/)

  const s3 = renderStateSummary(state, baseNow, {
    traces: [{ at: baseNow - 32 * 60_000, actor: '主人', reason: '有点敷衍', deltaP: -0.1, strength: 0.5 }],
  })
  assert.match(s3, /半小时前主人有点敷衍/)

  const sExpired = renderStateSummary(state, baseNow, {
    traces: [{ at: baseNow - TRACE_TTL_MS - 1000, actor: '主人', reason: '有点敷衍', deltaP: -0.1, strength: 0.9 }],
  })
  assert.doesNotMatch(sExpired, /有点敷衍/)
})

// 30. 余味窗口最多落盘 5 条，渲染最多取最近 2 条活跃余味
test('T30 余味窗口最多落盘 5 条，渲染最多取最近 2 条活跃余味', () => {
  const dir = makeTempDir('xc-life-trace-')
  const baseNow = Date.UTC(2026, 11, 2, 10, 0)
  try {
    for (let i = 1; i <= 7; i += 1) {
      appendEmotionTrace(
        dir,
        { at: baseNow + i * 1000, actor: `人${i}`, reason: `事${i}`, deltaP: 0.1, strength: 0.6 },
        baseNow + i * 1000,
      )
    }
    const stored = readEmotionTraces(dir)
    assert.equal(stored.length, TRACE_MAX_COUNT)
    assert.equal(stored[0].reason, '事7')

    const active2 = filterActiveTraces(stored, baseNow + 8000)
    assert.equal(active2.length, 2)
    assert.equal(active2[0].reason, '事7')
    assert.equal(active2[1].reason, '事6')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 31. deriveMoodView 将 P∈[-1,1] 准确映射为 0..1 的 moodScore 与四档 moodBand
test('T31 deriveMoodView 准确映射 calm/low/bad/bottom 四档与乘数', () => {
  assert.deepEqual(deriveMoodView({ P: 0.5 }).moodBand, 'calm')
  assert.equal(deriveMoodView({ P: 0.0 }).moodBand, 'calm')
  assert.equal(deriveMoodView({ P: 0.0 }).factor, 1)

  const low = deriveMoodView({ P: -0.45 })
  assert.equal(low.moodBand, 'low')
  assert.equal(low.factor, 0.75)

  const bad = deriveMoodView({ P: -0.75 })
  assert.equal(bad.moodBand, 'bad')
  assert.equal(bad.factor, 0.45)

  const bottom = deriveMoodView({ P: -0.95 })
  assert.equal(bottom.moodBand, 'bottom')
  assert.equal(bottom.factor, 0.35)
})

// 32. LifeRunner HTTP 接口整合：POST /events 写余味与日志，GET /state 返回 mood/traces，GET /state/summary 含趋势余味
test('T32 LifeRunner 完整链路：关系加权事件 -> 余味落盘 -> /state 与 /state/summary', async () => {
  const dir = makeTempDir('xc-life-s3-http-')
  let now = Date.UTC(2026, 11, 2, 8, 0)
  const runner = new LifeRunner({
    stateDir: path.join(dir, 'state'),
    logDir: path.join(dir, 'logs'),
    port: 0,
    clock: () => now,
  })
  try {
    const addr = await runner.start()
    const baseUrl = `http://${addr.host}:${addr.port}`

    now += 60_000
    const evRes = await httpJson(`${baseUrl}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'spoken_to',
        goalEffect: -0.85,
        control: 0.25,
        intensity: 0.85,
        relationWeight: 1.35,
        actor: '主人',
        reason: '说不要再提这事了',
        tone: '冷淡',
      }),
    })
    assert.equal(evRes.status, 200)
    assert.equal(evRes.json.ok, true)

    const tracesFile = path.join(dir, 'state', 'emotion-traces.json')
    assert.ok(fs.existsSync(tracesFile), '应落盘 emotion-traces.json')

    const stateRes = await httpJson(`${baseUrl}/state`)
    assert.equal(stateRes.status, 200)
    assert.ok(stateRes.json.mood && typeof stateRes.json.mood.moodScore === 'number')
    assert.ok(Array.isArray(stateRes.json.traces) && stateRes.json.traces.length === 1)
    assert.equal(stateRes.json.traces[0].actor, '主人')

    const sumRes = await httpJson(`${baseUrl}/state/summary`)
    assert.equal(sumRes.status, 200)
    assert.match(sumRes.json.summary, /主人说不要再提这事了/)
  } finally {
    await runner.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 33. 静态与动态断言：零 Math.random()、零 PAD/fatigue/energy 数值或字段名泄露
test('T33 静态与动态断言 projection.mjs 与 emotion-trace.mjs 零 Math.random() 且零数值泄露', () => {
  const projSrc = fs.readFileSync(path.join(PKG_ROOT, 'lib', 'projection.mjs'), 'utf8')
  const traceSrc = fs.readFileSync(path.join(PKG_ROOT, 'lib', 'emotion-trace.mjs'), 'utf8')
  assert.doesNotMatch(projSrc, /Math\.random/)
  assert.doesNotMatch(traceSrc, /Math\.random/)

  const now = Date.UTC(2026, 11, 2, 9, 15)
  const s = { ...createInitialState(now), P: -0.6372, A: 0.814, D: 0.221, fatigue: 0.742, energy: 0.318 }
  const prev = { ...createInitialState(now - 60_000), P: -0.211 }
  const out = renderStateSummary(s, now, {
    prevState: prev,
    traces: [{ at: now - 120_000, actor: '主人', reason: '刚才语气很重', deltaP: -0.4, strength: 0.8 }],
  })
  assert.doesNotMatch(out, /0\.\d+/)
  assert.doesNotMatch(out, /-\d+\.\d+/)
  assert.doesNotMatch(out, /\b(P|A|D|fatigue|energy|deltaP|moodScore)\b/)
})

// 运行所有测试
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
