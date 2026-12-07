// 手写 Protobuf 编码器（仅用于理解线格式，生产请用生成代码）。
// 每个字段 = tag(varint: 字段号 << 3 | wire type) + 值；wire type 0 = varint，2 = 长度前缀（字符串/字节/嵌套消息/packed）。
//   node protobuf-wire.js  → 打印 CreateOrderRequest 的十六进制编码并与 gRPC 序列化结果对比
import { fileURLToPath } from 'node:url'

export const WIRE = { VARINT: 0, I64: 1, LEN: 2, I32: 5 }

/** 无符号 varint：每字节低 7 位存数据，最高位 1 表示“后面还有”。小数字只占 1 字节。 */
export function varint(value) {
  let n = BigInt(value)
  if (n < 0n) n = BigInt.asUintN(64, n) // 负的 int32/int64 会被编码成 10 字节！负数多用 sint32/sint64
  const out = []
  do {
    let byte = Number(n & 0x7fn)
    n >>= 7n
    if (n > 0n) byte |= 0x80
    out.push(byte)
  } while (n > 0n)
  return Buffer.from(out)
}

/** ZigZag：sint32/sint64 的编码，把 0,-1,1,-2,2… 映射为 0,1,2,3,4…，让小负数也只占 1 字节 */
export function zigzag(value) {
  const n = BigInt(value)
  return (n << 1n) ^ (n >> 63n)
}

export function tag(fieldNumber, wireType) {
  return varint((fieldNumber << 3) | wireType)
}

export function fieldVarint(fieldNumber, value) {
  // proto3 隐式存在性：默认值（0 / '' / false）根本不写入线上
  if (BigInt(value) === 0n) return Buffer.alloc(0)
  return Buffer.concat([tag(fieldNumber, WIRE.VARINT), varint(value)])
}

export function fieldBytes(fieldNumber, bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8')
  if (buf.length === 0) return buf
  return Buffer.concat([tag(fieldNumber, WIRE.LEN), varint(buf.length), buf])
}

/** 嵌套消息与 repeated 消息：每个元素都是一个独立的 LEN 字段（字段号相同，重复出现） */
export function fieldMessage(fieldNumber, encoded) {
  return Buffer.concat([tag(fieldNumber, WIRE.LEN), varint(encoded.length), encoded])
}

export function encodeOrderItem({ sku, quantity, priceCents }) {
  return Buffer.concat([fieldBytes(1, sku), fieldVarint(2, quantity), fieldVarint(3, priceCents)])
}

export function encodeCreateOrderRequest({ userId, items = [], idempotencyKey = '' }) {
  return Buffer.concat([
    fieldBytes(1, userId),
    ...items.map((it) => fieldMessage(2, encodeOrderItem(it))),
    fieldBytes(3, idempotencyKey),
  ])
}

/** 通用解码：不需要 .proto 也能看出字段号与类型——这就是 protoc --decode_raw 的原理 */
export function decodeRaw(buf) {
  const fields = []
  let i = 0
  const readVarint = () => {
    let result = 0n
    let shift = 0n
    for (;;) {
      const b = buf[i++]
      result |= BigInt(b & 0x7f) << shift
      if (!(b & 0x80)) return result
      shift += 7n
    }
  }
  while (i < buf.length) {
    const key = Number(readVarint())
    const field = key >> 3
    const wire = key & 7
    if (wire === WIRE.VARINT) fields.push({ field, wire, value: readVarint() })
    else if (wire === WIRE.LEN) {
      const len = Number(readVarint())
      fields.push({ field, wire, value: buf.subarray(i, i + len) })
      i += len
    } else throw new Error(`wire type ${wire} not supported in this demo`)
  }
  return fields
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { packageDefinition } = await import('./proto.js')
  const req = { userId: 'u1', items: [{ sku: 'BOOK', quantity: 2, priceCents: '4990' }], idempotencyKey: 'k-1' }
  const mine = encodeCreateOrderRequest(req)
  const official = packageDefinition['shop.order.v1.OrderService'].CreateOrder.requestSerialize(req)
  console.log('hand-written:', mine.toString('hex'))
  console.log('grpc        :', official.toString('hex'))
  console.log('equal       :', mine.equals(official), `(${mine.length} bytes; JSON 为 ${JSON.stringify(req).length} bytes)`)
  console.log('decode_raw  :', decodeRaw(mine))
}
