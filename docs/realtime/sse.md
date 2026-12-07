# SSE：Server-Sent Events 精通

SSE 是被严重低估的技术。它只是一个**永不结束的 HTTP 响应**，却自带事件 ID、断线自动重连与续传。它能穿透几乎所有代理和防火墙，还复用了 HTTP 的鉴权、压缩协商、网关、日志和可观测性。大模型（OpenAI、Anthropic 等）的流式 API 都选择了 SSE。

> 本章代码：[`examples/realtime/lib/sse.js`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime/lib/sse.js)（SseHub、formatEvent、parseSse）、[`examples/realtime/server.js`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime/server.js)（订单推送、LLM 流式输出）、[`public/sse.html`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime/public/sse.html)（EventSource 与 fetch 两种客户端）。
> 对应实验：`npm run lab -- sse-parser`。

## 1. 协议：一页纸就能讲完

服务端返回 `Content-Type: text/event-stream`，然后持续写入 UTF-8 文本。文本按**空行**分隔为事件，每行是 `字段: 值`：

```text
HTTP/1.1 200 OK
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache, no-transform
X-Accel-Buffering: no

: connected                       ← 冒号开头是注释，常用作心跳
retry: 3000                       ← 告诉浏览器断线后 3 秒重连

id: 41
event: order.status               ← 事件类型，前端用 addEventListener('order.status') 接收
data: {"orderId":"A1","status":"PAID"}
                                  ← 空行 = 派发事件
id: 42
data: 第一行                      ← 多个 data 行用 \n 拼接
data: 第二行

```

只有 4 个字段：

| 字段 | 语义 | 细节 |
| --- | --- | --- |
| `data` | 事件数据 | 可出现多次，以 `\n` 连接；没有 `data` 的事件块**不会派发** |
| `event` | 事件类型 | 默认 `message`；只有 `message` 类型会触发 `onmessage` |
| `id` | 事件 ID | 设置 `lastEventId`，**一直生效直到被覆盖**；包含 NUL 则忽略；空值表示重置 |
| `retry` | 重连间隔（ms） | 只接受纯数字 |

解析规则的魔鬼细节（实验 `sse-parser` 会逐条考察）：

- 行结束符可以是 `\r\n`、`\n`、`\r`，可以混用，`\r\n` 可能被拆进两个 TCP 包；
- 冒号后**只去掉一个**空格：`data:  x` 的值是 `" x"`；
- 只有流开头的 BOM 会被去掉；
- 多字节 UTF-8 字符可能被切开，需要流式解码（`TextDecoder` 的 `stream: true`）。

### 序列化的安全问题：事件注入

如果把用户输入直接拼进 `event:` 或 `id:` 行：

```js
res.write(`event: ${userInput}\ndata: ...\n\n`) // userInput = "x\ndata: {\"admin\":true}\n\nevent: y"
```

攻击者就能伪造任意事件。`formatEvent` 的做法：`id` / `event` 含 CR/LF 直接抛错，`data` 按行拆分成多个 `data:` 行（多行 JSON 也安全）。

```js
export function formatEvent({ id, event, data, retry, comment } = {}) {
  let out = ''
  if (comment !== undefined) out += `: ${String(comment).replace(/[\r\n]+/g, ' ')}\n`
  for (const [name, value] of [['id', id], ['event', event]]) {
    if (value === undefined) continue
    const s = String(value)
    if (/[\r\n]/.test(s)) throw new TypeError(`${name} must not contain newlines`)
    out += `${name}: ${s}\n`
  }
  if (retry !== undefined) out += `retry: ${Math.max(0, Math.floor(retry))}\n`
  if (data !== undefined) {
    const text = typeof data === 'string' ? data : JSON.stringify(data)
    for (const line of text.split(/\r\n|\r|\n/)) out += `data: ${line}\n`
  }
  return out + '\n'
}
```

## 2. 断线续传：SSE 最有价值的特性

浏览器 `EventSource` 断线后会**自动重连**，并在请求头里带上 `Last-Event-ID: <最后收到的 id>`。服务端据此补发缺失的事件，就实现了**至少一次（at-least-once）**的投递语义，前端一行代码都不用写。

```text
client                         server
  │  GET /sse/orders             │
  │ ───────────────────────────▶ │
  │ ◀─ id:41 ─ id:42 ─ id:43 ─── │
  │        ✂ 网络中断             │  publish 44, 45
  │  （retry 毫秒后自动重连）      │
  │  GET /sse/orders             │
  │  Last-Event-ID: 43           │
  │ ───────────────────────────▶ │
  │ ◀─ id:44 ─ id:45 ─ (实时) ── │  从历史中补发 > 43 的事件
```

`SseHub` 的实现要点：

```js
publish(event, data) {
  const id = ++this.#seq
  // 序列化一次，广播给 N 个客户端时复用同一个字符串
  const entry = { id, event, data, wire: formatEvent({ id, event, data }) }
  this.#history.push(entry)
  if (this.#history.length > this.historySize) this.#history.shift()
  for (const client of this.#clients) if (client.filter(entry)) this.#write(client, entry.wire)
  return id
}
```

```js
// subscribe() 中：补发
const from = Number(lastEventId ?? req.headers['last-event-id'])
if (Number.isInteger(from) && from >= 0 && from < this.#seq) {
  const oldest = this.#history[0]?.id ?? this.#seq + 1
  if (from + 1 < oldest) {
    // 断开太久，缺失的事件已被淘汰：告诉客户端放弃增量，重新拉取全量状态
    res.write(formatEvent({ id: this.#seq, event: 'reset', data: { reason: 'history-truncated' } }))
  } else {
    for (const e of this.#history) if (e.id > from && filter(e)) res.write(e.wire)
  }
}
```

资深视角下要追问的几个问题：

1. **历史淘汰了怎么办？** 一定要有“补不齐”的信号（这里的 `reset` 事件），客户端收到后走**全量快照 + 之后的增量**。这是所有“增量同步”系统的通用模式，Kubernetes 的 `watch` 返回 `410 Gone` 就是同一个思路。
2. **进程重启后 seq 从 0 开始怎么办？** 客户端带着 `Last-Event-ID: 9000` 回来，新进程的 seq 才到 3，会被误判为“没有遗漏”。解法：id 带上纪元（`<bootId>-<seq>`），纪元不匹配就 `reset`；或者把事件写入持久化存储（Redis Streams 的 ID 天然单调且跨重启）。
3. **多实例下怎么办？** 每个实例的 seq 独立，客户端重连到另一个实例时 id 毫无意义。事件 ID 必须由**共享的事件源**生成（Redis Streams `XADD` 的 ID、Kafka offset、数据库自增 ID）。
4. **过滤后的补发**：每个客户端只关心自己的订单，`filter` 在补发和实时推送时都要应用，否则会泄露其他用户的数据。

::: warning EventSource 首次连接无法带 Last-Event-ID
`EventSource` 只在**自动重连**时带 `Last-Event-ID` 头。页面刷新后的首次连接，需要你把上次的 id 存进 `localStorage` 并放到查询参数里（本例支持 `?lastEventId=`）。
:::

## 3. 代理与缓冲：SSE 线上最常见的“不实时”问题

症状：本地好好的，部署后事件要攒很久才一起到，或者干脆不到。原因几乎总是**某一层在缓冲响应**。

| 层 | 问题 | 解法 |
| --- | --- | --- |
| Node 自身 | 用了压缩中间件（`compression`）会缓冲到一定大小再刷新 | SSE 路由跳过压缩，或每次写后调用 `res.flush()` |
| Nginx | `proxy_buffering on` 是默认值 | 响应头 `X-Accel-Buffering: no`，或在 location 中 `proxy_buffering off` |
| Nginx | `proxy_read_timeout` 默认 60s，无数据即断开 | 心跳间隔 < 超时；或调大超时 |
| CDN / 企业代理 | 缓冲、压缩、改写响应 | `Cache-Control: no-cache, no-transform`；SSE 走不经过 CDN 缓存的域名 |
| 负载均衡器 | ALB 默认空闲超时 60s | 心跳 15~30s |
| HTTP/1.1 | `Connection: close` 或被代理降级 | 确认链路上每一跳都是长连接 |

对应的 Nginx 配置：

```nginx
location /sse/ {
    proxy_pass http://app;
    proxy_http_version 1.1;
    proxy_set_header Connection "";     # 清掉 hop-by-hop 头，保持上游长连接
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 1h;
    chunked_transfer_encoding on;
}
```

心跳是用注释行实现的：`: ping\n\n`。它有三个作用：防止中间设备因空闲断开；让服务端**写入失败**时及时发现死连接（TCP 本身不会告诉你对端已经消失）；让客户端可以实现“N 秒没收到任何数据就主动重连”的看门狗。

## 4. 连接数限制：HTTP/1.1 的 6 连接上限

浏览器对同一个域名在 HTTP/1.1 下最多维持 **6 个**并发连接。一个 SSE 连接永久占用一个名额，用户开 6 个标签页之后，**第 7 个标签页的所有 HTTP 请求都会挂起**（包括普通 API 请求）。

解法：

1. **HTTP/2**（最推荐）：所有请求在一个 TCP 连接上多路复用，默认并发流上限通常为 100。注意是**浏览器到第一跳**（CDN / Nginx）走 HTTP/2 即可，Node 后面仍可以是 HTTP/1.1。
2. 在标签页之间共享一条连接：`SharedWorker`，或用 `BroadcastChannel` + Web Locks 选出一个“主标签页”持有连接、转发事件。
3. SSE 使用独立子域名（治标）。

## 5. 背压与慢消费者

`res.write()` 永远不会阻塞。客户端读得慢（弱网、手机后台）时数据会堆在 Node 的写缓冲里，**每个慢连接都可能吃掉无限内存**。对于广播场景，正确的策略不是“等待 drain”（那会拖慢所有其他客户端），而是**丢弃慢消费者**，让它重连后通过 `Last-Event-ID` 自愈：

```js
#write(client, text) {
  const { res } = client
  if (res.writableLength > this.maxBufferedBytes) {
    this.#clients.delete(client)
    this.stats.evicted++
    res.destroy() // 客户端重连并带上 Last-Event-ID，从历史中补齐
    return
  }
  res.write(text)
}
```

对于**一对一**的流（例如 LLM 输出），则应该真正地**等待 drain**，把背压传导到生产者：

```js
if (!res.write(formatEvent({ id: ++i, event: 'token', data: { token } }))) {
  await once(res, 'drain', { signal: ac.signal })
}
```

::: tip 两种背压策略
- **广播（一对多）**：不能让一个慢客户端拖慢所有人 → 丢弃 / 合并 / 断开慢消费者。
- **点对点（一对一）**：生产者可以等 → 等 `drain`，把速度降到消费者的水平。
:::

## 6. 实战：大模型式流式输出

这是 SSE 今天最主要的用途。与普通 SSE 推送相比有两个区别：**用 POST**（prompt 可能很长），**响应是有限的**（生成完毕即结束）。

```js
'POST /api/completions': async (req, res) => {
  const { prompt } = await readJson(req)
  const ac = new AbortController()
  // 用户点“停止生成”或关闭页面 → 连接关闭 → 立刻停止调用下游模型，节省 GPU 和费用
  res.on('close', () => { if (!res.writableFinished) ac.abort() })
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' })
  try {
    let i = 0
    for await (const token of generate(ANSWER, tokenDelayMs, ac.signal)) {
      if (!res.write(formatEvent({ id: ++i, event: 'token', data: { token } }))) {
        await once(res, 'drain', { signal: ac.signal })
      }
    }
    res.end(formatEvent({ event: 'done', data: { tokens: i } }))
  } catch (err) {
    if (err.name !== 'AbortError') throw err
  }
}
```

要点：

- **取消必须传导到下游**：把 `ac.signal` 传给调用模型的 `fetch(url, { signal })`，否则用户关了页面，你还在为生成的 token 付费。
- 要监听 `res` 的 `close` 而不是 `req` 的：`req` 的 `close` 在请求体读完后就会触发。
- 已经开始写响应后再出错，HTTP 状态码已经发出去了（200），只能通过一个 `event: error` 事件告诉客户端，然后结束流。
- 在 BFF 中转发上游模型的 SSE 时，不要先 `await res.text()` 再返回，应当把上游 `response.body` **流式地**解析、过滤、再写给客户端。

### 浏览器端：为什么不用 EventSource

`EventSource` 只能 GET、不能自定义请求头（无法带 `Authorization: Bearer`）、拿不到错误响应体，也无法主动控制重连。因此 LLM 场景普遍用 `fetch` + 流式解析：

```js
const ac = new AbortController()
stopButton.onclick = () => ac.abort()
const res = await fetch('/api/completions', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  body: JSON.stringify({ prompt }),
  signal: ac.signal,
})
if (!res.ok) throw new Error(await res.text()) // 能拿到错误详情
for await (const e of parseSse(res.body)) {
  if (e.event === 'token') output.textContent += JSON.parse(e.data).token
}
```

`parseSse` 是一个 async generator，背压是自然的：消费方的 `for await` 没有处理完，就不会去读下一块数据，TCP 接收窗口会被填满，服务端的 `write()` 会返回 `false`。

## 7. 多实例与扩展

单实例的 `SseHub` 把事件和历史都放在内存里。水平扩展时：

```text
             ┌──────── Node A（SSE 连接 1..5 万）
publish ──▶ Redis ─────┼──────── Node B（SSE 连接 5..10 万）
            Streams    └──────── Node C ...
```

- **Redis Pub/Sub**：最简单，但 fire-and-forget，订阅者断开期间的消息会丢，只能做实时扇出，补发要另外存。
- **Redis Streams**：`XADD` 生成单调 ID，可直接作为 SSE `id`。每个 Node 实例 `XREAD BLOCK` 拉取新事件后扇出，客户端重连时用 `XRANGE stream (lastId +` 补发。`MAXLEN ~ 10000` 控制历史长度。
- **Kafka / NATS JetStream**：吞吐与持久化更强，适合事件量大、需要长时间回放的场景。

扇出的关键优化：**每条事件只序列化一次**，所有客户端共享同一个字符串/Buffer；按主题维护订阅者索引（`Map<topic, Set<client>>`），而不是对每个客户端跑 `filter`。

单机容量粗估：一个空闲 SSE 连接大约占 10~30KB 内存（socket、HTTP 解析器、响应对象和缓冲区），8GB 内存可以支撑数十万连接。瓶颈通常是**广播时的 CPU**（N 个 `write` 系统调用）和**文件描述符上限**（`ulimit -n`）。

## 8. 安全清单

- 鉴权：SSE 是普通 GET 请求，可以用 Cookie（同源时自动携带），**但要防 CSRF 式的跨站读取**：配置严格的 CORS（`EventSource` 的 `withCredentials`），并校验 `Origin`。
- 不要把长期 token 放在 URL 上（会进入访问日志和浏览器历史），需要时用一次性短期票据。
- 连接级授权要在**每条事件推送时**也生效：用户权限被撤销后，长连接仍会继续收到数据。可以把订阅与权限版本绑定，变更时主动断开。
- 每用户 / 每 IP 限制连接数，防止耗尽文件描述符。

## 练习

1. 给 `SseHub` 加上 `<bootId>-<seq>` 格式的事件 ID，进程重启后客户端带着旧 ID 重连时收到 `reset`。写测试验证。
2. 用 Redis Streams 替换内存历史（可用 `ioredis`）：`publish` → `XADD`，补发 → `XRANGE`，多个 Node 实例共享。
3. 实现标签页间共享连接：用 `BroadcastChannel` 广播事件，`navigator.locks.request('sse-leader', ...)` 选主。
4. 在 BFF 中代理一个上游 SSE 接口：上游断开时向客户端发 `event: error`；客户端断开时 abort 上游请求。

## 面试题

1. SSE 与 WebSocket 的本质区别是什么？什么场景下你会坚持用 SSE？
2. 为什么部署到 Nginx 后 SSE“不实时”了？列出至少三个可能的原因。
3. `Last-Event-ID` 在多实例、进程重启、历史淘汰三种情况下分别会出什么问题？如何设计事件 ID？
4. 广播场景下慢客户端会导致什么问题？为什么不能简单地 `await drain`？
5. LLM 流式接口中，用户点击“停止生成”后，你的服务端如何保证不再为后续 token 付费？
