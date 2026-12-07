# WebRTC 精通：信令、NAT 穿透与媒体架构

WebRTC 让两个浏览器**直接**交换音视频和任意数据，传输层基于 UDP，延迟可以做到 100~300ms。但“直接”是有代价的：建立连接需要**信令服务**交换描述信息，需要 **STUN** 发现公网地址，在对称 NAT 和企业防火墙后面还需要 **TURN** 中继，多人场景则需要 **SFU** 媒体服务器。Node.js 在其中通常扮演**信令服务器**和**凭证颁发者**的角色，也可以运行 SFU（mediasoup）。

> 本章代码：[`signaling.js`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime/signaling.js)（信令服务 + TURN 临时凭证）、[`public/webrtc.html`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime/public/webrtc.html)（Perfect Negotiation、DataChannel、ICE restart、getStats）。
> 运行 `npm run realtime`，在**两个浏览器标签页**中打开 <http://127.0.0.1:3100/webrtc.html>，输入相同的房间名。

## 1. 架构全景

```text
             ┌─────────── 信令（WebSocket，你自己实现）───────────┐
             │       SDP offer/answer、ICE candidates              │
       ┌─────┴─────┐                                       ┌──────┴────┐
       │ Browser A │ ══════ 媒体 / 数据（UDP，DTLS-SRTP）══════ │ Browser B │
       └─────┬─────┘           ▲ 直连失败时经 TURN 中继          └──────┬────┘
             │                 │                                      │
             ├──── STUN：我的公网地址是什么？ ────┐                   │
             └──── TURN：帮我中继 ──────────── [coturn] ──────────────┘
```

| 组件 | 作用 | 谁提供 |
| --- | --- | --- |
| 信令 | 交换 SDP 和 ICE 候选。**WebRTC 规范故意没有定义信令**，可以用 WebSocket、HTTP、甚至复制粘贴 | 你（本例：WebSocket） |
| STUN | 告诉客户端它的公网 IP:端口（server reflexive 地址） | 公共服务器或自建 coturn |
| TURN | 直连失败时中继所有流量 | 自建 coturn / 云服务（**带宽成本高**） |
| SFU | 多人会议时转发媒体流 | mediasoup、LiveKit、Janus、Pion |

## 2. SDP：会话描述

SDP（Session Description Protocol）描述“我能收发什么、怎么连接我”：

```text
v=0
o=- 4611731400430051336 2 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0 1                         ← 所有媒体复用一个传输通道
a=extmap-allow-mixed
m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9 0 8   ← 音频，支持的编码（payload type）
a=mid:0
a=ice-ufrag:EsAw                           ← ICE 凭证
a=ice-pwd:bP+XJMM09aR8AiX1jdukzR6Y
a=fingerprint:sha-256 7B:8B:...            ← DTLS 证书指纹（用于防中间人）
a=setup:actpass                            ← DTLS 角色协商
a=rtpmap:111 opus/48000/2
a=fmtp:111 minptime=10;useinbandfec=1
m=video 9 UDP/TLS/RTP/SAVPF 96 97 98 ...
a=rtpmap:96 VP8/90000
a=rtcp-fb:96 nack pli                      ← 丢包重传、请求关键帧
a=simulcast:send f;h;q                     ← 联播：同时发送 3 种分辨率
m=application 9 UDP/DTLS/SCTP webrtc-datachannel
```

**Offer/Answer 模型**：一方创建 offer（我的能力），另一方根据自己的能力创建 answer（我们协商的结果）。任何一方增删轨道（打开摄像头、共享屏幕），都要**重新协商**一轮。

**安全要点**：SDP 中的 `a=fingerprint` 是 DTLS 证书指纹。谁能篡改信令，谁就能替换指纹，实施中间人攻击。所以**信令通道必须加密（wss://）并经过鉴权**，信令服务器必须防止用户伪造发送者身份（本例由服务端填写 `from` 字段）。

## 3. ICE 与 NAT 穿透

ICE（Interactive Connectivity Establishment）收集所有可能的地址（**候选**），两两配对，逐个做连通性检查，选出最优的一对。

| 候选类型 | 来源 | 说明 |
| --- | --- | --- |
| `host` | 本机网卡地址 | 同一局域网内直连。浏览器默认用 mDNS（`xxxx.local`）隐藏真实内网 IP |
| `srflx`（server reflexive） | STUN 服务器看到的地址 | NAT 映射后的公网地址，用于 **UDP 打洞** |
| `prflx`（peer reflexive） | 连通性检查过程中发现 | |
| `relay` | TURN 服务器分配的地址 | 兜底：所有流量经服务器中转 |

### NAT 类型决定能否打洞

| NAT 类型 | 映射行为 | P2P 是否可行 |
| --- | --- | --- |
| 完全锥形 / 受限锥形 / 端口受限锥形（Endpoint-Independent Mapping） | 同一内网端口向任何目标发送，都映射到**同一个**公网端口 | ✅ STUN 打洞通常成功 |
| **对称 NAT**（Endpoint-Dependent Mapping） | 每个目标映射到**不同的**公网端口，STUN 看到的端口对对端无效 | ❌ 两端都是对称 NAT 时基本只能走 TURN |

经验数据：在全球用户中，大约 **15%~20%** 的连接需要 TURN 中继。企业网络中这个比例更高，很多企业防火墙只放行 TCP 443。所以生产环境中 **TURN 是必需品，不是可选项**，并且要同时提供：

```js
iceServers: [
  { urls: 'stun:turn.example.com:3478' },
  { urls: ['turn:turn.example.com:3478?transport=udp', 'turn:turn.example.com:3478?transport=tcp'], username, credential },
  { urls: 'turns:turn.example.com:443?transport=tcp', username, credential }, // 穿透只允许 443 的防火墙
]
```

### Trickle ICE

候选是**逐个**收集的（host 立即可得，srflx 需要一次 STUN 往返，relay 需要向 TURN 分配地址）。Trickle ICE 让候选一产生就通过信令发送给对端，而不是等全部收集完。这能把连接建立时间从几秒缩短到几百毫秒：

```js
pc.onicecandidate = ({ candidate }) => signal({ candidate })
```

## 4. TURN 临时凭证：Node 服务的职责

TURN 服务器会消耗大量带宽（中继的是**全部**媒体流量）。如果凭证泄露，任何人都可以用你的 TURN 服务器转发流量。所以**绝不能把静态的 TURN 用户名密码写在前端代码里**。

标准做法是 coturn 的 `use-auth-secret` 模式（TURN REST API 草案）：业务服务器与 TURN 服务器共享一个密钥，为每个用户签发**有时效**的凭证：

```js
export function turnCredentials(userId, { secret, ttlSec = 3600, urls = [], now = Date.now } = {}) {
  const expiry = Math.floor(now() / 1000) + ttlSec
  const username = `${expiry}:${userId}`                                    // 过期时间戳:用户 ID
  const credential = createHmac('sha1', secret).update(username).digest('base64') // HMAC-SHA1
  return { urls, username, credential, ttl: ttlSec }
}
```

coturn 配置：

```ini
listening-port=3478
tls-listening-port=443
use-auth-secret
static-auth-secret=<与 Node 服务共享的密钥>
realm=example.com
# 安全：禁止中继到内网地址，否则 TURN 会变成访问你内网的 SSRF 跳板
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
no-multicast-peers
```

TURN 服务器无需调用业务服务器，只用同一个密钥验证 HMAC，并检查时间戳没有过期。`denied-peer-ip` 这部分容易被忽视，它和[安全章节](../engineering/security)中的 SSRF 防护是同一类问题。

## 5. 信令服务器

[`signaling.js`](https://github.com/KaikaiCome/nodejs-mastery/blob/main/examples/realtime/signaling.js) 只做一件事：**在同一房间的对等方之间转发消息**，不解析也不修改 SDP。

```js
case 'join': {
  const peers = rooms.get(msg.room) ?? new Map()
  if (peers.size >= maxPeers) return send(ws, { type: 'error', code: 'ROOM_FULL' })
  // 新加入者收到已有成员列表，并作为“发起方”向他们发 offer；已有成员只需等待
  send(ws, { type: 'joined', room, peerId, peers: [...peers.keys()] })
  for (const other of peers.values()) send(other, { type: 'peer-joined', peerId })
  peers.set(peerId, ws)
}
case 'signal': {
  // 只在同一房间内转发，且由服务端填写 from，防止伪造身份
  const target = room && rooms.get(room)?.get(msg.to)
  if (!target) return send(ws, { type: 'error', code: 'PEER_NOT_FOUND' })
  return send(target, { type: 'signal', from: peerId, data: msg.data })
}
```

生产环境还需要：

- **鉴权**：本例为了演示简洁省略了，生产中应和聊天服务一样使用一次性票据，并校验用户是否有权加入该房间；
- 多实例部署时，同一房间的两个人可能连在不同的实例上，需要通过 Pub/Sub 转发信令（或者按房间路由到同一实例）；
- 信令消息量很小，但对**延迟**敏感（影响通话建立时间）。

## 6. Perfect Negotiation：正确处理重新协商

两端可能**同时**发起 offer（例如双方同时打开摄像头），这叫 **glare**。处理不好会导致信令状态机错乱、连接卡死。W3C 推荐的 [Perfect Negotiation](https://w3c.github.io/webrtc-pc/#perfect-negotiation-example) 模式为两端分配不同角色：

- **礼貌方（polite）**：发生冲突时，回滚自己的 offer，接受对方的；
- **不礼貌方（impolite）**：发生冲突时，忽略对方的 offer。

```js
polite = myId < peerId // 任意规则，只要双方结论一致即可

pc.onnegotiationneeded = async () => {
  try {
    makingOffer = true
    await pc.setLocalDescription() // 无参调用：根据当前状态自动生成 offer
    signal({ description: pc.localDescription })
  } finally {
    makingOffer = false
  }
}

async function onSignal({ description, candidate }) {
  if (description) {
    const offerCollision = description.type === 'offer' && (makingOffer || pc.signalingState !== 'stable')
    ignoreOffer = !polite && offerCollision
    if (ignoreOffer) return
    await pc.setRemoteDescription(description) // 礼貌方：这一步会隐式回滚自己的 offer
    if (description.type === 'offer') {
      await pc.setLocalDescription() // 自动生成 answer
      signal({ description: pc.localDescription })
    }
  } else if (candidate) {
    try {
      await pc.addIceCandidate(candidate)
    } catch (err) {
      if (!ignoreOffer) throw err // 被忽略的 offer 的候选会失败，属于正常情况
    }
  }
}
```

这个模式的好处是：**任何时候任何一方都可以随意增删轨道**，协商逻辑完全对称，不需要“谁是呼叫方”的特殊分支。

### 网络切换：ICE restart

用户从 Wi-Fi 切到 4G 时，原来的候选对全部失效，`iceConnectionState` 变为 `disconnected`，然后变为 `failed`。调用 `pc.restartIce()` 会触发 `negotiationneeded`，用新的 ICE 凭证重新收集候选，在**不中断媒体会话**的情况下恢复连接：

```js
pc.oniceconnectionstatechange = () => {
  if (pc.iceConnectionState === 'failed') pc.restartIce()
}
```

## 7. 安全传输：DTLS-SRTP 与 SCTP

WebRTC **强制加密**，无法关闭：

- **媒体**：DTLS 握手（基于 UDP 的 TLS）交换密钥，然后使用 **SRTP** 加密 RTP 包。DTLS 证书的指纹通过 SDP 交换，从而把加密通道与信令的身份绑定在一起。
- **数据**：DataChannel 使用 **SCTP over DTLS**。SCTP 支持多个流（每个 DataChannel 是一个流），并可以按通道配置可靠性：

```js
// 可靠、有序（默认，类似 TCP）：聊天、文件传输
pc.createDataChannel('chat', { negotiated: true, id: 0 })
// 不可靠、无序（类似 UDP）：游戏状态同步、光标位置；丢了就丢了，不会阻塞后续数据
pc.createDataChannel('state', { ordered: false, maxRetransmits: 0 })
// 部分可靠：最多重传 500ms
pc.createDataChannel('telemetry', { ordered: false, maxPacketLifeTime: 500 })
```

`negotiated: true, id: 0` 表示双方用相同的 id **各自创建**通道，避免了“由谁创建、另一方在 `ondatachannel` 中接收”的不对称逻辑。

DataChannel 同样需要背压控制：检查 `dc.bufferedAmount`，配合 `bufferedAmountLowThreshold` 和 `onbufferedamountlow` 事件，否则发送大文件时会把整个文件读进内存，甚至导致通道关闭。

## 8. 多人架构：Mesh、SFU、MCU

| 架构 | 原理 | 上行带宽（每人） | 服务器负载 | 适用规模 |
| --- | --- | --- | --- | --- |
| **Mesh** | 每两个人之间都建立 P2P 连接 | (N-1) 路 | 仅信令 | 2~4 人 |
| **SFU**（Selective Forwarding Unit） | 每人上行 1 路给服务器，服务器**转发**（不解码）给其他人 | 1 路（联播时为 2~3 路） | 转发带宽，CPU 低 | **主流方案**，几人到几百人 |
| **MCU**（Multipoint Control Unit） | 服务器**解码、混合、重新编码**成一路 | 1 路 | 极高（转码） | 低端设备、需要合流录制、对接传统设备 |

以 9 人视频会议、每路 1Mbps 为例，Mesh 架构下每个人的上行带宽为 8Mbps，同时需要编码 8 次。这在大多数家庭网络和手机上都是不可接受的。

### SFU 的关键技术

- **Simulcast（联播）**：发送端同时编码 3 种分辨率（例如 1080p / 540p / 270p），SFU 根据每个接收者的带宽和窗口大小**选择转发哪一层**。不需要转码，就能适配不同的接收者。
- **SVC（可伸缩视频编码）**：一路码流内分层（VP9 / AV1 支持），SFU 丢弃高层即可降级，比 simulcast 更节省上行带宽。
- **带宽估计**（Transport-wide CC、GCC）：根据丢包和延迟变化估计可用带宽，动态调整码率。
- **NACK / PLI / FEC**：丢包重传、请求关键帧、前向纠错。
- **Last-N / 主讲人检测**：大型会议只转发最活跃的 N 个视频流。

### Node.js 生态

| 方案 | 说明 |
| --- | --- |
| [mediasoup](https://mediasoup.org/) | **Node.js 控制面 + C++ 媒体 worker**，高性能 SFU 库。你自己设计信令和房间逻辑，灵活度最高 |
| [LiveKit](https://livekit.io/) | Go 实现的完整 SFU 平台，提供 Node 服务端 SDK（签发 token、管理房间），开箱即用 |
| Janus / Jitsi | 成熟的开源方案 |
| `@roamhq/wrtc` / `werift` | 在 Node 中运行 WebRTC 端点（录制、机器人、服务端 AI 语音代理） |

mediasoup 的架构很好地体现了 Node 的定位：**Node 负责信令、房间、鉴权和编排，CPU 和网络密集的媒体转发交给 C++ worker 进程**（每个 CPU 核心一个 worker）。这和[事件循环](../core/event-loop)章节中“不要阻塞主线程”的原则一致。

## 9. 可观测性：getStats

```js
const report = await pc.getStats()
for (const s of report.values()) {
  if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') {
    const local = report.get(s.localCandidateId)
    const remote = report.get(s.remoteCandidateId)
    console.log(local.candidateType, remote.candidateType, s.currentRoundTripTime)
  }
}
```

需要关注的指标：

| 指标 | 来源 | 说明 |
| --- | --- | --- |
| 候选类型 | `candidate-pair` → `local/remote candidate` | `relay` 比例过高 → TURN 成本高，检查 STUN 配置 |
| RTT | `currentRoundTripTime` | 端到端延迟 |
| 丢包率 | `inbound-rtp.packetsLost` | > 5% 时通话质量明显下降 |
| 抖动 | `inbound-rtp.jitter` | |
| 帧率 / 分辨率 | `inbound-rtp.framesPerSecond`、`frameWidth` | 是否被降级 |
| 质量受限原因 | `outbound-rtp.qualityLimitationReason` | `bandwidth` / `cpu` |
| 连接建立时间 | 自己埋点 | 从 join 到 `connected` 的耗时 |

生产中会定期采集 `getStats` 并上报到服务端，形成通话质量看板。Chrome 的 `chrome://webrtc-internals` 是本地调试的利器。

## 10. 何时不该用 WebRTC

- **一对多直播**（数万观众）：用 HLS / LL-HLS / DASH（CDN 分发，延迟 2~10 秒）。需要低延迟时用 WebRTC 级联 SFU，或者 **WHIP/WHEP**（基于 HTTP 的 WebRTC 推拉流标准）。
- **服务器与客户端之间的普通数据传输**：WebSocket 简单得多。WebRTC 的 DataChannel 只在需要 P2P 或不可靠传输时才有优势。
- **未来趋势**：**WebTransport**（基于 HTTP/3 / QUIC）为客户端-服务器场景提供了不可靠数据报和多路流，能覆盖很多以前只能用 DataChannel 的场景，而且部署成本远低于 WebRTC。

## 练习

1. 在两台不同网络的设备上测试（例如电脑 + 手机 4G），在 `chrome://webrtc-internals` 中观察候选类型。用 Docker 部署 coturn，配置 `TURN_SECRET`，强制 `iceTransportPolicy: 'relay'` 验证中继能否工作。
2. 给信令服务加上鉴权：复用聊天服务的一次性票据，并检查用户是否有权加入房间。
3. 实现基于 DataChannel 的 P2P 文件传输：分块（16KB）发送，用 `bufferedAmountLowThreshold` 实现背压，接收方校验 SHA-256。
4. 在页面中加入摄像头：`getUserMedia` + `addTrack`，验证 Perfect Negotiation 能处理双方同时开启摄像头的情况。
5. 使用 mediasoup 搭建一个 3 人会议的 SFU（Router、WebRtcTransport、Producer、Consumer）。

## 面试题

1. WebRTC 建立连接的完整流程是什么？信令服务器的作用是什么？为什么 WebRTC 标准没有定义信令？
2. STUN 和 TURN 有什么区别？什么情况下必须使用 TURN？如何防止 TURN 凭证被滥用？
3. 什么是对称 NAT？为什么它会让 P2P 打洞失败？
4. Mesh、SFU、MCU 的区别是什么？10 人视频会议你会选哪种架构？什么是 simulcast？
5. WebRTC 如何保证传输安全？信令被篡改会有什么后果？
6. DataChannel 的可靠性可以如何配置？游戏状态同步应该怎么配置，为什么？
7. 用户从 Wi-Fi 切换到 4G 时，WebRTC 连接会发生什么？如何恢复？
