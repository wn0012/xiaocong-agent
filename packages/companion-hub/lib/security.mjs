import crypto from 'node:crypto'
import fs from 'node:fs'

export function normalizeRemoteIp(raw) {
  let ip = String(raw ?? '').trim()
  if (ip.startsWith('::ffff:')) ip = ip.slice(7)
  const zoneIdx = ip.indexOf('%')
  if (zoneIdx > 0) ip = ip.slice(0, zoneIdx)
  return ip
}

/** 仅放行本机回环与 Tailscale CGNAT 网段 100.64.0.0/10。 */
export function isAllowedClientIp(raw) {
  const ip = normalizeRemoteIp(raw)
  if (!ip) return false
  if (ip === '127.0.0.1' || ip === '::1') return true
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return false
  const a = Number(m[1])
  const b = Number(m[2])
  const c = Number(m[3])
  const d = Number(m[4])
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  return a === 100 && b >= 64 && b <= 127
}

export function extractRequestToken(req) {
  const auth = String(req?.headers?.authorization ?? '').trim()
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim()
  try {
    const url = new URL(req?.url || '/', 'http://localhost')
    const q = url.searchParams.get('token')
    if (q) return q.trim()
  } catch {
    // 忽略异常 URL
  }
  return ''
}

export function checkAuth(req, expectedToken) {
  const expected = String(expectedToken ?? '').trim()
  if (!expected) return { ok: true }
  const provided = extractRequestToken(req)
  if (!provided) return { ok: false, reason: 'missing_token' }
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'invalid_token' }
  }
  return { ok: true }
}

export function redactSensitive(text) {
  return String(text ?? '')
    .replace(/(token|api_key|apikey|secret|password)\s*[:=]\s*[^\s&"']+/gi, '$1=***')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***')
}

export function loadSecretJson(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return {}
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}
