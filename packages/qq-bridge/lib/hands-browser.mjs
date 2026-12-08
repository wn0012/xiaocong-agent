// lib/hands-browser.mjs —— 中通道「云主机原生浏览器生活」（零外部依赖，原生 Edge/Chrome + 原生 WebSocket CDP）
// 核心：
//   1. 复用云主机原生浏览器，独立用户目录 C:\xiaocong\browser-profile 永久保留 Cookie 与登录态；
//   2. 通过编号 ref 交互元素树 + 正文提取，按需截图存 C:\xiaocong\playground\browser\；
//   3. 严格 SSRF/内网/敏感协议围栏，空闲 15 分钟自动休眠释放内存；
//   4. 遇到验证码、登录扫码、人脸识别或支付环节，停下并请主人协助。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { isSafeHttpImageUrl } from './media-image.mjs'

const DEFAULT_CDP_PORT = 9222
const DEFAULT_USER_DATA_DIR = 'C:\\xiaocong\\browser-profile'
const DEFAULT_SCREENSHOT_DIR = 'C:\\xiaocong\\playground\\browser'
const DEFAULT_IDLE_MS = 15 * 60_000
const MAX_SCREENSHOTS = 40

const BROWSER_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Users\\YOUR_USER\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
]

export function findBrowserExecutable(candidates = BROWSER_CANDIDATES) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p
  }
  return ''
}

/**
 * 严格校验浏览器目标 URL：仅允许公网 http(s)，拦截 file://、chrome://、edge://、javascript: 与内网/Tailscale IP。
 */
export function assertSafeBrowserUrl(rawUrl) {
  const s = String(rawUrl ?? '').trim()
  if (!s) {
    return { ok: false, code: 'EMPTY_URL', message: '缺少目标 URL' }
  }
  if (!/^https?:\/\//i.test(s)) {
    return { ok: false, code: 'UNSAFE_PROTOCOL', message: '仅允许访问 http:// 或 https:// 公网网页' }
  }
  if (!isSafeHttpImageUrl(s)) {
    return { ok: false, code: 'SSRF_BLOCKED', message: '禁止访问本机、局域网或 Tailscale 内网地址' }
  }
  return { ok: true, url: s }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function pruneOldScreenshots(dir) {
  try {
    if (!fs.existsSync(dir)) return
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.png'))
      .map((f) => {
        const full = path.join(dir, f)
        return { full, mtime: fs.statSync(full).mtimeMs }
      })
      .sort((a, b) => a.mtime - b.mtime)
    if (files.length > MAX_SCREENSHOTS) {
      for (const old of files.slice(0, files.length - MAX_SCREENSHOTS)) {
        try { fs.unlinkSync(old.full) } catch {}
      }
    }
  } catch {
    // 清理失败不影响主流程
  }
}

class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.ws = null
    this.nextId = 1
    this.pending = new Map()
  }

  async connect(timeoutMs = 10_000) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl)
      const timer = setTimeout(() => {
        try { ws.close() } catch {}
        reject(new Error('CDP WebSocket 连接超时'))
      }, timeoutMs)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        this.ws = ws
        resolve()
      })
      ws.addEventListener('error', (ev) => {
        clearTimeout(timer)
        reject(new Error(`CDP WebSocket 错误: ${ev?.message || 'error'}`))
      })
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data))
          if (msg.id && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id)
            this.pending.delete(msg.id)
            clearTimeout(p.timer)
            if (msg.error) {
              p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
            } else {
              p.resolve(msg.result)
            }
          }
        } catch {}
      })
      ws.addEventListener('close', () => {
        for (const [id, p] of this.pending.entries()) {
          clearTimeout(p.timer)
          p.reject(new Error('CDP 连接已关闭'))
          this.pending.delete(id)
        }
        this.ws = null
      })
    })
  }

  send(method, params = {}, timeoutMs = 15_000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP 未连接'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP 调用超时: ${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  close() {
    if (this.ws) {
      try { this.ws.close() } catch {}
      this.ws = null
    }
  }
}

export class CdpBrowserManager {
  constructor({
    port = DEFAULT_CDP_PORT,
    userDataDir = DEFAULT_USER_DATA_DIR,
    screenshotDir = DEFAULT_SCREENSHOT_DIR,
    idleMs = DEFAULT_IDLE_MS,
    executablePath = '',
    logger = () => {},
  } = {}) {
    this.port = port
    this.userDataDir = userDataDir
    this.screenshotDir = screenshotDir
    this.idleMs = idleMs
    this.executablePath = executablePath
    this.logger = logger
    this.child = null
    this.cdp = null
    this.currentTargetId = null
    this.idleTimer = null
  }

  _touchIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    if (this.idleMs > 0) {
      this.idleTimer = setTimeout(() => {
        this.logger('[browser] 空闲超时，自动关闭浏览器释放内存（保留登录态）')
        this.close().catch(() => {})
      }, this.idleMs)
      if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref()
    }
  }

  async _fetchJson(endpoint, opts) {
    const res = await fetch(`http://127.0.0.1:${this.port}${endpoint}`, opts)
    if (!res.ok) throw new Error(`CDP HTTP ${res.status}`)
    return res.json()
  }

  async _isPortAlive() {
    try {
      await this._fetchJson('/json/version')
      return true
    } catch {
      return false
    }
  }

  async ensureConnected() {
    this._touchIdle()
    if (!(await this._isPortAlive())) {
      const exe = this.executablePath || findBrowserExecutable()
      if (!exe) {
        throw new Error('未在云主机找到 Chrome 或 Edge 浏览器可执行文件')
      }
      fs.mkdirSync(this.userDataDir, { recursive: true })
      const args = [
        '--headless=new',
        `--remote-debugging-port=${this.port}`,
        '--remote-debugging-address=127.0.0.1',
        `--user-data-dir=${this.userDataDir}`,
        '--window-size=1280,800',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        'about:blank',
      ]
      this.child = spawn(exe, args, { detached: true, stdio: 'ignore' })
      this.child.unref()

      let ready = false
      for (let i = 0; i < 24; i += 1) {
        await sleep(500)
        if (await this._isPortAlive()) {
          ready = true
          break
        }
      }
      if (!ready) {
        throw new Error('浏览器启动超时（CDP 端口未就绪）')
      }
      this.logger(`[browser] 原生浏览器已启动 (port=${this.port}, profile=${this.userDataDir})`)
    }

    if (this.cdp && this.cdp.ws && this.cdp.ws.readyState === WebSocket.OPEN) {
      return this.cdp
    }

    let pages = (await this._fetchJson('/json/list')).filter((t) => t.type === 'page')
    if (pages.length === 0) {
      const created = await this._fetchJson('/json/new?about:blank', { method: 'PUT' }).catch(() => null)
      if (created && created.webSocketDebuggerUrl) pages = [created]
      else pages = (await this._fetchJson('/json/list')).filter((t) => t.type === 'page')
    }
    const target = (this.currentTargetId && pages.find((p) => p.id === this.currentTargetId)) || pages[0]
    if (!target?.webSocketDebuggerUrl) {
      throw new Error('未找到可用的浏览器页面 Target')
    }
    this.currentTargetId = target.id
    this.cdp = new CdpSession(target.webSocketDebuggerUrl)
    await this.cdp.connect()
    await this.cdp.send('Page.enable').catch(() => {})
    await this.cdp.send('Runtime.enable').catch(() => {})
    return this.cdp
  }

  async listTabs() {
    await this.ensureConnected()
    const pages = (await this._fetchJson('/json/list')).filter((t) => t.type === 'page')
    return pages.map((p, idx) => ({
      index: idx,
      id: p.id,
      title: String(p.title || ''),
      url: String(p.url || ''),
      active: p.id === this.currentTargetId,
    }))
  }

  async switchTab(index) {
    const pages = (await this._fetchJson('/json/list')).filter((t) => t.type === 'page')
    const target = pages[index]
    if (!target) throw new Error(`未找到第 ${index} 号标签页`)
    if (this.cdp) this.cdp.close()
    this.currentTargetId = target.id
    this.cdp = new CdpSession(target.webSocketDebuggerUrl)
    await this.cdp.connect()
    await this.cdp.send('Page.enable').catch(() => {})
    await this.cdp.send('Runtime.enable').catch(() => {})
    return this.cdp
  }

  async captureSnapshot({ withScreenshot = false } = {}) {
    const cdp = await this.ensureConnected()
    const evalRes = await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const clean = (s, max) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, max);
        const body = document.body ? document.body.cloneNode(true) : null;
        if (body) {
          body.querySelectorAll('script,style,noscript,svg').forEach(el => el.remove());
        }
        const text = clean(body ? body.innerText : '', 2400);
        const rawEls = Array.from(document.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[role="link"],[contenteditable="true"]'));
        const elements = [];
        let refId = 1;
        for (const el of rawEls) {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const style = window.getComputedStyle(el);
          if (style.visibility === 'hidden' || style.display === 'none') continue;
          el.setAttribute('data-xc-ref', String(refId));
          elements.push({
            ref: refId,
            tag: el.tagName.toLowerCase(),
            type: el.getAttribute('type') || '',
            text: clean(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title'), 60),
            placeholder: clean(el.getAttribute('placeholder'), 40),
            href: el.tagName === 'A' ? clean(el.getAttribute('href'), 120) : '',
          });
          refId += 1;
          if (elements.length >= 30) break;
        }
        return {
          url: location.href,
          title: clean(document.title, 120),
          text,
          elements,
        };
      })()`,
    })

    const snap = evalRes?.result?.value || { url: '', title: '', text: '', elements: [] }

    // 二次 SSRF 校验：防止外部页面 302 重定向到内网/本机后台
    if (snap.url && snap.url !== 'about:blank') {
      const check = assertSafeBrowserUrl(snap.url)
      if (!check.ok) {
        await cdp.send('Page.navigate', { url: 'about:blank' }).catch(() => {})
        return { ok: false, code: 'SSRF_REDIRECT_BLOCKED', message: `目标页重定向至受限地址(${check.message})，已拦截` }
      }
    }

    let screenshotPath = ''
    if (withScreenshot) {
      fs.mkdirSync(this.screenshotDir, { recursive: true })
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
      if (shot?.data) {
        screenshotPath = path.join(this.screenshotDir, `shot-${Date.now()}.png`)
        fs.writeFileSync(screenshotPath, Buffer.from(shot.data, 'base64'))
        pruneOldScreenshots(this.screenshotDir)
      }
    }

    return {
      ok: true,
      url: snap.url,
      title: snap.title,
      text: snap.text,
      elements: snap.elements,
      ...(screenshotPath ? { screenshotPath } : {}),
    }
  }

  async close() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    if (this.cdp) {
      try {
        await this.cdp.send('Browser.close', {}, 3000)
      } catch {}
      this.cdp.close()
      this.cdp = null
    }
    this.currentTargetId = null
    if (this.child) {
      try { this.child.kill() } catch {}
      this.child = null
    }
  }
}

export function createHandsBrowser({
  port = DEFAULT_CDP_PORT,
  userDataDir = DEFAULT_USER_DATA_DIR,
  screenshotDir = DEFAULT_SCREENSHOT_DIR,
  idleMs = DEFAULT_IDLE_MS,
  executablePath = '',
  logger = () => {},
} = {}) {
  const manager = new CdpBrowserManager({
    port,
    userDataDir,
    screenshotDir,
    idleMs,
    executablePath,
    logger,
  })

  const browserOpenTool = {
    name: 'browser_open',
    description:
      '打开自己云主机上的原生浏览器（保留独立 Cookie/登录态）并访问指定公网网页，返回页面正文与可交互元素编号 ref 列表（可选截图保存）。' +
      '禁止访问内网/本机地址；若遇到验证码、登录扫码、人脸识别或支付页面，请停止操作并请主人协助。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: { type: 'string', description: '要打开的 http(s) 公网网页 URL。' },
        wait_ms: { type: 'integer', minimum: 0, maximum: 8000, description: '打开后等待渲染毫秒数，默认 1800。' },
        screenshot: { type: 'boolean', description: '是否同时保存页面截图到 playground，默认 false。' },
      },
    },
    async execute(args = {}) {
      try {
        const check = assertSafeBrowserUrl(args?.url)
        if (!check.ok) return check
        const waitMs = Number.isFinite(Number(args?.wait_ms))
          ? Math.max(0, Math.min(8000, Number(args.wait_ms)))
          : 1800
        const cdp = await manager.ensureConnected()
        await cdp.send('Page.navigate', { url: check.url })
        if (waitMs > 0) await sleep(waitMs)
        return await manager.captureSnapshot({ withScreenshot: Boolean(args?.screenshot) })
      } catch (err) {
        logger(`[browser_open] 失败: ${err?.message ?? err}`)
        return { ok: false, code: 'BROWSER_OPEN_ERROR', message: String(err?.message ?? err) }
      }
    },
  }

  const browserActTool = {
    name: 'browser_act',
    description:
      '在当前已打开的原生浏览器页面上执行交互（查看快照/点击/输入/滚动/后退/切换标签页/截图/关闭休眠）。' +
      '遇到验证码、登录扫码或支付页面时，请立即停止并请主人协助。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['snapshot', 'click', 'type', 'scroll', 'back', 'tabs', 'screenshot', 'close'],
        },
        ref: { type: 'integer', minimum: 1, maximum: 30, description: 'click / type 目标元素编号（来自上次快照）。' },
        selector: { type: 'string', description: '可选 CSS 选择器（当不使用 ref 时）。' },
        text: { type: 'string', description: 'type 动作要输入的文本。' },
        press_enter: { type: 'boolean', description: 'type 后是否按回车提交，默认 false。' },
        direction: { type: 'string', enum: ['down', 'up'], description: 'scroll 方向，默认 down。' },
        pixels: { type: 'integer', minimum: 100, maximum: 2000, description: 'scroll 像素距离，默认 600。' },
        tab_index: { type: 'integer', minimum: 0, description: 'tabs 动作：切换到指定序号标签页。' },
      },
    },
    async execute(args = {}) {
      try {
        const act = String(args?.action || 'snapshot')
        if (act === 'close') {
          await manager.close()
          return { ok: true, action: 'close', message: '浏览器已休眠关闭（登录态已保留）' }
        }
        if (act === 'tabs') {
          if (args?.tab_index !== undefined && args?.tab_index !== null) {
            await manager.switchTab(Number(args.tab_index))
            return await manager.captureSnapshot()
          }
          const tabs = await manager.listTabs()
          return { ok: true, action: 'tabs', tabs }
        }
        if (act === 'screenshot') {
          return await manager.captureSnapshot({ withScreenshot: true })
        }
        if (act === 'snapshot') {
          return await manager.captureSnapshot()
        }

        const cdp = await manager.ensureConnected()
        if (act === 'scroll') {
          const px = Math.max(100, Math.min(2000, Number(args?.pixels) || 600))
          const delta = args?.direction === 'up' ? -px : px
          await cdp.send('Runtime.evaluate', { expression: `window.scrollBy(0, ${delta})` })
          await sleep(500)
          return await manager.captureSnapshot()
        }
        if (act === 'back') {
          await cdp.send('Runtime.evaluate', { expression: 'history.back()' })
          await sleep(1200)
          return await manager.captureSnapshot()
        }

        const sel = args?.ref
          ? `[data-xc-ref="${Number(args.ref)}"]`
          : String(args?.selector ?? '').trim()
        if (!sel) {
          return { ok: false, code: 'MISSING_TARGET', message: `${act} 动作需要提供 ref 或 selector` }
        }

        if (act === 'click') {
          const res = await cdp.send('Runtime.evaluate', {
            returnByValue: true,
            expression: `(() => {
              const el = document.querySelector(${JSON.stringify(sel)});
              if (!el) return { ok: false, message: '未找到目标元素' };
              el.scrollIntoView({ block: 'center', inline: 'center' });
              el.click();
              return { ok: true };
            })()`,
          })
          const val = res?.result?.value
          if (!val?.ok) return { ok: false, code: 'ELEMENT_NOT_FOUND', message: val?.message || '点击目标不存在' }
          await sleep(1500)
          return await manager.captureSnapshot()
        }

        if (act === 'type') {
          const textVal = String(args?.text ?? '')
          const res = await cdp.send('Runtime.evaluate', {
            returnByValue: true,
            expression: `(() => {
              const el = document.querySelector(${JSON.stringify(sel)});
              if (!el) return { ok: false, message: '未找到输入元素' };
              el.scrollIntoView({ block: 'center', inline: 'center' });
              el.focus();
              if ('value' in el) {
                el.value = ${JSON.stringify(textVal)};
              } else if (el.isContentEditable) {
                el.textContent = ${JSON.stringify(textVal)};
              }
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              return { ok: true };
            })()`,
          })
          const val = res?.result?.value
          if (!val?.ok) return { ok: false, code: 'ELEMENT_NOT_FOUND', message: val?.message || '输入目标不存在' }
          if (args?.press_enter) {
            await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
            await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
          }
          await sleep(1500)
          return await manager.captureSnapshot()
        }

        return { ok: false, code: 'UNKNOWN_ACTION', message: `不支持的 action: ${act}` }
      } catch (err) {
        logger(`[browser_act] 失败: ${err?.message ?? err}`)
        return { ok: false, code: 'BROWSER_ACT_ERROR', message: String(err?.message ?? err) }
      }
    },
  }

  return {
    tools: [browserOpenTool, browserActTool],
    manager,
    assertSafeBrowserUrl,
  }
}
