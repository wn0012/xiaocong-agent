/**
 * 会话映射（D7：一个群一个会话；私聊一人一个会话）。
 *
 *   qq:g<群号>  → 固定 sessionId（群聊共享上下文）
 *   qq:u<uin>   → 每个用户一个 sessionId
 *
 * 持久化到 JSON：首次创建即落盘，重启后 key → sessionId 不变。
 * 桥先分配稳定的逻辑 sessionId；真实 DSH 侧若要求自己的 id，
 * 由 DSH 适配器按 session_key 换取，并把映射写回这里（见 结论.md §7）。
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export function sessionKeyFor({ messageType, groupId, userUin }) {
  if (messageType === 'group') {
    return `qq:g${String(groupId)}`;
  }
  return `qq:u${String(userUin)}`;
}

export class SessionMap {
  /**
   * @param {{filePath?: string|null, now?: () => number, logger?: (msg: string) => void}} options
   */
  constructor({ filePath = null, now = Date.now, logger = () => {} } = {}) {
    this.filePath = filePath ? path.resolve(filePath) : null;
    this.now = now;
    this.logger = logger;
    this.sessions = {};
    this.initPromise = null;
    this.writeChain = Promise.resolve();
  }

  init() {
    if (!this.initPromise) {
      this.initPromise = this.#load();
    }
    return this.initPromise;
  }

  async #load() {
    if (!this.filePath) return;
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const data = JSON.parse(raw);
      if (data && typeof data.sessions === 'object' && data.sessions !== null) {
        this.sessions = data.sessions;
      }
    } catch (error) {
      if (error.code === 'ENOENT') return;
      // 损坏文件不删除、不覆盖成空：改名留证，再以空表继续。
      const backupPath = `${this.filePath}.corrupt-${Date.now()}`;
      try {
        await fs.rename(this.filePath, backupPath);
        this.logger(`[session-map] 配置损坏，已改名保留: ${backupPath} (${error.message})`);
      } catch (renameError) {
        this.logger(`[session-map] 配置损坏且无法改名: ${error.message}; ${renameError.message}`);
      }
    }
  }

  async getOrCreate({ messageType, groupId, userUin }) {
    await this.init();
    const key = sessionKeyFor({ messageType, groupId, userUin });
    const now = this.now();

    let record = this.sessions[key];
    let created = false;
    if (!record) {
      record = {
        key,
        sessionId: randomUUID(),
        kind: messageType,
        groupId: messageType === 'group' ? String(groupId) : null,
        userUin: messageType === 'private' ? String(userUin) : null,
        createdAt: now,
        lastSeenAt: now,
      };
      this.sessions[key] = record;
      created = true;
      await this.persist();
    } else {
      record.lastSeenAt = now;
    }

    return { ...record, created };
  }

  get(key) {
    return this.sessions[key] ?? null;
  }

  all() {
    return Object.values(this.sessions).map((record) => ({ ...record }));
  }

  persist() {
    if (!this.filePath) return Promise.resolve();
    this.writeChain = this.writeChain.then(() => this.#write()).catch((error) => {
      this.logger(`[session-map] 落盘失败: ${error.message}`);
    });
    return this.writeChain;
  }

  async #write() {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    const payload = {
      version: 1,
      updatedAt: new Date(this.now()).toISOString(),
      sessions: this.sessions,
    };
    await fs.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    await fs.rename(tmpPath, this.filePath);
  }

  /** 测试/收尾用：强制写出当前快照。 */
  async flush() {
    await this.persist();
    await this.writeChain;
  }
}
