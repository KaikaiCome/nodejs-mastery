// 实验：WebSocket 握手与帧编解码（RFC 6455）
// 目标：实现 acceptKey / encodeFrame / applyMask / FrameParser，详见同目录 README.md

export class ProtocolError extends Error {
  /** @param {number} code 关闭码：1002 协议错误 / 1009 消息过大 */
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/**
 * 握手：根据请求头 Sec-WebSocket-Key 计算响应头 Sec-WebSocket-Accept。
 * @param {string} key
 * @returns {string}
 */
export function acceptKey(key) {
  // TODO: base64(sha1(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'))
  throw new Error('TODO: 实现 acceptKey')
}

/**
 * 编码一帧。
 * @param {number} opcode 0x0 续帧 / 0x1 文本 / 0x2 二进制 / 0x8 关闭 / 0x9 ping / 0xA pong
 * @param {Buffer|string} payload
 * @param {{ fin?: boolean, mask?: boolean, maskKey?: Buffer }} [options] 传入 maskKey 视为需要掩码（便于测试）
 * @returns {Buffer}
 */
export function encodeFrame(opcode, payload = Buffer.alloc(0), { fin = true, mask = false, maskKey } = {}) {
  // TODO: 第 1 字节 = FIN 位 | opcode
  // TODO: 第 2 字节 = MASK 位 | 长度（<126 直接写；<=65535 写 126 + 2 字节；否则 127 + 8 字节，大端）
  // TODO: 需要掩码时写入 4 字节 key，并对 payload 做异或（不要修改调用方传入的 Buffer）
  throw new Error('TODO: 实现 encodeFrame')
}

/** 原地对 buf 做掩码/解掩码：buf[i] ^= key[i % 4] */
export function applyMask(buf, key) {
  throw new Error('TODO: 实现 applyMask')
}

/**
 * 增量帧解析器：push(chunk) 返回本次可解析出的完整帧 { fin, opcode, payload }[]，
 * 违反协议时抛出 ProtocolError。
 */
export class FrameParser {
  constructor({ maxPayload = 1024 * 1024, requireMask = true } = {}) {
    this.maxPayload = maxPayload
    this.requireMask = requireMask
  }

  push(chunk) {
    // TODO: 缓冲不完整的数据；一个 chunk 可能含半帧、一帧或多帧
    // TODO: 校验 RSV 位、未知 opcode、客户端帧必须掩码、控制帧（opcode>=8）必须 FIN 且长度<=125
    // TODO: 在等待 payload 之前就检查 maxPayload（1009）
    throw new Error('TODO: 实现 FrameParser.push')
  }
}
