# Task: Optimize Multi-Worker Heterogeneous Orca DAG Scheduler

## Background

In Cindy's Orca team workflow engine, a coordinator executes multi-repository engineering
DAGs across heterogeneous worker pools (`frontier-fast`, `frontier-value`, `mid-balanced`,
`economy-fast`). Each pool has distinct:

- **Capability tier (`tier`)**: tasks require `pool.tier >= task.minTier`.
- **Speed (`speed`)**, **concurrency (`maxConcurrency` worker slots)**, and **rate limit (`maxRpm` dispatches per 60s sliding window)**.
- **Per-slot prompt-cache warmth**: each worker slot remembers the last `(repoId, modulePrefix)` it completed for 10 minutes (`cacheTtlMs`):
  - **Module-warm hit** (same `repoId` + `modulePrefix`): `0 ms` warmup, 100% of `contextTokens` billed at cheap `cacheReadRatePerM` (`0.1×` input rate).
  - **Repo-warm hit** (same `repoId`, different module): small `repoWarmupMs` (`2–5 s`), 75% cache read / 25% cache write.
  - **Cold start** (different repo or empty/expired slot): heavy `coldWarmupMs` (`20–38 s`) AND 100% of `contextTokens` billed at `cacheWriteRatePerM` (`12.5×` cache read rate!).
- **Exclusive lock groups (`lockGroup`)**: at most one running task may hold a given `lockGroup` at any moment.
- **Runtime disruptions**: pools experience temporary outages (`reason: 'pool-outage'`), tasks can experience one-off transient worker errors (`reason: 'transient-worker-error'`), and completing certain tasks dynamically injects new follow-up fixup tasks into the DAG (`state.dynamicTasksAdded`).

## Baseline Problems

The starter scheduler in `src/scheduler.mjs` is a naive arrival-order FIFO dispatcher that:

1. Dispatches ready tasks to the first pool with an open slot (`frontier-fast` first), burning huge USD cost on Tier-1/Tier-2 and off-critical work.
2. Ignores DAG critical-path structure and slack, starving deep serial chains while wasting fast slots on parallel work.
3. Picks free slots blindly (`slots.shift()`), thrashing warm repo/module prompt caches and repeatedly paying 20–38s cold warmups and 12.5× cache-write charges.
4. Has no outage detection or backoff, repeatedly hammering unavailable pools.

## Objective

Optimize the scheduler in `src/scheduler.mjs` (and any helper modules you add under `src/`)
to **simultaneously minimize**:

1. **Mean DAG makespan (`mean_makespan_sec`)** — wall-clock seconds until every static and dynamically injected task completes.
2. **Mean total USD cost (`mean_cost_usd`)** — total billed compute + cache-read/write + failed-attempt cost across all pools.

All hard correctness gates must pass on both public and held-out unseen scenarios:
- 100% task completion (zero stalls/deadlocks, zero dependency violations).
- Zero tier violations, zero lock-group overlaps, zero invalid dispatches (including concurrency and RPM violations).
- Strict determinism and zero shared mutable state across scheduler instances.
- Fast execution (`runtimeMs <= 2000 ms` per scenario).

## Editable Scope

- You may edit and add files **only under `src/`**.
- Do **not** modify `sim/`, `bench/`, `tests/`, `package.json`, `TASK.md`, `CONTRACT.md`, or `ENVIRONMENT.md`.

## Verification Commands

- Run correctness smoke tests: `npm test`
- Run the public benchmark: `npm run bench`
