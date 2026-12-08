const { SseParser } = require('./sse-parser.cjs');
const { assertTaskOutcome } = require('./task-outcome.cjs');
const { MIN_STABLE_TPS_MS, visibleTps } = require('./request-stats.mjs');
const empty = [];
const terminalEvents = new Set(['response.completed', 'response.incomplete', 'message_stop']);
const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const requestTps = (tokens, ms) => tokenCount(tokens) !== null && Number.isFinite(ms) && ms > 0 ? tokens * 1000 / ms : null;
const visibleOutputTokens = usage => tokenCount(usage?.outputTokens) !== null && tokenCount(usage?.reasoningTokens) !== null &&
  usage.reasoningTokens <= usage.outputTokens ? usage.outputTokens - usage.reasoningTokens : null;

function deltaUnits(text) {
  if (typeof text !== 'string' || !text.length) return 0;
  if (!/[^\x00-\x7f]/.test(text)) return text.length / 4;
  // Count Unicode code points while retaining the quarter-token ASCII estimate.
  let quarters = text.length;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 128) continue;
    quarters += 3;
    if ((code & 0xfc00) === 0xd800 && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { i++; quarters--; }
  }
  return quarters / 4;
}

// Observation only. No prompt/output text, credentials or response headers are
// retained. A metrics parse failure must never change the inference stream.
class RequestMetrics {
  constructor({ now = Date.now, began = now() } = {}) {
    this.now = now; this.began = began; this.usage = null; this.first = null; this.last = null;
    this.outputUnits = 0; this.reportedAtUnits = 0;
    this.firstVisible = null; this.lastVisible = null; this.visibleUnits = 0;
    this.reportedVisibleTokens = null; this.reportedVisibleAtUnits = 0;
  }
  reportUsage(patch) {
    this.usage ||= {};
    for (const [key, value] of Object.entries(patch)) if (value !== null) this.usage[key] = value;
    if (patch.outputTokens !== null) this.reportedAtUnits = this.outputUnits;
    const visible = visibleOutputTokens(patch);
    if (visible !== null) {
      this.reportedVisibleTokens = visible;
      this.reportedVisibleAtUnits = this.visibleUnits;
    }
  }
  event(event, receivedAt = this.now()) {
    const { type, delta } = event;
    let visible = 0, reasoning = 0;
    if (/\.delta$/.test(type || '') && /output_text|reasoning|function_call_arguments|custom_tool_call_input/.test(type)) {
      if (type.includes('reasoning')) reasoning += deltaUnits(delta);
      else visible += deltaUnits(delta);
    }
    if (type === 'content_block_delta') {
      visible += deltaUnits(delta?.text) + deltaUnits(delta?.partial_json);
      reasoning += deltaUnits(delta?.thinking);
    } else if (type === 'content_block_start') {
      visible += deltaUnits(event.content_block?.text);
      reasoning += deltaUnits(event.content_block?.thinking);
    }
    for (const { delta } of event.choices || empty) {
      visible += deltaUnits(delta?.content);
      reasoning += deltaUnits(delta?.reasoning_content) + deltaUnits(delta?.reasoning);
      for (const tool of delta?.tool_calls || empty) visible += deltaUnits(tool.function?.arguments);
    }
    for (const candidate of event.candidates || empty) {
      for (const part of candidate.content?.parts || empty) {
        if (typeof part.text === 'string' && part.text.length) {
          if (part.thought) reasoning += deltaUnits(part.text);
          else visible += deltaUnits(part.text);
        } else if (part.functionCall?.args) visible += deltaUnits(JSON.stringify(part.functionCall.args));
      }
    }
    if (visible || reasoning) {
      this.first ??= receivedAt;
      this.outputUnits += visible + reasoning;
      if (visible) {
        this.firstVisible ??= receivedAt;
        this.lastVisible = receivedAt;
        this.visibleUnits += visible;
      }
    }
    // A cumulative usage report covers the deltas in this event as well.
    const usage = event.response?.usage || event.message?.usage || event.usage;
    if (usage && typeof usage === 'object') {
      const anthropic = type?.startsWith('message_') || type === 'message' ||
        Object.hasOwn(usage, 'cache_read_input_tokens') || Object.hasOwn(usage, 'cache_creation_input_tokens');
      const patch = {
        inputTokens: tokenCount(usage.input_tokens ?? usage.prompt_tokens),
        outputTokens: tokenCount(usage.output_tokens ?? usage.completion_tokens),
        cacheReadTokens: tokenCount(usage.cache_read_input_tokens ?? usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cached_content_token_count),
        cacheWriteTokens: tokenCount(usage.cache_creation_input_tokens),
        reasoningTokens: tokenCount(usage.output_tokens_details?.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens ?? usage.thoughts_token_count),
      };
      this.reportUsage(patch);
      // Anthropic's input_tokens excludes cache reads/writes. OpenAI's includes
      // them. Normalize both to total input without adding repeated snapshots.
      if (anthropic) {
        if (patch.inputTokens !== null) this.anthropicInput = patch.inputTokens;
        if (this.anthropicInput !== undefined) this.usage.inputTokens = this.anthropicInput +
          (this.usage.cacheReadTokens || 0) + (this.usage.cacheWriteTokens || 0);
      }
    }
    const gm = event.usageMetadata || event.usage_metadata;
    if (gm && typeof gm === 'object') {
      const prompt = tokenCount(gm.promptTokenCount ?? gm.prompt_token_count);
      const thoughts = tokenCount(gm.thoughtsTokenCount ?? gm.thoughts_token_count);
      const candidates = tokenCount(gm.candidatesTokenCount ?? gm.candidates_token_count);
      const total = tokenCount(gm.totalTokenCount ?? gm.total_token_count);
      const toolUsePrompt = tokenCount(gm.toolUsePromptTokenCount ?? gm.tool_use_prompt_token_count) || 0;
      const outputTokens = candidates !== null || thoughts !== null
        ? (candidates || 0) + (thoughts || 0)
        : total !== null && prompt !== null && total >= prompt + toolUsePrompt
          ? total - prompt - toolUsePrompt
          : null;
      this.reportUsage({
        inputTokens: prompt,
        outputTokens,
        cacheReadTokens: tokenCount(gm.cachedContentTokenCount ?? gm.cached_content_token_count),
        reasoningTokens: thoughts,
      });
    }
    if (event.usage || event.response?.usage || gm || terminalEvents.has(type)) this.last = receivedAt;
  }
  observe(response, signal, onData = () => {}) {
    if (!response.body) return response;
    const contentType = response.headers.get('content-type') || '';
    let mode = /event-stream/i.test(contentType) ? 'sse' : /json/i.test(contentType) ? 'json' : null;
    let parser = new SseParser(), chunks = [], size = 0, disabled = false;
    const feed = (chunk, done = false) => {
      if (disabled) return;
      try {
        const receivedAt = this.now();
        if (!mode && chunk) mode = /^\s*[\[{]/.test(Buffer.from(chunk).toString('utf8')) ? 'json' : 'sse';
        if (mode === 'sse') {
          // Frames in one network packet arrived together. Parsing time must
          // not turn a buffered answer into a measurable streaming interval.
          for (const frame of parser.feed(chunk, done)) this.event(frame.event, receivedAt);
        } else if (mode === 'json') {
          if (chunk) { size += chunk.byteLength; if (size > 4 * 1024 * 1024) { disabled = true; chunks = []; return; } chunks.push(Buffer.from(chunk)); }
          if (done && size) {
            const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (Array.isArray(value)) {
              for (const item of value) {
                if (item && typeof item === 'object') {
                  this.event(item, receivedAt);
                  assertTaskOutcome(item);
                }
              }
            } else {
              this.event(value, receivedAt);
              assertTaskOutcome(value);
            }
            chunks = [];
          }
        }
      } catch (error) {
        // Explicit task errors carry only a classified diagnostic. Keep relaying the original stream.
        this.taskFailure = error.diagnostic;
        disabled = true; chunks = []; parser = null;
      }
    };
    const body = response.body.pipeThrough(new TransformStream({
      transform: (chunk, controller) => { if (chunk.byteLength) onData(); feed(chunk); controller.enqueue(chunk); },
      flush: () => { feed(null, true); this.last = this.now(); },
    }), { signal });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  }
  snapshot({ live = false } = {}) {
    const until = live ? this.now() : this.last;
    const generationMs = this.first !== null && until > this.first ? until - this.first : null;
    const elapsedMs = until === null ? null : Math.max(0, until - this.began);
    const estimated = live && this.outputUnits > this.reportedAtUnits;
    const outputTokens = live ? (this.usage?.outputTokens || 0) + Math.ceil(this.outputUnits - this.reportedAtUnits) : this.usage?.outputTokens;
    const visibleExtra = Math.ceil(this.visibleUnits - this.reportedVisibleAtUnits);
    const visibleTokens = this.reportedVisibleTokens !== null || visibleExtra > 0
      ? (this.reportedVisibleTokens || 0) + visibleExtra : null;
    const visibleMs = this.firstVisible !== null && this.lastVisible > this.firstVisible
      ? (live ? until : this.lastVisible) - this.firstVisible : null;
    const visibleEstimated = visibleTokens !== null && (this.reportedVisibleTokens === null || visibleExtra > 0);
    return { usage: live && (this.usage || outputTokens) ? { ...this.usage, ...(outputTokens ? { outputTokens } : {}) } : this.usage,
      ttftMs: this.first === null ? null : Math.max(0, this.first - this.began), generationMs,
      visibleTokens, visibleMs,
      tps: live && visibleMs < MIN_STABLE_TPS_MS ? null : visibleTps(visibleTokens, visibleMs), tpsEstimated: visibleEstimated,
      endToEndTps: requestTps(outputTokens, elapsedMs),
      ...(live ? { outputEstimated: estimated } : {}) };
  }
}
module.exports = { RequestMetrics, requestTps, visibleOutputTokens };
