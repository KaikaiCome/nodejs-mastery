import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

const target = process.env.LAB_TARGET === 'solution' ? './solution.js' : './starter.js'
const lab = await import(new URL(target, import.meta.url))

const parseAll = (chunks) => {
  const p = new lab.SseParser()
  const events = chunks.flatMap((c) => p.push(c))
  return { events, parser: p }
}

describe('formatEvent', () => {
  test('完整事件', () => {
    assert.equal(
      lab.formatEvent({ id: 7, event: 'order', data: { a: 1 }, retry: 3000.7 }),
      'id: 7\nevent: order\nretry: 3000\ndata: {"a":1}\n\n',
    )
  })

  test('多行 data 拆成多个 data 行；注释与心跳', () => {
    assert.equal(lab.formatEvent({ data: 'a\nb\r\nc' }), 'data: a\ndata: b\ndata: c\n\n')
    assert.equal(lab.formatEvent({ comment: 'ping' }), ': ping\n\n')
  })

  test('id / event 含换行时拒绝（防止事件注入）', () => {
    assert.throws(() => lab.formatEvent({ id: '1\ndata: forged', data: 'x' }), TypeError)
    assert.throws(() => lab.formatEvent({ event: 'a\rb', data: 'x' }), TypeError)
    assert.throws(() => lab.formatEvent({ id: 'a\0b', data: 'x' }), TypeError)
  })

  test('与解析器往返', () => {
    const { events } = parseAll([lab.formatEvent({ id: 'x1', event: 'e', data: 'line1\nline2' })])
    assert.deepEqual(events, [{ event: 'e', data: 'line1\nline2', id: 'x1' }])
  })
})

describe('SseParser', () => {
  test('基本事件、默认 event、data 冒号后仅去掉一个空格', () => {
    const { events } = parseAll(['data: hello\n\ndata:  two spaces\n\n'])
    assert.deepEqual(events, [
      { event: 'message', data: 'hello', id: '' },
      { event: 'message', data: ' two spaces', id: '' },
    ])
  })

  test('事件未结束（缺少空行）前不派发', () => {
    const p = new lab.SseParser()
    assert.deepEqual(p.push('data: a\n'), [])
    assert.deepEqual(p.push('\n'), [{ event: 'message', data: 'a', id: '' }])
  })

  test('CRLF / CR / LF 混用，且 CRLF 被拆到两个 chunk', () => {
    const { events } = parseAll(['data: a\r', '\n\r', '\ndata: b\r\rdata: c\r', '\n', '\n'])
    assert.deepEqual(events.map((e) => e.data), ['a', 'b', 'c'])
  })

  test('注释、未知字段、无冒号字段', () => {
    const { events } = parseAll([': heartbeat\n\nfoo: bar\ndata\n\n'])
    assert.deepEqual(events, [{ event: 'message', data: '', id: '' }])
  })

  test('没有 data 的事件块不派发，但 id 仍然更新', () => {
    const { events, parser } = parseAll(['id: 5\nevent: x\n\n'])
    assert.deepEqual(events, [])
    assert.equal(parser.lastEventId, '5')
  })

  test('id 在后续事件中持久；含 NUL 的 id 被忽略；空 id 重置', () => {
    const { events } = parseAll(['id: 1\ndata: a\n\ndata: b\n\nid: 2\u0000x\ndata: c\n\nid\ndata: d\n\n'])
    assert.deepEqual(events.map((e) => e.id), ['1', '1', '1', ''])
  })

  test('retry 只接受纯数字', () => {
    const { parser } = parseAll(['retry: 5000\n\nretry: 1e3\n\nretry: abc\n\n'])
    assert.equal(parser.retry, 5000)
  })

  test('去掉流开头的 BOM（且只去开头的）', () => {
    const { events } = parseAll(['\uFEFFdata: x\n\n'])
    assert.deepEqual(events.map((e) => e.data), ['x'])
  })

  test('Uint8Array 输入，多字节 UTF-8 字符被切开', () => {
    const bytes = new TextEncoder().encode('data: 你好🌏\n\n')
    const { events } = parseAll([...bytes].map((b) => Uint8Array.of(b)))
    assert.deepEqual(events.map((e) => e.data), ['你好🌏'])
  })

  test('流结束时未完成的事件被丢弃', () => {
    const { events } = parseAll(['data: complete\n\ndata: incomplete'])
    assert.deepEqual(events.map((e) => e.data), ['complete'])
  })
})
