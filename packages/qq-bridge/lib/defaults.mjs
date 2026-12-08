import { DEFAULT_DEBOUNCE } from './debounce.mjs'
import { DEFAULT_TOPIC_DECAY } from './topic.mjs'
import { BURST_DEFAULTS } from './burst.mjs'
import { GROUP_VIBE_DEFAULTS } from './group-vibe.mjs'
import { RELATION_MAX_ENTRIES } from './relation-store.mjs'
import { DEFAULT_INTEREST_TOPIC } from './interest-match.mjs'
import { BEHAVIOR_SPEC, EXPRESSION_BASELINE } from './prompt-text.mjs'
import { PROACTIVE_DEFAULTS } from './proactive-config.mjs'

export const DEFAULT_CONFIG = {
  // OneBot 11 反向 WS 地址（LLBot / go-cqhttp 那一侧）
  onebotWsUrl: 'ws://127.0.0.1:3001',
  onebotAccessToken: '',
  // 她是哪个号；主人白名单；她叫什么（唤醒用的整词别名）
  selfId: '',
  ownerUins: [],
  botNames: [],
  nameStopWords: undefined, // undefined → wakeup.mjs 内置停用词
  // DSH Web API（typert RPC 信封）
  dshBaseUrl: 'http://127.0.0.1:3080',
  agentPreset: '', // 可配：投到 session/create 的 agentPreset
  dshCwd: '', // 空 → process.cwd()
  dshTimeoutMs: 120_000, // 一整轮的上限
  dshPollMs: 700, // 轮询 session/page 的间隔
  dshRpcTimeoutMs: 30_000, // 单次 RPC 的上限
  dshCookie: '', // 特殊部署：直接给 cookie；空 → 从 DSH 凭证文件签
  // 发言闸
  quietMarker: '[SILENT]',
  // 发言人配额：按会话分桶（群/私聊各算一份）；主人默认豁免每小时配额，只受每分钟硬顶
  // task-14 §D：perMinute 3 → 6（甲方实测 18 条 quota:perMinute 全静默）；
  //            挡下来的不再直接丢，挂队列 queueMs 后补发一次（每会话 ≤ queueMax，全局 ≤ globalQueueMax）。
  rateLimit: {
    perMinute: 6,
    perHour: 20,
    ownerPerMinute: 4,
    ownerUnlimited: true,
    queueMs: 60_000, // 待回窗口：≤60s 后重走一次发言闸
    queueMax: 3, // 每会话最多几条待回
    globalQueueMax: 20, // 全局最多几条待回
    // task-15 §2 多问一答：一次补发**合并上限**（超出的继续留在队列，下一轮再发）
    mergeMaxItems: 4, // 单次最多合并几条（设计稿：4 条）
    mergeMaxChars: 400, // 单次合并正文最多多少字（设计稿：400 字）
  },
  maxReplyChars: 1800,
  // 快车道（甲方 2026-11-28 口径：同一人 2 次/5 分钟；单群 5 次/小时；升级窗口 5 分钟）
  fastLane: {
    enabled: true,
    maxRestChars: 6,
    perPersonWindowMin: 5,
    perPersonWindowCap: 2,
    perGroupHourCap: 5,
    escalateWindowMin: 5,
    blockPolicy: 'silent', // 被配额挡住时：'silent' 直接不说（默认）| 'llm' 改走 LLM
    seedMode: 'stable', // 'stable' 同一人恒定短语 | 'rotate' 按递增计数+分钟桶滚动
  },
  // 会话专注窗口（task-9）：被叫住之后几句免 @，可以连续聊。
  // 状态机在 lib/focus.mjs（已单测 35 条，**不要改**）：这里只放桥侧配置。
  focus: {
    enabled: true,
    maxConcurrent: 2, // 同一会话最多几个活跃窗口（第 3 个按关系优先级抢）
    warnTtlMin: 1, // TTL 剩余多少分钟时给 ttl_expiring（供收尾）
    nightFactor: 0.5, // 深夜（23:00-07:00）TTL 折减系数
    closeLine: '我先去忙会儿，回头再聊。', // 收尾句（不占线程额度，占发言门配额）
    // 覆盖状态机的档位额度表；主人 Infinity 由状态机内部处理，这里不列
    quotaByTier: { close: 20, friend: 12, group: 8, none: 3 },
    // 接话门（task-10）：窗口内免 @ ≠ 每条都进 LLM。不相关的只旁听，但 touch 续期、不关窗。
    relevanceGate: true, // false → 关掉相关性闸，窗口内免 @ 的消息全部进 LLM（回到 task-9 行为）
    minOverlap: 2, // 与最近 lookback 轮窗口主人的话至少要重叠几个词
    lookback: 3, // 往回看窗口主人最近几轮发言
    // 以下三项任务书没列，是桥侧运维/测试需要（都可配）
    tickIntervalMs: 20_000, // 定时回收间隔（任务书：20 秒）
    suspendRecoverMin: 10, // 主人打断挂起后多久内可恢复
    resumeRecoverMin: 10, // 被抢（superseded）后多久内可恢复
  },
  // 引用解析 + 旁听上下文注入（task-13）：修线上那类「牛头不对马嘴」。
  //   · 引用：消息带 OneBot `reply` 段时，从**桥内消息缓存**取被引用那条的正文注入 prompt
  //     —— 不调 `get_msg`（多一次网络往返、还可能失败）；缓存没命中就老实标"内容不可见"。
  //   · 旁听上下文：唤醒走 LLM 时，把同会话最近 K 条一起投给模型，让她知道群里刚才在聊什么。
  //     （快车道不注入：本地短语不需要上下文。）
  // task-14 §E：contextTurns 10 → 5（背景太多她会拿背景当话题；5 条足够接话）。
  contextInjection: { enabled: true, contextTurns: 5, contextMaxChars: 800 },
  quoteInjection: { enabled: true, maxQuoteChars: 200 },
  // 话题衰减（task-15 §1，借鉴 astrbot_plugin_chat_decay）：治"窗口内话痨全回 + 窗口外不叫不理"。
  //   enabled:false → 完全回到 task-10/14 行为（接话门 relevance 重新接管）。
  //   概率全部可注入（rng，测试用）；状态全内存、按会话隔离、stop() 清空。
  topicDecay: { ...DEFAULT_TOPIC_DECAY },
  // 阶段 2：动态兴趣提权（纯本地 0 成本匹配 + 冷却 + 灰度群白名单）
  interestTopic: { ...DEFAULT_INTEREST_TOPIC, groups: [] },
  // 表达基线（task-15 §3）：enabled:false 时整段不注入；text 可整段替换（会自动补 `[表达]` 前缀）
  expressionStyle: { enabled: true, text: EXPRESSION_BASELINE },
  // 固定行为规范段（task-16 §B）：静态、全局、每轮都进 prompt（≤900 字）。
  //   text 非空 → 整段替换内置 BEHAVIOR_SPEC（甲方改字不用改代码）；enabled:false → 不注入。
  behaviorSpec: { enabled: true, text: '' },
  // 分条发送（task-16 §A）：一段回复切成 1–2 条「意群」，条间随机 800–1500ms 像人打字。
  //   enabled:false → 行为等同改造前（整段一条，零延迟）。
  burst: { ...BURST_DEFAULTS },
  // 每群氛围（task-15 §4）：{ "3000000001": "这是熟人小群，说话随意点" }，命中才追加到 prompt 末尾
  // task-18 §1：手动配置优先；没配的群改由 `groupVibe` **自动观察生成**（见下）
  groupPrompts: {},
  // 群氛围自动学习（task-18 §1）：观察群里的说话方式 → 一段 ≤120 字的 `[群氛围] …`。
  //   样本 < minSamples 不生成；每 rebuildEveryMsgs 条或 rebuildEveryMs 重算一次；
  //   画像落盘 dataDir/group-vibe.json（重启不丢）。
  groupVibe: { ...GROUP_VIBE_DEFAULTS },
  // 画像文件路径（空 → dataDir/group-vibe.json）
  groupVibePath: '',
  // 经历层（task-18 §2）：每轮 LLM 回合往 memory.db 的 episodes 表写 2 行（用户那条 + 她回的那条）。
  //   enabled:false → 完全不碰库；库打不开 / 表不存在 → 自动禁用 + 告警一次，**绝不影响回复**。
  episodes: { enabled: true, maxTextChars: 500 },
  // 自动提炼（task-19）：从 episodes 按确定性规则提炼 memories，**不需要用户说"记住"**。
  //   触发：未提炼 ≥ everyN，或（距上次 ≥ everyMs 且未提炼 ≥ minNew）；每轮写完 episode 后 + 5 分钟定时器各查一次。
  //   enabled:false → 完全不跑（连 episodes 都不读）。
  autoDistill: { enabled: true, everyN: 20, everyMs: 1_800_000, minNew: 5, maxPerRun: 10 },
  // 关系档案（task-20）：关系分是状态量（会涨/会跌/会冷落变淡），档位只是它的读数。
  //   enabled:false → 完全回到 task-9 的 `tier:'auto'`（只认 owner/group）与 owner/群友短语。
  //   档案落盘 dataDir/relations.json（filePath 可覆盖）；最多 500 条，超出丢最久未见。
  //   followUpMin：她说完话之后多久内对方再开口才算"追问/回应"（+up），默认 10 分钟。
  relations: {
    enabled: true,
    maxEntries: RELATION_MAX_ENTRIES,
    filePath: '',
    followUpMin: 10,
  },
  // 情绪读数（task-20）：每轮读一次 mood（0..1 或 calm/low/bad/bottom 或中文档名）。
  //   配置了 lifeUrl 时以 Xiaocong-Life（3090）为唯一权威源；statePath 仅在未配置 lifeUrl 时用于兼容旧单测。
  //   读不到 → 静默回落 calm（只告警一次）。enabled:false → 恒 calm（等于没接情绪）。
  mood: {
    enabled: true,
    /** 仅在未配置 lifeUrl 时用于兼容旧单测；配置了 lifeUrl 时绝不读取此文件 */
    statePath: 'C:\\xiaocong\\state\\state.json',
    lifeUrl: '',
    sidechannel: undefined,
  },
  // memoryWrite 模块位置（生产是 xiaocong-core 的 CJS 模块；测试/换部署用配置覆盖）
  memoryModulePath: 'C:\\xiaocong\\plugins\\xiaocong-core\\core\\memory.js',
  // 水位文件位置（空 → dataDir/distill-state.json）
  distillStatePath: '',
  // memory.db 位置（跨目录，所以用配置而不是从 $DSH_HOME 推）
  memoryDbPath: 'C:\\xiaocong\\memory\\memory.db',
  // 正向群白名单：null 表示不限制（兼容既有测试）；传数组则只允许白名单群发言与主动开话题
  allowGroups: null,
  // 连发合批防抖：默认 enabled=false 兼容既有同步测试
  debounce: { ...DEFAULT_DEBOUNCE },
  // task-21 §A：只读旁观（按群）——"进新群先看着，不发言"的过渡开关。
  //   命中这些群的**每一条**消息：照常写 episodes / 学群氛围 / 更新关系分 / 进旁听缓冲，
  //   但**不调 DSH、不发言**（即使被 @ 也不回）；decisions 记 verdict='observed'。
  //   配置改动需重启生效（不做热更新）；`qq_bridge_status.observe_groups` 可见。
  observeGroups: [],
  // task-21 §B：主动开话题——群里长时间没人说话时，她自己起一句。
  //   触发要**同时**满足：静默 ≥ silenceMin、24h 消息 ≥ minRecentMsgs（不是死群）、
  //   当天主动 < dailyCap、不在 quietHours、不在 observeGroups。
  //   结果照常过 [行为] 规范 + 出口清洗 + 发言闸；每群每天计数落盘 proactive.json。
  proactive: { ...PROACTIVE_DEFAULTS },
  // 主动开话题计数文件（空 → dataDir/proactive.json）
  proactivePath: '',
  // 消息缓存容量（§A：引用解析与上下文的数据源，FIFO）
  messageCacheMax: 500,
  // 其它（E11 原样保留的可调项）
  bufferSize: 1000,
  dedupeWindowMs: 600_000,
  ownerTools: ['*'],
  strangerTools: [],
  strangerDeniedTools: undefined,
  botMessageIndexMax: 500,
  // 落盘位置：空 → $DSH_HOME/xiaocong-bridge（或 ~/.dsh/xiaocong-bridge）
  dataDir: '',
  sessionMapPath: '',
  auditPath: '',
  decisionsPath: '',
  // 独立热加载配置（runtime-config.json，默认每 5s 轮询，支持主人私聊指令热改）
  runtimeConfig: { enabled: true, pollIntervalMs: 5000, path: '' },
  // 连不上 OneBot 时后台重连间隔（task-7 要求 5s）
  reconnectIntervalMs: 5000,
}

