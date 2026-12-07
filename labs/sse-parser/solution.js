// 参考答案：SSE 事件序列化与增量解析（HTML Living Standard §9.2 Server-sent events）

export function formatEvent({ id, event, data, retry, comment } = {}) {
  let out = ''
  if (comment !== undefined) out += `: ${String(comment).replace(/[\r\n]+/g, ' ')}\n`
  if (id !== undefined) {
    const s = String(id)
    if (/[\r\n\0]/.test(s)) throw new TypeError('id must not contain CR/LF/NUL')
    out += `id: ${s}\n`
  }
  if (event !== undefined) {
    const s = String(event)
    if (/[\r\n]/.test(s)) throw new TypeError('event must not contain CR/LF')
    out += `event: ${s}\n`
  }
  if (retry !== undefined) out += `retry: ${Math.max(0, Math.floor(retry))}\n`
  if (data !== undefined) {
    const text = typeof data === 'string' ? data : JSON.stringify(data)
    for (const line of text.split(/\r\n|\r|\n/)) out += `data: ${line}\n`
  }
  return out + '\n'
}

export class SseParser {
  #decoder = new TextDecoder('utf-8')
  #buffer = ''
  #first = true
  #pendingCR = false
  #data = []
  #event = ''
  #events = []
  lastEventId = ''
  retry = undefined

  push(chunk) {
    let text = typeof chunk === 'string' ? chunk : this.#decoder.decode(chunk, { stream: true })
    if (this.#first && text.length) {
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
      this.#first = false
    }
    if (this.#pendingCR && text.length) {
      if (text.startsWith('\n')) text = text.slice(1)
      this.#pendingCR = false
    }
    this.#buffer += text
    const buf = this.#buffer
    let start = 0
    for (let i = 0; i < buf.length; i++) {
      const c = buf[i]
      if (c !== '\n' && c !== '\r') continue
      const line = buf.slice(start, i)
      if (c === '\r') {
        if (i + 1 === buf.length) this.#pendingCR = true
        else if (buf[i + 1] === '\n') i++
      }
      start = i + 1
      this.#line(line)
    }
    this.#buffer = buf.slice(start)
    return this.#events.splice(0)
  }

  #line(line) {
    if (line === '') return this.#dispatch()
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    switch (field) {
      case 'data':
        this.#data.push(value)
        break
      case 'event':
        this.#event = value
        break
      case 'id':
        if (!value.includes('\0')) this.lastEventId = value
        break
      case 'retry':
        if (/^\d+$/.test(value)) this.retry = Number(value)
        break
    }
  }

  #dispatch() {
    const data = this.#data
    const event = this.#event || 'message'
    this.#data = []
    this.#event = ''
    if (!data.length) return
    this.#events.push({ event, data: data.join('\n'), id: this.lastEventId })
  }
}
