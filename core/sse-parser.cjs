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
    // Some gateways omit the blank line after a complete terminal JSON event.
    // Flush only a verified terminal frame at EOF, never a partial tool delta.
    const pending = done && (this.line || this.lines.length);
    const text = done ? this.decoder.decode() + (pending ? '\n\n\n' : '') : this.decoder.decode(bytes, { stream: true });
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
      if (pending && !terminal?.(event)) throw Error('上游 SSE 事件未完整结束');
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

// Some Responses-compatible gateways send the tool identity on
// response.output_item.added, then omit it from the terminal item snapshots.
// Keep the identity and streamed arguments for the lifetime of one stream so
// each terminal snapshot stays consistent with the tool item introduced earlier.
class ResponseToolStreamState {
  constructor() {
    this.itemsById = new Map();
    this.itemsByIndex = new Map();
  }
  find(id, index) {
    return (id ? this.itemsById.get(id) : undefined) ||
      (Number.isInteger(index) ? this.itemsByIndex.get(index) : undefined);
  }
  remember(state, id, index) {
    if (id) this.itemsById.set(id, state);
    if (Number.isInteger(index)) this.itemsByIndex.set(index, state);
  }
  item(item, index) {
    if (item?.type !== 'function_call') return item;
    const state = this.find(item.id, index) || { item: {}, argumentsDelta: '' };
    const previous = state.item;
    const normalized = { ...item };
    if (!normalized.id) normalized.id = previous.id;
    for (const field of ['name', 'call_id']) {
      if (!normalized[field]) normalized[field] = previous[field];
    }
    if (typeof item.arguments !== 'string' || !item.arguments)
      normalized.arguments = previous.arguments || state.argumentsDelta || item.arguments;
    state.item = normalized;
    this.remember(state, normalized.id, index);
    return ['id', 'name', 'call_id', 'arguments'].some(field => normalized[field] !== item[field])
      ? normalized : item;
  }
  normalize(event) {
    if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
      const item = this.item(event.item, event.output_index);
      return item === event.item ? event : { ...event, item };
    }
    if (event.type === 'response.function_call_arguments.delta' && typeof event.delta === 'string') {
      const state = this.find(event.item_id, event.output_index);
      if (state) state.argumentsDelta += event.delta;
      return event;
    }
    if (event.type === 'response.function_call_arguments.done') {
      const state = this.find(event.item_id, event.output_index);
      if (!state) return event;
      if (typeof event.arguments === 'string' && event.arguments) state.item.arguments = event.arguments;
      const argumentsValue = event.arguments || state.item.arguments || state.argumentsDelta;
      return argumentsValue && argumentsValue !== event.arguments ? { ...event, arguments: argumentsValue } : event;
    }
    if (!['response.completed', 'response.incomplete'].includes(event.type) ||
        !Array.isArray(event.response?.output)) return event;
    let changed = false;
    const output = event.response.output.map((item, index) => {
      const normalized = this.item(item, index);
      if (normalized !== item) changed = true;
      return normalized;
    });
    return changed ? { ...event, response: { ...event.response, output } } : event;
  }
}

module.exports = { SseParser, ResponseToolStreamState };
