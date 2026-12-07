# 实验：sse-parser（SSE 事件序列化与增量解析）

## 目标

实现 Server-Sent Events 的两端：服务端的事件序列化 `formatEvent`，以及严格遵循 HTML 规范的增量解析器 `SseParser`（就是浏览器 `EventSource` 内部做的事情）。

## 背景

`EventSource` 有三个硬伤：只能 GET、不能自定义请求头（没法带 `Authorization`）、不能读取错误响应体。所以 LLM 流式输出、需要鉴权的推送等场景，前端普遍改用 `fetch()` + 自己解析 `response.body`。手写解析器很容易出错：

- 一个 `data:` 行、甚至一个 UTF-8 汉字或 emoji，都可能被切到两个 TCP 包里；
- 行结束符可以是 `\r\n`、`\n` 或单独的 `\r`，`\r\n` 还可能恰好被拆开；
- `id` 会**持续生效**到被下一个 `id` 字段覆盖，它决定断线重连时 `Last-Event-ID` 的值。

服务端同样有坑：如果把用户可控的字符串直接拼进 `event:` 或 `id:` 行，攻击者用换行就能注入伪造事件。

## 要实现的接口

```js
formatEvent({ id, event, data, retry, comment }) => string
const p = new SseParser()
p.push(chunk /* string | Uint8Array */) => [{ event, data, id }]
p.lastEventId // 当前 last event ID
p.retry       // 最近一次合法的 retry 值（毫秒）
```

## 验收标准

- `formatEvent`
  - 输出顺序：`: comment`、`id`、`event`、`retry`、`data`，以空行结尾
  - 非字符串 `data` 做 `JSON.stringify`；多行 `data` 拆为多个 `data:` 行
  - `id`/`event` 包含 CR 或 LF、`id` 包含 NUL 时抛 `TypeError`
- `SseParser`
  - 空行派发事件；`event` 默认 `message`；多个 `data` 用 `\n` 连接
  - 冒号后**只去掉一个**空格；`:` 开头的行是注释；没有冒号的行，整行是字段名、值为空
  - 支持 CRLF / LF / CR 及其混用，CRLF 跨 chunk 时不能产生多余空行
  - `id` 持久生效；含 NUL 的 `id` 被忽略；`id` 为空值时重置为 `''`
  - `retry` 只接受纯 ASCII 数字
  - 没有 `data` 的事件块不派发（但其中的 `id` 仍然生效）
  - 只去掉流**开头**的 BOM；`Uint8Array` 输入中被切开的多字节字符能正确拼回
  - 流结束时未以空行结束的事件不派发

## 提示

1. `new TextDecoder().decode(bytes, { stream: true })` 会把不完整的多字节序列留到下一次。
2. 记录“上一个 chunk 是否以 `\r` 结尾”，下一个 chunk 若以 `\n` 开头就跳过它。
3. 先把输入切成“行”，再写一个只处理单行的状态机，逻辑会清晰很多。

## 运行命令

```bash
npm run lab -- sse-parser
# 或
node labs/run.js sse-parser
```

## 延伸思考

1. 浏览器 `EventSource` 在收到 HTTP 204 时会停止重连。你的 fetch 客户端如何区分“服务端要求停止”和“网络抖动应当重连”？
2. 如果服务端在 Nginx 后面且没关闭 `proxy_buffering`，你的解析器会观察到什么现象？
3. HTTP/1.1 下每个域名最多 6 个连接，用户开 7 个标签页会怎样？有哪些解法（HTTP/2、SharedWorker、BroadcastChannel 选主）？
4. 对照 [examples/realtime/lib/sse.js](../../examples/realtime/lib/sse.js) 的 `parseSse`：它为什么是 async generator？与本实验的 push 风格相比，背压是如何传导的？
