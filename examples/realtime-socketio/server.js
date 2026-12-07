// Socket.IO 实战：聊天命名空间
// 覆盖：握手鉴权中间件、房间与在线状态、ack 确认、volatile 事件、多端（user 房间）、
//      事件级限流、连接状态恢复、服务端 → 客户端 emitWithAck、优雅关闭。
//   npm install && npm start  →  http://127.0.0.1:3200
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Server } from 'socket.io'

const ROOM_RE = /^[\w-]{1,32}$/

/** 演示用 token → 用户表。真实系统在这里校验 JWT / session cookie。 */
const DEMO_TOKENS = { 'token-alice': { id: 'alice' }, 'token-bob': { id: 'bob' }, 'token-carol': { id: 'carol' } }

class TokenBucket {
  constructor({ capacity, refillPerSec }) {
    Object.assign(this, { capacity, refillPerSec, tokens: capacity, last: Date.now() })
  }
  take() {
    const now = Date.now()
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.last) / 1000) * this.refillPerSec)
    this.last = now
    if (this.tokens < 1) return false
    this.tokens--
    return true
  }
}

export function createChatServer({
  httpServer = createServer(),
  verifyToken = (token) => DEMO_TOKENS[token] ?? null,
  allowedOrigins = ['http://127.0.0.1:3200', 'http://localhost:3200'],
  adapter, // 多实例时传入 Redis / Redis Streams / Postgres adapter
  rate = { capacity: 20, refillPerSec: 10 },
  recoveryMs = 2 * 60 * 1000,
} = {}) {
  const io = new Server(httpServer, {
    cors: { origin: allowedOrigins, credentials: true },
    // 断线 recoveryMs 内重连：恢复 socket.id、房间，并补发期间错过的房间广播
    connectionStateRecovery: { maxDisconnectionDuration: recoveryMs, skipMiddlewares: true },
    pingInterval: 25_000,
    pingTimeout: 20_000,
    maxHttpBufferSize: 64 * 1024, // 默认 1MB，按业务收紧
    ...(adapter ? { adapter } : {}),
  })
  const chat = io.of('/chat')
  const seen = new Map() // 幂等：`${user}:${clientMsgId}` -> messageId（生产中放 Redis 并设置 TTL）
  let nextId = 0

  // 1) 握手鉴权：只在建立连接时执行一次；拒绝时客户端收到 connect_error
  chat.use((socket, next) => {
    const user = verifyToken(socket.handshake.auth?.token)
    if (!user) {
      const err = new Error('unauthorized')
      err.data = { code: 'UNAUTHORIZED' }
      return next(err)
    }
    socket.data.user = user
    next()
  })

  chat.on('connection', (socket) => {
    const { id: userId } = socket.data.user
    const bucket = new TokenBucket(rate)

    if (!socket.recovered) {
      // 每个用户一个私有房间：多端登录、跨实例定向推送都靠它
      socket.join(`user:${userId}`)
    }

    // 2) 事件级中间件：每个入站事件都经过这里
    socket.use(([event], next) => {
      if (!bucket.take()) return next(new Error('RATE_LIMITED'))
      next()
    })
    socket.on('error', (err) => socket.emit('app:error', { code: err.message }))

    socket.on('room:join', async (room, ack) => {
      if (typeof ack !== 'function') return
      if (typeof room !== 'string' || !ROOM_RE.test(room)) return ack({ ok: false, code: 'BAD_ROOM' })
      await socket.join(room)
      // fetchSockets 在多实例下会通过 adapter 询问所有节点，代价较高，不要放在高频路径
      const sockets = await chat.in(room).fetchSockets()
      const members = [...new Set(sockets.map((s) => s.data.user.id))]
      socket.to(room).emit('presence', { room, user: userId, online: true })
      ack({ ok: true, members })
    })

    socket.on('room:leave', async (room, ack) => {
      await socket.leave(room)
      socket.to(room).emit('presence', { room, user: userId, online: false })
      ack?.({ ok: true })
    })

    socket.on('message:send', (payload, ack) => {
      if (typeof ack !== 'function') return
      const { room, text, clientMsgId } = payload ?? {}
      if (!socket.rooms.has(room)) return ack({ ok: false, code: 'NOT_IN_ROOM' })
      if (typeof text !== 'string' || !text.trim() || text.length > 2000) return ack({ ok: false, code: 'BAD_TEXT' })
      if (typeof clientMsgId !== 'string' || clientMsgId.length > 64) return ack({ ok: false, code: 'BAD_CLIENT_MSG_ID' })
      const key = `${userId}:${clientMsgId}`
      if (seen.has(key)) return ack({ ok: true, id: seen.get(key), duplicate: true })
      const message = { id: ++nextId, room, from: userId, text, ts: Date.now() }
      seen.set(key, message.id)
      if (seen.size > 10_000) seen.delete(seen.keys().next().value)
      // io.to(room) 而不是 socket.to(room)：发送者其他设备也要收到
      chat.to(room).emit('message', message)
      ack({ ok: true, id: message.id })
    })

    // volatile：底层连接没准备好就直接丢弃，适合“正在输入”、光标位置等可丢失的高频事件
    socket.on('typing', (room) => {
      if (socket.rooms.has(room)) socket.to(room).volatile.emit('typing', { room, user: userId })
    })

    socket.on('dm', ({ to, text } = {}, ack) => {
      if (typeof to !== 'string' || typeof text !== 'string') return ack?.({ ok: false, code: 'BAD_REQUEST' })
      chat.to(`user:${to}`).to(`user:${userId}`).emit('dm', { from: userId, to, text, ts: Date.now() })
      ack?.({ ok: true })
    })

    // disconnecting 时 socket.rooms 还在，disconnect 时已被清空
    socket.on('disconnecting', () => {
      for (const room of socket.rooms) {
        if (room !== socket.id && !room.startsWith('user:')) socket.to(room).emit('presence', { room, user: userId, online: false })
      }
    })
  })

  /** 服务端向某个用户的所有设备发起带确认的请求，例如测量延迟或要求客户端确认已读 */
  async function pingUser(userId, timeoutMs = 1000) {
    return chat.to(`user:${userId}`).timeout(timeoutMs).emitWithAck('server:ping', { ts: Date.now() })
  }

  async function close() {
    // io.close() 会断开所有客户端并关闭底层 http server
    await new Promise((resolve) => io.close(() => resolve()))
  }

  return { io, chat, httpServer, pingUser, close }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const page = readFileSync(new URL('./index.html', import.meta.url))
  const httpServer = createServer((req, res) => {
    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      return res.end(page)
    }
    res.writeHead(404).end()
  })
  const { close } = createChatServer({ httpServer })
  httpServer.listen(3200, '127.0.0.1', () => console.log('socket.io demo: http://127.0.0.1:3200'))
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => close().then(() => process.exit(0)))
}
