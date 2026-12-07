# gRPC 精通：HTTP/2、Protobuf 与服务间流式通信

gRPC 是服务间通信的事实标准：**强类型契约 + 代码生成 + HTTP/2 多路复用 + 四种流模式 + 截止时间传播 + 标准化的错误、重试、负载均衡和健康检查**。在 Node.js 中，它常见于 BFF 调用后端微服务、跨语言（Go / Java / Rust）系统集成，以及内部的实时数据流。

> 本章代码：[`examples/realtime-grpc`](https://github.com/KaikaiCome/nodejs-mastery/tree/main/examples/realtime-grpc)：[`order.proto`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime-grpc/proto/order.proto)、[`server.js`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime-grpc/server.js)、[`client.js`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime-grpc/client.js)、[`protobuf-wire.js`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime-grpc/protobuf-wire.js)（手写编码器）、[`grpc.test.js`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime-grpc/grpc.test.js)（13 个测试）。
> 运行：`npm ci --prefix examples/realtime-grpc && npm run test:grpc`。

## 1. 线上传输：gRPC 就是带约定的 HTTP/2

一次 gRPC 调用在 HTTP/2 上的样子：

```text
HEADERS (stream 1)
  :method = POST
  :scheme = http
  :path = /shop.order.v1.OrderService/GetOrder      ← /包名.服务名/方法名
  content-type = application/grpc+proto
  te = trailers                                      ← 必须，用于检测不支持 trailer 的代理
  grpc-timeout = 999m                                ← 截止时间（剩余时长）
  authorization = Bearer dev-token                   ← 自定义 metadata
  x-request-id = 8c1e...
DATA (stream 1)
  00 | 00 00 00 05 | 0a 03 41 42 43                  ← 长度前缀消息：1 字节压缩标志 + 4 字节长度 + protobuf

HEADERS (stream 1)                                   ← 响应头
  :status = 200
  content-type = application/grpc+proto
DATA (stream 1)
  00 | 00 00 00 2a | ...
HEADERS (stream 1, END_STREAM)                       ← Trailers：真正的结果在这里
  grpc-status = 0
  grpc-message =
```

关键点：

- **HTTP 状态码几乎总是 200**，调用结果放在 **trailer** 中的 `grpc-status`。这就是浏览器无法直接调用 gRPC 的原因：`fetch` API 读不到 trailer。（gRPC-Web 把 trailer 编码到了响应体里。）
- 每个 RPC 是一个 **HTTP/2 stream**，一个 TCP 连接可以同时承载成百上千个并发调用，没有 HTTP/1.1 的队头阻塞（但 TCP 层的队头阻塞依然存在）。
- 消息是**长度前缀**的，所以流式调用就是在同一个 stream 上连续发送多个 DATA。

### HTTP/2 中与 gRPC 密切相关的机制

| 机制 | 对 gRPC 的影响 |
| --- | --- |
| **多路复用** | 一个连接足够，不需要连接池。但这也导致了**负载均衡问题**（见第 7 节） |
| **流量控制**（WINDOW_UPDATE） | 每个 stream 和连接都有接收窗口。接收方处理慢时，发送方自动被阻塞，这就是 gRPC 流的**背压**来源 |
| **HPACK 头部压缩** | 重复的 metadata（如 authorization）只发送一次索引，大幅降低开销 |
| **SETTINGS_MAX_CONCURRENT_STREAMS** | 服务端限制单连接并发调用数（常见为 100）。超过后调用会**在客户端排队**，表现为莫名的延迟 |
| **PING** | 用于 keepalive，检测死连接 |
| **GOAWAY** | 优雅关闭：告诉客户端“不要在此连接上发起新调用了”，在途调用继续完成 |
| **RST_STREAM** | 取消单个调用（客户端 cancel、超过截止时间） |

## 2. Protobuf：契约与线格式

### 契约设计

```protobuf
syntax = "proto3";
package shop.order.v1;                 // 包名带版本：破坏性变更时发布 v2，与 v1 并存

enum OrderStatus {
  ORDER_STATUS_UNSPECIFIED = 0;        // 第一个值必须是 0，且表示“未设置”
  ORDER_STATUS_CREATED = 1;            // 枚举值加类型前缀：同一 package 内枚举值名称是全局的
  ...
}

message Order {
  string id = 1;
  int64 total_cents = 4;               // 金额用整数分，避免浮点误差
  OrderStatus status = 5;
  reserved 7;                          // 删除过的字段：保留编号和名称，防止被复用
  reserved "coupon_code";
  optional string note = 8;            // optional：可以区分“未设置”与“空字符串”
}

message TrackRequest {
  oneof action {                       // 互斥字段：同一时刻只有一个有值
    string subscribe = 1;
    string unsubscribe = 2;
  }
}
```

### 线格式：为什么兼容性规则是这样的

Protobuf 编码是一串 **`(tag, value)`** 对，`tag = (字段编号 << 3) | wire type`：

| wire type | 含义 | 用于 |
| --- | --- | --- |
| 0 | varint | int32、int64、uint、bool、enum |
| 1 | 64 位定长 | fixed64、double |
| 2 | 长度前缀 | string、bytes、嵌套 message、packed repeated |
| 5 | 32 位定长 | fixed32、float |

[`protobuf-wire.js`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime-grpc/protobuf-wire.js) 手写了编码器，测试会断言它与 `@grpc/proto-loader` 的输出**逐字节一致**：

```text
CreateOrderRequest { user_id: "u1", items: [{ sku: "BOOK", quantity: 2, price_cents: 4990 }], idempotency_key: "k-1" }

0a 02 75 31                     field 1 (user_id), wire 2, len 2, "u1"
12 0b                           field 2 (items), wire 2, len 11
   0a 04 42 4f 4f 4b            ├ field 1 (sku) "BOOK"
   10 02                        ├ field 2 (quantity) varint 2
   18 fe 26                     └ field 3 (price_cents) varint 4990
1a 03 6b 2d 31                  field 3 (idempotency_key) "k-1"

共 22 字节；同样内容的 JSON 是 96 字节
```

从线格式可以直接推出所有兼容性规则：

1. **线上只有字段编号，没有字段名** → 改名是兼容的（JSON 映射除外），**改编号是破坏性的**。
2. **解析器会跳过未知编号的字段** → 新增字段是兼容的，老客户端会忽略它。
3. **删除字段后编号不能复用** → 老客户端仍可能发送旧编号，新含义会造成数据错乱。所以要用 `reserved`。
4. **默认值不上线** → proto3 中 `0`、`""`、`false` 不会被编码，接收方无法区分“没设置”和“设置为 0”。需要区分时用 `optional` 或包装类型。
5. **兼容的类型变更**仅限同一 wire type 内的部分情况（例如 int32 ↔ int64 ↔ bool，但有截断风险）。`string` ↔ `bytes` 在合法 UTF-8 时兼容。其余一律视为破坏性变更。
6. **varint 对负数很不友好**：`int32 = -1` 要占 10 个字节。经常为负的字段用 `sint32`/`sint64`（zigzag 编码）。
7. **编号 1~15 的 tag 只占 1 个字节**，留给最常用的字段。

::: warning 不要对 protobuf 字节做哈希或签名
同一个消息可能有多种合法编码（字段顺序、是否写出默认值、packed 与非 packed）。测试 `序列化字节不稳定` 演示了这一点：protobuf.js 会写出显式设置的 `price_cents = 0`，而规范实现会省略它。需要签名时，先转换为规范形式，或对业务字段单独签名。
:::

### Node.js 中的两种使用方式

| 方式 | 工具 | 特点 |
| --- | --- | --- |
| **动态加载** | `@grpc/proto-loader` | 运行时解析 `.proto`，无需构建步骤；没有类型（本例使用） |
| **静态代码生成** | `buf generate` + `ts-proto` / `protobuf-es`（`@bufbuild/protobuf`） | 生成 TypeScript 类型与客户端；IDE 补全；构建时发现契约不一致 |

`proto-loader` 的选项决定 JS 中值的形态，**一定要理解**：

```js
protoLoader.loadSync(files, {
  keepCase: false, // user_id → userId
  longs: String,   // int64 → 字符串。JS number 只能精确表示 2^53，订单 ID、金额、时间戳用 int64 时会丢失精度
  enums: String,   // 枚举 → 名称字符串，而不是数字
  defaults: true,  // 未设置的字段填充默认值
  oneofs: true,    // 额外提供一个虚拟字段，表示 oneof 中哪个字段被设置了（本例的 req.action）
})
```

工程实践：用 **[Buf](https://buf.build/)** 管理 proto。`buf lint` 检查命名规范，`buf breaking --against '.git#branch=main'` 在 CI 中**自动检测破坏性变更**。这比人工评审可靠得多。

## 3. 四种调用模式

| 模式 | 定义 | 示例 | 场景 |
| --- | --- | --- | --- |
| 一元 | `rpc GetOrder(Req) returns (Order)` | 查询、创建订单 | 绝大多数接口 |
| 客户端流 | `rpc ImportOrders(stream Req) returns (Summary)` | 批量导入，结束时返回汇总 | 上传、批量写入、指标上报 |
| 服务端流 | `rpc WatchOrders(Req) returns (stream Event)` | 订阅用户的订单事件 | 推送、订阅、大结果集分批返回 |
| 双向流 | `rpc Track(stream Req) returns (stream Event)` | 在同一个流上动态订阅/退订 | 聊天、实时协作、交互式会话 |

### 服务端流：资源清理是第一要务

```js
WatchOrders(call) {
  const { userId } = call.request
  const listener = (e) => {
    if (e.userId === userId) call.write({ orderId: e.orderId, status: e.status, seq: e.seq })
  }
  events.on('event', listener)
  // 不清理监听器 = 每个断开的流都泄漏一个闭包，这是流式 RPC 最常见的内存泄漏
  onStreamEnd(call, () => events.off('event', listener))
}

function onStreamEnd(call, cleanup) {
  let done = false
  const finish = () => { if (!done) { done = true; cleanup() } }
  // 客户端取消、截止时间到期、连接断开、正常结束：任何一种都要清理
  for (const ev of ['cancelled', 'close', 'finish', 'error']) call.on(ev, finish)
}
```

测试 `客户端退出后服务端清理监听器` 断言：客户端 `break` 出 `for await` 之后，服务端的 `activeStreams` 计数会回到 0。

在客户端，把服务端流包装成 **async generator**，让调用方用 `for await` 消费，`break` 或 `AbortSignal` 时自动取消：

```js
async *watchOrders(userId, { signal } = {}) {
  const call = client.WatchOrders({ userId })
  signal?.addEventListener('abort', () => call.cancel(), { once: true })
  try {
    for await (const event of call) yield event
  } catch (err) {
    if (err.code !== grpc.status.CANCELLED) throw err
  } finally {
    call.cancel() // 调用方 break 时也会执行，通知服务端释放资源
  }
}
```

### 流的背压

gRPC 流的背压由 HTTP/2 流量控制提供。在 `@grpc/grpc-js` 中，`call.write()` 和 Node Stream 一样会返回 `false`，此时应等待 `drain`。服务端向慢客户端推送大量事件时，如果忽略返回值，消息会堆积在内存中。广播场景的策略与 [WebSocket](./websocket#_5-背压-bufferedamount-是你最重要的指标) 相同：丢弃、合并或断开。

### 长时间运行的流需要“快照 + 增量”

`Track` 在订阅时先推送一次当前状态，然后推送增量变化。这样客户端不需要先调用一次 `GetOrder`，也避免了“查询与订阅之间的变化丢失”的竞态。对于断线重连，事件带上 `seq`，重新订阅时传入 `since_seq`，和 SSE 的 `Last-Event-ID` 是同一个思路。

## 4. 截止时间与取消

**每个 gRPC 调用都必须设置截止时间（deadline）。** gRPC 默认没有超时，一个挂起的下游会让调用无限期占用资源。

```js
client.GetOrder(request, metadata, { deadline: Date.now() + 1000 }, callback)
```

- deadline 以 `grpc-timeout` 头（**剩余时长**，不是绝对时间，避免时钟偏差）传给服务端。
- 到期后客户端收到 `DEADLINE_EXCEEDED`，**服务端的 call 触发 `cancelled` 事件**。服务端必须监听它来停止工作：

```js
const timer = setTimeout(respond, faults.getOrderLatencyMs)
call.on('cancelled', () => {
  clearTimeout(timer) // 客户端已经放弃了，继续查询只是浪费资源
  stats.cancelled++
})
```

### 截止时间传播

在调用链 `BFF → 订单服务 → 库存服务` 中，下游的 deadline 应该是**上游剩余时间**减去一些余量，而不是一个固定值：

```js
// grpc-js 支持把父调用传入，自动传播截止时间和取消
client.CheckStock(req, { parent: call, propagate_flags: grpc.propagate.DEFAULTS }, cb)
// 或者手动：从 call.getDeadline() 计算剩余时间
```

这样当最外层用户放弃请求时，取消会沿着整条链路传播，所有服务立即停止工作。这正是 [BFF 稳定性](../bff/resilience)一章中“deadline 而非固定超时”的原则在 gRPC 中的落地。

## 5. 错误模型

gRPC 定义了 17 个标准状态码。**选对状态码很重要**，因为客户端的重试决策、监控告警和网关的 HTTP 映射都依赖它：

| 状态码 | 含义 | 客户端是否重试 | HTTP 映射 |
| --- | --- | --- | --- |
| `OK` (0) | 成功 | | 200 |
| `CANCELLED` (1) | 调用方取消 | 否 | 499 |
| `INVALID_ARGUMENT` (3) | 参数错误（与系统状态无关） | **否** | 400 |
| `DEADLINE_EXCEEDED` (4) | 超时（**操作可能已经执行了**） | 仅幂等操作 | 504 |
| `NOT_FOUND` (5) | 资源不存在 | 否 | 404 |
| `ALREADY_EXISTS` (6) | 已存在 | 否 | 409 |
| `PERMISSION_DENIED` (7) | 已认证但无权限 | 否 | 403 |
| `RESOURCE_EXHAUSTED` (8) | 限流、配额耗尽 | 退避后重试 | 429 |
| `FAILED_PRECONDITION` (9) | 系统状态不满足（如订单已发货不能取消） | **否**，需要先改变状态 | 400 |
| `ABORTED` (10) | 并发冲突（乐观锁失败） | 在更高层重试整个事务 | 409 |
| `UNIMPLEMENTED` (12) | 方法未实现 | 否 | 501 |
| `INTERNAL` (13) | 服务端 bug | 否 | 500 |
| `UNAVAILABLE` (14) | 暂时不可用（连接失败、过载、关闭中） | **是**（最典型的可重试错误） | 503 |
| `UNAUTHENTICATED` (16) | 未认证 | 刷新凭证后重试 | 401 |

`INVALID_ARGUMENT`、`FAILED_PRECONDITION` 与 `OUT_OF_RANGE` 的区别是面试常考点：**参数本身就不合法**用 `INVALID_ARGUMENT`；**参数合法但当前状态不允许**用 `FAILED_PRECONDITION`。

### 结构化错误详情

`details` 是给人看的字符串。给程序判断用的结构化信息，放在 trailer metadata 中：

```js
function rpcError(code, details, extra = {}) {
  const metadata = new grpc.Metadata()
  for (const [k, v] of Object.entries(extra)) metadata.set(k, String(v))
  return { code, details, metadata }
}
callback(rpcError(Status.INVALID_ARGUMENT, 'sku is required', { 'x-field': 'items' }))

// 客户端
catch (err) { err.code === grpc.status.INVALID_ARGUMENT; err.metadata.get('x-field') }
```

Google 的标准做法是 `grpc-status-details-bin` trailer，其中是序列化的 `google.rpc.Status`，携带 `BadRequest`、`ErrorInfo`、`RetryInfo` 等标准错误详情类型。跨语言系统推荐使用它。

## 6. 拦截器、metadata 与重试

### 客户端拦截器

```js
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
```

典型用途：注入凭证、请求 ID 和链路追踪上下文（OpenTelemetry 的 `@opentelemetry/instrumentation-grpc` 就是用拦截器实现的），记录客户端指标。

### 服务端拦截器（`@grpc/grpc-js` ≥ 1.10）

```js
export function authInterceptor(verifyToken) {
  return (methodDescriptor, call) =>
    new grpc.ServerInterceptingCall(call, {
      start(next) {
        next({
          onReceiveMetadata(metadata, mdNext) {
            metadata.remove('x-user-id') // 防伪造：客户端传来的身份头一律丢弃
            if (PUBLIC_METHODS.has(methodDescriptor.path)) return mdNext(metadata)
            const user = verify(metadata.get('authorization')[0])
            if (!user) return call.sendStatus({ code: Status.UNAUTHENTICATED, details: 'missing or invalid token' })
            metadata.set('x-user-id', user.id) // 下游 handler 只信任拦截器写入的值
            mdNext(metadata)
          },
        })
      },
    })
}
```

`metadata.remove('x-user-id')` 这一行是一个真实的安全教训：如果网关或拦截器通过请求头向下游传递身份，**一定要先清除客户端传来的同名头**，否则任何人都可以伪造身份。

### 重试：交给服务配置

```js
export const serviceConfig = {
  loadBalancingConfig: [{ round_robin: {} }],
  methodConfig: [{
    name: [{ service: 'shop.order.v1.OrderService', method: 'GetOrder' }],
    timeout: '2s',
    retryPolicy: {
      maxAttempts: 4,
      initialBackoff: '0.05s',
      maxBackoff: '1s',
      backoffMultiplier: 2,
      retryableStatusCodes: ['UNAVAILABLE'],
    },
  }],
  retryThrottling: { maxTokens: 10, tokenRatio: 0.1 }, // 重试预算：失败率高时自动停止重试
}
new OrderService(target, creds, { 'grpc.service_config': JSON.stringify(serviceConfig) })
```

测试 `retryPolicy：UNAVAILABLE 自动重试` 注入了两次 `UNAVAILABLE`，调用方完全无感知，服务端看到 3 次尝试。

- **只给幂等方法配置重试**。`CreateOrder` 没有配置，它依赖**幂等键**：客户端超时后用同一个 `idempotency_key` 重试，服务端返回同一个订单（见测试 `幂等`）。
- `retryThrottling` 是令牌桶式的**重试预算**：每次失败消耗 1 个令牌，每次成功补充 `tokenRatio` 个；令牌低于一半时停止重试。这能防止下游故障时重试把流量放大数倍（重试风暴）。
- 服务配置也可以通过 DNS TXT 记录或 xDS 由服务端下发，实现**集中治理**。
- **对冲（hedging）**：对尾延迟敏感的只读调用，可以在一段时间后并行发出第二个请求，取先返回的结果（`hedgingPolicy`）。代价是增加下游负载。

## 7. 负载均衡：gRPC 的头号运维陷阱

**问题**：gRPC 使用长连接，一个客户端与一个服务端实例只建立**一条** HTTP/2 连接，所有调用都在上面多路复用。如果你使用 Kubernetes 的普通 `Service`（ClusterIP，L4 负载均衡），负载均衡只发生在**建立连接时**：

```text
              ┌──▶ Pod A  ← 所有请求都在这里（连接在启动时建到了 A）
Client ── L4 ─┼──▶ Pod B  （空闲）
              └──▶ Pod C  （空闲，扩容出来的新 Pod 永远没有流量）
```

**解法**：

| 方案 | 做法 | 说明 |
| --- | --- | --- |
| **客户端负载均衡** | Headless Service（`clusterIP: None`）+ `dns:///order-svc:50051` + `round_robin` | 客户端解析出所有 Pod IP，分别建连并轮询。需要定期重新解析 DNS |
| **L7 代理** | Envoy、Linkerd、Istio、Nginx（`grpc_pass`） | 代理理解 HTTP/2，按**请求**而不是按连接做均衡。服务网格的主要卖点之一 |
| **xDS** | grpc-js 支持 xDS 协议，直接从控制平面获取端点和策略 | 无代理服务网格 |
| **连接最大寿命** | 服务端 `grpc.max_connection_age_ms` | 迫使客户端定期重建连接，从而重新分布。是对 L4 均衡的**补偿措施**，不能替代 L7 |

本例服务端的配置：

```js
new grpc.Server({
  'grpc.keepalive_time_ms': 60_000,          // 每 60s ping 一次客户端，发现死连接
  'grpc.keepalive_timeout_ms': 20_000,
  'grpc.max_connection_age_ms': 30 * 60_000, // 连接最长存活 30 分钟，之后发 GOAWAY
  'grpc.max_connection_age_grace_ms': 30_000,// GOAWAY 后给在途调用 30 秒完成
  'grpc.max_receive_message_length': 4 * 1024 * 1024,
})
```

### keepalive 的坑

客户端的 `grpc.keepalive_time_ms` **不能小于服务端允许的最小 ping 间隔**，否则服务端会发送 `GOAWAY(ENHANCE_YOUR_CALM, "too_many_pings")` 关闭连接，表现为调用随机失败。这个下限在 C-core 中是 `grpc.http2.min_ping_interval_without_data_ms`，在 Go 中是 `keepalive.EnforcementPolicy.MinTime`，默认都是 **5 分钟**。本例客户端设为 30 秒，对接 Go / Java 服务端时，必须让服务端相应放宽，例如 Go 的 `EnforcementPolicy{MinTime: 20 * time.Second, PermitWithoutStream: true}`。这是 gRPC 线上的经典故障，客户端和服务端的 keepalive 配置必须**一起评审**。

另外，云负载均衡和 NAT 网关通常会在 350 秒左右回收空闲连接。没有 keepalive 时，下一次调用会因为连接“看起来正常其实已死”而失败或超时。

## 8. 健康检查与优雅关闭

gRPC 有标准的健康检查协议 [`grpc.health.v1.Health`](https://github.com/grpc/grpc/blob/master/doc/health-checking.md)，Kubernetes 从 1.24 起默认启用原生 gRPC 探针（1.27 GA）：

```yaml
livenessProbe:
  grpc:
    port: 50051
readinessProbe:
  grpc:
    port: 50051
    service: shop.order.v1.OrderService
```

优雅关闭的顺序：

```js
async shutdown(timeoutMs = 5000) {
  this.setHealth('NOT_SERVING')   // 1. 健康检查返回 NOT_SERVING，负载均衡摘除流量；Watch 订阅者立即收到通知
  server.tryShutdown(cb)          // 2. 不再接受新调用，发送 GOAWAY，等待在途调用（包括流）结束
  setTimeout(() => server.forceShutdown(), timeoutMs) // 3. 超时强制关闭（长时间运行的流不会自己结束）
}
```

注意第 3 步：服务端流（如 `WatchOrders`）**永远不会自己结束**，`tryShutdown` 会一直等待。所以要么设置强制超时，要么在关闭时主动结束所有流（让客户端收到 `UNAVAILABLE` 后重连到其他实例）。

## 9. 浏览器与 gRPC：gRPC-Web 与 Connect

浏览器无法直接调用 gRPC（读不到 trailer，也不能控制 HTTP/2 帧）。可选方案：

| 方案 | 说明 |
| --- | --- |
| **gRPC-Web** | 需要代理（Envoy）转换；支持一元调用和服务端流，**不支持**客户端流和双向流 |
| **Connect**（`@connectrpc/connect`） | 同一个服务同时支持 gRPC、gRPC-Web 和 **Connect 协议**（普通的 HTTP POST + JSON/Protobuf，可以用 curl 调用）；在 Node 中可以直接挂到 Express / Fastify 上，无需代理 |
| **gRPC-Gateway / 转码** | 根据 proto 中的 `google.api.http` 注解生成 REST 网关 |
| **BFF** | 浏览器 ↔ BFF 使用 REST/GraphQL/SSE，BFF ↔ 微服务使用 gRPC（**最常见的架构**） |

在 BFF 架构中，一个常见模式是**把 gRPC 服务端流桥接为 SSE**：

```js
app.get('/sse/orders', async (req, res) => {
  const ac = new AbortController()
  res.on('close', () => ac.abort())
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  for await (const e of orderClient.watchOrders(req.user.id, { signal: ac.signal })) {
    res.write(formatEvent({ id: e.seq, event: 'order', data: e }))
  }
})
```

浏览器断开 → abort → gRPC cancel → 订单服务清理监听器，取消在整条链路上传播。

## 10. gRPC 与 REST / GraphQL 的选型

| | REST + JSON | GraphQL | gRPC |
| --- | --- | --- | --- |
| 契约 | OpenAPI（可选） | Schema（强制） | Proto（强制） |
| 性能 | 一般 | 一般 | 高（二进制、HTTP/2、连接复用） |
| 流式 | SSE / WebSocket 另行实现 | Subscription | 原生四种模式 |
| 浏览器 | ✅ | ✅ | 需要 gRPC-Web / Connect |
| 调试 | curl、浏览器 | GraphiQL | `grpcurl`、Postman、`buf curl` |
| 适合 | 公开 API、简单 CRUD | 前端聚合查询 | **内部服务间通信**、多语言系统 |

## 练习

1. 用 `grpcurl -plaintext -H 'authorization: Bearer dev-token' -d '{"id":"x"}' 127.0.0.1:50051 shop.order.v1.OrderService/GetOrder` 调用服务（需要先给服务端加上 [Reflection](https://www.npmjs.com/package/@grpc/reflection) 服务）。
2. 给 `WatchOrders` 增加 `since_seq` 字段，实现断线续传；在 `buf breaking` 下验证这是一个兼容的变更。
3. 实现截止时间传播：新增一个库存服务，订单服务在 `CreateOrder` 中调用它，并传入 `parent: call`。验证客户端取消后，库存服务也收到 `cancelled`。
4. 把错误详情改为标准的 `grpc-status-details-bin`（`google.rpc.BadRequest`）。
5. 部署 3 个服务端实例，分别使用 `pick_first` 和 `round_robin`（`dns:///` 解析到多个地址），观察请求分布。
6. 使用 Connect（`@connectrpc/connect-node`）重写服务，并用 curl 发送 JSON 调用。

## 面试题

1. gRPC 为什么基于 HTTP/2？HTTP 状态码为什么总是 200？浏览器为什么不能直接调用 gRPC？
2. Protobuf 的字段编号有什么作用？哪些 proto 变更是破坏性的？为什么删除字段要用 `reserved`？
3. 在 Kubernetes 中使用普通 Service 部署 gRPC 服务时，负载为什么不均衡？有哪些解决方案？
4. 什么是截止时间传播？为什么说“超时”不如“截止时间”？
5. `DEADLINE_EXCEEDED` 时，服务端的操作执行了吗？客户端能否安全重试？
6. `INVALID_ARGUMENT` 和 `FAILED_PRECONDITION` 有什么区别？
7. 服务端流式调用中，客户端断开后服务端需要做什么？如何发现泄漏？
8. gRPC 的 keepalive 配置不当会导致什么问题？
