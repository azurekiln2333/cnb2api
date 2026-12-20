import test from 'node:test';
import assert from 'node:assert/strict';
import { UsageCapture, captureUsage } from '../src/usage-normalize.mjs';
import { aggregate } from '../src/sse.mjs';
import { toAnthropicResponse, AnthropicStream } from '../src/anthropic.mjs';
import { record, snapshot, fromUpstream } from '../src/usage.mjs';

const measured = { prompt_tokens: 4007, completion_tokens: 100,
  cache_read_input_tokens: 0, prompt_tokens_details: { cached_tokens: 3840 } };

test('cache aliases preserve positive measurements without inflating inclusive input', () => {
  const usage = captureUsage({ usage: measured });
  assert.equal(usage.value().input, 4007);
  assert.equal(usage.value().cacheRead, 3840);
  assert.equal(usage.chatUsage().total_tokens, 4107);
  const conflict = captureUsage({ usage: { ...measured, prompt_cache_hit_tokens: 3700 } });
  assert.equal(conflict.value().cacheRead, 3840);
});

test('both zero-placeholder family directions select measured primary input', () => {
  const chat = captureUsage({ usage: { ...measured, input_tokens: 0, output_tokens: 0 } });
  assert.equal(chat.value().input, 4007);
  const messages = captureUsage({ usage: { prompt_tokens: 0, completion_tokens: 0,
    input_tokens: 167, output_tokens: 100, cache_read_input_tokens: 3840 } });
  assert.equal(messages.value().input, 4007);
  assert.equal(messages.value().output, 100);
});

test('billing-only usage in either event order cannot change primary Chat semantics', () => {
  for (const events of [
    [{ usage: { prompt_tokens: 4007, completion_tokens: 100 } }, { billing_usage: { cache_read_input_tokens: 3840, credit: 0.25 } }],
    [{ billing_usage: { cache_read_input_tokens: 3840, credit: 0.25 } }, { usage: { prompt_tokens: 4007, completion_tokens: 100 } }],
    [{ usage: { prompt_tokens: 4007, completion_tokens: 100, billing_usage: { cache_read_input_tokens: 3840, credit: 0.25 } } }],
  ]) {
    const usage = new UsageCapture();
    events.forEach((event) => usage.accept(event));
    assert.equal(usage.value().input, 4007);
    assert.equal(usage.value().cacheRead, 3840);
    assert.equal(usage.value().credit, 0.25);
  }
});

test('billing measurements complete placeholder and split usage in either event order', () => {
  const cases = [
    {
      events: [{ usage: { prompt_tokens: 0, completion_tokens: 0 } },
        { billing_usage: { input_tokens: 167, output_tokens: 100, cache_read_input_tokens: 3840 } }],
      expected: [4007, 100, 3840],
    },
    {
      events: [{ usage: { prompt_tokens: 4007 } },
        { billing_usage: { output_tokens: 100, cache_read_input_tokens: 3840 } }],
      expected: [4007, 100, 3840],
    },
    {
      events: [{ usage: { prompt_tokens: 4007, completion_tokens: 100 } },
        { billing_usage: { prompt_tokens: 5000, completion_tokens: 120 } }],
      expected: [5000, 120, null],
    },
    {
      events: [{ usage: { prompt_tokens: 0, completion_tokens: 0 } },
        { billing_usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 3840 } }],
      expected: [3840, 0, 3840],
    },
    {
      events: [{ usage: { prompt_tokens: 0, completion_tokens: 0, input_tokens: 0, output_tokens: 0 } },
        { billing_usage: { cache_read_input_tokens: 3840 } }],
      expected: [3840, 0, 3840],
    },
  ];
  for (const { events, expected } of cases) {
    for (const ordered of [events, [...events].reverse()]) {
      const usage = new UsageCapture();
      ordered.forEach((event) => usage.accept(event));
      const value = usage.value();
      assert.deepEqual([value.input, value.output, value.cacheRead], expected);
      assert.equal(usage.chatUsage().prompt_tokens, expected[0]);
      assert.equal(captureUsage({ usage: usage.messagesUsage() }).value().input, expected[0]);
    }
  }
});

test('aggregation retains split and repeated cumulative counters', () => {
  const events = [
    { usage: { ...measured, prompt_cache_miss_tokens: 167, credit: 0.3 } },
    { usage: { completion_tokens: 110 } },
    { usage: { prompt_tokens: 0, completion_tokens: 0, prompt_cache_hit_tokens: 0, credit: 0 } },
  ];
  const response = aggregate(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
  assert.equal(response.usage.prompt_tokens, 4007);
  assert.equal(response.usage.completion_tokens, 110);
  assert.equal(response.usage.prompt_cache_hit_tokens, 3840);
  assert.equal(response.usage.prompt_cache_miss_tokens, 167);
  assert.equal(response.usage.credit, 0.3);
});

test('aggregate captures billing envelopes and never invents a cache miss', () => {
  const response = aggregate(`data: ${JSON.stringify({ usage: { prompt_tokens: 4007, completion_tokens: 100 } })}\n\n`
    + `data: ${JSON.stringify({ billing_usage: { cache_read_input_tokens: 3840 } })}\n\n`);
  assert.equal(response.usage.prompt_tokens, 4007);
  assert.equal(response.usage.prompt_cache_hit_tokens, 3840);
  assert.equal(response.usage.prompt_cache_miss_tokens, undefined);
});

test('Messages JSON and SSE preserve measured input and cache exactly once', () => {
  const body = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: measured };
  const json = toAnthropicResponse(body, { requestId: 'test' });
  assert.deepEqual(json.usage, { input_tokens: 167, output_tokens: 100, cache_read_input_tokens: 3840 });
  const stream = new AnthropicStream({ requestId: 'test' });
  const head = stream.feed({ choices: [{ delta: { content: 'ok' } }] });
  assert.equal(JSON.parse(head[0].data).message.usage.usage_estimated, true);
  stream.feed({ usage: measured });
  stream.feed({ usage: { completion_tokens: 110 } });
  const tail = stream.end().map((event) => JSON.parse(event.data));
  assert.deepEqual(tail.find((event) => event.type === 'message_delta').usage,
    { input_tokens: 167, output_tokens: 110, cache_read_input_tokens: 3840 });
});

test('Messages cache read/write projection does not duplicate inclusive input', () => {
  const usage = captureUsage({ usage: { prompt_tokens: 1000, completion_tokens: 10,
    prompt_cache_hit_tokens: 600, prompt_cache_write_tokens: 300 } }).messagesUsage();
  assert.deepEqual(usage, { input_tokens: 100, output_tokens: 10,
    cache_read_input_tokens: 600, cache_creation_input_tokens: 300 });
  assert.equal(captureUsage({ usage }).value().input, 1000);
});

test('missing and estimated usage stay unknown through both Messages modes', () => {
  for (const source of [{}, { usage: { prompt_tokens: 0, completion_tokens: 0, usage_estimated: true } }]) {
    const json = toAnthropicResponse(source, { requestId: 'missing' });
    assert.equal(json.usage.usage_estimated, true);
    const stream = new AnthropicStream({ requestId: 'missing' });
    stream.feed(source);
    const delta = stream.end().find((event) => event.event === 'message_delta');
    assert.equal(JSON.parse(delta.data).usage.usage_estimated, true);
  }
});

test('explicit measured zero remains measured and omitted cache stays absent', () => {
  const explicit = captureUsage({ usage: { prompt_tokens: 0, completion_tokens: 0, prompt_cache_hit_tokens: 0, credit: 0 } });
  assert.equal(explicit.chatUsage().usage_estimated, undefined);
  assert.equal(explicit.messagesUsage().cache_read_input_tokens, 0);
  const missing = captureUsage({ usage: { prompt_tokens: 4007, completion_tokens: 100 } });
  assert.equal(missing.messagesUsage().cache_read_input_tokens, undefined);
  assert.equal(missing.chatUsage().credit, undefined);
});

test('invalid counters and Responses-inclusive input do not fabricate measurements', () => {
  const invalid = captureUsage({ usage: { prompt_tokens: -1, completion_tokens: '5',
    prompt_cache_hit_tokens: Infinity, credit: '0.4' } });
  assert.equal(invalid.chatUsage().usage_estimated, true);
  const responses = captureUsage({ usage: { input_tokens: 4007, output_tokens: 100,
    input_tokens_details: { cached_tokens: 3840 } } });
  assert.equal(responses.value().input, 4007);
});

test('/usage adds coverage only for measured fields and keeps explicit misses separate', () => {
  const before = snapshot();
  record(fromUpstream({ prompt_tokens: 4007, completion_tokens: 100 }));
  record(fromUpstream({ ...measured, prompt_cache_miss_tokens: 167, credit: 0.25 }));
  record(fromUpstream({ prompt_tokens: 0, completion_tokens: 0, prompt_cache_hit_tokens: 0, credit: 0 }));
  record(fromUpstream({ prompt_tokens: 0, completion_tokens: 0, usage_estimated: true }));
  const after = snapshot();
  assert.equal(after.schema_version, 2);
  assert.deepEqual(after.capabilities, { cache_hit: true, cache_miss: true, cache_write: true, credit: true });
  assert.equal(after.totals.requests - before.totals.requests, 4);
  assert.equal(after.totals.prompt - before.totals.prompt, 8014);
  assert.equal(after.totals.cache_hit - before.totals.cache_hit, 3840);
  assert.equal(after.totals.cache_miss - before.totals.cache_miss, 167);
  assert.equal(after.totals.credit - before.totals.credit, 0.25);
  assert.equal(after.coverage.prompt - before.coverage.prompt, 3);
  assert.equal(after.coverage.cache_hit - before.coverage.cache_hit, 2);
  assert.equal(after.coverage.cache_miss - before.coverage.cache_miss, 1);
  assert.equal(after.coverage.credit - before.coverage.credit, 2);
  assert.equal(after.coverage.cache_write - before.coverage.cache_write, 0);
});
