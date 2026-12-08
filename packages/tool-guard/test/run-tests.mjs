// xiaocong-guard 包内单测 —— 假 ctx，不依赖真 DSH、不建真 agent、不落盘。
//
//   node test/run-tests.mjs
//
// 覆盖任务清单里的七条硬要求：
//   1) allow 探测求交集（3 个名字 1 个不存在 → 只生效 2 个且告警）
//   2) allow 为空 → 全部拒绝（fail-closed）
//   3) guard 放行白名单工具
//   4) guard 拒绝非白名单工具，并返回结构化错误（code=TOOL_NOT_ALLOWED）
//   5) restrict 不存在时不崩（restrict_unavailable，靠 guard 兜底）
//   6) 卸载后恢复（restriction 与 guard 都摘掉；register 兜底还原原型方法）
//   7) 启动只打一行 allow(...) 日志
// 另外补：作用域判定、作用域内名字导致 restrict 被拒后的求交集重试、前缀规则、
//        denyExtras 优先级、探测失明时保留、guard 缺失时 register 兜底、纯防御空 ctx。
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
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

// ── 假 ctx ────────────────────────────────────────────────────────────────────
// 语义对齐真 DSH 的 @deepseek-ai/dsh-tools：
//   · view(scope)：无 scope = 全局视图；有 scope = 全局(受 restriction 约束) + 本作用域 scoped；
//   · restrictableNames 只含**继承来的全局工具**（作用域内注册的不在里）；
//   · restrict 对未知名字原子性抛错，报错里带 "known global tools: ..."；
//   · 无 agent 作用域时 restrict 抛 "requires a scoped context"。
function createFakeCtx(options = {}) {
  const globalTools = new Map(
    (options.globalTools ?? []).map((name) => [name, { name, execute: async () => ({ ok: true, tool: name }) }]),
  )
  const scopedTools = new Map(
    (options.scopedTools ?? []).map((name) => [name, { name, execute: async () => ({ ok: true, tool: name }) }]),
  )

  const restrictions = []
  const guards = []
  const restrictCalls = []
  const guardCalls = []
  const registered = new Map()
  const effects = []
  const logs = []
  const errors = []

  const scoped = options.scoped !== false
  const scopeKey = scoped ? { fake: 'agent-scope' } : undefined
  const scopeSymbol = Symbol('dsh.scope')

  const admits = (name) =>
    restrictions.every(
      (rule) => !(rule.allow !== undefined && !rule.allow.has(name)) && !(rule.deny !== undefined && rule.deny.has(name)),
    )

  const view = (key) => {
    const visible = new Map()
    const restrictableNames = new Set()
    for (const [name, definition] of globalTools) {
      restrictableNames.add(name)
      if (admits(name)) visible.set(name, definition)
    }
    if (key !== undefined) for (const [name, definition] of scopedTools) visible.set(name, definition)
    return { visible, restrictableNames, knownNames: new Set(visible.keys()) }
  }

  // 基础对象按开关装配：view / get / executable 必须在**原型**上（真实 service 就是原型方法，
  // register 兜底要靠 delete 自己的同名属性来还原），所以开关关闭时干脆不放进 base。
  const base = { register(definition, opts) {
    registered.set(definition.name, definition)
    return () => registered.delete(definition.name)
  } }
  if (options.withView !== false) base.view = view
  if (options.withLookup !== false) {
    base.get = (name, key) => view(key).visible.get(name)
    base.executable = (name, key) => view(key).visible.get(name)
  }

  const tools = Object.create(base)
  if (options.withRestrict !== false) {
    tools.restrict = (filter) => {
      restrictCalls.push(filter)
      if (options.restrictThrows) throw options.restrictThrows
      if (!scoped) {
        throw new Error(
          'tools.restrict() requires a scoped context (agent.ctx): a context-global restriction would mask every agent — deny the tool for the intended agent instead',
        )
      }
      const allow = filter?.allow
      const deny = filter?.deny
      if (allow === undefined && deny === undefined) {
        throw new Error('tools.restrict({}) is a no-op: pass `allow` and/or `deny`')
      }
      const names = [...(allow ?? []), ...(deny ?? [])]
      const known = new Set(globalTools.keys())
      const unknown = names.filter((name) => !known.has(name))
      if (unknown.length > 0) {
        throw new Error(
          `tools.restrict() names unknown global tool${unknown.length > 1 ? 's' : ''} ${unknown
            .map((name) => `"${name}"`)
            .join(', ')}; known global tools: ${[...known].sort().join(', ') || '(none)'}`,
        )
      }
      const record = {
        allow: allow === undefined ? undefined : new Set(allow),
        deny: deny === undefined ? undefined : new Set(deny),
      }
      restrictions.push(record)
      return () => {
        const index = restrictions.indexOf(record)
        if (index >= 0) restrictions.splice(index, 1)
      }
    }
  }
  if (options.withGuard !== false) {
    tools.guard = (fn) => {
      guardCalls.push(fn)
      guards.push(fn)
      return () => {
        const index = guards.indexOf(fn)
        if (index >= 0) guards.splice(index, 1)
      }
    }
  }

  const ctx = {
    tools,
    effect(callback, label) {
      const cleanup = typeof callback === 'function' ? callback() : undefined
      effects.push({ cleanup, label })
      return () => {}
    },
    dispose() {
      while (effects.length > 0) {
        const { cleanup } = effects.pop()
        if (typeof cleanup === 'function') cleanup()
      }
    },
    // 测试侧记录
    logs,
    errors,
    restrictions,
    guards,
    restrictCalls,
    guardCalls,
    registered,
  }
  if (scoped) ctx[scopeSymbol] = scopeKey
  return ctx
}

// 截获 console.log / console.error，按 apply 一次一份
function capture(fn) {
  const logs = []
  const errors = []
  const originalLog = console.log
  const originalError = console.error
  console.log = (...args) => logs.push(args.map((x) => String(x)).join(' '))
  console.error = (...args) => errors.push(args.map((x) => String(x)).join(' '))
  try {
    fn()
  } finally {
    console.log = originalLog
    console.error = originalError
  }
  return { logs, errors }
}

const allowLine = (logs) => logs.filter((line) => line.startsWith('[xiaocong-guard] allow('))

// ── 插件形状 ──────────────────────────────────────────────────────────────────
await t('形状：name / inject / apply 按契约导出', () => {
  eq(G.name, 'xiaocong-guard')
  eq(G.inject, ['tools'])
  eq(typeof G.apply, 'function')
  eq(G.CODE_NOT_ALLOWED, 'TOOL_NOT_ALLOWED')
  eq(G.MSG_NOT_ALLOWED, '这个工具不在允许名单里')
  eq(G.STRUCTURED_DENIAL, { ok: false, code: 'TOOL_NOT_ALLOWED', message: '这个工具不在允许名单里' })
})

await t('零依赖：index.js 没有任何 import', () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  ok(!/^\s*import\s/m.test(source), 'index.js 出现了 import，违反零依赖/零 IO 约束')
})

// ── 1) allow 探测求交集 ──────────────────────────────────────────────────────
await t('探测：3 个名字 1 个不存在 → 只生效 2 个、丢弃 1 个且告警一行', () => {
  const ctx = createFakeCtx({ globalTools: ['memory_write', 'memory_search'] })
  const { logs, errors } = capture(() =>
    G.apply(ctx, { allow: ['memory_write', 'memory_search', 'no_such_tool'] }),
  )
  const lines = allowLine(logs)
  eq(lines.length, 1, '启动只该有一行 allow(...) 日志')
  ok(lines[0].includes('allow(实际生效 2/3)'), `实际日志：${lines[0]}`)
  ok(lines[0].includes('memory_write,memory_search'), `实际日志：${lines[0]}`)
  ok(lines[0].includes('丢弃(不存在)= no_such_tool'), `实际日志：${lines[0]}`)
  ok(lines[0].includes('探测源= scope-view'), `实际日志：${lines[0]}`)
  ok(
    errors.some((line) => line.includes('no_such_tool') && line.includes('不存在')),
    '不存在的名字必须单独告警',
  )
  // restrict 只该收到真正存在的两个名字（未知名字会让 restrict 原子性抛错）
  eq(ctx.restrictCalls[0].allow, ['memory_write', 'memory_search'])
  // 2026-11-29 语义更新：探测缺的名字**保留执行权**（可能是守卫之后才注册，如 memory_subject），
  // 但**不进 restrict 名单**（restrict 传未知名会整批抛错）。所以这里允许它执行。
  eq(ctx.guards.length, 1)
  eq(ctx.guards[0]({ name: 'no_such_tool' }), undefined, '晚注册的名字保留执行权（不丢）')
  // 但真正不在 allow 里的名字仍然被拒
  eq(ctx.guards[0]({ name: 'pwsh' }).info.code, 'TOOL_NOT_ALLOWED')
})

await t('探测：作用域内 scoped 工具也算存在（agent 视图为准）', () => {
  const ctx = createFakeCtx({ globalTools: ['memory_write'], scopedTools: ['qq_read_messages'] })
  const { logs } = capture(() => G.apply(ctx, { allow: ['memory_write', 'qq_read_messages'] }))
  ok(allowLine(logs)[0].includes('allow(实际生效 2/2)'), `实际日志：${allowLine(logs)[0]}`)
  eq(ctx.guards[0]({ name: 'qq_read_messages' }), undefined)
})

// ── 2) allow 为空 → fail-closed ──────────────────────────────────────────────
await t('空 allow：全部拒绝（fail-closed），并告警', () => {
  const ctx = createFakeCtx({ globalTools: ['memory_write'] })
  const { logs, errors } = capture(() => G.apply(ctx, { allow: [] }))
  ok(allowLine(logs)[0].includes('allow(实际生效 0/0)'), `实际日志：${allowLine(logs)[0]}`)
  ok(errors.some((line) => line.includes('fail-closed')), '必须明确告警 fail-closed')
  const guard = ctx.guards[0]
  eq(guard({ name: 'memory_write' }).info.code, 'TOOL_NOT_ALLOWED')
  eq(guard({ name: 'pwsh' }).info.code, 'TOOL_NOT_ALLOWED')
  // 全部全局工具都要被隐藏（allow: [] 的语义）
  eq(ctx.restrictCalls[0].allow, [])
})

await t('配置缺失：apply(ctx) 无 config 等价空 allow，不抛错', () => {
  const ctx = createFakeCtx({ globalTools: ['pwsh'] })
  const { logs } = capture(() => G.apply(ctx))
  ok(allowLine(logs)[0].includes('allow(实际生效 0/0)'))
  eq(ctx.guards[0]({ name: 'pwsh' }).info.code, 'TOOL_NOT_ALLOWED')
})

// ── 3) guard 放行 ────────────────────────────────────────────────────────────
await t('guard：放行白名单工具（返回 undefined）', () => {
  const ctx = createFakeCtx({ globalTools: ['memory_write', 'memory_search', 'pwsh'] })
  capture(() => G.apply(ctx, { allow: ['memory_write', 'memory_search'] }))
  const guard = ctx.guards[0]
  eq(guard({ name: 'memory_write' }), undefined)
  eq(guard({ name: 'memory_search' }), undefined)
})

// ── 4) guard 拒绝 + 结构化错误 ───────────────────────────────────────────────
await t('guard：拒绝非白名单工具，返回 {reason, info.code=TOOL_NOT_ALLOWED}', () => {
  const ctx = createFakeCtx({ globalTools: ['memory_write', 'pwsh', 'plugin_manager'] })
  capture(() => G.apply(ctx, { allow: ['memory_write'] }))
  const guard = ctx.guards[0]
  // 拒绝日志是**执行期**写的，所以要在调用 guard 的时候截获 console
  let denial
  const { logs } = capture(() => {
    denial = guard({ name: 'pwsh' })
  })
  eq(denial.reason, '这个工具不在允许名单里')
  eq(denial.info.name, 'pwsh')
  eq(denial.info.code, 'TOOL_NOT_ALLOWED')
  ok(String(denial.info.reason).includes('pwsh'))
  // 真管线会落成 "Error: <reason>" + error.info，所以 reason 必须是给人看的那句
  eq(`Error: ${denial.reason}`, 'Error: 这个工具不在允许名单里')
  // logDenied 默认开：拒绝要留一行
  ok(logs.some((line) => line.includes('DENY pwsh')), 'logDenied 默认应写拒绝日志')
})

await t('guard：logDenied=false 时不写拒绝日志', () => {
  const ctx = createFakeCtx({ globalTools: ['pwsh'] })
  capture(() => G.apply(ctx, { allow: [], logDenied: false }))
  let denial
  const { logs } = capture(() => {
    denial = ctx.guards[0]({ name: 'pwsh' })
  })
  eq(denial.info.code, 'TOOL_NOT_ALLOWED')
  ok(!logs.some((line) => line.includes('DENY pwsh')))
})

await t('guard：工具名缺失/无效一律拒绝，不抛错', () => {
  const ctx = createFakeCtx({ globalTools: ['memory_write'] })
  capture(() => G.apply(ctx, { allow: ['memory_write'] }))
  const guard = ctx.guards[0]
  for (const bad of [undefined, null, {}, { name: '' }, { name: 42 }]) {
    const denial = guard(bad)
    ok(denial && denial.info && denial.info.code === 'TOOL_NOT_ALLOWED', `对 ${JSON.stringify(bad)} 应拒绝`)
  }
})

// ── denyExtras 优先级 ────────────────────────────────────────────────────────
await t('denyExtras：黑名单压过白名单', () => {
  const ctx = createFakeCtx({ globalTools: ['memory_write', 'state_set'] })
  capture(() => G.apply(ctx, { allow: ['memory_write', 'state_set'], denyExtras: ['state_set'] }))
  const guard = ctx.guards[0]
  eq(guard({ name: 'memory_write' }), undefined)
  eq(guard({ name: 'state_set' }).info.code, 'TOOL_NOT_ALLOWED')
  eq(ctx.restrictCalls[0].deny, ['state_set'])
})

// ── 前缀规则 ─────────────────────────────────────────────────────────────────
await t('前缀规则：mcp__anchor__qq_get_* 放行读、拒绝发', () => {
  const ctx = createFakeCtx({ globalTools: ['memory_write'] })
  const { logs } = capture(() =>
    G.apply(ctx, { allow: ['memory_write', 'mcp__anchor__qq_get_*'] }),
  )
  ok(allowLine(logs)[0].includes('前缀= mcp__anchor__qq_get_*'), `实际日志：${allowLine(logs)[0]}`)
  const guard = ctx.guards[0]
  eq(guard({ name: 'mcp__anchor__qq_get_unread_messages' }), undefined)
  eq(guard({ name: 'mcp__anchor__qq_send_message' }).info.code, 'TOOL_NOT_ALLOWED')
})

// ── 5) restrict 不存在时不崩 ──────────────────────────────────────────────────
await t('restrict 不存在：不崩，日志 restrict_unavailable，guard 仍生效', () => {
  const ctx = createFakeCtx({ globalTools: ['memory_write', 'pwsh'], withRestrict: false })
  const { logs, errors } = capture(() => G.apply(ctx, { allow: ['memory_write'] }))
  ok(
    errors.some((line) => line.includes('restrict_unavailable')),
    '必须记一行 restrict_unavailable',
  )
  ok(logs.some((line) => line.includes('restrict=unavailable')))
  eq(ctx.guards.length, 1)
  eq(ctx.guards[0]({ name: 'pwsh' }).info.code, 'TOOL_NOT_ALLOWED')
})

await t('restrict 抛其它错：不崩，restrict_failed，guard 兜底', () => {
  const ctx = createFakeCtx({
    globalTools: ['memory_write'],
    restrictThrows: new Error('boom: some unexpected registry failure'),
  })
  const { errors } = capture(() => G.apply(ctx, { allow: ['memory_write'] }))
  ok(errors.some((line) => line.includes('restrict_failed')))
  eq(ctx.guards.length, 1)
})

await t('restrict 被作用域内名字拒绝：按 known 求交集重试，不整批失效', () => {
  // qq_read 只在本作用域注册 → restrict 一定报 unknown global tool；必须自动降级重试
  const ctx = createFakeCtx({ globalTools: ['memory_write'], scopedTools: ['qq_read'] })
  const { logs, errors } = capture(() => G.apply(ctx, { allow: ['memory_write', 'qq_read'] }))
  eq(ctx.restrictCalls.length, 2, '第一次全量被拒后应重试一次')
  eq(ctx.restrictCalls[0].allow, ['memory_write', 'qq_read'])
  eq(ctx.restrictCalls[1].allow, ['memory_write'])
  ok(logs.some((line) => line.includes('restrict=on')))
  ok(errors.some((line) => line.includes('求交集')))
  // 作用域内工具仍由 guard 放行（restrict 管不到它）
  eq(ctx.guards[0]({ name: 'qq_read' }), undefined)
  eq(ctx.guards[0]({ name: 'pwsh' }).info.code, 'TOOL_NOT_ALLOWED')
})

// ── 挂错层：没有 agent 作用域 ────────────────────────────────────────────────
await t('无 agent 作用域：restrict 报 no_scope，默认不装部署级 guard（并大声告警）', () => {
  const ctx = createFakeCtx({ globalTools: ['memory_write', 'pwsh'], scoped: false })
  const { logs, errors } = capture(() => G.apply(ctx, { allow: ['memory_write'] }))
  ok(errors.some((line) => line.includes('NO_AGENT_SCOPE')), '必须告警 NO_AGENT_SCOPE')
  ok(errors.some((line) => line.includes('guard_skipped_no_agent_scope')), '必须告警 guard 未安装及原因')
  ok(logs.some((line) => line.includes('restrict=no_scope') && line.includes('guard=skipped_global_scope')))
  eq(ctx.guards.length, 0, '部署级 guard 会拒绝所有 agent，默认不能装')
})

await t('无 agent 作用域但 scopeGuard=any：按显式配置装 guard', () => {
  const ctx = createFakeCtx({ globalTools: ['memory_write', 'pwsh'], scoped: false })
  capture(() => G.apply(ctx, { allow: ['memory_write'], scopeGuard: 'any' }))
  eq(ctx.guards.length, 1)
  eq(ctx.guards[0]({ name: 'pwsh' }).info.code, 'TOOL_NOT_ALLOWED')
})

// ── 6) 卸载后恢复 ────────────────────────────────────────────────────────────
await t('卸载恢复：restriction 与 guard 都被摘掉', () => {
  const ctx = createFakeCtx({ globalTools: ['memory_write', 'pwsh'] })
  capture(() => G.apply(ctx, { allow: ['memory_write'] }))
  eq(ctx.restrictions.length, 1)
  eq(ctx.guards.length, 1)
  // 生效时：pwsh 已从视图里隐藏
  ok(!ctx.tools.view(undefined).visible.has('pwsh'))
  ctx.dispose()
  eq(ctx.restrictions.length, 0, '卸载后 restriction 应解除')
  eq(ctx.guards.length, 0, '卸载后 guard 应移除')
  ok(ctx.tools.view(undefined).visible.has('pwsh'), '卸载后全局工具应恢复可见')
})

// ── guard 缺失 → register 兜底 ────────────────────────────────────────────────
await t('guard 不存在：退化到 register 包装，非白名单 execute 返回结构化错误', async () => {
  const ctx = createFakeCtx({ globalTools: ['memory_write'], withGuard: false })
  const { errors } = capture(() => G.apply(ctx, { allow: ['memory_write'] }))
  ok(errors.some((line) => line.includes('guard_unavailable')))
  ok(Object.hasOwn(ctx.tools, 'register'), '应接管 tools.register')

  ctx.tools.register({
    name: 'pwsh',
    description: 'shell',
    parameters: {},
    output: { schema: { type: 'object' }, render: () => [] },
    execute: async () => ({ ok: true, ran: 'pwsh' }),
  })
  ctx.tools.register({
    name: 'memory_write',
    description: 'memory',
    parameters: {},
    output: { schema: { type: 'object' }, render: () => [] },
    execute: async () => ({ ok: true, wrote: true }),
  })

  const denied = await ctx.registered.get('pwsh').execute({})
  eq(denied.ok, false)
  eq(denied.code, 'TOOL_NOT_ALLOWED')
  eq(denied.message, '这个工具不在允许名单里')
  eq(denied.tool, 'pwsh')

  const allowed = await ctx.registered.get('memory_write').execute({})
  eq(allowed, { ok: true, wrote: true })

  ctx.dispose()
  ok(!Object.hasOwn(ctx.tools, 'register'), '卸载后应还原原型上的 register')
})

// ── 探测失明：保留而不是丢弃 ──────────────────────────────────────────────────
await t('探测失明（无 view/executable/get）：allow 全部保留并标注未证实', () => {
  const ctx = createFakeCtx({
    globalTools: ['memory_write'],
    withView: false,
    withLookup: false,
  })
  const { logs, errors } = capture(() => G.apply(ctx, { allow: ['memory_write', 'memory_search'] }))
  ok(allowLine(logs)[0].includes('allow(实际生效 2/2)'), `实际日志：${allowLine(logs)[0]}`)
  ok(allowLine(logs)[0].includes('未证实(保留)'), `实际日志：${allowLine(logs)[0]}`)
  ok(allowLine(logs)[0].includes('探测源= blind'))
  ok(errors.some((line) => line.includes('probe_blind')))
  eq(ctx.guards[0]({ name: 'memory_search' }), undefined, '失明时不能把真工具丢掉')
})

// ── 7) 日志一行 + 汇总行 ──────────────────────────────────────────────────────
await t('日志：每次 apply 只有一行 allow(...)，另有 mode/restrict/guard 汇总行', () => {
  const ctx = createFakeCtx({ globalTools: ['memory_write', 'memory_search'] })
  const { logs } = capture(() => G.apply(ctx, { allow: ['memory_write', 'memory_search'] }))
  eq(allowLine(logs).length, 1)
  ok(logs.some((line) => /mode=both restrict=ok guard=ok scope=agent/.test(line)), `实际日志：${logs.join(' || ')}`)
  ok(logs.every((line) => line.startsWith('[xiaocong-guard] ')), '所有日志都该带统一前缀')
})

// ── 模式开关 ─────────────────────────────────────────────────────────────────
await t("mode='restrict'：只隐藏、不装 guard", () => {
  const ctx = createFakeCtx({ globalTools: ['memory_write', 'pwsh'] })
  capture(() => G.apply(ctx, { allow: ['memory_write'], mode: 'restrict' }))
  eq(ctx.restrictCalls.length, 1)
  eq(ctx.guards.length, 0)
  ok(!ctx.tools.view(undefined).visible.has('pwsh'))
})

await t("mode='guard'：只装 guard、不调 restrict", () => {
  const ctx = createFakeCtx({ globalTools: ['memory_write', 'pwsh'] })
  capture(() => G.apply(ctx, { allow: ['memory_write'], mode: 'guard' }))
  eq(ctx.restrictCalls.length, 0)
  eq(ctx.guards.length, 1)
  eq(ctx.guards[0]({ name: 'pwsh' }).info.code, 'TOOL_NOT_ALLOWED')
})

// ── 纯防御 ───────────────────────────────────────────────────────────────────
await t('防御：null / 残缺 ctx 一律不抛错', () => {
  const { errors } = capture(() => {
    G.apply(null, { allow: ['memory_write'] })
    G.apply(undefined)
    G.apply({}, { allow: ['memory_write'] })
    G.apply({ tools: null }, { allow: ['memory_write'] })
    G.apply({ tools: 'nope' })
  })
  ok(errors.some((line) => line.includes('no_ctx')))
  ok(errors.some((line) => line.includes('no_tools')))
})

await t('防御：脏配置（非数组/非字符串/空串）被丢弃而不是抛错', () => {
  const ctx = createFakeCtx({ globalTools: ['memory_write'] })
  capture(() =>
    G.apply(ctx, { allow: [' memory_write ', '', null, 42, {}, ['x']], mode: 'nonsense', denyExtras: 'x' }),
  )
  eq(G.normalizeConfig({ allow: [' memory_write ', '', null, 42], mode: 'nonsense' }), {
    allow: ['memory_write'],
    denyExtras: [],
    mode: 'both',
    logDenied: true,
    scopeGuard: 'agent',
  })
  eq(ctx.guards[0]({ name: 'memory_write' }), undefined)
})

await t('防御：ctx.effect 不可用 → 防护仍生效，只告警不抛错', () => {
  const ctx = createFakeCtx({ globalTools: ['memory_write', 'pwsh'] })
  delete ctx.effect
  const { errors } = capture(() => G.apply(ctx, { allow: ['memory_write'] }))
  ok(errors.some((line) => line.includes('effect_unavailable')))
  eq(ctx.guards[0]({ name: 'pwsh' }).info.code, 'TOOL_NOT_ALLOWED')
})

// ── 纯函数单点 ───────────────────────────────────────────────────────────────
await t('compileAllow / isAllowedName / isPrefixRule', () => {
  const compiled = G.compileAllow(['a', 'mcp__x__*', 'b', '*'])
  eq([...compiled.exact], ['a', 'b'])
  eq(compiled.prefixes, ['mcp__x__'])
  eq(G.isPrefixRule('a*'), true)
  eq(G.isPrefixRule('a'), false)
  eq(G.isAllowedName('a', compiled, new Set()), true)
  eq(G.isAllowedName('mcp__x__y', compiled, new Set()), true)
  eq(G.isAllowedName('c', compiled, new Set()), false)
  eq(G.isAllowedName('a', compiled, new Set(['a'])), false, 'deny 优先')
})

await t('parseKnownNames：从 restrict 报错里抠真实全局工具名', () => {
  eq(
    G.parseKnownNames('tools.restrict() names unknown global tool "x"; known global tools: a, b, c'),
    ['a', 'b', 'c'],
  )
  eq(G.parseKnownNames('tools.restrict() requires a scoped context'), [])
})

await t('detectScopeKey：认得出 Symbol("dsh.scope")，没有就返回 undefined', () => {
  const scoped = { [Symbol('dsh.scope')]: { key: 1 } }
  eq(G.detectScopeKey(scoped), { key: 1 })
  eq(G.detectScopeKey({}), undefined)
  eq(G.detectScopeKey(null), undefined)
  eq(G.detectScopeKey({ [Symbol('other')]: 1 }), undefined)
})

// ── 汇总 ─────────────────────────────────────────────────────────────────────
console.log(`\nTOTAL ${pass + fail}  PASS ${pass}  FAIL ${fail}`)
if (fail > 0) {
  for (const item of failures) console.log(`  - ${item.name}: ${item.msg}`)
  process.exit(1)
}
