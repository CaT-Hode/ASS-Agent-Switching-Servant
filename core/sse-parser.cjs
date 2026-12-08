// Complete bounded SSE frames; CR, LF and split CRLF share one parser.
const { assertTaskOutcome } = require('./task-outcome.cjs');
const streamOutcome = { layer: 'stream' };
class SseParser {
  constructor(limit = 16 * 1024 * 1024) {
    this.decoder = new TextDecoder(); this.limit = limit;
    this.line = ''; this.lines = []; this.size = 0; this.cr = false;
  }
  feed(bytes, done = false, terminal) {
    if (this.ended) return [];
    const text = done ? this.decoder.decode() : this.decoder.decode(bytes, { stream: true });
    const frames = [], endings = /\r\n?|\n/g;
    let start = this.cr && text[0] === '\n' ? 1 : 0;
    endings.lastIndex = start;
    let match;
    while ((match = endings.exec(text)) !== null) {
      const span = text.slice(start, match.index);
      start = endings.lastIndex;
      this.size += Buffer.byteLength(span) + 1;
      if (this.size > this.limit) throw Error('上游 SSE 单个事件超过限制');
      if (this.line || span) { this.lines.push(this.line + span); this.line = ''; continue; }
      const lines = this.lines; this.lines = []; this.size = 0;
      let data, type;
      for (const line of lines) {
        if (line.startsWith('data:')) {
          const value = line.slice(line[5] === ' ' ? 6 : 5);
          data = data === undefined ? value : data + '\n' + value;
        } else if (type === undefined && line.startsWith('event:')) type = line.slice(line[6] === ' ' ? 7 : 6);
      }
      if (!data) continue;
      let event;
      try { event = data === '[DONE]' ? { done: true } : JSON.parse(data); }
      catch { throw Error('上游 SSE 事件不是有效 JSON'); }
      if (!event || typeof event !== 'object' || Array.isArray(event)) throw Error('上游 SSE 事件格式无效');
      assertTaskOutcome(event, streamOutcome);
      if (type === 'error' || type === 'response.failed') throw Error('上游流返回失败事件，请检查供应商状态或模型参数');
      frames.push({ event, raw: lines.join('\n') + '\n\n' });
      if (terminal?.(event)) { this.ended = true; break; }
    }
    if (!this.ended && text) {
      const tail = text.slice(start);
      this.size += Buffer.byteLength(tail);
      if (this.size > this.limit) throw Error('上游 SSE 单个事件超过限制');
      this.line += tail;
      this.cr = text.endsWith('\r');
    }
    if (done && !this.ended && (this.line || this.lines.some(l => !l.startsWith(':')))) throw Error('上游 SSE 事件未完整结束');
    return frames;
  }
}
module.exports = { SseParser };
