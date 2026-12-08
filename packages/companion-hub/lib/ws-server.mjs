import crypto from 'node:crypto'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_FRAME_BYTES = 8 * 1024 * 1024

function encodeFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf ?? '')
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.alloc(2)
    header[0] = 0x80 | opcode
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

export class WsClient {
  constructor(id, socket, remoteIp) {
    this.id = id
    this.socket = socket
    this.remoteIp = remoteIp
    this.closed = false
    this.alive = true
    this.meta = {}
  }

  sendText(text) {
    if (this.closed || this.socket.destroyed) return false
    this.socket.write(encodeFrame(0x1, Buffer.from(String(text), 'utf8')))
    return true
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj))
  }

  sendBinary(buf) {
    if (this.closed || this.socket.destroyed) return false
    this.socket.write(encodeFrame(0x2, Buffer.isBuffer(buf) ? buf : Buffer.from(buf)))
    return true
  }

  ping() {
    if (this.closed || this.socket.destroyed) return false
    this.socket.write(encodeFrame(0x9, Buffer.alloc(0)))
    return true
  }

  pong(data = Buffer.alloc(0)) {
    if (this.closed || this.socket.destroyed) return false
    this.socket.write(encodeFrame(0xa, data))
    return true
  }

  close(code = 1000, reason = '') {
    if (this.closed) return
    this.closed = true
    try {
      const rBuf = Buffer.from(String(reason), 'utf8')
      const body = Buffer.alloc(2 + rBuf.length)
      body.writeUInt16BE(code, 0)
      rBuf.copy(body, 2)
      this.socket.end(encodeFrame(0x8, body))
    } catch {
      try { this.socket.destroy() } catch {}
    }
  }
}

export class SimpleWsServer {
  constructor({ pingIntervalMs = 30_000 } = {}) {
    this.pingIntervalMs = pingIntervalMs
    this.clients = new Set()
    this._nextId = 1
    this._handlers = { connection: [], message: [], close: [] }
    this._pingTimer = null
  }

  on(event, fn) {
    if (this._handlers[event]) this._handlers[event].push(fn)
    return this
  }

  _emit(event, ...args) {
    for (const fn of this._handlers[event] || []) {
      try { fn(...args) } catch {}
    }
  }

  attach(httpServer, { path = '/ws', verifyClient } = {}) {
    httpServer.on('upgrade', (req, socket, head) => {
      let pathname = '/'
      try {
        pathname = new URL(req.url || '/', 'http://localhost').pathname
      } catch {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
        return
      }
      if (pathname !== path) {
        socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
        return
      }
      if (typeof verifyClient === 'function') {
        const verdict = verifyClient(req)
        if (!verdict || verdict.ok === false) {
          const code = verdict?.status === 401 ? '401 Unauthorized' : '403 Forbidden'
          socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\n\r\n`)
          socket.destroy()
          return
        }
      }
      const key = req.headers['sec-websocket-key']
      if (!key) {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
        return
      }
      const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
      socket.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n'))

      const client = new WsClient(`c${this._nextId++}`, socket, socket.remoteAddress || '')
      this.clients.add(client)
      this._bindSocket(client, head)
      this._emit('connection', client, req)
    })

    if (this.pingIntervalMs > 0 && !this._pingTimer) {
      this._pingTimer = setInterval(() => {
        for (const c of this.clients) {
          if (!c.alive) {
            c.close(1001, 'ping_timeout')
            continue
          }
          c.alive = false
          c.ping()
        }
      }, this.pingIntervalMs)
      this._pingTimer.unref?.()
    }
  }

  _bindSocket(client, initialHead) {
    let buf = initialHead && initialHead.length > 0 ? Buffer.from(initialHead) : Buffer.alloc(0)
    let fragOpcode = null
    let fragParts = []
    let fragBytes = 0

    const cleanup = () => {
      if (!this.clients.has(client)) return
      client.closed = true
      this.clients.delete(client)
      this._emit('close', client)
    }

    client.socket.on('close', cleanup)
    client.socket.on('error', cleanup)
    client.socket.on('data', (chunk) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const b0 = buf[0]
        const b1 = buf[1]
        const fin = (b0 & 0x80) !== 0
        const opcode = b0 & 0x0f
        const masked = (b1 & 0x80) !== 0
        let len = b1 & 0x7f
        let offset = 2
        if (len === 126) {
          if (buf.length < 4) return
          len = buf.readUInt16BE(2)
          offset = 4
        } else if (len === 127) {
          if (buf.length < 10) return
          const big = buf.readBigUInt64BE(2)
          if (big > BigInt(MAX_FRAME_BYTES)) {
            client.close(1009, 'frame_too_large')
            return
          }
          len = Number(big)
          offset = 10
        }
        if (len > MAX_FRAME_BYTES) {
          client.close(1009, 'frame_too_large')
          return
        }
        const maskLen = masked ? 4 : 0
        if (buf.length < offset + maskLen + len) return
        const maskKey = masked ? buf.subarray(offset, offset + 4) : null
        offset += maskLen
        const payload = Buffer.from(buf.subarray(offset, offset + len))
        buf = buf.subarray(offset + len)
        if (maskKey) {
          for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3]
        }

        if (opcode === 0x8) {
          client.close(1000, 'client_close')
          return
        }
        if (opcode === 0x9) {
          client.alive = true
          client.pong(payload)
          continue
        }
        if (opcode === 0xa) {
          client.alive = true
          continue
        }
        if (opcode === 0x0) {
          if (fragOpcode === null) continue
          fragBytes += payload.length
          if (fragBytes > MAX_FRAME_BYTES) {
            client.close(1009, 'message_too_large')
            return
          }
          fragParts.push(payload)
          if (fin) {
            const full = Buffer.concat(fragParts)
            const op = fragOpcode
            fragOpcode = null
            fragParts = []
            fragBytes = 0
            this._emit('message', client, op === 0x1 ? full.toString('utf8') : full, op)
          }
          continue
        }
        if (!fin) {
          fragOpcode = opcode
          fragParts = [payload]
          fragBytes = payload.length
          continue
        }
        this._emit('message', client, opcode === 0x1 ? payload.toString('utf8') : payload, opcode)
      }
    })
  }

  close() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer)
      this._pingTimer = null
    }
    for (const c of [...this.clients]) c.close(1001, 'server_shutdown')
  }
}
