import { isPlainObject } from './util.mjs'
import { DEFAULT_CONFIG } from './defaults.mjs'

/**
 * 情绪分档（**逐项等于** persona-v2/lib/mood.mjs 的 BANDS）：
 *   m ∈ [0,1]（0 = 正常/好，1 = 极差）→ calm / low / bad / bottom
 * 桥同样是独立部署的包，所以这里放等价实现（理由见 lib/relation-store.mjs 头注释）。
 */
export const MOOD_BANDS = [
  { id: 'calm', max: 0.4 },
  { id: 'low', max: 0.7 },
  { id: 'bad', max: 0.9 },
  { id: 'bottom', max: 1.0 },
]

/**
 * 情绪 → 概率乘数 e（任务书 §C 定的四档值；**只在"差"的方向作用，永不加成**）：
 *   calm 1.0 / low 0.75 / bad 0.45 / bottom 0.35
 * 注意：lab 的 mood.mjs 里 `moodFactor()` 是连续插值，这里按任务书取**档位常数**
 * （四档各一个数，决策日志里好对账）。
 */
export const MOOD_FACTORS = { calm: 1, low: 0.75, bad: 0.45, bottom: 0.35 }

/** 把任意输入夹进 [0,1]；非数字按"正常"（fail-open：宁可让她回，也别因坏数据装死）。 */
export function clampMood(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return n < 0 ? 0 : n > 1 ? 1 : n
}

/** m → 档位（calm|low|bad|bottom），等于 mood.mjs 的 `moodBand()`。 */
export function moodBandOf(value) {
  const m = clampMood(value)
  for (const band of MOOD_BANDS) if (m <= band.max) return band.id
  return 'bottom'
}

/** 档位 → e（认不出的档位按 calm）。 */
export function moodFactorFor(band) {
  const key = String(band ?? '').trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(MOOD_FACTORS, key) ? MOOD_FACTORS[key] : 1
}

/** 档名别名（状态文件里可能是英文档名，也可能写中文）。 */
const MOOD_BAND_ALIASES = {
  calm: 'calm',
  平静: 'calm',
  正常: 'calm',
  普通: 'calm',
  好: 'calm',
  ok: 'calm',
  low: 'low',
  低落: 'low',
  有点低: 'low',
  偏低: 'low',
  bad: 'bad',
  糟: 'bad',
  差: 'bad',
  不好: 'bad',
  很差: 'bad',
  bottom: 'bottom',
  谷底: 'bottom',
  触底: 'bottom',
  极差: 'bottom',
}

/**
 * 状态文件里的 `mood` 字段 → 数值 m ∈ [0,1]。
 * 认三种写法：数字（0..1）、英文档名（calm/low/bad/bottom）、中文档名（平静/低落/糟/谷底）。
 * 认不出来 → 0（calm）。
 */
export function moodValueOf(raw) {
  if (typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw)))) {
    return clampMood(Number(raw))
  }
  const key = String(raw ?? '').trim().toLowerCase()
  if (!key) return 0
  const band = MOOD_BAND_ALIASES[key]
  if (band === 'calm') return 0
  if (band === 'low') return 0.55
  if (band === 'bad') return 0.8
  if (band === 'bottom') return 1
  return 0
}

/** 情绪状态文件配置归一化（缺项补默认、坏值回落，永不抛错）。 */
export function normalizeMoodConfig(input = {}) {
  const src = isPlainObject(input) ? input : {}
  const statePath = typeof src.statePath === 'string' && src.statePath.trim()
    ? src.statePath.trim()
    : DEFAULT_CONFIG.mood.statePath
  const lifeUrl = typeof src.lifeUrl === 'string' && src.lifeUrl.trim()
    ? src.lifeUrl.trim().replace(/\/+$/, '')
    : ''
  const sidechannel = typeof src.sidechannel === 'boolean' ? src.sidechannel : Boolean(lifeUrl)
  return {
    enabled: src.enabled !== false,
    statePath,
    lifeUrl,
    sidechannel,
  }
}

/**
 * 「对方明确表达不满」→ 关系分 -down。
 * 口径（任务书 §B）：含"闭嘴/烦/滚/别说了"。"她在她自己的限流里没回"**不算**，
 * 所以只有这句话本身是冲她说的（被叫醒 / 窗口内）时才算负向。
 * 先剔掉"麻烦 / 烦请 / 滚烫 / 滚动"这类正常词，避免误判。
 */
export function isNegativeRelationText(text) {
  const raw = String(text ?? '')
  if (!raw.trim()) return false
  const scrubbed = raw
    .replace(/麻烦|烦请|劳烦|烦扰/g, '')
    .replace(/滚烫|滚动|滚雪球|滚轮|滚珠|岩浆滚/g, '')
  return /(闭嘴|别说了|别说啦|别吵|别烦我|不想理你|讨厌你|烦死|好烦|真烦|滚开|滚蛋|滚远|滚)/.test(scrubbed)
}

/* -------------------------------- task-14：场合注入 / 出口清洗 / 超配额补发 */

