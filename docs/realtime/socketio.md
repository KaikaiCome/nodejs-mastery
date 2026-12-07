# Socket.IO 精通：协议、架构与水平扩展

Socket.IO **不是 WebSocket 的实现**，而是构建在 Engine.IO 传输层之上的**实时应用框架**。它提供事件、房间、命名空间、ack 确认、自动重连、传输降级、多实例广播和断线状态恢复。原生 `WebSocket` 客户端**无法**连接 Socket.IO 服务端，反之亦然。

理解这一点之后，选型就简单了：如果你需要的正好是这些功能，Socket.IO 能帮你节省几个月；如果你需要极致性能、自定义二进制协议，或者客户端不能引入 SDK，就用原生 WebSocket。

> 本章代码：[`examples/realtime-socketio/server.js`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime-socketio/server.js)、[`chat.test.js`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime-socketio/chat.test.js)、[`index.html`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime-socketio/index.html)。
> 运行：`npm ci --prefix examples/realtime-socketio && npm run test:socketio`。

## 1. 两层协议

```text
┌──────────────────────────────────────────────────────────┐
│ Socket.IO 协议（v5）：命名空间、事件、ack、二进制附件          │
├──────────────────────────────────────────────────────────┤
│ Engine.IO 协议（v4）：握手、心跳、传输升级、数据包            │
├──────────────┬──────────────────┬────────────────────────┤
│ HTTP 长轮询   │ WebSocket        │ WebTransport（可选）     │
└──────────────┴──────────────────┴────────────────────────┘
```

### Engine.IO：连接与传输

1. 客户端先用 **HTTP 长轮询** `GET /socket.io/?EIO=4&transport=polling` 握手，服务端返回：

   ```json
   0{"sid":"lv_VI97HAXpY6yYWAAAC","upgrades":["websocket"],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}
   ```

2. 然后尝试**升级**到 WebSocket（`/socket.io/?EIO=4&transport=websocket&sid=...`），通过 `2probe` / `3probe` 探测成功后切换。
3. 现代客户端可以配置 `transports: ['websocket']`，跳过长轮询直接连接（本例的测试就是这样做的）。

Engine.IO 的数据包类型是**单个数字前缀**：

| 类型 | 含义 |
| --- | --- |
| `0` open | 握手 |
| `1` close | 关闭 |
| `2` ping / `3` pong | 心跳。**v4 起由服务端发 ping，客户端回 pong** |
| `4` message | 承载 Socket.IO 数据包 |
| `5` upgrade / `6` noop | 传输升级 |

心跳参数：服务端每 `pingInterval`（25s）发一个 ping；如果 `pingInterval + pingTimeout` 内没收到 pong，就认为连接已死。客户端同样会在这段时间内没收到 ping 时判定断线并重连。

### Socket.IO：事件与 ack

Socket.IO 数据包也是文本前缀格式，承载在 Engine.IO 的 `4` 类型内：

```text
40/chat,{"token":"..."}              CONNECT 到 /chat 命名空间（带 auth 数据）
42/chat,["message:send",{...}]       EVENT
42/chat,17["room:join","lobby"]      EVENT，带 ack id 17
43/chat,17[{"ok":true}]              ACK，回应 id 17
44/chat,{"message":"unauthorized"}   CONNECT_ERROR
451-["upload",{"_placeholder":true,"num":0}]  BINARY_EVENT，后面跟 1 个二进制附件
```

所以，线上一条完整的事件长这样：`42/chat,17["room:join","lobby"]`。

- 4 = Engine.IO message，2 = Socket.IO EVENT。
- `/chat` 是命名空间，17 是 ack id。

**ack 的本质**就是我们在 [WebSocket 章节](./websocket#_7-应用层协议设计)里手写的“请求 ID + 响应关联”，Socket.IO 把它内置进了协议。

::: tip 用浏览器 DevTools 观察
打开 Network → WS → Messages，你能看到上面这些原始数据包。这是排查 Socket.IO 问题最直接的方法。
:::

## 2. 核心概念

### 命名空间（Namespace）与房间（Room）

| | 命名空间 | 房间 |
| --- | --- | --- |
| 本质 | 逻辑上的独立“端点”，多个命名空间**复用同一条底层连接** | 服务端维护的 socket 分组 |
| 客户端可见 | ✅ 客户端连接 `io('/chat')` | ❌ 客户端无法直接加入，只能请求服务端 `socket.join()` |
| 用途 | 按业务/权限隔离：`/chat`、`/admin`，各自有中间件 | 广播目标：聊天室、用户的所有设备、某个订单的关注者 |

本例的 **“每用户一个房间”** 是最重要的模式：

```js
if (!socket.recovered) socket.join(`user:${userId}`)
// 给某个用户的所有设备（手机、电脑、多个标签页）推送，跨实例也成立
chat.to(`user:${to}`).to(`user:${userId}`).emit('dm', { from: userId, to, text })
```

### 广播的几种写法

| 写法 | 发给谁 |
| --- | --- |
| `socket.emit(ev)` | 只发给当前连接 |
| `socket.to(room).emit(ev)` | 房间内**除当前连接以外**的所有人 |
| `chat.to(room).emit(ev)` / `io.of('/chat').to(room)` | 房间内**所有人**（包括发送者） |
| `chat.to(a).to(b).emit(ev)` | 房间 a 和 b 的**并集**（自动去重） |
| `chat.to(room).except(other).emit(ev)` | 差集 |
| `socket.broadcast.emit(ev)` | 命名空间内除自己以外的所有人 |
| `chat.local.emit(ev)` | **只发给本实例**的连接（不经过 adapter） |
| `socket.volatile.emit(ev)` | 底层没准备好就丢弃 |
| `chat.timeout(ms).emitWithAck(ev)` | 广播并**收集所有客户端的 ack**（返回数组） |

一个常见的坑：聊天消息用 `socket.to(room)` 广播，结果**发送者的其他设备**收不到自己发的消息。本例用 `chat.to(room)`。

### ack 与超时

```js
// 服务端
socket.on('room:join', async (room, ack) => {
  if (typeof ack !== 'function') return // 客户端没要求 ack：直接忽略，避免抛错
  // ...
  ack({ ok: true, members })
})

// 客户端：总是设置超时，否则服务端不回应时 Promise 永远挂起
const res = await socket.timeout(2000).emitWithAck('room:join', 'lobby')
```

ack 是**一次性的请求-响应**，适合“需要确认结果”的操作（发消息、加房间）。不要用 ack 做长时间的操作，也不要依赖它保证可靠性：连接断开时，在途的 ack 会以超时错误告终。

## 3. 中间件：两种粒度

```js
// 1) 连接级（握手时执行一次）：鉴权
chat.use((socket, next) => {
  const user = verifyToken(socket.handshake.auth?.token)
  if (!user) {
    const err = new Error('unauthorized')
    err.data = { code: 'UNAUTHORIZED' } // 客户端在 connect_error 中拿到 err.data
    return next(err)
  }
  socket.data.user = user // socket.data 会被 fetchSockets() 跨实例返回
  next()
})

// 2) 事件级（每个入站事件都执行）：限流、校验、审计
socket.use(([event], next) => {
  if (!bucket.take()) return next(new Error('RATE_LIMITED'))
  next()
})
socket.on('error', (err) => socket.emit('app:error', { code: err.message }))
```

鉴权要点：

- token 放在 `auth` 选项里（`io(url, { auth: { token } })`），它在 CONNECT 包中发送，**不会**进入 URL 和访问日志。
- `auth` 可以是函数：`auth: (cb) => cb({ token: getFreshToken() })`，每次重连时都会重新获取，解决了 token 过期后重连失败的问题。
- 中间件拒绝后客户端**不会自动重连**（`socket.active === false`），需要在 `connect_error` 中判断原因，刷新 token 后手动 `socket.connect()`。
- 设置 `cors.origin` 白名单，它同时负责 HTTP 长轮询的 CORS 和 WebSocket 的 Origin 校验（防 CSWSH）。还可以用 `allowRequest` 做更细的校验。

## 4. 连接状态恢复（Connection State Recovery）

Socket.IO 4.6 引入。短暂断线（例如切换网络）后重连时，服务端可以：

- 恢复**同一个 `socket.id`**；
- 恢复**房间成员关系**和 `socket.data`；
- **补发断线期间错过的房间广播**。

```js
new Server(httpServer, {
  connectionStateRecovery: { maxDisconnectionDuration: 2 * 60 * 1000, skipMiddlewares: true },
})

chat.on('connection', (socket) => {
  if (socket.recovered) {
    // 状态已恢复：房间、data 都在，错过的事件已补发
  } else {
    socket.join(`user:${userId}`) // 新会话：正常初始化
  }
})
```

原理：服务端给每个广播包附加一个**偏移量（offset）**，客户端记住最后收到的 offset，重连时在握手中带上 `pid`（私有会话 ID）和 `offset`。服务端从会话缓存中找到该会话，补发 offset 之后的包。

**它不是可靠投递的替代品**，原因如下：

1. 默认的内存 adapter 把会话和包存在**单个实例的内存**里，实例重启后全部丢失；多实例时需要支持该特性的 adapter（Redis Streams adapter、MongoDB adapter、Postgres adapter），普通的 Redis Pub/Sub adapter 不支持。
2. 只补发**房间广播**，不补发 `socket.emit()` 发给单个连接的消息。
3. 超过 `maxDisconnectionDuration` 就失效。
4. 客户端必须**至少收到过一次带 offset 的广播**才能恢复（本例的测试专门处理了这一点）。

对于业务上不能丢的数据（聊天消息、订单状态），仍然需要[WebSocket 章节](./websocket#消息可靠性-seq-ack-replay-幂等)中的 seq + 补发机制，把 recovery 当作减少全量拉取的**优化**。

## 5. 水平扩展：Adapter 与粘性会话

### Adapter：跨实例广播

`chat.to(room).emit()` 只会投递给**本实例**中的 socket，其他实例的 socket 需要 adapter 来转发：

```text
Node A: chat.to('lobby').emit('message', m)
   │  1. 投递给本地 lobby 成员
   │  2. adapter.broadcast → 发布到 Redis
   ▼
Redis Pub/Sub 频道 socket.io#/chat#
   │
   ▼
Node B / Node C：收到后投递给各自本地的 lobby 成员
```

| Adapter | 机制 | 特点 |
| --- | --- | --- |
| `@socket.io/redis-adapter` | Redis Pub/Sub | 最常用；支持 Redis 7 **sharded pub/sub**（`subscriptionMode: 'dynamic'`，按房间分频道），避免所有实例收到所有消息 |
| `@socket.io/redis-streams-adapter` | Redis Streams | **支持连接状态恢复**；Redis 短暂断开不丢包 |
| `@socket.io/postgres-adapter` | `LISTEN/NOTIFY` | 不想引入 Redis 时 |
| `@socket.io/cluster-adapter` | 进程间 IPC | 单机多进程（Node cluster） |
| Emitter（`@socket.io/redis-emitter`） | 直接写 Redis | **从非 Socket.IO 进程**（队列消费者、cron 任务）向客户端推送 |

```js
import { createAdapter } from '@socket.io/redis-adapter'
const pub = createClient({ url })
const sub = pub.duplicate()
await Promise.all([pub.connect(), sub.connect()])
createChatServer({ adapter: createAdapter(pub, sub) })
```

跨实例的**请求-响应**操作代价很高：`fetchSockets()`、`serverSideEmit` 带 ack、`timeout().emitWithAck()` 都需要等待**所有实例**响应。不要把它们放在高频路径上。本例在加入房间时调用 `fetchSockets` 获取成员列表，只是为了演示；大规模场景应该把在线状态存在 Redis 的 Set / Hash 中。

### 粘性会话（Sticky Session）

**如果启用了 HTTP 长轮询，必须配置粘性会话。** 长轮询的每个请求都是独立的 HTTP 请求，如果被负载均衡到不同实例，后者不认识这个 `sid`，会返回 `400 Session ID unknown`。

| 场景 | 方案 |
| --- | --- |
| Nginx | `ip_hash` 或 `hash $remote_addr consistent`（NAT 后的用户会集中到同一台） |
| 云负载均衡 | 基于 Cookie 的会话保持 |
| Node cluster | `@socket.io/sticky` |
| **只用 WebSocket** | `transports: ['websocket']` → 一条连接只会落在一个实例，**不需要**粘性会话 |

现代浏览器的 WebSocket 支持已经非常普遍，越来越多团队直接关闭长轮询来简化部署。代价是：在会破坏 WebSocket 的企业代理后面，客户端将无法连接。

## 6. 性能与调优

- **`maxHttpBufferSize`**：单条消息的最大字节数，默认 1MB。按业务收紧（本例 64KB），防止大消息攻击。
- **序列化**：默认使用 JSON，二进制数据会作为附件单独发送。换成 `socket.io-msgpack-parser` 可以减小体积，但客户端和服务端都要换，且调试变难。
- **`perMessageDeflate`**：默认关闭，原因见 [WebSocket 章节](./websocket#_9-permessage-deflate-压缩的代价)。
- **底层 WebSocket 实现**：可以用 `wsEngine: require('eiows').Server` 或通过 `io.attachApp(uWSApp)` 接入 uWebSockets.js，以降低内存占用并提高吞吐。
- **广播的成本**：`io.to(room).emit()` 对每个包只编码一次，然后写入每个 socket。但如果你对每个 socket 单独 `socket.emit()` 不同的内容，就是 N 次编码，这是常见的性能陷阱。
- 用 `@socket.io/admin-ui` 查看在线连接、房间和事件流量。

## 7. TypeScript：类型安全的事件

Socket.IO 支持为事件定义类型，使客户端和服务端共享同一份契约：

```ts
interface ServerToClientEvents {
  message: (m: { id: number; room: string; from: string; text: string; ts: number }) => void
  presence: (p: { room: string; user: string; online: boolean }) => void
}
interface ClientToServerEvents {
  'room:join': (room: string, ack: (res: { ok: true; members: string[] } | { ok: false; code: string }) => void) => void
  'message:send': (p: { room: string; text: string; clientMsgId: string }, ack: (res: { ok: boolean; id?: number }) => void) => void
}
interface SocketData { user: { id: string } }

const io = new Server<ClientToServerEvents, ServerToClientEvents, {}, SocketData>(httpServer)
const socket: Socket<ServerToClientEvents, ClientToServerEvents> = io('/chat')
```

注意：类型只在编译期生效。**服务端仍然要做运行时校验**（本例对每个 payload 做了类型检查，生产中用 zod / TypeBox），因为客户端可以发送任何内容。

## 8. 实战代码导读

[`server.js`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime-socketio/server.js) 覆盖了一个生产级聊天服务的主要关注点，每一条都有对应的测试：

| 关注点 | 实现 |
| --- | --- |
| 鉴权 | `chat.use()`，失败时 `err.data.code`；客户端在 `connect_error` 中处理 |
| 多端同步 | `user:<id>` 房间；`dm` 同时发给对方和自己的所有设备 |
| 在线状态 | 加入/离开时广播 `presence`；在 `disconnecting` 中读取 `socket.rooms`（到 `disconnect` 时已被清空） |
| 发送消息 | 校验 → 幂等（`user:clientMsgId`）→ `chat.to(room).emit` → ack 返回服务端 ID |
| 限流 | `socket.use()` 令牌桶，超限时通过 `error` 事件回传 `app:error` |
| 可丢弃事件 | `typing` 使用 `volatile` |
| 服务端主动请求 | `pingUser()`：`timeout().emitWithAck()` 等待用户所有设备回应 |
| 断线恢复 | `connectionStateRecovery` + `socket.recovered` 分支 |
| 关闭 | `io.close()` 断开所有客户端并关闭 HTTP 服务 |

在线状态还有一个小问题，留作练习：用户的一台设备断开时，`disconnecting` 会广播 `online: false`，但他的另一台设备可能仍在线。正确做法是**按用户维护连接计数**（多实例时放在 Redis 里），计数归零时才广播离线，并加一个短暂的延迟，避免刷新页面时出现“离线→上线”抖动。

## 9. Socket.IO 与原生 WebSocket 的对比

| 维度 | 原生 WebSocket（ws） | Socket.IO |
| --- | --- | --- |
| 客户端 | 浏览器原生 | 需要客户端库（约 15KB gzip） |
| 互通性 | 任何语言的标准 WebSocket 客户端 | 需要对应语言的 Socket.IO 客户端 |
| 降级 | 无 | 长轮询 |
| 重连 | 自己实现 | 内置（指数退避 + 抖动） |
| 房间 / 广播 / 多实例 | 自己实现 | 内置 + adapter |
| ack | 自己实现 | 内置 |
| 断线续传 | 自己实现 | 有限（connection state recovery） |
| 性能 / 内存 | 更好 | 有额外的协议开销 |
| 二进制协议 | 完全自主 | 受框架约束 |

## 练习

1. 修复多设备在线状态问题：按用户维护连接计数，归零 5 秒后仍为零才广播离线。
2. 接入 `@socket.io/redis-streams-adapter`，启动两个实例，验证跨实例广播与连接状态恢复。
3. 使用 `@socket.io/redis-emitter`，在一个独立的“订单服务”进程中向 `user:<id>` 房间推送订单状态。
4. 实现 token 刷新：`auth` 使用函数形式；在 `connect_error` 收到 `TOKEN_EXPIRED` 时刷新 token 后重连。
5. 把事件定义改成 TypeScript 接口，并用 zod 对每个入站事件做运行时校验。

## 面试题

1. Socket.IO 和 WebSocket 是什么关系？原生 WebSocket 客户端能连接 Socket.IO 服务端吗？
2. 为什么 Socket.IO 多实例部署需要粘性会话？在什么情况下可以不需要？
3. Redis adapter 的工作原理是什么？`fetchSockets()` 在多实例下有什么代价？
4. `socket.to(room).emit()` 与 `io.to(room).emit()` 的区别？
5. 连接状态恢复能保证消息不丢吗？它的限制是什么？
6. 如何从一个不运行 Socket.IO 的后台任务向在线用户推送消息？
