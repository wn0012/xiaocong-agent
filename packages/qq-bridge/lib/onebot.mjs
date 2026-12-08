/**
 * OneBot 11 WebSocket 客户端（零依赖，用 Node 22+ 的全局 WebSocket）。
 *
 * - 收事件：服务端推来的 JSON（post_type: message / notice / meta_event）
 * - 发动作：{action, params, echo}，用 echo 匹配响应
 * - 断线重连：指数退避，1s → 30s
 * - access_token：OneBot 11 支持 ?access_token=...（浏览器式 WS 不能自定义头）
 *
 * 只实现桥需要的最小面：send_group_msg / send_private_msg / 事件分发。
 */

export class OneBotWs {
  constructor({
    url,
    accessToken = '',
    logger = console,
    autoReconnect = true,
    reconnectBaseMs = 1000,
    reconnectMaxMs = 30_000,
    callTimeoutMs = 15_000,
  } = {}) {
    if (!url) throw new Error('OneBotWs 缺少 url');
    this.url = url;
    this.accessToken = accessToken;
    this.logger = logger;
    this.autoReconnect = autoReconnect;
    this.reconnectBaseMs = reconnectBaseMs;
    this.reconnectMaxMs = reconnectMaxMs;
    this.callTimeoutMs = callTimeoutMs;

    this.ws = null;
    this.handler = null;
    this.pending = new Map();
    this.seq = 0;
    this.closedByUser = false;
    this.hasOpened = false;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
  }

  get connected() {
    return this.ws?.readyState === 1;
  }

  onEvent(handler) {
    this.handler = handler;
  }

  #targetUrl() {
    const target = new URL(this.url);
    if (this.accessToken && !target.searchParams.has('access_token')) {
      target.searchParams.set('access_token', this.accessToken);
    }
    return target.toString();
  }

  connect() {
    this.closedByUser = false;
    return new Promise((resolve, reject) => {
      this.#open(resolve, reject);
    }).catch((error) => {
      // 首次连接失败时不要再挂着重连定时器，否则 CLI 退不出去。
      this.close();
      throw error;
    });
  }

  #open(resolve, reject) {
    let settled = false;
    const settleOk = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const settleFail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    let ws;
    try {
      ws = new WebSocket(this.#targetUrl());
    } catch (error) {
      settleFail(error);
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.reconnectAttempt = 0;
      this.hasOpened = true;
      this.logger('[onebot] 已连接');
      settleOk();
    });

    ws.addEventListener('message', (event) => {
      const text =
        typeof event.data === 'string'
          ? event.data
          : Buffer.isBuffer(event.data)
            ? event.data.toString('utf8')
            : String(event.data);
      this.#onPayload(text);
    });

    ws.addEventListener('error', (event) => {
      const message =
        event?.error?.message || event?.message || '连接被拒绝或网络不可达';
      settleFail(new Error(`OneBot 连接失败（${this.url}）: ${message}`));
    });

    ws.addEventListener('close', (event) => {
      this.logger(`[onebot] 连接关闭 code=${event.code ?? '?'} reason=${event.reason ?? ''}`);
      this.#rejectAll(new Error('OneBot 连接已关闭'));
      if (this.ws === ws) this.ws = null;
      if (!this.closedByUser && this.autoReconnect && this.hasOpened) {
        this.#scheduleReconnect();
      }
    });
  }

  #scheduleReconnect() {
    if (this.reconnectTimer) return;
    const delay = Math.min(
      this.reconnectMaxMs,
      this.reconnectBaseMs * 2 ** Math.min(this.reconnectAttempt, 5),
    );
    this.reconnectAttempt += 1;
    this.logger(`[onebot] ${delay}ms 后重连（第 ${this.reconnectAttempt} 次）`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closedByUser) return;
      this.#open(
        () => {},
        (error) => this.logger(`[onebot] 重连失败: ${error.message}`),
      );
    }, delay);
  }

  #onPayload(text) {
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      this.logger(`[onebot] 收到非 JSON 数据: ${text.slice(0, 120)}`);
      return;
    }

    if (payload && payload.echo !== undefined && this.pending.has(String(payload.echo))) {
      const entry = this.pending.get(String(payload.echo));
      this.pending.delete(String(payload.echo));
      clearTimeout(entry.timer);
      if (payload.status === 'failed' || (payload.retcode !== undefined && payload.retcode !== 0)) {
        entry.reject(
          new Error(
            `OneBot ${entry.action} 失败: retcode=${payload.retcode ?? '?'} ${payload.wording ?? payload.message ?? ''}`,
          ),
        );
      } else {
        entry.resolve(payload.data ?? null);
      }
      return;
    }

    if (this.handler) {
      try {
        this.handler(payload);
      } catch (error) {
        this.logger(`[onebot] 事件处理异常: ${error.stack ?? error.message}`);
      }
    }
  }

  #rejectAll(error) {
    for (const [echo, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(echo);
    }
  }

  /**
   * 调用 OneBot 动作，返回 data。
   * @param {string} action
   * @param {object} params
   */
  call(action, params = {}) {
    if (!this.connected) {
      return Promise.reject(new Error(`OneBot 未连接，无法调用 ${action}`));
    }
    const echo = `${Date.now()}-${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(echo);
        reject(new Error(`OneBot ${action} 超时（${this.callTimeoutMs}ms）`));
      }, this.callTimeoutMs);
      this.pending.set(echo, { resolve, reject, timer, action });
      try {
        this.ws.send(JSON.stringify({ action, params, echo }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(echo);
        reject(error);
      }
    });
  }

  close() {
    this.closedByUser = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.#rejectAll(new Error('OneBot 客户端已关闭'));
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
  }
}
