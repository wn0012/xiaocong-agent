// 只读生活状态投影客户端（纯 ESM，零外部依赖）。
// 仅从 xiaocong-life 的 GET /state/summary 读取只读体感投影；
// 任何异常均只读降级，不抛错、不写盘、不回退旧 state.json。

const DEFAULT_BASE_URL = 'http://127.0.0.1:3090'
const DEFAULT_TIMEOUT_MS = 1500
const MINUTE_MS = 60_000
const SHANGHAI_OFFSET_MINUTES = 480

const WEEKDAYS = Object.freeze([
  '星期日',
  '星期一',
  '星期二',
  '星期三',
  '星期四',
  '星期五',
  '星期六',
])

// 检测响应文本是否意外泄露了内部状态字段或原始数值
const LEAK_PATTERNS = [
  /\b(?:P|A|D|pleasure|arousal|dominance|fatigue|energy|lastTickAt|moodAnchor|pad)\b\s*[:=]/i,
  /"(?:P|A|D|pleasure|arousal|dominance|fatigue|energy|lastTickAt)"\s*:/i,
  /\b(?:fatigue|energy|lastTickAt|moodAnchor)\b/i,
]

export function periodOfHour(hour) {
  const h = ((Math.floor(hour) % 24) + 24) % 24
  if (h >= 2 && h < 6) return '凌晨'
  if (h >= 6 && h < 11) return '上午'
  if (h >= 11 && h < 13) return '中午'
  if (h >= 13 && h < 17) return '下午'
  if (h >= 17 && h < 19) return '傍晚'
  if (h >= 19 && h < 23) return '晚上'
  return '深夜'
}

/**
 * 纯算术格式化 Asia/Shanghai (UTC+8) 日期、星期几与时段，不依赖宿主系统时区。
 * @param {number} ms UTC 毫秒时间戳
 */
export function formatShanghaiDateTime(ms) {
  const n = Number(ms)
  const safeMs = Number.isFinite(n) ? Math.trunc(n) : Date.now()
  const shifted = safeMs + SHANGHAI_OFFSET_MINUTES * MINUTE_MS
  const d = new Date(shifted)

  const yyyy = String(d.getUTCFullYear()).padStart(4, '0')
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  const weekday = WEEKDAYS[d.getUTCDay()]
  const period = periodOfHour(d.getUTCHours())

  return {
    date: `${yyyy}-${mm}-${dd}`,
    weekday,
    period,
    label: `${yyyy}-${mm}-${dd} ${weekday} ${period}`,
  }
}

export function hasInternalFieldLeak(text) {
  if (typeof text !== 'string') return true
  return LEAK_PATTERNS.some((re) => re.test(text))
}

function buildFallback(clock) {
  let nowMs
  try {
    nowMs = typeof clock === 'function' ? clock() : Date.now()
  } catch {
    nowMs = Date.now()
  }
  const timeInfo = formatShanghaiDateTime(nowMs)
  return {
    ok: false,
    code: 'LIFE_UNAVAILABLE',
    readOnly: true,
    summary: `现在是 ${timeInfo.label}，暂时感知不到身体状态。`,
  }
}

/**
 * 从 xiaocong-life 读取只读体感投影。
 * @param {object} [options]
 * @param {Function} [options.fetchImpl] 可注入的 fetch 实现
 * @param {string} [options.baseUrl] life-runner 服务地址
 * @param {number} [options.timeoutMs] 超时毫秒数（默认 1500）
 * @param {Function} [options.clock] 可注入的时钟函数（返回毫秒时间戳）
 */
export async function readLifeStateSummary(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const rawBase = options.baseUrl ?? process.env.XIAOCONG_LIFE_URL ?? DEFAULT_BASE_URL
  const baseUrl = String(rawBase).replace(/\/+$/, '')
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : DEFAULT_TIMEOUT_MS
  const clock = options.clock || (() => Date.now())

  if (typeof fetchImpl !== 'function') {
    return buildFallback(clock)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort()
  }, timeoutMs)

  try {
    const res = await fetchImpl(`${baseUrl}/state/summary`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
    if (!res || !res.ok) {
      return buildFallback(clock)
    }

    const data = await res.json()
    if (
      !data ||
      data.ok !== true ||
      typeof data.summary !== 'string' ||
      data.summary.trim().length === 0 ||
      hasInternalFieldLeak(data.summary)
    ) {
      return buildFallback(clock)
    }

    return {
      ok: true,
      source: 'life-runner',
      readOnly: true,
      summary: data.summary.trim(),
    }
  } catch {
    return buildFallback(clock)
  } finally {
    clearTimeout(timer)
  }
}
