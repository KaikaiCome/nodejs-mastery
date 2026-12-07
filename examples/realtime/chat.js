// 实战：基于手写 WebSocket 的多房间聊天服务
// 覆盖：一次性票据鉴权、Origin 校验、消息信封协议、房间序号 + 断线补发、clientMsgId 幂等、
//      令牌桶限流、慢消费者剔除、通过 Bus 实现多实例广播、优雅关闭。
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { WebSocketServer, rejectUpgrade } from './lib/ws.js'

/** 进程内消息总线。生产环境换成 Redis Pub/Sub、NATS 或 Kafka，接口不变。 */
export class MemoryBus {
  #ee = new EventEmitter().setMaxListeners(0)
  publish(channel, message) {
    // 异步 + 深拷贝：模拟真实网络总线，避免测试依赖同步投递或共享引用
    const copy = structuredClone(message)
    setImmediate(() => this.#ee.emit(channel, copy))
  }
  subscribe(channel, fn) {
    this.#ee.on(channel, fn)
    return () => this.#ee.off(channel, fn)
  }
}

/**
 * 房间消息存储：分配房间内单调递增的 seq、保存有界历史、按 (user, clientMsgId) 去重。
 * 多实例部署时它必须是共享的（Redis INCR + Stream / 数据库），否则各实例的 seq 会冲突。
 */
export class MemoryRoomStore {
  #rooms = new Map()
  #dedupe = new Map()

  constructor({ historySize = 200, dedupeSize = 10_000 } = {}) {
    this.historySize = historySize
    this.dedupeSize = dedupeSize
  }

  append(room, { from, text, clientMsgId }) {
    const key = `${from}\u0000${clientMsgId}`
    const existing = this.#dedupe.get(key)
    if (existing) return { message: existing, duplicate: true }
    let r = this.#rooms.get(room)
    if (!r) this.#rooms.set(room, (r = { seq: 0, history: [] }))
    const message = { room, seq: ++r.seq, from, text, clientMsgId, ts: Date.now() }
    r.history.push(message)
    if (r.history.length > this.historySize) r.history.shift()
    this.#dedupe.set(key, message)
    if (this.#dedupe.size > this.dedupeSize) this.#dedupe.delete(this.#dedupe.keys().next().value)
    return { message, duplicate: false }
  }

  since(room, seq) {
    const r = this.#rooms.get(room)
    if (!r) return { messages: [], truncated: false, lastSeq: 0 }
    const oldest = r.history[0]?.seq ?? r.seq + 1
    return { messages: r.history.filter((m) => m.seq > seq), truncated: seq + 1 < oldest, lastSeq: r.seq }
  }

  lastSeq(room) {
    return this.#rooms.get(room)?.seq ?? 0
  }
}

/**
 * 一次性短期票据：浏览器的 WebSocket API 不能设置 Authorization 头，
 * 先用正常的 HTTP 鉴权换取票据，再把票据放在 URL 上，避免长期 token 出现在 URL / 访问日志中。
 */
export class TicketStore {
  #tickets = new Map()
  constructor({ ttlMs = 30_000, now = Date.now } = {}) {
    this.ttlMs = ttlMs
    this.now = now
  }
  issue(user) {
    const ticket = randomBytes(24).toString('base64url')
    this.#tickets.set(ticket, { user, exp: this.now() + this.ttlMs })
    return ticket
  }
  redeem(ticket) {
    const entry = ticket && this.#tickets.get(ticket)
    if (!entry) return null
    this.#tickets.delete(ticket) // 单次使用：防重放
    return entry.exp >= this.now() ? entry.user : null
  }
}

export class TokenBucket {
  constructor({ capacity, refillPerSec, now = Date.now }) {
    this.capacity = capacity
    this.refillPerSec = refillPerSec
    this.tokens = capacity
    this.now = now
    this.last = now()
  }
  take() {
    const t = this.now()
    this.tokens = Math.min(this.capacity, this.tokens + ((t - this.last) / 1000) * this.refillPerSec)
    this.last = t
    if (this.tokens < 1) return false
    this.tokens -= 1
    return true
  }
}

const ROOM_RE = /^[\w-]{1,32}$/

export function createChatService({
  bus = new MemoryBus(),
  store = new MemoryRoomStore(),
  tickets = new TicketStore(),
  allowedOrigins,
  maxPayload = 16 * 1024,
  heartbeatMs = 30_000,
  rate = { capacity: 20, refillPerSec: 10 },
  maxViolations = 20,
  slowConsumerBytes = 1024 * 1024,
  maxConnectionsPerUser = 5,
  log = () => {},
} = {}) {
  const wss = new WebSocketServer({ maxPayload, heartbeatMs })
  const localRooms = new Map() // room -> Set<ws>，只包含本实例上的连接
  const perUser = new Map()
  const stats = { connections: 0, messagesIn: 0, delivered: 0, evicted: 0, rateLimited: 0 }

  const unsubscribe = bus.subscribe('chat', (message) => {
    const members = localRooms.get(message.room)
    if (!members) return
    // 每条广播只序列化一次，而不是每个连接序列化一次
    const wire = JSON.stringify({ type: 'message', ...message })
    for (const ws of members) deliver(ws, wire)
  })

  function deliver(ws, wire) {
    if (ws.bufferedAmount > slowConsumerBytes) {
      // 慢消费者：继续写只会让进程内存无限增长。断开它，客户端重连后用 since 补齐
      stats.evicted++
      ws.terminate()
      return
    }
    ws.send(wire)
    stats.delivered++
  }

  function send(ws, payload) {
    ws.send(JSON.stringify(payload))
  }

  function handleUpgrade(req, socket, head) {
    const origin = req.headers.origin
    // 跨站 WebSocket 劫持（CSWSH）：浏览器会带上 cookie 和 Origin，但 WebSocket 不受同源策略约束
    if (origin && allowedOrigins && !allowedOrigins.includes(origin)) return rejectUpgrade(socket, 403, 'Forbidden origin')
    const url = new URL(req.url, 'http://localhost')
    const user = tickets.redeem(url.searchParams.get('ticket'))
    if (!user) return rejectUpgrade(socket, 401, 'Unauthorized')
    if ((perUser.get(user) ?? 0) >= maxConnectionsPerUser) return rejectUpgrade(socket, 429, 'Too Many Connections')
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, user))
  }

  function onConnection(ws, user) {
    stats.connections++
    perUser.set(user, (perUser.get(user) ?? 0) + 1)
    const rooms = new Set()
    const bucket = new TokenBucket(rate)
    let violations = 0
    log('connect', user)
    send(ws, { type: 'welcome', user })

    ws.on('message', (data, isBinary) => {
      stats.messagesIn++
      if (!bucket.take()) {
        stats.rateLimited++
        if (++violations > maxViolations) return ws.close(1008, 'rate limit exceeded')
        return send(ws, { type: 'error', code: 'RATE_LIMITED' })
      }
      if (isBinary) return send(ws, { type: 'error', code: 'UNSUPPORTED_BINARY' })
      let msg
      try {
        msg = JSON.parse(data)
      } catch {
        return send(ws, { type: 'error', code: 'BAD_JSON' })
      }
      handle(msg)
    })

    function handle(msg) {
      const ref = typeof msg?.clientMsgId === 'string' ? msg.clientMsgId : undefined
      const fail = (code) => send(ws, { type: 'error', code, ref })
      switch (msg?.type) {
        case 'join': {
          if (typeof msg.room !== 'string' || !ROOM_RE.test(msg.room)) return fail('BAD_ROOM')
          if (!rooms.has(msg.room)) {
            if (rooms.size >= 10) return fail('TOO_MANY_ROOMS')
            rooms.add(msg.room)
            if (!localRooms.has(msg.room)) localRooms.set(msg.room, new Set())
            localRooms.get(msg.room).add(ws)
          }
          if (Number.isInteger(msg.since) && msg.since >= 0) {
            // 先加入房间再读历史：两者之间到达的新消息可能重复，客户端按 seq 去重即可；反过来则可能丢消息
            const { messages, truncated, lastSeq } = store.since(msg.room, msg.since)
            send(ws, { type: 'joined', room: msg.room, lastSeq, truncated })
            for (const m of messages) send(ws, { type: 'message', ...m, replay: true })
          } else {
            send(ws, { type: 'joined', room: msg.room, lastSeq: store.lastSeq(msg.room), truncated: false })
          }
          return
        }
        case 'leave':
          rooms.delete(msg.room)
          localRooms.get(msg.room)?.delete(ws)
          return send(ws, { type: 'left', room: msg.room })
        case 'say': {
          if (!ref || ref.length > 64) return fail('BAD_CLIENT_MSG_ID')
          if (!rooms.has(msg.room)) return fail('NOT_IN_ROOM')
          if (typeof msg.text !== 'string' || !msg.text.trim() || msg.text.length > 2000) return fail('BAD_TEXT')
          const { message, duplicate } = store.append(msg.room, { from: user, text: msg.text, clientMsgId: ref })
          // 客户端超时重发同一 clientMsgId：只回 ack，不重复广播
          if (!duplicate) bus.publish('chat', message)
          return send(ws, { type: 'ack', clientMsgId: ref, seq: message.seq, duplicate })
        }
        default:
          return fail('UNKNOWN_TYPE')
      }
    }

    ws.on('close', (code) => {
      log('disconnect', user, code)
      for (const room of rooms) {
        const set = localRooms.get(room)
        set?.delete(ws)
        if (set?.size === 0) localRooms.delete(room)
      }
      const n = (perUser.get(user) ?? 1) - 1
      if (n) perUser.set(user, n)
      else perUser.delete(user)
    })
  }

  return {
    wss,
    tickets,
    stats,
    handleUpgrade,
    issueTicket: (user) => tickets.issue(user),
    close() {
      unsubscribe()
      wss.close(1001, 'server restarting')
    },
  }
}
