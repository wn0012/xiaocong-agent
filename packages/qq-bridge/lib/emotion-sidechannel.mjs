// 零额外调用情绪侧通道解析与兜底（纯函数，无 IO / 无随机数）。
// 约定回复末尾可选极简格式：[[feel:v=<[-1,1]>,c=<[0,1]>,i=<[0,1]>,r=<简短事由>]]
// 兼容全角冒号/逗号、空格、部分字段缺省与写残尾巴，100% 剥离绝不泄露到 QQ。

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min
  if (value < min) return min
  if (value > max) return max
  return value
}

function parseFieldNumber(body, keys, min, max) {
  for (const key of keys) {
    const re = new RegExp(`(?:^|[,，;；\\s])${key}\\s*[=:：]\\s*([+-]?\\d+(?:\\.\\d+)?)`, 'i')
    const m = body.match(re)
    if (m) {
      const n = Number(m[1])
      if (Number.isFinite(n)) return clamp(n, min, max)
    }
  }
  return null
}

function parseFieldReason(body) {
  const m = body.match(/(?:^|[,，;；\s])(?:r|reason)\s*[=:：]\s*([^,，;；\]\r\n]+)/i)
  if (!m) return ''
  return m[1].trim().replace(/^["'「『]+|["'」』]+$/g, '').slice(0, 40)
}

function parseFeelingBody(body) {
  const src = String(body ?? '').trim()
  if (!src) return null

  const v = parseFieldNumber(src, ['v', 'val', 'goal', 'goalEffect'], -1, 1)
  const c = parseFieldNumber(src, ['c', 'ctrl', 'control'], 0, 1)
  const i = parseFieldNumber(src, ['i', 'int', 'intensity'], 0, 1)
  const r = parseFieldReason(src)

  if (v === null && c === null && i === null && !r) return null

  return {
    goalEffect: v ?? 0,
    control: c ?? 0.5,
    intensity: i ?? 0.45,
    reason: r,
  }
}

// 完整标签：[[feel:...]] 或全角 【【feel:...】】
const COMPLETE_TAG_RE = /(?:\[\[|【【)\s*feel\s*[:：]([\s\S]*?)(?:\]\]|】】)/gi
// 残缺尾巴：末尾未闭合的 [[feel:... 或 [[feel
const DANGLING_TAIL_RE = /(?:\[\[|【【)\s*feel(?:\s*[:：]?[\s\S]*)$/i

/**
 * 剥离所有 [[feel:...]] 及其残缺变体，返回 { text, feeling, stripped }。
 */
export function extractEmotionSidechannel(rawReply) {
  if (typeof rawReply !== 'string') {
    return { text: '', feeling: null, stripped: false }
  }

  let working = rawReply
  let stripped = false
  let lastFeeling = null

  working = working.replace(COMPLETE_TAG_RE, (_full, inner) => {
    stripped = true
    const parsed = parseFeelingBody(inner)
    if (parsed) lastFeeling = parsed
    return ''
  })

  if (DANGLING_TAIL_RE.test(working)) {
    const tailMatch = working.match(DANGLING_TAIL_RE)
    if (tailMatch) {
      const inner = tailMatch[0].replace(/^(?:\[\[|【【)\s*feel\s*[:：]?/i, '')
      const parsed = parseFeelingBody(inner)
      if (parsed) lastFeeling = parsed
    }
    working = working.replace(DANGLING_TAIL_RE, '')
    stripped = true
  }

  // 再兜底清理任何孤立残留的 [[feel... 片段（防止模型在句中写残）
  if (/(?:\[\[|【【)\s*feel\b/i.test(working)) {
    working = working.replace(/(?:\[\[|【【)\s*feel[^\r\n]*/gi, '')
    stripped = true
  }

  const cleaned = working
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return {
    text: cleaned,
    feeling: lastFeeling,
    stripped,
  }
}

/**
 * 模型未输出侧通道时，零成本给出温和默认评价（不额外调模型）。
 */
export function fallbackFeelingFor({ dissatisfied = false, isOwner = false, text = '' } = {}) {
  if (dissatisfied) {
    return {
      goalEffect: isOwner ? -0.45 : -0.3,
      control: 0.35,
      intensity: 0.45,
      reason: '对方语气不太高兴',
    }
  }
  const len = String(text ?? '').trim().length
  return {
    goalEffect: len > 0 ? 0.12 : 0,
    control: 0.6,
    intensity: len > 20 ? 0.3 : 0.2,
    reason: '',
  }
}
