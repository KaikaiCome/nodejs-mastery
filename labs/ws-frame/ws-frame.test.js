import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

const target = process.env.LAB_TARGET === 'solution' ? './solution.js' : './starter.js'
const lab = await import(new URL(target, import.meta.url))

const KEY = Buffer.from([0x37, 0xfa, 0x21, 0x3d])

describe('握手', () => {
  test('acceptKey 与 RFC 6455 示例一致', () => {
    assert.equal(lab.acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=')
  })
})

describe('encodeFrame', () => {
  test('RFC 示例：未掩码的 "Hello"', () => {
    assert.deepEqual(lab.encodeFrame(0x1, 'Hello'), Buffer.from([0x81, 0x05, 0x48, 0x65, 0x6c, 0x6c, 0x6f]))
  })

  test('RFC 示例：掩码的 "Hello"', () => {
    const frame = lab.encodeFrame(0x1, 'Hello', { maskKey: KEY })
    assert.deepEqual(frame, Buffer.from([0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d, 0x7f, 0x9f, 0x4d, 0x51, 0x58]))
  })

  test('非 FIN 分片帧与续帧', () => {
    assert.equal(lab.encodeFrame(0x1, 'Hel', { fin: false })[0], 0x01)
    assert.equal(lab.encodeFrame(0x0, 'lo')[0], 0x80)
  })

  test('长度编码边界：125 / 126 / 65535 / 65536', () => {
    const h = (n) => lab.encodeFrame(0x2, Buffer.alloc(n))
    assert.equal(h(125)[1], 125)
    assert.equal(h(125).length, 2 + 125)
    assert.deepEqual([...h(126).subarray(1, 4)], [126, 0, 126])
    assert.deepEqual([...h(65535).subarray(1, 4)], [126, 0xff, 0xff])
    const big = h(65536)
    assert.equal(big[1], 127)
    assert.equal(big.readBigUInt64BE(2), 65536n)
    assert.equal(big.length, 10 + 65536)
  })

  test('掩码不修改调用方传入的 Buffer', () => {
    const payload = Buffer.from('keep me')
    lab.encodeFrame(0x2, payload, { maskKey: KEY })
    assert.equal(payload.toString(), 'keep me')
  })
})

describe('applyMask', () => {
  test('异或两次还原', () => {
    const buf = Buffer.from('abcdefg')
    lab.applyMask(buf, KEY)
    assert.notEqual(buf.toString(), 'abcdefg')
    lab.applyMask(buf, KEY)
    assert.equal(buf.toString(), 'abcdefg')
  })
})

describe('FrameParser', () => {
  const masked = (op, data, opts) => lab.encodeFrame(op, data, { maskKey: KEY, ...opts })

  test('解析单个掩码帧并解掩码', () => {
    const frames = new lab.FrameParser().push(masked(0x1, 'Hello'))
    assert.equal(frames.length, 1)
    assert.equal(frames[0].fin, true)
    assert.equal(frames[0].opcode, 0x1)
    assert.equal(frames[0].payload.toString(), 'Hello')
  })

  test('逐字节喂入（半包）', () => {
    const p = new lab.FrameParser()
    const bytes = masked(0x2, Buffer.alloc(300, 7))
    const out = []
    for (const b of bytes) out.push(...p.push(Buffer.from([b])))
    assert.equal(out.length, 1)
    assert.deepEqual(out[0].payload, Buffer.alloc(300, 7))
  })

  test('一个 chunk 含多帧（粘包），64 位长度帧', () => {
    const p = new lab.FrameParser({ maxPayload: 1 << 20 })
    const chunk = Buffer.concat([masked(0x1, 'a'), masked(0x9, 'ping'), masked(0x2, Buffer.alloc(70000, 1))])
    const frames = p.push(chunk)
    assert.deepEqual(frames.map((f) => f.opcode), [0x1, 0x9, 0x2])
    assert.equal(frames[2].payload.length, 70000)
  })

  test('空 payload 帧', () => {
    const [f] = new lab.FrameParser().push(masked(0x8, Buffer.alloc(0)))
    assert.equal(f.opcode, 0x8)
    assert.equal(f.payload.length, 0)
  })

  test('客户端未掩码帧 → 1002；requireMask:false 时允许（客户端解析服务端帧）', () => {
    assert.throws(() => new lab.FrameParser().push(lab.encodeFrame(0x1, 'x')), { code: 1002 })
    const [f] = new lab.FrameParser({ requireMask: false }).push(lab.encodeFrame(0x1, 'x'))
    assert.equal(f.payload.toString(), 'x')
  })

  test('RSV 位 / 未知 opcode → 1002', () => {
    const rsv = masked(0x1, 'x')
    rsv[0] |= 0x40
    assert.throws(() => new lab.FrameParser().push(rsv), { code: 1002 })
    const unknown = masked(0x3, 'x')
    assert.throws(() => new lab.FrameParser().push(unknown), { code: 1002 })
  })

  test('控制帧不能分片且 payload ≤ 125 → 1002', () => {
    assert.throws(() => new lab.FrameParser().push(masked(0x9, 'x', { fin: false })), { code: 1002 })
    assert.throws(() => new lab.FrameParser().push(masked(0x9, Buffer.alloc(126))), { code: 1002 })
  })

  test('超过 maxPayload → 1009，且仅凭帧头即可拒绝（不等待 payload）', () => {
    const p = new lab.FrameParser({ maxPayload: 1024 })
    // 只发送声明 2^40 字节的帧头，不发送任何 payload
    const header = Buffer.alloc(14)
    header[0] = 0x82
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(2n ** 40n, 2)
    assert.throws(() => p.push(header), { code: 1009 })
  })
})
