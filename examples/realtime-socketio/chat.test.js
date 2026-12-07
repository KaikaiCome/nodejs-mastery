import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { io as connect } from 'socket.io-client'
import { createChatServer } from './server.js'

let server
let url
const clients = []

beforeEach(async () => {
  server = createChatServer({ rate: { capacity: 30, refillPerSec: 30 } })
  await new Promise((resolve) => server.httpServer.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${server.httpServer.address().port}/chat`
})

afterEach(async () => {
  for (const c of clients.splice(0)) c.disconnect()
  await server.close()
})

function client(token, opts = {}) {
  const c = connect(url, { auth: { token }, transports: ['websocket'], reconnectionDelay: 20, reconnectionDelayMax: 50, ...opts })
  clients.push(c)
  return c
}

async function joined(token, room = 'lobby', opts) {
  const c = client(token, opts)
  await once(c, 'connect')
  const res = await c.timeout(1000).emitWithAck('room:join', room)
  assert.equal(res.ok, true)
  return c
}

const nextEvent = (c, event, ms = 1000) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout: ${event}`)), ms)
    c.once(event, (data) => { clearTimeout(t); resolve(data) })
  })

test('握手鉴权失败 → connect_error 带结构化错误码', async () => {
  const c = client('bad-token')
  const [err] = await once(c, 'connect_error')
  assert.equal(err.message, 'unauthorized')
  assert.equal(err.data.code, 'UNAUTHORIZED')
})

test('房间广播只到达房间成员；ack 返回消息 id；重复 clientMsgId 不重复广播', async () => {
  const alice = await joined('token-alice')
  const bob = await joined('token-bob')
  const carol = await joined('token-carol', 'other')
  let carolGot = 0
  carol.on('message', () => carolGot++)

  const received = nextEvent(bob, 'message')
  const ack = await alice.timeout(1000).emitWithAck('message:send', { room: 'lobby', text: 'hello', clientMsgId: 'c1' })
  assert.equal(ack.ok, true)
  const msg = await received
  assert.deepEqual([msg.id, msg.from, msg.text], [ack.id, 'alice', 'hello'])

  let bobGot = 0
  bob.on('message', () => bobGot++)
  const dup = await alice.timeout(1000).emitWithAck('message:send', { room: 'lobby', text: 'hello', clientMsgId: 'c1' })
  assert.deepEqual([dup.duplicate, dup.id], [true, ack.id])
  await sleep(50)
  assert.equal(bobGot, 0)
  assert.equal(carolGot, 0)

  const notIn = await carol.timeout(1000).emitWithAck('message:send', { room: 'lobby', text: 'x', clientMsgId: 'c2' })
  assert.equal(notIn.code, 'NOT_IN_ROOM')
})

test('在线状态：加入时广播上线，断开时广播下线', async () => {
  const alice = await joined('token-alice')
  const online = nextEvent(alice, 'presence')
  const bob = await joined('token-bob')
  assert.deepEqual(await online, { room: 'lobby', user: 'bob', online: true })
  const offline = nextEvent(alice, 'presence')
  bob.disconnect()
  assert.deepEqual(await offline, { room: 'lobby', user: 'bob', online: false })
})

test('多端：同一用户的两个连接都能收到私信；服务端 emitWithAck 收集每个设备的确认', async () => {
  const bob1 = client('token-bob')
  const bob2 = client('token-bob')
  const alice = client('token-alice')
  await Promise.all([once(bob1, 'connect'), once(bob2, 'connect'), once(alice, 'connect')])
  const got = Promise.all([nextEvent(bob1, 'dm'), nextEvent(bob2, 'dm')])
  await alice.timeout(1000).emitWithAck('dm', { to: 'bob', text: 'hi bob' })
  assert.deepEqual((await got).map((m) => m.text), ['hi bob', 'hi bob'])

  bob1.on('server:ping', (_data, ack) => ack('bob1'))
  bob2.on('server:ping', (_data, ack) => ack('bob2'))
  assert.deepEqual((await server.pingUser('bob')).sort(), ['bob1', 'bob2'])

  bob2.off('server:ping')
  bob2.on('server:ping', () => {}) // 不回 ack
  await assert.rejects(server.pingUser('bob', 100), /timed out/)
})

test('事件级限流：超出令牌后收到 app:error', async () => {
  await server.close()
  server = createChatServer({ rate: { capacity: 2, refillPerSec: 0 } })
  await new Promise((resolve) => server.httpServer.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${server.httpServer.address().port}/chat`
  const c = client('token-alice')
  await once(c, 'connect')
  const err = nextEvent(c, 'app:error')
  for (let i = 0; i < 3; i++) c.emit('typing', 'lobby')
  assert.equal((await err).code, 'RATE_LIMITED')
})

test('连接状态恢复：短暂断线后恢复房间，并补发断线期间的房间消息', async () => {
  const alice = await joined('token-alice')
  const bob = await joined('token-bob')
  const firstId = bob.id
  // 恢复依赖客户端记录的最后一个广播 offset：先让 bob 收到一条房间消息
  const warm = nextEvent(bob, 'message')
  await alice.timeout(1000).emitWithAck('message:send', { room: 'lobby', text: 'warm-up', clientMsgId: 'warm' })
  await warm

  const disconnected = once(bob, 'disconnect') // 先挂监听：engine.close() 会同步触发 disconnect
  bob.io.engine.close() // 强制关闭底层传输，触发自动重连
  await disconnected
  const sent = await alice.timeout(1000).emitWithAck('message:send', { room: 'lobby', text: 'while you were away', clientMsgId: 'away' })
  assert.equal(sent.ok, true)

  const missed = nextEvent(bob, 'message', 2000)
  await once(bob, 'connect')
  assert.equal(bob.recovered, true)
  assert.equal(bob.id, firstId, '恢复后 socket.id 不变')
  assert.equal((await missed).text, 'while you were away')
})

test('长轮询传输同样可用（多实例部署时需要粘性会话）', async () => {
  const c = client('token-carol', { transports: ['polling'] })
  await once(c, 'connect')
  assert.equal(c.io.engine.transport.name, 'polling')
  const res = await c.timeout(1000).emitWithAck('room:join', 'poll')
  assert.equal(res.ok, true)
})
