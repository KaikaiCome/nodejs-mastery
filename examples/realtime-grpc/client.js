// gRPC 客户端：客户端拦截器（鉴权、请求 ID）、默认截止时间、服务配置（重试策略）、keepalive、Promise 封装。
//   node client.js   （需先 npm start 启动服务端）
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { grpc, OrderService, Health } from './proto.js'

/** 客户端拦截器：为每个调用注入 authorization 与 x-request-id（链路追踪/日志关联） */
export function metadataInterceptor(token) {
  return (options, nextCall) =>
    new grpc.InterceptingCall(nextCall(options), {
      start(metadata, listener, next) {
        if (token) metadata.set('authorization', `Bearer ${token}`)
        if (!metadata.get('x-request-id').length) metadata.set('x-request-id', randomUUID())
        next(metadata, listener)
      },
    })
}

/**
 * 服务配置（service config）：与其在业务代码里手写重试，不如交给 gRPC 运行时。
 * 只对幂等的读请求配置重试；UNAVAILABLE 表示请求大概率没有到达业务逻辑，重试是安全的。
 */
export const serviceConfig = {
  loadBalancingConfig: [{ round_robin: {} }],
  methodConfig: [
    {
      name: [{ service: 'shop.order.v1.OrderService', method: 'GetOrder' }],
      timeout: '2s',
      retryPolicy: {
        maxAttempts: 4,
        initialBackoff: '0.05s',
        maxBackoff: '1s',
        backoffMultiplier: 2,
        retryableStatusCodes: ['UNAVAILABLE'],
      },
    },
  ],
  // 重试预算：失败过多时自动停止重试，防止重试风暴放大故障
  retryThrottling: { maxTokens: 10, tokenRatio: 0.1 },
}

export function createOrderClient(target, { token = 'dev-token', credentials = grpc.credentials.createInsecure() } = {}) {
  const client = new OrderService(target, credentials, {
    interceptors: [metadataInterceptor(token)],
    'grpc.service_config': JSON.stringify(serviceConfig),
    'grpc.keepalive_time_ms': 30_000, // 不能小于服务端允许的最小 ping 间隔，否则会被 GOAWAY(too_many_pings)
    'grpc.keepalive_timeout_ms': 10_000,
  })
  const health = new Health(target, credentials)

  /** 一元调用的 Promise 封装：每个调用都必须有截止时间 */
  function unary(method, request, { timeoutMs = 1000, metadata = new grpc.Metadata() } = {}) {
    return new Promise((resolve, reject) => {
      client[method](request, metadata, { deadline: Date.now() + timeoutMs }, (err, res) => (err ? reject(err) : resolve(res)))
    })
  }

  return {
    raw: client,
    getOrder: (id, opts) => unary('GetOrder', { id }, opts),
    createOrder: (req, opts) => unary('CreateOrder', req, opts),
    updateStatus: (id, status, opts) => unary('UpdateStatus', { id, status }, opts),
    importOrders(requests, { timeoutMs = 5000 } = {}) {
      return new Promise((resolve, reject) => {
        const call = client.ImportOrders({ deadline: Date.now() + timeoutMs }, (err, res) => (err ? reject(err) : resolve(res)))
        // 客户端流同样有背压：write 返回 false 时应等待 drain，这里数据量小直接写
        for (const r of requests) call.write(r)
        call.end()
      })
    },
    /** 服务端流 → 异步迭代器；调用方 break 时自动 cancel，释放服务端资源 */
    async *watchOrders(userId, { signal } = {}) {
      const call = client.WatchOrders({ userId })
      signal?.addEventListener('abort', () => call.cancel(), { once: true })
      try {
        for await (const event of call) yield event
      } catch (err) {
        if (err.code !== grpc.status.CANCELLED) throw err
      } finally {
        call.cancel()
      }
    },
    track: () => client.Track(),
    healthCheck: (service = '') =>
      new Promise((resolve, reject) => health.Check({ service }, { deadline: Date.now() + 1000 }, (err, res) => (err ? reject(err) : resolve(res.status)))),
    close() {
      client.close()
      health.close()
    },
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const api = createOrderClient(process.env.GRPC_ADDR ?? '127.0.0.1:50051')
  console.log('health:', await api.healthCheck())
  const order = await api.createOrder({ userId: 'u1', idempotencyKey: randomUUID(), items: [{ sku: 'BOOK', quantity: 2, priceCents: '4990' }] })
  console.log('created:', order)
  const ac = new AbortController()
  setTimeout(() => api.updateStatus(order.id, 'ORDER_STATUS_PAID'), 100)
  setTimeout(() => ac.abort(), 500)
  for await (const e of api.watchOrders('u1', { signal: ac.signal })) console.log('event:', e)
  try {
    await api.getOrder('missing')
  } catch (err) {
    console.log('error:', grpc.status[err.code], err.details)
  }
  api.close()
}
