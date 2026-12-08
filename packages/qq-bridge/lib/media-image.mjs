// lib/media-image.mjs —— QQ 图片安全拉取与魔数校验（供 DSH 原生多模态使用）
import net from 'node:net'

export const ALLOWED_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
export const MAX_IMAGES_PER_TURN = 3
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024
export const FETCH_TIMEOUT_MS = 8000

/**
 * 通过文件头魔数识别图片 MIME（仅允许 png/jpeg/webp/gif）。
 * @param {Buffer|Uint8Array} buf
 * @returns {'image/png'|'image/jpeg'|'image/webp'|'image/gif'|null}
 */
export function detectImageMediaType(buf) {
  if (!buf || buf.length < 12) return null
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg'
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return 'image/gif'
  }
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp'
  }
  return null
}

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

function isPrivateIpv6(ip) {
  const norm = ip.toLowerCase().replace(/^\[|\]$/g, '')
  if (norm === '::' || norm === '::1') return true
  if (norm.startsWith('fe80:') || norm.startsWith('fc') || norm.startsWith('fd')) return true
  if (norm.startsWith('::ffff:')) {
    const v4 = norm.slice(7)
    if (net.isIPv4(v4)) return isPrivateIpv4(v4)
  }
  return false
}

/**
 * 校验公网 HTTP(S) 图片 URL，拦截内网/回环/保留地址防 SSRF。
 */
export function isSafeHttpImageUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false
  let u
  try {
    u = new URL(rawUrl.trim())
  } catch {
    return false
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return false
  }
  const ipKind = net.isIP(host)
  if (ipKind === 4) return !isPrivateIpv4(host)
  if (ipKind === 6) return !isPrivateIpv6(host)
  return true
}

/**
 * 解码 base64:// 或 data:image/...;base64, 载荷。
 */
export function decodeBase64Payload(raw, maxBytes = MAX_IMAGE_BYTES) {
  if (typeof raw !== 'string') return null
  let b64 = raw.trim()
  if (!b64) return null
  if (b64.startsWith('base64://')) {
    b64 = b64.slice('base64://'.length)
  } else if (/^data:image\/[a-zA-Z0-9.+-]+;base64,/i.test(b64)) {
    b64 = b64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/i, '')
  } else {
    return null
  }
  b64 = b64.replace(/\s+/g, '')
  if (!b64) return null
  // 粗估算防止超大数据直接撑爆内存
  if (Math.ceil((b64.length * 3) / 4) > maxBytes + 1024) return null
  try {
    const buf = Buffer.from(b64, 'base64')
    if (!buf || buf.length === 0 || buf.length > maxBytes) return null
    return buf
  } catch {
    return null
  }
}

async function fetchUrlBytes(url, { maxBytes = MAX_IMAGE_BYTES, timeoutMs = FETCH_TIMEOUT_MS, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') return null
  const res = await fetchImpl(url, {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) return null
  const lenHeader = Number(res.headers?.get?.('content-length') ?? 0)
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) return null
  const ab = await res.arrayBuffer()
  const buf = Buffer.from(ab)
  if (buf.length === 0 || buf.length > maxBytes) return null
  return buf
}

/**
 * 将 OneBot 图片引用列表解析为 DSH session/prompt 可用的图像块。
 * 任意单张失败/超限/格式不支持仅告警跳过，绝不抛异常。
 */
export async function resolveImagesForDsh(
  refs,
  {
    transport = null,
    maxImages = MAX_IMAGES_PER_TURN,
    maxBytes = MAX_IMAGE_BYTES,
    timeoutMs = FETCH_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
    logger = () => {},
  } = {},
) {
  if (!Array.isArray(refs) || refs.length === 0) return []
  const cap = Math.max(1, Math.min(8, Math.trunc(Number(maxImages) || MAX_IMAGES_PER_TURN)))
  const out = []
  const seen = new Set()

  for (const ref of refs) {
    if (out.length >= cap) break
    if (!ref || typeof ref !== 'object') continue
    const file = String(ref.file ?? '').trim()
    const url = String(ref.url ?? '').trim()
    const key = file || url
    if (!key || seen.has(key)) continue
    seen.add(key)

    try {
      let buf = decodeBase64Payload(file, maxBytes) || decodeBase64Payload(url, maxBytes)
      let remoteUrl = isSafeHttpImageUrl(url) ? url : isSafeHttpImageUrl(file) ? file : ''

      if (!buf && transport && typeof transport.call === 'function' && (file || url)) {
        try {
          const resp = await transport.call('get_image', { file: file || url })
          const b64Candidate = resp?.base64 ?? resp?.data?.base64 ?? ''
          if (typeof b64Candidate === 'string' && b64Candidate) {
            buf = decodeBase64Payload(b64Candidate, maxBytes)
          }
          const respUrl = String(resp?.url ?? resp?.data?.url ?? '').trim()
          if (!buf && isSafeHttpImageUrl(respUrl)) {
            remoteUrl = respUrl
          }
        } catch (err) {
          logger(`get_image 失败 (${key.slice(0, 48)}): ${err?.message ?? err}`)
        }
      }

      if (!buf && remoteUrl) {
        try {
          buf = await fetchUrlBytes(remoteUrl, { maxBytes, timeoutMs, fetchImpl })
        } catch (err) {
          logger(`拉取图片 URL 失败: ${err?.message ?? err}`)
        }
      }

      if (!buf) continue
      const mediaType = detectImageMediaType(buf)
      if (!mediaType || !ALLOWED_MEDIA_TYPES.has(mediaType)) {
        logger(`跳过不支持的图片格式 (${key.slice(0, 48)})`)
        continue
      }

      const item = {
        type: 'image',
        mediaType,
        data: buf.toString('base64'),
      }
      const safeName = String(ref.name || '').trim().slice(0, 120)
      if (safeName) item.name = safeName
      out.push(item)
    } catch (err) {
      logger(`处理图片异常已跳过: ${err?.message ?? err}`)
    }
  }
  return out
}
