# WebSocket 精通：从 RFC 6455 到生产级服务

WebSocket 给了浏览器一条**全双工、低开销、有消息边界**的 TCP 通道。代价是：你离开了 HTTP 的舒适区，鉴权、限流、重试、超时、负载均衡、可观测性，**全都要自己重新设计**。

本章先手写一个符合 RFC 6455 的服务端（不依赖 `ws`），把协议吃透；再在它之上构建一个生产级聊天服务；最后讨论扩展与运维。

> 本章代码：[`lib/ws.js`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime/lib/ws.js)（协议实现）、[`chat.js`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime/chat.js)（聊天服务）、[`public/chat.html`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime/public/chat.html)（带断线续传的客户端）、[`realtime.test.js`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime/realtime.test.js)（17 个测试，包括用原始 TCP 发送非法帧）。
> 对应实验：`npm run lab -- ws-frame`。

::: warning 生产环境请用成熟库
手写实现是为了理解协议。生产环境使用 [`ws`](https://github.com/websockets/ws)（Node 生态的事实标准）或 [`uWebSockets.js`](https://github.com/uNetworking/uWebSockets.js)（C++ 实现，单机百万连接级别）。Node 22 起内置了 **WebSocket 客户端**（全局 `WebSocket`，基于 undici），但没有内置服务端。
:::

## 1. 握手：一次 HTTP 升级

```http
GET /ws/chat?ticket=abc HTTP/1.1
Host: example.com
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==
Sec-WebSocket-Version: 13
Sec-WebSocket-Protocol: chat.v2, chat.v1
Origin: https://example.com
Cookie: sid=...

HTTP/1.1 101 Switching Protocols
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=
Sec-WebSocket-Protocol: chat.v2
```

- `Sec-WebSocket-Accept = base64(sha1(Key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))`。它**不是安全机制**，只用来证明服务端确实理解 WebSocket 协议，防止普通 HTTP 服务器被误当成 WebSocket 端点（以及防止缓存代理返回旧的响应）。
- 版本不是 13 时应返回 `426 Upgrade Required` 并附带 `Sec-WebSocket-Version: 13`。
- `Sec-WebSocket-Protocol` 是**子协议协商**，用于协议版本化（`chat.v1` / `chat.v2`）。服务端必须从客户端提供的列表中选一个，或者不返回该头；返回客户端没提供的值，浏览器会直接断开。

### Node 中的升级处理：noServer 模式

Node 的 `http.Server` 遇到 `Upgrade` 请求时**不会**触发 `request` 事件，而是触发 `upgrade` 事件，并交给你一个**原始 TCP socket**。这是做鉴权、路由、限流的唯一时机，此时还可以返回普通 HTTP 错误码：

```js
server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url, 'http://localhost')
  if (pathname === '/ws/chat') return chat.handleUpgrade(req, socket, head)
  if (pathname === '/ws/signal') return signaling.handleUpgrade(req, socket, head)
  rejectUpgrade(socket, 404, 'Not Found')
})
```

两个容易忽略的细节：

1. **`head` 参数**：客户端可能把首帧数据和握手请求放在同一个 TCP 包里发出，Node 的 HTTP 解析器读到的多余字节就放在 `head` 里。忘了处理它就会**丢掉第一条消息**。所以 `handleUpgrade` 的最后一步是 `ws.feed(head)`。
2. **没有 `upgrade` 监听器时**，Node 会直接销毁 socket。监听了却不处理（忘记 `rejectUpgrade`），这个 socket 会一直挂着，形成泄漏。

`ws` 库对应的写法是 `new WebSocketServer({ noServer: true })` + `wss.handleUpgrade()`。**生产中推荐总是用 noServer 模式**：一个 HTTP 端口挂多个 WebSocket 端点，并在升级前完成鉴权。

## 2. 帧格式

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-------+-+-------------+-------------------------------+
|F|R|R|R| opcode|M| Payload len |    Extended payload length    |
|I|S|S|S|  (4)  |A|     (7)     |             (16/64)           |
|N|V|V|V|       |S|             |   (if payload len==126/127)   |
| |1|2|3|       |K|             |                               |
+-+-+-+-+-------+-+-------------+ - - - - - - - - - - - - - - - +
|     Extended payload length continued, if payload len == 127  |
+ - - - - - - - - - - - - - - - +-------------------------------+
|                               |Masking-key, if MASK set to 1  |
+-------------------------------+-------------------------------+
| Masking-key (continued)       |          Payload Data         |
+-------------------------------- - - - - - - - - - - - - - - - +
```

| 字段 | 含义 |
| --- | --- |
| FIN | 是否为消息的最后一帧 |
| RSV1~3 | 扩展使用（`permessage-deflate` 用 RSV1 标记压缩）；未协商扩展时必须为 0 |
| opcode | `0x0` 续帧、`0x1` 文本、`0x2` 二进制、`0x8` 关闭、`0x9` ping、`0xA` pong |
| MASK | 客户端 → 服务端**必须**掩码，服务端 → 客户端**不得**掩码 |
| Payload len | `0~125` 直接表示；`126` 后跟 16 位长度；`127` 后跟 64 位长度（大端） |

帧开销：服务端发送的小消息只有 **2 字节**头，客户端发送的是 6 字节（多了 4 字节掩码 key）。相比每次 HTTP 请求数百字节的头部，这就是 WebSocket 在高频小消息场景下的优势。

### 为什么客户端必须掩码？

不是为了加密（掩码 key 就在帧里明文传输）。目的是防御**针对透明代理的缓存投毒**：如果客户端可以发送任意字节，恶意页面就能构造看起来像 HTTP 请求的数据，让不理解 WebSocket 的中间代理误以为是一次新的 HTTP 请求并缓存“响应”。随机掩码使攻击者无法控制线上的实际字节（RFC 6455 §10.3）。

### 增量解析：半包、粘包与防御

TCP 是字节流，一次 `data` 事件可能是半个帧头、一帧或多帧。`FrameParser` 维护一个 chunk 列表和“当前帧头”状态：

```js
#next() {
  if (!this.#frame) {
    if (this.#size < 2) return null
    const [b0, b1] = this.#peek(2)
    const fin = (b0 & 0x80) !== 0
    const opcode = b0 & 0x0f
    const masked = (b1 & 0x80) !== 0
    const len7 = b1 & 0x7f
    if (b0 & 0x70) throw new ProtocolError(1002, 'RSV bits set without negotiated extension')
    if (!VALID_OPCODES.has(opcode)) throw new ProtocolError(1002, `unknown opcode ${opcode}`)
    if (this.requireMask && !masked) throw new ProtocolError(1002, 'client frames must be masked')
    if (opcode >= 0x8 && (!fin || len7 > 125)) throw new ProtocolError(1002, 'invalid control frame')
    // ...读取扩展长度
    // 在读取 payload 之前就拒绝：否则攻击者声明 2^63 字节即可让服务端一直缓冲
    if (len > this.maxPayload) throw new ProtocolError(1009, 'frame exceeds maxPayload')
    this.#frame = { fin, opcode, len, key }
  }
  // 等待 payload 到齐 → 解掩码 → 返回帧
}
```

防御性要点（每一条都对应真实的 DoS 手法）：

1. **只凭帧头就拒绝超大帧**。不要等 payload 到齐再检查大小。
2. **分片消息的总大小也要限制**：每个续帧都不超过 `maxPayload`，但 1 万个续帧拼起来呢？`WebSocketConnection` 在拼接时累计 `#fragmentsSize`。
3. **避免 O(n²) 拷贝**：大帧被拆成成千上万个小 chunk 时，每来一个 chunk 就 `Buffer.concat` 一次是平方级开销。实现里只在真正消费时拷贝一次。
4. **文本帧必须是合法 UTF-8**，否则用 1007 关闭。使用 `new TextDecoder('utf-8', { fatal: true })`。注意：分片的文本消息要在**拼接完成后**再校验，单个分片可能在多字节字符中间被切开。
5. **控制帧可以穿插在分片消息中间**（例如一个大文件传输过程中的 ping），实现必须支持。

## 3. 关闭握手与关闭码

正常关闭是一个**双向握手**：A 发送 Close 帧 → B 回复 Close 帧 → **服务端**关闭 TCP。RFC 建议由服务端先关 TCP，让 `TIME_WAIT` 状态留在客户端，服务端不会因大量 `TIME_WAIT` 耗尽端口。

```text
client                       server
  │ ── Close(1000) ─────────▶ │
  │ ◀──────── Close(1000) ─── │
  │ ◀─────────────── FIN ──── │  服务端关闭 TCP
```

对端不回复怎么办？`close()` 会启动一个计时器（`closeTimeoutMs`），超时后直接 `destroy()` socket。**任何依赖对端配合的操作都必须有超时**。

| 关闭码 | 含义 | 使用场景 |
| --- | --- | --- |
| 1000 | 正常关闭 | 用户退出 |
| 1001 | Going Away | **服务端重启/下线**、页面跳转；客户端应立即重连（到其他实例） |
| 1002 | 协议错误 | 非法帧 |
| 1003 | 不支持的数据类型 | 只接受文本却收到二进制 |
| 1005 | 未提供关闭码 | **仅本地报告用，不得在线上发送** |
| 1006 | 异常断开 | **仅本地报告用**：TCP 直接断了，没有关闭握手 |
| 1007 | 数据不一致 | 文本帧不是合法 UTF-8 |
| 1008 | 违反策略 | 鉴权失效、**限流**、违反业务规则 |
| 1009 | 消息过大 | 超过 `maxPayload` |
| 1011 | 服务端内部错误 | 未预期的异常 |
| 1012 / 1013 | 服务重启 / 稍后重试 | 过载时让客户端退避 |
| 4000~4999 | **应用自定义** | 例如 4001 = token 过期，客户端刷新 token 后重连；4003 = 被踢下线，**不要**重连 |

::: tip 用关闭码驱动客户端重连策略
客户端根据关闭码决定行为：1000 / 4003 不重连；1001 / 1012 立即重连；1013 / 1008 长时间退避；1006 指数退避重连；4001 先刷新凭证再重连。这是一个容易被忽视但非常实用的设计。
:::

## 4. 心跳：发现半开连接

TCP 不会告诉你对端消失了。拔网线、手机进电梯、NAT 表项超时（很多运营商 NAT 和云负载均衡只保持空闲连接 60~350 秒）之后，你的服务端仍然以为连接是好的，这叫**半开连接**。它占用内存和文件描述符，往它发送的消息全部石沉大海。

`WebSocketServer` 的做法是标准的“标记-清扫”：

```js
#sweep() {
  for (const ws of this.clients) {
    if (!ws.isAlive) { ws.terminate(); continue } // 上一轮的 ping 没收到 pong
    ws.isAlive = false
    ws.ping()
  }
}
// 收到 pong 时：ws.isAlive = true
```

- 心跳间隔要**小于链路上最短的空闲超时**（Nginx `proxy_read_timeout` 默认 60s，AWS ALB 默认 60s），一般取 20~30 秒。
- 浏览器的 `WebSocket` API **无法发送 ping 帧**，但会自动回复服务端的 ping。所以协议层心跳只能由服务端发起。客户端如果也要检测死连接（例如及时显示“连接已断开”），需要应用层心跳：客户端定时发 `{"type":"ping"}`，N 秒内没收到任何消息就主动重连。
- TCP keepalive（`socket.setKeepAlive(true, 60_000)`）可以作为补充，但默认间隔是 2 小时，而且部分中间设备不转发 keepalive 探测，不能替代应用层心跳。

### 安全细节：自动 pong 也可能是 DoS 向量

协议要求收到 ping 立即回复 pong。如果攻击者疯狂发送 ping 却**从不读取数据**（TCP 接收窗口满了），服务端的 pong 会在写缓冲里无限堆积。`ws` 库在 2025 年修复了这个问题（[GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)）。本例的防御：

```js
case OPCODE.PING:
  if (this.bufferedAmount > this.maxPayload) return this.terminate()
  this.#socket.write(encodeFrame(OPCODE.PONG, payload))
```

[`examples/realtime-socketio/package.json`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime-socketio/package.json) 用 `overrides` 把 Socket.IO 间接依赖的 `ws` 升级到修复版本。这也是**依赖安全治理**的标准做法：传递依赖有漏洞而上游还没发版时，用 `overrides`（npm）/ `resolutions`（yarn）/ `pnpm.overrides` 强制版本。

## 5. 背压：`bufferedAmount` 是你最重要的指标

`ws.send()` 立即返回，数据先进入 Node 的写缓冲，再写入内核的 socket 发送缓冲，最后经网络发给客户端。客户端读得慢时，`bufferedAmount`（= `socket.writableLength`）会不断增长。

```text
应用 send() ─▶ [Node 写缓冲：bufferedAmount] ─▶ [内核 SO_SNDBUF] ─▶ 网络 ─▶ [客户端 SO_RCVBUF] ─▶ 客户端应用
```

- **点对点大数据**（文件传输、导出）：`send()` 返回 `false` 时等待 `drain` 事件。
- **广播**：不能等，否则一个慢客户端拖慢全房间。策略是**丢弃或断开慢消费者**：

```js
function deliver(ws, wire) {
  if (ws.bufferedAmount > slowConsumerBytes) {
    // 继续写只会让进程内存无限增长。断开它，客户端重连后用 since 补齐
    stats.evicted++
    ws.terminate()
    return
  }
  ws.send(wire)
}
```

- 对于**可合并的状态**（股价、光标位置、在线人数），更好的做法是**合并（conflation）**：只保留每个 key 的最新值，客户端缓冲空闲时再发送。行情系统都是这样做的。

浏览器端同样有 `ws.bufferedAmount`。上传大文件时要检查它，否则会把整个文件读进内存。

## 6. 鉴权与安全

### 浏览器无法设置 Authorization 头

`new WebSocket(url, protocols)` 没有设置请求头的参数。常见方案：

| 方案 | 优点 | 缺点 |
| --- | --- | --- |
| Cookie | 浏览器自动携带 | **必须校验 Origin**（见下文 CSWSH）；跨域场景受 SameSite 限制 |
| URL 带长期 token | 简单 | token 进入访问日志、代理日志、浏览器历史 ❌ |
| **一次性短期票据** ✅ | 长期凭证不出现在 URL 中；可重放窗口极小 | 多一次 HTTP 请求 |
| 连接后第一条消息发 token | 不进 URL | 连接已建立，未鉴权连接也占资源；需要设置鉴权超时 |
| 把 token 塞进 `Sec-WebSocket-Protocol` | 能放进头里 | 滥用语义；服务端必须回显该值，容易出错 |

本例使用**一次性票据**：

```js
// 1. 客户端用正常的 HTTP 鉴权（Authorization 头 / Cookie）换票据
POST /api/ticket  →  { ticket: "Xy9...", expiresIn: 30 }
// 2. 用票据建立连接
new WebSocket(`wss://host/ws/chat?ticket=${ticket}`)
```

```js
redeem(ticket) {
  const entry = ticket && this.#tickets.get(ticket)
  if (!entry) return null
  this.#tickets.delete(ticket) // 单次使用：防重放
  return entry.exp >= this.now() ? entry.user : null
}
```

多实例部署时票据要放在 Redis 里（`SET ticket user EX 30`，兑换时用 `GETDEL` 保证原子性）。

### 跨站 WebSocket 劫持（CSWSH）

**WebSocket 不受同源策略约束。** 恶意网站 `evil.com` 的脚本可以执行 `new WebSocket('wss://bank.com/ws')`，浏览器会**带上 bank.com 的 Cookie**。如果服务端只靠 Cookie 鉴权，攻击者就拿到了一条以受害者身份运行的全双工连接。这就是 WebSocket 版本的 CSRF，而且更严重，因为攻击者还能**读取**响应。

防御：在升级时校验 `Origin` 头（浏览器发起的请求一定带它，且页面脚本无法伪造）：

```js
const origin = req.headers.origin
if (origin && allowedOrigins && !allowedOrigins.includes(origin)) return rejectUpgrade(socket, 403, 'Forbidden origin')
```

非浏览器客户端（App、服务端）可以伪造 `Origin`，但它们本来就拿不到受害者的 Cookie，所以不构成 CSWSH。Cookie 再加上 `SameSite=Lax/Strict` 作为纵深防御。

### 其他安全要点

- **连接期间 token 过期**：在连接上记录过期时间，到期前要求客户端发送新 token（续期消息），或到期时用 4001 关闭让客户端重新获取票据。权限被撤销时，主动断开该用户的所有连接（需要按用户索引连接）。
- **输入校验与限流**：每个连接一个令牌桶；连续超限用 1008 关闭。限制每用户连接数（本例超过 5 个返回 429）、每连接加入的房间数、消息大小。
- **JSON 解析**：`JSON.parse` 一个 1MB 的字符串会阻塞事件循环几毫秒。`maxPayload` 要按业务需求收紧（聊天 16KB 足够），不要用默认的 100MB（`ws` 的默认值）。
- 永远用 `wss://`（TLS）。除了安全，还因为**很多企业代理会拦截或破坏未加密的 Upgrade 请求**，加密后代理只能看到 CONNECT 隧道。

## 7. 应用层协议设计

WebSocket 只给你“消息”，不给你“语义”。你必须设计消息信封。本例的协议：

```jsonc
// 客户端 → 服务端
{ "type": "join", "room": "lobby", "since": 42 }           // since：断线续传的游标
{ "type": "say",  "room": "lobby", "text": "hi", "clientMsgId": "c-7f3a" }
{ "type": "leave", "room": "lobby" }

// 服务端 → 客户端
{ "type": "welcome", "user": "alice" }
{ "type": "joined", "room": "lobby", "lastSeq": 57, "truncated": false }
{ "type": "message", "room": "lobby", "seq": 43, "from": "bob", "text": "...", "replay": true }
{ "type": "ack", "clientMsgId": "c-7f3a", "seq": 58, "duplicate": false }
{ "type": "error", "code": "RATE_LIMITED", "ref": "c-7f3a" }
```

设计原则：

1. **每条消息都有 `type`**，未知类型返回错误而不是静默忽略。
2. **请求-响应关联**：客户端生成 `clientMsgId`，服务端的 `ack` / `error` 回传它（`ref`），客户端据此 resolve 对应的 Promise。这就是 Socket.IO ack 的原理。
3. **服务端生成的权威序号 `seq`**：房间内单调递增，用于排序、去重和续传。
4. **错误码是机器可读的枚举**，而不是人类可读的句子。
5. **版本化**：通过子协议（`chat.v2`）或首条消息协商版本；字段只增不改。
6. **二进制协议**：高频场景（游戏、行情）可用 Protobuf / MessagePack / FlatBuffers 减少体积和解析开销。先用 JSON，测量后再优化。

### 消息可靠性：seq + ack + replay + 幂等

这是 IM 系统的核心，也是面试的高频题。WebSocket 跑在 TCP 上，那为什么还会丢消息？因为 **TCP 的可靠性只在一条连接内有效**。连接断开时，内核缓冲区里、网络中、应用写缓冲里的数据都会丢失，而且发送方**无法知道**对方收到了多少。

**下行（服务端 → 客户端）不丢**：

```text
1. 每个房间的消息有单调递增的 seq（由共享存储分配）
2. 客户端记录每个房间已收到的最大 seq
3. 重连后 join 时带上 since=lastSeq，服务端补发 seq > since 的消息
4. 历史不够（truncated=true）→ 客户端拉取全量快照
5. 客户端按 seq 去重（补发与实时推送可能重叠）
```

注意 `join` 处理中的顺序：

```js
// 先加入房间再读历史：两者之间到达的新消息可能重复，客户端按 seq 去重即可；反过来则可能丢消息
const { messages, truncated, lastSeq } = store.since(msg.room, msg.since)
```

**上行（客户端 → 服务端）不丢不重**：

```text
1. 客户端为每条消息生成 clientMsgId，放入“待确认”队列
2. 收到 ack → 移出队列；超时或断线 → 重连后重发队列中的所有消息
3. 服务端按 (user, clientMsgId) 去重：重复的请求只回 ack，不再广播
```

```js
const { message, duplicate } = store.append(msg.room, { from: user, text: msg.text, clientMsgId: ref })
if (!duplicate) bus.publish('chat', message)
return send(ws, { type: 'ack', clientMsgId: ref, seq: message.seq, duplicate })
```

**至少一次投递 + 幂等 = 效果上的恰好一次。** 这是分布式系统中实现“exactly-once”的唯一实用方式。

## 8. 客户端：重连策略

[`public/chat.html`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime/public/chat.html) 中的 `ChatClient` 演示了生产级客户端的必要组成：

```js
// 指数退避 + 全抖动（Full Jitter）
scheduleReconnect(reason) {
  const delay = Math.random() * Math.min(30_000, 500 * 2 ** this.attempt++)
  setTimeout(() => this.connect(), delay)
}
```

为什么必须加**随机抖动**？服务端重启时，10 万个客户端在同一时刻断开。没有抖动的话，它们会在 0.5s、1s、2s、4s……**同步地**一起重连，每一波都是一次 DDoS，这叫**惊群 / 重连风暴**。全抖动把重连均匀摊开在整个窗口里。（参见 AWS 架构博客《Exponential Backoff And Jitter》。）

其他要点：

- 重连成功（收到 `welcome`）后再重置退避计数器，而不是 TCP 连接建立后就重置。否则服务端一接受连接就崩溃时，客户端会以最快速度重试。
- 浏览器从后台恢复、网络切换（`online` 事件）时立即重连，不必等完退避时间。
- 页面不可见时可以主动断开，节省服务端连接（视业务而定）。
- 每次重连都要**重新获取票据**（票据是一次性的）。

## 9. permessage-deflate：压缩的代价

`permessage-deflate` 扩展可以把 JSON 消息压缩 60~90%，但：

- **内存**：每个连接维护 zlib 上下文（默认滑动窗口 32KB 加上内部状态，每个连接可达数百 KB）。10 万连接就是几十 GB。可以设置 `serverNoContextTakeover` / `clientNoContextTakeover` 和较小的 `windowBits`，但压缩率会下降。
- **CPU**：压缩是同步的 CPU 工作。`ws` 用 zlib 线程池并限制并发（`concurrencyLimit`），否则会出现内存碎片问题。
- **安全**：要限制**解压后**的大小（zip bomb）；对同时包含秘密和攻击者可控数据的消息压缩，存在 CRIME/BREACH 式的侧信道风险。
- **广播时每个连接都要压缩一次**（有上下文时无法共享压缩结果）。

建议：默认关闭；只对大消息开启（`ws` 的 `threshold` 选项，例如 > 1KB 才压缩），并且压测内存。很多大规模系统宁可在应用层把消息编码为二进制，也不开 deflate。

## 10. 扩展：从单机到集群

### 单机容量

- 每个空闲连接：`ws` 约 10~50KB 内存（取决于缓冲区和是否开启压缩），`uWebSockets.js` 可低至数 KB。
- 限制通常依次出现在：**文件描述符**（`ulimit -n`，默认 1024！）→ **内存** → **广播时的 CPU** → 内核参数（`net.core.somaxconn`、`net.ipv4.ip_local_port_range`、conntrack 表大小）。
- 一个进程只能使用一个 CPU 核心。多核要么用多进程（cluster / PM2 / 多个容器），要么把 JSON 序列化等工作放到 worker threads。

### 多实例广播

用户 A 在实例 1，用户 B 在实例 2，A 发的消息如何到达 B？**发布订阅总线**：

```text
            ┌── Node 1（本地房间索引：lobby → {ws1, ws2}）
            │      ▲ subscribe('chat')
publish ──▶ Bus ───┤
(Redis/NATS)│      ▼
            └── Node 2（本地房间索引：lobby → {ws9}）
```

本例的 `MemoryBus` 接口就是为替换成 Redis 设计的：

```js
// 每个实例只给本地连接投递
const unsubscribe = bus.subscribe('chat', (message) => {
  const members = localRooms.get(message.room)
  if (!members) return
  const wire = JSON.stringify({ type: 'message', ...message }) // 每条广播只序列化一次
  for (const ws of members) deliver(ws, wire)
})
```

进阶优化：

- **按房间订阅频道**（`chat:{room}`），实例只订阅本地有成员的房间，避免所有实例收到所有消息。Redis 7 的 **Sharded Pub/Sub**（`SSUBSCRIBE`）可以在 Redis Cluster 中水平扩展。
- **超大房间**（直播间 100 万人）：消息先在网关层按房间汇聚，批量合并后再下发；对弹幕这类消息做采样和限流，而不是全量广播。
- **一致性哈希路由**：同一房间的用户路由到同一组实例上，减少跨实例流量（代价是热点房间的负载不均）。
- **存储与 seq**：`MemoryRoomStore` 在多实例下必须换成共享存储，例如用 Redis `INCR room:{id}:seq` 分配 seq、Redis Streams 或数据库存储历史。

### 负载均衡

- L4（TCP）负载均衡天然支持 WebSocket；L7（Nginx、ALB）需要正确转发 `Upgrade` 头（Nginx 配置见[生产实践](./production)）。
- **长连接不会重新均衡**：扩容后新实例没有流量，老实例依然很满。解法：给连接设置最大寿命（例如 1~2 小时后服务端用 1001 关闭，客户端带抖动重连），或在扩容时主动迁移部分连接。
- 负载均衡算法用 **least connections**，而不是 round robin。

## 11. 优雅关闭

```js
server.shutdown = (timeoutMs = 5000) => new Promise((resolve) => {
  server.close(() => resolve())   // 1. 停止接受新连接
  chat.close()                    // 2. 给所有 WebSocket 发送 1001 Going Away
  orders.close()                  //    结束所有 SSE 响应
  server.closeIdleConnections()
  setTimeout(() => { server.closeAllConnections(); resolve() }, timeoutMs).unref() // 3. 超时强制
})
```

在 Kubernetes 中，完整的顺序是：`preStop` 钩子 sleep 几秒（等待 Endpoint 从负载均衡中移除）→ 收到 SIGTERM → 用 1001 关闭连接 → 客户端带抖动重连到其他 Pod。`terminationGracePeriodSeconds` 要大于上面的总时长。**滚动发布时要控制节奏**（`maxUnavailable`），否则每批 Pod 重启都会引发一次重连风暴。

## 12. 测试

[`realtime.test.js`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime/realtime.test.js) 的测试策略值得借鉴：

- **协议一致性**：用 `net.connect` 手写原始字节，发送未掩码帧、超大帧声明、非法 UTF-8，断言服务端返回正确的关闭码。
- **端到端**：使用 Node 内置的 `WebSocket` 客户端（undici），无需额外依赖。
- **可靠性**：断开后重连并带 `since`，断言补发；同一 `clientMsgId` 发送两次，断言只广播一次。
- **资源**：断开后断言房间索引、每用户连接计数被清理（防止泄漏）。
- **避免竞态**：在创建连接的那一刻就注册 `once(ws, 'close')`，而不是在需要时再注册，否则事件可能已经错过。

测试之外，还需要**压测**（见[生产实践](./production)）：用 k6 / Artillery 建立 N 万连接，测内存曲线、广播延迟分布和重连风暴恢复时间。

## 练习

1. 给 `WebSocketConnection` 实现 `permessage-deflate`（RSV1 + `zlib.inflateRawSync` 加尾部 `0x00 0x00 0xff 0xff`），并限制解压后大小。
2. 实现 token 续期：连接时记录过期时间，到期前 60 秒服务端发送 `{type:"reauth"}`，客户端回复新 token；到期未续则 4001 关闭。
3. 用 Redis Pub/Sub 实现 `RedisBus`（接口与 `MemoryBus` 相同），启动两个实例，验证跨实例聊天。
4. 实现“行情合并”：服务端每 100ms 只给每个连接发送每个股票代码的最新价；慢客户端自动降频。
5. 给 `ChatClient` 增加“离线消息队列持久化”：未确认的消息存入 IndexedDB，页面刷新后重发。

## 面试题

1. WebSocket 握手过程是怎样的？`Sec-WebSocket-Accept` 的作用是什么？为什么客户端帧要掩码？
2. TCP 是可靠的，为什么基于 WebSocket 的 IM 还会丢消息？如何保证消息不丢不重？
3. 如何在浏览器 WebSocket 连接上做鉴权？什么是 CSWSH，如何防御？
4. 为什么需要应用层心跳？间隔如何确定？
5. 10 万个用户同时在线，服务端重启后会发生什么？如何设计重连策略？
6. 广播消息时一个客户端网络很慢，会对服务端造成什么影响？如何处理？
7. WebSocket 服务如何水平扩展？扩容后新节点没有流量怎么办？
8. 开启 `permessage-deflate` 有什么代价？
