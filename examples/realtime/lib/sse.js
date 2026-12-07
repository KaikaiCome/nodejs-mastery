// 零依赖 SSE（Server-Sent Events）工具：服务端 Hub（断线续传、心跳、慢消费者剔除）+ 客户端流式解析器。
// 规范：https://html.spec.whatwg.org/multipage/server-sent-events.html

/** 把一个事件序列化为 SSE 文本。data 中的换行会被拆成多行 data:，id/event 不允许包含换行。 */
export function formatEvent({ id, event, data, retry, comment } = {}) {
  let out = ''
  if (comment !== undefined) out += `: ${String(comment).replace(/[\r\n]+/g, ' ')}\n`
  for (const [name, value] of [['id', id], ['event', event]]) {
    if (value === undefined) continue
    const s = String(value)
    if (/[\r\n]/.test(s)) throw new TypeError(`${name} must not contain newlines`)
    if (name === 'id' && s.includes('\0')) throw new TypeError('id must not contain NUL')
    out += `${name}: ${s}\n`
  }
  if (retry !== undefined) out += `retry: ${Math.max(0, Math.floor(retry))}\n`
  if (data !== undefined) {
    const text = typeof data === 'string' ? data : JSON.stringify(data)
    for (const line of text.split(/\r\n|\r|\n/)) out += `data: ${line}\n`
  }
  return out + '\n'
}

/**
 * SSE 广播中心。
 * - 每条事件分配单调递增 id，并保存在有界环形历史中；
 * - 客户端重连时带上 Last-Event-ID，服务端补发其后的事件；历史不够则发送 reset 事件让客户端全量刷新；
 * - 心跳注释行防止代理/LB 因空闲断开连接，并让服务端及时发现死连接；
 * - 慢消费者（写缓冲超过阈值）被主动断开，它重连后通过 Last-Event-ID 自愈，而不是拖垮整个进程的内存。
 */
export class SseHub {
  #seq = 0
  #history = []
  #clients = new Set()
  #heartbeat

  constructor({ historySize = 1000, heartbeatMs = 15_000, maxBufferedBytes = 256 * 1024, retryMs = 3000 } = {}) {
    this.historySize = historySize
    this.maxBufferedBytes = maxBufferedBytes
    this.retryMs = retryMs
    this.stats = { published: 0, evicted: 0, replayed: 0 }
    this.#heartbeat = setInterval(() => this.#broadcastRaw(': ping\n\n'), heartbeatMs)
    this.#heartbeat.unref()
  }

  get size() {
    return this.#clients.size
  }

  get lastId() {
    return this.#seq
  }

  /** 接管一个 HTTP 请求，把它变成 SSE 流。filter 用于按用户/主题过滤事件。 */
  subscribe(req, res, { filter = () => true, lastEventId } = {}) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      // no-transform：阻止中间代理压缩/改写；SSE 被 gzip 后会因缓冲而失去实时性
      'Cache-Control': 'no-cache, no-transform',
      // Nginx 默认会缓冲响应，这个头可逐请求关闭
      'X-Accel-Buffering': 'no',
      ...(req.httpVersionMajor === 1 ? { Connection: 'keep-alive' } : {}),
    })
    req.socket.setNoDelay(true)
    req.socket.setTimeout(0)

    const client = { res, filter }
    res.write(formatEvent({ retry: this.retryMs, comment: 'connected' }))

    const from = Number(lastEventId ?? req.headers['last-event-id'])
    if (Number.isInteger(from) && from >= 0 && from < this.#seq) {
      const oldest = this.#history[0]?.id ?? this.#seq + 1
      if (from + 1 < oldest) {
        // 断开太久，缺失的事件已被淘汰：告诉客户端放弃增量，重新拉取全量状态
        res.write(formatEvent({ id: this.#seq, event: 'reset', data: { reason: 'history-truncated' } }))
      } else {
        for (const e of this.#history) {
          if (e.id > from && filter(e)) {
            res.write(e.wire)
            this.stats.replayed++
          }
        }
      }
    }

    this.#clients.add(client)
    const cleanup = () => this.#clients.delete(client)
    res.on('close', cleanup)
    return () => {
      cleanup()
      res.end()
    }
  }

  publish(event, data) {
    const id = ++this.#seq
    const entry = { id, event, data, wire: formatEvent({ id, event, data }) }
    this.#history.push(entry)
    if (this.#history.length > this.historySize) this.#history.shift()
    this.stats.published++
    for (const client of this.#clients) {
      if (client.filter(entry)) this.#write(client, entry.wire)
    }
    return id
  }

  #broadcastRaw(text) {
    for (const client of this.#clients) this.#write(client, text)
  }

  #write(client, text) {
    const { res } = client
    if (res.writableLength > this.maxBufferedBytes) {
      this.#clients.delete(client)
      this.stats.evicted++
      res.destroy()
      return
    }
    res.write(text)
  }

  close() {
    clearInterval(this.#heartbeat)
    for (const { res } of this.#clients) res.end()
    this.#clients.clear()
  }
}

/**
 * 解析 SSE 字节流（fetch 的 response.body 或任意 AsyncIterable<Uint8Array|string>），逐个产出事件。
 * 与 EventSource 相比，fetch + 解析器可以用 POST、自定义请求头（Authorization）和 AbortController。
 */
export async function* parseSse(stream) {
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let first = true
  let data = []
  let event = ''
  let id
  let lastEventId = ''
  let pendingCR = false

  function* processLine(line) {
    if (line === '') {
      if (id !== undefined) lastEventId = id
      id = undefined
      if (data.length) yield { event: event || 'message', data: data.join('\n'), id: lastEventId }
      data = []
      event = ''
      return
    }
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') data.push(value)
    else if (field === 'event') event = value
    else if (field === 'id' && !value.includes('\0')) id = value
    // retry 字段只影响自动重连间隔；本解析器不负责重连，忽略即可。其余未知字段按规范忽略。
  }

  for await (const chunk of stream) {
    let text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    if (first && text.length) {
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
      first = false
    }
    // 上一块以 CR 结尾而这一块以 LF 开头：CRLF 被拆开了，跳过这个 LF
    if (pendingCR && text.length) {
      if (text.startsWith('\n')) text = text.slice(1)
      pendingCR = false
    }
    buffer += text
    let start = 0
    for (let i = 0; i < buffer.length; i++) {
      const c = buffer[i]
      if (c !== '\n' && c !== '\r') continue
      const line = buffer.slice(start, i)
      if (c === '\r') {
        if (i + 1 === buffer.length) pendingCR = true
        else if (buffer[i + 1] === '\n') i++
      }
      start = i + 1
      yield* processLine(line)
    }
    buffer = buffer.slice(start)
  }
}
