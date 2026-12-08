// xiaocong-guard 策略引擎与 guard 集成单测
//   node test/test-policy.mjs

import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as G from '../index.js'

let pass = 0
let fail = 0
const failures = []

async function t(name, fn) {
  try {
    await fn()
    pass++
    console.log(`PASS  ${name}`)
  } catch (error) {
    fail++
    failures.push({ name, msg: String(error?.message ?? error) })
    console.log(`FAIL  ${name}\n      ${error?.message ?? error}`)
  }
}

const eq = (actual, expected, hint = '') => assert.deepEqual(actual, expected, hint)
const ok = (value, hint = '') => assert.ok(value, hint)

function capture(fn) {
  const logs = []
  const errors = []
  const origLog = console.log
  const origErr = console.error
  console.log = (...args) => logs.push(args.map((x) => String(x)).join(' '))
  console.error = (...args) => errors.push(args.map((x) => String(x)).join(' '))
  try {
    return { result: fn(), logs, errors }
  } finally {
    console.log = origLog
    console.error = origErr
  }
}

// ── 1. SSRF 校验 ──────────────────────────────────────────────────────────────
await t('SSRF：非法 URL 与非 http/https 协议一律拒绝', () => {
  for (const bad of ['', '   ', 'not-a-url', 'file:///etc/passwd', 'ftp://example.com/a', 'gopher://127.0.0.1:6379']) {
    const res = G.checkUrlSsrf(bad)
    eq(res.allowed, false, `应拒绝: ${bad}`)
    eq(res.code, 'SSRF_BLOCKED')
  }
})

await t('SSRF：拒绝 localhost / .local / .internal / .localdomain / .ts.net（含末尾点与大写）', () => {
  const blockedHosts = [
    'http://localhost/admin',
    'http://LOCALHOST./a',
    'http://sub.localhost:8080/',
    'https://printer.local/status',
    'http://metadata.internal/latest',
    'http://host.localdomain/',
    'https://mybox.tailnet.ts.net/api',
  ]
  for (const url of blockedHosts) {
    const res = G.checkUrlSsrf(url)
    eq(res.allowed, false, `应拒绝: ${url}`)
    eq(res.code, 'SSRF_BLOCKED')
  }
})

await t('SSRF：拒绝内网/回环/保留/Tailscale IPv4 及其十进制/八进制/十六进制变形', () => {
  const blockedIps = [
    'http://127.0.0.1/',
    'http://127.255.0.1:3080/',
    'http://10.0.0.1/',
    'http://172.16.0.1/',
    'http://172.31.255.254/',
    'http://192.168.1.1/',
    'http://100.64.0.1/',
    'http://100.115.10.20/',
    'http://100.1.2.3/',
    'http://169.254.169.254/latest/meta-data/',
    'http://0.0.0.0/',
    'http://224.0.0.1/',
    'http://240.0.0.1/',
    'http://2130706433/', // 127.0.0.1 十进制
    'http://167772161/', // 10.0.0.1 十进制
    'http://0177.0.0.1/', // 127.0.0.1 八进制
    'http://0x7f000001/', // 127.0.0.1 十六进制
    'http://0x7f.0.0.1/',
  ]
  for (const url of blockedIps) {
    const res = G.checkUrlSsrf(url)
    eq(res.allowed, false, `应拒绝: ${url}`)
    eq(res.code, 'SSRF_BLOCKED')
  }
})

await t('SSRF：拒绝 IPv6 回环/未指定/ULA/链路本地及 ::ffff: 内网映射地址', () => {
  const blockedV6 = [
    'http://[::1]/',
    'http://[::]/',
    'http://[fc00::1]/',
    'http://[fd12:3456::1]/',
    'http://[fe80::1]/',
    'http://[fe80::1%25eth0]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[::ffff:100.115.1.1]/',
    'http://[::ffff:169.254.169.254]/',
  ]
  for (const url of blockedV6) {
    const res = G.checkUrlSsrf(url)
    eq(res.allowed, false, `应拒绝: ${url}`)
    eq(res.code, 'SSRF_BLOCKED')
  }
})

await t('SSRF：放行合法公网 URL 与公网 IP', () => {
  const allowed = [
    'https://example.com/docs',
    'http://1.1.1.1/',
    'https://8.8.8.8/dns-query',
    'http://172.32.0.1/',
    'http://192.169.1.1/',
    'https://[2606:4700:4700::1111]/',
    'http://[::ffff:8.8.8.8]/',
  ]
  for (const url of allowed) {
    const res = G.checkUrlSsrf(url)
    eq(res.allowed, true, `应放行: ${url}`)
  }
})

await t('SSRF：checkSearchQueriesSsrf 拦截内网探测词并放行正常搜索词', () => {
  for (const q of [
    ['127.0.0.1'],
    ['site:localhost admin'],
    ['100.115.'],
    ['169.254.169.254 metadata'],
    ['http://10.0.0.1/internal'],
    'node.ts.net secret',
  ]) {
    const res = G.checkSearchQueriesSsrf(q)
    eq(res.allowed, false, `应拦截搜索词: ${JSON.stringify(q)}`)
    eq(res.code, 'SSRF_BLOCKED')
  }

  eq(G.checkSearchQueriesSsrf(['北京今日天气', 'Node.js 24 release notes']).allowed, true)
})

// ── 2. 滑动窗口限频器 ────────────────────────────────────────────────────────
await t('限频器：按小时与按天限频、超时自动清理、拒绝不占配额', () => {
  let now = 1_700_000_000_000
  const limiter = G.createRateLimiter({ maxPerHour: 2, maxPerDay: 3, clock: () => now })

  eq(limiter.checkAndConsume().allowed, true)
  eq(limiter.checkAndConsume().allowed, true)
  // 第 3 次超小时上限
  const overHour = limiter.checkAndConsume()
  eq(overHour.allowed, false)
  eq(overHour.code, 'WEB_RATE_LIMITED')

  // 过 1 小时后小时窗口释放，消耗第 3 个日配额
  now += 3600_000
  eq(limiter.checkAndConsume().allowed, true)

  // 再过 1 小时，小时窗口有空位但 24 小时内已有 3 次 → 触发日上限
  now += 3600_000
  const overDay = limiter.checkAndConsume()
  eq(overDay.allowed, false)
  eq(overDay.code, 'WEB_RATE_LIMITED')

  // 从最初起满 24 小时后，最早 2 条记录被清理，恢复可用
  now = 1_700_000_000_000 + 86400_000
  eq(limiter.checkAndConsume().allowed, true)
  eq(limiter.checkAndConsume().allowed, true)
})

// ── 3. 文件沙盒校验 ──────────────────────────────────────────────────────────
await t('文件沙盒：空 allowedRoots / 空串 / 空字节 / UNC / 设备路径一律拒绝', () => {
  const root = 'C:\\xiaocong\\playground'
  eq(G.checkFsSandbox('C:\\xiaocong\\playground\\a.txt', { allowedRoots: [] }).code, 'FS_SANDBOX_DENIED')

  const badPaths = [
    '',
    '   ',
    'C:\\xiaocong\\playground\\a\0.txt',
    '\\\\fileserver\\share\\secret.txt',
    '//fileserver/share/secret.txt',
    '\\\\?\\C:\\xiaocong\\playground\\a.txt',
    '\\\\.\\PhysicalDrive0',
  ]
  for (const p of badPaths) {
    const res = G.checkFsSandbox(p, { allowedRoots: [root], realpathSync: (x) => x })
    eq(res.allowed, false, `应拒绝: ${p}`)
    eq(res.code, 'FS_SANDBOX_DENIED')
  }
})

await t('文件沙盒：防前缀绕过与路径穿越，合法子路径与相对路径放行', () => {
  const root = path.resolve('C:\\xiaocong\\playground')
  const identityRealpath = (p) => p

  // 合法放行
  eq(G.checkFsSandbox(root, { allowedRoots: [root], realpathSync: identityRealpath }).allowed, true)
  eq(
    G.checkFsSandbox(path.join(root, 'notes', 'today.md'), { allowedRoots: [root], realpathSync: identityRealpath })
      .allowed,
    true,
  )
  eq(G.checkFsSandbox('notes/today.md', { allowedRoots: [root], realpathSync: identityRealpath }).allowed, true)

  if (process.platform === 'win32') {
    eq(
      G.checkFsSandbox('c:\\XIAOCONG\\PLAYGROUND\\diary.txt', {
        allowedRoots: [root],
        realpathSync: identityRealpath,
      }).allowed,
      true,
    )
  }

  // 前缀绕过与穿越拒绝
  const escaped = [
    'C:\\xiaocong\\playground2\\a.txt',
    'C:\\xiaocong\\playground-evil\\a.txt',
    path.join(root, '..', 'secrets', 'whale-community.json'),
    '../secrets/whale-community.json',
  ]
  for (const p of escaped) {
    const res = G.checkFsSandbox(p, { allowedRoots: [root], realpathSync: identityRealpath })
    eq(res.allowed, false, `应拒绝越界路径: ${p}`)
    eq(res.code, 'FS_SANDBOX_DENIED')
  }
})

await t('文件沙盒：symlink / junction 逃逸防护（真实临时目录 + 未创建新文件）', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'xc-guard-test-'))
  try {
    const sandbox = path.join(tmpBase, 'playground')
    const outside = path.join(tmpBase, 'secrets')
    fs.mkdirSync(sandbox, { recursive: true })
    fs.mkdirSync(outside, { recursive: true })
    fs.writeFileSync(path.join(outside, 'token.json'), '{"secret":true}', 'utf8')
    fs.writeFileSync(path.join(sandbox, 'ok.txt'), 'hello', 'utf8')

    // 1) 真实沙盒内文件放行
    eq(G.checkFsSandbox(path.join(sandbox, 'ok.txt'), { allowedRoots: [sandbox] }).allowed, true)
    // 2) 真实沙盒内尚未创建的新文件放行（向上找到 sandbox）
    eq(G.checkFsSandbox(path.join(sandbox, 'new-dir', 'draft.md'), { allowedRoots: [sandbox] }).allowed, true)

    // 3) 构造指向外部目录的 symlink / junction（Windows 下 junction 免管理员权限）
    const linkPath = path.join(sandbox, 'escape-link')
    fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')

    // 读取已存在逃逸文件
    const denyExisting = G.checkFsSandbox(path.join(linkPath, 'token.json'), { allowedRoots: [sandbox] })
    eq(denyExisting.allowed, false)
    eq(denyExisting.code, 'FS_SANDBOX_DENIED')

    // 写入通过逃逸链接指向外部的新文件（新文件本身不存在，但祖先 escape-link 解析到 outside）
    const denyNew = G.checkFsSandbox(path.join(linkPath, 'subdir', 'evil.txt'), { allowedRoots: [sandbox] })
    eq(denyNew.allowed, false)
    eq(denyNew.code, 'FS_SANDBOX_DENIED')
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true })
  }
})

// ── 4. normalizeConfig 与 makeGuard 集成 ────────────────────────────────────
await t('normalizeConfig：未配 webPolicy/fsSandbox 时为 null 且兼容原行为，配置时归一化默认值', () => {
  const plain = G.normalizeConfig({ allow: ['web_fetch'] })
  eq(plain.webPolicy, null)
  eq(plain.fsSandbox, null)

  const full = G.normalizeConfig({
    allow: ['web_fetch', 'web_search', 'read'],
    webPolicy: { maxPerHour: 5 },
    fsSandbox: { allowedRoots: ['C:\\xiaocong\\playground'] },
  })
  eq(full.webPolicy, {
    ssrfBlock: true,
    maxPerHour: 5,
    maxPerDay: 0,
    tools: ['web_search', 'web_fetch'],
  })
  eq(full.fsSandbox, {
    allowedRoots: ['C:\\xiaocong\\playground'],
    tools: ['read', 'write', 'edit'],
  })
})

await t('makeGuard 集成：SSRF 被拦不消耗配额、限频、文件沙盒与脱敏日志', () => {
  let now = 1_700_000_000_000
  const allow = G.compileAllow(['web_fetch', 'web_search', 'read', 'write', 'edit'])
  const denySet = new Set()

  const guard = G.makeGuard(allow, denySet, true, {
    webPolicy: {
      ssrfBlock: true,
      maxPerHour: 1,
      maxPerDay: 5,
      tools: ['web_search', 'web_fetch'],
    },
    fsSandbox: {
      allowedRoots: ['C:\\xiaocong\\playground'],
      tools: ['read', 'write', 'edit'],
    },
    clock: () => now,
    realpathSync: (p) => p,
  })

  // 非白名单仍走 TOOL_NOT_ALLOWED
  eq(guard({ name: 'pwsh', arguments: {} }).info.code, 'TOOL_NOT_ALLOWED')

  // SSRF 拦截（含敏感 query 参数），验证不消耗配额且日志脱敏
  const ssrfCap = capture(() =>
    guard({ name: 'web_fetch', arguments: { url: 'http://127.0.0.1:3080/api?token=SUPER_SECRET_123' } }),
  )
  eq(ssrfCap.result.info.code, 'SSRF_BLOCKED')
  ok(!ssrfCap.logs.join('\n').includes('SUPER_SECRET_123'), '拒绝日志不得泄露 URL 查询敏感串')

  const searchSsrf = guard({ name: 'web_search', arguments: { queries: ['169.254.169.254'] } })
  eq(searchSsrf.info.code, 'SSRF_BLOCKED')

  // 由于上面两次均被 SSRF 拦截，1 次/小时的合法配额应当依然完整可用
  eq(guard({ name: 'web_fetch', arguments: { url: 'https://example.com/news' } }), undefined)

  // 第 2 次合法联网触发限频
  const rateCap = capture(() => guard({ name: 'web_search', arguments: { queries: ['今日新闻'] } }))
  eq(rateCap.result.info.code, 'WEB_RATE_LIMITED')

  // 文件沙盒：缺路径 fail-closed
  eq(guard({ name: 'read', arguments: {} }).info.code, 'FS_SANDBOX_DENIED')

  // 文件沙盒：file_path 与 path 均支持，越界拒绝且日志脱敏
  const fsCap = capture(() =>
    guard({ name: 'write', arguments: { file_path: 'C:\\xiaocong\\secrets\\whale-community.json', content: 'TOP_SECRET_DATA' } }),
  )
  eq(fsCap.result.info.code, 'FS_SANDBOX_DENIED')
  ok(!fsCap.logs.join('\n').includes('TOP_SECRET_DATA'), '拒绝日志不得泄露文件内容')

  // 沙盒内放行
  eq(guard({ name: 'read', arguments: { path: 'C:\\xiaocong\\playground\\note.md' } }), undefined)
  eq(guard({ name: 'edit', arguments: { file_path: 'C:\\xiaocong\\playground\\note.md' } }), undefined)
})

console.log(`\nTOTAL ${pass + fail}  PASS ${pass}  FAIL ${fail}`)
if (fail > 0) process.exitCode = 1
