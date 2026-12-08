const PLACEHOLDER_RE = /\[(?:图片|表情|语音|视频|文件|卡片|转发消息|空消息|分享卡片[^\]]*)\]/g;

/**
 * 归一化引用正文：剥离消息段占位符与所有空白，便于跨协议字段做文本比对。
 *
 * @param {string} s
 * @returns {string}
 */
export function normalizeQuoteText(s) {
  return String(s ?? '')
    .replace(PLACEHOLDER_RE, '')
    .replace(/\s+/gu, '');
}

function normalizeUin(val) {
  const s = String(val ?? '').trim();
  return /^\d+$/.test(s) ? s : '';
}

function nameMatchesEntry(entry, replyName, selfNames) {
  const rn = String(replyName ?? '').trim();
  if (!rn) return false;
  const dn = String(entry?.displayName ?? '').trim();
  if (dn && dn === rn) return true;
  if (entry?.isSelf === true && selfNames?.has?.(rn)) return true;
  return false;
}

function identityMatchesEntry(entry, { replyUin, replyName, selfNames }) {
  if (replyUin) {
    return String(entry?.senderUin ?? '').trim() === replyUin;
  }
  return nameMatchesEntry(entry, replyName, selfNames);
}

function textMatchesEntry(entryText, nt) {
  const et = normalizeQuoteText(entryText);
  if (!et) return false;
  if (et === nt) return true;
  return et.length >= 6 && nt.length >= 6 && (et.startsWith(nt) || nt.startsWith(et));
}

/**
 * 从历史消息缓存（旧 -> 新）中倒序定位被引用的原始条目。
 * 优先使用 replyUin（QQ 号）精确定位发送者，无 replyUin 时退回昵称匹配。
 *
 * @param {Array<object>} entries
 * @param {{
 *   conversationKey?: string,
 *   replyText?: string,
 *   replyName?: string,
 *   replyUin?: string,
 *   selfId?: string|number,
 *   selfNames?: Set<string>,
 *   isPrivate?: boolean,
 * }} opts
 * @returns {object|null}
 */
export function findQuotedEntry(entries, opts = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const { conversationKey, replyText, replyName, selfNames, isPrivate } = opts;
  const rUin = normalizeUin(opts.replyUin);
  const sId = String(opts.selfId ?? '').trim();
  const nt = normalizeQuoteText(replyText);

  if (nt) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (!entry || entry.conversationKey !== conversationKey) continue;
      if (textMatchesEntry(entry.text, nt) && identityMatchesEntry(entry, { replyUin: rUin, replyName, selfNames })) {
        return entry;
      }
    }
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (!entry || entry.conversationKey !== conversationKey) continue;
      if (textMatchesEntry(entry.text, nt)) {
        return entry;
      }
    }
    return null;
  }

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry || entry.conversationKey !== conversationKey) continue;
    if (
      Array.isArray(entry.images) &&
      entry.images.length > 0 &&
      identityMatchesEntry(entry, { replyUin: rUin, replyName, selfNames })
    ) {
      return entry;
    }
  }

  if (isPrivate) {
    const rn = String(replyName ?? '').trim();
    const wantSelf = rUin ? Boolean(sId && rUin === sId) : Boolean(rn && selfNames?.has?.(rn));
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (!entry || entry.conversationKey !== conversationKey) continue;
      if (Array.isArray(entry.images) && entry.images.length > 0 && Boolean(entry.isSelf) === wantSelf) {
        return entry;
      }
    }
  }

  return null;
}

/**
 * 缓存未命中时，基于 Anchor reply 段自带字段构造内联引用信息。
 * 有 replyUin 时按 QQ 号判断是否为本人，否则退回昵称兜底。
 *
 * @param {{ replyText?: string, replyName?: string, replyUin?: string, selfId?: string|number, selfNames?: Set<string> }} input
 * @returns {{ fromSelf: boolean, name: string, uin: string, text: string }}
 */
export function buildInlineQuote({ replyText, replyName, replyUin, selfId, selfNames } = {}) {
  const name = String(replyName ?? '').trim();
  const uin = normalizeUin(replyUin);
  const sId = String(selfId ?? '').trim();
  const fromSelf = uin ? Boolean(sId && uin === sId) : Boolean(name && selfNames?.has?.(name));
  return {
    fromSelf,
    name,
    uin,
    text: String(replyText ?? ''),
  };
}

/**
 * 群聊中引用了她自己的消息时，触发唤醒（除非已被前置规则明确否决）。
 *
 * @param {object} wake
 * @param {object|null} quote
 * @returns {object}
 */
export function applyQuotedSelfWake(wake, quote) {
  if (!wake || wake.veto) return wake;
  if (quote?.fromSelf !== true) return wake;
  if (wake.wake && Array.isArray(wake.reasons) && wake.reasons.includes('reply')) {
    return wake;
  }
  return {
    ...wake,
    wake: true,
    reasons: [...new Set([...(wake.reasons ?? []), 'reply'])],
  };
}
