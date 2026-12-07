// 实验：SSE 事件序列化与增量解析
// 目标：实现 formatEvent 与 SseParser，详见同目录 README.md

/**
 * 把事件序列化为 text/event-stream 文本块（以空行结尾）。
 * @param {{ id?: string|number, event?: string, data?: unknown, retry?: number, comment?: string }} e
 * @returns {string}
 */
export function formatEvent({ id, event, data, retry, comment } = {}) {
  // TODO: comment → ": xxx\n"（换行替换为空格）
  // TODO: id / event 含换行时抛 TypeError（否则可注入伪造事件）；id 也不能含 NUL
  // TODO: retry → "retry: <非负整数>\n"
  // TODO: data 非字符串时 JSON.stringify；多行 data 拆成多个 "data: " 行
  // TODO: 以一个空行结束
  throw new Error('TODO: 实现 formatEvent')
}

/**
 * 增量 SSE 解析器：push(chunk) 返回本次完成的事件 { event, data, id }[]。
 * chunk 可以是 string 或 Uint8Array（UTF-8 多字节字符可能被切开）。
 */
export class SseParser {
  lastEventId = ''
  retry = undefined

  push(chunk) {
    // TODO: 解码字节（注意 stream: true），去掉流开头的 BOM
    // TODO: 行结束符可以是 CRLF / LF / CR；CRLF 可能被拆到两个 chunk 里
    // TODO: 空行 → 派发事件；以 ":" 开头 → 注释；"field: value" 冒号后的第一个空格要去掉
    // TODO: data 多行用 "\n" 拼接；event 默认 "message"；id 持久化（含 NUL 则忽略）；retry 只接受纯数字
    // TODO: 没有 data 的事件块不派发
    throw new Error('TODO: 实现 SseParser.push')
  }
}
