# Measured usage and cache diagnostics

The authenticated `GET /usage` endpoint reports cumulative measurements for one
worker process. Restarting the worker changes `boot_id` and resets the counters.
Use `schema_version`, capabilities, and coverage to identify this implementation;
the package version alone does not distinguish older worker source copies.

```json
{
  "schema_version": 2,
  "capabilities": {
    "cache_hit": true,
    "cache_miss": true,
    "cache_write": true,
    "credit": true
  },
  "boot_id": "example",
  "booted_at": "2026-11-06T00:00:00.000Z",
  "totals": {
    "prompt": 4007,
    "completion": 100,
    "requests": 1,
    "errors": 0,
    "partial_requests": 0,
    "cache_hit": 3840,
    "cache_miss": 167,
    "cache_write": 0,
    "credit": 0.25
  },
  "coverage": {
    "prompt": 1,
    "completion": 1,
    "cache_hit": 1,
    "cache_miss": 1,
    "cache_write": 0,
    "credit": 1
  }
}
```

Capabilities describe fields the worker understands. Coverage counts provider
attempts that actually supplied each field. `totals.cache_write=0` with
`coverage.cache_write=0` means no reported cache-write measurement, not a measured
zero. An explicit zero increments coverage. Retry attempts count independently;
these counts are not end-user request counts. Errors and cancellation can leave
coverage incomplete even when the provider performed work.

`totals.partial_requests` counts interrupted attempts. Received counters remain
available, and their field coverage still counts the measurement. Coverage does
not prove that an interrupted attempt supplied final values. Client cancellation
increments this partial count without changing the existing error semantics.
An interval containing partial attempts cannot support a complete hit rate or
credit density. A missing legacy partial counter means completion is unknown.

`prompt` includes cached input. `cache_hit` and `cache_write` are parts of that
input, not additions to it. `cache_miss` contains only an explicit upstream miss
counter; the worker does not fill it by subtracting unknown cache measurements.
`credit` contains only the numeric value the provider supplied. This endpoint
does not estimate charges or convert tokens into credits.

Native Chat streaming stays transparent. Buffered Chat and Messages conversion
merge cumulative usage blocks per counter. Recognized aliases use their maximum
valid value so a zero placeholder cannot erase a positive measurement. Messages
JSON and terminal SSE report uncached `input_tokens` beside cache read/write
tokens, preserving the inclusive input total exactly once. Placeholder usage at
stream start, and missing final usage, carry `usage_estimated: true`.

Compare deltas only within the same boot and schema. Incomplete coverage is a
measured subtotal, not the whole bill. Compute cache hit rates or credit density
only when the required fields cover the same attempts. Organization quota can
also include other clients, so it is not a per-request charge record.

Panel and worker deployments are separate. Updating the panel cannot replace
the worker source copied by `deploy/start.sh` into its runtime directory. After
updating a worker, verify `schema_version: 2` and the coverage fields on its
authenticated `/usage` response. Keep saved panel history; missing historical
measurements cannot be reconstructed by resetting statistics.
