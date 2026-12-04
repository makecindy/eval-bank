# Product & Protocol Contract

## 1. Shared Rate-Limit Store (`src/shared-rate-limit.mjs`)

- Exports:
  - `MAX_SHARED_RATE_LIMIT_MS` (`2 * 60 * 60_000`)
  - `DEFAULT_SHARED_READ_CACHE_MS` (`5_000`)
  - `DEFAULT_SHARED_WRITE_THROTTLE_MS` (`30_000`)
  - `classifyQuotaPressure(remaining, limit)`:
    - `remaining === 0` → `'exhausted'`
    - `remaining <= Math.max(50, Math.floor(limit * 0.05))` → `'critical'`
    - `remaining <= Math.max(200, Math.floor(limit * 0.2))` → `'low'`
    - otherwise → `'normal'`
  - `parseSharedRateLimitPayload(raw, now)`:
    - Clamps `until` and `resetAt` timestamps to `<= now + MAX_SHARED_RATE_LIMIT_MS`.
    - Parses per-bucket `buckets.graphql` and `buckets.rest` entries (`{ until, remaining?, limit?, resetAt?, updatedAt }`).
    - Backward-compatible with legacy gate files that only contain top-level `until` (maps active top-level `until > now` onto `buckets[bucket ?? 'graphql']`).
  - `SharedRateLimitStore` and `createSharedRateLimitStore(options)`:
    - `options`: `{ stateDir?: string | null, readCacheMs?: number, writeThrottleMs?: number }`. When `stateDir` is a non-empty string, persists to `<stateDir>/.rate-limit.json`; when `null` or omitted, operates purely in memory.
    - **Atomic & safe persistence**: Serializes writes through an async queue, writes to a unique temp file (`mode: 0o600`) inside a `0o700` directory, and atomically `rename`s onto `.rate-limit.json`. Cleans up temp files on failure and never throws.
    - **Privacy invariant**: Persists ONLY numeric quota/reset timestamps and fixed generic labels (`until`, `bucket`, `reportedAt`, `reportedBy`, `summary`, `updatedAt`, `buckets`) — never tokens, usernames, repo names, or raw error text.
    - **Legacy top-level `until` sync**: Top-level `until` is set `> 0` ONLY when the `graphql` bucket is actively rate-limited (`graphql.until > now`); a REST-only rate limit must keep top-level `until === 0`.
    - **Methods**:
      - `isCacheFresh(now)` → `boolean`
      - `readCached(now)` → `SharedRateLimitSnapshot | null`
      - `refresh(now, force = false)` → `Promise<SharedRateLimitSnapshot | null>`
      - `record(obs)` → `Promise<void>` (`{ bucket: 'graphql'|'rest', until?, remaining?, limit?, resetAt?, immediate: boolean, now: number }`)
      - `flush()` → `Promise<void>`
      - `getBucket(bucket, now)` → bucket state (ignoring entries with `updatedAt < ignoreBefore` after account switch)
      - `getPressure(bucket, now)` → `{ level, remaining?, limit?, resetAt? }` (auto-recovers to `'normal'` once `resetAt <= now` and `until <= now`)
      - `isRateLimited(bucket, now)` → `boolean`
      - `shouldPreferRest(now)` → `boolean` (`true` when `graphql` pressure is `'critical'` or `'exhausted'` or `isRateLimited('graphql', now)`, AND `rest` is neither `'exhausted'` nor `isRateLimited('rest', now)`)
      - `clearOnAccountSwitch(invalidatedAt)` / `clearMemoryCache(invalidatedAt)` → clears in-memory cache, bumps generation, sets `ignoreBefore = invalidatedAt`, and discards pre-invalidation bucket entries on reads and subsequent merged disk writes.

## 2. PR Status Service (`src/pr-status-service.mjs`)

- Exports:
  - `DEFAULT_OPEN_TTL_MS` (`60_000`)
  - `DEFAULT_MERGED_TTL_MS` (`24 * 60 * 60_000`)
  - `DEFAULT_CLOSED_TTL_MS` (`30 * 60_000`)
  - `DEFAULT_MAX_CACHE_ENTRIES` (`>= 500` target; baseline starts at `200`)
  - `PR_GRAPHQL_BATCH_MAX` (`8`)
  - `prStatusKey(q)` → `${q.owner.toLowerCase()}/${q.repo.toLowerCase()}#${q.prNumber}`
  - `PrStatusService`
- Constructor: `new PrStatusService({ gateway, rateLimitStore?, now?, openTtlMs?, mergedTtlMs?, closedTtlMs?, maxCacheEntries?, scope?, onObserved? })`
- Gateway interface (injected dependency):
  - `gateway.graphqlSingle(q)` → `Promise<{ remote: PrRemoteState | null, headers?: Record<string, string> }>` (1 GraphQL pt)
  - `gateway.graphqlBatch({ owner, repo, prNumbers })` → `Promise<{ items: Record<number, { ok: true, remote: PrRemoteState } | { ok: false, notFound?: boolean, error?: Error }>, headers?: Record<string, string> }>` (`1 <= prNumbers.length <= 8`, same repo, 1 GraphQL pt total)
  - `gateway.restGetPr(q, { etag? })` → `Promise<{ status: 304, notModified: true, etag: string, headers? } | { status: 200, notModified: false, etag: string, remote: PrRemoteState, headers? }>` (`304` costs 0 REST pts; `200` costs 1 REST pt)
  - Errors thrown by gateway carry `{ status?: number, code?: string, headers?: Record<string, string>, retryAfterMs?: number }`.
- Behavior & Invariants:
  - **Tiered TTL**:
    - `merged` PRs default to `24h` TTL (`mergedTtlMs`), bypassed ONLY when `opts.refresh === true` or after `invalidate()`.
    - `closed` PRs default to `30m` TTL (`closedTtlMs`), bypassed on `opts.refresh === true`.
    - `open` PRs use short TTL (`openTtlMs`, default `60s`).
  - **LRU cache**: Capacity defaults to `>= 500`, touching entries on cache hits (`getStatuses`, `getCachedStatus`).
  - **Multi-PR GraphQL batching**: When `>= 2` PRs miss cache in `getStatuses(queries, opts)`, group misses by repository (`owner/repo`, case-insensitive) into chunks of at most `PR_GRAPHQL_BATCH_MAX` (`8`) and issue `gateway.graphqlBatch`.
  - **Partial-error REST fallback**: If individual PRs in a `graphqlBatch` response fail with non-`notFound` errors, fall back ONLY those PRs to `gateway.restGetPr` while retaining valid sibling PRs from the batch. Clean `notFound` returns `{ ok: false, ..., reason: 'not-found' }` without a REST fallback.
  - **401 short-circuit**: On HTTP `401`, immediately return `{ ok: false, ..., reason: 'gh-not-logged-in' }` for the affected query and any remaining unfetched queries in the call, issuing zero REST fallback calls.
  - **Proactive REST ETag switching**: Refresh `rateLimitStore` when stale, record quota headers from every GraphQL/REST response, and whenever `rateLimitStore.shouldPreferRest(now)` is `true` (checked before every batch/request), route directly to `gateway.restGetPr(q, { etag })` instead of calling GraphQL. On `304 Not Modified`, refresh the cached entry's TTL using zero billable API points.
  - **Account switch (`invalidate(nextScope?)` or `scope()` change)**: Clears status cache, ETag cache, and calls `rateLimitStore?.clearOnAccountSwitch(now)`.
  - **`getCachedStatus(q)`**: Zero-network synchronous lookup returning the cached `PrStatusResult` (or `undefined`).

## 3. PR Follow Watch (`src/pr-follow-watch.mjs`)

- Exports:
  - `MIN_RETRIGGER_MS` (`60_000`)
  - `MAX_DEFER_BACKOFF_MS` (`15 * 60_000`)
  - `PR_FOLLOW_END_GRACE_MS` (`2 * 60 * 60_000`)
  - `computeDeferredBackoffMs(deferCount)` → `1m → 2m → 4m → 8m → 15m` cap
  - `prStatusSignature(result)` → deterministic signature string or `null`
  - `PrFollowWatch`
- Constructor: `new PrFollowWatch({ now?, prStatusService?, listSchedules, isSessionBusy?, hasQueuedPrompt?, hasSuccessfulRunSince?, expireSchedule?, runSchedule })`
- Methods:
  - `reset()` — clears baselines, merged records, deferral counts, and pending wakeups.
  - `observe(query, result)` — records status signature and `mergedAt`/`observedAt` (clearing merged state if reopened); returns `{ changed: boolean, changeKind: string | null, mergedAt?: number }`.
  - `triggerPr(query, info)` — evaluates active schedules watching `query`:
    - Short-circuits when bound `targetSessionId` is busy (`isSessionBusy`) or already has a queued prompt (`hasQueuedPrompt`), parking a pending wakeup with bounded exponential backoff (`1m → 15m`) instead of invoking `runSchedule`.
    - Converges settled merged PRs (already has a successful run since `mergedAt`, or recurring schedule created before `mergedAt` whose merge was observed `>= PR_FOLLOW_END_GRACE_MS` ago) and expires them via `expireSchedule` with zero network calls.
    - Preserves schedules created at or after `mergedAt` (do not prematurely expire them; ignore the pre-creation `'merged'` transition event).
    - Invokes `runSchedule(schedule, info)` when eligible; if `runSchedule` returns `{ deferred: true }`, applies exponential backoff; otherwise clears consecutive deferrals.
  - `handleScheduledTick(schedule)` — periodic cron evaluation for a recurring follow schedule:
    - Uses **zero-network cached merged state** (`prStatusService.getCachedStatus(schedule.prQuery)` and observed merged records) to expire settled merged schedules before touching the network.
    - Short-circuits busy/queued sessions with exponential backoff before running `runSchedule`.
  - `notifySessionIdle(sessionId)` — immediately clears busy-deferral backoff and drains pending wakeups targeting `sessionId` so deferred real PR updates are delivered without delay.
  - `tick(now)` — drains any pending wakeups whose `notBefore <= now`.
