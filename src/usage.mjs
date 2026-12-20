// token usage accumulator, aggregated in memory per boot (workspace recycle = new
// boot starting from zero). The /usage endpoint exposes the snapshot so external
// sync/monitoring can diff by boot_id — same boot reports are incremental, boots
// never double-count; only the tail <1 sync-cycle before a recycle is unaccounted.
import { captureUsage } from './usage-normalize.mjs';

export const bootedAt = Date.now();
export const bootId = `${process.pid.toString(36)}-${bootedAt.toString(36)}`;

const measuredFields = ['prompt', 'completion', 'cache_hit', 'cache_miss', 'cache_write', 'credit'];
const totals = { prompt: 0, completion: 0, requests: 0, errors: 0, partial_requests: 0, cache_hit: 0, cache_miss: 0, cache_write: 0, credit: 0 };
const coverage = Object.fromEntries(measuredFields.map((field) => [field, 0]));

// prompt/completion：上游 usage 精确值；usage 缺失（如流被中止）时仅计请求/错误
export function record(value = {}) {
  const requests = Number.isSafeInteger(value.requests) && value.requests >= 0 ? value.requests : 1;
  totals.requests += requests;
  totals.errors += Number.isSafeInteger(value.errors) && value.errors >= 0 ? value.errors : 0;
  totals.partial_requests += Number.isSafeInteger(value.partial_requests)
    && value.partial_requests >= 0 && value.partial_requests <= requests ? value.partial_requests : 0;
  for (const field of measuredFields) {
    const counter = value[field];
    const valid = field === 'credit' ? typeof counter === 'number' && Number.isFinite(counter) && counter >= 0
      : Number.isSafeInteger(counter) && counter >= 0;
    if (!valid) continue;
    totals[field] += counter;
    coverage[field] += requests;
  }
}

export function fromUpstream(usage) {
  const value = captureUsage({ usage }).value();
  return Object.fromEntries([
    ['prompt', value.input], ['completion', value.output],
    ['cache_hit', value.cacheRead], ['cache_write', value.cacheWrite],
    ['cache_miss', value.cacheMiss], ['credit', value.credit],
  ].filter(([, counter]) => counter !== null));
}

export function snapshot() {
  return {
    schema_version: 2,
    capabilities: { cache_hit: true, cache_miss: true, cache_write: true, credit: true },
    boot_id: bootId,
    booted_at: new Date(bootedAt).toISOString(),
    totals: { ...totals },
    coverage: { ...coverage },
  };
}
