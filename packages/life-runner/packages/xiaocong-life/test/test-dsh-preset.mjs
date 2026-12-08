import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_AGENT_PRESET,
  DEFAULT_PLAYGROUND_DIR,
  DEFAULT_SESSION_KEY,
  createDshDecider,
} from '../index.js'

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function makeTempDshHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xc-dsh-preset-'))
  const secret = crypto.randomBytes(32).toString('base64url')
  fs.writeFileSync(
    path.join(dir, '.credentials.yaml'),
    `records:\n  client-connection/browser-session:\n    secret: ${secret}\n`,
    'utf8',
  )
  return {
    dir,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

function makeMockFetch(capturedRequests) {
  let prompted = false
  return async (url, options = {}) => {
    const body = JSON.parse(options.body || '{}')
    capturedRequests.push({ url, method: body.method, args: body.payload?.args })

    const okResp = (value) => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ type: 'server-response', result: { ok: true, value } }),
    })

    if (body.method === 'session/create') {
      return okResp({ sessionId: body.payload?.args?.request?.sessionId })
    }
    if (body.method === 'session/prompt') {
      prompted = true
      return okResp({ accepted: true })
    }
    if (body.method === 'session/page') {
      const reqArgs = body.payload?.args?.request || {}
      if (reqArgs.throughSeq === Number.MAX_SAFE_INTEGER) {
        const cur = prompted ? 2 : 0
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              type: 'server-response',
              result: { ok: false, error: { code: 'OUT_OF_RANGE', message: `past cursor ${cur}` } },
            }),
        }
      }
      if (!prompted) {
        return okResp({ records: [] })
      }
      return okResp({
        records: [
          {
            event: {
              type: 'assistant/message',
              data: { turn: 1, message: { content: [{ type: 'text', text: '{"action":"nothing"}' }] } },
            },
          },
          { event: { type: 'turn/end', data: { turn: 1 } } },
        ],
      })
    }
    return okResp({})
  }
}

test('T01 默认 session/create 请求体含 agentPreset=life-autonomy, sessionId=life-autonomy-v2, cwd=C:\\xiaocong\\playground', async () => {
  const env = makeTempDshHome()
  try {
    assert.equal(DEFAULT_AGENT_PRESET, 'life-autonomy')
    assert.equal(DEFAULT_SESSION_KEY, 'life-autonomy-v2')
    assert.equal(DEFAULT_PLAYGROUND_DIR, 'C:\\xiaocong\\playground')

    const captured = []
    const decider = createDshDecider({
      dshHome: env.dir,
      pollMs: 5,
      fetchImpl: makeMockFetch(captured),
    })

    const res = await decider('hello')
    assert.equal(res.ok, true)
    assert.equal(res.text, '{"action":"nothing"}')

    const createCall = captured.find((c) => c.method === 'session/create')
    assert.ok(createCall)
    assert.deepEqual(createCall.args.request, {
      sessionId: 'life-autonomy-v2',
      agentPreset: 'life-autonomy',
      cwd: 'C:\\xiaocong\\playground',
    })
  } finally {
    env.cleanup()
  }
})

test('T02 createDshDecider 支持显式覆盖 sessionKey / agentPreset / cwd，空值时不透传', async () => {
  const env = makeTempDshHome()
  try {
    const captured = []
    const decider = createDshDecider({
      dshHome: env.dir,
      sessionKey: 'custom-life-session',
      agentPreset: 'custom-preset',
      cwd: 'D:\\custom\\playground',
      pollMs: 5,
      fetchImpl: makeMockFetch(captured),
    })

    const res = await decider('hello')
    assert.equal(res.ok, true)

    const createCall = captured.find((c) => c.method === 'session/create')
    assert.deepEqual(createCall.args.request, {
      sessionId: 'custom-life-session',
      agentPreset: 'custom-preset',
      cwd: 'D:\\custom\\playground',
    })

    // 空字符串不传 agentPreset 和 cwd
    const capturedEmpty = []
    const deciderEmpty = createDshDecider({
      dshHome: env.dir,
      sessionKey: 'plain-session',
      agentPreset: '',
      cwd: '   ',
      pollMs: 5,
      fetchImpl: makeMockFetch(capturedEmpty),
    })
    const res2 = await deciderEmpty('hello')
    assert.equal(res2.ok, true)
    const createEmpty = capturedEmpty.find((c) => c.method === 'session/create')
    assert.deepEqual(createEmpty.args.request, { sessionId: 'plain-session' })
  } finally {
    env.cleanup()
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
