// lib/hands-3b.mjs —— 第三步 3-B「QQ 空间（生活窗口）」工具集
// 提供：qzone_feeds / qzone_publish / qzone_like / qzone_comment / qzone_delete
// 策略：仅限制隐私泄露（敏感 PII、凭据、系统内部路径/拓扑、越界本地图片），
// 其余方面（题材、情绪、频率、冷却、每日条数、聊天/独处场景、人工审批）不做额外限制。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isSafeHttpImageUrl } from './media-image.mjs'

const QZONE_LOG_FILE = 'qzone-log.jsonl'

const PRIVACY_TEXT_RULES = [
  // 凭据 / 密钥 / Token
  { reason: '包含疑似 API Key（sk-）', pattern: /sk-[A-Za-z0-9_-]{16,}/ },
  { reason: '包含 Bearer 认证令牌', pattern: /Bearer\s+[A-Za-z0-9._-]{16,}/i },
  {
    reason: '包含敏感凭据键值对',
    pattern: /(api[_-]?key|access[_-]?token|secret|password|passwd|cookie)\s*[:=]\s*\S+/i,
  },
  { reason: '包含 GitHub Token', pattern: /ghp_[A-Za-z0-9]{20,}/ },
  { reason: '包含 Google API Key', pattern: /AIza[0-9A-Za-z_-]{20,}/ },

  // 系统内部路径 / 服务拓扑
  { reason: '包含系统内部目录 C:\\xiaocong\\', pattern: /C:[\\/]xiaocong[\\/]/i },
  { reason: '包含系统内部目录 dsh-home', pattern: /\bdsh-home\b/i },
  { reason: '包含系统凭证文件名 .credentials.yaml', pattern: /\.credentials\.yaml/i },
  { reason: '包含系统配置文件名 cordis.patch.yml', pattern: /cordis\.patch\.yml/i },
  { reason: '包含内部数据库文件名 memory.db', pattern: /memory\.db/i },
  {
    reason: '包含本机内部服务端口地址',
    pattern: /(127\.0\.0\.1|localhost):(3000|3001|3080|3090|3095)\b/i,
  },
  {
    reason: '包含 Tailscale 内网 IP 地址',
    pattern: /(?<!\d)100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}(?!\d)/,
  },

  // 个人身份与联系方式 PII
  { reason: '包含大陆手机号', pattern: /(?<!\d)1[3-9]\d{9}(?!\d)/ },
  {
    reason: '包含 18 位身份证号',
    pattern: /(?<!\d)[1-9]\d{5}(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/,
  },
  { reason: '包含 16~19 位银行卡号', pattern: /(?<!\d)\d{16,19}(?!\d)/ },
  {
    reason: '包含电子邮箱地址',
    pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
  },
  {
    reason: '包含显式私密联系方式',
    pattern: /(微信号|vx号|V信号|QQ号|扣扣号|手机号|电话号|家庭住址|身份证号)\s*[:：是叫为]?\s*[A-Za-z0-9_-]{5,}/i,
  },
  {
    reason: '包含详细家庭门牌地址',
    pattern:
      /[\u4e00-\u9fa5]{2,8}(省|市|区|县)[\u4e00-\u9fa50-9]{2,16}(路|街|大道|巷|小区|苑|花园|村)[\u4e00-\u9fa50-9-]{1,12}(号|栋|幢|单元|楼|室)/,
  },
]

const FORBIDDEN_PATH_SEGMENT_RE =
  /(^|[\\/])(secrets|dsh-home|\.anchor|memory|state|state-v2|persona|backup|logs|Windows)(\\|\/|$)/i
const FORBIDDEN_USER_SECRET_RE = /[\\/]Users[\\/][^\\/]+[\\/].*(\.ssh|\.credentials|\.env)/i

function isPathInsideDir(targetPath, rootDir) {
  if (!targetPath || !rootDir) return false
  const resolvedTarget = path.win32.resolve(targetPath).toLowerCase()
  const resolvedRoot = path.win32.resolve(rootDir).toLowerCase()
  if (resolvedTarget === resolvedRoot) return true
  const prefix = resolvedRoot.endsWith('\\') ? resolvedRoot : `${resolvedRoot}\\`
  return resolvedTarget.startsWith(prefix)
}

function getSafeImageRoots() {
  const roots = ['C:\\xiaocong\\playground', 'C:\\xiaocong\\audio-cache']
  try {
    const tmp = os.tmpdir()
    if (tmp) roots.push(tmp)
  } catch {
    // 忽略 tmpdir 读取异常
  }
  return roots
}

/**
 * 纯函数：检查 QQ 空间文本与图片列表是否包含隐私或敏感信息。
 * 仅拦截隐私泄露，不做任何频率、字数或题材限制。
 */
export function checkQzonePrivacy(content, images = []) {
  const reasons = []
  const text = String(content ?? '')

  for (const rule of PRIVACY_TEXT_RULES) {
    if (rule.pattern.test(text)) {
      reasons.push(rule.reason)
    }
  }

  if (Array.isArray(images)) {
    const safeRoots = getSafeImageRoots()
    for (let i = 0; i < images.length; i += 1) {
      const raw = String(images[i] ?? '').trim()
      if (!raw) continue
      if (/^base64:\/\//i.test(raw)) continue
      if (/^https?:\/\//i.test(raw)) {
        if (!isSafeHttpImageUrl(raw)) {
          reasons.push(`第 ${i + 1} 张图片 URL 指向受限内网或非法地址`)
        }
        continue
      }

      // 本地文件路径检查：禁止敏感目录，仅允许安全媒体/沙盒目录且文件存在
      const normalized = raw.replace(/\//g, '\\')
      if (FORBIDDEN_PATH_SEGMENT_RE.test(normalized) || FORBIDDEN_USER_SECRET_RE.test(normalized)) {
        reasons.push(`第 ${i + 1} 张图片路径指向受限敏感目录`)
        continue
      }
      const inSafeRoot = safeRoots.some((root) => isPathInsideDir(normalized, root))
      if (!inSafeRoot) {
        reasons.push(`第 ${i + 1} 张图片路径不在允许的媒体/沙盒目录内`)
        continue
      }
      try {
        const st = fs.statSync(normalized)
        if (!st.isFile()) {
          reasons.push(`第 ${i + 1} 张图片路径不是有效文件`)
        }
      } catch {
        reasons.push(`第 ${i + 1} 张本地图片文件不存在`)
      }
    }
  }

  if (reasons.length > 0) {
    return {
      ok: false,
      code: 'PRIVACY_BLOCKED',
      reasons,
      message: `内容触发隐私保护拦截：${reasons.join('；')}`,
    }
  }
  return { ok: true }
}

function appendJsonlSafe(filePath, record) {
  if (!filePath) return
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8')
  } catch {
    // 留痕失败不影响主流程
  }
}

function truncateText(text, maxLen) {
  const s = String(text ?? '')
  if (s.length <= maxLen) return s
  return `${s.slice(0, maxLen)}...`
}

export function createHands3B({
  transport,
  selfId = '',
  dataDir = '',
  logger = () => {},
  clock = Date.now,
} = {}) {
  const logPath = dataDir ? path.join(dataDir, QZONE_LOG_FILE) : ''
  const selfUin = String(selfId ?? '').trim()

  function logQzone(entry) {
    appendJsonlSafe(logPath, { ts: clock(), ...entry })
  }

  const qzoneFeedsTool = {
    name: 'qzone_feeds',
    description: '读取自己或指定 QQ 号的空间说说列表（动态正文、时间、点赞数、评论数、配图）。不传 uin 时默认读取自己的空间。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        uin: { type: 'string', description: '目标 QQ 号；不传则默认读取自己的空间。' },
        pos: { type: 'integer', minimum: 0, maximum: 1000, description: '分页起始偏移，默认 0。' },
        num: { type: 'integer', minimum: 1, maximum: 30, description: '返回条数，默认 10，最大 30。' },
      },
    },
    async execute(args = {}) {
      try {
        if (!transport || typeof transport.call !== 'function') {
          return { ok: false, code: 'TRANSPORT_UNAVAILABLE', message: 'OneBot 通道未连接' }
        }
        const cleanUin = String(args?.uin ?? '').trim()
        const pos = Number.isFinite(Number(args?.pos)) ? Math.max(0, Math.min(1000, Number(args.pos) | 0)) : 0
        const num = Number.isFinite(Number(args?.num)) ? Math.max(1, Math.min(30, Number(args.num) | 0)) : 10
        const res = await transport.call('get_qzone_feeds', {
          uin: cleanUin,
          pos,
          num,
        })
        const feeds = Array.isArray(res?.feeds) ? res.feeds : []
        const rawHead = String(res?.rawHead ?? res?.raw ?? '')
        if (feeds.length === 0 && (rawHead.includes('"code":-10000') || /无权|权限/.test(rawHead))) {
          return {
            ok: false,
            code: 'QZONE_DENIED_OR_LIMITED',
            uin: cleanUin || selfUin,
            total: res?.total ?? 0,
            message: '该 QQ 空间设置了访问权限，或 QQ 空间接口暂时限流，当前无法读取动态',
          }
        }
        const normalized = feeds.map((f) => ({
          tid: String(f?.tid ?? ''),
          uin: f?.uin ?? '',
          name: String(f?.name ?? ''),
          content: truncateText(f?.content ?? '', 1000),
          created_time: f?.created_time ?? 0,
          abstime: f?.abstime ?? 0,
          like_count: f?.like_count ?? 0,
          comment_count: f?.comment_count ?? 0,
          images: Array.isArray(f?.images) ? f.images : [],
        }))
        return {
          ok: true,
          uin: cleanUin || selfUin,
          total: res?.total ?? normalized.length,
          count: normalized.length,
          feeds: normalized,
        }
      } catch (error) {
        logger(`[qzone_feeds] 失败: ${error?.message ?? error}`)
        return { ok: false, code: 'QZONE_FEEDS_ERROR', message: String(error?.message ?? error) }
      }
    },
  }

  const qzonePublishTool = {
    name: 'qzone_publish',
    description:
      '发 QQ 空间说说。除严格保护隐私（绝不透露自己/主人/他人的手机号、身份证、邮箱、详细住址、私密对话秘密、密钥或系统内部路径）外，题材、频率、字数、情绪风格完全自由。支持配图与选择可见范围（ugc_right: 1=公开默认，4=好友可见，64=仅自己可见）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['content'],
      properties: {
        content: { type: 'string', description: '说说正文内容。' },
        images: {
          type: 'array',
          maxItems: 9,
          items: { type: 'string' },
          description: '可选配图列表（最多 9 张），支持 http(s) 图片 URL、base64:// 或沙盒内本地图片路径。',
        },
        ugc_right: {
          type: 'integer',
          enum: [1, 4, 64],
          description: '可见范围：1=所有人可见（默认），4=好友可见，64=仅自己可见。',
        },
      },
    },
    async execute(args = {}) {
      try {
        if (!transport || typeof transport.call !== 'function') {
          return { ok: false, code: 'TRANSPORT_UNAVAILABLE', message: 'OneBot 通道未连接' }
        }
        const content = String(args?.content ?? '').trim()
        if (!content) {
          return { ok: false, code: 'EMPTY_CONTENT', message: '说说内容不能为空' }
        }
        const images = Array.isArray(args?.images)
          ? args.images.slice(0, 9).map((x) => String(x ?? '').trim()).filter(Boolean)
          : []
        const privacy = checkQzonePrivacy(content, images)
        if (!privacy.ok) {
          logQzone({
            action: 'publish',
            tid: '',
            uin: selfUin,
            ugcRight: args?.ugc_right ?? 1,
            contentLen: content.length,
            preview: content.slice(0, 80),
            imageCount: images.length,
            ok: false,
            code: privacy.code,
          })
          return privacy
        }

        const payload = { content }
        if (images.length > 0) payload.images = images
        if (args?.ugc_right !== undefined && args?.ugc_right !== null) {
          payload.ugc_right = Number(args.ugc_right)
        }

        const res = await transport.call('send_qzone_msg', payload)
        const success = res?.ok !== false && (Boolean(res?.tid) || res?.code === 0)
        const ugcRight = payload.ugc_right ?? 1
        logQzone({
          action: 'publish',
          tid: String(res?.tid ?? ''),
          uin: selfUin,
          ugcRight,
          contentLen: content.length,
          preview: content.slice(0, 80),
          imageCount: images.length,
          ok: success,
        })
        if (!success) {
          return {
            ok: false,
            code: 'QZONE_PUBLISH_FAILED',
            qzoneCode: res?.code ?? null,
            message: res?.message || '说说发布失败',
          }
        }
        return {
          ok: true,
          tid: String(res?.tid ?? ''),
          ugc_right: ugcRight,
          imageCount: images.length,
          message: '说说发布成功',
        }
      } catch (error) {
        logger(`[qzone_publish] 失败: ${error?.message ?? error}`)
        return { ok: false, code: 'QZONE_PUBLISH_ERROR', message: String(error?.message ?? error) }
      }
    },
  }

  const qzoneLikeTool = {
    name: 'qzone_like',
    description: '给 QQ 空间说说点赞或取消赞。需要传入说说的 tid；若给好友说说点赞，建议同时传入对方 QQ 号 uin。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['tid'],
      properties: {
        tid: { type: 'string', description: '说说 ID（可从 qzone_feeds 获取）。' },
        uin: { type: 'string', description: '说说作者 QQ 号；不传或传自己 QQ 号则按自己的说说处理。' },
        abstime: { type: 'integer', description: '说说创建时间戳（可选，从 qzone_feeds 获取）。' },
        unlike: { type: 'boolean', description: 'true 表示取消赞，默认 false 表示点赞。' },
      },
    },
    async execute(args = {}) {
      try {
        if (!transport || typeof transport.call !== 'function') {
          return { ok: false, code: 'TRANSPORT_UNAVAILABLE', message: 'OneBot 通道未连接' }
        }
        const tid = String(args?.tid ?? '').trim()
        if (!tid) {
          return { ok: false, code: 'MISSING_TID', message: '缺少说说 tid' }
        }
        const cleanUin = String(args?.uin ?? '').trim()
        const unlike = Boolean(args?.unlike)
        let res
        if (!unlike && cleanUin && selfUin && cleanUin !== selfUin) {
          // 绕过 Anchor like_qzone 对非自己空间 unikey 误用 self 的问题
          res = await transport.call('qzone_like', {
            tid,
            unikey: `http://user.qzone.qq.com/${cleanUin}/mood/${tid}`,
          })
        } else {
          res = await transport.call(unlike ? 'unlike_qzone' : 'like_qzone', {
            tid,
            uin: cleanUin,
            abstime: Number(args?.abstime) || 0,
          })
        }
        const ok = res?.ok !== false
        logQzone({
          action: unlike ? 'unlike' : 'like',
          tid,
          uin: cleanUin || selfUin,
          ugcRight: null,
          contentLen: 0,
          preview: '',
          imageCount: 0,
          ok,
        })
        return ok
          ? { ok: true, tid, action: unlike ? 'unlike' : 'like' }
          : { ok: false, code: 'QZONE_LIKE_FAILED', message: res?.raw || '空间点赞失败' }
      } catch (error) {
        logger(`[qzone_like] 失败: ${error?.message ?? error}`)
        return { ok: false, code: 'QZONE_LIKE_ERROR', message: String(error?.message ?? error) }
      }
    },
  }

  const qzoneCommentTool = {
    name: 'qzone_comment',
    description: '在自己或好友的 QQ 空间说说下发表评论。同样仅需遵守隐私保护边界。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['tid', 'content'],
      properties: {
        tid: { type: 'string', description: '说说 ID（可从 qzone_feeds 获取）。' },
        content: { type: 'string', description: '评论正文。' },
        uin: { type: 'string', description: '说说作者 QQ 号；不传则默认自己的空间。' },
      },
    },
    async execute(args = {}) {
      try {
        if (!transport || typeof transport.call !== 'function') {
          return { ok: false, code: 'TRANSPORT_UNAVAILABLE', message: 'OneBot 通道未连接' }
        }
        const tid = String(args?.tid ?? '').trim()
        const content = String(args?.content ?? '').trim()
        if (!tid || !content) {
          return { ok: false, code: 'MISSING_PARAMS', message: '评论需要同时提供 tid 和 content' }
        }
        const privacy = checkQzonePrivacy(content)
        if (!privacy.ok) {
          logQzone({
            action: 'comment',
            tid,
            uin: String(args?.uin ?? '').trim() || selfUin,
            ugcRight: null,
            contentLen: content.length,
            preview: content.slice(0, 80),
            imageCount: 0,
            ok: false,
            code: privacy.code,
          })
          return privacy
        }
        const cleanUin = String(args?.uin ?? '').trim()
        const res = await transport.call('comment_qzone', {
          tid,
          content,
          uin: cleanUin,
        })
        const ok = res?.ok !== false
        logQzone({
          action: 'comment',
          tid,
          uin: cleanUin || selfUin,
          ugcRight: null,
          contentLen: content.length,
          preview: content.slice(0, 80),
          imageCount: 0,
          ok,
        })
        return ok
          ? { ok: true, tid, message: '评论发送成功' }
          : { ok: false, code: 'QZONE_COMMENT_FAILED', message: res?.raw || '评论发送失败' }
      } catch (error) {
        logger(`[qzone_comment] 失败: ${error?.message ?? error}`)
        return { ok: false, code: 'QZONE_COMMENT_ERROR', message: String(error?.message ?? error) }
      }
    },
  }

  const qzoneDeleteTool = {
    name: 'qzone_delete',
    description: '删除自己之前发过的 QQ 空间说说。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['tid'],
      properties: {
        tid: { type: 'string', description: '要删除的说说 tid。' },
      },
    },
    async execute(args = {}) {
      try {
        if (!transport || typeof transport.call !== 'function') {
          return { ok: false, code: 'TRANSPORT_UNAVAILABLE', message: 'OneBot 通道未连接' }
        }
        const tid = String(args?.tid ?? '').trim()
        if (!tid) {
          return { ok: false, code: 'MISSING_TID', message: '缺少要删除的说说 tid' }
        }
        const res = await transport.call('delete_qzone_msg', { tid })
        const ok = res?.ok !== false
        logQzone({
          action: 'delete',
          tid,
          uin: selfUin,
          ugcRight: null,
          contentLen: 0,
          preview: '',
          imageCount: 0,
          ok,
        })
        return ok
          ? { ok: true, tid, message: '说说已删除' }
          : { ok: false, code: 'QZONE_DELETE_FAILED', message: res?.raw || '删除说说失败' }
      } catch (error) {
        logger(`[qzone_delete] 失败: ${error?.message ?? error}`)
        return { ok: false, code: 'QZONE_DELETE_ERROR', message: String(error?.message ?? error) }
      }
    },
  }

  return {
    tools: [qzoneFeedsTool, qzonePublishTool, qzoneLikeTool, qzoneCommentTool, qzoneDeleteTool],
    checkQzonePrivacy,
  }
}
