#!/usr/bin/env node
/**
 * `lib/focus.mjs`（会话专注窗口状态机）独立单测。
 *
 *   node test/test-focus.mjs     → 打印每个用例 + 最后一行 `TOTAL n PASS n FAIL 0`
 *
 * 不起网络、不碰 DSH、不碰真实 QQ/凭证；时间全部注入，测试可重复。
 */
import assert from 'node:assert/strict';

import FocusWindows, {
  CLOSE_REASONS,
  DEFAULT_TIER_TABLE,
  TIER_PRIORITY,
  normalizeTier,
  threadKeyFor,
  conversationKeyOf,
  senderUinOf,
  tierFromScore,
  defaultTierForScene,
  isNightAt,
} from '../lib/focus.mjs';

const MIN = 60_000;
/** 白天基准时刻（本地 14:00，避开深夜规则） */
const BASE = new Date(2026, 10, 28, 14, 0, 0).getTime();
const at = (ms) => BASE + ms;
const CONV = 'qq:g3000000001';

/* ----------------------------------------------------------- 迷你测试框架 */

let pass = 0;
let fail = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    fail += 1;
    failures.push({ name, error });
    console.log(`FAIL  ${name}\n      ${error && error.message ? error.message.split('\n')[0] : error}`);
  }
}

const newStore = (opts) => new FocusWindows(opts);

/* ------------------------------------------------------------------ 用例 */

test('thread 键 = 会话 + 发送者（绑人不绑群）', () => {
  const store = newStore();
  const a = store.open({ conversationKey: CONV, senderUin: '1001', tier: 'group', now: BASE });
  const b = store.open({ conversationKey: CONV, senderUin: '1002', tier: 'group', now: BASE });
  assert.equal(a.thread, `${CONV}#1001`);
  assert.equal(b.thread, `${CONV}#1002`);
  assert.notEqual(a.thread, b.thread, '同群不同人必须是两个窗口');
  assert.equal(store.stats().windows, 2);
  assert.equal(threadKeyFor(CONV, 1001), `${CONV}#1001`);
  assert.equal(threadKeyFor(null, 1001), null);
  assert.equal(conversationKeyOf(`${CONV}#1001`), CONV);
  assert.equal(senderUinOf(`${CONV}#1001`), '1001');
});

test('额度表与设计稿 §三 完全一致', () => {
  const expect = {
    owner: { quota: Infinity, ttlMin: 30, maxTtlMin: 60, perMinuteCap: 4 },
    close: { quota: 20, ttlMin: 20, maxTtlMin: 40, perMinuteCap: 4 },
    friend: { quota: 12, ttlMin: 15, maxTtlMin: 30, perMinuteCap: 3 },
    group: { quota: 8, ttlMin: 10, maxTtlMin: 20, perMinuteCap: 3 },
    none: { quota: 3, ttlMin: 5, maxTtlMin: 10, perMinuteCap: 2 },
  };
  for (const [tier, row] of Object.entries(expect)) {
    const got = DEFAULT_TIER_TABLE[tier];
    assert.ok(got, `缺档位 ${tier}`);
    assert.equal(got.quota, row.quota, `${tier}.quota`);
    assert.equal(got.ttlMin, row.ttlMin, `${tier}.ttlMin`);
    assert.equal(got.maxTtlMin, row.maxTtlMin, `${tier}.maxTtlMin`);
    assert.equal(got.perMinuteCap, row.perMinuteCap, `${tier}.perMinuteCap`);
  }
  assert.deepEqual(TIER_PRIORITY, { none: 0, group: 1, friend: 2, close: 3, owner: 4 });
});

test('open 返回 ttlMs / quota 与档位表对齐（白天不打折）', () => {
  const store = newStore();
  for (const tier of ['owner', 'close', 'friend', 'group', 'none']) {
    const row = DEFAULT_TIER_TABLE[tier];
    const res = store.open({ conversationKey: `qq:g${tier}`, senderUin: '1', tier, now: BASE });
    assert.equal(res.ok, true, `${tier} 应开窗成功`);
    assert.equal(res.opened, true);
    assert.equal(res.reason, 'opened');
    assert.equal(res.tier, tier);
    assert.equal(res.ttlMs, row.ttlMin * MIN, `${tier} ttlMs`);
    assert.equal(res.quota, row.quota, `${tier} quota`);
    assert.equal(res.quotaLeft, row.quota);
    assert.equal(res.expiresAt, BASE + row.ttlMin * MIN);
    assert.equal(res.night, false);
  }
});

test('重复 open 幂等：不重置额度、不重置到期时间', () => {
  const store = newStore();
  const first = store.open({ conversationKey: CONV, senderUin: '1001', tier: 'friend', now: BASE });
  const consumed = store.consume({ thread: first.thread, now: at(1 * MIN) });
  const again = store.open({ conversationKey: CONV, senderUin: '1001', tier: 'friend', now: at(2 * MIN) });
  assert.equal(again.opened, false);
  assert.equal(again.reason, 'already_open');
  assert.equal(again.quotaLeft, 11, '额度不能被重开重置回 12');
  assert.equal(again.expiresAt, consumed.expiresAt, '到期时间不能被重开重置（也不该被重开续期）');
  assert.equal(store.stats().windows, 1);
});

test('touch 滑动续期（从此刻重算）', () => {
  const store = newStore();
  const { thread } = store.open({ conversationKey: CONV, senderUin: '1001', tier: 'none', now: BASE });
  const res = store.touch({ thread, now: at(1 * MIN) });
  assert.equal(res.ok, true);
  assert.equal(res.reason, 'renewed');
  assert.equal(res.expiresAt, at(1 * MIN) + 5 * MIN);
  assert.equal(res.ttlLeftMs, 5 * MIN);
});

test('touch 受 maxTtl 封顶（且续期只延后不缩短）', () => {
  const store = newStore();
  const { thread } = store.open({ conversationKey: CONV, senderUin: '9000', tier: 'owner', now: BASE });
  const capAt = BASE + 60 * MIN; // owner maxTtl = 60 分钟
  const t1 = store.touch({ thread, now: at(20 * MIN) });
  assert.equal(t1.capped, false);
  assert.equal(t1.expiresAt, at(20 * MIN) + 30 * MIN);
  const t2 = store.touch({ thread, now: at(45 * MIN) });
  assert.equal(t2.capped, true, '超过 maxTtl 应报 capped');
  assert.equal(t2.expiresAt, capAt);
  const t3 = store.touch({ thread, now: at(50 * MIN) });
  assert.equal(t3.expiresAt, capAt, '封顶后不能继续延长');
  assert.equal(t3.ttlLeftMs, 10 * MIN);
});

test('consume 扣额度并顺带续期', () => {
  const store = newStore();
  const { thread } = store.open({ conversationKey: CONV, senderUin: '1001', tier: 'friend', now: BASE });
  const res = store.consume({ thread, now: at(1 * MIN) });
  assert.equal(res.ok, true);
  assert.equal(res.quotaLeft, 11);
  assert.equal(res.quotaSpent, 1);
  assert.equal(res.closeHint, null);
  assert.equal(res.expiresAt, at(1 * MIN) + 15 * MIN, '她回一次 → TTL 从此刻重算');
});

test('consume 到 0：canReply=false 且 closeHint=quota_exhausted', () => {
  const store = newStore();
  const { thread } = store.open({ conversationKey: CONV, senderUin: '1001', tier: 'none', now: BASE });
  const r1 = store.consume({ thread, now: at(0) });
  const r2 = store.consume({ thread, now: at(61_000) });
  const r3 = store.consume({ thread, now: at(122_000) });
  assert.equal(r1.quotaLeft, 2);
  assert.equal(r2.quotaLeft, 1);
  assert.equal(r3.ok, true);
  assert.equal(r3.quotaLeft, 0);
  assert.equal(r3.closeHint, 'quota_exhausted');

  const view = store.check({ thread, now: at(122_000) });
  assert.equal(view.canReply, false);
  assert.equal(view.closeHint, 'quota_exhausted');
  assert.equal(view.quotaLeft, 0);
  assert.equal(view.reason, 'quota_exhausted');
  // 已无额度：再 consume 必须失败，且不能再扣
  const r4 = store.consume({ thread, now: at(200_000) });
  assert.equal(r4.ok, false);
  assert.equal(r4.reason, 'quota_exhausted');
  assert.equal(r4.quotaLeft, 0);
});

test('主人档不限额（quota=Infinity，consume 不掉）', () => {
  const store = newStore();
  const open = store.open({ conversationKey: `qq:u9000`, senderUin: '9000', tier: 'owner', now: BASE });
  assert.equal(open.quota, Infinity);
  let last = null;
  for (let i = 0; i < 4; i += 1) last = store.consume({ thread: open.thread, now: at(i * 10_000) });
  assert.equal(last.ok, true);
  assert.equal(last.quotaLeft, Infinity);
  assert.equal(last.closeHint, null);
  const view = store.check({ thread: open.thread, now: at(35_000) });
  assert.equal(view.quotaLeft, Infinity);
  assert.equal(view.canReply, false, '第 5 条撞每分钟硬顶（4 条/分）');
  assert.equal(view.reason, 'per_minute_cap');
});

test('每分钟硬顶：close 档 4 条/分，第 5 条被拒且不扣额度', () => {
  const store = newStore();
  const { thread } = store.open({ conversationKey: CONV, senderUin: '1001', tier: 'close', now: BASE });
  for (let i = 0; i < 4; i += 1) {
    assert.equal(store.consume({ thread, now: at(i * 1000) }).ok, true, `第 ${i + 1} 条应成功`);
  }
  const fifth = store.consume({ thread, now: at(4000) });
  assert.equal(fifth.ok, false);
  assert.equal(fifth.reason, 'per_minute_cap');
  assert.equal(fifth.quotaLeft, 16, '被硬顶拦下不消耗线程额度');
  assert.ok(fifth.retryInMs > 0);
  // 过了 60 秒后恢复
  assert.equal(store.consume({ thread, now: at(66_000) }).ok, true);
});

test('TTL 到期：check 给 ttl_expiring，tick 回收并删除窗口', () => {
  const store = newStore();
  const { thread } = store.open({ conversationKey: CONV, senderUin: '1001', tier: 'none', now: BASE });
  const expiredAt = at(5 * MIN);
  const view = store.check({ thread, now: expiredAt });
  assert.equal(view.open, true, '还没 tick，窗口仍在表里');
  assert.equal(view.state, 'expired');
  assert.equal(view.active, false);
  assert.equal(view.canReply, false);
  assert.equal(view.ttlLeftMs, 0);
  assert.equal(view.closeHint, 'ttl_expiring');

  const closed = store.tick({ now: expiredAt });
  assert.equal(closed.length, 1);
  assert.equal(closed[0].thread, thread);
  assert.equal(closed[0].reason, 'ttl_expired');
  assert.equal(closed[0].tier, 'none');
  assert.equal(store.stats().windows, 0, '关闭的窗口必须从 Map 删除');

  const after = store.check({ thread, now: expiredAt });
  assert.equal(after.state, 'missing');
  assert.equal(after.active, false);
  assert.equal(after.closeHint, null);
});

test('tick 一次回收多个到期窗口，未到期的留下', () => {
  const store = newStore();
  store.open({ conversationKey: 'qq:g1', senderUin: '1', tier: 'none', now: BASE }); // 5 分钟
  store.open({ conversationKey: 'qq:g2', senderUin: '2', tier: 'none', now: at(2 * MIN) });
  store.open({ conversationKey: 'qq:g3', senderUin: '3', tier: 'close', now: BASE }); // 20 分钟
  const closed = store.tick({ now: at(6 * MIN) });
  assert.equal(closed.length, 1);
  assert.equal(closed[0].thread, 'qq:g1#1');
  assert.equal(store.stats().windows, 2);
  assert.equal(store.tick({ now: at(7 * MIN) }).length, 1);
});

test('挂起不关窗；10 分钟内 resume 成功且 TTL 重算', () => {
  const store = newStore();
  const { thread } = store.open({ conversationKey: CONV, senderUin: '1001', tier: 'friend', now: BASE });
  const s = store.suspend({ thread, now: at(1 * MIN) });
  assert.equal(s.ok, true);
  assert.equal(s.state, 'suspended');
  assert.equal(s.recoverInMs, 10 * MIN);

  const view = store.check({ thread, now: at(2 * MIN) });
  assert.equal(view.open, true, '挂起 ≠ 关闭');
  assert.equal(view.state, 'suspended');
  assert.equal(view.active, false, '挂起期间不免 @');
  assert.equal(view.canReply, false);

  const resumed = store.resume({ thread, now: at(5 * MIN) });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.state, 'active');
  assert.equal(resumed.expiresAt, at(5 * MIN) + 15 * MIN);
  assert.equal(resumed.quotaLeft, 12, '恢复不重置额度也不额外扣');
  assert.equal(store.check({ thread, now: at(5 * MIN) }).canReply, true);
});

test('挂起超过 10 分钟不可恢复，并被 tick 回收', () => {
  const store = newStore();
  const { thread } = store.open({ conversationKey: CONV, senderUin: '1001', tier: 'friend', now: BASE });
  store.suspend({ thread, now: at(0) });
  const late = store.resume({ thread, now: at(10 * MIN + 1) });
  assert.equal(late.ok, false);
  assert.equal(late.reason, 'suspend_expired');
  assert.equal(store.stats().windows, 0, '超时后窗口被关闭');
});

test('同会话最多 2 个活跃窗口：第 3 个按关系优先级抢占', () => {
  const store = newStore({ maxConcurrent: 2 });
  const conv = 'qq:g777';
  const low = store.open({ conversationKey: conv, senderUin: '3001', tier: 'group', now: BASE });
  const mid = store.open({ conversationKey: conv, senderUin: '3002', tier: 'close', now: BASE });
  assert.equal(low.opened, true);
  assert.equal(mid.opened, true);

  const high = store.open({ conversationKey: conv, senderUin: '3003', tier: 'owner', now: at(1 * MIN) });
  assert.equal(high.opened, true);
  assert.deepEqual(high.superseded, [`${conv}#3001`], '应抢掉最低档的 group 窗口');
  assert.equal(store.check({ thread: `${conv}#3001`, now: at(1 * MIN) }).state, 'closed');
  assert.equal(store.check({ thread: `${conv}#3002`, now: at(1 * MIN) }).state, 'active');
  assert.equal(store.stats().windows, 2);
});

test('第 3 个档位不高于在场最低档 → 拒绝 max_concurrent', () => {
  const store = newStore({ maxConcurrent: 2 });
  const conv = 'qq:g778';
  store.open({ conversationKey: conv, senderUin: '4001', tier: 'owner', now: BASE });
  store.open({ conversationKey: conv, senderUin: '4002', tier: 'close', now: BASE });
  const rejected = store.open({ conversationKey: conv, senderUin: '4003', tier: 'friend', now: at(1 * MIN) });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.opened, false);
  assert.equal(rejected.reason, 'max_concurrent');
  assert.equal(store.stats().windows, 2);
});

test('被抢窗口 superseded：10 分钟内可恢复（腾出名额后）且额度沿用', () => {
  const store = newStore({ maxConcurrent: 2 });
  const conv = 'qq:g779';
  const a = store.open({ conversationKey: conv, senderUin: '5002', tier: 'group', now: BASE });
  const b = store.open({ conversationKey: conv, senderUin: '5001', tier: 'none', now: BASE });
  store.consume({ thread: b.thread, now: at(1000) }); // none 额度 3 → 剩 2
  const c = store.open({ conversationKey: conv, senderUin: '5003', tier: 'friend', now: at(2 * MIN) });
  assert.equal(c.opened, true);
  assert.deepEqual(c.superseded, [b.thread]);

  const view = store.check({ thread: b.thread, now: at(3 * MIN) });
  assert.equal(view.state, 'closed');
  assert.equal(view.open, false);
  assert.equal(view.reason, 'superseded');
  assert.ok(view.resumableInMs > 0, '应给出剩余可恢复时间');

  // 名额还满：优先权不够就明确拒绝
  const blocked = store.resume({ thread: b.thread, now: at(3 * MIN) });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'max_concurrent');

  // 腾出一个名额（c 自己收尾）→ 可恢复，额度沿用剩 2
  store.close({ thread: c.thread, now: at(4 * MIN), reason: 'self_closed' });
  const resumed = store.resume({ thread: b.thread, now: at(4 * MIN) });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.reason, 'resumed_superseded');
  assert.equal(resumed.quotaLeft, 2, '恢复不能把额度重置回 3');
  assert.equal(store.stats().windows, 2);
  assert.equal(a.thread, `${conv}#5002`);
});

test('被抢窗口超过 10 分钟不可恢复', () => {
  const store = newStore({ maxConcurrent: 2 });
  const conv = 'qq:g780';
  store.open({ conversationKey: conv, senderUin: '6001', tier: 'group', now: BASE });
  const b = store.open({ conversationKey: conv, senderUin: '6002', tier: 'none', now: BASE });
  store.open({ conversationKey: conv, senderUin: '6003', tier: 'friend', now: at(MIN) });
  store.close({ thread: `${conv}#6001`, now: at(2 * MIN), reason: 'self_closed' }); // 腾名额
  const late = store.resume({ thread: b.thread, now: at(12 * MIN) });
  assert.equal(late.ok, false);
  assert.match(late.reason, /^closed/);
});

test('深夜规则：23:00 起 / 07:00 前 TTL 减半', () => {
  assert.equal(isNightAt(new Date(2026, 10, 28, 23, 0, 0).getTime()), true);
  assert.equal(isNightAt(new Date(2026, 10, 28, 22, 59, 59).getTime()), false);
  assert.equal(isNightAt(new Date(2026, 10, 28, 6, 59, 59).getTime()), true);
  assert.equal(isNightAt(new Date(2026, 10, 28, 7, 0, 0).getTime()), false);
  assert.equal(isNightAt(new Date(2026, 10, 28, 12, 0, 0).getTime()), false);

  const store = newStore();
  const night = new Date(2026, 10, 28, 23, 30, 0).getTime();
  const res = store.open({ conversationKey: 'qq:gn', senderUin: '1', tier: 'none', now: night });
  assert.equal(res.night, true);
  assert.equal(res.ttlMs, 2.5 * MIN, '5 分钟 → 2.5 分钟');

  const ownerNight = store.open({ conversationKey: 'qq:gn2', senderUin: '2', tier: 'owner', now: night });
  assert.equal(ownerNight.ttlMs, 15 * MIN, '30 分钟 → 15 分钟');

  const early = new Date(2026, 10, 28, 6, 59, 0).getTime();
  const dawn = store.open({ conversationKey: 'qq:gn3', senderUin: '3', tier: 'none', now: early });
  assert.equal(dawn.ttlMs, 2.5 * MIN);

  const seven = new Date(2026, 10, 28, 7, 0, 0).getTime();
  const morning = store.open({ conversationKey: 'qq:gn4', senderUin: '4', tier: 'none', now: seven });
  assert.equal(morning.night, false);
  assert.equal(morning.ttlMs, 5 * MIN);
});

test('深夜窗口的 maxTtl 也按同比例收紧（touch 不越界）', () => {
  const store = newStore();
  const night = new Date(2026, 10, 28, 23, 30, 0).getTime();
  const { thread } = store.open({ conversationKey: 'qq:gn8', senderUin: '1', tier: 'owner', now: night });
  const t1 = store.touch({ thread, now: night + 10 * MIN }); // 23:40 → 想要 23:55，未越界
  assert.equal(t1.capped, false);
  assert.equal(t1.expiresAt, night + 25 * MIN);
  const t2 = store.touch({ thread, now: night + 20 * MIN }); // 想要 00:05，被 30 分钟 maxTtl 卡住
  assert.equal(t2.capped, true);
  assert.equal(t2.expiresAt, night + 30 * MIN, 'owner 深夜 maxTtl = 30 分钟');
});

test('未知 tier 不抛错，保守回落到 none 并标记', () => {
  const store = newStore();
  const res = store.open({ conversationKey: CONV, senderUin: '1001', tier: 'vip', now: BASE });
  assert.equal(res.ok, true);
  assert.equal(res.tier, 'none');
  assert.equal(res.unknownTier, true);
  assert.equal(res.quota, 3);
  assert.equal(normalizeTier('vip'), 'unknown');
  assert.equal(normalizeTier('主人'), 'owner');
  assert.equal(normalizeTier('同群'), 'group');
  assert.equal(normalizeTier(null), 'auto');
});

test("tier='auto'：群内默认同群档（陌生人档修正）、私聊默认无档、主人优先", () => {
  const store = newStore({ ownerUins: ['1000000001'] });
  const group = store.open({ conversationKey: CONV, senderUin: '7001', now: BASE });
  assert.equal(group.tier, 'group', '群里第一次被 @ 的人默认同群档，不是陌生档');
  assert.equal(group.autoTier, true);
  assert.equal(group.quota, 8);

  const priv = store.open({ conversationKey: 'qq:u7001', senderUin: '7001', now: BASE });
  assert.equal(priv.tier, 'none', '私聊陌生人默认无档');
  assert.equal(priv.quota, 3);

  const owner = store.open({ conversationKey: CONV, senderUin: '1000000001', now: BASE });
  assert.equal(owner.tier, 'owner');
  assert.equal(owner.quota, Infinity);

  // 设计稿 §三：群内首互动 0.35 → 同群；私聊首互动 0.15 → 无档
  assert.equal(tierFromScore(0.35), 'group');
  assert.equal(tierFromScore(0.15), 'none');
  assert.equal(tierFromScore(0.2), 'none');
  assert.equal(tierFromScore(0.5), 'friend');
  assert.equal(tierFromScore(0.8), 'close');
  assert.equal(tierFromScore(0.9, { owner: true }), 'owner');
  assert.equal(defaultTierForScene('group'), 'group');
  assert.equal(defaultTierForScene('private'), 'none');
});

test('对 undefined / null / NaN / 未知 thread 全面防御（不抛错）', () => {
  const store = newStore();
  const calls = [
    () => store.open(),
    () => store.open({}),
    () => store.open({ conversationKey: null, senderUin: undefined, now: NaN }),
    () => store.touch(),
    () => store.touch({ thread: 'no-such-thread', now: NaN }),
    () => store.consume(),
    () => store.consume({ thread: null, now: undefined }),
    () => store.check(),
    () => store.check({ thread: 'qq:gX#404' }),
    () => store.suspend(),
    () => store.resume(),
    () => store.close(),
    () => store.close({ thread: 'nope', reason: 'whatever' }),
    () => store.tick(),
    () => store.tick({ now: NaN }),
    () => store.threads(),
    () => store.getThread({}),
    () => store.stats(),
    () => store.reset(),
  ];
  for (const call of calls) call();

  const badOpen = store.open({ conversationKey: CONV, now: BASE });
  assert.equal(badOpen.ok, false);
  assert.equal(badOpen.opened, false);
  assert.equal(badOpen.reason, 'invalid_target');

  const missing = store.check({ thread: 'qq:gzzz#1' });
  assert.equal(missing.active, false);
  assert.equal(missing.canReply, false);
  assert.equal(missing.state, 'missing');
  assert.equal(missing.closeHint, null);
  assert.equal(missing.tier, null);

  const inv = store.touch({ thread: 'not-a-thread' });
  assert.equal(inv.ok, false);
  assert.equal(inv.reason, 'invalid_target');
});

test('close：合法原因 / 未知原因回落 / 重复关闭', () => {
  const store = newStore();
  const a = store.open({ conversationKey: 'qq:g1', senderUin: '1', tier: 'friend', now: BASE });
  const c1 = store.close({ thread: a.thread, now: at(MIN), reason: 'self_closed' });
  assert.equal(c1.ok, true);
  assert.equal(c1.closed, true);
  assert.equal(c1.reason, 'self_closed');
  assert.equal(c1.closeHint, null);

  const b = store.open({ conversationKey: 'qq:g1', senderUin: '2', tier: 'friend', now: BASE });
  const c2 = store.close({ thread: b.thread, now: at(MIN), reason: '不记得了' });
  assert.equal(c2.ok, true);
  assert.equal(c2.reason, 'self_closed', '枚举外原因回落 self_closed 而不是抛错');
  assert.equal(c2.reasonFallback, true);

  const again = store.close({ thread: b.thread, now: at(2 * MIN), reason: 'self_closed' });
  assert.equal(again.ok, false);
  assert.equal(again.closed, false);
  assert.equal(again.reason, 'no_window');

  const quota = store.open({ conversationKey: 'qq:g1', senderUin: '3', tier: 'none', now: BASE });
  for (let i = 0; i < 3; i += 1) store.consume({ thread: quota.thread, now: at(i * 61_000) });
  const c3 = store.close({ thread: quota.thread, now: at(200_000), reason: 'quota_exhausted' });
  assert.equal(c3.reason, 'quota_exhausted');
  assert.equal(c3.closeHint, 'quota_exhausted');
  // 非 superseded 的关闭不留垃圾：窗口直接从表里删除，check 看到的是 missing
  assert.equal(store.check({ thread: quota.thread, now: at(200_000) }).state, 'missing');
});

test('挂起期间不能 consume，且不扣额度', () => {
  const store = newStore();
  const { thread } = store.open({ conversationKey: CONV, senderUin: '1001', tier: 'friend', now: BASE });
  store.suspend({ thread, now: at(MIN) });
  const res = store.consume({ thread, now: at(2 * MIN) });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'suspended');
  assert.equal(res.quotaLeft, 12, '挂起时 consume 不扣额度');
  store.resume({ thread, now: at(3 * MIN) });
  assert.equal(store.consume({ thread, now: at(3 * MIN) }).quotaLeft, 11);
});

test('不同会话互不挤占名额；同会话 maxConcurrent 可配置', () => {
  const store = newStore({ maxConcurrent: 2 });
  store.open({ conversationKey: 'qq:gA', senderUin: '1', tier: 'group', now: BASE });
  store.open({ conversationKey: 'qq:gA', senderUin: '2', tier: 'group', now: BASE });
  store.open({ conversationKey: 'qq:gB', senderUin: '1', tier: 'group', now: BASE });
  store.open({ conversationKey: 'qq:gB', senderUin: '2', tier: 'group', now: BASE });
  assert.equal(store.stats().windows, 4, '并发上限是按会话算的，不是全局');

  const strict = newStore({ maxConcurrent: 1 });
  strict.open({ conversationKey: 'qq:gC', senderUin: '1', tier: 'group', now: BASE });
  const rejected = strict.open({ conversationKey: 'qq:gC', senderUin: '2', tier: 'group', now: BASE });
  assert.equal(rejected.reason, 'max_concurrent');
  const preempt = strict.open({ conversationKey: 'qq:gC', senderUin: '3', tier: 'owner', now: BASE });
  assert.equal(preempt.opened, true);
  assert.deepEqual(preempt.superseded, ['qq:gC#1']);
});

test('关闭的窗口不留垃圾；坟场到点清理（不无限增长）', () => {
  const store = newStore({ maxConcurrent: 1 });
  const conv = 'qq:gc';
  for (let i = 0; i < 30; i += 1) {
    store.open({ conversationKey: conv, senderUin: String(100 + i), tier: 'group', now: at(i * 1000) });
  }
  assert.equal(store.stats().windows, 1, '活跃窗口数被 maxConcurrent 卡住');
  assert.ok(store.stats().graveyard <= 30);
  store.tick({ now: at(30 * 1000 + 11 * MIN) });
  assert.equal(store.stats().graveyard, 0, '超过 10 分钟的坟场必须清掉');

  const fresh = newStore();
  for (let i = 0; i < 40; i += 1) {
    const key = `qq:u${i}`;
    fresh.open({ conversationKey: key, senderUin: String(i), tier: 'none', now: BASE });
    fresh.close({ thread: `${key}#${i}`, now: BASE + 1, reason: 'self_closed' });
  }
  assert.equal(fresh.stats().windows, 0);
  assert.equal(fresh.stats().graveyard, 0, 'self_closed 不进坟场');
});

test('check 对活跃窗口返回完整字段集', () => {
  const store = newStore();
  const { thread } = store.open({ conversationKey: CONV, senderUin: '1001', tier: 'friend', now: BASE });
  const view = store.check({ thread, now: at(MIN) });
  assert.equal(view.thread, thread);
  assert.equal(view.tier, 'friend');
  assert.equal(view.open, true);
  assert.equal(view.active, true);
  assert.equal(view.state, 'active');
  assert.equal(view.canReply, true);
  assert.equal(view.ttlLeftMs, 14 * MIN);
  assert.equal(view.quotaLeft, 12);
  assert.equal(view.perMinuteLeft, 3);
  assert.equal(view.closeHint, null);
  assert.equal(view.reason, 'ok');
  assert.ok(Array.isArray(store.threads({ conversationKey: CONV })));
  assert.equal(store.threads({ conversationKey: CONV }).length, 1);
  assert.equal(store.getThread({ thread, now: at(MIN) }).state, 'active');
  assert.equal(store.getThread({ thread: 'qq:gX#1' }), null);
});

test('TTL 将尽提前给 ttl_expiring（供上层收尾）', () => {
  const store = newStore({ warnTtlMs: 60_000 });
  const { thread } = store.open({ conversationKey: CONV, senderUin: '1001', tier: 'none', now: BASE });
  assert.equal(store.check({ thread, now: at(3 * MIN) }).closeHint, null);
  const near = store.check({ thread, now: at(4 * MIN + 30_000) });
  assert.equal(near.closeHint, 'ttl_expiring');
  assert.equal(near.canReply, true, '还能回，但要收尾了');
});

test('config 覆盖档位表（quotaByTier）', () => {
  const store = newStore({ quotaByTier: { group: { quota: 5, ttlMin: 8 } }, maxConcurrent: 3 });
  const res = store.open({ conversationKey: CONV, senderUin: '1001', tier: 'group', now: BASE });
  assert.equal(res.quota, 5);
  assert.equal(res.ttlMs, 8 * MIN);
  assert.equal(store.tierTable().group.quota, 5);
  assert.equal(store.tierTable().none.quota, 3, '未覆盖的档位保持设计稿数值');
  assert.equal(store.maxConcurrent, 3);
});

test('关闭原因枚举完整', () => {
  assert.deepEqual([...CLOSE_REASONS], ['ttl_expired', 'quota_exhausted', 'self_closed', 'superseded']);
});

test('总容量兜底：窗口表不会被撑爆（capacity）', () => {
  const store = newStore({ maxWindows: 8 });
  for (let i = 0; i < 8; i += 1) {
    const res = store.open({ conversationKey: `qq:gCap${i}`, senderUin: '1', tier: 'group', now: BASE });
    assert.equal(res.opened, true, `第 ${i + 1} 个应成功`);
  }
  const overflow = store.open({ conversationKey: 'qq:gCapX', senderUin: '1', tier: 'owner', now: BASE });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.reason, 'capacity');
  assert.equal(store.stats().windows, 8);
  // 关掉一个就又能开
  store.close({ thread: 'qq:gCap0#1', now: at(MIN), reason: 'self_closed' });
  assert.equal(store.open({ conversationKey: 'qq:gCapX', senderUin: '1', tier: 'owner', now: at(MIN) }).opened, true);
});

test('resume 对本来活跃的窗口：already_active（幂等友好）', () => {
  const store = newStore();
  const { thread } = store.open({ conversationKey: CONV, senderUin: '1001', tier: 'friend', now: BASE });
  const res = store.resume({ thread, now: at(MIN) });
  assert.equal(res.ok, false);
  assert.equal(res.state, 'active');
  assert.equal(res.reason, 'already_active');
  assert.equal(store.check({ thread, now: at(MIN) }).canReply, true);
});

test('只给 thread 也能操作（不需要 conversationKey/senderUin）', () => {
  const store = newStore();
  const res = store.open({ thread: 'qq:gT#42', tier: 'group', now: BASE });
  assert.equal(res.ok, true);
  assert.equal(res.thread, 'qq:gT#42');
  assert.equal(res.tier, 'group');
  assert.deepEqual(store.threads({ conversationKey: 'qq:gT' }).map((item) => item.thread), ['qq:gT#42']);
  assert.equal(store.consume({ thread: 'qq:gT#42', now: at(1000) }).quotaLeft, 7);
  assert.equal(store.close({ thread: 'qq:gT#42', now: at(2000), reason: 'self_closed' }).ok, true);
});

test('过期未 tick 的窗口：consume/touch 会先回收再拒绝，不会凭空扣额度', () => {
  const store = newStore();
  const { thread } = store.open({ conversationKey: CONV, senderUin: '1001', tier: 'none', now: BASE });
  const consumed = store.consume({ thread, now: at(6 * MIN) });
  assert.equal(consumed.ok, false);
  assert.equal(consumed.reason, 'ttl_expired');
  assert.equal(store.stats().windows, 0, '过期窗口被就地回收');
  const touched = store.touch({ thread, now: at(7 * MIN) });
  assert.equal(touched.ok, false);
  assert.equal(touched.reason, 'no_window');
});

/* ------------------------------------------------------------------ 汇总 */

console.log('');
console.log(`TOTAL ${pass + fail} PASS ${pass} FAIL ${fail}`);
if (fail > 0) {
  console.log('');
  for (const item of failures) {
    console.log(`--- ${item.name}`);
    console.log(item.error && item.error.stack ? item.error.stack : String(item.error));
  }
  process.exit(1);
}
