/**
 * 会话专注窗口（focus window）——纯状态机，零依赖，不碰网络 / 不碰 DSH。
 *
 * 设计稿：会话专注窗口状态机设计（v1）
 *
 * 解决的问题：现在的桥"每条都要 @ 才理人"。有人 @ 她 / 回复她之后，接下来几句
 * 不该再叫一次。于是开一个窗口：
 *
 *   有人 @/叫她/回复她 → open()   → 窗口内该人的消息免 @
 *   她回一次           → consume() → 扣线程额度 + 滑动续期（顺带 touch 语义）
 *   她只是被叫醒没回   → touch()   → 滑动续期（不扣额度）
 *   主人插话           → suspend() → 当前窗口挂起（不关，10 分钟内可 resume）
 *   到期 / 额度空 / 她收尾 / 被抢 → close()，tick() 负责回收到期窗口
 *
 * 三条设计红线（实现里都落地了）：
 *   1. **绑定"人"不绑"群"**：thread = `${conversationKey}#${senderUin}`；
 *      同群不同人各有一个窗口，只有窗口主人的消息免 @。
 *   2. **同群最多 maxConcurrent（默认 2）个活跃窗口**：第三个进来按关系优先级
 *      （owner > close > friend > group > none）抢，被抢的窗口记 `superseded`，
 *      10 分钟内可 resume。
 *   3. **可以停，但不能凭空消失**：额度耗尽 / TTL 将尽时 `check()` 会给出
 *      `closeHint`（`quota_exhausted` | `ttl_expiring`），供上层说一句收尾再关。
 *
 * 时间：**所有方法只认调用方传入的 `now`（毫秒时间戳）**；不传才回落到构造时给的
 * `clock`（默认 `Date.now`）。模块内部不直接读 `Date.now()`，因此全部可单测。
 *
 * 防御：任何入参（undefined / null / NaN / 未知 thread / 未知 tier）都**不抛错**，
 * 只返回 `{ ok:false, reason:'...' }` 之类的保守结果。
 */

const MINUTE = 60_000;

/** 关系档 → 额度 / 时长 / 每分钟硬顶（数值来自设计稿 §三，勿随意改）。 */
export const DEFAULT_TIER_TABLE = {
  owner: { quota: Infinity, ttlMin: 30, maxTtlMin: 60, perMinuteCap: 4, unlimited: true },
  close: { quota: 20, ttlMin: 20, maxTtlMin: 40, perMinuteCap: 4, unlimited: false },
  friend: { quota: 12, ttlMin: 15, maxTtlMin: 30, perMinuteCap: 3, unlimited: false },
  group: { quota: 8, ttlMin: 10, maxTtlMin: 20, perMinuteCap: 3, unlimited: false },
  none: { quota: 3, ttlMin: 5, maxTtlMin: 10, perMinuteCap: 2, unlimited: false },
};

/** 关系优先级：数值越大越能抢窗口。 */
export const TIER_PRIORITY = { none: 0, group: 1, friend: 2, close: 3, owner: 4 };

/** 允许的档位名（含常见别名，方便桥那边直接传中文/英文）。 */
export const TIER_ALIASES = {
  owner: 'owner',
  主人: 'owner',
  主子: 'owner',

  close: 'close',
  intimate: 'close',
  亲近: 'close',
  很亲近: 'close',
  亲密: 'close',

  friend: 'friend',
  acquaintance: 'friend',
  熟人: 'friend',
  朋友: 'friend',

  group: 'group',
  member: 'group',
  groupmate: 'group',
  同群: 'group',
  群: 'group',
  群友: 'group',

  none: 'none',
  stranger: 'none',
  unknown: 'none',
  default: 'none',
  无档: 'none',
  陌生: 'none',
  陌生人: 'none',
};

/** 统一的关闭原因（枚举外的值会回落到 self_closed，不抛错）。 */
export const CLOSE_REASONS = Object.freeze([
  'ttl_expired',
  'quota_exhausted',
  'self_closed',
  'superseded',
]);
const CLOSE_REASON_SET = new Set(CLOSE_REASONS);

/** thread 键：会话 + 发送者。任一缺失 → null（调用方据此返回 invalid_target）。 */
export function threadKeyFor(conversationKey, senderUin) {
  const conv = String(conversationKey ?? '').trim();
  const uin = String(senderUin ?? '').trim();
  if (!conv || !uin) return null;
  return `${conv}#${uin}`;
}

/** 从 thread 键反推会话键（'qq:g1#10001' → 'qq:g1'）。 */
export function conversationKeyOf(thread) {
  const raw = String(thread ?? '').trim();
  const at = raw.lastIndexOf('#');
  return at > 0 ? raw.slice(0, at) : null;
}

/** 从 thread 键反推发送者 uin。 */
export function senderUinOf(thread) {
  const raw = String(thread ?? '').trim();
  const at = raw.lastIndexOf('#');
  return at > 0 && at < raw.length - 1 ? raw.slice(at + 1) : null;
}

/**
 * 把任意输入归一成档位名。
 * @returns {'owner'|'close'|'friend'|'group'|'none'|'auto'|'unknown'}
 *   null/undefined/空串/'auto' → 'auto'（交给场景推断，见 FocusWindows#resolveTier）
 *   命中别名 → 正式档位名；认不出 → 'unknown'（上层回落 none，不抛错）
 */
export function normalizeTier(value) {
  if (value === null || value === undefined) return 'auto';
  const raw = String(value).trim().toLowerCase();
  if (!raw) return 'auto';
  if (raw === 'auto') return 'auto';
  return TIER_ALIASES[raw] ?? 'unknown';
}

/**
 * 关系分（0..1，由 xiaocong-mind 给）→ 档位。
 * 阈值是建议值（设计稿只钉了"群内首互动 0.35 → 同群、私聊首互动 0.15 → 无档"），
 * 调用方要调就自己传 ownerUins / tier。
 */
export function tierFromScore(score, { owner = false } = {}) {
  if (owner) return 'owner';
  const n = Number(score);
  if (!Number.isFinite(n)) return 'none';
  const value = Math.min(1, Math.max(0, n));
  if (value >= 0.75) return 'close';
  if (value >= 0.5) return 'friend';
  if (value >= 0.25) return 'group';
  return 'none';
}

/**
 * 场景默认档（"陌生人档修正"）：群里被 @ 的人默认是**同群档**，不是陌生档。
 *   'group' 群内首次互动 → group
 *   'private' 私聊首次互动 → none
 */
export function defaultTierForScene(scene) {
  const raw = String(scene ?? '').trim().toLowerCase();
  if (raw === 'group' || raw === 'qq:group') return 'group';
  return 'none';
}

/** 深夜判定：hour >= nightStartHour(23) 或 hour < nightEndHour(7)。 */
export function isNightAt(now, { nightStartHour = 23, nightEndHour = 7 } = {}) {
  const ts = Number(now);
  if (!Number.isFinite(ts)) return false;
  const hour = new Date(ts).getHours();
  return hour >= nightStartHour || hour < nightEndHour;
}

const clampPositive = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/* ------------------------------------------------------------------ 状态机 */

export class FocusWindows {
  /**
   * @param {object} [options]
   * @param {number} [options.maxConcurrent=2]      同一会话最多几个活跃窗口
   * @param {number} [options.maxWindows=256]       整个实例最多缓存多少窗口（防无限增长）
   * @param {number} [options.maxGraveyard=128]     已关闭（superseded）窗口的保留上限
   * @param {number} [options.suspendRecoverMs=600000] 挂起后多久内可恢复（10 分钟）
   * @param {number} [options.resumeRecoverMs=600000]  被抢后多久内可恢复（10 分钟）
   * @param {number} [options.perMinuteWindowMs=60000] 每分钟硬顶的统计窗口
   * @param {number} [options.warnTtlMs=60000]      TTL 剩余多少时提前给 'ttl_expiring' 提示
   * @param {number} [options.nightFactor=0.5]      深夜 TTL 折减系数
   * @param {number} [options.nightStartHour=23]    深夜起点（含）
   * @param {number} [options.nightEndHour=7]       深夜终点（不含）
   * @param {number|string[]} [options.ownerUins]   主人 uin 白名单（tier:'auto' 时用）
   * @param {Partial<typeof DEFAULT_TIER_TABLE>} [options.quotaByTier] 覆盖档位表
   * @param {() => number} [options.clock]          没传 now 时的兜底时钟
   * @param {(now:number)=>number} [options.hourOf] 取"小时"的函数（默认本地时区）
   * @param {(msg:string)=>void} [options.logger]
   */
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};

    this.maxConcurrent = Math.max(1, Math.round(clampPositive(opts.maxConcurrent, 2)));
    this.maxWindows = Math.max(8, Math.round(clampPositive(opts.maxWindows, 256)));
    this.maxGraveyard = Math.max(1, Math.round(clampPositive(opts.maxGraveyard, 128)));
    this.suspendRecoverMs = clampPositive(opts.suspendRecoverMs, 10 * MINUTE);
    this.resumeRecoverMs = clampPositive(opts.resumeRecoverMs, 10 * MINUTE);
    this.perMinuteWindowMs = clampPositive(opts.perMinuteWindowMs, MINUTE);
    this.warnTtlMs = Number.isFinite(Number(opts.warnTtlMs)) ? Math.max(0, Number(opts.warnTtlMs)) : MINUTE;
    this.nightFactor = (() => {
      const n = Number(opts.nightFactor);
      return Number.isFinite(n) && n > 0 && n <= 1 ? n : 0.5;
    })();
    this.nightStartHour = Number.isFinite(Number(opts.nightStartHour)) ? Number(opts.nightStartHour) : 23;
    this.nightEndHour = Number.isFinite(Number(opts.nightEndHour)) ? Number(opts.nightEndHour) : 7;

    this.clock = typeof opts.clock === 'function' ? opts.clock : Date.now;
    this.hourOf = typeof opts.hourOf === 'function'
      ? opts.hourOf
      : (ts) => new Date(ts).getHours();
    this.logger = typeof opts.logger === 'function' ? opts.logger : () => {};

    this.ownerUins = new Set(
      (Array.isArray(opts.ownerUins) ? opts.ownerUins : opts.ownerUins == null ? [] : [opts.ownerUins])
        .map((uin) => String(uin ?? '').trim())
        .filter(Boolean),
    );

    this.table = {};
    for (const [tier, row] of Object.entries(DEFAULT_TIER_TABLE)) {
      this.table[tier] = { ...row };
    }
    const overrides = opts.quotaByTier && typeof opts.quotaByTier === 'object' ? opts.quotaByTier : null;
    if (overrides) {
      for (const [rawTier, patch] of Object.entries(overrides)) {
        const tier = normalizeTier(rawTier);
        if (!tier || tier === 'auto' || tier === 'unknown' || !patch || typeof patch !== 'object') continue;
        this.table[tier] = { ...this.table[tier], ...patch };
        if (this.table[tier].unlimited === undefined) {
          this.table[tier].unlimited = this.table[tier].quota === Infinity;
        }
      }
    }

    /** @type {Map<string, object>} 活跃/挂起窗口：thread → record */
    this.windows = new Map();
    /** @type {Map<string, {rec: object, closedAt: number, reason: string}>} 被抢窗口（可 resume） */
    this.graveyard = new Map();
  }

  /* ------------------------------------------------------------ 事件入口 */

  /**
   * 开窗（幂等：已存在则原样返回，不重置额度）。
   * @param {{conversationKey?: string, senderUin?: string|number, thread?: string,
   *          tier?: string, now?: number}} [args]
   * @returns {{ok:boolean, opened:boolean, thread:string|null, tier:string|null,
   *            ttlMs:number, quota:number, quotaLeft:number, expiresAt:number|null,
   *            state:string, reason:string, closeHint?:string|null,
   *            superseded?:string[], unknownTier?:boolean, autoTier?:boolean}}
   */
  open(args = {}) {
    const now = this.now(args);
    const input = args && typeof args === 'object' ? args : {};
    const thread = this.threadOf(input);
    const conversationKey = input.conversationKey != null
      ? String(input.conversationKey).trim()
      : conversationKeyOf(thread);
    const senderUin = input.senderUin != null
      ? String(input.senderUin).trim()
      : senderUinOf(thread);

    if (!thread || !conversationKey || !senderUin) {
      return this.rejectOpen(null, 'invalid_target');
    }

    // 1) 已有窗口 → 幂等返回（顺手处理"逻辑上已过期但还没 tick"的情形）
    const existing = this.windows.get(thread);
    if (existing) {
      const state = this.stateOf(existing, now);
      if (state === 'active' || state === 'suspended') {
        const ttlLeftMs = Math.max(0, existing.expiresAt - now);
        return {
          ok: true,
          opened: false,
          thread,
          tier: existing.tier,
          ttlMs: ttlLeftMs,
          quota: existing.quotaLeft,
          quotaLeft: existing.quotaLeft,
          expiresAt: existing.expiresAt,
          state,
          reason: state === 'suspended' ? 'already_open_suspended' : 'already_open',
          closeHint: this.hintOf(existing, now, state),
          recoverInMs: state === 'suspended' ? this.recoverInMs(existing, now) : 0,
        };
      }
      // 已到期/挂起超时 → 先按 ttl_expired 回收，再走下面新开
      this.closeRec(existing, now, 'ttl_expired');
    }

    // 2) 定档（含"陌生人档修正"：群里默认同群档）
    const { tier, auto, unknown } = this.resolveTier(input.tier, { conversationKey, senderUin });

    // 3) 并发上限：同会话最多 maxConcurrent，第 3 个按优先级抢
    const actives = this.windowsInConversation(conversationKey, now);
    const toSupersede = [];
    let survivors = actives;
    while (survivors.length >= this.maxConcurrent) {
      const victim = this.pickVictim(survivors, tier);
      if (!victim) break;
      toSupersede.push(victim);
      survivors = survivors.filter((rec) => rec !== victim);
    }
    if (survivors.length >= this.maxConcurrent) {
      return this.rejectOpen(thread, 'max_concurrent', { tier, unknown, actives: actives.length });
    }

    // 4) 总容量兜底：先清坟场，再不行就拒绝（保证不无限增长）
    if (this.windows.size >= this.maxWindows) {
      this.pruneGraveyard(now, { force: true });
      if (this.windows.size >= this.maxWindows) {
        return this.rejectOpen(thread, 'capacity', { tier, unknown });
      }
    }

    for (const victim of toSupersede) {
      this.closeRec(victim, now, 'superseded');
    }

    // 5) 建窗
    const { ttlMs, maxTtlMs, night } = this.ttlFor(tier, now);
    const cfg = this.tierConfig(tier);
    const rec = {
      thread,
      conversationKey,
      senderUin,
      tier,
      priority: TIER_PRIORITY[tier] ?? 0,
      quota: cfg.quota,
      quotaLeft: cfg.quota,
      quotaSpent: 0,
      perMinuteCap: cfg.perMinuteCap,
      openedAt: now,
      activationStartedAt: now,
      lastActiveAt: now,
      expiresAt: now + ttlMs,
      maxTtlMs,
      night,
      state: 'active',
      suspendedAt: null,
      suspendedUntil: null,
      closedAt: null,
      closeReason: null,
      replyStamps: [],
    };
    this.windows.set(thread, rec);

    this.logger(`[focus] open ${thread} tier=${tier} ttl=${Math.round(ttlMs / 1000)}s quota=${rec.quota}${night ? ' night' : ''}`);

    return {
      ok: true,
      opened: true,
      thread,
      tier,
      ttlMs,
      maxTtlMs,
      quota: rec.quota,
      quotaLeft: rec.quotaLeft,
      expiresAt: rec.expiresAt,
      state: 'active',
      reason: 'opened',
      night,
      autoTier: auto,
      unknownTier: unknown,
      closeHint: null,
      superseded: toSupersede.map((rec0) => rec0.thread),
    };
  }

  /**
   * 她回了一次 → 滑动续期（不扣额度，扣额度用 consume）。
   * @param {{thread?:string, conversationKey?:string, senderUin?:string, now?:number}} [args]
   * @returns {{ok:boolean, thread:string|null, ttlLeftMs:number, expiresAt:number|null,
   *            capped:boolean, state:string, reason:string}}
   */
  touch(args = {}) {
    const now = this.now(args);
    const { thread, rec, problem } = this.resolve(args, now);
    if (!rec) return this.rejectSimple(thread, problem, { ttlLeftMs: 0 });

    if (problem === 'suspended') {
      return {
        ok: false,
        thread,
        ttlLeftMs: Math.max(0, rec.expiresAt - now),
        expiresAt: rec.expiresAt,
        capped: false,
        state: 'suspended',
        reason: 'suspended',
        recoverInMs: this.recoverInMs(rec, now),
      };
    }
    if (problem === 'expired' || problem === 'suspend_expired') {
      this.closeRec(rec, now, 'ttl_expired');
      return this.rejectSimple(thread, 'ttl_expired', { ttlLeftMs: 0 });
    }
    if (problem === 'closed' || problem === 'closed_superseded') {
      return this.rejectSimple(thread, problem === 'closed_superseded' ? 'superseded' : 'closed', {
        ttlLeftMs: 0,
      });
    }

    const renewed = this.renew(rec, now);
    return {
      ok: true,
      thread,
      ttlLeftMs: Math.max(0, rec.expiresAt - now),
      expiresAt: rec.expiresAt,
      capped: renewed.capped,
      state: 'active',
      reason: renewed.capped ? 'capped_by_max_ttl' : 'renewed',
    };
  }

  /**
   * 用掉一次线程额度（= 她真的发了一条）。成功会顺带滑动续期 + 记每分钟硬顶。
   * @returns {{ok:boolean, thread:string|null, quotaLeft:number, quotaSpent:number,
   *            ttlLeftMs:number, expiresAt:number|null, perMinuteLeft:number,
   *            closeHint:string|null, state:string, reason:string}}
   */
  consume(args = {}) {
    const now = this.now(args);
    const { thread, rec, problem } = this.resolve(args, now);
    if (!rec) {
      return { ...this.rejectSimple(thread, problem, { ttlLeftMs: 0 }), quotaLeft: 0, perMinuteLeft: 0, closeHint: null };
    }

    const ttlLeftMs = Math.max(0, rec.expiresAt - now);
    const base = {
      ok: false,
      thread,
      tier: rec.tier,
      quotaLeft: rec.quotaLeft,
      quotaSpent: rec.quotaSpent ?? 0,
      ttlLeftMs,
      expiresAt: rec.expiresAt,
      perMinuteLeft: this.perMinuteLeft(rec, now),
      closeHint: null,
      state: this.stateOf(rec, now),
    };

    if (problem === 'suspended') {
      return { ...base, state: 'suspended', reason: 'suspended', recoverInMs: this.recoverInMs(rec, now) };
    }
    if (problem === 'expired' || problem === 'suspend_expired') {
      this.closeRec(rec, now, 'ttl_expired');
      return { ...base, quotaLeft: 0, ttlLeftMs: 0, expiresAt: rec.expiresAt, state: 'expired', reason: 'ttl_expired', closeHint: 'ttl_expiring' };
    }
    if (problem === 'closed' || problem === 'closed_superseded') {
      return {
        ...base,
        quotaLeft: rec.quotaLeft,
        state: 'closed',
        reason: problem === 'closed_superseded' ? 'superseded' : 'closed',
      };
    }

    if (rec.quotaLeft !== Infinity && rec.quotaLeft <= 0) {
      return { ...base, quotaLeft: 0, state: 'active', reason: 'quota_exhausted', closeHint: 'quota_exhausted' };
    }

    const perMinuteLeft = this.perMinuteLeft(rec, now);
    if (perMinuteLeft <= 0) {
      return {
        ...base,
        state: 'active',
        reason: 'per_minute_cap',
        perMinuteLeft: 0,
        retryInMs: this.perMinuteRetryInMs(rec, now),
      };
    }

    if (rec.quotaLeft !== Infinity) {
      rec.quotaLeft -= 1;
      rec.quotaSpent = (rec.quotaSpent ?? 0) + 1;
    }
    rec.replyStamps.push(now);
    this.pruneStamps(rec, now);

    const renewed = this.renew(rec, now);
    const closeHint = rec.quotaLeft === 0 ? 'quota_exhausted' : null;

    return {
      ok: true,
      thread,
      tier: rec.tier,
      quotaLeft: rec.quotaLeft,
      quotaSpent: rec.quotaSpent ?? 0,
      ttlLeftMs: Math.max(0, rec.expiresAt - now),
      expiresAt: rec.expiresAt,
      perMinuteLeft: this.perMinuteLeft(rec, now),
      closeHint,
      capped: renewed.capped,
      state: 'active',
      reason: 'ok',
    };
  }

  /**
   * 问窗口状态（桥的"唤醒门"每来一条消息就该问一次）。
   * @returns {{thread:string|null, open:boolean, active:boolean, state:string,
   *            tier:string|null, ttlLeftMs:number, quotaLeft:number,
   *            perMinuteLeft:number, canReply:boolean, closeHint:string|null,
   *            reason:string, resumableInMs?:number, recoverInMs?:number}}
   */
  check(args = {}) {
    const now = this.now(args);
    const thread = this.threadOf(args);
    const { rec, problem } = this.resolve(args, now);

    if (!rec) {
      return {
        thread: thread ?? null,
        open: false,
        active: false,
        state: thread ? 'missing' : 'invalid',
        tier: null,
        ttlLeftMs: 0,
        quotaLeft: 0,
        perMinuteLeft: 0,
        canReply: false,
        closeHint: null,
        reason: problem ?? 'no_window',
      };
    }

    const ttlLeftMs = Math.max(0, rec.expiresAt - now);
    const perMinuteLeft = this.perMinuteLeft(rec, now);
    const view = {
      thread: rec.thread,
      open: true,
      active: false,
      state: 'active',
      tier: rec.tier,
      quotaLeft: rec.quotaLeft,
      quotaSpent: rec.quotaSpent ?? 0,
      perMinuteLeft,
      ttlLeftMs,
      expiresAt: rec.expiresAt,
      openedAt: rec.openedAt,
      lastActiveAt: rec.lastActiveAt,
      night: Boolean(rec.night),
      canReply: false,
      closeHint: null,
      reason: 'ok',
    };

    if (problem === 'suspended') {
      return {
        ...view,
        state: 'suspended',
        active: false,
        canReply: false,
        reason: 'suspended',
        recoverInMs: this.recoverInMs(rec, now),
      };
    }
    if (problem === 'expired' || problem === 'suspend_expired') {
      return {
        ...view,
        state: 'expired',
        active: false,
        ttlLeftMs: 0,
        canReply: false,
        closeHint: 'ttl_expiring',
        reason: problem === 'suspend_expired' ? 'suspend_expired' : 'ttl_expiring',
      };
    }
    if (problem === 'closed' || problem === 'closed_superseded') {
      const grave = this.graveyard.get(rec.thread);
      const resumable = problem === 'closed_superseded' && grave
        ? Math.max(0, this.resumeRecoverMs - (now - grave.closedAt))
        : 0;
      return {
        ...view,
        open: false,
        state: 'closed',
        active: false,
        canReply: false,
        closeReason: grave?.reason ?? rec.closeReason ?? null,
        closeHint: null,
        reason: problem === 'closed_superseded' ? 'superseded' : 'closed',
        resumableInMs: resumable,
      };
    }

    const canReply = ttlLeftMs > 0 && perMinuteLeft > 0 && (rec.quotaLeft === Infinity || rec.quotaLeft > 0);
    let closeHint = null;
    if (rec.quotaLeft === 0) closeHint = 'quota_exhausted';
    else if (ttlLeftMs <= this.warnTtlMs) closeHint = 'ttl_expiring';

    return {
      ...view,
      active: ttlLeftMs > 0,
      canReply,
      closeHint,
      reason: canReply ? 'ok' : (perMinuteLeft <= 0 ? 'per_minute_cap' : 'quota_exhausted'),
      retryInMs: perMinuteLeft <= 0 ? this.perMinuteRetryInMs(rec, now) : 0,
    };
  }

  /**
   * 挂起（主人打断）——**不关窗**，suspendRecoverMs（10 分钟）内可 resume。
   * @returns {{ok:boolean, thread:string|null, state:string, suspendedUntil?:number,
   *            recoverInMs?:number, reason:string}}
   */
  suspend(args = {}) {
    const now = this.now(args);
    const { thread, rec, problem } = this.resolve(args, now);
    if (!rec) {
      return {
        ok: false,
        thread,
        state: thread ? 'missing' : 'invalid',
        reason: problem ?? 'no_window',
      };
    }

    if (problem === 'suspended') {
      return {
        ok: true,
        thread,
        state: 'suspended',
        tier: rec.tier,
        suspendedUntil: rec.suspendedUntil,
        recoverInMs: this.recoverInMs(rec, now),
        reason: 'already_suspended',
      };
    }
    if (problem === 'expired' || problem === 'suspend_expired') {
      this.closeRec(rec, now, 'ttl_expired');
      return { ok: false, thread, state: 'expired', reason: 'ttl_expired' };
    }
    if (problem === 'closed' || problem === 'closed_superseded') {
      return {
        ok: false,
        thread,
        state: 'closed',
        reason: problem === 'closed_superseded' ? 'superseded' : 'closed',
      };
    }

    rec.state = 'suspended';
    rec.suspendedAt = now;
    rec.suspendedUntil = now + this.suspendRecoverMs;
    rec.lastActiveAt = now;
    this.logger(`[focus] suspend ${thread} (${Math.round(this.suspendRecoverMs / 1000)}s 内可恢复)`);

    return {
      ok: true,
      thread,
      state: 'suspended',
      tier: rec.tier,
      quotaLeft: rec.quotaLeft,
      suspendedUntil: rec.suspendedUntil,
      recoverInMs: this.suspendRecoverMs,
      reason: 'suspended',
    };
  }

  /**
   * 恢复：① 挂起的窗口（10 分钟内）；② 被抢（superseded）的窗口（10 分钟内）。
   * 恢复会**从当前时刻重算 TTL**（新一次活跃期），额度沿用。
   * @returns {{ok:boolean, resumed:boolean, thread:string|null, tier?:string,
   *            ttlMs?:number, ttlLeftMs?:number, quotaLeft?:number,
   *            expiresAt?:number, superseded?:string[], state:string, reason:string}}
   */
  resume(args = {}) {
    const now = this.now(args);
    const { thread, rec, problem } = this.resolve(args, now);
    if (!rec) {
      return {
        ok: false,
        resumed: false,
        thread,
        state: thread ? 'missing' : 'invalid',
        reason: problem ?? 'no_window',
      };
    }

    // ① 挂起 → 恢复（原窗口，不占新名额）
    if (problem === 'suspended' || rec.state === 'suspended') {
      if (now - rec.suspendedAt > this.suspendRecoverMs) {
        this.closeRec(rec, now, 'ttl_expired');
        return { ok: false, resumed: false, thread, state: 'closed', reason: 'suspend_expired' };
      }
      const renewed = this.reactivate(rec, now);
      return {
        ok: true,
        resumed: true,
        thread,
        tier: rec.tier,
        ttlMs: renewed.ttlMs,
        ttlLeftMs: Math.max(0, rec.expiresAt - now),
        quotaLeft: rec.quotaLeft,
        expiresAt: rec.expiresAt,
        state: 'active',
        reason: 'resumed',
      };
    }

    // ② 被抢 → 10 分钟内可恢复（要重新占一个并发名额）
    if (problem === 'closed_superseded') {
      const grave = this.graveyard.get(thread);
      const actives = this.windowsInConversation(rec.conversationKey, now);
      const drop = [];
      let survivors = actives;
      while (survivors.length >= this.maxConcurrent) {
        const victim = this.pickVictim(survivors, rec.tier);
        if (!victim) break;
        drop.push(victim);
        survivors = survivors.filter((item) => item !== victim);
      }
      if (survivors.length >= this.maxConcurrent) {
        return {
          ok: false,
          resumed: false,
          thread,
          state: 'closed',
          reason: 'max_concurrent',
          resumableInMs: grave ? Math.max(0, this.resumeRecoverMs - (now - grave.closedAt)) : 0,
        };
      }
      for (const victim of drop) this.closeRec(victim, now, 'superseded');
      this.graveyard.delete(thread);
      this.windows.set(thread, rec);
      const renewed = this.reactivate(rec, now);
      return {
        ok: true,
        resumed: true,
        thread,
        tier: rec.tier,
        ttlMs: renewed.ttlMs,
        ttlLeftMs: Math.max(0, rec.expiresAt - now),
        quotaLeft: rec.quotaLeft,
        expiresAt: rec.expiresAt,
        state: 'active',
        reason: 'resumed_superseded',
        superseded: drop.map((item) => item.thread),
      };
    }

    if (problem === 'expired' || problem === 'suspend_expired') {
      this.closeRec(rec, now, 'ttl_expired');
      return { ok: false, resumed: false, thread, state: 'expired', reason: 'ttl_expired' };
    }
    if (problem === 'closed') {
      return {
        ok: false,
        resumed: false,
        thread,
        state: 'closed',
        reason: `closed:${rec.closeReason ?? 'unknown'}`,
      };
    }

    return { ok: false, resumed: false, thread, state: 'active', reason: 'already_active' };
  }

  /**
   * 关窗。reason 只接受 ttl_expired | quota_exhausted | self_closed | superseded，
   * 枚举外的值回落到 self_closed（不抛错）。
   * @returns {{ok:boolean, closed:boolean, thread:string|null, reason:string,
   *            tier?:string, quotaLeft?:number, closeHint?:string|null,
   *            closeReason?:string|null}}
   */
  close(args = {}) {
    const now = this.now(args);
    const input = args && typeof args === 'object' ? args : {};
    const thread = this.threadOf(input);
    if (!thread) {
      return { ok: false, closed: false, thread: null, reason: 'invalid_target' };
    }

    const wanted = input.reason == null ? '' : String(input.reason).trim();
    const known = CLOSE_REASON_SET.has(wanted);
    const reason = known ? wanted : 'self_closed';
    const reasonFallback = Boolean(wanted) && !known;

    const rec = this.windows.get(thread);
    if (!rec) {
      const grave = this.graveyard.get(thread);
      return {
        ok: false,
        closed: false,
        thread,
        reason: grave ? 'already_closed' : 'no_window',
        closeReason: grave?.reason ?? null,
        tier: grave?.rec?.tier ?? null,
        quotaLeft: grave?.rec?.quotaLeft ?? 0,
      };
    }

    const entry = this.closeRec(rec, now, reason);
    return {
      ok: true,
      closed: true,
      thread,
      reason: entry.reason,
      reasonFallback,
      tier: entry.tier,
      quotaLeft: entry.quotaLeft,
      ttlLeftMs: entry.ttlLeftMs,
      closeHint: reason === 'quota_exhausted' ? 'quota_exhausted' : reason === 'ttl_expired' ? 'ttl_expiring' : null,
      closedAt: entry.closedAt,
    };
  }

  /**
   * 定时回收：过期窗口 / 挂起超时窗口，返回被关掉的列表。
   * @param {{now?:number}} [args]
   * @returns {Array<{thread:string, conversationKey:string, senderUin:string,
   *                  tier:string, reason:string, closedAt:number,
   *                  quotaLeft:number, ttlLeftMs:number, wasSuspended:boolean}>}
   */
  tick(args = {}) {
    const now = this.now(args);
    const closed = [];
    for (const rec of [...this.windows.values()]) {
      const state = this.stateOf(rec, now);
      if (state === 'expired' || state === 'suspend_expired') {
        closed.push(this.closeRec(rec, now, 'ttl_expired'));
      }
    }
    this.pruneGraveyard(now);
    return closed;
  }

  /* ------------------------------------------------------------ 查询辅助 */

  /** 某会话当前的活跃（含挂起）窗口快照。 */
  threads(args = {}) {
    const input = args && typeof args === 'object' ? args : {};
    const now = this.now(input);
    const conversationKey = input.conversationKey == null ? null : String(input.conversationKey).trim();
    const out = [];
    for (const rec of this.windows.values()) {
      if (conversationKey && rec.conversationKey !== conversationKey) continue;
      out.push(this.snapshotOf(rec, now));
    }
    return out;
  }

  /** 单个窗口快照；不存在返回 null。 */
  getThread(args = {}) {
    const now = this.now(args);
    const thread = typeof args === 'string' ? args.trim() : this.threadOf(args);
    if (!thread) return null;
    const rec = this.windows.get(thread);
    if (rec) return this.snapshotOf(rec, now);
    const grave = this.graveyard.get(thread);
    return grave ? { thread, state: 'closed', closeReason: grave.reason, closedAt: grave.closedAt } : null;
  }

  /** 计数（给日志/健康检查用）。 */
  stats() {
    const now = this.now({});
    let active = 0;
    let suspended = 0;
    let expired = 0;
    for (const rec of this.windows.values()) {
      const state = this.stateOf(rec, Number.isFinite(Number(now)) ? Number(now) : 0);
      if (state === 'active') active += 1;
      else if (state === 'suspended') suspended += 1;
      else expired += 1;
    }
    return {
      windows: this.windows.size,
      active,
      suspended,
      expired,
      graveyard: this.graveyard.size,
      maxConcurrent: this.maxConcurrent,
      maxWindows: this.maxWindows,
    };
  }

  /** 清空（测试/重载配置用）。 */
  reset() {
    this.windows.clear();
    this.graveyard.clear();
    return this;
  }

  /** 档位表（含覆盖后的值），给配置自检用。 */
  tierTable() {
    const out = {};
    for (const [tier, row] of Object.entries(this.table)) out[tier] = { ...row };
    return out;
  }

  /* ------------------------------------------------------------ 内部实现 */

  now(args) {
    const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const raw = input.now;
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
    let fallback = 0;
    try {
      fallback = Number(this.clock());
    } catch {
      fallback = 0;
    }
    return Number.isFinite(fallback) ? fallback : 0;
  }

  threadOf(args) {
    if (typeof args === 'string') {
      const raw = args.trim();
      return raw && raw.includes('#') ? raw : null;
    }
    if (!args || typeof args !== 'object') return null;
    if (args.thread != null) {
      const raw = String(args.thread).trim();
      if (raw && raw.includes('#')) return raw;
    }
    return threadKeyFor(
      args.conversationKey ?? args.conversation ?? args.conv,
      args.senderUin ?? args.uin ?? args.userUin ?? args.ownerUin,
    );
  }

  tierConfig(tier) {
    return this.table[tier] ?? this.table.none;
  }

  resolveTier(input, { conversationKey, senderUin }) {
    const norm = normalizeTier(input);
    if (norm === 'auto') {
      const uin = String(senderUin ?? '').trim();
      if (uin && this.ownerUins.has(uin)) return { tier: 'owner', auto: true, unknown: false };
      // 陌生人档修正：群里默认同群档，只有私聊陌生人才落到 none
      const conv = String(conversationKey ?? '').toLowerCase();
      if (/(^|[^a-z])g\d+($|[^0-9])/.test(conv) || conv.includes('group')) {
        return { tier: 'group', auto: true, unknown: false };
      }
      return { tier: 'none', auto: true, unknown: false };
    }
    if (norm === 'unknown') {
      // 认不出就按最保守的 none，不抛错
      return { tier: 'none', auto: false, unknown: true };
    }
    return { tier: norm, auto: false, unknown: false };
  }

  /** TTL / maxTtl（含深夜折半）。 */
  ttlFor(tier, now) {
    const cfg = this.tierConfig(tier);
    const night = this.nightOf(now);
    const factor = night ? this.nightFactor : 1;
    const ttlMin = clampPositive(cfg.ttlMin, DEFAULT_TIER_TABLE.none.ttlMin);
    const maxTtlMin = Math.max(ttlMin, clampPositive(cfg.maxTtlMin, DEFAULT_TIER_TABLE.none.maxTtlMin));
    return {
      ttlMs: Math.max(1, Math.round(ttlMin * MINUTE * factor)),
      maxTtlMs: Math.max(1, Math.round(maxTtlMin * MINUTE * factor)),
      night,
    };
  }

  nightOf(now) {
    const ts = Number(now);
    if (!Number.isFinite(ts)) return false;
    let hour = 0;
    try {
      hour = Number(this.hourOf(ts));
    } catch {
      hour = new Date(ts).getHours();
    }
    if (!Number.isFinite(hour)) hour = new Date(ts).getHours();
    return hour >= this.nightStartHour || hour < this.nightEndHour;
  }

  /** 'active' | 'suspended' | 'suspend_expired' | 'expired' | 'closed' */
  stateOf(rec, now) {
    if (!rec) return 'closed';
    if (rec.state === 'closed') return 'closed';
    if (rec.state === 'suspended') {
      return now - (rec.suspendedAt ?? 0) > this.suspendRecoverMs ? 'suspend_expired' : 'suspended';
    }
    return now >= rec.expiresAt ? 'expired' : 'active';
  }

  /**
   * 找当前窗口，并把"为什么不满意"分成几种 problem：
   *   null | invalid_target | no_window | closed | closed_superseded | expired | suspended | suspend_expired
   */
  resolve(args, now) {
    const thread = this.threadOf(args);
    if (!thread) return { thread: null, rec: null, problem: 'invalid_target' };

    const rec = this.windows.get(thread);
    if (rec) {
      const state = this.stateOf(rec, now);
      if (state === 'active') return { thread, rec, problem: null };
      if (state === 'suspended') return { thread, rec, problem: 'suspended' };
      if (state === 'suspend_expired') return { thread, rec, problem: 'suspend_expired' };
      return { thread, rec, problem: 'expired' };
    }

    const grave = this.graveyard.get(thread);
    if (grave) {
      const age = now - grave.closedAt;
      if (grave.reason === 'superseded' && age <= this.resumeRecoverMs) {
        return { thread, rec: grave.rec, problem: 'closed_superseded' };
      }
      return { thread, rec: grave.rec, problem: 'closed' };
    }

    return { thread, rec: null, problem: 'no_window' };
  }

  /** 会话内"占名额"的窗口（活跃 + 未超时的挂起）。 */
  windowsInConversation(conversationKey, now) {
    const out = [];
    for (const rec of this.windows.values()) {
      if (rec.conversationKey !== conversationKey) continue;
      const state = this.stateOf(rec, now);
      if (state === 'active' || state === 'suspended') out.push(rec);
    }
    return out;
  }

  /** 抢占候选：先挂起的、再档位最低的、再最久没动静的。 */
  pickVictim(actives, newTier) {
    if (!Array.isArray(actives) || actives.length === 0) return null;
    const priority = TIER_PRIORITY[newTier] ?? 0;
    const sorted = [...actives].sort((a, b) => {
      const aSuspended = a.state === 'suspended' ? 0 : 1;
      const bSuspended = b.state === 'suspended' ? 0 : 1;
      if (aSuspended !== bSuspended) return aSuspended - bSuspended;
      const pa = TIER_PRIORITY[a.tier] ?? 0;
      const pb = TIER_PRIORITY[b.tier] ?? 0;
      if (pa !== pb) return pa - pb;
      return (a.lastActiveAt ?? 0) - (b.lastActiveAt ?? 0);
    });
    const cand = sorted[0];
    if (!cand) return null;
    const candPriority = TIER_PRIORITY[cand.tier] ?? 0;
    if (priority > candPriority) return cand;
    // 挂起的窗口本来就暂停着，同档位也让新窗口进来
    if (cand.state === 'suspended' && priority >= candPriority) return cand;
    return null;
  }

  /** 滑动续期：TTL 从 now 重算，但不超过本次活跃期的 maxTtl。 */
  renew(rec, now) {
    const { ttlMs, maxTtlMs, night } = this.ttlFor(rec.tier, now);
    const capAt = (rec.activationStartedAt ?? rec.openedAt ?? now) + maxTtlMs;
    const wanted = now + ttlMs;
    const target = Math.min(wanted, capAt);
    const capped = wanted > capAt;
    // 续期只会延后，不会缩短
    rec.expiresAt = Math.max(rec.expiresAt ?? 0, target);
    rec.lastActiveAt = now;
    rec.night = night;
    rec.maxTtlMs = maxTtlMs;
    return { ttlMs, maxTtlMs, capped, night };
  }

  /** 开一次新的活跃期（open / resume 共用）：TTL 从 now 重算。 */
  reactivate(rec, now) {
    const { ttlMs, maxTtlMs, night } = this.ttlFor(rec.tier, now);
    rec.state = 'active';
    rec.suspendedAt = null;
    rec.suspendedUntil = null;
    rec.activationStartedAt = now;
    rec.expiresAt = now + ttlMs;
    rec.maxTtlMs = maxTtlMs;
    rec.lastActiveAt = now;
    rec.night = night;
    rec.replyStamps = [];
    this.logger(`[focus] resume ${rec.thread} ttl=${Math.round(ttlMs / 1000)}s${night ? ' night' : ''}`);
    return { ttlMs, maxTtlMs, night };
  }

  /** 真正关窗：从 windows 删除；superseded 进坟场（限时 + 限量大）；其余直接消失。 */
  closeRec(rec, now, reason) {
    const safeReason = CLOSE_REASON_SET.has(reason) ? reason : 'self_closed';
    const entry = {
      thread: rec.thread,
      conversationKey: rec.conversationKey,
      senderUin: rec.senderUin,
      tier: rec.tier,
      reason: safeReason,
      closedAt: now,
      quotaLeft: rec.quotaLeft,
      ttlLeftMs: Math.max(0, (rec.expiresAt ?? now) - now),
      wasSuspended: Boolean(rec.suspendedAt),
    };

    rec.state = 'closed';
    rec.closedAt = now;
    rec.closeReason = safeReason;
    rec.expiresAt = Math.min(rec.expiresAt ?? now, now);
    this.windows.delete(rec.thread);

    if (safeReason === 'superseded') {
      rec.suspendedAt = null;
      rec.suspendedUntil = null;
      this.graveyard.set(rec.thread, { rec, closedAt: now, reason: safeReason });
      while (this.graveyard.size > this.maxGraveyard) {
        const oldest = this.graveyard.keys().next();
        if (oldest.done) break;
        this.graveyard.delete(oldest.value);
      }
    } else {
      // 不是被抢的窗口没有恢复通道，从坟场里剔掉，防止同一个 thread 复活脏数据
      this.graveyard.delete(rec.thread);
    }

    this.logger(`[focus] close ${rec.thread} reason=${safeReason} quotaLeft=${rec.quotaLeft}`);
    return entry;
  }

  /** 清过期坟场（resumeRecoverMs 之后不可恢复 → 直接删）。 */
  pruneGraveyard(now, { force = false } = {}) {
    const drop = [];
    for (const [thread, grave] of this.graveyard) {
      if (force || now - grave.closedAt > this.resumeRecoverMs) drop.push(thread);
    }
    for (const thread of drop) this.graveyard.delete(thread);
    return drop.length;
  }

  snapshotOf(rec, now) {
    const state = this.stateOf(rec, now);
    return {
      thread: rec.thread,
      conversationKey: rec.conversationKey,
      senderUin: rec.senderUin,
      tier: rec.tier,
      state,
      quota: rec.quota,
      quotaLeft: rec.quotaLeft,
      quotaSpent: rec.quotaSpent ?? 0,
      ttlLeftMs: Math.max(0, (rec.expiresAt ?? now) - now),
      expiresAt: rec.expiresAt,
      openedAt: rec.openedAt,
      lastActiveAt: rec.lastActiveAt,
      night: Boolean(rec.night),
      replyStamps: [...(rec.replyStamps ?? [])],
    };
  }

  hintOf(rec, now, state) {
    if (state === 'suspended') return null;
    if (state === 'expired' || state === 'suspend_expired') return 'ttl_expiring';
    if (rec.quotaLeft === 0) return 'quota_exhausted';
    if (Math.max(0, rec.expiresAt - now) <= this.warnTtlMs) return 'ttl_expiring';
    return null;
  }

  perMinuteLeft(rec, now) {
    const cap = Number.isFinite(Number(rec.perMinuteCap)) ? Number(rec.perMinuteCap) : this.tierConfig(rec.tier).perMinuteCap;
    return Math.max(0, cap - this.minuteUsed(rec, now));
  }

  minuteUsed(rec, now) {
    const stamps = Array.isArray(rec.replyStamps) ? rec.replyStamps : [];
    let count = 0;
    for (const stamp of stamps) {
      if (stamp > now - this.perMinuteWindowMs) count += 1;
    }
    return count;
  }

  perMinuteRetryInMs(rec, now) {
    const stamps = (Array.isArray(rec.replyStamps) ? rec.replyStamps : [])
      .filter((stamp) => stamp > now - this.perMinuteWindowMs)
      .sort((a, b) => a - b);
    const oldest = stamps[0];
    if (!Number.isFinite(oldest)) return 0;
    return Math.max(0, oldest + this.perMinuteWindowMs - now);
  }

  pruneStamps(rec, now) {
    if (!Array.isArray(rec.replyStamps)) {
      rec.replyStamps = [];
      return;
    }
    const cutoff = now - this.perMinuteWindowMs;
    rec.replyStamps = rec.replyStamps.filter((stamp) => Number(stamp) > cutoff);
    const cap = Number.isFinite(Number(rec.perMinuteCap)) ? Number(rec.perMinuteCap) : 8;
    if (rec.replyStamps.length > Math.max(8, cap * 4)) {
      rec.replyStamps = rec.replyStamps.slice(-Math.max(8, cap * 4));
    }
  }

  recoverInMs(rec, now) {
    if (!rec || rec.state !== 'suspended') return 0;
    return Math.max(0, (rec.suspendedUntil ?? 0) - now);
  }

  rejectOpen(thread, reason, extra = {}) {
    return {
      ok: false,
      opened: false,
      thread: thread ?? null,
      tier: extra.tier ?? null,
      ttlMs: 0,
      maxTtlMs: 0,
      quota: 0,
      quotaLeft: 0,
      expiresAt: null,
      state: 'closed',
      reason,
      closeHint: null,
      superseded: [],
      autoTier: Boolean(extra.auto),
      unknownTier: Boolean(extra.unknown),
    };
  }

  rejectSimple(thread, problem, extra = {}) {
    return {
      ok: false,
      thread: thread ?? null,
      state: problem === 'invalid_target' ? 'invalid' : problem === 'no_window' ? 'missing' : 'closed',
      reason: problem ?? 'no_window',
      ttlLeftMs: extra.ttlLeftMs ?? 0,
      expiresAt: null,
      capped: false,
      perMinuteLeft: 0,
    };
  }
}

export default FocusWindows;
