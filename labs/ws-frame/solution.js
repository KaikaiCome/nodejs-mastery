// 参考答案：WebSocket 握手与帧编解码（RFC 6455 §1.3 / §5）
import { createHash, randomBytes } from 'node:crypto'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const VALID_OPCODES = new Set([0x0, 0x1, 0x2, 0x8, 0x9, 0xa])

export class ProtocolError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

export function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64')
}

export function encodeFrame(opcode, payload = Buffer.alloc(0), { fin = true, mask = false, maskKey } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const len = data.length
  const masked = mask || maskKey !== undefined
  const extLen = len < 126 ? 0 : len <= 0xffff ? 2 : 8
  const header = Buffer.alloc(2 + extLen + (masked ? 4 : 0))
  header[0] = (fin ? 0x80 : 0) | opcode
  header[1] = (masked ? 0x80 : 0) | (extLen === 0 ? len : extLen === 2 ? 126 : 127)
  if (extLen === 2) header.writeUInt16BE(len, 2)
  else if (extLen === 8) header.writeBigUInt64BE(BigInt(len), 2)
  if (!masked) return Buffer.concat([header, data])
  const key = maskKey ?? randomBytes(4)
  key.copy(header, 2 + extLen)
  return Buffer.concat([header, applyMask(Buffer.from(data), key)])
}

export function applyMask(buf, key) {
  for (let i = 0; i < buf.length; i++) buf[i] ^= key[i & 3]
  return buf
}

export class FrameParser {
  #buf = Buffer.alloc(0)
  #frame = null

  constructor({ maxPayload = 1024 * 1024, requireMask = true } = {}) {
    this.maxPayload = maxPayload
    this.requireMask = requireMask
  }

  push(chunk) {
    // 简化实现：直接 concat。生产实现应维护 chunk 列表，避免大帧被切成很多小 chunk 时 O(n²) 拷贝
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk
    const frames = []
    for (let f = this.#next(); f; f = this.#next()) frames.push(f)
    return frames
  }

  #next() {
    const buf = this.#buf
    if (!this.#frame) {
      if (buf.length < 2) return null
      const fin = (buf[0] & 0x80) !== 0
      const opcode = buf[0] & 0x0f
      const masked = (buf[1] & 0x80) !== 0
      const len7 = buf[1] & 0x7f
      if (buf[0] & 0x70) throw new ProtocolError(1002, 'RSV bits set')
      if (!VALID_OPCODES.has(opcode)) throw new ProtocolError(1002, `unknown opcode ${opcode}`)
      if (this.requireMask && !masked) throw new ProtocolError(1002, 'client frames must be masked')
      if (opcode >= 0x8 && (!fin || len7 > 125)) throw new ProtocolError(1002, 'invalid control frame')
      const extLen = len7 === 126 ? 2 : len7 === 127 ? 8 : 0
      const headerLen = 2 + extLen + (masked ? 4 : 0)
      if (buf.length < headerLen) return null
      let len = len7
      if (extLen === 2) len = buf.readUInt16BE(2)
      else if (extLen === 8) {
        const big = buf.readBigUInt64BE(2)
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new ProtocolError(1009, 'frame too large')
        len = Number(big)
      }
      if (len > this.maxPayload) throw new ProtocolError(1009, 'frame exceeds maxPayload')
      const key = masked ? Buffer.from(buf.subarray(2 + extLen, headerLen)) : null
      this.#frame = { fin, opcode, len, key }
      this.#buf = buf.subarray(headerLen)
    }
    const { fin, opcode, len, key } = this.#frame
    if (this.#buf.length < len) return null
    const payload = Buffer.from(this.#buf.subarray(0, len))
    this.#buf = this.#buf.subarray(len)
    this.#frame = null
    if (key) applyMask(payload, key)
    return { fin, opcode, payload }
  }
}
