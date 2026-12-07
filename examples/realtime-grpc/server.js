// gRPC 实战：订单服务
// 覆盖：四种调用模式、服务端拦截器（鉴权 + 访问日志）、错误码与错误详情、截止时间与取消、
//      幂等创建、流的资源清理、标准健康检查、优雅关闭。
//   npm install && npm start   →  127.0.0.1:50051
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { grpc, OrderService, Health } from './proto.js'

const { status: Status } = grpc
const TRANSITIONS = {
  ORDER_STATUS_CREATED: ['ORDER_STATUS_PAID', 'ORDER_STATUS_CANCELLED'],
  ORDER_STATUS_PAID: ['ORDER_STATUS_SHIPPED', 'ORDER_STATUS_CANCELLED'],
  ORDER_STATUS_SHIPPED: [],
  ORDER_STATUS_CANCELLED: [],
}

/** 携带 gRPC 状态码的业务错误。details 是给人看的，metadata 用于给程序判断的结构化信息。 */
function rpcError(code, details, extra = {}) {
  const metadata = new grpc.Metadata()
  for (const [k, v] of Object.entries(extra)) metadata.set(k, String(v))
  return { code, details, metadata }
}

// ---------- 服务端拦截器（@grpc/grpc-js ≥ 1.10） ----------

const PUBLIC_METHODS = new Set(['/grpc.health.v1.Health/Check', '/grpc.health.v1.Health/Watch'])

export function authInterceptor(verifyToken) {
  return (methodDescriptor, call) =>
    new grpc.ServerInterceptingCall(call, {
      start(next) {
        next({
          onReceiveMetadata(metadata, mdNext) {
            // 防伪造：客户端自己传来的 x-user-id 一律丢弃，只信任拦截器写入的值
            metadata.remove('x-user-id')
            if (PUBLIC_METHODS.has(methodDescriptor.path)) return mdNext(metadata)
            const [auth] = metadata.get('authorization')
            const user = typeof auth === 'string' && auth.startsWith('Bearer ') ? verifyToken(auth.slice(7)) : null
            if (!user) {
              call.sendStatus({ code: Status.UNAUTHENTICATED, details: 'missing or invalid token' })
              return
            }
            metadata.set('x-user-id', user.id)
            mdNext(metadata)
          },
        })
      },
    })
}

export function accessLogInterceptor(log) {
  return (methodDescriptor, call) => {
    const start = process.hrtime.bigint()
    return new grpc.ServerInterceptingCall(call, {
      sendStatus(status, next) {
        const ms = Number(process.hrtime.bigint() - start) / 1e6
        log({ method: methodDescriptor.path, code: Status[status.code], ms: Math.round(ms * 100) / 100 })
        next(status)
      },
    })
  }
}

// ---------- 业务实现 ----------

export function createOrderServer({
  verifyToken = (token) => (token === 'dev-token' ? { id: 'svc-bff' } : null),
  log = () => {},
  faults = {}, // 故障注入：{ getOrderLatencyMs, getOrderUnavailableTimes }
} = {}) {
  const orders = new Map()
  const byIdempotencyKey = new Map()
  const events = new EventEmitter().setMaxListeners(0)
  const stats = { cancelled: 0, attempts: 0, activeStreams: 0 }
  let seq = 0
  let unavailableLeft = faults.getOrderUnavailableTimes ?? 0
  let health = 'SERVING'

  function validateItems(items) {
    if (!Array.isArray(items) || items.length === 0) return 'items must not be empty'
    for (const it of items) {
      if (!it.sku) return 'sku is required'
      if (!(it.quantity > 0)) return `quantity must be > 0 (sku=${it.sku})`
      if (!(BigInt(it.priceCents) >= 0n)) return `price must be >= 0 (sku=${it.sku})`
    }
    return null
  }

  function create(req) {
    if (!req.userId) return { error: rpcError(Status.INVALID_ARGUMENT, 'user_id is required', { 'x-field': 'user_id' }) }
    const invalid = validateItems(req.items)
    if (invalid) return { error: rpcError(Status.INVALID_ARGUMENT, invalid, { 'x-field': 'items' }) }
    // 幂等：同一个幂等键重试返回同一个订单。网络超时后客户端无法知道请求是否已执行，重试必须安全
    if (req.idempotencyKey && byIdempotencyKey.has(req.idempotencyKey)) {
      return { order: orders.get(byIdempotencyKey.get(req.idempotencyKey)) }
    }
    const totalCents = req.items.reduce((sum, it) => sum + BigInt(it.priceCents) * BigInt(it.quantity), 0n)
    const order = {
      id: randomUUID(),
      userId: req.userId,
      items: req.items,
      totalCents: totalCents.toString(),
      status: 'ORDER_STATUS_CREATED',
      createdAtMs: String(Date.now()),
      ...(req.note !== undefined && req.note !== null ? { note: req.note } : {}),
    }
    orders.set(order.id, order)
    if (req.idempotencyKey) byIdempotencyKey.set(req.idempotencyKey, order.id)
    emit(order)
    return { order }
  }

  function emit(order) {
    events.emit('event', { orderId: order.id, userId: order.userId, status: order.status, seq: String(++seq) })
  }

  /** 流式调用的统一清理：客户端取消、截止时间到期、连接断开都会触发 cancelled */
  function onStreamEnd(call, cleanup) {
    stats.activeStreams++
    let done = false
    const finish = () => {
      if (done) return
      done = true
      stats.activeStreams--
      cleanup()
    }
    call.on('cancelled', finish)
    call.on('close', finish)
    call.on('finish', finish)
    call.on('error', finish)
    return finish
  }

  const orderService = {
    GetOrder(call, callback) {
      stats.attempts++
      if (unavailableLeft > 0) {
        unavailableLeft--
        return callback(rpcError(Status.UNAVAILABLE, 'transient failure (injected)'))
      }
      const respond = () => {
        const order = orders.get(call.request.id)
        if (!order) return callback(rpcError(Status.NOT_FOUND, `order ${call.request.id} not found`))
        callback(null, order)
      }
      if (!faults.getOrderLatencyMs) return respond()
      // 模拟慢查询：客户端截止时间到期或主动取消时，立刻停止工作，不再浪费资源
      const timer = setTimeout(respond, faults.getOrderLatencyMs)
      call.on('cancelled', () => {
        clearTimeout(timer)
        stats.cancelled++
      })
    },

    CreateOrder(call, callback) {
      const { order, error } = create(call.request)
      callback(error ?? null, order)
    },

    UpdateStatus(call, callback) {
      const order = orders.get(call.request.id)
      if (!order) return callback(rpcError(Status.NOT_FOUND, `order ${call.request.id} not found`))
      if (!TRANSITIONS[order.status].includes(call.request.status)) {
        // FAILED_PRECONDITION：请求本身合法，但当前状态不允许；客户端不应原样重试
        return callback(rpcError(Status.FAILED_PRECONDITION, `cannot transition ${order.status} → ${call.request.status}`, { 'x-current-status': order.status }))
      }
      order.status = call.request.status
      emit(order)
      callback(null, order)
    },

    ImportOrders(call, callback) {
      const summary = { created: 0, failed: 0, errors: [] }
      call.on('data', (req) => {
        const { error } = create(req)
        if (error) {
          summary.failed++
          if (summary.errors.length < 20) summary.errors.push(error.details)
        } else summary.created++
      })
      call.on('end', () => callback(null, summary))
    },

    WatchOrders(call) {
      const { userId } = call.request
      if (!userId) return call.destroy(Object.assign(new Error('user_id is required'), { code: Status.INVALID_ARGUMENT }))
      const listener = (e) => {
        if (e.userId === userId) call.write({ orderId: e.orderId, status: e.status, seq: e.seq })
      }
      events.on('event', listener)
      // 不清理监听器 = 每个断开的流都泄漏一个闭包，这是流式 RPC 最常见的内存泄漏
      onStreamEnd(call, () => events.off('event', listener))
    },

    Track(call) {
      const subscribed = new Set()
      const listener = (e) => {
        if (subscribed.has(e.orderId)) call.write({ orderId: e.orderId, status: e.status, seq: e.seq })
      }
      events.on('event', listener)
      onStreamEnd(call, () => events.off('event', listener))
      call.on('data', (req) => {
        if (req.action === 'subscribe') {
          subscribed.add(req.subscribe)
          const order = orders.get(req.subscribe)
          // 订阅时先推送一次当前状态（快照 + 增量），客户端无需再单独查询
          if (order) call.write({ orderId: order.id, status: order.status, seq: String(seq) })
        } else if (req.action === 'unsubscribe') {
          subscribed.delete(req.unsubscribe)
        }
      })
      call.on('end', () => call.end()) // 客户端半关闭后，服务端也结束自己的写方向
    },
  }

  const healthService = {
    Check(call, callback) {
      const svc = call.request.service
      if (svc && svc !== 'shop.order.v1.OrderService') return callback(rpcError(Status.NOT_FOUND, 'unknown service'))
      callback(null, { status: health })
    },
    Watch(call) {
      const send = () => call.write({ status: health })
      send()
      events.on('health', send)
      onStreamEnd(call, () => events.off('health', send))
    },
  }

  const server = new grpc.Server({
    interceptors: [accessLogInterceptor(log), authInterceptor(verifyToken)],
    // 服务端 keepalive：定期 ping 客户端以发现死连接；限制最长连接时间，迫使客户端定期重连以重新负载均衡
    'grpc.keepalive_time_ms': 60_000,
    'grpc.keepalive_timeout_ms': 20_000,
    'grpc.max_connection_age_ms': 30 * 60_000,
    'grpc.max_connection_age_grace_ms': 30_000,
    'grpc.max_receive_message_length': 4 * 1024 * 1024,
  })
  server.addService(OrderService.service, orderService)
  server.addService(Health.service, healthService)

  return {
    server,
    stats,
    orders,
    async listen(address = '127.0.0.1:0') {
      const port = await new Promise((resolve, reject) =>
        server.bindAsync(address, grpc.ServerCredentials.createInsecure(), (err, p) => (err ? reject(err) : resolve(p))),
      )
      return port
    },
    setHealth(value) {
      health = value
      events.emit('health')
    },
    /** 优雅关闭：先标记 NOT_SERVING 让 LB 摘流，再等待在途调用结束，超时强制关闭 */
    async shutdown(timeoutMs = 5000) {
      this.setHealth('NOT_SERVING')
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          server.forceShutdown()
          resolve()
        }, timeoutMs)
        timer.unref()
        server.tryShutdown(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    },
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = createOrderServer({ log: (entry) => console.log(JSON.stringify(entry)) })
  const port = await app.listen(process.env.GRPC_ADDR ?? '127.0.0.1:50051')
  console.log(`order service listening on 127.0.0.1:${port}`)
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, async () => {
      await app.shutdown()
      process.exit(0)
    })
  }
}
