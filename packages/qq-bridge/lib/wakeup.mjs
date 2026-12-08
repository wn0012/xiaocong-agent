/**
 * P0-2 唤醒门 + 旁听缓冲 + 去重。
 *
 * 群里只有三种消息能进 DSH：
 *   1) message 段里有 at 且 qq === selfId
 *   2) 文本里整词出现她的名字（botNames）
 *   3) reply 段指向的 message_id 是她发过的
 * 其余消息不进 DSH，只进旁听环形缓冲（默认每会话 1000 条）。
 *
 * 额外保留 AstrBot 的一个否决规则：如果第一个消息段是 At 但不是 At 她，
 * 即使后面又叫了名字，也否决唤醒（防止"@别人顺便提她"）。
 */

export const DEFAULT_NAME_STOP_WORDS = [
  '小丛林',
  '丛林',
  '草丛',
  '丛书',
  '丛生',
  '花丛',
  '树丛',
  '灌木丛',
  '丛集',
  '丛刊',
  '丛谈',
];

function isBoundaryChar(ch) {
  if (!ch) return true;
  return /[\s\p{P}\p{S}]/u.test(ch);
}

function coveredByStopWord(text, index, name, stopWords) {
  const end = index + name.length;
  for (const stop of stopWords) {
    if (stop.length <= name.length || !stop.includes(name)) continue;
    let pos = text.indexOf(stop);
    while (pos !== -1) {
      if (pos <= index && end <= pos + stop.length) return true;
      pos = text.indexOf(stop, pos + 1);
    }
  }
  return false;
}

/**
 * 整词匹配（CJK 没有空格，用近似规则）：
 *  - 多字别名：默认按整词命中；若命中位置落在更长的 stopWord（如"小丛林"）里则不算。
 *  - 单字别名：必须前后都是边界（空白/标点/符号/句首句尾），否则"草丛"会误唤醒。
 *  - 长别名优先，避免 "小丛" 与 "丛" 重复计数。
 *
 * @param {string} text
 * @param {string[]} names
 * @param {string[]} stopWords
 */
export function matchesBotName(text, names = [], stopWords = DEFAULT_NAME_STOP_WORDS) {
  const haystack = String(text ?? '').normalize('NFKC').toLowerCase();
  if (!haystack) return false;

  const aliases = [...new Set((names ?? []).map((n) => String(n ?? '').normalize('NFKC').toLowerCase()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  const stops = (stopWords ?? []).map((n) => String(n).normalize('NFKC').toLowerCase()).filter(Boolean);

  for (const name of aliases) {
    let index = haystack.indexOf(name);
    while (index !== -1) {
      const end = index + name.length;
      if (!coveredByStopWord(haystack, index, name, stops)) {
        if (name.length >= 2) return true;
        if (isBoundaryChar(haystack[index - 1]) && isBoundaryChar(haystack[end])) return true;
      }
      index = haystack.indexOf(name, index + 1);
    }
  }
  return false;
}

/**
 * @param {object} msg  normalizeMessageEvent 的结果
 * @param {object} config
 * @param {{botMessageIds?: {has: (id: string) => boolean}}} state
 * @returns {{wake: boolean, reasons: string[], veto: string|null}}
 */
export function evaluateWakeup(msg, config, state = {}) {
  if (msg.messageType === 'private') {
    return { wake: true, reasons: ['private'], veto: null };
  }

  if (msg.messageType !== 'group') {
    return { wake: false, reasons: [], veto: 'not_a_chat_message' };
  }

  const selfId = String(config.selfId);
  const first = msg.segments[0];
  if (first?.type === 'at' && String(first.data?.qq ?? '') !== selfId) {
    // AstrBot WakingCheckStage 的否决规则：第一个 at 不是她 → 本条不唤醒。
    return { wake: false, reasons: [], veto: 'first_at_not_self' };
  }

  const reasons = [];
  if (msg.atTargets.includes(selfId)) reasons.push('at');
  if (msg.replyToId && state.botMessageIds?.has?.(String(msg.replyToId))) reasons.push('reply');
  if (matchesBotName(msg.text, config.botNames, config.nameStopWords)) reasons.push('name');

  return { wake: reasons.length > 0, reasons, veto: null };
}

/** 环形缓冲：按会话 key（qq:g<群号> / qq:u<uin>）各存一份。 */
export class RingBuffer {
  constructor(capacity = 1000) {
    this.capacity = Math.max(1, Number(capacity) || 1000);
    this.buckets = new Map();
  }

  #bucket(key) {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { items: [], start: 0 };
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  push(key, item) {
    const bucket = this.#bucket(key);
    if (bucket.items.length < this.capacity) {
      bucket.items.push(item);
    } else {
      bucket.items[bucket.start] = item;
      bucket.start = (bucket.start + 1) % this.capacity;
    }
    return this.size(key);
  }

  size(key) {
    return this.buckets.get(key)?.items.length ?? 0;
  }

  toArray(key) {
    const bucket = this.buckets.get(key);
    if (!bucket) return [];
    const { items, start } = bucket;
    if (items.length < this.capacity) return items.slice();
    return [...items.slice(start), ...items.slice(0, start)];
  }

  /** 供以后 E10 移植时打包注入，读走即清空。 */
  drain(key) {
    const items = this.toArray(key);
    this.buckets.delete(key);
    return items;
  }

  total() {
    let sum = 0;
    for (const bucket of this.buckets.values()) sum += bucket.items.length;
    return sum;
  }

  keys() {
    return [...this.buckets.keys()];
  }
}

/**
 * 去重：优先 message_id（OneBot 重连会重投同一条）；
 * 没有 message_id 时才退化为"会话+发送人+文本"的短窗指纹。
 */
export class MessageDeduper {
  constructor({ ttlMs = 10 * 60 * 1000, max = 5000, now = Date.now } = {}) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.now = now;
    this.seen = new Map();
  }

  #prune(now) {
    if (this.seen.size <= this.max) return;
    const cutoff = now - this.ttlMs;
    for (const [key, at] of this.seen) {
      if (at < cutoff) this.seen.delete(key);
    }
    while (this.seen.size > this.max) {
      const oldest = this.seen.keys().next().value;
      this.seen.delete(oldest);
    }
  }

  isDuplicate(msg) {
    const now = this.now();
    const key = msg.messageId
      ? `id:${msg.messageType}:${msg.groupId ?? ''}:${msg.messageId}`
      : `fp:${msg.messageType}:${msg.groupId ?? ''}:${msg.senderUin}:${String(msg.text).slice(0, 200)}`;
    const hit = this.seen.get(key);
    if (hit !== undefined && now - hit <= this.ttlMs) {
      return true;
    }
    this.seen.set(key, now);
    this.#prune(now);
    return false;
  }
}

/** 她发出去的消息 id 集合，用于识别"回复她"。容量有限，旧的自动淘汰。 */
export class BotMessageIndex {
  constructor(max = 500) {
    this.max = max;
    this.set = new Set();
    this.order = [];
  }

  add(id) {
    const value = String(id);
    if (!value) return;
    if (this.set.has(value)) return;
    this.set.add(value);
    this.order.push(value);
    while (this.order.length > this.max) {
      this.set.delete(this.order.shift());
    }
  }

  has(id) {
    return this.set.has(String(id));
  }

  get size() {
    return this.set.size;
  }
}
