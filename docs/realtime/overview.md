# 实时通信全景与技术选型

“实时”不是一个技术，而是一组在**方向、延迟、可靠性、穿透性、扩展成本**之间做取舍的方案。资深工程师和初级工程师的区别，往往不在于会不会用 Socket.IO，而在于能不能说清楚：**为什么这里用 SSE 而不是 WebSocket？为什么服务间用 gRPC 流而不是 WebSocket？长连接服务扩容时会发生什么？**

本模块的目标：

- 从协议字节层面理解 SSE、WebSocket、Socket.IO、gRPC（HTTP/2）、WebRTC；
- 掌握长连接服务特有的工程问题：鉴权、心跳、背压、慢消费者、断线续传、多实例广播、发布与停机；
- 能用 Node.js 实现生产级的实时服务，并能在系统设计面试中给出有依据的方案。

## 1. 一张表看懂七种方案

| 方案 | 方向 | 传输 | 浏览器原生 | 消息边界 | 断线续传 | 典型场景 |
| --- | --- | --- | --- | --- | --- | --- |
| 短轮询 | 客户端拉 | HTTP | ✅ | 响应 | 天然（无状态） | 低频状态查询、兼容兜底 |
| 长轮询 | 准双向 | HTTP | ✅ | 响应 | 需游标 | 老系统、受限网络（Socket.IO 的降级） |
| **SSE** | 服务端 → 客户端 | HTTP/1.1、HTTP/2 | ✅ `EventSource` | 事件 | **协议内置** `Last-Event-ID` | 通知、进度、行情、**大模型流式输出** |
| **WebSocket** | 全双工 | TCP（HTTP Upgrade） | ✅ | 消息 | 需自己实现 | IM、协作、游戏、交易 |
| **Socket.IO** | 全双工 | WebSocket / 长轮询 / WebTransport | 需客户端库 | 事件 + ack | 有限（connection state recovery） | 快速交付的聊天、协作、后台通知 |
| **gRPC** | 一元 + 三种流 | HTTP/2（+ Protobuf） | ❌（需 gRPC-Web / Connect） | 消息 | 需自己实现 | **服务间通信**、内部流式 API |
| **WebRTC** | 端到端双向 | UDP（SRTP / SCTP），回退 TURN | ✅ | 媒体帧 / DataChannel 消息 | ICE restart | 音视频、屏幕共享、P2P 文件传输、低延迟游戏 |
| WebTransport | 双向、多流、数据报 | HTTP/3（QUIC） | 部分浏览器 | 流 / 数据报 | 需自己实现 | 云游戏、实时媒体的下一代方案 |

::: tip 一句话记忆
**单向推送用 SSE，双向交互用 WebSocket，要快速交付且需要房间/ack/降级用 Socket.IO，服务之间用 gRPC，音视频与 P2P 用 WebRTC。**
:::

## 2. 选型决策树

```text
数据只从服务端流向客户端？
├─ 是 → 需要穿透各种企业代理、要断线续传、要用 HTTP 鉴权/缓存/CDN？
│       └─ SSE（LLM 输出、通知、进度、日志 tail、行情快照+增量）
└─ 否（客户端也频繁发消息）
    ├─ 对端是浏览器/App？
    │   ├─ 媒体流 / P2P / 延迟敏感且可丢包？ → WebRTC（信令用 WebSocket）
    │   ├─ 需要房间、ack、自动重连、降级、多语言 SDK，团队希望少造轮子？ → Socket.IO
    │   └─ 需要极致性能、自定义二进制协议、跨语言客户端无 SDK 依赖？ → 原生 WebSocket（ws / uWebSockets.js）
    └─ 对端是服务？
        ├─ 强契约、多语言、需要流式 → gRPC
        └─ 事件驱动、解耦、可回放 → 消息队列（Kafka / NATS / Redis Streams），而不是长连接
```

几个常被问到的判断：

1. **“聊天室为什么不用 SSE + POST？”** 完全可以。上行用普通 HTTP POST（天然有鉴权、限流、重试、幂等），下行用 SSE，在 HTTP/2 下所有请求复用一个连接。很多团队这样做以规避 WebSocket 的有状态运维成本。WebSocket 的优势在于**高频上行**（每次 POST 都有 HTTP 头开销和单独的请求处理）以及**低延迟双向**交互。
2. **“为什么 LLM 流式输出几乎都用 SSE？”** 它本质上是一个**请求 → 很长的响应**：用 POST 发 prompt，响应以事件流逐 token 返回。SSE 复用了 HTTP 的一切（鉴权、网关、日志、超时、取消），而 WebSocket 会把这些全部变成自己的事。
3. **“服务间流式推送为什么不用 WebSocket？”** gRPC 给了你强类型契约、代码生成、截止时间传播、标准状态码、拦截器、负载均衡和健康检查协议。用 WebSocket 等于重新发明一个更差的 gRPC。
4. **“WebRTC 能替代 WebSocket 吗？”** 不能。WebRTC 建立连接本身就需要一个信令通道（通常是 WebSocket），并且 NAT 穿透失败时要走 TURN 中继，部署运维成本高得多。只有当你需要**媒体**或者**不可靠/无序的低延迟数据**时才值得。

## 3. 延迟到底花在哪里

```text
         TCP 握手    TLS 1.3     HTTP 请求    首字节
短轮询:   1 RTT   +  1 RTT   +   1 RTT   + 等待下一次轮询（平均 interval/2）
长轮询:  （复用连接）            1 RTT    + 事件到达即返回，但每条消息后要重新发请求
SSE/WS:  （一次建立）                       事件到达 → 0.5 RTT 后客户端收到
```

- 长连接的收益主要是**省掉每条消息的请求往返和头部开销**，以及**事件到达即推送**。
- 别忘了**队头阻塞**：WebSocket、SSE、gRPC 都基于 TCP，丢一个包会阻塞后续所有数据（HTTP/2 只解决了应用层的队头阻塞，没解决 TCP 层的）。弱网下的实时音视频、游戏状态同步因此偏向 UDP（WebRTC / QUIC）。
- 开启 `setNoDelay(true)` 关闭 Nagle 算法，否则小消息可能被攒批延迟最多 40ms（与对端延迟 ACK 叠加时更明显）。Node 的 `http` 模块从 v18 起默认对新连接 `noDelay: true`。

## 4. 长连接服务的“通用难题”

无论选哪种协议，只要连接是长期存在的，下面这些问题都绕不过去。本模块每一章都会在具体协议下回答它们，[生产实践](./production)一章做系统汇总。

| 问题 | 为什么难 | 核心思路 |
| --- | --- | --- |
| **鉴权** | 浏览器 `WebSocket` / `EventSource` 不能设置 `Authorization` 头；连接期间 token 会过期 | 一次性票据 / Cookie + Origin 校验；连接内续期或到期断开 |
| **心跳与死连接** | TCP 不会告诉你对端掉线（拔网线、NAT 超时）；代理会掐掉空闲连接 | 应用层 ping/pong + 超时剔除；间隔小于最短的中间设备空闲超时 |
| **背压与慢消费者** | 写入速度 > 客户端读取速度，内存无限增长 | 检查 `bufferedAmount` / `write()` 返回值；超过阈值就丢弃、合并或断开 |
| **消息可靠性** | 网络断开时“在途”的消息丢失；重连后不知道漏了什么 | 序号（seq）+ 确认（ack）+ 补发（replay）+ 幂等（clientMsgId） |
| **多实例广播** | 用户 A 和 B 连在不同实例上 | Pub/Sub 总线（Redis、NATS、Kafka），或按房间分片路由 |
| **负载均衡** | 长连接一旦建立就不会重新均衡；扩容后新实例没流量 | 连接最大寿命、主动断开重连、按连接数而不是按请求数均衡 |
| **重连风暴** | 实例重启 → 10 万连接同时重连 → 雪崩 | 客户端指数退避 + 随机抖动；服务端准入限流；分批下线 |
| **发布与停机** | 不能像无状态 HTTP 那样“等请求处理完” | 摘流量 → 通知客户端迁移（1001 / GOAWAY）→ 超时强制关闭 |
| **可观测性** | 请求级指标（QPS、P99）不适用 | 在线连接数、消息速率、发送缓冲、重连率、端到端延迟 |

## 5. 本模块的代码

| 目录 | 内容 | 运行 |
| --- | --- | --- |
| [`examples/realtime`](https://github.com/KaikaiCome/nodejs-mastery/tree/main/examples/realtime) | **零依赖**：手写 RFC 6455 WebSocket 服务端、SSE Hub、聊天服务、WebRTC 信令、LLM 式流式输出，以及浏览器演示页 | `npm run realtime` → <http://127.0.0.1:3100> |
| [`examples/realtime-socketio`](https://github.com/KaikaiCome/nodejs-mastery/tree/main/examples/realtime-socketio) | Socket.IO 聊天：鉴权中间件、房间、ack、限流、多端、连接状态恢复 | `npm ci --prefix examples/realtime-socketio && npm --prefix examples/realtime-socketio start` |
| [`examples/realtime-grpc`](https://github.com/KaikaiCome/nodejs-mastery/tree/main/examples/realtime-grpc) | gRPC 订单服务：四种调用模式、拦截器、截止时间、重试策略、健康检查、手写 Protobuf 编码 | `npm ci --prefix examples/realtime-grpc && npm --prefix examples/realtime-grpc start` |

两个自动判分实验：`npm run lab -- ws-frame`（WebSocket 帧编解码）、`npm run lab -- sse-parser`（SSE 解析器）。

建议学习顺序：**SSE → WebSocket → Socket.IO → gRPC → WebRTC → 生产实践**。SSE 最简单，却已经包含了“事件 ID + 断线续传 + 心跳 + 背压”这套长连接服务的核心骨架；WebSocket 在此基础上加入双向通信和自定义协议；Socket.IO 是 WebSocket 之上的“框架”；gRPC 转向服务间与 HTTP/2；WebRTC 则完全跳出客户端-服务器模型。

## 自检清单

- [ ] 能画出选型决策树，并对“聊天室用 SSE + POST 行不行”给出正反两面的论证
- [ ] 能解释 TCP 队头阻塞为何影响 WebSocket / gRPC，以及 QUIC 如何缓解
- [ ] 能列出长连接服务区别于无状态 HTTP 服务的至少 6 个工程问题
