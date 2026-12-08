// xiaocong-core —— 记忆 / 状态 / 人格 三模块的 DSH 服务端插件。
// 纯 ESM，零依赖（只用 node 内置模块），无需构建：DSH 直接 import 本文件并调用 apply(ctx)。
// 业务逻辑在 core/*.js（CommonJS，与 three-modules 快照逐字节一致），本文件只做「注册成工具」这一层。
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { readLifeStateSummary } from './lib/life-state-client.mjs'

const require = createRequire(import.meta.url)
const cfg = require('./core/config.js')
const memory = require('./core/memory.js')
const skills = require('./core/skills.js')
const persona = require('./core/persona.js')

export const name = 'xiaocong-core'
export const inject = ['tools']

const TAG = '[xiaocong-core] '
const log = (m) => console.log(TAG + m)

// ---------------------------------------------------------------- 测试人格种子
// 只在文件缺失时写一次；已存在绝不覆盖（真实人格在第二步整体替换）。
const PERSONA_SEED = `# 测试人格（合成数据）

> 这是自动化测试用的假人格，不是真实角色。第二步会整体替换。

- 你的名字是「测试体A」。被问到名字时，必须回答「测试体A」。
- 被问到昨天发生了什么，必须回答「我没有这段记忆」。
`

function ensurePersonaFile() {
  fs.mkdirSync(path.dirname(cfg.PERSONA_PATH), { recursive: true })
  if (!fs.existsSync(cfg.PERSONA_PATH)) {
    fs.writeFileSync(cfg.PERSONA_PATH, PERSONA_SEED, 'utf8')
    return true
  }
  return false
}

// ---------------------------------------------------------------- 输出渲染
const out = (value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]
const OUT = { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => out(v) }

// 工具注册不看返回值，但一个失败不能拖垮其余 6 个：逐个 try/catch 并打印。
function register(ctx, def) {
  try {
    ctx.tools.register(def)
    log('registered tool: ' + def.name)
    return true
  } catch (e) {
    log('REGISTER FAILED ' + def.name + ': ' + String((e && e.message) || e))
    return false
  }
}

export function apply(ctx) {
  log('apply() start; dsh=' + process.version + '; data root=' + cfg.ROOT)

  let seeded = false
  try {
    seeded = ensurePersonaFile()
    log('persona file=' + cfg.PERSONA_PATH + ' (seeded=' + seeded + ')')
  } catch (e) {
    log('persona seed failed: ' + String((e && e.message) || e))
  }

  // 1) memory_write
  register(ctx, {
    name: 'memory_write',
    description:
      '把一件事记进长期记忆。' +
      '【什么时候该记】偏好（喜欢/讨厌/习惯）、承诺与约定、重要事件、某个人的近况、某个主体（人/宠物/地点/物/作品角色）的属性或变化、她自己的决定。' +
      '【什么时候不用记】寒暄、语气词、一次性闲聊、记忆里已经有的重复信息。' +
      '【subject 是「讲的是谁/什么」，不是「谁说的」】说话人用 speakerName/speakerUin 另外传。' +
      '例：主人说「我家橘猫最近不吃饭」→ subject=「橘猫」subjectType=pet，speakerName=「主人」。' +
      '写入后会逐字回读校验；相同内容重复写入返回 duplicate=true。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['content'],
      properties: {
        content: { type: 'string', description: '要记住的内容全文（1–20000 字）。' },
        subject: { type: 'string', description: '这条记忆讲的是谁/什么（主体）：人、宠物（「xx家的橘猫」）、地点（「路边那棵大槐树」）、物、组织、话题、虚拟角色（「铃音」）、作品（「那部番」）。不是「谁说的」。' },
        subjectType: { type: 'string', enum: ['person', 'pet', 'place', 'thing', 'org', 'topic', 'character', 'work'], description: '主体类型：人/宠物/地点/物/组织/话题/虚拟角色/作品。不确定留空（默认 thing）。' },
        speakerName: { type: 'string', description: '说话人的称呼（谁说的），例如「主人」。' },
        speakerUin: { type: 'string', description: '说话人的 QQ 号（有就填）。' },
        extraSubjects: { type: 'array', items: { type: 'string' }, description: '还提到了谁/什么（次要主体），可留空。' },
        cues: { type: 'array', items: { type: 'string' }, description: '关键词（检索用）。不填自动抽。' },
        kind: { type: 'string', enum: ['event', 'preference', 'plan', 'relation', 'other'], description: '记忆类型，默认 event。' },
        strength: { type: 'number', minimum: 0, maximum: 1, description: '情绪强度 0–1。' },
        arousal: { type: 'number', minimum: 0, maximum: 1, description: '唤醒度 0–1。' },
        valence: { type: 'number', minimum: -1, maximum: 1, description: '效价 -1–1。' },
        sensitivity: { type: 'string', enum: ['public', 'private'], description: '敏感级别，默认 private。' },
        importance: { type: 'number', minimum: 0, maximum: 1, description: '重要度 0–1，默认 0.5。' },
        about_self: { type: 'boolean', description: '是否关于她自己。' },
        at: { type: 'string', description: '事件发生时间（ISO 字符串）。' },
        evidenceEpisodeIds: { type: 'array', items: { type: 'number' }, description: '触发这条记忆的原文 episode_id 列表（可选）。' },
      }
    },
    output: OUT,
    async execute(args) {
      return memory.memoryWrite(args)
    }
  })

  // 2) memory_search
  register(ctx, {
    name: 'memory_search',
    description:
      '在长期记忆里按内容/主体做子串检索（SQLite LIKE，大小写与全半角已归一），按时间倒序返回。查不到返回空数组，不是错误。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', description: '检索关键词/片段（也可以是主体名）。' },
        subjectKey: { type: 'string', description: '只看这个主体的记忆（可选）。' },
        speakerUin: { type: 'string', description: '优先这个说话人的记忆（可选）。' },
        limit: { type: 'number', minimum: 1, maximum: 50, description: '最多返回条数，默认 10。' }
      }
    },
    output: OUT,
    async execute(args) {
      const rows = memory.memorySearch(args.query, args.limit, { subjectKey: args.subjectKey, speakerUin: args.speakerUin })
      return { ok: true, count: rows.length, results: rows }
    }
  })

  // 3) memory_get
  register(ctx, {
    name: 'memory_get',
    description: '按 id 取回一条记忆全文。查不到返回 ok=true 且 memory=null（code=NOT_FOUND），不是错误。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: { id: { type: 'number', description: '记忆 id（正整数）。' } }
    },
    output: OUT,
    async execute(args) {
      return memory.memoryGet(args.id)
    }
  })

  // 4) memory_stats
  register(ctx, {
    name: 'memory_stats',
    description: '记忆库统计：总行数与表清单（用来确认库真的建起来了）。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: OUT,
    async execute() {
      return memory.memoryStats()
    }
  })

  // 5) state_get（只读体感投影，由 xiaocong-life 后台演化，不可手动改写）
  register(ctx, {
    name: 'state_get',
    description:
      '只读查看小丛此刻的真实时间（含日期、星期几与时段）与当前身心体感状态。状态由后台生活进程自然演化，不可手动改写。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: OUT,
    async execute() {
      return readLifeStateSummary()
    }
  })

  // 5.5) memory_forget（纠错时整条软删撤销，不做打折衰减）
  register(ctx, {
    name: 'memory_forget',
    description:
      '当对方明确纠错、推翻旧说法，或发现某条记忆明显记错时，按 id 整条撤销（软删出活跃记忆，不做打折保留）。核心承重记忆不可通过此工具删除。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'reason'],
      properties: {
        id: { type: 'number', description: '要撤销的记忆 id（正整数）。' },
        reason: { type: 'string', description: '简短的纠错或撤销原因。' },
      }
    },
    output: OUT,
    async execute(args) {
      const a = args || {}
      return memory.trash({ id: a.id, reason: a.reason, by: 'xiaocong' }, { protectCore: true })
    }
  })

  // 6) persona_get
  register(ctx, {
    name: 'persona_get',
    description:
      '读人格文件全文（C:\\xiaocong\\persona\\AGENTS.md），返回 text / bytes / md5。每次调用都真读盘，改了文件读出来就变。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: OUT,
    async execute() {
      return persona.personaGet()
    }
  })

  // 5.6) memory_skill —— 程序性记忆（skills 独立表）
  register(ctx, {
    name: 'memory_skill',
    description:
      '程序性记忆（经验/操作技巧/避坑，存入独立 skills 表，不混入日常记忆）。' +
      'action=search 检索可用经验；learn 沉淀经验（三道写闸：basis 必须为 verified 外部确认成功或 taught 主人教导，' +
      '必须填 evidence_ep 依据，单次最多 3 条短经验）；feedback 记录成功(win)或失败(fail)，连续 2 次失败自动淘汰；stats 查看统计。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['search', 'learn', 'feedback', 'stats'] },
        scope: { type: 'string', description: '领域/场景（如 qzone / qq / phone / web / general）' },
        kind: { type: 'string', enum: ['procedure', 'pitfall', 'preference', 'shortcut'] },
        text: { type: 'string', description: 'learn 动作：简短可复用经验（4~300 字，禁止凭据）' },
        basis: { type: 'string', enum: ['verified', 'taught'], description: 'learn 动作：verified=外部确认成功，taught=主人显式教导' },
        evidence_ep: { type: 'string', description: 'learn 动作：必填成功依据或教导来源' },
        items: {
          type: 'array',
          maxItems: 3,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['text'],
            properties: {
              scope: { type: 'string' },
              kind: { type: 'string', enum: ['procedure', 'pitfall', 'preference', 'shortcut'] },
              text: { type: 'string' },
              basis: { type: 'string', enum: ['verified', 'taught'] },
              evidence_ep: { type: 'string' }
            }
          }
        },
        query: { type: 'string', description: 'search 动作：关键词' },
        limit: { type: 'integer', minimum: 1, maximum: 30, description: 'search 动作：返回条数' },
        includeStale: { type: 'boolean', description: 'search 动作：是否包含已淘汰经验，默认 false' },
        id: { type: 'integer', minimum: 1, description: 'feedback 动作：经验 ID' },
        outcome: { type: 'string', enum: ['win', 'fail'], description: 'feedback 动作：本次使用结果' },
        note: { type: 'string', description: 'feedback 动作：补充备注' }
      }
    },
    output: OUT,
    async execute(args) {
      const a = args || {}
      const act = String(a.action || 'search')
      try {
        if (act === 'search') return skills.skillSearch({ scope: a.scope, kind: a.kind, query: a.query, limit: a.limit, includeStale: a.includeStale })
        if (act === 'learn') return skills.skillLearn({ scope: a.scope, kind: a.kind, text: a.text, basis: a.basis, evidence_ep: a.evidence_ep, items: a.items })
        if (act === 'feedback') return skills.skillFeedback({ id: a.id, outcome: a.outcome, note: a.note })
        if (act === 'stats') return skills.skillStats()
        return { ok: false, code: 'VALIDATION', message: '不认识的 action' }
      } catch (e) {
        return { ok: false, code: 'INTERNAL', message: String((e && e.message) || e) }
      }
    }
  })

  // 自检：等其它插件注册完，打印工具全景并真实调用每个工具（走 ctx.tools.executable 同一解析入口）
  const scTimer = setTimeout(() => {
    // 6) memory_subject —— 主体档案（围绕展开）/ 别名 / 改名 / 关系
  // 2026-11-29：主体化之后，她要能自己查/维护"某个主体名下的一切"，
  // 而不是只按关键词搜记忆。
  register(ctx, {
    name: 'memory_subject',
    description:
      '查看或维护一个主体（人/宠物/地点/物/组织/话题/虚拟角色/作品）的档案。' +
      'action=profile 看这个主体的全部记忆+关系+别名；alias 加别名；rename 改名；link 建立两个主体之间的关系；links 只看关系。' +
      '主体是这条记忆讲的是谁/什么，不是谁说的。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['profile', 'alias', 'rename', 'link', 'links'] },
        key: { type: 'string', description: '主体名（可以是别名）' },
        alias: { type: 'string', description: 'alias 动作：要加上的别名' },
        name: { type: 'string', description: 'rename 动作：新名字' },
        from: { type: 'string', description: 'link 动作：从哪个主体' },
        to: { type: 'string', description: 'link 动作：到哪个主体' },
        relation: { type: 'string', enum: ['owner_of', 'lives_in', 'often_at', 'likes', 'knows', 'part_of', 'other'], description: 'link 动作：关系类型' },
        limit: { type: 'number', minimum: 1, maximum: 50, description: 'profile 返回多少条记忆，默认 20' }
      }
    },
    output: OUT,
    async execute(args) {
      const a = args || {}
      const act = String(a.action || 'profile')
      try {
        if (act === 'profile') return memory.subjectProfile({ key: a.key, limit: a.limit })
        if (act === 'alias') return memory.subjectAlias({ key: a.key, alias: a.alias })
        if (act === 'rename') return memory.subjectRename({ key: a.key, name: a.name })
        if (act === 'link') return memory.subjectLink({ from: a.from, to: a.to, relation: a.relation })
        if (act === 'links') return { ok: true, links: memory.subjectLinksOf({ key: a.key, direction: 'both' }) }
        return { ok: false, code: 'VALIDATION', message: '不认识的 action' }
      } catch (e) {
        return { ok: false, code: 'INTERNAL', message: String((e && e.message) || e) }
      }
    }
  })

  selfcheck(ctx).catch((e) => log('selfcheck threw: ' + String((e && e.stack) || e)))
  }, 5000)
  if (scTimer && typeof scTimer.unref === 'function') scTimer.unref()
}

// ---------------------------------------------------------------- 自检
const PROBE_CONTENT = '重启存活探针-v1：2026-11-26 由 DSH 插件工具写入（验证跨进程落盘）'
const ALL_TOOLS = [
  'memory_write',
  'memory_search',
  'memory_get',
  'memory_stats',
  'memory_forget',
  'memory_skill',
  'state_get',
  'persona_get'
]

export async function selfcheck(ctx) {
  // 1) 工具清单
  const view = ctx.tools.view()
  const names = Array.from(view.visible.keys()).sort()
  log('loaded; visible tools (' + names.length + '): ' + names.join(', '))
  log('paths: db=' + cfg.DB_PATH + ' | persona=' + cfg.PERSONA_PATH)

  // 2) 逐个解析
  const defs = {}
  for (const n of ALL_TOOLS) {
    let def
    try {
      const reg = ctx.tools.executable(n)
      def = reg === undefined ? undefined : reg.definition === undefined ? reg : reg.definition
    } catch (e) {
      def = undefined
    }
    defs[n] = def
    log('executable(' + n + ') resolved: ' + (def !== undefined))
  }
  let ss
  try {
    ss = ctx.tools.executable('state_set')
  } catch (e) {
    ss = undefined
  }
  log('state_set revoked: ok=' + (ss === undefined))

  const call = async (n, args) => {
    const def = defs[n]
    if (def === undefined) {
      log('CALL ' + n + ' SKIPPED (unresolved)')
      return undefined
    }
    try {
      const v = await def.execute(args, {})
      log('CALL ' + n + '(' + JSON.stringify(args) + ') -> ' + JSON.stringify(v))
      return v
    } catch (e) {
      log('CALL ' + n + ' THREW: ' + String((e && e.message) || e))
      return undefined
    }
  }

  // 3) 记忆探针：**默认不写**（设环境变量 XIAOCONG_SELFCHECK_MEMORY=1 才写入）
  if (process.env.XIAOCONG_SELFCHECK_MEMORY === '1') {
    await call('memory_write', { content: PROBE_CONTENT, subject: '主人', kind: 'event' })
  } else {
    log('memory probe write: skipped (set XIAOCONG_SELFCHECK_MEMORY=1 to enable)')
  }

  // 4) 检索 → 统计（只读，不产生数据）
  await call('memory_search', { query: '重启存活探针', limit: 5 })
  await call('memory_stats', {})
  await call('memory_skill', { action: 'stats' })

  // 5) 状态：只读投影自检（绝不写任何状态文件）
  const st = await call('state_get', {})
  log(
    'state_get (read-only): ok=' +
      (st && st.ok !== false) +
      ' source=' +
      JSON.stringify(st && st.source) +
      ' readOnly=' +
      JSON.stringify(st && st.readOnly) +
      ' summary=' +
      JSON.stringify(st && st.summary)
  )

  // 6) 人格
  await call('persona_get', {})

  // 7) 落盘文件只读状态检查
  for (const p of [cfg.DB_PATH, cfg.PERSONA_PATH]) {
    try {
      log('file ' + p + ' exists=' + fs.existsSync(p) + ' bytes=' + (fs.existsSync(p) ? fs.statSync(p).size : -1))
    } catch (e) {
      log('file ' + p + ' stat failed: ' + String((e && e.message) || e))
    }
  }
  log('selfcheck done')
}
