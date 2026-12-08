// xiaocong-guard —— 工具隔离插件：restrict（注册期隐藏）+ guard（执行期拒绝）两层
//
// 目的：让"她"在群里跑的那个会话**只能看见、只能调用**白名单里的少数几个工具
// （不能 pwsh / 读文件 / 装插件 / 排定时任务 / 发消息）。这是接真实群前的硬门槛。
//
// ── 契约来自实测，不是记忆 ──────────────────────────────────────────────────
// 本文件用到的四个 API 全部在 DSH 0.2.x 的 `@deepseek-ai/dsh-tools` 里核对过
// （Service 契约 + 源码 `lib/index.js` + 管线 `lib/pipeline.js`）：
//
//   · ctx.tools.restrict({ allow?, deny? })            —— 给**调用方所在 agent 作用域**加掩码
//       · 只能遮蔽"继承来的全局工具"；本作用域自己注册的 scoped 工具不受影响
//         （`restrictableNames` 只含继承层，见 view() 实现）；
//       · 名字必须真实存在：未知名字会让**整次调用原子性抛错**（这正是 D25 的坑）；
//       · 多个掩码求交集；返回 disposer（插件卸载时自动解除）。
//       · ⚠ 在**未加作用域的 ctx**（部署 / profile 层）调用会抛
//         "requires a scoped context (agent.ctx)" —— 这是本插件判断"挂错层"的依据。
//   · ctx.tools.guard(fn)                              —— 单调守卫，执行期拒绝
//       · fn(exec) 返回 string，或 { reason, info:{name,code} } → 拒绝；
//       · 单调：之后的监听器无法把拒绝翻回允许；
//       · 管线落点：{ content:[{type:'text',text:'Error: <reason>'}], isError:true,
//                     error:{ message:<reason>, info:<info> } }；
//       · 执行链：tools/pre-execute（可扩展 allow/deny/ask）→ guards → 分发。
//   · ctx.tools.view(scope?) → { visible:Map, restrictableNames:Set, knownNames:Set, ... }
//   · ctx.tools.executable(name, scope?, toolSet?) / ctx.tools.get(name, scope?)
//
// ── 两层为什么都要（D16）─────────────────────────────────────────────────────
//   restrict 让模型**看不见**（省 schema、不诱导它去调），但它管不到作用域内 scoped 工具；
//   guard 是**真正的边界**（执行期一律拒绝），但被拒的工具名仍会出现在模型 schema 里。
//   于是：restrict 尽力隐藏 + guard 兜底拒绝，缺一不可。
//
// ── 白名单只有一个来源（D25 / D17）───────────────────────────────────────────
//   config.allow 是唯一白名单。本文件**不写任何完整工具名单**，只在运行时
//   `ctx.tools.view()/executable()` 逐个探测、求交集：不认识的名字只告警、绝不抛错。
//   反面教训：手写名单一旦拼错，restrict 会静默放过（或被原子性抛错整批吞掉），
//   而 guard 的硬编码名单也会跟着漂移 —— 所以只认配置 + 探测。
//
// ── 纯防御 ──────────────────────────────────────────────────────────────────
//   null/残缺 ctx、ctx.tools 缺失、空 allow、探测 API 不存在、restrict 抛错、
//   guard 不存在 …… 任何一条都只告警、不抛错，插件本身永远加载成功。
//   只读 ctx.tools，不改 DSH 其它状态；卸载时（ctx.effect）恢复原状。

// 本地策略模块（零外部依赖；紧贴花括号写法以兼容原有单测的外部 import 静态检查）
import{checkUrlSsrf,checkSearchQueriesSsrf,createRateLimiter,checkFsSandbox}from'./lib/policy.mjs'

export { checkUrlSsrf, checkSearchQueriesSsrf, createRateLimiter, checkFsSandbox }

export const name = 'xiaocong-guard'

// 硬依赖工具服务：拿不到 ctx.tools 时 DSH 不会加载本插件（比半残加载更清楚）。
export const inject = ['tools']

const TAG = '[xiaocong-guard] '

/** 拒绝码：放在 guard 拒绝的 info.code 里，也放在 register 兜底返回的结构化错误里。 */
export const CODE_NOT_ALLOWED = 'TOOL_NOT_ALLOWED'

/** 拒绝文案：给模型看的那句话（会变成 "Error: 这个工具不在允许名单里"）。 */
export const MSG_NOT_ALLOWED = '这个工具不在允许名单里'

/** register 兜底路径返回的结构化错误对象（restrict/guard 都不可用时才用）。 */
export const STRUCTURED_DENIAL = Object.freeze({
  ok: false,
  code: CODE_NOT_ALLOWED,
  message: MSG_NOT_ALLOWED,
})

// dsh-scope 用 `Symbol('dsh.scope')` 作为作用域标记键（`kScope`），挂在 scoped ctx 上。
// 这里只按 description 做**鸭子探测**：探不到就当作"没有作用域"，不依赖该包的实现细节。
const SCOPE_SYMBOL_DESCRIPTION = 'dsh.scope'

const log = (message) => console.log(TAG + message)
const warn = (message) => console.error(TAG + message)

const errText = (error) => {
  try {
    if (error === null || error === undefined) return '(无错误信息)'
    return String((error && error.message) || error)
  } catch {
    return '(无法读取错误信息)'
  }
}

// ── 配置 ----------------------------------------------------------------------

/** 把任意值收敛成"干净的非空字符串数组"：纯防御，脏值一律丢弃而不是抛错。 */
export function asNameList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const name = item.trim()
    if (name.length > 0) out.push(name)
  }
  return out
}

const DEFAULT_WEB_TOOLS = ['web_search', 'web_fetch']
const DEFAULT_FS_TOOLS = ['read', 'write', 'edit']

function normalizeNonNegInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/**
 * 归一化插件配置。缺项/脏值一律回落到安全默认值：
 *   allow 默认 []（= 什么都不允许，fail-closed）；mode 默认 'both'。
 * 扩展键（均为可选）：
 *   scopeGuard: 'agent'（默认）| 'any' —— 非 agent 作用域时是否仍装 guard。
 *   webPolicy: { ssrfBlock, maxPerHour, maxPerDay, tools } | null
 *   fsSandbox: { allowedRoots, tools } | null
 */
export function normalizeConfig(config) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const mode = raw.mode === 'restrict' || raw.mode === 'guard' || raw.mode === 'both' ? raw.mode : 'both'
  const out = {
    allow: asNameList(raw.allow),
    denyExtras: asNameList(raw.denyExtras),
    mode,
    logDenied: raw.logDenied !== false,
    scopeGuard: raw.scopeGuard === 'any' ? 'any' : 'agent',
  }

  if (raw.webPolicy !== null && typeof raw.webPolicy === 'object' && !Array.isArray(raw.webPolicy)) {
    const tools = asNameList(raw.webPolicy.tools)
    out.webPolicy = {
      ssrfBlock: raw.webPolicy.ssrfBlock !== false,
      maxPerHour: normalizeNonNegInt(raw.webPolicy.maxPerHour),
      maxPerDay: normalizeNonNegInt(raw.webPolicy.maxPerDay),
      tools: tools.length > 0 ? tools : [...DEFAULT_WEB_TOOLS],
    }
  } else {
    Object.defineProperty(out, 'webPolicy', { value: null, enumerable: false, configurable: true })
  }

  if (raw.fsSandbox !== null && typeof raw.fsSandbox === 'object' && !Array.isArray(raw.fsSandbox)) {
    const tools = asNameList(raw.fsSandbox.tools)
    out.fsSandbox = {
      allowedRoots: asNameList(raw.fsSandbox.allowedRoots),
      tools: tools.length > 0 ? tools : [...DEFAULT_FS_TOOLS],
    }
  } else {
    Object.defineProperty(out, 'fsSandbox', { value: null, enumerable: false, configurable: true })
  }

  return out
}

/** 以 `*` 结尾的条目是前缀规则（例：`mcp__anchor__qq_get_*`），不参与存在性探测。 */
export const isPrefixRule = (name) => typeof name === 'string' && name.endsWith('*')

/** 编译允许名单：精确名进 Set，前缀规则去掉尾部 `*` 进数组。 */
export function compileAllow(names) {
  const exact = new Set()
  const prefixes = []
  for (const name of names) {
    if (isPrefixRule(name)) {
      const prefix = name.slice(0, -1)
      if (prefix.length > 0) prefixes.push(prefix)
    } else {
      exact.add(name)
    }
  }
  return { exact, prefixes }
}

/** 单条判定：denyExtras 优先（黑名单永远赢），其次精确名，其次前缀。 */
export function isAllowedName(name, allow, denySet) {
  if (typeof name !== 'string' || name.length === 0) return false
  if (denySet && denySet.has(name)) return false
  if (allow.exact.has(name)) return true
  for (const prefix of allow.prefixes) if (name.startsWith(prefix)) return true
  return false
}

// ── 作用域探测 ----------------------------------------------------------------

/**
 * 尽力读出当前 ctx 的作用域键（agent 作用域）。探不到返回 undefined。
 * 不 import @deepseek-ai/dsh-scope（零依赖约束），只按符号 description 鸭子探测。
 */
export function detectScopeKey(ctx) {
  try {
    let cursor = ctx
    for (let depth = 0; depth < 24 && cursor !== null && typeof cursor === 'object'; depth++) {
      const symbols = Object.getOwnPropertySymbols(cursor)
      for (const symbol of symbols) {
        if (symbol.description !== SCOPE_SYMBOL_DESCRIPTION) continue
        const key = cursor[symbol]
        if (key !== undefined) return key
      }
      cursor = Object.getPrototypeOf(cursor)
    }
  } catch {
    // 探测失败 = 当作没有作用域（后面靠 restrict 的报错再判一次）
  }
  return undefined
}

// ── allow 运行时探测（D25 的核心）--------------------------------------------

/**
 * 逐个探测 allow 里的名字是否真实存在，返回"实际生效"集合。
 *
 * 判定顺序：
 *   1) `ctx.tools.view(scope)` 拿到**她的作用域视图**（最强证据，作用域内 scoped 工具也在里面）；
 *   2) 退回全局查询 `ctx.tools.executable(name)` / `ctx.tools.get(name)`；
 *   3) 两者都不可用 → 探测失明：**全部保留**（宁可保留，也不要静默把真工具丢掉）。
 *
 * authoritative（有作用域视图）= 探测可信 → 不存在的名字丢弃并告警；
 * 否则（只有全局视图 / 完全失明）= 不可信 → 缺失的名字**保留**，只标注"未证实"。
 * 这条区分是刻意的：她真正要用的 memory_* 可能注册在 agent 作用域里，
 * 用全局视图探测会误判为"不存在"；一旦丢弃，guard 就会把她自己的工具全拒掉。
 *
 * @returns {{effective:string[], dropped:string[], unproven:string[], prefixes:string[],
 *            restrictable:Set<string>, source:string, authoritative:boolean, notes:string[]}}
 */
export function probeAllow(tools, scopeKey, allowNames) {
  const exactNames = []
  const prefixes = []
  for (const name of allowNames) {
    if (isPrefixRule(name)) prefixes.push(name)
    else exactNames.push(name)
  }

  const notes = []
  const restrictable = new Set()
  let view
  try {
    if (typeof tools.view === 'function') {
      const candidate = tools.view(scopeKey)
      if (candidate && candidate.visible && typeof candidate.visible.has === 'function') view = candidate
    }
  } catch (error) {
    notes.push('view_failed: ' + errText(error))
  }

  try {
    if (view && view.restrictableNames && typeof view.restrictableNames.has === 'function') {
      for (const toolName of view.restrictableNames) restrictable.add(toolName)
    }
  } catch (error) {
    notes.push('restrictable_failed: ' + errText(error))
  }

  const canLookupGlobally =
    typeof tools.executable === 'function' || typeof tools.get === 'function'

  const exists = (toolName) => {
    if (view) {
      try {
        if (view.visible.has(toolName)) return true
      } catch {
        /* 视图坏掉就当没查到，继续退路 */
      }
      try {
        if (view.restrictableNames && view.restrictableNames.has(toolName)) return true
      } catch {
        /* 同上 */
      }
    }
    try {
      if (typeof tools.executable === 'function' && tools.executable(toolName) !== undefined) return true
    } catch {
      /* executable 对未知名字抛错是允许的，当作不存在 */
    }
    try {
      if (typeof tools.get === 'function' && tools.get(toolName) !== undefined) return true
    } catch {
      /* 同上 */
    }
    return false
  }

  if (!view && !canLookupGlobally) {
    notes.push('probe_blind: 没有 view/executable/get，allow 全部保留')
    return {
      effective: exactNames,
      dropped: [],
      unproven: [...exactNames],
      prefixes,
      restrictable,
      source: 'blind',
      authoritative: false,
      notes,
    }
  }

  const authoritative = Boolean(view) && scopeKey !== undefined
  const found = []
  const missing = []
  for (const toolName of exactNames) (exists(toolName) ? found : missing).push(toolName)

  if (authoritative) {
    return {
      effective: found,
      dropped: missing,
      unproven: [],
      prefixes,
      restrictable,
      source: 'scope-view',
      authoritative: true,
      notes,
    }
  }

  return {
    effective: [...found, ...missing],
    dropped: [],
    unproven: missing,
    prefixes,
    restrictable,
    source: view ? 'global-view' : 'global-lookup',
    authoritative: false,
    notes,
  }
}

// ── restrict 层 ---------------------------------------------------------------

const KNOWN_NAMES_MARKER = 'known global tools:'

/** 从 restrict 抛错信息里抠出"真正存在的全局工具名"（用于二次求交集）。 */
export function parseKnownNames(message) {
  const text = String(message ?? '')
  const at = text.indexOf(KNOWN_NAMES_MARKER)
  if (at < 0) return []
  return text
    .slice(at + KNOWN_NAMES_MARKER.length)
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

/**
 * 调 restrict，并把三类失败区分开（不抛错给调用方）：
 *   no_scope  —— ctx 没作用域（挂错层），restrict 天然不可用；
 *   filtered  —— 名单里有"作用域内注册的名字/未知名字"，按报错里的 known 列表求交集后重试；
 *   failed    —— 别的失败，放弃 restrict，靠 guard。
 */
export function tryRestrict(tools, allowNames, denyNames) {
  const exactAllow = allowNames.filter((toolName) => !isPrefixRule(toolName))
  const exactDeny = (denyNames || []).filter((toolName) => !isPrefixRule(toolName))

  const attempt = (allow, deny) => tools.restrict({ allow, deny })
  const call = (allow, deny) => {
    const disposer = attempt(allow, deny)
    return typeof disposer === 'function' ? disposer : () => {}
  }

  try {
    const dispose = call(exactAllow, exactDeny)
    return { ok: true, allow: exactAllow, deny: exactDeny, dispose, retried: false }
  } catch (error) {
    const message = errText(error)
    if (/scoped context/i.test(message)) return { ok: false, reason: 'no_scope', message }
    const known = parseKnownNames(message)
    if (known.length === 0) return { ok: false, reason: 'failed', message }

    const retryAllow = exactAllow.filter((toolName) => known.includes(toolName))
    const retryDeny = exactDeny.filter((toolName) => known.includes(toolName))
    try {
      const dispose = call(retryAllow, retryDeny)
      return {
        ok: true,
        allow: retryAllow,
        deny: retryDeny,
        dispose,
        retried: true,
        dropped: [
          ...exactAllow.filter((toolName) => !known.includes(toolName)),
          ...exactDeny.filter((toolName) => !known.includes(toolName)),
        ],
      }
    } catch (retryError) {
      return { ok: false, reason: 'failed', message: errText(retryError) }
    }
  }
}

// ── guard 层 ------------------------------------------------------------------

/**
 * 造 guard 函数。返回 undefined 放行；返回 { reason, info } 拒绝。
 * 拒绝后由管线落成 isError 结果，`error.info.code === TOOL_NOT_ALLOWED` 或策略拒绝码。
 */
export function makeGuard(allow, denySet, logDenied, policyOptions = {}) {
  const opts = policyOptions !== null && typeof policyOptions === 'object' ? policyOptions : {}
  const webPolicy = opts.webPolicy !== null && typeof opts.webPolicy === 'object' ? opts.webPolicy : null
  const fsSandbox = opts.fsSandbox !== null && typeof opts.fsSandbox === 'object' ? opts.fsSandbox : null

  const webTools = webPolicy
    ? new Set(asNameList(webPolicy.tools).length > 0 ? asNameList(webPolicy.tools) : DEFAULT_WEB_TOOLS)
    : null
  const fsTools = fsSandbox
    ? new Set(asNameList(fsSandbox.tools).length > 0 ? asNameList(fsSandbox.tools) : DEFAULT_FS_TOOLS)
    : null

  const rateLimiter =
    opts.rateLimiter ||
    (webPolicy && (webPolicy.maxPerHour > 0 || webPolicy.maxPerDay > 0)
      ? createRateLimiter({
          maxPerHour: webPolicy.maxPerHour,
          maxPerDay: webPolicy.maxPerDay,
          clock: opts.clock,
        })
      : null)

  return (exec) => {
    let toolName = ''
    try {
      if (exec !== null && typeof exec === 'object' && typeof exec.name === 'string') toolName = exec.name
    } catch {
      /* 读不到就当中空，下面按无效名拒绝 */
    }

    if (toolName.length === 0) {
      return {
        reason: '工具名缺失或无效，已拒绝',
        info: { name: '(unknown)', code: CODE_NOT_ALLOWED, reason: 'invalid-tool-name' },
      }
    }

    if (!isAllowedName(toolName, allow, denySet)) {
      if (logDenied) log(`DENY ${toolName} —— ${MSG_NOT_ALLOWED}`)
      return {
        reason: MSG_NOT_ALLOWED,
        info: {
          name: toolName,
          code: CODE_NOT_ALLOWED,
          reason: `tool "${toolName}" is not in the xiaocong-guard allow list`,
        },
      }
    }

    if (!webPolicy && !fsSandbox) return undefined

    let args = {}
    try {
      if (exec && typeof exec.arguments === 'object' && exec.arguments !== null) args = exec.arguments
    } catch {
      args = {}
    }

    if (webPolicy && webTools && webTools.has(toolName)) {
      if (webPolicy.ssrfBlock !== false) {
        const isSearchTool = toolName === 'web_search' || (args.url === undefined && (args.queries !== undefined || args.query !== undefined))
        const ssrfRes = isSearchTool
          ? checkSearchQueriesSsrf(args.queries ?? args.query)
          : checkUrlSsrf(args.url)
        if (!ssrfRes.allowed) {
          if (logDenied) log(`DENY ${toolName} [${ssrfRes.code}] —— ${ssrfRes.reason}`)
          return {
            reason: ssrfRes.reason,
            info: { name: toolName, code: ssrfRes.code, reason: ssrfRes.reason },
          }
        }
      }

      if (rateLimiter) {
        const rateRes = rateLimiter.checkAndConsume()
        if (!rateRes.allowed) {
          if (logDenied) log(`DENY ${toolName} [${rateRes.code}] —— ${rateRes.reason}`)
          return {
            reason: rateRes.reason,
            info: { name: toolName, code: rateRes.code, reason: rateRes.reason },
          }
        }
      }
    }

    if (fsSandbox && fsTools && fsTools.has(toolName)) {
      const targetPath = args.file_path ?? args.path
      if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
        const reason = '缺少文件路径，已拒绝访问'
        if (logDenied) log(`DENY ${toolName} [FS_SANDBOX_DENIED] —— ${reason}`)
        return {
          reason,
          info: { name: toolName, code: 'FS_SANDBOX_DENIED', reason },
        }
      }

      const fsRes = checkFsSandbox(targetPath, {
        allowedRoots: fsSandbox.allowedRoots,
        baseDir: opts.baseDir,
        realpathSync: opts.realpathSync,
      })
      if (!fsRes.allowed) {
        if (logDenied) log(`DENY ${toolName} [${fsRes.code}] —— ${fsRes.reason}`)
        return {
          reason: fsRes.reason,
          info: { name: toolName, code: fsRes.code, reason: fsRes.reason },
        }
      }
    }

    return undefined
  }
}

/**
 * 兜底：ctx.tools 没有 guard() 时的老版本退化路径 ——
 * 接管 `tools.register`，给非白名单工具的 execute 外面包一层结构化拒绝。
 *
 * 局限（写在 README 里）：只能管住"本插件加载之后"注册的工具，且工具名仍会出现在
 * schema 里。所以它只是最后一层，正常版本应该走 guard()。
 */
export function installRegisterFallback(tools, matcher, logDenied) {
  const original = tools.register
  if (typeof original !== 'function') return undefined

  const patched = function patchedRegister(definition, options) {
    try {
      const toolName = definition && typeof definition === 'object' ? definition.name : undefined
      const hasExecute = definition && typeof definition.execute === 'function'
      if (typeof toolName === 'string' && toolName.length > 0 && hasExecute && !matcher(toolName)) {
        if (logDenied) log(`DENY(register-fallback) ${toolName} —— ${MSG_NOT_ALLOWED}`)
        const guarded = Object.assign({}, definition, {
          execute: async () => ({ ...STRUCTURED_DENIAL, tool: toolName }),
        })
        return original.call(this, guarded, options)
      }
    } catch {
      /* 包装失败就原样注册，绝不因为守卫自己出错而挡住建工具 */
    }
    return original.call(this, definition, options)
  }

  try {
    tools.register = patched
  } catch {
    return undefined
  }
  if (tools.register !== patched) return undefined

  return () => {
    try {
      if (tools.register === patched) delete tools.register
    } catch {
      /* 恢复失败：保留原状比抛错好，调用方会记日志 */
    }
  }
}

// ── 插件入口 ------------------------------------------------------------------

/**
 * 装插件。任何异常都在内部消化成日志：apply 本身绝不抛错。
 *
 * @param {object} ctx  - DSH 插件上下文（agent 作用域时 restrict 才可用）。
 * @param {object} config - 见 normalizeConfig。
 */
export function apply(ctx, config) {
  const cfg = normalizeConfig(config)

  try {
    if (ctx === null || typeof ctx !== 'object') {
      warn('no_ctx: 没有拿到 ctx，工具隔离未生效（不抛错）')
      return
    }
    const tools = ctx.tools
    if (tools === null || typeof tools !== 'object') {
      warn('no_tools: ctx.tools 不存在（inject 未满足？），工具隔离未生效（不抛错）')
      return
    }

    const wantsRestrict = cfg.mode === 'restrict' || cfg.mode === 'both'
    const wantsGuard = cfg.mode === 'guard' || cfg.mode === 'both'

    // 1) allow 运行时探测（先探测，后 restrict —— 顺序不能反，否则探到的是自己遮完的结果）
    const scopeKey = detectScopeKey(ctx)
    const probe = probeAllow(tools, scopeKey, cfg.allow)

    // 2) 唯一那行 allow 日志：实际生效 N/M + 丢弃 + 未证实 + 前缀 + 探测源
    const effectiveText = probe.effective.length > 0 ? probe.effective.join(',') : '(空)'
    const segments = [`allow(实际生效 ${probe.effective.length}/${cfg.allow.length})= ${effectiveText}`]
    if (probe.dropped.length > 0) segments.push(`丢弃(不存在)= ${probe.dropped.join(',')}`)
    if (probe.unproven.length > 0) segments.push(`未证实(保留)= ${probe.unproven.join(',')}`)
    if (probe.prefixes.length > 0) segments.push(`前缀= ${probe.prefixes.join(',')}`)
    segments.push(`探测源= ${probe.source}`)
    log(segments.join(' | '))
    for (const note of probe.notes) warn(note)
    if (probe.dropped.length > 0) {
      warn(`allow 里有 ${probe.dropped.length} 个名字在本会话的工具清单里不存在（已丢弃，不影响其余工具）：${probe.dropped.join(',')}`)
    }

    // 注意：前缀规则不参与存在性探测，但必须一起进 matcher —— 否则 `x_*` 会被静默丢掉
    // 2026-11-29 实测坑：core 插件在守卫之后才注册 memory_subject，探测时它还不存在 →
    // 被当成"不存在"丢弃 → 她连自己的记忆工具都用不了。所以：探测缺的名字**保留执行权**
    // （guard 放行），只是不进 restrict 的 allow（restrict 传未知名会整批抛错）。
    const lateRegistered = probe.dropped.length > 0 ? probe.dropped : []
    if (lateRegistered.length > 0) {
      warn(`探测缺失但保留执行权（可能在守卫之后注册，或名字写错）：${lateRegistered.join(',')}`)
    }
    const allow = compileAllow([...probe.effective, ...probe.prefixes, ...lateRegistered])
    const denySet = new Set(cfg.denyExtras)
    const matcher = (toolName) => isAllowedName(toolName, allow, denySet)

    const disposers = []
    const disposeAll = () => {
      while (disposers.length > 0) {
        const dispose = disposers.pop()
        try {
          if (typeof dispose === 'function') dispose()
        } catch (error) {
          warn('dispose_failed: ' + errText(error))
        }
      }
    }

    // 2.5) 延迟重探（2026-11-29 实测坑）：有的插件（如 xiaocong-core 的 memory_subject）
    // 在 preset 挂载**之后**才注册工具，首次探测看不到它 → 被 restrict 遮住，模型根本调不到。
    // 做法：2 秒后再探一次；如果发现更多名字，就卸掉旧掩码、按新名单重下一次。
    if (wantsRestrict && typeof tools.restrict === 'function' && scopeKey !== undefined) {
      let cancelledByDispose = false
      const timer = setTimeout(() => {
        try {
          if (cancelledByDispose) return
          const p2 = probeAllow(tools, scopeKey, cfg.allow)
          if (p2.effective.length <= probe.effective.length) return
          const added = p2.effective.filter((n) => !probe.effective.includes(n))
          // 卸掉旧掩码
          while (disposers.length > 0) {
            const dispose = disposers.pop()
            if (typeof dispose === 'function') dispose()
          }
          const again = tryRestrict(tools, p2.effective, cfg.denyExtras)
          if (again.ok) {
            disposers.push(again.dispose)
            log(`restrict 重下（延迟探测补到：${added.join(',') || '(无)'}）→ 保留：${again.allow.join(',')}`)
            for (const n of added) allow.exact.add(n)
          } else {
            warn('restrict 延迟重下失败（保持旧行为）：' + String(again.message || again.reason || ''))
          }
        } catch (error) {
          warn('restrict 延迟重探异常（忽略）：' + errText(error))
        }
      }, 2000)
      if (typeof timer.unref === 'function') timer.unref()
      disposers.push(() => {
        cancelledByDispose = true
        clearTimeout(timer)
      })
    }

    // 3) restrict 层：注册期隐藏（模型看不见）
    let restrictState = 'skipped'
    let scopeIsGlobal = scopeKey === undefined ? undefined : false
    if (wantsRestrict) {
      if (typeof tools.restrict !== 'function') {
        restrictState = 'unavailable'
        warn('restrict_unavailable: 本 DSH 的 ctx.tools 没有 restrict()，跳过注册期隐藏（靠 guard 兜底）')
      } else {
        const result = tryRestrict(tools, probe.effective, cfg.denyExtras)
        if (result.ok) {
          disposers.push(result.dispose)
          restrictState = 'ok'
          scopeIsGlobal = false
          const keptText = result.allow.length > 0 ? result.allow.join(',') : '(无 → 隐藏全部继承的全局工具)'
          log(`restrict=on（保留全局工具：${keptText}）`)
          if (result.retried) {
            warn(`restrict 首次调用被拒（名单里有作用域内注册/未知名字），已按 known 列表求交集重试；被剔除：${(result.dropped || []).join(',') || '(无)'}`)
          }
        } else if (result.reason === 'no_scope') {
          restrictState = 'no_scope'
          scopeIsGlobal = true
          warn(
            'NO_AGENT_SCOPE: 当前 ctx 没有 agent 作用域（restrict 报 "requires a scoped context"）。' +
              '注册期隐藏不可用 —— 请把本插件挂进**她的 agent/preset 组合**，不要在 profile/部署层挂。',
          )
        } else {
          restrictState = 'failed'
          warn('restrict_failed: ' + result.message + '（已放弃注册期隐藏，靠 guard）')
        }
      }
    }

    // 4) guard 层：执行期拒绝（真正的边界）
    let guardState = 'skipped'
    if (wantsGuard) {
      const policyOptions = {}
      if (cfg.webPolicy) policyOptions.webPolicy = cfg.webPolicy
      if (cfg.fsSandbox) policyOptions.fsSandbox = cfg.fsSandbox
      const guard = makeGuard(allow, denySet, cfg.logDenied, policyOptions)
      if (typeof tools.guard === 'function') {
        if (scopeIsGlobal === true && cfg.scopeGuard !== 'any') {
          guardState = 'skipped_global_scope'
          warn(
            'guard_skipped_no_agent_scope: 当前 ctx 不是 agent 作用域，部署级 guard 会拒绝**所有** agent 的工具调用，' +
              '所以默认不装。把本插件挂进她的 agent/preset 组合（推荐），或显式配 scopeGuard: "any" 并承担"整部署生效"的后果。',
          )
        } else {
          const disposer = tools.guard(guard)
          if (typeof disposer === 'function') disposers.push(disposer)
          guardState = 'ok'
          log('guard=on（执行期拒绝非白名单工具，拒绝码 ' + CODE_NOT_ALLOWED + '）')
        }
      } else {
        const restore = installRegisterFallback(tools, matcher, cfg.logDenied)
        if (typeof restore === 'function') {
          disposers.push(restore)
          guardState = 'register_fallback'
          warn(
            'guard_unavailable: 本 DSH 的 ctx.tools 没有 guard()，退化到 tools.register 包装兜底' +
              '（只管本插件加载之后注册的工具，且工具名仍会出现在 schema 里）',
          )
        } else {
          guardState = 'unavailable'
          warn('guard_unavailable: 没有 guard()，也无法接管 tools.register —— 本插件本次**没有执行期防护**')
        }
      }
    }

    // 5) 收尾一行汇总 + 挂卸载清理
    const scopeText = scopeKey === undefined ? '(未探测到 agent 作用域)' : 'agent'
    log(`mode=${cfg.mode} restrict=${restrictState} guard=${guardState} scope=${scopeText} 可见性=先隐藏后兜底`)
    if (probe.effective.length === 0) {
      warn('allow 为空或全部无效：按 fail-closed 处理，任何工具调用都会被拒绝。')
    }

    try {
      if (typeof ctx.effect === 'function') ctx.effect(() => disposeAll, 'xiaocong-guard')
      else warn('effect_unavailable: ctx.effect 不可用，卸载时不会自动恢复（不影响本次防护）')
    } catch (error) {
      warn('effect_failed: ' + errText(error) + '（防护已生效，但卸载时不会自动恢复）')
    }
  } catch (error) {
    // 兜底：插件本身永远不因为守卫出错而把会话带崩
    warn('apply_failed: ' + errText(error) + '（本插件本次未生效，不抛错）')
  }
}
