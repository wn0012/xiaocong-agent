// xiaocong-guard/lib/policy.mjs —— 零外部依赖策略引擎：SSRF 防护、滑动窗口联网限频、文件沙盒。

import fs from 'node:fs'
import path from 'node:path'

const HOUR_MS = 3600_000
const DAY_MS = 86400_000

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.ts.net']

const SEARCH_SSRF_PATTERNS = [
  /\blocalhost\b/i,
  /\b[\w-]+\.(localhost|local|internal|localdomain|ts\.net)\b/i,
  /\b127\.(?:\d{1,3}\.){2}\d{1,3}\b/,
  /\b127\.\d{1,3}\./,
  /\b169\.254\.(?:\d{1,3}\.){1}\d{1,3}\b/,
  /\b169\.254\./,
  /\b100\.(?:\d{1,3}\.){2}\d{1,3}\b/,
  /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]|115)\./,
  /\b10\.(?:\d{1,3}\.){2}\d{1,3}\b/,
  /\b192\.168\.(?:\d{1,3}\.)?\d{1,3}\b/,
  /\b172\.(?:1[6-9]|2\d|3[01])\.(?:\d{1,3}\.)?\d{1,3}\b/,
  /\b0\.0\.0\.0\b/,
  /(?:^|[\s[\]/"'])(?:::1|::ffff:|fc00:|fd[0-9a-f]{2}:|fe80:)/i,
]

function parseIpv4Part(part) {
  if (/^0x[0-9a-f]+$/i.test(part)) return Number.parseInt(part, 16)
  if (/^0[0-7]+$/.test(part)) return Number.parseInt(part, 8)
  if (/^(0|[1-9][0-9]*)$/.test(part)) return Number(part)
  return Number.NaN
}

/**
 * 解析标准及变形 IPv4（支持 1~4 段、十进制/八进制/十六进制）为 32 位无符号整数。
 * 非 IPv4 格式返回 null。
 */
function parseIpv4ToUint32(host) {
  if (!host || host.includes(':')) return null
  const parts = host.split('.')
  if (parts.length < 1 || parts.length > 4) return null

  const nums = []
  for (const part of parts) {
    if (!part) return null
    const val = parseIpv4Part(part)
    if (!Number.isFinite(val) || val < 0) return null
    nums.push(val)
  }

  for (let i = 0; i < nums.length - 1; i++) {
    if (nums[i] > 255) return null
  }

  const lastMax = 256 ** (5 - nums.length) - 1
  if (nums[nums.length - 1] > lastMax) return null

  let result = nums[nums.length - 1]
  for (let i = 0; i < nums.length - 1; i++) {
    result += nums[i] * 256 ** (3 - i)
  }
  return result >>> 0
}

function isBlockedIpv4(ip) {
  const a = (ip >>> 24) & 0xff
  const b = (ip >>> 16) & 0xff
  if (a === 127) return true // 127.0.0.0/8 回环
  if (a === 10) return true // 10.0.0.0/8 私网
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 私网
  if (a === 192 && b === 168) return true // 192.168.0.0/16 私网
  if (a === 100) return true // 100.0.0.0/8（含 CGNAT 100.64.0.0/10 与 Tailscale 100.*）
  if (a === 169 && b === 254) return true // 169.254.0.0/16 链路本地/云元数据
  if (a === 0) return true // 0.0.0.0/8 本网
  if (a >= 224) return true // 224.0.0.0/4 组播 + 240.0.0.0/4 保留/广播
  return false
}

function parseIpv6ToGroups(host) {
  if (!host || !host.includes(':')) return null
  const halves = host.split('::')
  if (halves.length > 2) return null

  const parseSide = (side) => {
    if (!side) return []
    const tokens = side.split(':')
    const groups = []
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (!token) return null
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null
        const octets = token.split('.')
        if (octets.length !== 4) return null
        const bytes = octets.map((o) => (/^(0|[1-9]\d{0,2})$/.test(o) ? Number(o) : -1))
        if (bytes.some((b) => b < 0 || b > 255)) return null
        groups.push((bytes[0] << 8) | bytes[1], (bytes[2] << 8) | bytes[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null
        groups.push(Number.parseInt(token, 16))
      }
    }
    return groups
  }

  const left = parseSide(halves[0])
  if (left === null) return null

  if (halves.length === 1) {
    return left.length === 8 ? left : null
  }

  const right = parseSide(halves[1])
  if (right === null) return null

  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null

  return [...left, ...new Array(missing).fill(0), ...right]
}

function isBlockedIpv6(groups) {
  const allZeroPrefix6 = groups.slice(0, 6).every((g) => g === 0)
  const allZeroPrefix5 = groups.slice(0, 5).every((g) => g === 0)

  // :: 和 ::1
  if (allZeroPrefix6 && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) {
    return true
  }

  // fc00::/7 唯一本地地址
  if ((groups[0] & 0xfe00) === 0xfc00) return true

  // fe80::/10 链路本地地址
  if ((groups[0] & 0xffc0) === 0xfe80) return true

  // ::ffff:<IPv4> IPv4 映射地址
  if (allZeroPrefix5 && groups[5] === 0xffff) {
    const ipv4 = (((groups[6] << 16) | groups[7]) >>> 0)
    return isBlockedIpv4(ipv4)
  }

  // ::<IPv4> 兼容地址（非 :: / ::1）
  if (allZeroPrefix6) {
    const ipv4 = (((groups[6] << 16) | groups[7]) >>> 0)
    if (isBlockedIpv4(ipv4)) return true
  }

  return false
}

function normalizeHostname(rawHostname) {
  let host = String(rawHostname || '').trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }
  const zoneIdx = host.indexOf('%')
  if (zoneIdx >= 0) {
    host = host.slice(0, zoneIdx)
  }
  return host.replace(/\.+$/, '')
}

/**
 * SSRF 校验纯函数。
 * @param {string} rawUrl
 * @returns {{ allowed: true } | { allowed: false, code: 'SSRF_BLOCKED', reason: string }}
 */
export function checkUrlSsrf(rawUrl) {
  let parsed
  try {
    parsed = new URL(String(rawUrl || '').trim())
  } catch {
    return { allowed: false, code: 'SSRF_BLOCKED', reason: '非法 URL' }
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { allowed: false, code: 'SSRF_BLOCKED', reason: '仅允许 http 或 https 协议' }
  }

  const host = normalizeHostname(parsed.hostname)
  if (!host) {
    return { allowed: false, code: 'SSRF_BLOCKED', reason: '非法 URL' }
  }

  if (
    host === 'localhost' ||
    host === 'ts.net' ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    return { allowed: false, code: 'SSRF_BLOCKED', reason: '禁止访问内网或保留主机名' }
  }

  const ipv4 = parseIpv4ToUint32(host)
  if (ipv4 !== null) {
    if (isBlockedIpv4(ipv4)) {
      return { allowed: false, code: 'SSRF_BLOCKED', reason: '禁止访问内网、回环或保留 IPv4 地址' }
    }
    return { allowed: true }
  }

  const ipv6 = parseIpv6ToGroups(host)
  if (ipv6 !== null) {
    if (isBlockedIpv6(ipv6)) {
      return { allowed: false, code: 'SSRF_BLOCKED', reason: '禁止访问内网、回环或保留 IPv6 地址' }
    }
    return { allowed: true }
  }

  return { allowed: true }
}

/**
 * 搜索词 SSRF 校验：拦截试图通过搜索探测内网地址/域名的请求。
 * @param {string | string[]} queries
 * @returns {{ allowed: true } | { allowed: false, code: 'SSRF_BLOCKED', reason: string }}
 */
export function checkSearchQueriesSsrf(queries) {
  const list = Array.isArray(queries) ? queries : typeof queries === 'string' ? [queries] : []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (!text) continue

    const embeddedUrls = text.match(/https?:\/\/[^\s'"]+/gi) || []
    for (const candidate of embeddedUrls) {
      const urlCheck = checkUrlSsrf(candidate)
      if (!urlCheck.allowed) return urlCheck
    }

    for (const pattern of SEARCH_SSRF_PATTERNS) {
      if (pattern.test(text)) {
        return {
          allowed: false,
          code: 'SSRF_BLOCKED',
          reason: '搜索词包含禁止探测的内网或保留目标',
        }
      }
    }
  }
  return { allowed: true }
}

/**
 * 滑动窗口限频器。
 * @param {{ maxPerHour?: number, maxPerDay?: number, clock?: () => number }} [options]
 */
export function createRateLimiter({ maxPerHour = 0, maxPerDay = 0, clock = () => Date.now() } = {}) {
  const hourLimit = Number.isFinite(maxPerHour) && maxPerHour > 0 ? Math.floor(maxPerHour) : 0
  const dayLimit = Number.isFinite(maxPerDay) && maxPerDay > 0 ? Math.floor(maxPerDay) : 0
  const timestamps = []

  function prune(now) {
    for (let i = timestamps.length - 1; i >= 0; i--) {
      if (now - timestamps[i] >= DAY_MS) {
        timestamps.splice(i, 1)
      }
    }
  }

  function checkAndConsume(now = clock()) {
    const current = typeof now === 'number' && Number.isFinite(now) ? now : clock()
    prune(current)

    if (hourLimit > 0) {
      const hourCount = timestamps.filter((t) => current - t < HOUR_MS).length
      if (hourCount >= hourLimit) {
        return {
          allowed: false,
          code: 'WEB_RATE_LIMITED',
          reason: `已达到每小时联网上限（${hourLimit} 次/小时）`,
        }
      }
    }

    if (dayLimit > 0) {
      const dayCount = timestamps.filter((t) => current - t < DAY_MS).length
      if (dayCount >= dayLimit) {
        return {
          allowed: false,
          code: 'WEB_RATE_LIMITED',
          reason: `已达到每天联网上限（${dayLimit} 次/天）`,
        }
      }
    }

    timestamps.push(current)
    return { allowed: true }
  }

  return { checkAndConsume }
}

const FS_DENY_RESULT = Object.freeze({
  allowed: false,
  code: 'FS_SANDBOX_DENIED',
  reason: '该路径超出允许的专属沙盒目录',
})

function isWithinRoot(targetPath, rootPath) {
  const isWin = process.platform === 'win32'
  const t = isWin ? targetPath.toLowerCase() : targetPath
  const r = isWin ? rootPath.toLowerCase() : rootPath
  if (t === r) return true
  const prefix = r.endsWith(path.sep) ? r : r + path.sep
  return t.startsWith(prefix)
}

function resolveRealWithNearestExisting(targetPath, realpathSync) {
  let current = targetPath
  while (true) {
    try {
      const real = realpathSync(current)
      const rel = path.relative(current, targetPath)
      return rel ? path.join(real, rel) : real
    } catch (error) {
      const code = error && error.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return null
      }
      const parent = path.dirname(current)
      if (parent === current) {
        return null
      }
      current = parent
    }
  }
}

/**
 * 文件沙盒路径校验（防前缀绕过、路径穿越、UNC/设备路径、symlink/junction 逃逸）。
 * @param {string} rawPath
 * @param {{ allowedRoots?: string[], baseDir?: string, realpathSync?: Function }} [options]
 * @returns {{ allowed: true } | { allowed: false, code: 'FS_SANDBOX_DENIED', reason: string }}
 */
export function checkFsSandbox(rawPath, { allowedRoots = [], baseDir = '', realpathSync = fs.realpathSync } = {}) {
  if (!Array.isArray(allowedRoots)) return { ...FS_DENY_RESULT }
  const cleanRoots = allowedRoots
    .filter((item) => typeof item === 'string' && item.trim().length > 0)
    .map((item) => path.resolve(item.trim()))
  if (cleanRoots.length === 0) return { ...FS_DENY_RESULT }

  if (typeof rawPath !== 'string') return { ...FS_DENY_RESULT }
  const trimmed = rawPath.trim()
  if (trimmed.length === 0 || rawPath.includes('\0')) return { ...FS_DENY_RESULT }

  // 拒绝 UNC 路径（\\server\share 或 //server/share）及 Windows 设备路径（\\?\、\\.\）
  if (
    trimmed.startsWith('\\\\') ||
    trimmed.startsWith('//') ||
    /^\\\\[?.]\\/.test(trimmed) ||
    /^\/\/[?.]\//.test(trimmed)
  ) {
    return { ...FS_DENY_RESULT }
  }

  const effectiveBase =
    typeof baseDir === 'string' && baseDir.trim().length > 0 ? path.resolve(baseDir.trim()) : cleanRoots[0]
  const resolvedTarget = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(effectiveBase, trimmed)

  const matchedRoots = cleanRoots.filter((root) => isWithinRoot(resolvedTarget, root))
  if (matchedRoots.length === 0) {
    return { ...FS_DENY_RESULT }
  }

  const realTarget = resolveRealWithNearestExisting(resolvedTarget, realpathSync)
  if (realTarget === null) {
    return { ...FS_DENY_RESULT }
  }

  for (const root of matchedRoots) {
    const realRoot = resolveRealWithNearestExisting(root, realpathSync)
    if (realRoot !== null && isWithinRoot(realTarget, realRoot)) {
      return { allowed: true }
    }
  }

  return { ...FS_DENY_RESULT }
}
