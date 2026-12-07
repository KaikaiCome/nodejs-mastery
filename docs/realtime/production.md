# 实时系统生产实践：容量、扩展、可靠性与案例设计

前面几章分别讲透了每种协议。本章从**系统**视角回答：长连接服务如何调优单机容量、如何部署在代理后面、如何扩展到多实例、如何保证投递语义、如何发布和监控、如何压测，最后用四个典型案例串起所有知识点。

## 1. 单机容量：从 C10K 到 C1M

一台机器能承载多少长连接？瓶颈通常按以下顺序出现。

### 1.1 文件描述符

每个连接占用一个 fd。Linux 默认的 `ulimit -n` 只有 **1024**。

```bash
ulimit -n                            # 查看当前进程限制
cat /proc/$(pgrep -f server.js)/limits | grep 'open files'
```

```ini
# systemd 服务
[Service]
LimitNOFILE=1048576
```

```yaml
# Docker / Kubernetes：容器运行时通常已设置较高的默认值，但务必在容器内确认
```

### 1.2 内核参数

```ini
# /etc/sysctl.d/99-realtime.conf
fs.file-max = 2097152
net.core.somaxconn = 65535                 # accept 队列上限（Node 的 listen backlog 默认 511）
net.ipv4.tcp_max_syn_backlog = 65535
net.ipv4.ip_local_port_range = 1024 65535  # 作为客户端（反向代理 → Node）时可用的源端口
net.ipv4.tcp_tw_reuse = 1
net.netfilter.nf_conntrack_max = 2097152   # 启用了 iptables/conntrack 时，表满会静默丢包
net.ipv4.tcp_rmem = 4096 16384 4194304     # 每连接 TCP 缓冲：最小/默认/最大
net.ipv4.tcp_wmem = 4096 16384 4194304
```

注意**反向代理到上游的端口耗尽**问题：Nginx 到 Node 的每个连接都要占用 Nginx 机器的一个源端口，四元组（源 IP、源端口、目标 IP、目标端口）中只有源端口在变化，单个上游地址理论上限约 6 万个连接。解法：配置多个上游 IP/端口，或者让 Nginx 绑定多个源 IP。

### 1.3 内存

粗略估算每个空闲连接的内存：

| 组成 | 大小 |
| --- | --- |
| 内核 socket 缓冲（取决于 `tcp_rmem`/`tcp_wmem` 和实际使用） | 数 KB ~ 数十 KB |
| Node `net.Socket` + 流状态 | 数 KB |
| WebSocket 库对象、解析器 | 数 KB |
| `permessage-deflate` 上下文（开启时） | **~300KB** |
| 业务状态（用户信息、订阅列表、令牌桶） | 取决于你 |

实测数据：`ws` 在关闭压缩时，每个空闲连接约 10~20KB（JS 堆 + 原生内存），10 万连接需要 2~3GB。`uWebSockets.js` 能做到 ~5KB 以下。**以你的业务实测为准**：

```js
// 建立 N 个连接后观察
setInterval(() => {
  const m = process.memoryUsage()
  console.log({ conns: wss.clients.size, rssMB: m.rss >> 20, heapMB: m.heapUsed >> 20, extMB: m.external >> 20 })
}, 5000)
```

Node 的 `--max-old-space-size` 默认值与系统内存有关。在容器中要显式设置，否则可能在达到容器内存限制之前一直不触发 GC，最终被 OOM Kill。

### 1.4 CPU：广播风暴

空闲连接几乎不消耗 CPU，**广播**才消耗。一条消息发给 10 万个连接 = 10 万次 `write` 系统调用 + 帧编码。优化手段：

1. **序列化一次**：`JSON.stringify` 和帧编码只做一次，所有连接共享同一个 Buffer（本模块的所有实现都是这样做的）。
2. **批量合并**：高频消息（弹幕、行情）在服务端按 50~100ms 攒成一批再发，系统调用次数下降一到两个数量级。
3. **按需订阅**：只把消息发给真正订阅了该主题的连接，维护 `Map<topic, Set<conn>>` 索引，不要遍历所有连接再过滤。
4. **多进程**：一个 Node 进程只用一个核心。用多个进程（或容器）分摊连接，配合 `SO_REUSEPORT` 或者负载均衡。
5. **换底层**：uWebSockets.js 的 pub/sub 是在 C++ 中实现的，广播性能比 JS 层循环高一个数量级。

## 2. 反向代理配置

### Nginx：WebSocket

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

upstream realtime {
    least_conn;                       # 长连接按连接数均衡，而不是轮询
    server 10.0.0.11:3100 max_fails=0;
    server 10.0.0.12:3100 max_fails=0;
    keepalive 64;
}

server {
    location /ws/ {
        proxy_pass http://realtime;
        proxy_http_version 1.1;                          # Upgrade 需要 HTTP/1.1
        proxy_set_header Upgrade $http_upgrade;          # hop-by-hop 头不会自动转发，必须显式设置
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 1h;                           # 默认 60s：大于心跳间隔即可，太大会延迟发现死连接
        proxy_send_timeout 1h;
    }
}
```

### Nginx：SSE

见 [SSE 章节](./sse#_3-代理与缓冲-sse-线上最常见的-不实时-问题)：`proxy_buffering off`、`proxy_cache off`、`proxy_set_header Connection ""`、`proxy_read_timeout`。

### Nginx：gRPC

```nginx
server {
    listen 443 ssl;
    http2 on;
    location /shop.order.v1.OrderService/ {
        grpc_pass grpc://order_backends;
        grpc_read_timeout 1h;            # 服务端流
        grpc_set_header X-Real-IP $remote_addr;
        error_page 502 = /error502grpc;  # 让网关错误也返回 gRPC 格式（UNAVAILABLE）
    }
    location = /error502grpc {
        internal;
        default_type application/grpc;
        add_header grpc-status 14;
        add_header grpc-message "unavailable";
        return 204;
    }
}
```

### 云负载均衡

| 产品 | 注意事项 |
| --- | --- |
| AWS ALB | 支持 WebSocket 和 gRPC；空闲超时默认 60s（最长 4000s）；按请求计费的 LCU 中“活跃连接数”是一个维度 |
| AWS NLB | L4，长连接友好，空闲超时 350s（TCP）|
| GCP / Azure | 默认超时较短（例如 30s 后端超时），需要专门为 WebSocket 调整 |
| Cloudflare | 支持 WebSocket；会定期因边缘节点更新而断开连接，**客户端必须能重连** |

## 3. 多实例扩展模式

### 3.1 Pub/Sub 扇出（最常见）

```text
            ┌────────────────────────────────────────┐
client ──▶  │ Gateway 1 │ Gateway 2 │ ... │ Gateway N │  ← 无状态的连接层，可随意扩缩容
            └─────┬───────────┬─────────────────┬────┘
                  │ subscribe │                 │
            ┌─────▼───────────▼─────────────────▼────┐
            │      Redis Pub/Sub / NATS / Kafka       │  ← 消息总线
            └─────▲──────────────────────────────────┘
                  │ publish
            ┌─────┴──────┐
            │ 业务服务     │  ← 消息落库、分配 seq、鉴权
            └────────────┘
```

**连接层与业务层分离**是大规模实时系统的标准架构：

- 网关只负责连接管理、协议编解码、鉴权、心跳和本地扇出，不包含业务逻辑，可以独立扩缩容，发布时也不影响业务。
- 业务服务是无状态的 HTTP/gRPC 服务，处理消息、写数据库、发布到总线。
- 上行消息：客户端 → 网关 → （gRPC / 队列）→ 业务服务。

| 总线 | 特点 | 适合 |
| --- | --- | --- |
| Redis Pub/Sub | 简单，延迟低，**不持久**（订阅者断开期间的消息丢失） | 实时扇出，配合独立的历史存储 |
| Redis Sharded Pub/Sub（7.0+） | 在 Redis Cluster 中按频道分片，可以水平扩展 | 频道数量多、单频道流量适中 |
| Redis Streams | 持久、可回放、消费者组 | 需要补发、断线续传 |
| NATS / JetStream | 高性能，主题通配符，可选持久化 | 大规模扇出 |
| Kafka | 高吞吐、持久化、分区有序 | 事件溯源、海量数据流 |

### 3.2 订阅感知路由

当频道数量很多时（例如每个用户一个频道），让每个网关订阅所有频道是不可行的。网关应该**只订阅本地有连接的频道**，并在最后一个连接离开时取消订阅。要注意订阅和取消订阅的频率，避免抖动。

### 3.3 按房间分片

对于需要强一致性状态的场景（协作编辑的文档状态、游戏房间），用一致性哈希把同一个房间的所有连接路由到**同一个实例**，状态就可以保存在内存中，不需要分布式锁。代价是热点房间无法水平扩展，实例故障时需要迁移房间。

## 4. 投递语义

| 语义 | 实现 | 适用 |
| --- | --- | --- |
| 至多一次（at-most-once） | 直接推送，不确认 | 在线状态、正在输入、光标、行情快照 |
| 至少一次（at-least-once） | seq + ack + 重发/补发 | 聊天消息、通知、订单状态 |
| “恰好一次”的效果 | 至少一次 + 接收方**幂等**（按 ID 去重） | 支付通知、任何有副作用的消息 |

**统一模式**（本模块的 SSE、WebSocket 聊天、gRPC 流都是同一套思路）：

1. 由**权威源**分配单调递增的序号（每个房间/频道/用户一个序列）；
2. 客户端记录最后处理的序号；
3. 重连时带上序号，服务端补发其后的消息；
4. 历史不足时返回“需要全量同步”的信号；
5. 客户端按序号去重、按序号排序；
6. 上行消息带客户端生成的 ID，服务端幂等处理。

### 有序性

- 单连接、单房间内天然有序（TCP + 单线程）。
- 多实例写入同一房间时，必须由**单一来源**分配 seq（Redis `INCR`、数据库序列、Kafka 分区），否则不同实例的消息顺序不一致。
- 客户端发现 seq 有间隙（收到 45 但上一条是 43）时，应主动拉取缺失的消息，而不是等待重连。

### 消息存储（以 IM 为例）

- **写扩散**：消息写入每个接收者的收件箱。读取简单，但大群写入量巨大。
- **读扩散**：消息只写一次到会话的时间线，接收者读取时拉取。适合大群。
- 实际系统通常是混合方案：单聊和小群用写扩散，大群用读扩散。

## 5. 发布、扩缩容与故障恢复

### 5.1 优雅发布的完整流程

```text
1. 新版本 Pod 就绪（readinessProbe 通过）
2. 旧 Pod 收到终止信号前：preStop 钩子 sleep 5~10s，等待负载均衡把它从端点列表中移除
3. 旧 Pod 收到 SIGTERM：
   a. 停止接受新连接（server.close()）
   b. 健康检查返回 NOT_SERVING（gRPC）
   c. 分批关闭现有连接：WebSocket 1001 / SSE 结束响应 / gRPC GOAWAY
      —— 不要一次性关闭所有连接，而是在 N 秒内分散关闭，避免客户端同时重连
   d. 等待在途请求处理完成，超时后强制退出
4. 客户端带抖动地重连到新 Pod
```

`terminationGracePeriodSeconds` 必须大于 preStop + 分批关闭的总时间。滚动发布时，`maxSurge` 和 `maxUnavailable` 控制每批重启的数量，也就是每次重连风暴的规模。

### 5.2 重连风暴的防御

**客户端**：

- 指数退避 + **全抖动**；第一次重连也要随机延迟（例如 0~3 秒）；
- 遵从服务端的指示：关闭码 1013（稍后重试）、SSE 的 `retry:` 字段、HTTP 503 的 `Retry-After` 头。

**服务端**：

- **准入控制**：限制每秒新建连接数（令牌桶），超过时直接拒绝（503 / 1013），让客户端退避。宁可让一部分用户晚点连上，也不要让所有人都连不上。
- 握手阶段的开销要尽可能低：鉴权使用本地验签的 JWT 或缓存的票据，不要每个连接都查数据库。
- 重连后的**补发查询**是第二波冲击：10 万个客户端同时带着 `since` 回来查历史，数据库可能扛不住。历史应缓存在 Redis 中，并限制单次补发的数量。
- 依赖服务恢复时也会有类似冲击，需要熔断和限流（见 [BFF 稳定性](../bff/resilience)）。

### 5.3 长连接的负载再平衡

扩容后新实例没有流量，因为老连接不会自动迁移。可选方案：

- 连接最大寿命：连接存活超过 N 小时（加随机抖动）后，服务端发送 1001 关闭，客户端重连时会被均衡到新实例；
- 主动迁移：检测到负载不均时，从最忙的实例上分批断开部分连接；
- gRPC 用 `max_connection_age`。

## 6. 可观测性

长连接服务的指标体系与请求型服务完全不同：

| 类别 | 指标 | 告警建议 |
| --- | --- | --- |
| 连接 | 当前连接数（按实例/区域）、建立速率、关闭速率（**按关闭码分类**） | 连接数骤降（大规模断线）；1006 比例上升（网络问题） |
| 握手 | 握手延迟、失败率（按原因：401/403/429） | 401 比例上升（凭证问题） |
| 消息 | 收发速率、消息大小分布、广播扇出数 | |
| 延迟 | **端到端延迟**：消息产生 → 客户端收到（消息带服务端时间戳，客户端回报） | P99 超过 SLO |
| 背压 | `bufferedAmount` 分布、慢消费者驱逐数 | 驱逐数上升 |
| 可靠性 | 重连率、补发消息数、`reset`/`truncated` 次数、ack 超时率 | 重连率突增（服务端或网络故障） |
| 资源 | 事件循环延迟（`monitorEventLoopDelay`）、堆内存、fd 使用率 | 事件循环 P99 > 100ms |

```js
import { monitorEventLoopDelay } from 'node:perf_hooks'
const h = monitorEventLoopDelay({ resolution: 20 })
h.enable()
setInterval(() => {
  metrics.gauge('eventloop_p99_ms', h.percentile(99) / 1e6)
  metrics.gauge('ws_connections', wss.clients.size)
  h.reset()
}, 10_000).unref()
```

日志：不要对每条消息都打日志。只记录连接生命周期（建立、关闭及原因、持续时长）和错误，并带上连接 ID 与用户 ID，便于关联排查。

## 7. 压测

### k6（WebSocket）

```js
// k6 run --vus 5000 --duration 5m ws-load.js
import ws from 'k6/ws'
import http from 'k6/http'
import { check } from 'k6'

export default function () {
  const { ticket } = http.post('http://127.0.0.1:3100/api/ticket', null, {
    headers: { Authorization: `Bearer user${__VU}` },
  }).json()
  const res = ws.connect(`ws://127.0.0.1:3100/ws/chat?ticket=${ticket}`, {}, (socket) => {
    socket.on('open', () => socket.send(JSON.stringify({ type: 'join', room: `r${__VU % 100}` })))
    socket.setInterval(() => {
      socket.send(JSON.stringify({ type: 'say', room: `r${__VU % 100}`, text: 'hi', clientMsgId: `${__VU}-${Date.now()}` }))
    }, 5000)
    socket.setTimeout(() => socket.close(), 60_000)
  })
  check(res, { 'status 101': (r) => r && r.status === 101 })
}
```

### 压测清单

1. **连接容量**：持续建立空闲连接，直到内存或 fd 达到上限，得出单实例连接上限和每连接内存。
2. **广播延迟**：N 个连接在同一房间，测量发送到所有人收到的 P50/P99 延迟。
3. **吞吐**：每秒消息数，观察 CPU 和事件循环延迟。
4. **慢消费者**：部分客户端不读取数据，验证服务端内存不会无限增长、慢消费者被驱逐。
5. **重连风暴**：杀死一个实例，测量所有客户端恢复所需的时间，以及其他实例和数据库的负载峰值。
6. **长稳测试**：运行 24 小时，检查内存是否缓慢增长（泄漏）。

压测客户端本身也会成为瓶颈（fd、源端口、CPU），需要使用多台施压机。工具：k6、Artillery（支持 Socket.IO）、`autocannon`（HTTP）、`ghz`（gRPC）、Tsung。

## 8. 案例设计

### 案例一：IM 即时通讯（WebSocket）

**需求**：单聊、群聊（最多 500 人）、多端同步、离线消息、已读回执，百万在线。

```text
App/Web ──WSS──▶ 接入网关（连接、鉴权、心跳）──gRPC──▶ 消息服务（落库、seq、扇出）
                      ▲                                    │
                      └──── Redis Pub/Sub（按用户路由）◀────┘
                                                   MySQL/Cassandra（消息）、Redis（seq、在线状态、路由表）
```

- **路由表**：`userId → [gatewayId, connId]` 存在 Redis 中，消息服务据此把消息只发布到目标用户所在的网关（而不是广播给所有网关）。
- **seq**：每个会话一个 seq（`INCR conv:{id}:seq`）；客户端每个会话记录 `lastSeq`，上线时用 `{convId: lastSeq}` 批量同步。
- **可靠性**：上行 `clientMsgId` 幂等；下行 ack；未 ack 的消息由离线推送（APNs/FCM）兜底。
- **多端同步**：发送者的其他设备也会收到自己发的消息（`user:<id>` 房间）。
- **已读回执**：不要每读一条就发一次，而是“已读到 seq=X”，合并后上报。
- **群聊扇出**：500 人群使用写扩散（每个成员的收件箱）还是读扩散？讨论两者在存储和读取上的权衡。

### 案例二：直播弹幕（WebSocket / SSE）

**需求**：单个直播间 100 万观众，峰值每秒 1 万条弹幕。

- 1 万条/秒 × 100 万观众 = 每秒 100 亿次投递，**不可能全量下发**。
- **采样与限流**：服务端每 200ms 从弹幕池中按策略（付费、VIP、随机）选取 20 条，打包成一条消息下发。观众看到的是“具有代表性的”弹幕，而不是全部。
- **分层扇出**：弹幕服务 → 区域边缘节点 → 接入网关，每层只做一次扇出。
- 弹幕是**至多一次**语义：丢了无所谓，不需要 ack 和补发，客户端重连后直接看新的。
- 礼物、上麦等重要事件走单独的可靠通道。
- 下行如果完全是单向的，可以用 SSE 甚至 HTTP 长轮询 + CDN（每 1 秒拉取一个由 CDN 缓存的批次），把负载交给 CDN。

### 案例三：行情推送（SSE / WebSocket）

**需求**：数千个股票代码，每个代码每秒可能变化数十次；客户端订阅几十个代码。

- **合并（conflation）**：每个连接维护“待发送的最新报价”字典，只保留每个代码的最新值；每 100ms（或连接可写时）发送一次。慢客户端自动降频，而不是积压。
- **快照 + 增量**：订阅时先发送快照，之后发送增量；增量带 seq，发现间隙时重新请求快照。
- **二进制协议**：高频场景用 Protobuf 或自定义二进制格式，比 JSON 节省 60% 以上的流量和 CPU。
- 按主题维护订阅索引，行情源每次更新只触达订阅了该代码的连接。

### 案例四：协同编辑（WebSocket）

**需求**：多人同时编辑一篇文档，实时看到彼此的修改和光标。

- **冲突解决**：OT（Operational Transformation，Google Docs）或 **CRDT**（Yjs、Automerge）。CRDT 不需要中心化的转换服务器，Node 中常用 Yjs + `y-websocket`。
- **按文档分片**：同一文档的所有连接路由到同一个实例（一致性哈希），文档状态保存在内存中，定期持久化快照和增量更新。
- **两类消息**：文档更新（可靠、有序、需持久化）和感知信息（光标、选区、在线状态，至多一次，可以用 volatile 和合并）。
- **离线编辑**：CRDT 的天然优势，客户端重连后交换状态向量（state vector），只同步缺失的更新。

## 9. 上线检查清单

- [ ] 所有长连接都有心跳，心跳间隔小于链路上最短的空闲超时
- [ ] 鉴权在握手阶段完成；浏览器连接校验 `Origin`；凭证不以长期形式出现在 URL 中
- [ ] 消息大小、每连接速率、每用户连接数、每连接订阅数都有上限
- [ ] 广播路径检查 `bufferedAmount`，慢消费者会被驱逐或降级
- [ ] 业务关键消息有 seq + 补发 + 幂等，并且有“补发不全”时的全量同步路径
- [ ] 客户端重连使用指数退避 + 全抖动，并遵守服务端的退避指示
- [ ] 服务端有新建连接速率限制（准入控制）
- [ ] 优雅关闭：摘流量 → 分批关闭（1001 / GOAWAY）→ 超时强制
- [ ] 代理配置：WebSocket 的 Upgrade 头、SSE 关闭缓冲、超时大于心跳间隔
- [ ] fd 上限、内核参数、容器内存限制与 `--max-old-space-size` 已调整
- [ ] 指标：连接数、关闭码分布、端到端延迟、重连率、事件循环延迟
- [ ] 压测：连接容量、广播延迟、慢消费者、重连风暴、24 小时长稳

## 面试题（系统设计）

1. 设计一个支持百万在线的 IM 系统。如何保证消息不丢、不重、有序？如何实现多端同步？
2. 设计一个直播弹幕系统，单个直播间有 100 万观众。
3. 一个 WebSocket 服务需要每天发布 10 次，如何做到用户无感知？
4. 你的实时服务在一次发布后出现了雪崩，所有实例 CPU 100%，请分析可能的原因和解决方案。
5. 如何测量和保证实时消息的端到端延迟 SLO？
