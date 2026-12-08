// 纯函数本地时间与星期几格式化（不读取系统时钟，不依赖宿主系统时区）。

const MINUTE_MS = 60_000
const DEFAULT_TZ_OFFSET_MINUTES = 480

const WEEKDAYS = Object.freeze([
  '星期日',
  '星期一',
  '星期二',
  '星期三',
  '星期四',
  '星期五',
  '星期六',
])

/**
 * 根据本地小时返回中文时段名称。
 * 覆盖：凌晨 / 上午 / 中午 / 下午 / 傍晚 / 晚上 / 深夜。
 */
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
 * 将毫秒时间戳转换为指定时区偏移的日期、星期几、时段、HH:mm 与完整中文标签。
 * @param {number} ms UTC 毫秒时间戳
 * @param {number} [tzOffsetMinutes=480] 时区偏移分钟数（默认 UTC+8）
 */
export function formatLocalTime(ms, tzOffsetMinutes = DEFAULT_TZ_OFFSET_MINUTES) {
  const n = Number(ms)
  if (!Number.isFinite(n)) {
    throw new TypeError(`ms 必须是有限毫秒时间戳，收到 ${String(ms)}`)
  }
  const offset = Number.isFinite(Number(tzOffsetMinutes))
    ? Math.trunc(Number(tzOffsetMinutes))
    : DEFAULT_TZ_OFFSET_MINUTES

  // 纯算术偏移后取 UTC 字段，完全不依赖宿主时区与系统时钟。
  const shifted = Math.trunc(n) + offset * MINUTE_MS
  const d = new Date(shifted)

  const year = d.getUTCFullYear()
  const month = d.getUTCMonth() + 1
  const day = d.getUTCDate()
  const weekdayIndex = d.getUTCDay()
  const weekday = WEEKDAYS[weekdayIndex]
  const hour = d.getUTCHours()
  const minute = d.getUTCMinutes()

  const yyyy = String(year).padStart(4, '0')
  const mm = String(month).padStart(2, '0')
  const dd = String(day).padStart(2, '0')
  const hh = String(hour).padStart(2, '0')
  const mi = String(minute).padStart(2, '0')

  const date = `${yyyy}-${mm}-${dd}`
  const hhmm = `${hh}:${mi}`
  const period = periodOfHour(hour)
  const label = `${date} ${weekday} ${period} ${hhmm}`

  return {
    year,
    month,
    day,
    date,
    weekdayIndex,
    weekday,
    hour,
    minute,
    hhmm,
    period,
    label,
    tzOffsetMinutes: offset,
  }
}
