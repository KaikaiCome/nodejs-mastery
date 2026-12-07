// 实时通信综合示例：一个 HTTP 端口同时承载 SSE、WebSocket 聊天、WebRTC 信令与演示页面。
//   node examples/realtime/server.js   →  http://127.0.0.1:3100
import http from 'node:http'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { SseHub, formatEvent } from './lib/sse.js'
import { rejectUpgrade } from './lib/ws.js'
import { createChatService } from './chat.js'
import { createSignalingService, turnCredentials } from './signaling.js'

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public')
// 启动时读入白名单内的静态文件，避免路径穿越
const PAGES = Object.fromEntries(
  ['index.html', 'chat.html', 'sse.html', 'webrtc.html'].map((f) => [`/${f}`, readFileSync(path.join(publicDir, f))]),
)
PAGES['/'] = PAGES['/index.html']

const USER_RE = /^[\w-]{1,32}$/
const ANSWER = 'SSE 是基于 HTTP 的单向推送：服务端持续写 text/event-stream，浏览器逐条解析。它天然穿透代理、支持断线续传，是大模型流式输出的事实标准。'

class HttpError extends Error {
  constructor(status, code) {
    super(code)
    this.status = status
    this.code = code
  }
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

async function readJson(req, limit = 16 * 1024) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new HttpError(413, 'PAYLOAD_TOO_LARGE')
    chunks.push(chunk)
  }
  try {
    return chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}
  } catch {
    throw new HttpError(400, 'INVALID_JSON')
  }
}

/** 演示用鉴权：Authorization: Bearer <用户名>。真实系统在这里校验 session / JWT。 */
function authenticate(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')
  if (!m || !USER_RE.test(m[1])) throw new HttpError(401, 'UNAUTHORIZED')
  return m[1]
}

export function createRealtimeApp({
  allowedOrigins,
  turn = { secret: process.env.TURN_SECRET ?? 'dev-only-secret', urls: ['stun:stun.l.google.com:19302'] },
  tokenDelayMs = 80,
  chat: chatOptions = {},
  sse: sseOptions = {},
} = {}) {
  const chat = createChatService({ allowedOrigins, ...chatOptions })
  const signaling = createSignalingService({ allowedOrigins })
  const orders = new SseHub(sseOptions)
  const completions = { started: 0, completed: 0, aborted: 0 }

  const routes = {
    'POST /api/ticket': async (req, res) => {
      const user = authenticate(req)
      json(res, 200, { ticket: chat.issueTicket(user), expiresIn: 30 })
    },
    'GET /api/turn-credentials': async (req, res) => {
      const user = authenticate(req)
      json(res, 200, turnCredentials(user, turn))
    },
    'GET /sse/orders': async (req, res, url) => {
      const orderId = url.searchParams.get('orderId')
      orders.subscribe(req, res, {
        // EventSource 无法设置请求头，首连时允许用查询参数传入 lastEventId（重连时浏览器会自动带 Last-Event-ID 头）
        lastEventId: req.headers['last-event-id'] ?? url.searchParams.get('lastEventId') ?? undefined,
        filter: (e) => !orderId || e.data.orderId === orderId,
      })
    },
    'POST /api/orders/status': async (req, res) => {
      const { orderId, status } = await readJson(req)
      if (typeof orderId !== 'string' || typeof status !== 'string') throw new HttpError(400, 'BAD_REQUEST')
      const id = orders.publish('order.status', { orderId, status, at: new Date().toISOString() })
      json(res, 202, { id })
    },
    // 大模型式流式输出：POST + SSE 响应；客户端断开时立刻停止“生成”，不浪费下游算力
    'POST /api/completions': async (req, res) => {
      const { prompt } = await readJson(req)
      if (typeof prompt !== 'string' || !prompt) throw new HttpError(400, 'BAD_PROMPT')
      completions.started++
      const ac = new AbortController()
      res.on('close', () => {
        if (!res.writableFinished) ac.abort()
      })
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' })
      try {
        let i = 0
        for await (const token of generate(ANSWER, tokenDelayMs, ac.signal)) {
          // 尊重背压：write 返回 false 时等待 drain（客户端断开则随 abort 退出），否则慢客户端会让响应缓冲无限增长
          if (!res.write(formatEvent({ id: ++i, event: 'token', data: { token } }))) {
            await once(res, 'drain', { signal: ac.signal })
          }
        }
        res.end(formatEvent({ event: 'done', data: { tokens: i } }))
        completions.completed++
      } catch (err) {
        if (err.name !== 'AbortError') throw err
        completions.aborted++
      }
    },
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    try {
      if (req.method === 'GET' && PAGES[url.pathname]) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        return res.end(PAGES[url.pathname])
      }
      const handler = routes[`${req.method} ${url.pathname}`]
      if (!handler) throw new HttpError(404, 'NOT_FOUND')
      await handler(req, res, url)
    } catch (err) {
      if (res.headersSent) return res.destroy()
      if (err instanceof HttpError) return json(res, err.status, { code: err.code })
      console.error(err)
      json(res, 500, { code: 'INTERNAL' })
    }
  })

  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://localhost')
    if (pathname === '/ws/chat') return chat.handleUpgrade(req, socket, head)
    if (pathname === '/ws/signal') return signaling.handleUpgrade(req, socket, head)
    rejectUpgrade(socket, 404, 'Not Found')
  })

  server.realtime = { chat, signaling, orders, completions }

  /** 优雅关闭：停止接收新连接 → 通知长连接客户端（1001 / SSE 结束）→ 等待退出，超时强制 */
  server.shutdown = (timeoutMs = 5000) =>
    new Promise((resolve) => {
      server.close(() => resolve())
      chat.close()
      signaling.close()
      orders.close()
      server.closeIdleConnections()
      setTimeout(() => {
        server.closeAllConnections()
        resolve()
      }, timeoutMs).unref()
    })

  return server
}

// 模拟逐 token 生成；sleep 收到 abort 时抛出 AbortError，并自动清理定时器与监听器
async function* generate(text, delayMs, signal) {
  for (const token of text.match(/[\s\S]{1,4}/g)) {
    await sleep(delayMs, undefined, { signal })
    yield token
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 3100)
  const server = createRealtimeApp({ allowedOrigins: [`http://127.0.0.1:${port}`, `http://localhost:${port}`] })
  server.listen(port, '127.0.0.1', () => console.log(`realtime demo: http://127.0.0.1:${port}`))
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, async () => {
      console.log(`${sig} received, draining realtime connections...`)
      await server.shutdown()
      process.exit(0)
    })
  }
}
