/**
 * P0-3 发言闸：生成 ≠ 发言。
 *
 * 桥拿到 DSH 的回复后必须先过三道：
 *   1) 去掉思考块/工具调用记录后，正文非空；
 *   2) 没有 [SILENT] 之类的静默标记；
 *   3) 配额允许（每分钟/每小时）。
 * 任何一条不满足 → 记 silent，不调用 send_*_msg。
 */

export function stripNonContent(raw) {
  let text = String(raw ?? '');
  text = text.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
  text = text.replace(/<analysis>[\s\S]*?<\/analysis>/gi, '');
  text = text.replace(/^\s*\[(?:tool_call|tool|工具调用|TOOL)\b[^\n]*$/gim, '');
  text = text.replace(/^\s*(?:tool_call|工具调用)\s*[:：].*$/gim, '');
  return text.replace(/\u200b/g, '').trim();
}

/**
 * 滑动窗口配额：**按会话分桶** + 主人豁免。
 *
 * 2026-11-28 甲方口径：
 *   · 群聊和私聊各自算配额，不互相挤占（原来是全局一个池子）；
 *   · 主人（ownerUins）不受 perMinute/perHour 限制，只受"每分钟硬顶"防刷屏。
 *
 * 向后兼容：`canSend(now)` / `status(now)` / `record(now)` 传数字仍然可用，
 * 等价于全局桶 `'*'`（现有测试与调用点不用改）。
 */
export class ReplyQuota {
  constructor({ perMinute = 3, perHour = 20, ownerPerMinute = 4, ownerPerHour = Infinity, now = Date.now, maxKeys = 512 } = {}) {
    this.perMinute = Math.max(1, Number(perMinute) || 3);
    this.perHour = Math.max(1, Number(perHour) || 20);
    this.ownerPerMinute = Math.max(1, Number(ownerPerMinute) || 4);
    this.ownerPerHour = Number(ownerPerHour) > 0 ? Number(ownerPerHour) : Infinity;
    this.now = typeof now === 'function' ? now : Date.now;
    this.maxKeys = Math.max(1, Number(maxKeys) || 512);
    /** @type {Map<string, number[]>} key → 外发时间戳 */
    this.stampsByKey = new Map();
  }

  /** 兼容两种调用风格：status(now) 与 status(key, now)。 */
  #args(first, second) {
    if (typeof first === 'number' && second === undefined) return { key: '*', now: first };
    const key = first === undefined || first === null ? '*' : String(first);
    return { key: key || '*', now: second === undefined ? this.now() : second };
  }

  #stamps(key, now) {
    let stamps = this.stampsByKey.get(key);
    if (!stamps) {
      stamps = [];
      this.stampsByKey.set(key, stamps);
    }
    const cutoff = now - 3_600_000;
    let drop = 0;
    while (drop < stamps.length && stamps[drop] < cutoff) drop += 1;
    if (drop > 0) stamps.splice(0, drop);
    // 键太多时丢掉最旧的（Map 保序）
    while (this.stampsByKey.size > this.maxKeys) {
      const oldest = this.stampsByKey.keys().next().value;
      if (oldest === key) break;
      this.stampsByKey.delete(oldest);
    }
    return stamps;
  }

  status(first, second) {
    const { key, now } = this.#args(first, second);
    const stamps = this.#stamps(key, now);
    let minute = 0;
    let hour = 0;
    for (const stamp of stamps) {
      hour += 1;
      if (stamp >= now - 60_000) minute += 1;
    }
    return { key, minute, hour, perMinute: this.perMinute, perHour: this.perHour, ownerPerMinute: this.ownerPerMinute };
  }

  /**
   * 能不能发。
   * @param {string|number} [first] key（或 now，兼容旧调用）
   * @param {{now?:number, owner?:boolean}} [options]
   */
  canSend(first, options = {}) {
    const { key, now } = this.#args(first, options.now);
    const status = this.status(key, now);
    if (options.owner === true) {
      // 主人：只受每分钟硬顶（防刷屏），不受每小时配额
      return status.minute < this.ownerPerMinute && status.hour < this.ownerPerHour;
    }
    return status.minute < this.perMinute && status.hour < this.perHour;
  }

  record(first, second) {
    const { key, now } = this.#args(first, second);
    this.#stamps(key, now).push(now);
  }

  reset(key) {
    if (key === undefined) this.stampsByKey.clear();
    else this.stampsByKey.delete(String(key));
  }
}

/** 长回复按 QQ 单条上限切开，优先在换行处切。 */
export function splitText(text, maxChars = 1800) {
  const max = Math.max(100, Number(maxChars) || 1800);
  const value = String(text ?? '');
  if (value.length <= max) return value ? [value] : [];

  const chunks = [];
  let rest = value;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < Math.floor(max * 0.5)) cut = max;
    const head = rest.slice(0, cut).trim();
    if (head) chunks.push(head);
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest.trim()) chunks.push(rest.trim());
  return chunks;
}

/**
 * @param {{raw: string, config: object, quota: ReplyQuota, now?: number, key?: string, owner?: boolean}} input
 *        key   = 会话键（群/私聊各算一份配额；不传 = 全局桶）
 *        owner = 是不是主人（主人只受每分钟硬顶，不受每小时配额）
 * @returns {{speak: boolean, reason: string, text: string, chunks: string[]}}
 */
export function decideSpeak({ raw, config, quota, now = Date.now(), key = '*', owner = false }) {
  const marker = String(config.quietMarker ?? '[SILENT]');
  const text = stripNonContent(raw);

  if (!text) {
    return { speak: false, reason: 'empty', text: '', chunks: [] };
  }

  // 只要出现静默标记就视为沉默（保守：宁可不发，也不把"半句+[SILENT]"发出去）。
  if (text.includes(marker)) {
    return { speak: false, reason: 'quiet-marker', text: '', chunks: [] };
  }
  const kept = text;

  const ownerBypass = owner === true && config.ownerUnlimited !== false;
  if (quota && !quota.canSend(key, { now, owner: ownerBypass })) {
    const status = quota.status(key, now);
    const limit = ownerBypass ? status.ownerPerMinute : status.perMinute;
    const reason = status.minute >= limit ? 'quota:perMinute' : 'quota:perHour';
    return { speak: false, reason, text: kept, chunks: [] };
  }

  return {
    speak: true,
    reason: 'ok',
    text: kept,
    chunks: splitText(kept, config.maxReplyChars ?? 1800),
  };
}
