// One cumulative usage capture for aggregation, accounting and protocol adapters.
// Null means unreported. Aliases and repeated stream blocks are never additive.
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
const money = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const maximum = (values, validate = count) => {
  const measured = values.map(validate).filter((value) => value !== null);
  return measured.length ? Math.max(...measured) : null;
};
const merge = (previous, value) => value === null ? previous : Math.max(previous ?? 0, value);
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);

function fields(value) {
  if (!object(value) || value.usage_estimated === true) return null;
  const chatInput = count(value.prompt_tokens);
  const chatOutput = count(value.completion_tokens);
  const otherInput = count(value.input_tokens);
  const otherOutput = count(value.output_tokens);
  // Responses input is inclusive; Messages input is exclusive of cache tokens.
  const responses = object(value.input_tokens_details);
  return {
    chatInput: responses ? maximum([chatInput, otherInput]) : chatInput,
    chatOutput: responses ? maximum([chatOutput, otherOutput]) : chatOutput,
    messagesInput: responses ? null : otherInput,
    messagesOutput: responses ? null : otherOutput,
    cacheRead: maximum([value.cache_read_input_tokens, value.prompt_cache_hit_tokens,
      value.prompt_tokens_details?.cached_tokens, value.input_tokens_details?.cached_tokens]),
    cacheWrite: maximum([value.cache_creation_input_tokens, value.prompt_cache_creation_tokens,
      value.prompt_cache_write_tokens, value.prompt_tokens_details?.cache_creation_tokens,
      value.prompt_tokens_details?.cache_write_tokens]),
    cacheMiss: count(value.prompt_cache_miss_tokens),
    credit: money(value.credit),
    reasoning: maximum([value.completion_tokens_details?.reasoning_tokens, value.output_tokens_details?.reasoning_tokens]),
  };
}

export class UsageCapture {
  constructor() {
    this.primary = { chatInput: null, chatOutput: null, messagesInput: null, messagesOutput: null };
    this.billing = { ...this.primary };
    this.counters = { cacheRead: null, cacheWrite: null, cacheMiss: null, credit: null, reasoning: null };
  }

  add(value, billing = false) {
    const normalized = fields(value);
    if (!normalized) return;
    const target = billing ? this.billing : this.primary;
    for (const key of Object.keys(target)) target[key] = merge(target[key], normalized[key]);
    for (const key of Object.keys(this.counters)) this.counters[key] = merge(this.counters[key], normalized[key]);
  }

  accept(envelope) {
    if (!object(envelope)) return;
    const primary = envelope.usage ?? envelope.message?.usage;
    this.add(primary);
    this.add(primary?.billing_usage, true);
    this.add(envelope.billing_usage, true);
  }

  value() {
    const p = this.primary;
    const b = this.billing;
    let family;
    // Measured primary counters choose semantics. Zero-only placeholders may
    // defer to billing; cache can arrive separately from a zero Messages input.
    for (const source of [p, b]) {
      const messagesMeasured = source.messagesInput > 0 || source.messagesOutput > 0
        || (source.messagesInput !== null && (this.counters.cacheRead > 0 || this.counters.cacheWrite > 0));
      family = source.chatInput > 0 || source.chatOutput > 0 ? 'chat'
        : messagesMeasured ? 'messages' : null;
      if (family) break;
    }
    if (!family) {
      for (const source of [p, b]) {
        family = source.chatInput !== null || source.chatOutput !== null ? 'chat'
          : source.messagesInput !== null || source.messagesOutput !== null ? 'messages' : null;
        if (family) break;
      }
    }
    let input = family ? maximum([p[`${family}Input`], b[`${family}Input`]]) : null;
    let output = family ? maximum([p[`${family}Output`], b[`${family}Output`]]) : null;
    if (output === null) output = maximum([p.chatOutput, p.messagesOutput, b.chatOutput, b.messagesOutput]);
    if (input !== null && family === 'messages') input = count(input + (this.counters.cacheRead ?? 0) + (this.counters.cacheWrite ?? 0));
    const bounded = (value) => value === null || input === null ? value : Math.min(input, value);
    return { input, output, ...this.counters,
      cacheRead: bounded(this.counters.cacheRead), cacheWrite: bounded(this.counters.cacheWrite) };
  }

  chatUsage() {
    const value = this.value();
    if (Object.values(value).every((counter) => counter === null))
      return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, usage_estimated: true };
    const usage = {};
    if (value.input !== null) usage.prompt_tokens = value.input;
    if (value.output !== null) usage.completion_tokens = value.output;
    if (value.input !== null && value.output !== null && count(value.input + value.output) !== null)
      usage.total_tokens = value.input + value.output;
    if (value.cacheRead !== null) {
      usage.prompt_cache_hit_tokens = value.cacheRead;
      usage.prompt_tokens_details = { cached_tokens: value.cacheRead };
    }
    if (value.cacheWrite !== null) usage.prompt_cache_write_tokens = value.cacheWrite;
    if (value.cacheMiss !== null) usage.prompt_cache_miss_tokens = value.cacheMiss;
    if (value.credit !== null) usage.credit = value.credit;
    if (value.reasoning !== null) usage.completion_tokens_details = { reasoning_tokens: value.reasoning };
    return usage;
  }

  messagesUsage() {
    const value = this.value();
    if (Object.values(value).every((counter) => counter === null))
      return { input_tokens: 0, output_tokens: 0, usage_estimated: true };
    const usage = {};
    // Report cache beside the uncached input, so a consumer adds it exactly once.
    const read = value.cacheRead;
    const write = value.cacheWrite === null ? null
      : value.input === null ? value.cacheWrite : Math.min(value.cacheWrite, Math.max(0, value.input - (read ?? 0)));
    if (value.input !== null) usage.input_tokens = Math.max(0, value.input - (read ?? 0) - (write ?? 0));
    if (value.output !== null) usage.output_tokens = value.output;
    if (read !== null) usage.cache_read_input_tokens = read;
    if (write !== null) usage.cache_creation_input_tokens = write;
    if (value.credit !== null) usage.credit = value.credit;
    return usage;
  }
}

export function captureUsage(envelope) {
  const capture = new UsageCapture();
  capture.accept(envelope);
  return capture;
}
