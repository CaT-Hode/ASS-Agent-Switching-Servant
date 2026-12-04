const { SseParser } = require('./sse-parser.cjs');
const { assertTaskOutcome } = require('./task-outcome.cjs');
const { MIN_STABLE_TPS_MS, visibleTps } = require('./request-stats.mjs');
const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const requestTps = (tokens, ms) => tokenCount(tokens) !== null && Number.isFinite(ms) && ms > 0 ? tokens * 1000 / ms : null;
const visibleOutputTokens = usage => tokenCount(usage?.outputTokens) !== null && tokenCount(usage?.reasoningTokens) !== null &&
  usage.reasoningTokens <= usage.outputTokens ? usage.outputTokens - usage.reasoningTokens : null;

// Observation only. No prompt/output text, credentials or response headers are
// retained. A metrics parse failure must never change the inference stream.
class RequestMetrics {
  constructor({ now = Date.now, began = now() } = {}) {
    this.now = now; this.began = began; this.usage = null; this.first = null; this.last = null;
    this.outputUnits = 0; this.reportedAtUnits = 0;
    this.firstVisible = null; this.lastVisible = null; this.visibleUnits = 0;
    this.reportedVisibleTokens = null; this.reportedVisibleAtUnits = 0;
  }
  event(event, receivedAt = this.now()) {
    const delta = event.delta;
    const pieces = [];
    if (/\.delta$/.test(event.type || '') && /output_text|reasoning|function_call_arguments|custom_tool_call_input/.test(event.type))
      pieces.push([delta, !event.type.includes('reasoning')]);
    if (event.type === 'content_block_delta') pieces.push([delta?.text, true], [delta?.thinking, false], [delta?.partial_json, true]);
    if (event.type === 'content_block_start') pieces.push([event.content_block?.text, true], [event.content_block?.thinking, false]);
    for (const choice of event.choices || []) {
      pieces.push([choice.delta?.content, true], [choice.delta?.reasoning_content, false], [choice.delta?.reasoning, false]);
      for (const tool of choice.delta?.tool_calls || []) pieces.push([tool.function?.arguments, true]);
    }
    for (const candidate of event.candidates || []) {
      for (const part of candidate.content?.parts || []) {
        if (typeof part.text === 'string' && part.text.length) pieces.push([part.text, !part.thought]);
        else if (part.functionCall?.args) pieces.push([JSON.stringify(part.functionCall.args), true]);
      }
    }
    for (const [text, visible] of pieces) if (typeof text === 'string' && text.length) {
      this.first ??= receivedAt;
      // Keep numeric estimates only. A usage report in this same event covers
      // these deltas too, so apply its cumulative count after observing them.
      let units = 0;
      for (const character of text) units += character.codePointAt(0) < 128 ? .25 : 1;
      this.outputUnits += units;
      if (visible) {
        this.firstVisible ??= receivedAt; this.lastVisible = receivedAt; this.visibleUnits += units;
      }
    }
    const usage = event.response?.usage || event.message?.usage || event.usage;
    if (usage && typeof usage === 'object') {
      const anthropic = event.type?.startsWith('message_') || event.type === 'message' ||
        Object.hasOwn(usage, 'cache_read_input_tokens') || Object.hasOwn(usage, 'cache_creation_input_tokens');
      const patch = {
        inputTokens: tokenCount(usage.input_tokens ?? usage.prompt_tokens),
        outputTokens: tokenCount(usage.output_tokens ?? usage.completion_tokens),
        cacheReadTokens: tokenCount(usage.cache_read_input_tokens ?? usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cached_content_token_count),
        cacheWriteTokens: tokenCount(usage.cache_creation_input_tokens),
        reasoningTokens: tokenCount(usage.output_tokens_details?.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens ?? usage.thoughts_token_count),
      };
      this.usage ||= {};
      for (const [key, value] of Object.entries(patch)) if (value !== null) this.usage[key] = value;
      if (patch.outputTokens !== null) this.reportedAtUnits = this.outputUnits;
      const reportedVisible = visibleOutputTokens(patch);
      if (reportedVisible !== null) {
        this.reportedVisibleTokens = reportedVisible; this.reportedVisibleAtUnits = this.visibleUnits;
      }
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
      const patch = {
        inputTokens: prompt,
        outputTokens,
        cacheReadTokens: tokenCount(gm.cachedContentTokenCount ?? gm.cached_content_token_count),
        reasoningTokens: thoughts,
      };
      this.usage ||= {};
      for (const [key, value] of Object.entries(patch)) if (value !== null) this.usage[key] = value;
      if (patch.outputTokens !== null) this.reportedAtUnits = this.outputUnits;
      const reportedVisible = visibleOutputTokens(patch);
      if (reportedVisible !== null) {
        this.reportedVisibleTokens = reportedVisible; this.reportedVisibleAtUnits = this.visibleUnits;
      }
    }
    if (event.usage || event.response?.usage || gm || ['response.completed', 'response.incomplete', 'message_stop'].includes(event.type)) this.last = receivedAt;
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
