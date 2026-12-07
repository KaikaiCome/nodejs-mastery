import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { grpc, packageDefinition } from './proto.js'
import { createOrderServer } from './server.js'
import { createOrderClient } from './client.js'
import { encodeCreateOrderRequest, decodeRaw, varint, zigzag } from './protobuf-wire.js'

const { status: Status } = grpc
const item = { sku: 'BOOK', quantity: 2, priceCents: '4990' }

async function start(opts) {
  const app = createOrderServer(opts)
  const port = await app.listen()
  return { app, target: `127.0.0.1:${port}` }
}

describe('Protobuf 线格式', () => {
  test('varint / zigzag', () => {
    assert.equal(varint(1).toString('hex'), '01')
    assert.equal(varint(300).toString('hex'), 'ac02')
    assert.equal(varint(-1).length, 10, '负数 int32 编码为 10 字节')
    assert.deepEqual([0, -1, 1, -2, 2].map((n) => Number(zigzag(n))), [0, 1, 2, 3, 4])
  })

  test('手写编码与 gRPC 序列化结果逐字节一致', () => {
    const req = { userId: 'u1', items: [item], idempotencyKey: 'k' }
    const method = packageDefinition['shop.order.v1.OrderService'].CreateOrder
    const official = method.requestSerialize(req)
    assert.deepEqual(encodeCreateOrderRequest(req), official)
    assert.deepEqual(decodeRaw(official).map((f) => f.field), [1, 2, 3])
  })

  test('序列化字节不稳定：显式设置的默认值可能被写出，但解码结果相同（不要对 protobuf 字节做哈希/签名）', () => {
    const method = packageDefinition['shop.order.v1.OrderService'].CreateOrder
    const req = { userId: 'u1', items: [{ sku: 'PEN', quantity: 1, priceCents: '0' }] }
    const official = method.requestSerialize(req)
    const mine = encodeCreateOrderRequest(req)
    assert.notEqual(official.length, mine.length, 'protobuf.js 写出了 price_cents=0，规范实现会省略')
    assert.deepEqual(method.requestDeserialize(mine), method.requestDeserialize(official))
  })
})

describe('订单服务', () => {
  let app
  let api
  let target
  const logs = []
  before(async () => {
    const s = await start({ log: (e) => logs.push(e) })
    app = s.app
    target = s.target
    api = createOrderClient(target)
  })
  after(async () => {
    api.close()
    await app.shutdown(500)
  })

  test('一元调用：创建与查询；int64 以字符串表示', async () => {
    const order = await api.createOrder({ userId: 'u1', items: [item], idempotencyKey: 'a' })
    assert.equal(order.totalCents, '9980')
    assert.equal(order.status, 'ORDER_STATUS_CREATED')
    assert.deepEqual(await api.getOrder(order.id), order)
  })

  test('幂等：相同幂等键重试返回同一订单', async () => {
    const a = await api.createOrder({ userId: 'u1', items: [item], idempotencyKey: 'same' })
    const b = await api.createOrder({ userId: 'u1', items: [item], idempotencyKey: 'same' })
    assert.equal(a.id, b.id)
  })

  test('错误码语义：NOT_FOUND / INVALID_ARGUMENT（带结构化 metadata）/ FAILED_PRECONDITION', async () => {
    await assert.rejects(api.getOrder('nope'), (e) => e.code === Status.NOT_FOUND)
    await assert.rejects(api.createOrder({ userId: 'u1', items: [] }), (e) => e.code === Status.INVALID_ARGUMENT && e.metadata.get('x-field')[0] === 'items')
    const o = await api.createOrder({ userId: 'u1', items: [item] })
    await api.updateStatus(o.id, 'ORDER_STATUS_CANCELLED')
    await assert.rejects(api.updateStatus(o.id, 'ORDER_STATUS_PAID'), (e) => e.code === Status.FAILED_PRECONDITION && e.metadata.get('x-current-status')[0] === 'ORDER_STATUS_CANCELLED')
  })

  test('鉴权拦截器：无 token → UNAUTHENTICATED；健康检查免鉴权', async () => {
    const bad = createOrderClient(target, { token: '' })
    await assert.rejects(bad.getOrder('x'), (e) => e.code === Status.UNAUTHENTICATED)
    assert.equal(await bad.healthCheck(), 'SERVING')
    bad.close()
    assert.ok(logs.some((l) => l.method === '/shop.order.v1.OrderService/GetOrder' && typeof l.ms === 'number'), '访问日志拦截器记录了方法与耗时')
  })

  test('客户端流：批量导入并返回汇总（部分失败）', async () => {
    const summary = await api.importOrders([
      { userId: 'u2', items: [item] },
      { userId: 'u2', items: [] },
      { userId: 'u2', items: [item] },
    ])
    assert.deepEqual([summary.created, summary.failed], [2, 1])
    assert.match(summary.errors[0], /items/)
  })

  test('服务端流：订阅用户订单事件；客户端退出后服务端清理监听器', async () => {
    const ac = new AbortController()
    const events = []
    const consuming = (async () => {
      for await (const e of api.watchOrders('u3', { signal: ac.signal })) {
        events.push(e)
        if (events.length === 2) break
      }
    })()
    while (app.stats.activeStreams === 0) await sleep(5)
    const o = await api.createOrder({ userId: 'u3', items: [item] })
    await api.createOrder({ userId: 'other', items: [item] })
    await api.updateStatus(o.id, 'ORDER_STATUS_PAID')
    await consuming
    assert.deepEqual(events.map((e) => e.status), ['ORDER_STATUS_CREATED', 'ORDER_STATUS_PAID'])
    for (let i = 0; i < 50 && app.stats.activeStreams > 0; i++) await sleep(10)
    assert.equal(app.stats.activeStreams, 0, '流结束后必须释放服务端资源')
  })

  test('双向流：动态订阅/退订，订阅时先推送当前快照', async () => {
    const o1 = await api.createOrder({ userId: 'u4', items: [item] })
    const o2 = await api.createOrder({ userId: 'u4', items: [item] })
    const call = api.track()
    const received = []
    call.on('data', (e) => received.push(`${e.orderId === o1.id ? 'o1' : 'o2'}:${e.status}`))
    call.write({ subscribe: o1.id })
    while (received.length < 1) await sleep(5)
    await api.updateStatus(o1.id, 'ORDER_STATUS_PAID')
    call.write({ unsubscribe: o1.id })
    call.write({ subscribe: o2.id })
    while (received.length < 3) await sleep(5)
    await api.updateStatus(o1.id, 'ORDER_STATUS_SHIPPED') // 已退订，不应收到
    await api.updateStatus(o2.id, 'ORDER_STATUS_CANCELLED')
    while (received.length < 4) await sleep(5)
    call.end()
    await once(call, 'end')
    assert.deepEqual(received, ['o1:ORDER_STATUS_CREATED', 'o1:ORDER_STATUS_PAID', 'o2:ORDER_STATUS_CREATED', 'o2:ORDER_STATUS_CANCELLED'])
  })
})

describe('截止时间、取消与重试', () => {
  test('超过截止时间 → DEADLINE_EXCEEDED，服务端收到 cancelled 并停止工作', async () => {
    const { app, target } = await start({ faults: { getOrderLatencyMs: 300 } })
    const api = createOrderClient(target)
    const t0 = Date.now()
    await assert.rejects(api.getOrder('x', { timeoutMs: 50 }), (e) => e.code === Status.DEADLINE_EXCEEDED)
    assert.ok(Date.now() - t0 < 250)
    for (let i = 0; i < 50 && app.stats.cancelled === 0; i++) await sleep(10)
    assert.equal(app.stats.cancelled, 1)
    api.close()
    await app.shutdown(500)
  })

  test('服务配置中的 retryPolicy：UNAVAILABLE 自动重试，调用方无感知', async () => {
    const { app, target } = await start({ faults: { getOrderUnavailableTimes: 2 } })
    const api = createOrderClient(target)
    await assert.rejects(api.getOrder('missing', { timeoutMs: 2000 }), (e) => e.code === Status.NOT_FOUND)
    assert.equal(app.stats.attempts, 3, '两次 UNAVAILABLE 被透明重试，第三次到达业务逻辑')
    api.close()
    await app.shutdown(500)
  })

  test('优雅关闭：健康状态先变为 NOT_SERVING', async () => {
    const { app, target } = await start()
    const api = createOrderClient(target)
    assert.equal(await api.healthCheck('shop.order.v1.OrderService'), 'SERVING')
    app.setHealth('NOT_SERVING')
    assert.equal(await api.healthCheck(), 'NOT_SERVING')
    api.close()
    await app.shutdown(500)
  })
})
