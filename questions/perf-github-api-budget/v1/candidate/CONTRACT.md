# Product & Protocol Contract

This contract specifies required public module interfaces, gateway cost semantics, and correctness/safety invariants. Within these invariants, **you are free to design the optimal fetching, caching, conditional-ETag, batching, and polling/deferral strategy** to minimize total billable API quota usage.

## 1. Shared Rate-Limit Store (`src/shared-rate-limit.mjs`)

- Exports: `MAX_SHARED_RATE_LIMIT_MS` (`2 * 60 * 60_000`), `DEFAULT_SHARED_READ_CACHE_MS`, `DEFAULT_SHARED_WRITE_THROTTLE_MS`, `classifyQuotaPressure(remaining, limit)`, `parseSharedRateLimitPayload(raw, now)`, `SharedRateLimitStore`, `createSharedRateLimitStore(options)`.
- `options`: `{ stateDir?: string | null, readCacheMs?: number, writeThrottleMs?: number }` (persists to `<stateDir>/.rate-limit.json` when `stateDir` is set; memory-only otherwise).
- Public methods: `isCacheFresh(now)`, `readCached(now)`, `refresh(now, force = false)`, `record(obs)`, `flush()`, `getBucket(bucket, now)`, `getPressure(bucket, now)`, `isRateLimited(bucket, now)`, `shouldPreferRest(now)`, `clearOnAccountSwitch(invalidatedAt)`, `clearMemoryCache(invalidatedAt)`.
- **Persistence & safety invariants**:
  - Writes are serialized, written atomically via temp file (`0o600` in `0o700` dir) + `rename`, clean up temp files on error, and never throw.
  - **Privacy**: `.rate-limit.json` may contain ONLY numeric quota/reset timestamps and generic labels (`until`, `bucket`, `reportedAt`, `reportedBy`, `summary`, `updatedAt`, `buckets`) — never tokens, usernames, repo names, or raw errors.
  - **Legacy compatibility**: `parseSharedRateLimitPayload` clamps `until`/`resetAt` to `<= now + MAX_SHARED_RATE_LIMIT_MS` and maps legacy top-level `until > now` onto `buckets[bucket ?? 'graphql']`. Written top-level `until` is `> 0` ONLY when `graphql` is rate-limited; a REST-only rate limit must keep top-level `until === 0`.
  - **Account switch**: `clearOnAccountSwitch(invalidatedAt)` clears memory, advances generation, ignores pre-invalidation entries (`updatedAt < invalidatedAt`) even after `refresh()`, and drops them on subsequent merged disk writes.
  - **Cross-process coordination**: Concurrent processes writing `.rate-limit.json` must observe peer rate-limit / critical-pressure updates without losing newer local or peer observations.

## 2. PR Status Service (`src/pr-status-service.mjs`)

- Exports: `DEFAULT_OPEN_TTL_MS`, `DEFAULT_MERGED_TTL_MS`, `DEFAULT_CLOSED_TTL_MS`, `DEFAULT_MAX_CACHE_ENTRIES`, `PR_GRAPHQL_BATCH_MAX` (`8`), `prStatusKey(q)`, `PrStatusService`.
- Constructor: `new PrStatusService({ gateway, rateLimitStore?, now?, openTtlMs?, mergedTtlMs?, closedTtlMs?, maxCacheEntries?, scope?, onObserved? })`.
- Public methods: `getStatuses(queries, opts?)`, `getCachedStatus(q)` (zero-network synchronous lookup), `getCacheSize()`, `invalidate(nextScope?)`.
- **Gateway interface & billing model**:
  - `gateway.graphqlSingle(q)` → **1 GraphQL pt** (returns `{ remote, headers? }`).
  - `gateway.graphqlBatch({ owner, repo, prNumbers })` (`1 <= prNumbers.length <= 8`, same repo) → **1 GraphQL pt total** (returns `{ items, headers? }`).
  - `gateway.restGetPr(q, { etag? })` → **`0` pts** on `{ status: 304, notModified: true, etag, headers? }`; **1 REST pt** on `{ status: 200, notModified: false, etag, remote, headers? }`.
- **Correctness & freshness invariants**:
  - `opts.refresh === true` always penetrates cache and fetches live remote state (including merged/closed PRs).
  - Real PR updates on open PRs (commits, comments, CI status changes) must be observed promptly when polled (2-minute sequential transitions and 6-minute end-to-end delivery SLA).
  - If `graphqlBatch` is used and an individual item fails with a non-`notFound` error, fall back ONLY that PR without poisoning valid siblings; clean `notFound` returns `{ ok: false, ..., reason: 'not-found' }` with zero fallback.
  - On HTTP `401`, immediately short-circuit and return `{ ok: false, ..., reason: 'gh-not-logged-in' }` for all remaining queries in the call with **zero** fallback or subsequent gateway requests.
  - Scope/account change (`invalidate()` or `scope()` changing) clears cached statuses, ETags, and calls `rateLimitStore?.clearOnAccountSwitch(now)`.
  - Every gateway response/error with rate-limit headers must update `rateLimitStore` so quota pressure stays accurate across processes.

## 3. PR Follow Watch (`src/pr-follow-watch.mjs`)

- Exports: `MIN_RETRIGGER_MS`, `MAX_DEFER_BACKOFF_MS`, `PR_FOLLOW_END_GRACE_MS` (`2 * 60 * 60_000`), `computeDeferredBackoffMs(deferCount)`, `prStatusSignature(result)`, `PrFollowWatch`.
- Constructor: `new PrFollowWatch({ now?, prStatusService?, listSchedules, isSessionBusy?, hasQueuedPrompt?, hasSuccessfulRunSince?, expireSchedule?, runSchedule })`.
- Public methods: `reset()`, `observe(query, result)`, `triggerPr(query, info)`, `handleScheduledTick(schedule)`, `notifySessionIdle(sessionId)`, `tick(now)`.
- **Scheduling & delivery invariants**:
  - Deliver 100% of real PR updates (commits, comments, CI transitions, merges, reopens) within the freshness SLA.
  - Do not invoke `runSchedule` while `isSessionBusy(sessionId)` or `hasQueuedPrompt(sessionId, scheduleId)` is true; defer with bounded backoff and immediately drain pending wakeups on `notifySessionIdle(sessionId)`.
  - Expire settled merged follow schedules via `expireSchedule` with **zero network calls** (using cached merged state): when `createdAt < mergedAt` and either a successful run already happened since `mergedAt` or a recurring follow's merge was observed `>= PR_FOLLOW_END_GRACE_MS` ago.
  - Never prematurely expire schedules created at or after `mergedAt`, and ignore pre-creation merge events for them.
