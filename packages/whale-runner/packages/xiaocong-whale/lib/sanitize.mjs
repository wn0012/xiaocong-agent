// 脱敏与安全工具：确保 grantSecret、token、Authorization 等绝不进入日志、状态接口或异常输出

const REDACTED = '[REDACTED]'

export function createRedactor(secrets = []) {
  const secretSet = new Set(
    secrets
      .filter((s) => typeof s === 'string' && s.trim().length >= 4)
      .map((s) => s.trim()),
  )

  function addSecret(secret) {
    if (typeof secret === 'string' && secret.trim().length >= 4) {
      secretSet.add(secret.trim())
    }
  }

  function redactString(input) {
    if (typeof input !== 'string') return input
    let out = input
    for (const s of secretSet) {
      if (out.includes(s)) {
        out = out.split(s).join(REDACTED)
      }
    }
    out = out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, `Bearer ${REDACTED}`)
    out = out.replace(/"(grantSecret|token|secret|authorization)"\s*:\s*"[^"]*"/gi, `"$1":"${REDACTED}"`)
    return out
  }

  function redactValue(value, depth = 0) {
    if (depth > 8 || value === null || value === undefined) return value
    if (typeof value === 'string') return redactString(value)
    if (typeof value !== 'object') return value
    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item, depth + 1))
    }
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (/^(grantSecret|token|secret|authorization|cookie)$/i.test(k)) {
        out[k] = REDACTED
      } else {
        out[k] = redactValue(v, depth + 1)
      }
    }
    return out
  }

  return {
    addSecret,
    redactString,
    redactValue,
  }
}

export function formatLocalDate(date = new Date()) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}
