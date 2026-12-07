# 自检清单与面试题

能清楚回答下面的问题只代表 **L1（已阅读）**。每一项都尽量附上了能证明你**真正掌握**的证据——实验（🧪，自动判分）或主线项目中的测试与破坏实验（🛒）。证据等级的定义见[学习路线](../guide/roadmap#证据等级)。

## 运行时

- [ ] 画出事件循环阶段图，解释 nextTick / Promise / setImmediate / setTimeout 执行顺序 · 🧪 `event-loop-yield`
- [ ] 哪些操作走 libuv 线程池？线程池耗尽有什么表现？
- [ ] V8 新生代/老生代 GC；为什么容器中要设置 `--max-old-space-size`
- [ ] Stream 背压原理；`pipe` 与 `pipeline` 区别 · 🧪 `stream-upload`
- [ ] CJS 与 ESM 的差异、互操作、循环依赖表现
- [ ] cluster 与 worker_threads 的区别与适用场景
- [ ] AsyncLocalStorage 原理与用途 · 🛒 `lib/context.js`

## 框架

- [ ] 手写 koa-compose，解释为什么要 `i <= index` 检查
- [ ] Express 错误中间件如何识别？Express 4 的 async 错误为什么丢失？
- [ ] Koa 与 Express 中间件模型对比；何时选 NestJS/Fastify · 🧪 `koa-timeout`
- [ ] NestJS 请求生命周期（Middleware/Guard/Interceptor/Pipe/Filter）

## BFF

- [ ] BFF 的职责边界与反模式
- [ ] 如何设计首页聚合接口，核心与非核心依赖如何区分 · 🛒 [BFF 章节](../mainline/bff)
- [ ] 超时链路如何设计？什么是 deadline 传递？ · 🛒 `lib/upstream.js`
- [ ] 重试的前提条件；重试风暴如何避免
- [ ] 熔断器三种状态与参数含义；手写一个 · 🧪 `resilient-call`
- [ ] DataLoader 原理（同一 tick 批量 + 缓存）与为什么必须每请求新建
- [ ] Web 端登录态方案对比；BFF Token Handler 模式
- [ ] GraphQL 的 N+1、复杂度攻击与持久化查询

## 实时通信与 RPC

- [ ] SSE、WebSocket、Socket.IO、gRPC、WebRTC、长轮询的选型依据（方向、浏览器支持、代理、扩展性） · 📡 [总览](../realtime/overview)
- [ ] SSE 的 `Last-Event-ID` 断线续传、代理缓冲问题、HTTP/1.1 下 6 连接上限 · 🧪 `sse-parser`
- [ ] 手写 WebSocket 握手与帧解析：掩码、分片、控制帧、关闭码 · 🧪 `ws-frame`
- [ ] WebSocket 背压：`bufferedAmount`、慢消费者驱逐、广播只序列化一次
- [ ] 实时消息的 seq + ack + 补发 + 幂等；“补发不全”时如何全量同步
- [ ] Socket.IO 的 ACK、连接状态恢复、Redis 适配器与粘性会话为何必需
- [ ] gRPC 四种调用、deadline 传递、状态码与重试、为何需要客户端负载均衡
- [ ] WebRTC 信令流程、ICE/STUN/TURN、为何多人会议用 SFU 而非 Mesh
- [ ] 百万长连接：fd/内核参数、Pub/Sub 扇出、优雅发布与重连风暴防御 · 📡 [生产实践](../realtime/production)

## 工程化与架构

- [ ] 分层与依赖方向；如何做依赖注入
- [ ] 统一错误处理与错误码设计
- [ ] 缓存穿透/击穿/雪崩与解决方案 · 🧪 `cache-singleflight`
- [ ] 幂等设计；分布式锁的问题；Outbox 模式 · 🛒 [下单](../mainline/ordering)、[Outbox](../mainline/outbox)
- [ ] 限流算法对比
- [ ] 如何估算容量与实例数
- [ ] 模块化单体与微服务拆分时机
- [ ] OWASP：越权、SSRF、原型污染、ReDoS 的防护 · 🧪 `security`

## 数据与一致性

- [ ] 用条件更新（`UPDATE ... WHERE stock >= ?`）与事务防止超卖，并用并发测试证明 · 🛒 [下单](../mainline/ordering)
- [ ] 幂等键的作用域、请求指纹、“处理中”状态与只缓存成功结果 · 🛒 [下单](../mainline/ordering)
- [ ] 订单状态机；并发支付与取消只有一个成功 · 🛒 [状态机](../mainline/state-machine)
- [ ] 可回滚的数据库迁移（expand/contract）与迁移校验和 · 🛒 [数据层](../mainline/data)
- [ ] 双写问题；Outbox + Inbox；为什么“恰好一次”其实是“至少一次 + 幂等” · 🛒 [Outbox](../mainline/outbox)
- [ ] 游标分页与 OFFSET 分页的区别 · 🛒 [数据层](../mainline/data)
- [ ] 前端如何配合幂等键（生命周期、何时换新键、哪些错误可重试） · 🛒 [前端协作](../mainline/frontend)

## 运维与排障

- [ ] 优雅关闭完整流程；Docker 中 PID 1 问题 · 🧪 `graceful-shutdown` · 🛒 [运维](../mainline/operations)
- [ ] liveness 与 readiness 的区别，为何 liveness 不应检查下游
- [ ] keepAliveTimeout 导致 502 的原理 · 🧪 `http-server`
- [ ] 内存泄漏定位步骤（三次快照对比 + Retainers）
- [ ] CPU 火焰图怎么读
- [ ] 事件循环延迟如何监控、多大算异常
- [ ] RED 指标、标签基数问题 · 🛒 `lib/metrics.js`
- [ ] OpenTelemetry 如何跨服务传递上下文

## 高频面试题（附思路）

1. **Node 为什么适合 I/O 密集？** 单线程事件循环 + 非阻塞 I/O，少量线程即可维持大量并发连接，无线程切换开销；CPU 密集会阻塞事件循环。
2. **如何让 Node 利用多核？** 多进程（cluster/PM2/多 Pod），CPU 任务用 worker_threads。
3. **服务内存一直涨怎么排查？** 先确认是否为泄漏（GC 后不回落）→ 区分堆内/堆外 → 快照对比 → Retainers → 修复验证。
4. **BFF 下游一个服务挂了，如何不影响页面？** 超时 + allSettled + 降级默认值 + 熔断 + 舱壁隔离 + 标记 degraded + 告警。
5. **如何保证接口幂等？** 幂等键 + Redis NX + 唯一索引 + 状态机条件更新。
6. **如何做到零停机发布？** 滚动更新 + readiness + preStop + SIGTERM 优雅关闭 + 向后兼容的迁移 + 灰度。
