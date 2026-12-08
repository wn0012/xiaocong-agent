// lib/group-addressing.mjs —— QQ 群聊“两层自然隔离”纯函数模块（零外部依赖）

/**
 * 去掉空白、标点符号、`[图片]`/`[表情]` 等占位符后的有效汉字/字母/数字长度。
 *
 * @param {string} text
 * @returns {number}
 */
export function extractEffectiveTextLen(text) {
  const cleaned = String(text ?? '')
    .replace(/\[[^\]]{1,24}\]/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '')
  return cleaned.length
}

/**
 * 判断非显式唤醒消息是否过短而不适合主动插话。
 *
 * - `mode === 'cold'` 时有效长度 `< 6` 返回 `true`
 * - `mode === 'other_continue'` 时有效长度 `< 4` 返回 `true`
 *
 * @param {string} text
 * @param {'cold'|'other_continue'|string} mode
 * @returns {boolean}
 */
export function isTooShortForUnsolicited(text, mode) {
  const len = extractEffectiveTextLen(text)
  if (mode === 'cold') return len < 6
  if (mode === 'other_continue') return len < 4
  return false
}

/**
 * 判定群聊消息是否明显在找其他人说话（硬否决）。
 *
 * @param {object} envelope
 * @param {{
 *   selfId?: string|number,
 *   botNames?: string[],
 *   recentSpeakers?: string[],
 *   fromSelf?: boolean,
 * }} [options]
 * @returns {{ toOther: boolean, reason: string|null, target?: string }}
 */
export function isAddressedToOther(envelope, { selfId, botNames = [], recentSpeakers = [], fromSelf } = {}) {
  if (!envelope || envelope.messageType !== 'group') {
    return { toOther: false, reason: null }
  }

  const selfIdStr = selfId != null ? String(selfId).trim() : ''
  const atTargets = Array.isArray(envelope.atTargets)
    ? envelope.atTargets.map((item) => String(item ?? '').trim()).filter(Boolean)
    : []

  // 硬否决 1：@别人（atTargets 非空且不含 selfId）
  if (atTargets.length > 0 && (!selfIdStr || !atTargets.includes(selfIdStr))) {
    return { toOther: true, reason: 'at_other' }
  }

  // 硬否决 2：引用回复别人（存在 replyToId 或 replyTo，且引用消息不是自己发的）
  const hasReply = Boolean(envelope.replyToId || envelope.replyTo)
  const resolvedFromSelf = fromSelf !== undefined ? fromSelf : envelope.fromSelf
  if (hasReply && resolvedFromSelf === false) {
    return { toOther: true, reason: 'reply_other' }
  }

  // 硬否决 3：明显呼唤近期其他活跃群友（前 12 字符内包含群友名字或叠字变体，且整句未提及 botNames）
  const rawText = String(envelope.text ?? '')
  const trimmedText = rawText.trimStart()
  if (!trimmedText) {
    return { toOther: false, reason: null }
  }

  const botNameList = (Array.isArray(botNames) ? botNames : [])
    .map((n) => String(n ?? '').trim())
    .filter(Boolean)
  const lowerFull = rawText.toLowerCase()
  const mentionsBot = botNameList.some((bn) => lowerFull.includes(bn.toLowerCase()))
  if (mentionsBot) {
    return { toOther: false, reason: null }
  }

  const senderName = String(envelope.displayName ?? envelope.senderName ?? '').trim()
  const head = trimmedText.slice(0, 12)
  const headLower = head.toLowerCase()

  const speakers = Array.isArray(recentSpeakers) ? recentSpeakers : []
  for (const rawSpeaker of speakers) {
    const name = String(rawSpeaker ?? '').trim()
    if (!name) continue
    if (senderName && name === senderName) continue
    if (botNameList.some((bn) => bn.toLowerCase() === name.toLowerCase())) continue
    if (extractEffectiveTextLen(name) < 2) continue

    const doubled = name + name.slice(-1)
    const nameLower = name.toLowerCase()
    const doubledLower = doubled.toLowerCase()
    if (headLower.includes(nameLower) || headLower.includes(doubledLower)) {
      return { toOther: true, reason: 'call_other_speaker', target: name }
    }
  }

  return { toOther: false, reason: null }
}
