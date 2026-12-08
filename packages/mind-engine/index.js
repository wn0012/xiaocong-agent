// xiaocong-mind —— 心智纯函数插件包（零依赖、无 IO、只读）
//
// 把 persona-v2 里散落的"心智"纯函数收成一个可独立部署/升级的 DSH 插件包：
//   · 对外注册 3 个只读工具（mind_impact / mind_relation / mind_phrase），给桥插件与调试用；
//   · 通过 ctx.provide('xiaocong.mind', api) 把六组函数暴露给其他插件；
//   · 本文件只做「入口 + 入参防御」，语义全部在 lib/*.mjs —— 那些文件从 lab 原样拷贝，不做二次包装。
//
// 四条硬约束：
//   1) 零依赖：只 import 本包 lib/ 下的相对路径；
//   2) 无副作用：不读文件、不读写数据库、不起进程、不发网络（本文件里没有任何 node:fs 之类）；
//   3) 只读：三个工具只算、不写；
//   4) 防御式：undefined / null / NaN / 超范围 / 错类型一律不抛，返回默认值或结构化说明。
import * as impact from './lib/impact.mjs'
import * as mood from './lib/mood.mjs'
import * as relation from './lib/relation.mjs'
import * as decay from './lib/decay.mjs'
import * as markup from './lib/inject-markup.mjs'
import * as fastLane from './lib/fast-lane.mjs'

export const name = 'xiaocong-mind'
export const inject = ['tools']

const TAG = '[xiaocong-mind] '
const TOOL_NAMES = ['mind_impact', 'mind_relation', 'mind_phrase']

/** 服务负载：六组纯函数直接 re-export（函数身份不变，方便其他插件与 lab 对照）。 */
export const api = { impact, mood, relation, decay, markup, fastLane }

// ── 入参防御 ------------------------------------------------------------------
// 工具入口的 args 不可信（模型/桥都可能传 null、字符串、NaN）。lib 的纯函数自己
// 也有一层 clamp，但这里必须再做一层：那一层管"绝不 NaN"，这一层管"默认值语义"。
// 例：seed=NaN 若原样传给 pickPhrase，会取到 pool[NaN] === undefined（空短语）。
const asObject = (value) => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {})

function numOr(value, fallback) {
  if (value === null || value === undefined) return fallback
  if (typeof value === 'boolean' || typeof value === 'object' || typeof value === 'symbol') return fallback
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

const unitOr = (value, fallback = 0) => {
  const n = numOr(value, fallback)
  return n < 0 ? 0 : n > 1 ? 1 : n
}

const kindOr = (value) => (typeof value === 'string' && value.length > 0 ? value : 'other')

/**
 * mind_impact：一条记忆的 impact / 半衰期 / λ。
 * @returns {{impact:number, halfLifeDays:number|null, lambda:number}}
 *   kind='relation' 时半衰期为 ∞ —— JSON 里用 null 表示（Infinity 不可序列化），λ=0。
 */
export function mindImpact(args) {
  const a = asObject(args)
  const value = impact.impactAtEncode({
    arousal: unitOr(a.arousal, 0),
    valence: numOr(a.valence, 0),
    stake: unitOr(a.stake, 0),
    importance: unitOr(a.importance, 0.5),
  })
  const halfLifeDays = impact.halfLifeDaysFor(kindOr(a.kind), value)
  return {
    impact: value,
    halfLifeDays: Number.isFinite(halfLifeDays) ? halfLifeDays : null,
    lambda: impact.lambdaFromHalfLife(halfLifeDays),
  }
}

/**
 * mind_relation：关系分数经冷落衰减后的读数，以及 60/180 天两级归档判据。
 * 工具假定这个人是"聊过、建过档"的（minted=true）；没建过档的人本来就不该调用它。
 * @returns {{score:number, tier:string, human:string, archive:boolean, deletable:boolean}}
 */
export function mindRelation(args) {
  const a = asObject(args)
  const score = unitOr(a.score, relation.DEFAULT_SCORE)
  const role = typeof a.role === 'string' && a.role ? a.role : relation.DEFAULT_ROLE
  const daysIdle = Math.max(0, numOr(a.daysIdle, 0))
  const faded = relation.fadeAndArchive({ score, daysIdle, role, minted: true })
  return {
    score: faded.score,
    tier: relation.tierOfScore(faded.score),
    human: faded.human,
    archive: faded.archive === true,
    deletable: faded.deletable === true,
  }
}

/**
 * mind_phrase：快车道短语（只表示在场，不陈述事实/不做承诺/不宣告）。
 * hour / seed 先在入口夹成本地合法值：只有这样才能兑现 pickPhrase 的"一定非空"承诺。
 * @returns {{phrase:string, safe:boolean}}
 */
export function mindPhrase(args) {
  const a = asObject(args)
  const hour = Math.min(23, Math.max(0, Math.floor(numOr(a.hour, 12))))
  const relationship = ['owner', 'close', 'group'].includes(a.relationship) ? a.relationship : 'group'
  const moodBand = typeof a.moodBand === 'string' && a.moodBand ? a.moodBand : 'calm'
  const seed = Math.abs(Math.floor(numOr(a.seed, 0)))
  const picked = fastLane.pickPhrase({ hour, relationship, moodBand, seed })
  const phrase = typeof picked === 'string' && picked.length > 0 ? picked : '在'
  return { phrase, safe: fastLane.isSafePhrase(phrase) }
}

// ── 工具定义 ------------------------------------------------------------------
const TOOL_OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}

const TOOL_DEFS = [
  {
    name: 'mind_impact',
    description:
      '只读：算一条记忆的 impact（0..1）、半衰期（天）与衰减常数 λ。kind=relation 表示「谁是谁」，半衰期为 ∞（返回 null）、λ=0。入参缺失/NaN/超范围按默认值处理，不报错。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        arousal: { type: 'number', minimum: 0, maximum: 1, description: '当时唤醒度 0..1，默认 0。' },
        valence: { type: 'number', minimum: -1, maximum: 1, description: '效价 -1..1（正负极端同样难忘），默认 0。' },
        stake: { type: 'number', minimum: 0, maximum: 1, description: '结构影响 0..1（关系/承诺/底线），默认 0。' },
        importance: { type: 'number', minimum: 0, maximum: 1, description: '主观重要性 0..1，默认 0.5。' },
        kind: {
          type: 'string',
          enum: ['plan', 'relation', 'preference', 'event', 'other'],
          description: '记忆类型，默认 other。',
        },
      },
    },
    output: TOOL_OUTPUT,
    async execute(args) {
      return mindImpact(args)
    },
  },
  {
    name: 'mind_relation',
    description:
      '只读：关系分数经 daysIdle 天冷落后，返回淡化后的分数、档位、人话说明，以及 60 天归档 / 180 天可删除的判据（主人永不归档）。可删除只是标记，真正删除要人确认。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        score: { type: 'number', minimum: 0, maximum: 1, description: '当前关系分数 0..1，默认 0.35。' },
        role: {
          type: 'string',
          enum: ['owner', 'close', 'friend', 'group', 'stranger'],
          description: '角色，默认 group。',
        },
        daysIdle: { type: 'number', minimum: 0, description: '多久没互动（天），默认 0。' },
      },
    },
    output: TOOL_OUTPUT,
    async execute(args) {
      return mindRelation(args)
    },
  },
  {
    name: 'mind_phrase',
    description:
      '只读：按 hour / relationship / moodBand / seed 从快车道短语池取一句（只表示在场，不含事实、承诺、宣告）。是同一条消息同一天取同一句的纯函数，可直接用于验收。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        hour: { type: 'number', minimum: 0, maximum: 23, description: '当前小时 0..23，默认 12（决定深夜/白天词池）。' },
        relationship: {
          type: 'string',
          enum: ['owner', 'close', 'group'],
          description: '关系档位，默认 group。',
        },
        moodBand: {
          type: 'string',
          enum: ['calm', 'low', 'bad', 'bottom'],
          description: '情绪档位，默认 calm；bad/bottom 会用更短更淡的词。',
        },
        seed: { type: 'number', description: '选词种子（整数），默认 0。' },
      },
    },
    output: TOOL_OUTPUT,
    async execute(args) {
      return mindPhrase(args)
    },
  },
]

// 工具注册不看返回值，但一个失败不能拖垮其余两个：逐个 try/catch 并打印。
function registerTool(ctx, def) {
  try {
    ctx.tools.register(def)
    return true
  } catch (error) {
    console.log(`${TAG}tool register failed: ${def.name}: ${String(error?.message ?? error)}`)
    return false
  }
}

/**
 * DSH 插件入口：只注册，不读配置；失败逐项降级、绝不冒泡。
 * @param {{tools?:{register:Function}, provide?:Function}} ctx
 * @param {object} [config] 本包没有配置项，保留形参以符合 apply(ctx, config) 形态。
 */
export function apply(ctx, config = {}) {
  void config
  const c = ctx ?? {}

  if (c.tools && typeof c.tools.register === 'function') {
    for (const def of TOOL_DEFS) registerTool(c, def)
  } else {
    console.log(`${TAG}ctx.tools unavailable; tools not registered`)
  }

  if (typeof c.provide === 'function') {
    try {
      c.provide('xiaocong.mind', api)
    } catch (error) {
      console.log(`${TAG}service provide failed: ${String(error?.message ?? error)}`)
    }
  } else {
    console.log(`${TAG}ctx.provide unavailable; service not registered`)
  }

  console.log(`${TAG}loaded; tools=${TOOL_NAMES.join(',')}`)
}
