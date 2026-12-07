// 实战：WebRTC 信令服务 + TURN 临时凭证
// 信令服务只负责“让两个浏览器交换 SDP 与 ICE 候选”，不解析也不修改它们；媒体流不经过 Node。
import { createHmac, randomUUID } from 'node:crypto'
import { WebSocketServer, rejectUpgrade } from './lib/ws.js'

/**
 * coturn `use-auth-secret` 模式（TURN REST API 草案）：
 *   username   = "<过期时间戳>:<用户 ID>"
 *   credential = base64(HMAC-SHA1(共享密钥, username))
 * TURN 服务器用同一个密钥校验，无需与业务服务通信；凭证到期自动失效，泄露的影响有限。
 */
export function turnCredentials(userId, { secret, ttlSec = 3600, urls = [], now = Date.now } = {}) {
  if (!secret) throw new Error('TURN secret is required')
  const expiry = Math.floor(now() / 1000) + ttlSec
  const username = `${expiry}:${userId}`
  const credential = createHmac('sha1', secret).update(username).digest('base64')
  return { urls, username, credential, ttl: ttlSec }
}

const ROOM_RE = /^[\w-]{1,64}$/

export function createSignalingService({ maxPeers = 2, maxPayload = 64 * 1024, heartbeatMs = 30_000, allowedOrigins } = {}) {
  const wss = new WebSocketServer({ maxPayload, heartbeatMs })
  const rooms = new Map() // room -> Map<peerId, ws>
  const stats = { relayed: 0, rejected: 0 }

  function handleUpgrade(req, socket, head) {
    const origin = req.headers.origin
    if (origin && allowedOrigins && !allowedOrigins.includes(origin)) return rejectUpgrade(socket, 403, 'Forbidden origin')
    wss.handleUpgrade(req, socket, head, onConnection)
  }

  function send(ws, payload) {
    ws.send(JSON.stringify(payload))
  }

  function onConnection(ws) {
    const peerId = randomUUID()
    let room = null

    ws.on('message', (data, isBinary) => {
      if (isBinary) return
      let msg
      try {
        msg = JSON.parse(data)
      } catch {
        return send(ws, { type: 'error', code: 'BAD_JSON' })
      }
      switch (msg?.type) {
        case 'join': {
          if (room) return send(ws, { type: 'error', code: 'ALREADY_JOINED' })
          if (typeof msg.room !== 'string' || !ROOM_RE.test(msg.room)) return send(ws, { type: 'error', code: 'BAD_ROOM' })
          const peers = rooms.get(msg.room) ?? new Map()
          if (peers.size >= maxPeers) {
            stats.rejected++
            return send(ws, { type: 'error', code: 'ROOM_FULL' })
          }
          room = msg.room
          rooms.set(room, peers)
          // 新人收到已有成员列表并作为“发起方”向他们发 offer；已有成员只需等待
          send(ws, { type: 'joined', room, peerId, peers: [...peers.keys()] })
          for (const other of peers.values()) send(other, { type: 'peer-joined', peerId })
          peers.set(peerId, ws)
          return
        }
        case 'signal': {
          // 只在同一房间内转发，且由服务端填写 from，防止伪造身份
          const target = room && rooms.get(room)?.get(msg.to)
          if (!target) return send(ws, { type: 'error', code: 'PEER_NOT_FOUND' })
          stats.relayed++
          return send(target, { type: 'signal', from: peerId, data: msg.data })
        }
        case 'leave':
          return leave()
        default:
          return send(ws, { type: 'error', code: 'UNKNOWN_TYPE' })
      }
    })

    function leave() {
      if (!room) return
      const peers = rooms.get(room)
      peers.delete(peerId)
      for (const other of peers.values()) send(other, { type: 'peer-left', peerId })
      if (peers.size === 0) rooms.delete(room)
      room = null
    }

    ws.on('close', leave)
  }

  return {
    wss,
    stats,
    handleUpgrade,
    close() {
      wss.close(1001, 'server restarting')
    },
  }
}
