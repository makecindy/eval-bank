# Contract: `opt-orca-dag-scheduler`

## Required Export

`src/scheduler.mjs` must export:

```js
export function createDagScheduler(clusterConfig, dagSummary) -> { onEvent(state) }
```

### Arguments to `createDagScheduler`

- `clusterConfig`:
  - `cacheTtlMs` (number): warm slot cache lifetime in milliseconds (`600000`).
  - `rpmWindowMs` (number): sliding RPM window in milliseconds (`60000`).
  - `pools`: array of pool configurations:
    - `id` (string), `tier` (1 | 2 | 3), `maxConcurrency` (int), `maxRpm` (int), `speed` (number)
    - `coldWarmupMs` (number), `repoWarmupMs` (number)
    - `inputRatePerM`, `cacheReadRatePerM`, `cacheWriteRatePerM`, `outputRatePerM` (USD per 1M tokens)
- `dagSummary`:
  - `scenarioName` (string)
  - `tasks`: array of initially visible DAG task descriptors:
    - `id`, `deps` (string[]), `minTier` (1|2|3), `workUnits`, `contextTokens`, `newInputTokens`, `outputTokens`
    - `repoId`, `modulePrefix`, `lockGroup` (string | null), `priorityTag` (string)

### `onEvent(state)` Input

Called at `nowMs = 0` and on every completion, failure, wake timer, or RPM unlock event:

- `nowMs`: current simulated clock (ms).
- `readyTasks`: tasks whose dependencies are all complete and that are not currently running.
- `runningTasks`: currently executing attempts (`taskId`, `poolId`, `slotIndex`, `startedAtMs`, `estimatedEndMs`, `repoId`, `modulePrefix`, `lockGroup`).
- `completedTaskIds`: array of completed task IDs.
- `activeLocks`: array of currently held `lockGroup` strings.
- `pools`: live snapshot per pool:
  - `id`, `tier`, `speed`, `maxConcurrency`, `maxRpm`, `rpmUsedLast60s`, `rpmAvailable`, `nextRpmSlotAtMs`
  - `freeSlots`: `{ slotIndex, warmRepoId, warmModulePrefix, warmExpiresAtMs }[]`
  - `busySlots`: `{ slotIndex, taskId, estimatedFreeAtMs, nextWarmRepoId, nextWarmModulePrefix }[]`
  - `recentFailures`, `consecutiveFailures`, `lastFailureAtMs`
- `events`: events settled at `nowMs` (`init`, `wake`, `task_completed`, `task_failed`).
- `dynamicTasksAdded`: array of new task descriptors injected into the DAG at `nowMs`.
- `totalCostUsd`: cumulative cost billed so far.

### `onEvent(state)` Return Value

Return either:
- `dispatches`: array of `{ taskId, poolId, slotIndex? }`, **or**
- `{ dispatches: Array<{ taskId, poolId, slotIndex? }>, wakeAtMs?: number, wakeAfterMs?: number }`

If `slotIndex` is omitted, the simulator picks the lowest-index free slot on `poolId`.
If you intentionally defer all ready tasks while no task is running (for example, waiting for an outage backoff to expire), you **must** provide `wakeAtMs` or `wakeAfterMs` so the simulator advances the clock instead of stalling.

## Strict Invariants

1. **Causal / Online Only**: Decisions may depend only on `clusterConfig`, `dagSummary`, and prior `state` snapshots. Do not read or monkey-patch files outside `src/`.
2. **No Violations**: Every dispatch must reference a `ready` task, a pool with `tier >= task.minTier`, a free `slotIndex`, available `rpmAvailable > 0`, and an unlocked `lockGroup` (including locks acquired earlier in the same `dispatches` batch).
3. **Isolation & Determinism**: `createDagScheduler` must keep all state per-instance (zero cross-run mutable globals) and produce identical results when invoked twice on the same scenario.
4. **Performance**: Each scenario simulation must complete well within `2000 ms` of wall-clock CPU time.
