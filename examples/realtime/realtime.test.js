import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import http from 'node:http'
import { once } from 'node:events'
import { randomBytes, createHmac } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { acceptKey, encodeFrame, FrameParser, OPCODE, ProtocolError } from './lib/ws.js'
import { SseHub, parseSse, formatEvent } from './lib/sse.js'
import { MemoryBus, MemoryRoomStore, TicketStore } from './chat.js'
import { turnCredentials } from './signaling.js'
import { createRealtimeApp } from './server.js'

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return server.address().port
}

async function stop(server) {
  await server.shutdown(200)
}

/** 包装 Node 内置 WebSocket 客户端：按条件等待 JSON 消息 */
function connectWs(url) {
  const ws = new WebSocket(url)
  const inbox = []
  const waiters = []
  ws.addEventListener('message', (e) => {
    inbox.push(JSON.parse(e.data))
    for (const w of [...waiters]) w()
  })
  ws.opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  ws.closed = new Promise((resolve) => ws.addEventListener('close', (e) => resolve({ code: e.code, reason: e.reason }), { once: true }))
  ws.next = (pred = () => true, timeoutMs = 2000) =>
    new Promise((resolve, reject) => {
      const check = () => {
        const i = inbox.findIndex(pred)
        if (i === -1) return false
        waiters.splice(waiters.indexOf(check), 1)
        clearTimeout(timer)
        resolve(inbox.splice(i, 1)[0])
        return true
      }
      const timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(check), 1)
        reject(new Error(`timeout waiting for message; inbox=${JSON.stringify(inbox)}`))
      }, timeoutMs)
      waiters.push(check)
      check()
    })
  ws.json = (obj) => ws.send(JSON.stringify(obj))
  ws.inbox = inbox
  return ws
}

async function ticket(port, user) {
  const res = await fetch(`http://127.0.0.1:${port}/api/ticket`, { method: 'POST', headers: { Authorization: `Bearer ${user}` } })
  return (await res.json()).ticket
}

async function chatClient(port, user) {
  const ws = connectWs(`ws://127.0.0.1:${port}/ws/chat?ticket=${await ticket(port, user)}`)
  await ws.opened
  await ws.next((m) => m.type === 'welcome')
  return ws
}

/** 原始 TCP 客户端：手工握手、手工发帧，用来测试浏览器客户端不会发出的非法/边界帧 */
async function rawClient(port, path, headers = {}) {
  const socket = net.connect(port, '127.0.0.1')
  const closed = once(socket, 'close') // 尽早挂上，避免关闭事件在 await 之前已经发生
  await once(socket, 'connect')
  const key = randomBytes(16).toString('base64')
  const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')
  socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`)
  let buf = Buffer.alloc(0)
  while (!buf.includes('\r\n\r\n')) buf = Buffer.concat([buf, (await once(socket, 'data'))[0]])
  const end = buf.indexOf('\r\n\r\n') + 4
  const head = buf.subarray(0, end).toString()
  const parser = new FrameParser({ requireMask: false })
  const frames = parser.push(buf.subarray(end))
  socket.on('data', (c) => frames.push(...parser.push(c)))
  return {
    socket,
    closed,
    head,
    accept: /Sec-WebSocket-Accept: (.+)\r\n/i.exec(head)?.[1],
    expectedAccept: acceptKey(key),
    frames,
    async nextFrame(pred = () => true) {
      for (let i = 0; i < 100; i++) {
        const idx = frames.findIndex(pred)
        if (idx !== -1) return frames.splice(idx, 1)[0]
        await sleep(10)
      }
      throw new Error('no frame')
    },
  }
}

describe('WebSocket 协议层', () => {
  test('Sec-WebSocket-Accept 与 RFC 6455 示例一致', () => {
    assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=')
  })

  test('三种长度编码（7 位 / 16 位 / 64 位）在任意切分下都能正确解析', () => {
    for (const size of [0, 125, 126, 300, 65535, 65536, 70000]) {
      const payload = randomBytes(size)
      const wire = Buffer.concat([encodeFrame(OPCODE.BINARY, payload, { mask: true }), encodeFrame(OPCODE.TEXT, 'tail', { mask: true })])
      const parser = new FrameParser({ maxPayload: 1 << 20 })
      const frames = []
      for (let i = 0; i < wire.length; ) {
        const n = 1 + Math.floor(Math.random() * 977)
        frames.push(...parser.push(wire.subarray(i, i + n)))
        i += n
      }
      assert.equal(frames.length, 2, `size=${size}`)
      assert.deepEqual(frames[0].payload, payload)
      assert.equal(frames[1].payload.toString(), 'tail')
    }
  })

  test('拒绝未掩码的客户端帧、过长控制帧，并在读取 payload 之前拒绝超大帧', () => {
    assert.throws(() => new FrameParser().push(encodeFrame(OPCODE.TEXT, 'x')), (e) => e instanceof ProtocolError && e.code === 1002)
    const longPing = encodeFrame(OPCODE.PING, Buffer.alloc(126), { mask: true })
    assert.throws(() => new FrameParser().push(longPing), (e) => e.code === 1002)
    const header = encodeFrame(OPCODE.BINARY, Buffer.alloc(2048), { mask: true }).subarray(0, 8) // 只有帧头
    assert.throws(() => new FrameParser({ maxPayload: 1024 }).push(header), (e) => e.code === 1009)
  })
})

describe('WebSocket 聊天服务', () => {
  let server
  let port
  before(async () => {
    server = createRealtimeApp({ allowedOrigins: ['http://good.example'], chat: { rate: { capacity: 50, refillPerSec: 50 } } })
    port = await listen(server)
  })
  after(() => stop(server))

  test('没有票据 → 401；票据只能用一次；非法 Origin → 403', async () => {
    const status = (path, headers = {}) =>
      new Promise((resolve, reject) => {
        const req = http.request({ port, host: '127.0.0.1', path, headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'), ...headers } })
        req.on('response', (res) => { res.resume(); resolve(res.statusCode) })
        req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode) })
        req.on('error', reject)
        req.end()
      })
    assert.equal(await status('/ws/chat'), 401)
    const t = await ticket(port, 'alice')
    assert.equal(await status(`/ws/chat?ticket=${t}`), 101)
    assert.equal(await status(`/ws/chat?ticket=${t}`), 401, '票据被重放')
    assert.equal(await status(`/ws/chat?ticket=${await ticket(port, 'alice')}`, { Origin: 'http://evil.example' }), 403)
    assert.equal(await status('/ws/nope'), 404)
  })

  test('房间广播、ack 与 clientMsgId 幂等', async () => {
    const alice = await chatClient(port, 'alice')
    const bob = await chatClient(port, 'bob')
    for (const ws of [alice, bob]) {
      ws.json({ type: 'join', room: 'r1' })
      await ws.next((m) => m.type === 'joined')
    }
    alice.json({ type: 'say', room: 'r1', text: 'hi', clientMsgId: 'm1' })
    const ack = await alice.next((m) => m.type === 'ack')
    assert.deepEqual([ack.clientMsgId, ack.duplicate], ['m1', false])
    const got = await bob.next((m) => m.type === 'message')
    assert.deepEqual([got.from, got.text, got.seq], ['alice', 'hi', ack.seq])

    // 模拟客户端没收到 ack 而重发：只回 ack，不重复广播
    alice.json({ type: 'say', room: 'r1', text: 'hi', clientMsgId: 'm1' })
    assert.equal((await alice.next((m) => m.type === 'ack')).duplicate, true)
    alice.json({ type: 'say', room: 'r1', text: 'second', clientMsgId: 'm2' })
    assert.equal((await bob.next((m) => m.type === 'message')).text, 'second', '重复消息不应被广播')

    alice.json({ type: 'say', room: 'other', text: 'x', clientMsgId: 'm3' })
    assert.equal((await alice.next((m) => m.type === 'error')).code, 'NOT_IN_ROOM')
    alice.close(); bob.close()
  })

  test('断线重连后用 since 补齐错过的消息', async () => {
    const alice = await chatClient(port, 'alice')
    let bob = await chatClient(port, 'bob')
    alice.json({ type: 'join', room: 'r2' })
    bob.json({ type: 'join', room: 'r2' })
    await alice.next((m) => m.type === 'joined')
    const { lastSeq } = await bob.next((m) => m.type === 'joined')
    bob.close()
    await bob.closed

    for (const text of ['a', 'b']) {
      alice.json({ type: 'say', room: 'r2', text, clientMsgId: text })
      await alice.next((m) => m.type === 'ack')
    }
    bob = await chatClient(port, 'bob')
    bob.json({ type: 'join', room: 'r2', since: lastSeq })
    await bob.next((m) => m.type === 'joined')
    const replayed = [await bob.next((m) => m.type === 'message'), await bob.next((m) => m.type === 'message')]
    assert.deepEqual(replayed.map((m) => [m.text, m.replay]), [['a', true], ['b', true]])
    alice.close(); bob.close()
  })

  test('原始帧：分片消息中穿插 ping 能正确处理；非法帧按规范关闭', async () => {
    const c = await rawClient(port, `/ws/chat?ticket=${await ticket(port, 'raw')}`)
    assert.match(c.head, /^HTTP\/1\.1 101/)
    assert.equal(c.accept, c.expectedAccept)
    const msg = JSON.stringify({ type: 'join', room: 'raw' })
    c.socket.write(encodeFrame(OPCODE.TEXT, msg.slice(0, 5), { fin: false, mask: true }))
    c.socket.write(encodeFrame(OPCODE.PING, 'hb', { mask: true }))
    c.socket.write(encodeFrame(OPCODE.CONTINUATION, msg.slice(5), { fin: true, mask: true }))
    assert.equal((await c.nextFrame((f) => f.opcode === OPCODE.PONG)).payload.toString(), 'hb')
    const joined = await c.nextFrame((f) => f.opcode === OPCODE.TEXT && f.payload.includes('joined'))
    assert.equal(JSON.parse(joined.payload).room, 'raw')

    c.socket.write(encodeFrame(OPCODE.TEXT, Buffer.from([0xff, 0xfe]), { mask: true }))
    const close = await c.nextFrame((f) => f.opcode === OPCODE.CLOSE)
    assert.equal(close.payload.readUInt16BE(0), 1007, '非法 UTF-8 → 1007')
    await c.closed

    const d = await rawClient(port, `/ws/chat?ticket=${await ticket(port, 'raw')}`)
    d.socket.write(encodeFrame(OPCODE.TEXT, 'no mask'))
    assert.equal((await d.nextFrame((f) => f.opcode === OPCODE.CLOSE)).payload.readUInt16BE(0), 1002)
    await d.closed
  })

  test('令牌桶限流', async () => {
    const s = createRealtimeApp({ chat: { rate: { capacity: 3, refillPerSec: 0 } } })
    const p = await listen(s)
    const ws = await chatClient(p, 'spammer')
    for (let i = 0; i < 4; i++) ws.json({ type: 'join', room: 'r' })
    assert.equal((await ws.next((m) => m.type === 'error')).code, 'RATE_LIMITED')
    ws.close()
    await stop(s)
  })

  test('多实例：通过共享 Bus/Store/Ticket 跨实例广播', async () => {
    const shared = { bus: new MemoryBus(), store: new MemoryRoomStore(), tickets: new TicketStore() }
    const a = createRealtimeApp({ chat: shared })
    const b = createRealtimeApp({ chat: shared })
    const [pa, pb] = [await listen(a), await listen(b)]
    const alice = await chatClient(pa, 'alice')
    const bob = await chatClient(pb, 'bob')
    for (const ws of [alice, bob]) {
      ws.json({ type: 'join', room: 'x' })
      await ws.next((m) => m.type === 'joined')
    }
    alice.json({ type: 'say', room: 'x', text: 'across', clientMsgId: '1' })
    assert.equal((await bob.next((m) => m.type === 'message')).text, 'across')
    alice.close(); bob.close()
    await Promise.all([stop(a), stop(b)])
  })

  test('优雅关闭：客户端收到 1001 Going Away', async () => {
    const s = createRealtimeApp()
    const p = await listen(s)
    const ws = await chatClient(p, 'carol')
    const closed = ws.closed
    await s.shutdown(1000)
    assert.equal((await closed).code, 1001)
  })
})

describe('SSE', () => {
  test('parseSse 符合规范：CRLF 跨块、多行 data、注释、BOM、id 延续、无 data 不派发', async () => {
    const raw = '\uFEFF: comment\r\nid: 1\r\nevent: a\r\ndata: x\r\ndata:  y\r\n\r\ndata: z\n\nevent: empty\n\nid: 9\ndata\n\r'
    const chunks = raw.match(/[\s\S]{1,3}/g).map((s) => new TextEncoder().encode(s))
    const events = []
    for await (const e of parseSse(chunks)) events.push(e)
    assert.deepEqual(events, [
      { event: 'a', data: 'x\n y', id: '1' },
      { event: 'message', data: 'z', id: '1' },
      { event: 'message', data: '', id: '9' },
    ])
  })

  test('formatEvent 把多行数据拆成多个 data 行，并拒绝在 id 中注入换行', () => {
    assert.equal(formatEvent({ id: 3, event: 'e', data: 'a\nb' }), 'id: 3\nevent: e\ndata: a\ndata: b\n\n')
    assert.throws(() => formatEvent({ id: '1\ndata: hacked' }), TypeError)
  })

  test('慢消费者被剔除，不拖垮进程内存', () => {
    const hub = new SseHub({ maxBufferedBytes: 10 })
    const fake = (writableLength) => {
      const res = { writableLength, destroyed: false, writeHead() {}, write() {}, on() {}, destroy() { this.destroyed = true }, end() {} }
      hub.subscribe({ headers: {}, httpVersionMajor: 1, socket: { setNoDelay() {}, setTimeout() {} } }, res)
      return res
    }
    const fast = fake(0)
    const slow = fake(100)
    hub.publish('e', { n: 1 })
    assert.equal(slow.destroyed, true)
    assert.equal(fast.destroyed, false)
    assert.equal(hub.size, 1)
    hub.close()
  })

  test('订单推送：Last-Event-ID 续传、历史不足时发送 reset', async () => {
    const server = createRealtimeApp({ sse: { historySize: 3 } })
    const port = await listen(server)
    const base = `http://127.0.0.1:${port}`
    const publish = (status) => fetch(`${base}/api/orders/status`, { method: 'POST', body: JSON.stringify({ orderId: 'o1', status }) })

    async function readEvents(headers, n, onReady = async () => {}) {
      const ac = new AbortController()
      const res = await fetch(`${base}/sse/orders`, { headers, signal: ac.signal })
      assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8')
      const out = []
      const it = parseSse(res.body)[Symbol.asyncIterator]()
      const ready = onReady()
      while (out.length < n) out.push((await it.next()).value)
      await ready
      ac.abort()
      return out
    }

    const first = await readEvents({}, 2, async () => {
      while (server.realtime.orders.size === 0) await sleep(5)
      await publish('PAID')
      await publish('SHIPPED')
    })
    assert.deepEqual(first.map((e) => JSON.parse(e.data).status), ['PAID', 'SHIPPED'])
    const lastId = first[1].id

    await publish('DELIVERED') // 客户端离线期间发生
    const resumed = await readEvents({ 'Last-Event-ID': lastId }, 1)
    assert.equal(JSON.parse(resumed[0].data).status, 'DELIVERED')

    for (let i = 0; i < 5; i++) await publish(`S${i}`)
    const reset = await readEvents({ 'Last-Event-ID': lastId }, 1)
    assert.equal(reset[0].event, 'reset')
    await stop(server)
  })

  test('流式输出：客户端中途取消，服务端停止生成', async () => {
    const server = createRealtimeApp({ tokenDelayMs: 5 })
    const port = await listen(server)
    const url = `http://127.0.0.1:${port}/api/completions`
    const body = JSON.stringify({ prompt: 'hi' })

    const res = await fetch(url, { method: 'POST', body })
    let text = ''
    let done = false
    for await (const e of parseSse(res.body)) {
      if (e.event === 'token') text += JSON.parse(e.data).token
      if (e.event === 'done') done = true
    }
    assert.ok(done && text.startsWith('SSE'))

    const ac = new AbortController()
    const res2 = await fetch(url, { method: 'POST', body, signal: ac.signal })
    const it = parseSse(res2.body)[Symbol.asyncIterator]()
    await it.next()
    ac.abort()
    const stats = server.realtime.completions
    for (let i = 0; i < 100 && stats.aborted === 0; i++) await sleep(10)
    assert.deepEqual([stats.started, stats.completed, stats.aborted], [2, 1, 1])
    await stop(server)
  })
})

describe('WebRTC 信令', () => {
  test('TURN 临时凭证 = HMAC-SHA1(secret, "过期时间:用户")', () => {
    const c = turnCredentials('u1', { secret: 's', ttlSec: 60, urls: ['turn:x'], now: () => 1_000_000 })
    assert.equal(c.username, '1060:u1')
    assert.equal(c.credential, createHmac('sha1', 's').update('1060:u1').digest('base64'))
  })

  test('加入房间、转发信令（服务端填写 from）、房间满、离开通知', async () => {
    const server = createRealtimeApp()
    const port = await listen(server)
    const url = `ws://127.0.0.1:${port}/ws/signal`
    const a = connectWs(url)
    const b = connectWs(url)
    const c = connectWs(url)
    await Promise.all([a.opened, b.opened, c.opened])

    a.json({ type: 'join', room: 'call' })
    const ja = await a.next((m) => m.type === 'joined')
    assert.deepEqual(ja.peers, [])
    b.json({ type: 'join', room: 'call' })
    const jb = await b.next((m) => m.type === 'joined')
    assert.deepEqual(jb.peers, [ja.peerId])
    assert.equal((await a.next((m) => m.type === 'peer-joined')).peerId, jb.peerId)

    b.json({ type: 'signal', to: ja.peerId, data: { description: { type: 'offer', sdp: 'v=0...' } } })
    const sig = await a.next((m) => m.type === 'signal')
    assert.equal(sig.from, jb.peerId)
    assert.equal(sig.data.description.type, 'offer')

    c.json({ type: 'join', room: 'call' })
    assert.equal((await c.next((m) => m.type === 'error')).code, 'ROOM_FULL')

    b.close()
    assert.equal((await a.next((m) => m.type === 'peer-left')).peerId, jb.peerId)
    a.close(); c.close()
    await stop(server)
  })
})
