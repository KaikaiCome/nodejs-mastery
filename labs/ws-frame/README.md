# 实验：ws-frame（WebSocket 握手与帧编解码）

## 目标

亲手实现 RFC 6455 的核心：握手 `Sec-WebSocket-Accept` 计算、帧编码（含三种长度编码与掩码）、以及一个**增量、带防御**的帧解析器。

## 背景

WebSocket 在 HTTP/1.1 `Upgrade` 之后就是一条裸 TCP 字节流。TCP 不保留消息边界，所以一次 `data` 事件可能只有半个帧头（半包），也可能塞进好几帧（粘包）。解析器必须能够跨 chunk 累积状态。

帧格式（RFC 6455 §5.2）：

```
 0               1               2               3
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

服务端是最容易被攻击的一方：恶意客户端可以声明 2^63 字节的 payload 让你一直缓冲，或发送非法帧。所以解析器在**读到帧头时**就要校验，而不是等 payload 全部到齐。

## 要实现的接口

```js
acceptKey(secWebSocketKey) => string
encodeFrame(opcode, payload, { fin = true, mask = false, maskKey }) => Buffer
applyMask(buf, key) => buf            // 原地异或
new FrameParser({ maxPayload, requireMask }).push(chunk) => [{ fin, opcode, payload }]
class ProtocolError extends Error { code }   // 已提供
```

## 验收标准

- `acceptKey('dGhlIHNhbXBsZSBub25jZQ==') === 's3pPLMBiTxaQ9kYGzzhZRbK+xOo='`（RFC 示例）
- `encodeFrame` 与 RFC §5.7 示例逐字节一致；正确处理 125/126/65535/65536 长度边界；掩码时不修改调用方的 Buffer
- `FrameParser`
  - 支持逐字节喂入与一次喂入多帧；正确解掩码；支持空 payload
  - `requireMask` 为真且帧未掩码 → `ProtocolError(1002)`
  - RSV1~3 非 0（未协商扩展）、未知 opcode → 1002
  - 控制帧（close/ping/pong）分片或 payload > 125 → 1002
  - payload 长度 > `maxPayload` → 1009，**只凭帧头就抛错**

## 提示

1. `opcode = b0 & 0x0f`，`fin = (b0 & 0x80) !== 0`，`len7 = b1 & 0x7f`。
2. 64 位长度用 `buf.readBigUInt64BE()`，超过 `Number.MAX_SAFE_INTEGER` 直接拒绝。
3. 解析器保存“当前帧头”状态：帧头已解析但 payload 不全时，下次 `push` 继续等 payload，不要重复解析帧头。
4. `Buffer.subarray` 不拷贝内存；解掩码前用 `Buffer.from()` 拷贝一份，避免篡改调用方的数据。

## 运行命令

```bash
npm run lab -- ws-frame
# 或
node labs/run.js ws-frame
```

## 延伸思考

1. 为什么客户端→服务端必须掩码，而服务端→客户端不能掩码？（提示：针对透明代理的缓存投毒攻击，见 RFC 6455 §10.3）
2. 参考答案里的 `Buffer.concat` 在一个 16MB 帧被切成 1 万个 chunk 时会发生什么？对比 [examples/realtime/lib/ws.js](../../examples/realtime/lib/ws.js) 中基于 chunk 列表的实现。
3. 分片消息的**总大小**也要限制：单帧都不超 `maxPayload`，但 1 万个续帧拼起来呢？
4. `permessage-deflate` 设置 RSV1。为什么开启压缩后要同时限制**解压后**的大小？（zip bomb）
