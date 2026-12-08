'use strict';
// 状态模块：JSON 单文件 + 原子替换 + 上一版备份 + 追加型 WAL。
// 空态判据不是 rev==0，而是「所有业务字段都是 null」——空和坏必须可区分。
const fs = require('node:fs');
const path = require('node:path');
const cfg = require('./config');

const SCHEMA = 'three-modules.state/1';
// 只有这些字段可以被 state_set 改；写错字段要报错，不能静默创建一个新键
const WRITABLE = ['mood', 'place', 'doing', 'last_wake_at'];

function emptyState() {
  return {
    schema: SCHEMA,
    rev: 0,
    mood: null,
    place: null,
    doing: null,
    last_wake_at: null,
    updated_at: null,
  };
}

function err(code, message, extra) {
  return Object.assign({ ok: false, isError: true, code, message }, extra || {});
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeAtomic(file, text) {
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file); // Windows 上 rename 会覆盖目标（MOVEFILE_REPLACE_EXISTING）
}

function ensureSeed(statePath) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  if (!fs.existsSync(statePath)) {
    writeAtomic(statePath, JSON.stringify(emptyState(), null, 2) + '\n');
    return true;
  }
  return false;
}

// 配套文件跟着状态文件走：换一个 statePath，last-good 和 WAL 一起换目录，
// 不会因为忘传了一个参数就悄悄写到别的地方去。
function pathsFor(opts = {}) {
  const statePath = opts.statePath || cfg.STATE_PATH;
  const dir = path.dirname(statePath);
  return {
    statePath,
    lastGoodPath: opts.lastGoodPath || path.join(dir, 'state.last-good.json'),
    walPath: opts.walPath || path.join(dir, 'state.wal.jsonl'),
  };
}

function stateGet(opts = {}) {
  const { statePath, lastGoodPath } = pathsFor(opts);

  const seeded = ensureSeed(statePath);
  if (seeded) return { ok: true, state: emptyState(), cold: true, source: 'seeded' };

  let parsed;
  try {
    parsed = readJson(statePath);
    if (!parsed || typeof parsed !== 'object' || parsed.schema !== SCHEMA) {
      throw new Error('schema 不匹配');
    }
  } catch (e) {
    // 坏 ≠ 空：能回退就回退并明说，回退不了才 cold
    if (fs.existsSync(lastGoodPath)) {
      try {
        const lg = readJson(lastGoodPath);
        return err('STATE_CORRUPT', `状态文件读坏了（${e.message}），已回退到上一版。`, {
          degraded: true,
          state: lg,
          cold: false,
        });
      } catch (_) {
        /* 上一版也坏，落到下面 */
      }
    }
    return { ok: true, state: emptyState(), cold: true, source: 'cold', corrupt: true };
  }

  const cold = WRITABLE.every((k) => parsed[k] === null || parsed[k] === undefined);
  return { ok: true, state: parsed, cold };
}

function stateSet(patch, opts = {}) {
  const { statePath, lastGoodPath, walPath } = pathsFor(opts);

  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return err('VALIDATION', '传入的不是一个对象，状态没有写成。');
  }
  const keys = Object.keys(patch);
  if (keys.length === 0) return err('VALIDATION', '没有要改的字段，状态没有写成。');
  const bad = keys.filter((k) => !WRITABLE.includes(k));
  if (bad.length) {
    return err('VALIDATION', `不认识的字段：${bad.join(',')}（可写：${WRITABLE.join(',')}），状态没有写成。`);
  }
  for (const k of keys) {
    const v = patch[k];
    if (v !== null && typeof v !== 'string') {
      return err('VALIDATION', `字段 ${k} 必须是字符串或 null，状态没有写成。`);
    }
  }

  // cur.ok === false 时 cur.state 是「回退出来的上一版」，不是空状态：
  // 用它当 base，坏一次才不会把这半小时的心情一起丢掉
  const cur = stateGet({ statePath, lastGoodPath });
  const base = cur.state || emptyState();
  const next = Object.assign({}, base, patch, {
    schema: SCHEMA,
    rev: Number(base.rev || 0) + 1,
    updated_at: new Date().toISOString(),
  });

  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.mkdirSync(path.dirname(lastGoodPath), { recursive: true });
  fs.mkdirSync(path.dirname(walPath), { recursive: true });
  // 只有「当前这份 state.json 是好的」才允许它覆盖备份，
  // 否则一次损坏就会把唯一的回退源盖成坏文件
  let currentIsGood = false;
  if (fs.existsSync(statePath)) {
    try {
      const probe = readJson(statePath);
      currentIsGood = !!(probe && typeof probe === 'object' && probe.schema === SCHEMA);
    } catch (_) {
      currentIsGood = false;
    }
  }
  if (currentIsGood) fs.copyFileSync(statePath, lastGoodPath);
  writeAtomic(statePath, JSON.stringify(next, null, 2) + '\n');

  const fd = fs.openSync(walPath, 'a');
  try {
    fs.writeFileSync(fd, JSON.stringify(next) + '\n', 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  return { ok: true, state: next, changed: keys, rev: next.rev };
}

module.exports = { stateGet, stateSet, emptyState, pathsFor, SCHEMA, WRITABLE };
