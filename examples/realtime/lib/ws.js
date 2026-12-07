// 零依赖 WebSocket 服务端（RFC 6455），用于教学：握手、分帧、掩码、分片、控制帧、关闭握手、心跳与背压。
// 生产环境请使用 ws / uWebSockets.js，它们额外处理了 permessage-deflate、性能优化与大量边界情况。
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export const OPCODE = { CONTINUATION: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa }
export const READY_STATE = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }

const VALID_OPCODES = new Set(Object.values(OPCODE))

export class ProtocolError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code // 用作关闭码：1002 协议错误 / 1007 数据非法 / 1009 消息过大
  }
}

export function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64')
}

/** 编码一帧。服务端发往客户端的帧不得掩码；客户端发出的帧必须掩码。 */
export function encodeFrame(opcode, payload = Buffer.alloc(0), { fin = true, mask = false } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const len = data.length
  const extLen = len < 126 ? 0 : len <= 0xffff ? 2 : 8
  const header = Buffer.alloc(2 + extLen + (mask ? 4 : 0))
  header[0] = (fin ? 0x80 : 0) | opcode
  header[1] = (mask ? 0x80 : 0) | (extLen === 0 ? len : extLen === 2 ? 126 : 127)
  if (extLen === 2) header.writeUInt16BE(len, 2)
  else if (extLen === 8) header.writeBigUInt64BE(BigInt(len), 2)
  if (!mask) return Buffer.concat([header, data])
  const key = randomBytes(4)
  key.copy(header, 2 + extLen)
  return Buffer.concat([header, applyMask(Buffer.from(data), key)])
}

export function applyMask(buf, key) {
  for (let i = 0; i < buf.length; i++) buf[i] ^= key[i & 3]
  return buf
}

/**
 * 增量帧解析器：TCP 是字节流，一次 data 事件可能包含半帧、一帧或多帧。
 * push(chunk) 返回本次能解析出的完整帧数组，违反协议时抛出 ProtocolError。
 */
export class FrameParser {
  #chunks = []
  #size = 0
  #frame = null

  constructor({ maxPayload = 1024 * 1024, requireMask = true } = {}) {
    this.maxPayload = maxPayload
    this.requireMask = requireMask
  }

  push(chunk) {
    if (chunk.length) {
      this.#chunks.push(chunk)
      this.#size += chunk.length
    }
    const frames = []
    for (let f = this.#next(); f; f = this.#next()) frames.push(f)
    return frames
  }

  #peek(n) {
    if (this.#chunks[0].length >= n) return this.#chunks[0].subarray(0, n)
    return Buffer.concat(this.#chunks, this.#size).subarray(0, n)
  }

  #consume(n) {
    this.#size -= n
    const first = this.#chunks[0]
    if (first.length === n) return this.#chunks.shift()
    if (first.length > n) {
      this.#chunks[0] = first.subarray(n)
      return first.subarray(0, n)
    }
    // 跨越多个 chunk：只拷贝一次，避免反复 Buffer.concat 造成 O(n²)
    const out = Buffer.allocUnsafe(n)
    let offset = 0
    while (offset < n) {
      const c = this.#chunks[0]
      const take = Math.min(c.length, n - offset)
      c.copy(out, offset, 0, take)
      offset += take
      if (take === c.length) this.#chunks.shift()
      else this.#chunks[0] = c.subarray(take)
    }
    return out
  }

  #next() {
    if (!this.#frame) {
      if (this.#size < 2) return null
      const [b0, b1] = this.#peek(2)
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      const len7 = b1 & 0x7f
      if (b0 & 0x70) throw new ProtocolError(1002, 'RSV bits set without negotiated extension')
      if (!VALID_OPCODES.has(opcode)) throw new ProtocolError(1002, `unknown opcode ${opcode}`)
      if (this.requireMask && !masked) throw new ProtocolError(1002, 'client frames must be masked')
      if (opcode >= 0x8 && (!fin || len7 > 125)) throw new ProtocolError(1002, 'invalid control frame')

      const extLen = len7 === 126 ? 2 : len7 === 127 ? 8 : 0
      const headerLen = 2 + extLen + (masked ? 4 : 0)
      if (this.#size < headerLen) return null
      const header = this.#consume(headerLen)
      let len = len7
      if (extLen === 2) len = header.readUInt16BE(2)
      else if (extLen === 8) {
        const big = header.readBigUInt64BE(2)
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new ProtocolError(1009, 'frame too large')
        len = Number(big)
      }
      // 在读取 payload 之前就拒绝：否则攻击者声明 2^63 字节即可让服务端一直缓冲
      if (len > this.maxPayload) throw new ProtocolError(1009, 'frame exceeds maxPayload')
      const key = masked ? Buffer.from(header.subarray(2 + extLen, headerLen)) : null
      this.#frame = { fin, opcode, len, key }
    }
    const { fin, opcode, len, key } = this.#frame
    if (this.#size < len) return null
    this.#frame = null
    // 拷贝一份再解掩码，避免修改调用方仍持有的原始 Buffer
    const payload = len ? Buffer.from(this.#consume(len)) : Buffer.alloc(0)
    if (key) applyMask(payload, key)
    return { fin, opcode, payload }
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true })

function decodeUtf8(buf) {
  try {
    return utf8.decode(buf)
  } catch {
    throw new ProtocolError(1007, 'invalid UTF-8')
  }
}

function isValidCloseCode(code) {
  return (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999)
}

export class WebSocketConnection extends EventEmitter {
  #socket
  #parser
  #fragments = null
  #fragmentsSize = 0
  #closeTimer = null
  #closeSent = false
  #closeCode = 1006
  #closeReason = ''

  constructor(socket, { maxPayload = 1024 * 1024, closeTimeoutMs = 5000, protocol = '' } = {}) {
    super()
    this.#socket = socket
    this.#parser = new FrameParser({ maxPayload })
    this.maxPayload = maxPayload
    this.closeTimeoutMs = closeTimeoutMs
    this.protocol = protocol
    this.readyState = READY_STATE.OPEN
    this.isAlive = true
    socket.setNoDelay(true)
    socket.setTimeout(0)
    socket.on('data', (chunk) => this.#onData(chunk))
    socket.on('drain', () => this.emit('drain'))
    socket.on('error', () => {}) // 'close' 总会随后触发，错误在那里统一收敛为 1006
    // http.Server 的 socket 是 allowHalfOpen 的，升级后 HTTP 层不再处理 'end'：
    // 对端只发 FIN 而不发 Close 帧时，若不主动结束，这一侧会永远半开，连接（和 server.close()）永远不释放
    socket.on('end', () => socket.end())
    socket.on('close', () => this.#onSocketClose())
  }

  /** 已交给 socket 但尚未写入内核的字节数：慢消费者检测与背压的依据 */
  get bufferedAmount() {
    return this.#socket.writableLength
  }

  get remoteAddress() {
    return this.#socket.remoteAddress
  }

  /** 发送文本或二进制消息。返回 false 表示写缓冲已超过高水位，应等待 'drain' 再继续。 */
  send(data) {
    if (this.readyState !== READY_STATE.OPEN) return false
    const binary = typeof data !== 'string'
    return this.#socket.write(encodeFrame(binary ? OPCODE.BINARY : OPCODE.TEXT, Buffer.from(data)))
  }

  ping(data = Buffer.alloc(0)) {
    if (this.readyState !== READY_STATE.OPEN) return
    this.#socket.write(encodeFrame(OPCODE.PING, data))
  }

  /** 发起关闭握手：发送 Close 帧，等待对端回复后再关闭 TCP；超时则强制断开。 */
  close(code = 1000, reason = '') {
    if (this.readyState >= READY_STATE.CLOSING) return
    this.readyState = READY_STATE.CLOSING
    this.#sendClose(code, reason)
    this.#armCloseTimer()
  }

  terminate() {
    this.#socket.destroy()
  }

  /** 握手时 'upgrade' 事件的 head 可能已经包含客户端的首帧，必须交给解析器 */
  feed(chunk) {
    if (chunk?.length) this.#onData(chunk)
  }

  #armCloseTimer() {
    clearTimeout(this.#closeTimer)
    this.#closeTimer = setTimeout(() => this.#socket.destroy(), this.closeTimeoutMs)
    this.#closeTimer.unref()
  }

  #sendClose(code, reason) {
    if (this.#closeSent) return
    this.#closeSent = true
    // 控制帧 payload ≤ 125 字节：2 字节关闭码 + 最多 123 字节原因
    const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123)
    const payload = Buffer.alloc(2 + reasonBuf.length)
    payload.writeUInt16BE(code, 0)
    reasonBuf.copy(payload, 2)
    this.#socket.write(encodeFrame(OPCODE.CLOSE, payload))
  }

  #fail(code, reason) {
    this.#closeCode = code
    this.#closeReason = reason
    this.readyState = READY_STATE.CLOSING
    this.#sendClose(code, reason)
    this.#socket.end()
    this.#armCloseTimer()
  }

  #onData(chunk) {
    if (this.readyState === READY_STATE.CLOSED) return
    try {
      for (const frame of this.#parser.push(chunk)) {
        if (this.#socket.destroyed) return
        this.#onFrame(frame)
      }
    } catch (err) {
      if (err instanceof ProtocolError) this.#fail(err.code, err.message)
      else throw err
    }
  }

  #onFrame({ fin, opcode, payload }) {
    switch (opcode) {
      case OPCODE.TEXT:
      case OPCODE.BINARY:
        if (this.#fragments) throw new ProtocolError(1002, 'new data frame before previous message finished')
        if (fin) return this.#deliver(opcode, payload)
        this.#fragments = { opcode, parts: [payload] }
        this.#fragmentsSize = payload.length
        return
      case OPCODE.CONTINUATION: {
        if (!this.#fragments) throw new ProtocolError(1002, 'unexpected continuation frame')
        this.#fragmentsSize += payload.length
        if (this.#fragmentsSize > this.maxPayload) throw new ProtocolError(1009, 'message exceeds maxPayload')
        this.#fragments.parts.push(payload)
        if (!fin) return
        const { opcode: first, parts } = this.#fragments
        this.#fragments = null
        return this.#deliver(first, Buffer.concat(parts, this.#fragmentsSize))
      }
      case OPCODE.PING:
        // 控制帧可以穿插在分片消息中间，必须立即回复同样的 payload。
        // 但对端只发 ping 不读数据时，自动 pong 会在写缓冲里无限堆积（ws 的 GHSA-37g9-w4hg-h9qr 正是此问题）
        if (this.bufferedAmount > this.maxPayload) return this.terminate()
        if (this.readyState === READY_STATE.OPEN) this.#socket.write(encodeFrame(OPCODE.PONG, payload))
        this.emit('ping', payload)
        return
      case OPCODE.PONG:
        this.isAlive = true
        this.emit('pong', payload)
        return
      case OPCODE.CLOSE:
        return this.#onClose(payload)
    }
  }

  #deliver(opcode, payload) {
    if (this.readyState !== READY_STATE.OPEN) return
    if (opcode === OPCODE.TEXT) this.emit('message', decodeUtf8(payload), false)
    else this.emit('message', payload, true)
  }

  #onClose(payload) {
    if (payload.length === 1) throw new ProtocolError(1002, 'invalid close payload')
    let code = 1005 // 1005 = 对端没给关闭码，只用于本地报告，不得出现在线上
    let reason = ''
    if (payload.length >= 2) {
      code = payload.readUInt16BE(0)
      if (!isValidCloseCode(code)) throw new ProtocolError(1002, `invalid close code ${code}`)
      reason = decodeUtf8(payload.subarray(2))
    }
    this.#closeCode = code
    this.#closeReason = reason
    if (this.readyState === READY_STATE.OPEN) {
      // 对端发起关闭：回显关闭码；RFC 6455 §7.1.1 建议由服务端先关闭 TCP，让 TIME_WAIT 落在客户端
      this.readyState = READY_STATE.CLOSING
      this.#sendClose(code === 1005 ? 1000 : code, '')
    }
    this.#socket.end()
    this.#armCloseTimer()
  }

  #onSocketClose() {
    clearTimeout(this.#closeTimer)
    this.readyState = READY_STATE.CLOSED
    this.emit('close', this.#closeCode, this.#closeReason)
  }
}

/**
 * 与 http.Server 的 'upgrade' 事件配合使用（noServer 模式）：
 *   server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => ...))
 * 鉴权、路由、限流都在升级之前完成，不合法的请求根本不会建立 WebSocket。
 */
export class WebSocketServer extends EventEmitter {
  #heartbeat = null

  constructor({ maxPayload = 1024 * 1024, heartbeatMs = 30_000, selectProtocol } = {}) {
    super()
    this.maxPayload = maxPayload
    this.selectProtocol = selectProtocol
    this.clients = new Set()
    if (heartbeatMs > 0) {
      this.#heartbeat = setInterval(() => this.#sweep(), heartbeatMs)
      this.#heartbeat.unref()
    }
  }

  handleUpgrade(req, socket, head, callback) {
    const key = req.headers['sec-websocket-key']
    if (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket' || !/\bupgrade\b/i.test(req.headers.connection ?? '')) {
      return rejectUpgrade(socket, 400, 'Bad Request')
    }
    if (req.headers['sec-websocket-version'] !== '13') {
      return rejectUpgrade(socket, 426, 'Upgrade Required', { 'Sec-WebSocket-Version': '13' })
    }
    if (!key || Buffer.from(key, 'base64').length !== 16) return rejectUpgrade(socket, 400, 'Invalid Sec-WebSocket-Key')

    const offered = (req.headers['sec-websocket-protocol'] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    const protocol = offered.length && this.selectProtocol ? this.selectProtocol(offered, req) : ''
    if (offered.length && this.selectProtocol && !protocol) return rejectUpgrade(socket, 400, 'Unsupported subprotocol')

    const lines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    ]
    if (protocol) lines.push(`Sec-WebSocket-Protocol: ${protocol}`)
    socket.write(lines.join('\r\n') + '\r\n\r\n')

    const ws = new WebSocketConnection(socket, { maxPayload: this.maxPayload, protocol })
    this.clients.add(ws)
    ws.on('close', () => this.clients.delete(ws))
    callback(ws)
    ws.feed(head)
  }

  /** 心跳：上一轮 ping 没收到 pong 的连接视为半开连接（拔网线、NAT 表项过期），直接断开 */
  #sweep() {
    for (const ws of this.clients) {
      if (!ws.isAlive) {
        ws.terminate()
        continue
      }
      ws.isAlive = false
      ws.ping()
    }
  }

  /** 优雅关闭：1001 Going Away 告知客户端“服务端在重启，请重连” */
  close(code = 1001, reason = 'server shutting down') {
    clearInterval(this.#heartbeat)
    for (const ws of this.clients) ws.close(code, reason)
  }
}

export function rejectUpgrade(socket, status, message, headers = {}) {
  if (!socket.writable) return socket.destroy()
  const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')
  socket.end(
    `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(message)}\r\n${extra}\r\n${message}`,
  )
}
