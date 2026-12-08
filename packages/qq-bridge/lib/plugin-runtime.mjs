// 插件运行时：工具注册 / 起桥 / apply 入口（重构阶段 2：由 index.js 机械搬出，逻辑一字未改）
import path from 'node:path'
import { SessionMap } from './session-map.mjs'
import { JsonlSink } from './audit.mjs'
import { OneBotWs } from './onebot.mjs'
import { DshTurnClient } from './dsh-turn.mjs'
import { EXPRESSION_BASELINE_SLIM } from './prompt-text.mjs'

export function createPluginRuntime({ createBridge, resolveConfig, toOneBotId, textSegments, TAG }) {
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/* ------------------------------------------------------------------ 工具 */

const TOOL_OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [
    { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) },
  ],
}

function statusTool(handle) {
  return {
    name: 'qq_bridge_status',
    description:
      '只读查看 QQ 桥状态：OneBot 连接与否、各类计数、旁听缓冲、发言配额、快车道状态、最近错误。不连接、不发送、不改任何东西。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: TOOL_OUTPUT,
    async execute() {
      return handle.status()
    },
  }
}

function sayTool(handle) {
  return {
    name: 'qq_say',
    description:
      '【运维测试用，不是她的日常工具】往指定 QQ 群发一段纯文本（走 OneBot send_group_msg，消息体是段数组）。只用于验证桥连通/发言链路；日常对话由桥自己收消息后发言，不要用它代替她说话。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['group_id', 'text'],
      properties: {
        group_id: { type: ['string', 'number'], description: '目标 QQ 群号。' },
        text: { type: 'string', description: '要发送的纯文本（不要带 CQ 码）。' },
      },
    },
    output: TOOL_OUTPUT,
    async execute(args) {
      return handle.say(args ?? {})
    },
  }
}

/** 独处主动私聊主人：只放行在 preset-life-autonomy，绝不进群聊预设。 */
function dmOwnerTool(handle) {
  return {
    name: 'qq_dm_owner',
    description:
      '独处时想找主人（主人）聊两句、分享刚看到的东西时，直接给他发 QQ 私聊。想分几条发就用换行分开（一行一条）。只能发给主人；不想找人聊就不用，不要为了打卡而发。有防刷屏冷却，被拒绝时会返回 reason（稍后再说即可）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: { type: 'string', description: '要发给他的话（纯文本，换行 = 分条）。' },
        reason: { type: 'string', description: '可选：为什么想找他（仅记录，不会发出去）。' },
      },
    },
    output: TOOL_OUTPUT,
    async execute(args) {
      if (typeof handle?.bridge?.dmOwner !== 'function') {
        return { ok: false, reason: 'bridge_not_ready' }
      }
      return handle.bridge.dmOwner(args ?? {})
    },
  }
}

/* ------------------------------------------------------------------ 启动 */

/**
 * 起桥（同步返回句柄，连接在后台进行 —— 不阻塞 DSH 启动、不抛错）。
 * 连不上 OneBot：记日志 + 每 reconnectIntervalMs 重试；连上后由 OneBotWs 自己
 * 负责断线重连（同一间隔）。
 */
function startBridge(config, { log, warn } = {}) {
  const say = typeof log === 'function' ? log : () => {}
  const sayWarn = typeof warn === 'function' ? warn : say

  const state = {
    stopped: false,
    connectAttempts: 0,
    lastError: '',
    errors: [],
  }

  const recordError = (message) => {
    state.lastError = String(message)
    state.errors.push({ at: new Date().toISOString(), message: String(message) })
    while (state.errors.length > 10) state.errors.shift()
  }

  const transport = new OneBotWs({
    url: config.onebotWsUrl,
    accessToken: config.onebotAccessToken,
    reconnectBaseMs: config.reconnectIntervalMs,
    reconnectMaxMs: config.reconnectIntervalMs,
    logger: (...args) => {
      const line = args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ')
      if (/失败|关闭|错误|error/i.test(line)) recordError(line)
      say(line)
    },
  })

  const sessionMap = new SessionMap({ filePath: config.sessionMapPath, logger: say })
  sessionMap.init().catch((error) => sayWarn(`会话映射加载失败: ${error?.message ?? error}`))

  const dsh = new DshTurnClient({
    baseUrl: config.dshBaseUrl,
    cwd: config.dshCwd || process.cwd(),
    timeoutMs: config.dshTimeoutMs,
    rpcTimeoutMs: config.dshRpcTimeoutMs,
    pollMs: config.dshPollMs,
    agentPreset: config.agentPreset || undefined,
    mapPath: path.join(config.dataDir, 'dsh-sessions.json'),
    cookie: config.dshCookie || null,
    logger: say,
  })

  const audit = new JsonlSink(config.auditPath, { logger: say })
  const decisions = new JsonlSink(config.decisionsPath, { logger: say })

  const bridge = createBridge({
    config,
    transport,
    dsh,
    sessionMap,
    audit,
    decisions,
    logger: say,
    onError: recordError,
  })

  // 定时回收：到期 / 挂起超时的窗口由 focus.tick 关掉（日志 + 计数在 bridge.focusTick 里）。
  // unref：这个 interval 不该拖住进程退出（测试/DSH 退出都要能干净收尾）。
  let focusTicker = null
  if (config.focus?.enabled) {
    focusTicker = setInterval(() => {
      try {
        bridge.focusTick()
      } catch (error) {
        recordError(`focus.tick 定时任务失败: ${error?.message ?? error}`)
      }
    }, config.focus.tickIntervalMs)
    if (typeof focusTicker.unref === 'function') focusTicker.unref()
    say(`专注窗口已启用（tick=${config.focus.tickIntervalMs}ms, maxConcurrent=${config.focus.maxConcurrent}, relevanceGate=${config.focus.relevanceGate ? 'on' : 'off'}）`)
  }

  transport.onEvent((payload) => {
    bridge.handleEvent(payload).catch((error) => {
      const message = `handleEvent 异常: ${error?.stack ?? error?.message ?? error}`
      recordError(message)
      sayWarn(message)
    })
  })

  // 后台连接循环：首次连不上不算失败，每 interval 重试一次。
  const connectLoop = async () => {
    // 让 apply 先返回，再开始连（不阻塞 DSH 启动）
    await delay(0)
    while (!state.stopped) {
      state.connectAttempts += 1
      try {
        await transport.connect()
        state.lastError = ''
        say(`已连接 OneBot（${config.onebotWsUrl}）`)
        return
      } catch (error) {
        const message = `OneBot 连接失败（${config.onebotWsUrl}）: ${error?.message ?? error}`
        recordError(message)
        sayWarn(`${message}；${config.reconnectIntervalMs}ms 后重试`)
        if (state.stopped) return
        await delay(config.reconnectIntervalMs)
      }
    }
  }
  connectLoop().catch((error) => {
    const message = `连接循环异常退出: ${error?.message ?? error}`
    recordError(message)
    sayWarn(message)
  })

  /** 清理：关 WS、停重连、把 JSONL / 会话映射刷完（返回 Promise，供测试等待）。 */
  function stop() {
    if (state.stopped) return Promise.resolve()
    state.stopped = true
    if (focusTicker) {
      clearInterval(focusTicker)
      focusTicker = null
    }
    // task-14：待回定时器一起清掉（stop 之后不许再补发）
    try {
      bridge.flushMessageCache?.()
      bridge.stop?.()
    } catch (error) {
      sayWarn(`清理待回定时器失败: ${error?.message ?? error}`)
    }
    try {
      transport.close()
    } catch (error) {
      sayWarn(`关闭 OneBot 连接失败: ${error?.message ?? error}`)
    }
    say('已停止（OneBot 连接已关闭）')
    return Promise.allSettled([
      audit.flush(),
      decisions.flush(),
      typeof sessionMap.flush === 'function' ? sessionMap.flush() : Promise.resolve(),
    ]).then(() => undefined)
  }

  function status() {
    // task-20：情绪只读一次文件（别为了一段状态读三遍盘）
    const moodSnapshot = bridge.readMood?.() ?? { band: 'calm', e: 1, m: 0 }
    return {
      ok: true,
      connected: transport.connected,
      onebot_ws_url: config.onebotWsUrl,
      self_id: config.selfId,
      dsh_base_url: config.dshBaseUrl,
      agent_preset: config.agentPreset || null,
      data_dir: config.dataDir,
      stats: { ...bridge.stats },
      buffer: {
        sessions: bridge.buffer.keys().length,
        total: bridge.buffer.total(),
        keys: bridge.buffer.keys(),
      },
      quota: bridge.quota.status(),
      sessions: sessionMap.all().length,
      fast_lane: bridge.fastLane.stats(),
      focus: bridge.focusStats(),
      // task-13：引用解析 + 旁听上下文是否生效、注入了几次、缓存多大
      injection: {
        context: {
          enabled: bridge.contextConfig?.enabled ?? null,
          turns: bridge.contextConfig?.contextTurns ?? null,
          max_chars: bridge.contextConfig?.contextMaxChars ?? null,
          injected: bridge.stats.contextInjected ?? 0,
        },
        quote: {
          enabled: bridge.quoteConfig?.enabled ?? null,
          max_quote_chars: bridge.quoteConfig?.maxQuoteChars ?? null,
          resolved: bridge.stats.quoteResolved ?? 0,
          unresolved: bridge.stats.quoteUnresolved ?? 0,
        },
        message_cache: { size: bridge.messageCache?.size ?? 0, max: bridge.messageCache?.max ?? 0 },
        sanitized: bridge.stats.injectionSanitized ?? 0,
      },
      // task-14：超配额待回队列 + 出口清洗计数
      quota_retry: {
        ...(bridge.retryQueue?.stats?.() ?? { pending: 0, sessions: 0 }),
        queued: bridge.stats.quotaQueued ?? 0,
        retried: bridge.stats.quotaRetried ?? 0,
        dropped: bridge.stats.quotaDropped ?? 0,
      },
      scrub: {
        sentences: bridge.stats.scrubbedSentences ?? 0,
        turns: bridge.stats.scrubbedTurns ?? 0,
      },
      // task-15：话题衰减（概率表 + 各档命中分布 + 当前活着的会话数）
      topic: {
        ...(bridge.topicStats?.() ?? { enabled: false }),
        continued: bridge.stats.topicContinued ?? 0,
        decayed: bridge.stats.topicDecayed ?? 0,
        cooldown_listened: bridge.stats.topicCooldownListened ?? 0,
        cold_start_hit: bridge.stats.coldStartHit ?? 0,
        cold_start_miss: bridge.stats.coldStartMiss ?? 0,
      },
      // 阶段 2：动态兴趣提权
      interest_topic: {
        enabled: bridge.interestConfig?.enabled ?? false,
        groups: bridge.interestConfig?.groups ?? [],
        min_boost_rate: bridge.interestConfig?.minBoostRate ?? null,
        max_boost_rate: bridge.interestConfig?.maxBoostRate ?? null,
        cooldown_ms: bridge.interestConfig?.cooldownMs ?? null,
        cache_ttl_ms: bridge.interestConfig?.cacheTtlMs ?? null,
        hit: bridge.stats.interestTopicHit ?? 0,
        miss: bridge.stats.interestTopicMiss ?? 0,
        cooling: bridge.stats.interestTopicCooling ?? 0,
      },
      // task-15：表达基线 / 每群氛围
      style: {
        expression: {
          enabled: bridge.expressionConfig?.enabled ?? null,
          injected: bridge.stats.expressionInjected ?? 0,
          chars: bridge.expressionConfig?.text?.length ?? 0,
          // task-16 §B：true = 已精简成 2 行（行为规范段接管了重复条目）
          slim: bridge.expressionConfig?.text === EXPRESSION_BASELINE_SLIM,
        },
        // task-16 §B：固定行为规范段（每轮都进 prompt）
        behavior: {
          enabled: bridge.behaviorConfig?.enabled ?? null,
          injected: bridge.stats.behaviorInjected ?? 0,
          chars: bridge.behaviorConfig?.text?.length ?? 0,
          custom: bridge.behaviorConfig?.custom === true,
        },
        group_prompts: {
          configured: Object.keys(bridge.groupPrompts ?? {}).length,
          injected: bridge.stats.groupAmbienceInjected ?? 0,
          sanitized: bridge.stats.groupAmbienceSanitized ?? 0,
        },
      },
      // task-16 §A：分条发送（切分参数 + 真的切了几轮 / 发了几条 / 一共等了多久）
      burst: {
        enabled: bridge.burstConfig?.enabled ?? null,
        max_chunks: bridge.burstConfig?.maxChunks ?? null,
        max_chars_per_chunk: bridge.burstConfig?.maxCharsPerChunk ?? null,
        min_gap_ms: bridge.burstConfig?.minGapMs ?? null,
        max_gap_ms: bridge.burstConfig?.maxGapMs ?? null,
        split_turns: bridge.stats.burstTurns ?? 0,
        pieces: bridge.stats.burstPieces ?? 0,
        gap_ms: bridge.stats.burstGapMs ?? 0,
      },
      // task-18 §1：群氛围自动学习（画像/生成次数/注入次数；手动 groupPrompts 另算）
      group_vibe: {
        ...(bridge.groupVibe?.stats?.() ?? { enabled: false }),
        injected: bridge.stats.groupVibeInjected ?? 0,
      },
      // task-18 §2：经历层（写了几行、去重几次、为什么被禁用）
      episodes: bridge.episodeStore?.stats_snapshot?.() ?? { enabled: false },
      // task-19：自动提炼（开关/水位/上次结果）
      autoDistill: bridge.distiller?.state_snapshot?.() ?? { enabled: false },
      // task-20：关系档案（条数 / 各档计数 / top3）+ 本轮情绪读数
      relations: bridge.relationStore?.snapshot?.() ?? { enabled: false, count: 0, by_tier: {}, top3: [] },
      mood: {
        enabled: bridge.moodConfig?.enabled !== false,
        state_path: bridge.moodConfig?.statePath ?? null,
        band: moodSnapshot.band ?? 'calm',
        e: moodSnapshot.e ?? 1,
        m: moodSnapshot.m ?? 0,
      },
      // 正向群白名单 + 连发合批防抖
      allow_groups: bridge.allowGroups === null ? null : [...bridge.allowGroups],
      group_blocked: bridge.stats.groupBlocked ?? 0,
      debounce: bridge.debouncer?.stats?.() ?? { enabled: false },
      // task-21 §A：只读旁观名单（运维要能一眼看到"哪些群现在只听不回"）
      observe_groups: bridge.observeStats?.().groups ?? [],
      observe: bridge.observeStats?.() ?? { enabled: false, groups: [], observed: 0 },
      // task-21 §B：主动开话题（开关/判据参数/今天各群已用次数）
      proactive: bridge.proactiveStats?.() ?? { enabled: false },
      owner_outreach: bridge.ownerOutreachStats?.() ?? { enabled: false },
      // 独立热加载配置状态
      runtime_config: bridge.runtimeConfig?.snapshot?.() ?? null,
      connect_attempts: state.connectAttempts,
      last_error: state.lastError || null,
      recent_errors: state.errors.slice(-5),
    }
  }

  /** qq_say 的实现：只做一次 send_group_msg，失败返回结构化错误而不是抛。 */
  async function sayToGroup(args = {}) {
    const groupId = args.group_id
    const text = args.text
    if (groupId === undefined || groupId === null || String(groupId).trim() === '') {
      return { ok: false, error: '缺少 group_id' }
    }
    if (typeof text !== 'string' || text.trim() === '') {
      return { ok: false, error: '缺少 text' }
    }
    if (!transport.connected) {
      return { ok: false, error: 'OneBot 未连接', group_id: toOneBotId(groupId) }
    }
    try {
      const data = await transport.call('send_group_msg', {
        group_id: toOneBotId(groupId),
        message: textSegments(text),
      })
      return {
        ok: true,
        group_id: toOneBotId(groupId),
        message_id: data?.message_id ?? null,
        segments: 1,
        chars: text.length,
      }
    } catch (error) {
      const message = String(error?.message ?? error)
      recordError(`qq_say 发送失败: ${message}`)
      return { ok: false, error: message, group_id: toOneBotId(groupId) }
    }
  }

  return { bridge, transport, stop, status, say: sayToGroup }
}

/* ------------------------------------------------------------------ 插件入口 */

function registerTool(ctx, def, warn) {
  try {
    if (!ctx?.tools || typeof ctx.tools.register !== 'function') {
      warn(`ctx.tools 不可用，跳过工具 ${def.name}`)
      return false
    }
    // ctx.tools.register 返回的就是反注册 disposer；挂到 effect 上，
    // 这样插件卸载时工具也一起消失（不然热重载会撞"重复注册"）。
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => ctx.tools.register(def), `xiaocong-bridge.tool(${def.name})`)
    } else {
      ctx.tools.register(def)
    }
    return true
  } catch (error) {
    warn(`注册工具 ${def.name} 失败: ${error?.message ?? error}`)
    return false
  }
}

/**
 * DSH 插件入口。**同步返回**：连接、DSH 回合都在后台进行，apply 不 await、不抛错。
 *
 * @param {object} ctx DSH 插件上下文（用到 ctx.tools.register / ctx.effect）
 * @param {object} [config] 见 DEFAULT_CONFIG
 */
function apply(ctx, config = {}) {
  const { config: resolved, warnings } = resolveConfig(config)
  const say = (...args) => console.log(TAG + args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '))
  const warn = (...args) => console.warn(TAG + args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '))

  for (const message of warnings) warn(message)

  let handle
  try {
    handle = startBridge(resolved, { log: say, warn })
  } catch (error) {
    // 起桥失败也不能拖垮 DSH：记日志，工具仍然注册（状态里显示未连接）。
    warn(`桥启动失败: ${error?.stack ?? error?.message ?? error}`)
    handle = {
      bridge: { stats: {}, buffer: { keys: () => [], total: () => 0 }, quota: { status: () => ({}) } },
      transport: { connected: false },
      stop: () => {},
      status: () => ({ ok: false, connected: false, error: String(error?.message ?? error) }),
      say: async () => ({ ok: false, error: '桥未启动' }),
    }
  }

  // 插件卸载 / DSH 退出 → 关 WS、停重连、停专注窗口定时回收
  if (typeof ctx?.effect === 'function') {
    try {
      ctx.effect(() => () => handle.stop(), 'xiaocong-bridge.onebot-connection')
    } catch (error) {
      warn(`ctx.effect 注册失败（WS 清理可能不会自动执行）: ${error?.message ?? error}`)
    }
  } else {
    warn('ctx.effect 不可用：插件卸载时可能不会主动关 WS')
  }

  registerTool(ctx, statusTool(handle), warn)
  registerTool(ctx, sayTool(handle), warn)
  registerTool(ctx, dmOwnerTool(handle), warn)
  if (Array.isArray(handle?.bridge?.hands3a?.tools)) {
    for (const def of handle.bridge.hands3a.tools) {
      registerTool(ctx, { output: TOOL_OUTPUT, ...def }, warn)
    }
  }
  if (Array.isArray(handle?.bridge?.hands3b?.tools)) {
    for (const def of handle.bridge.hands3b.tools) {
      registerTool(ctx, { output: TOOL_OUTPUT, ...def }, warn)
    }
  }
  if (Array.isArray(handle?.bridge?.hands3d?.tools)) {
    for (const def of handle.bridge.hands3d.tools) {
      registerTool(ctx, { output: TOOL_OUTPUT, ...def }, warn)
    }
  }
  if (Array.isArray(handle?.bridge?.handsBrowser?.tools)) {
    for (const def of handle.bridge.handsBrowser.tools) {
      registerTool(ctx, { output: TOOL_OUTPUT, ...def }, warn)
    }
  }
  if (Array.isArray(handle?.bridge?.handsVoice?.tools)) {
    for (const def of handle.bridge.handsVoice.tools) {
      registerTool(ctx, { output: TOOL_OUTPUT, ...def }, warn)
    }
  }
  if (Array.isArray(handle?.bridge?.handsGroupSpeak?.tools)) {
    for (const def of handle.bridge.handsGroupSpeak.tools) {
      registerTool(ctx, { output: TOOL_OUTPUT, ...def }, warn)
    }
  }
  if (Array.isArray(handle?.bridge?.handsHistory?.tools)) {
    for (const def of handle.bridge.handsHistory.tools) {
      registerTool(ctx, { output: TOOL_OUTPUT, ...def }, warn)
    }
  }

  say(
    `registered (selfId=${resolved.selfId || '未配置'}, onebot=${resolved.onebotWsUrl}, ` +
      `dsh=${resolved.dshBaseUrl}, dataDir=${resolved.dataDir}, fastLane=${resolved.fastLane.enabled ? 'on' : 'off'}, ` +
      `focus=${resolved.focus.enabled ? 'on' : 'off'}, ` +
      `topicDecay=${resolved.topicDecay?.enabled ? `on(${(resolved.topicDecay.rates ?? []).join('/')} cold=${resolved.topicDecay.coldStartRate})` : 'off'}, ` +
      `interestTopic=${resolved.interestTopic?.enabled ? `on(groups=[${(resolved.interestTopic.groups ?? []).join(',')}],boost=${resolved.interestTopic.minBoostRate}-${resolved.interestTopic.maxBoostRate})` : 'off'}, ` +
      `expression=${resolved.expressionStyle?.enabled ? 'on' : 'off'}, ` +
      `groupPrompts=${Object.keys(resolved.groupPrompts ?? {}).length}, ` +
      `groupVibe=${resolved.groupVibe?.enabled ? `on(min=${resolved.groupVibe.minSamples})` : 'off'}, ` +
      // task-20：关系档案（真实 tier 的来源）+ 情绪状态文件
      `relations=${resolved.relations?.enabled ? `on(${resolved.relationsPath})` : 'off'}, ` +
      `mood=${resolved.mood?.enabled ? `on(${resolved.mood.statePath})` : 'off'}, ` +
      `episodes=${resolved.episodes?.enabled ? `on(${resolved.memoryDbPath})` : 'off'}, ` +
      `autoDistill=${resolved.autoDistill?.enabled ? `on(everyN=${resolved.autoDistill.everyN})` : 'off'}, ` +
      // task-21：旁观名单（只读群）+ 主动开话题 + 独立热加载配置
      `observeGroups=[${(resolved.observeGroups ?? []).join(',')}], ` +
      `proactive=${resolved.proactive?.enabled ? `on(silence=${resolved.proactive.silenceMin}min,cap=${resolved.proactive.dailyCap}/天)` : 'off'}, ` +
      `runtimeConfig=${resolved.runtimeConfig?.enabled && resolved.runtimeConfig?.path ? `on(${resolved.runtimeConfig.path})` : 'off'})`,
  )

  // 方便测试/上层做健康检查；DSH 本身不看返回值。
  return {
    status: handle.status,
    stop: handle.stop,
    say: handle.say,
    bridge: handle.bridge,
    focus: handle.bridge?.focus ?? null,
    // task-15：话题衰减状态机（测试/运维可读；read-only 快照走 status().topic）
    topic: handle.bridge?.topic ?? null,
    // task-19：自动提炼器（测试可读水位/触发它；read-only 快照走 status().autoDistill）
    autoDistill: handle.bridge?.distiller ?? null,
  }
}

  return { apply, startBridge }
}
