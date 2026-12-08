/**
 * dsh-turn.mjs — 给 DSH 投一回合，并拿回她的回复。零依赖（Node >= 22）。
 *
 * 通路（从 app.asar 的 typert 网关描述符反查 + 真实 HTTP 调用验证）：
 *   POST {base}/api/session/create   → { sessionId }              建会话
 *   POST {base}/api/session/prompt   → { accepted: true }         只回执，不含回复
 *   POST {base}/api/session/page     → { records: [event…] }      轮询这里取回复
 *
 * 每个请求都是同一个 RPC 信封：
 *   { type:"client-request", rpcId, method:"<endpoint>", payload:{ args:{...} } }
 * 响应：
 *   { type:"server-response", rpcId, result:{ ok:true, value } | { ok:false, error } }
 *
 * cookie 自己签：
 *   name  = "dsh-auth-" + base64url(sha256(authority))
 *   value = "v1." + base64url(JSON{version:1,authority,issuedAt,expiresAt}) + "." + base64url(HMAC-SHA256)
 *   authority = base URL 的 host 原样（带端口）；secret 在
 *   ~/.dsh/.credentials.yaml 的 records.client-connection/browser-session.secret
 *
 * 回合完成的判据：事件 `turn/end`（data.turn = 轮号）。
 * 回复 = 该轮最后一条 `assistant/message` 里 type=text 的内容拼接。
 *
 * 用法（作为插件内部模块；已去掉 E11 的 CLI 入口）：
 *   import { DshTurnClient } from './dsh-turn.mjs';
 *   const client = new DshTurnClient({ baseUrl, cwd, agentPreset, mapPath });
 *   const { reply } = await client.turn({ session_id, text });
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_BASE = 'http://127.0.0.1:50940';
export const DEFAULT_TIMEOUT_MS = 120_000;

/* ------------------------------------------------------------------ cookie */

function credentialsPath() {
  if (process.env.DSH_CRED_FILE) return process.env.DSH_CRED_FILE;
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, '.credentials.yaml');
}

/** 从凭证文件取 browser-session 的 secret（32 字节 Buffer）。 */
export function readSecret(file = credentialsPath()) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const TARGET = 'client-connection/browser-session';
  let inRecords = false;
  let inTarget = false;
  for (const line of lines) {
    if (/^\S/.test(line)) { inRecords = /^records:\s*$/.test(line); inTarget = false; continue; }
    if (!inRecords) continue;
    const key = line.match(/^ {2}([^\s:#][^:]*):\s*$/);
    if (key) { inTarget = key[1].trim() === TARGET; continue; }
    if (!inTarget) continue;
    const m = line.match(/^\s+secret:\s*(\S+)\s*$/);
    if (m) {
      const secret = Buffer.from(m[1].replace(/^["']|["']$/g, ''), 'base64url');
      if (secret.byteLength !== 32) throw new Error(`browser-session secret 不是 32 字节：${secret.byteLength}`);
      return secret;
    }
  }
  throw new Error(`凭证文件里找不到 ${TARGET} 的 secret：${file}`);
}

/** 签一个 DSH 浏览器会话 cookie（name=value 字符串）。 */
export function mintCookie(authority, { days = 7, secret } = {}) {
  const s = secret || readSecret();
  const now = Date.now();
  const payload = { version: 1, authority, issuedAt: now, expiresAt: now + Math.round(days * 86400000) };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const name = 'dsh-auth-' + crypto.createHash('sha256').update(authority).digest('base64url');
  const sig = crypto.createHmac('sha256', s).update(body).digest('base64url');
  return `${name}=v1.${body}.${sig}`;
}

/**
 * 现查本机 DSH 的 baseUrl（DSH 每次启动端口会变）。
 * 顺序：DSH_BASE_URL 环境变量 → 调用方给的候选端口 → netstat 里 127.0.0.1 的
 * LISTENING 端口逐个探（认 DSH 的特征响应）。
 * @returns {Promise<string|null>}
 */
export async function discoverBaseUrl({ host = '127.0.0.1', ports = [], timeoutMs = 1500, debug = false } = {}) {
  // 判定"真的是 DSH"：拿签好的 cookie 打一次 session/list，认 RPC 信封。
  // 只看着"有个网页活着"不行 —— 本机别的东西也会在 127.0.0.1 上报 200。
  const probe = async (base) => {
    let authority;
    try { authority = new URL(base).host; } catch { return false; }
    let cookie;
    try { cookie = mintCookie(authority); } catch { return false; }
    try {
      const r = await fetch(`${base}/api/session/list`, {
        method: 'POST',
        headers: { cookie, origin: base, 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'probe', method: 'session/list', payload: { args: { _request: {} } } }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await r.text();
      const ok = r.status === 200 && text.includes('"server-response"');
      if (debug) console.error(`[discover] ${base} -> ${r.status} ${ok ? 'DSH' : 'no'}`);
      return ok;
    } catch (e) {
      if (debug) console.error(`[discover] ${base} -> ${e.message}`);
      return false;
    }
  };

  if (process.env.DSH_BASE_URL) {
    const base = process.env.DSH_BASE_URL.replace(/\/+$/, '');
    if (await probe(base)) return base;
  }
  for (const p of ports) {
    const base = `http://${host}:${Number(p)}`;
    if (await probe(base)) return base;
  }

  // netstat 枚举本机监听端口（Windows / Linux 都有 netstat）
  let out = '';
  try {
    const { execFileSync } = await import('node:child_process');
    out = execFileSync('netstat', ['-ano'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  } catch { return null; }
  const candidates = new Set();
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^\s*TCP\s+(\d{1,3}(?:\.\d{1,3}){3}):(\d+)\s+\S+\s+LISTENING/i);
    if (m && (m[1] === host || m[1] === '0.0.0.0' || m[1] === '::')) candidates.add(Number(m[2]));
  }
  const list = [...candidates].filter((p) => p >= 1024);
  for (let i = 0; i < list.length; i += 8) {
    const batch = list.slice(i, i + 8);
    const results = await Promise.all(batch.map(async (p) => ((await probe(`http://${host}:${p}`)) ? `http://${host}:${p}` : null)));
    const hit = results.find(Boolean);
    if (hit) return hit;
  }
  return null;
}

/* ------------------------------------------------------------------ client */

export class DshError extends Error {
  constructor(message, { code, details, status } = {}) {
    super(message);
    this.name = 'DshError';
    this.code = code;
    this.details = details;
    this.status = status;
  }
}

export class DshClient {
  constructor({ baseUrl = DEFAULT_BASE, rpcTimeoutMs, timeoutMs, cookie } = {}) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.authority = new URL(this.baseUrl).host;
    this.timeoutMs = rpcTimeoutMs ?? timeoutMs ?? 30_000; // 单次 RPC 的超时，不是整轮预算
    this._cookie = cookie || null;
  }

  get cookie() {
    if (!this._cookie) this._cookie = mintCookie(this.authority);
    return this._cookie;
  }

  /** 一次 typert RPC：POST /api/<endpoint>。 */
  async rpc(endpoint, args = {}, { timeoutMs } = {}) {
    const envelope = {
      type: 'client-request',
      rpcId: crypto.randomUUID(),
      method: endpoint,
      payload: { args },
    };
    const body = JSON.stringify(envelope);
    const send = (cookie) =>
      fetch(`${this.baseUrl}/api/${endpoint}`, {
        method: 'POST',
        headers: { cookie, origin: this.baseUrl, 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(timeoutMs || this.timeoutMs),
      });

    let res = await send(this.cookie);
    if (res.status === 401) {
      // cookie 过期/签错：重签一次再试
      this._cookie = mintCookie(this.authority);
      res = await send(this._cookie);
    }
    const text = await res.text();
    if (!res.ok) throw new DshError(`DSH ${endpoint}: HTTP ${res.status} ${text.slice(0, 300)}`, { status: res.status });
    return this._unwrap(endpoint, text);
  }

  _unwrap(endpoint, text) {
    let env;
    try { env = text ? JSON.parse(text) : {}; } catch {
      throw new DshError(`DSH ${endpoint}: 返回不是 JSON: ${text.slice(0, 200)}`);
    }
    if (env.type !== 'server-response') {
      throw new DshError(`DSH ${endpoint}: 非 server-response: ${text.slice(0, 200)}`);
    }
    const r = env.result || {};
    if (!r.ok) {
      const e = r.error || {};
      throw new DshError(
        `DSH ${endpoint}: ${e.code || 'error'} ${e.message || ''}${e.details ? ' ' + JSON.stringify(e.details) : ''}`,
        { code: e.code, details: e.details },
      );
    }
    return r.value;
  }

  /** 会话列表（只读）。 */
  list() { return this.rpc('session/list', { _request: {} }); }

  /** 新建或复用会话。cwd / workspaceId / sessionId 都可选。 */
  create({ cwd, sessionId, agentPreset, workspaceId } = {}) {
    const request = {};
    if (cwd) request.cwd = cwd;
    if (sessionId) request.sessionId = sessionId;
    if (agentPreset) request.agentPreset = agentPreset;
    if (workspaceId) request.workspaceId = workspaceId;
    return this.rpc('session/create', { request });
  }

  /**
   * 取会话当前持久化游标。
   * 网关没有独立的"给游标"接口；session/page 越界时会在错误里报出真实游标
   * （"session page through seq N is past cursor M"），用一次探测拿它。
   * 探测失败再退回 session/projections 的 asOfSeq 水位。
   */
  async cursor(sessionId) {
    try {
      await this.rpc('session/page', {
        request: { address: { kind: 'session', sessionId }, throughSeq: Number.MAX_SAFE_INTEGER, maxMessages: 1 },
      });
      return Number.MAX_SAFE_INTEGER;
    } catch (e) {
      const m = /past cursor (\d+)/.exec(e.message || '');
      if (m) return Number(m[1]);
      try {
        const p = await this.rpc('session/projections', { request: { sessionId } });
        if (p && typeof p.asOfSeq === 'number') return p.asOfSeq;
      } catch { /* 忽略，抛原始错误 */ }
      if (/past cursor|empty|no events|not found/i.test(e.message || '')) return 0;
      throw e;
    }
  }

  /** 读一页历史（throughSeq 必须 <= cursor）。 */
  page(sessionId, throughSeq, maxMessages = 8) {
    return this.rpc('session/page', {
      request: { address: { kind: 'session', sessionId }, throughSeq, maxMessages },
    });
  }

  /** 投一条 prompt（支持多模态 images，只拿回执 accepted:true）。 */
  prompt({ sessionId, text, images = [], mode = 'queue', requestId, clientTimeZone } = {}) {
    const content = [];
    if (typeof text === 'string' && text.length > 0) {
      content.push({ type: 'text', text });
    }
    if (Array.isArray(images)) {
      for (const img of images) {
        if (!img || typeof img !== 'object') continue;
        if (typeof img.mediaType === 'string' && typeof img.data === 'string' && img.data.length > 0) {
          const block = { type: 'image', mediaType: img.mediaType, data: img.data };
          if (typeof img.name === 'string' && img.name.trim()) {
            block.name = img.name.trim().slice(0, 120);
          }
          content.push(block);
        }
      }
    }
    if (content.length === 0) {
      content.push({ type: 'text', text: '' });
    }
    return this.rpc('session/prompt', {
      request: {
        requestId: requestId || crypto.randomUUID(),
        sessionId,
        mode,
        content,
        ...(clientTimeZone ? { clientTimeZone } : {}),
      },
    });
  }

  /** 取消当前回合（可选，桥不需要）。 */
  cancel({ sessionId } = {}) {
    return this.rpc('session/cancel', { request: { sessionId } });
  }
}

/* ------------------------------------------------------- 回合与回复的提取 */

/** 扫一页 records，得到最新轮号、已结束的轮号集合、以及事件数组。 */
export function extractTurn(records) {
  const events = (records || []).map((r) => (r && r.event) || r).filter((e) => e && typeof e.type === 'string');
  let lastTurn = null;
  const doneTurns = new Set();
  for (const e of events) {
    const t = e.data?.turn;
    if (typeof t !== 'number') continue;
    if (e.type === 'assistant/message' || e.type === 'turn/start' || e.type === 'turn/end') {
      lastTurn = lastTurn === null ? t : Math.max(lastTurn, t);
    }
    if (e.type === 'turn/end') doneTurns.add(t);
  }
  return { lastTurn, doneTurns, events };
}

/** 取某一轮里最后一条 assistant/message 的纯文本（拼接 type=text 部分）。 */
export function usageOfTurn(events, turn) {
  let usage = null;
  for (const e of events) {
    if (e.type !== 'assistant/message') continue;
    if (e.data?.turn !== turn) continue;
    if (e.data?.usage && typeof e.data.usage === 'object') {
      usage = e.data.usage;
    }
  }
  if (!usage) return null;
  const inputTokens = Number(usage.inputTokens ?? 0) || 0;
  const outputTokens = Number(usage.outputTokens ?? 0) || 0;
  const cacheReadTokens = Number(usage.cacheReadTokens ?? 0) || 0;
  const cacheWriteTokens = Number(usage.cacheWriteTokens ?? 0) || 0;
  const totalTokens = Number(usage.totalTokens ?? (inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens)) || 0;
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens };
}

export function replyOfTurn(events, turn) {
  let text = null;
  for (const e of events) {
    if (e.type !== 'assistant/message') continue;
    if (e.data?.turn !== turn) continue;
    const parts = e.data?.message?.content;
    if (!Array.isArray(parts)) continue;
    const joined = parts
      .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('');
    if (joined.trim() !== '') text = joined;
  }
  return text;
}

/* --------------------------------------------------------------- 主流程 */

/**
 * 投一回合并等最终回复。
 * @param {{
 *   text: string,
 *   sessionId?: string,      // 续用已有 DSH 会话
 *   cwd?: string,            // 新建会话时的工作目录
 *   baseUrl?: string,
 *   timeoutMs?: number,
 *   pollMs?: number,
 *   client?: DshClient,
 *   onProgress?: (p: {phase: string, turn?: number|null, waitedMs: number}) => void,
 * }} opts
 * @returns {Promise<{reply: string, sessionId: string, turn: number|null, timedOut: boolean}>}
 */
export async function turn(opts = {}) {
  const {
    text,
    images = [],
    sessionId: wantedSession,
    cwd,
    baseUrl = process.env.DSH_BASE_URL || DEFAULT_BASE,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    pollMs = 700,
    client,
    onProgress,
  } = opts;
  const hasImages = Array.isArray(images) && images.length > 0;
  if ((typeof text !== 'string' || text.trim() === '') && !hasImages) {
    throw new Error('text 和 images 不能同时为空');
  }

  const dsh = client || new DshClient({ baseUrl, rpcTimeoutMs: opts.rpcTimeoutMs });
  const t0 = Date.now();
  const tick = (phase, extra = {}) => { try { onProgress?.({ phase, waitedMs: Date.now() - t0, ...extra }); } catch { /* 回调异常不影响主流程 */ } };

  // 1) 会话
  let sessionId = wantedSession;
  if (!sessionId) {
    tick('creating');
    const created = await dsh.create({ cwd });
    sessionId = created.sessionId;
  }

  // 2) 投递前的基线（游标 + 已有轮号）
  const before = await dsh.cursor(sessionId);
  const baseInfo = extractTurn((await dsh.page(sessionId, before, 4)).records);

  // 3) 投递
  tick('prompting');
  await dsh.prompt({ sessionId, text, images });
  tick('prompted');

  // 4) 轮询到本轮结束（单次请求失败不判死，等到 deadline 为止）
  const deadline = Date.now() + timeoutMs;
  let lastTurn = baseInfo.lastTurn;
  let lastError = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    let info;
    let cur = 0;
    try {
      cur = await dsh.cursor(sessionId);
      if (cur <= before) { tick('waiting', { turn: lastTurn }); continue; }
      info = extractTurn((await dsh.page(sessionId, cur, 8)).records);
    } catch (e) {
      lastError = e;
      tick('waiting', { turn: lastTurn });
      continue;
    }
    if (info.lastTurn !== null) lastTurn = info.lastTurn;
    tick('waiting', { turn: lastTurn });

    const fresh = [...info.doneTurns].filter((t) => baseInfo.lastTurn === null || t > baseInfo.lastTurn);
    if (fresh.length === 0) continue;
    const t = Math.max(...fresh);
    let reply = replyOfTurn(info.events, t);
    if (reply === null) {
      // 这一轮步数很多时，8 条消息的窗口可能切不到最终文本：放宽窗口再找
      for (const budget of [40, 120]) {
        try {
          const wide = extractTurn((await dsh.page(sessionId, cur, budget)).records);
          reply = replyOfTurn(wide.events, t);
        } catch { /* 窗口放宽失败就用空串 */ }
        if (reply !== null) break;
      }
    }
    // 回合已结束：有文本就返回，没文本（纯工具轮/沉默）就是空串
    const usage = usageOfTurn(info.events, t);
    return { reply: reply ?? '', sessionId, turn: t, timedOut: false, usage };
  }

  return { reply: '', sessionId, turn: lastTurn, timedOut: true, error: lastError ? String(lastError.message) : undefined };
}

/* ------------------------------------------- 桥的 drop-in 客户端（替代 HTTP） */

/**
 * 桥的 `dsh.turn(payload)` 契约的本地实现：
 *   入: { session_id, session_key, text, ... }   （桥自己的稳定会话 id）
 *   出: { reply }
 *
 * 内部把桥的 session_id 映射到 DSH 的 sessionId（持久化到 mapPath），
 * 于是同一个 QQ 会话始终落在同一个 DSH 会话里 —— 上下文连续。
 */
export class DshTurnClient {
  constructor({
    baseUrl = process.env.DSH_BASE_URL || DEFAULT_BASE,
    cwd = process.cwd(),
    timeoutMs = DEFAULT_TIMEOUT_MS,
    rpcTimeoutMs = 30_000,
    pollMs = 700,
    mapPath = null,
    agentPreset = undefined,
    cookie = null, // 只给测试/特殊部署用：给了就不再从 ~/.dsh 签 cookie
    logger = () => {},
  } = {}) {
    this.dsh = new DshClient({ baseUrl, rpcTimeoutMs, cookie });
    this.baseUrl = this.dsh.baseUrl;
    this.cwd = cwd;
    this.timeoutMs = timeoutMs;
    this.pollMs = pollMs;
    this.mapPath = mapPath;
    this.agentPreset = agentPreset;
    this.logger = logger;
    this.map = mapPath ? readJsonFile(mapPath, {}) : {};
  }

  _save() {
    if (!this.mapPath) return;
    try {
      fs.mkdirSync(path.dirname(this.mapPath), { recursive: true });
      fs.writeFileSync(this.mapPath, JSON.stringify(this.map, null, 2));
    } catch (e) { this.logger(`[dsh-turn] 会话映射写入失败: ${e.message}`); }
  }

  /** 桥的 session_id → DSH sessionId；没有就建一个。 */
  async resolveDshSession(bridgeSessionId) {
    if (!bridgeSessionId) throw new Error('DshTurnClient: payload 缺少 session_id');
    const existing = this.map[bridgeSessionId];
    if (existing) return existing;
    const created = await this.dsh.create({ cwd: this.cwd, agentPreset: this.agentPreset });
    this.map[bridgeSessionId] = created.sessionId;
    this._save();
    return created.sessionId;
  }

  /** 平滑轮换到全新 DSH 会话（不带旧长上下文）。 */
  async rotateSession(bridgeSessionId) {
    if (!bridgeSessionId) throw new Error('DshTurnClient: payload 缺少 session_id');
    const created = await this.dsh.create({ cwd: this.cwd, agentPreset: this.agentPreset });
    this.map[bridgeSessionId] = created.sessionId;
    this._save();
    return created.sessionId;
  }

  /** 与 DshHttpClient.turn 同签名，返回 { reply, sessionId, dshSessionId, turn }。 */
  async turn(payload = {}) {
    const bridgeSessionId = payload.session_id ?? payload.sessionId ?? payload.session_key;
    let dshSessionId = await this.resolveDshSession(bridgeSessionId);
    const images = Array.isArray(payload.images) ? payload.images : [];

    const run = () =>
      turn({
        text: String(payload.text ?? ''),
        images,
        sessionId: dshSessionId,
        cwd: this.cwd,
        timeoutMs: this.timeoutMs,
        pollMs: this.pollMs,
        client: this.dsh,
      });

    let res;
    try {
      res = await run();
    } catch (e) {
      // 会话可能被删了：重建一次，映射跟着换
      this.logger(`[dsh-turn] 回合失败，重建会话后重试一次: ${e.message}`);
      const created = await this.dsh.create({ cwd: this.cwd, agentPreset: this.agentPreset });
      dshSessionId = created.sessionId;
      this.map[bridgeSessionId] = dshSessionId;
      this._save();
      res = await run();
    }

    return {
      reply: res.reply,
      sessionId: bridgeSessionId,
      dshSessionId,
      turn: res.turn,
      timedOut: res.timedOut,
      usage: res.usage ?? null,
    };
  }
}

function readJsonFile(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
