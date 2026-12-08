export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 浅层为对象的两层合并（只用于 fastLane / rateLimit 这类子配置）。 */
export function merge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override
  const result = { ...base }
  for (const [key, value] of Object.entries(override)) {
    result[key] = isPlainObject(value) && isPlainObject(base[key]) ? merge(base[key], value) : value
  }
  return result
}

export function numberOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/* -------------------- task-21 §A：只读旁观名单 / §B：主动开话题的纯函数 */

