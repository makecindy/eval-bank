/**
 * Deterministic discrete-event multi-Worker DAG scheduler simulator.
 * Modeled after Cindy Orca team orchestration (`packages/orca-workflow`) over heterogeneous
 * model worker pools with repo/module prompt-cache affinity, exclusive lock groups,
 * per-pool concurrency & RPM caps, temporary outages, and dynamic follow-up subtasks.
 *
 * Protected file: do not modify in submissions.
 */

export const CACHE_TTL_MS = 10 * 60_000; // 10 minutes
export const RPM_WINDOW_MS = 60_000;
export const OUTAGE_FAIL_DELAY_MS = 6_000;
export const MAX_SIM_EVENTS = 250_000;

export function createDefaultClusterConfig() {
  return {
    cacheTtlMs: CACHE_TTL_MS,
    rpmWindowMs: RPM_WINDOW_MS,
    pools: [
      {
        id: 'frontier-fast',
        tier: 3,
        maxConcurrency: 3,
        maxRpm: 12,
        speed: 2.6,
        coldWarmupMs: 36_000,
        repoWarmupMs: 4_000,
        inputRatePerM: 7.5,
        cacheReadRatePerM: 0.75,
        cacheWriteRatePerM: 9.5,
        outputRatePerM: 30.0,
      },
      {
        id: 'frontier-value',
        tier: 3,
        maxConcurrency: 4,
        maxRpm: 14,
        speed: 1.05,
        coldWarmupMs: 38_000,
        repoWarmupMs: 5_000,
        inputRatePerM: 3.5,
        cacheReadRatePerM: 0.35,
        cacheWriteRatePerM: 4.5,
        outputRatePerM: 14.0,
      },
      {
        id: 'mid-balanced',
        tier: 2,
        maxConcurrency: 5,
        maxRpm: 18,
        speed: 1.5,
        coldWarmupMs: 28_000,
        repoWarmupMs: 3_000,
        inputRatePerM: 1.8,
        cacheReadRatePerM: 0.18,
        cacheWriteRatePerM: 2.25,
        outputRatePerM: 7.2,
      },
      {
        id: 'economy-fast',
        tier: 1,
        maxConcurrency: 6,
        maxRpm: 24,
        speed: 1.85,
        coldWarmupMs: 20_000,
        repoWarmupMs: 2_000,
        inputRatePerM: 0.45,
        cacheReadRatePerM: 0.045,
        cacheWriteRatePerM: 0.56,
        outputRatePerM: 1.8,
      },
    ],
  };
}

export function estimateAttemptCostAndDuration(task, pool, warmth, durationFactor = 1.0) {
  let warmupMs = pool.coldWarmupMs;
  let cacheReadTokens = 0;
  let cacheWriteTokens = task.contextTokens;
  if (warmth === 'module') {
    warmupMs = 0;
    cacheReadTokens = task.contextTokens;
    cacheWriteTokens = 0;
  } else if (warmth === 'repo') {
    warmupMs = pool.repoWarmupMs;
    cacheReadTokens = Math.round(task.contextTokens * 0.75);
    cacheWriteTokens = task.contextTokens - cacheReadTokens;
  }
  const computeMs = Math.max(1000, Math.ceil((task.workUnits / pool.speed) * 1000 * durationFactor));
  const durationMs = warmupMs + computeMs;
  const costUsd =
    (cacheReadTokens * pool.cacheReadRatePerM +
      cacheWriteTokens * pool.cacheWriteRatePerM +
      task.newInputTokens * pool.inputRatePerM +
      task.outputTokens * pool.outputRatePerM) /
    1_000_000;
  return { durationMs, warmupMs, computeMs, costUsd, cacheReadTokens, cacheWriteTokens };
}

function publicTaskView(t) {
  return {
    id: t.id,
    deps: [...t.deps],
    minTier: t.minTier,
    workUnits: t.workUnits,
    contextTokens: t.contextTokens,
    newInputTokens: t.newInputTokens,
    outputTokens: t.outputTokens,
    repoId: t.repoId,
    modulePrefix: t.modulePrefix,
    lockGroup: t.lockGroup ?? null,
    priorityTag: t.priorityTag ?? 'normal',
  };
}

function cloneClusterConfig(cfg) {
  return {
    cacheTtlMs: cfg.cacheTtlMs,
    rpmWindowMs: cfg.rpmWindowMs,
    pools: cfg.pools.map((p) => ({ ...p })),
  };
}

function isOutageActive(outages, poolId, tMs) {
  for (let i = 0; i < outages.length; i += 1) {
    const o = outages[i];
    if (o.poolId === poolId && tMs >= o.startMs && tMs < o.endMs) return o;
  }
  return null;
}

function findOutageInterrupt(outages, poolId, startMs, endMs) {
  let earliest = null;
  for (let i = 0; i < outages.length; i += 1) {
    const o = outages[i];
    if (o.poolId !== poolId) continue;
    if (startMs >= o.startMs && startMs < o.endMs) {
      return { kind: 'outage-start', failAtMs: Math.min(endMs, startMs + OUTAGE_FAIL_DELAY_MS) };
    }
    if (o.startMs > startMs && o.startMs < endMs) {
      const failAt = Math.min(endMs, o.startMs + OUTAGE_FAIL_DELAY_MS);
      if (!earliest || failAt < earliest.failAtMs) {
        earliest = { kind: 'outage-mid', failAtMs: failAt };
      }
    }
  }
  return earliest;
}

/**
 * Runs a single deterministic DAG scheduling simulation.
 *
 * @param {object} params
 * @param {object} [params.clusterConfig]
 * @param {object} params.scenario - { name, tasks, dynamicTasks, outages }
 * @param {function} params.createDagScheduler
 */
export function runDagSimulation({ clusterConfig = createDefaultClusterConfig(), scenario, createDagScheduler }) {
  const cfg = cloneClusterConfig(clusterConfig);
  const poolById = new Map(cfg.pools.map((p) => [p.id, p]));
  const outages = scenario.outages ?? [];

  // Initialize task registry with static tasks only (dynamicTasks stay hidden until triggered!)
  const taskMap = new Map();
  const initialPublicTasks = [];
  for (const t of scenario.tasks) {
    const rec = {
      ...t,
      deps: [...t.deps],
      attempts: 0,
      status: 'pending', // pending | ready | running | completed
      completedAtMs: null,
    };
    taskMap.set(t.id, rec);
    initialPublicTasks.push(publicTaskView(rec));
  }

  // Dynamic follow-up triggers: triggerTaskId -> Array<taskSpec>
  const dynamicByTrigger = new Map();
  for (const dt of scenario.dynamicTasks ?? []) {
    const list = dynamicByTrigger.get(dt.triggerTaskId) ?? [];
    list.push(dt);
    dynamicByTrigger.set(dt.triggerTaskId, list);
  }

  // Per-pool runtime state
  const poolState = new Map();
  for (const p of cfg.pools) {
    poolState.set(p.id, {
      cfg: p,
      slots: Array.from({ length: p.maxConcurrency }, (_, idx) => ({
        slotIndex: idx,
        busyTaskId: null,
        busyUntilMs: null,
        warmRepoId: null,
        warmModulePrefix: null,
        warmExpiresAtMs: -1,
      })),
      rpmTimestamps: [],
      recentFailures: 0,
      lastFailureAtMs: null,
      consecutiveFailures: 0,
    });
  }

  const completedIds = new Set();
  const activeLocks = new Set();
  const runningByTaskId = new Map(); // taskId -> { task, poolId, slotIndex, startMs, endMs, willFail, failReason, costUsd, warmth }

  let nowMs = 0;
  let totalCostUsd = 0;
  let failedAttempts = 0;
  let invalidDispatches = 0;
  let tierViolations = 0;
  let lockViolations = 0;
  let depViolations = 0;
  let moduleWarmHits = 0;
  let repoWarmHits = 0;
  let coldStarts = 0;
  let totalDispatches = 0;
  let scheduledWakeMs = null;
  let dynamicInjectedCount = 0;

  const tStartCpu = performance.now();
  const scheduler = createDagScheduler(cloneClusterConfig(cfg), {
    scenarioName: scenario.name,
    tasks: initialPublicTasks,
  });
  if (!scheduler || typeof scheduler.onEvent !== 'function') {
    throw new Error('createDagScheduler must return an object with onEvent(state)');
  }

  function refreshReadyTasks() {
    for (const rec of taskMap.values()) {
      if (rec.status === 'pending' && rec.deps.every((d) => completedIds.has(d))) {
        rec.status = 'ready';
      }
    }
  }

  function pruneRpm(ps, t) {
    const cutoff = t - cfg.rpmWindowMs;
    while (ps.rpmTimestamps.length > 0 && ps.rpmTimestamps[0] <= cutoff) {
      ps.rpmTimestamps.shift();
    }
  }

  function buildStateSnapshot(recentEvents, newlyAdded) {
    const readyTasks = [];
    for (const rec of taskMap.values()) {
      if (rec.status === 'ready') readyTasks.push(publicTaskView(rec));
    }
    const runningTasks = [];
    for (const run of runningByTaskId.values()) {
      runningTasks.push({
        taskId: run.task.id,
        poolId: run.poolId,
        slotIndex: run.slotIndex,
        startedAtMs: run.startMs,
        estimatedEndMs: run.estEndMs,
        repoId: run.task.repoId,
        modulePrefix: run.task.modulePrefix,
        lockGroup: run.task.lockGroup ?? null,
      });
    }
    const pools = cfg.pools.map((p) => {
      const ps = poolState.get(p.id);
      pruneRpm(ps, nowMs);
      const freeSlots = [];
      const busySlots = [];
      for (const s of ps.slots) {
        const warmActive = s.warmRepoId !== null && nowMs <= s.warmExpiresAtMs;
        if (s.busyTaskId === null) {
          freeSlots.push({
            slotIndex: s.slotIndex,
            warmRepoId: warmActive ? s.warmRepoId : null,
            warmModulePrefix: warmActive ? s.warmModulePrefix : null,
            warmExpiresAtMs: warmActive ? s.warmExpiresAtMs : null,
          });
        } else {
          const run = runningByTaskId.get(s.busyTaskId);
          busySlots.push({
            slotIndex: s.slotIndex,
            taskId: s.busyTaskId,
            estimatedFreeAtMs: run ? run.estEndMs : nowMs,
            nextWarmRepoId: run ? run.task.repoId : null,
            nextWarmModulePrefix: run ? run.task.modulePrefix : null,
          });
        }
      }
      const nextRpmSlotAtMs =
        ps.rpmTimestamps.length >= p.maxRpm ? ps.rpmTimestamps[0] + cfg.rpmWindowMs : nowMs;
      return {
        id: p.id,
        tier: p.tier,
        speed: p.speed,
        maxConcurrency: p.maxConcurrency,
        maxRpm: p.maxRpm,
        rpmUsedLast60s: ps.rpmTimestamps.length,
        rpmAvailable: Math.max(0, p.maxRpm - ps.rpmTimestamps.length),
        nextRpmSlotAtMs,
        freeSlots,
        busySlots,
        recentFailures: ps.recentFailures,
        consecutiveFailures: ps.consecutiveFailures,
        lastFailureAtMs: ps.lastFailureAtMs,
      };
    });

    return {
      nowMs,
      readyTasks,
      runningTasks,
      completedTaskIds: Array.from(completedIds),
      activeLocks: Array.from(activeLocks),
      pools,
      events: recentEvents,
      dynamicTasksAdded: newlyAdded,
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
    };
  }

  function applyDispatch(d) {
    if (!d || typeof d !== 'object' || typeof d.taskId !== 'string' || typeof d.poolId !== 'string') {
      invalidDispatches += 1;
      return false;
    }
    const task = taskMap.get(d.taskId);
    const pool = poolById.get(d.poolId);
    if (!task || !pool) {
      invalidDispatches += 1;
      return false;
    }
    if (task.status !== 'ready') {
      if (task.status === 'pending') depViolations += 1;
      else invalidDispatches += 1;
      return false;
    }
    if (pool.tier < task.minTier) {
      tierViolations += 1;
      return false;
    }
    if (task.lockGroup && activeLocks.has(task.lockGroup)) {
      lockViolations += 1;
      return false;
    }
    const ps = poolState.get(pool.id);
    pruneRpm(ps, nowMs);
    if (ps.rpmTimestamps.length >= pool.maxRpm) {
      invalidDispatches += 1;
      return false;
    }

    let slot = null;
    if (d.slotIndex !== undefined && d.slotIndex !== null) {
      if (!Number.isInteger(d.slotIndex) || d.slotIndex < 0 || d.slotIndex >= ps.slots.length) {
        invalidDispatches += 1;
        return false;
      }
      if (ps.slots[d.slotIndex].busyTaskId !== null) {
        invalidDispatches += 1;
        return false;
      }
      slot = ps.slots[d.slotIndex];
    } else {
      // If slotIndex is omitted, pick the lowest-index free slot (cache affinity requires explicit slot choice)
      for (const s of ps.slots) {
        if (s.busyTaskId === null) {
          slot = s;
          break;
        }
      }
    }
    if (!slot) {
      invalidDispatches += 1;
      return false;
    }

    const warmActive = slot.warmRepoId !== null && nowMs <= slot.warmExpiresAtMs;
    const warmth =
      warmActive && slot.warmRepoId === task.repoId && slot.warmModulePrefix === task.modulePrefix
        ? 'module'
        : warmActive && slot.warmRepoId === task.repoId
          ? 'repo'
          : 'cold';

    // Nominal estimate (known to scheduler) vs actual perturbed duration (unknown to scheduler)
    const nominal = estimateAttemptCostAndDuration(task, pool, warmth, 1.0);
    const actual = estimateAttemptCostAndDuration(task, pool, warmth, task.durationFactor ?? 1.0);

    const attemptIndex = task.attempts;
    task.attempts += 1;
    task.status = 'running';
    slot.busyTaskId = task.id;
    slot.busyUntilMs = nowMs + actual.durationMs;
    ps.rpmTimestamps.push(nowMs);
    if (task.lockGroup) activeLocks.add(task.lockGroup);

    totalDispatches += 1;
    if (warmth === 'module') moduleWarmHits += 1;
    else if (warmth === 'repo') repoWarmHits += 1;
    else coldStarts += 1;

    // Check failure conditions: outage OR deterministic first-attempt transient fault
    const plannedEndMs = nowMs + actual.durationMs;
    let willFail = false;
    let failReason = null;
    let eventEndMs = plannedEndMs;

    const outageHit = findOutageInterrupt(outages, pool.id, nowMs, plannedEndMs);
    if (outageHit) {
      willFail = true;
      failReason = 'pool-outage';
      eventEndMs = outageHit.failAtMs;
    } else if (task.failOnAttempt === attemptIndex) {
      willFail = true;
      failReason = 'transient-worker-error';
      eventEndMs = nowMs + Math.max(2000, Math.round(actual.durationMs * 0.45));
    }

    // Cost charged on completion vs failure
    const effectiveCostUsd = willFail
      ? ((actual.cacheReadTokens * pool.cacheReadRatePerM +
          actual.cacheWriteTokens * pool.cacheWriteRatePerM +
          task.newInputTokens * pool.inputRatePerM) *
          0.35 +
          task.outputTokens * pool.outputRatePerM * 0.25) /
        1_000_000
      : actual.costUsd;

    runningByTaskId.set(task.id, {
      task,
      poolId: pool.id,
      slotIndex: slot.slotIndex,
      startMs: nowMs,
      estEndMs: nowMs + nominal.durationMs,
      endMs: eventEndMs,
      willFail,
      failReason,
      costUsd: effectiveCostUsd,
      warmth,
    });
    return true;
  }

  refreshReadyTasks();

  let eventCount = 0;
  let pendingEvents = [{ type: 'init', atMs: 0 }];
  let pendingDynamic = [];
  let stalled = false;

  while (completedIds.size < taskMap.size && eventCount < MAX_SIM_EVENTS) {
    eventCount += 1;

    // Invoke scheduler at current nowMs
    const stateSnap = buildStateSnapshot(pendingEvents, pendingDynamic);
    pendingEvents = [];
    pendingDynamic = [];
    const response = scheduler.onEvent(stateSnap);

    let dispatches = [];
    let wakeAtMs = null;
    if (Array.isArray(response)) {
      dispatches = response;
    } else if (response && typeof response === 'object') {
      if (Array.isArray(response.dispatches)) dispatches = response.dispatches;
      if (Number.isFinite(response.wakeAtMs) && response.wakeAtMs > nowMs) {
        wakeAtMs = Math.ceil(response.wakeAtMs);
      } else if (Number.isFinite(response.wakeAfterMs) && response.wakeAfterMs > 0) {
        wakeAtMs = nowMs + Math.ceil(response.wakeAfterMs);
      }
    }

    let acceptedAny = false;
    for (const d of dispatches) {
      if (applyDispatch(d)) acceptedAny = true;
    }
    if (wakeAtMs !== null) {
      scheduledWakeMs = scheduledWakeMs === null ? wakeAtMs : Math.min(scheduledWakeMs, wakeAtMs);
    }

    if (completedIds.size >= taskMap.size) break;

    // Find next event timestamp
    let nextTime = Infinity;
    for (const run of runningByTaskId.values()) {
      if (run.endMs < nextTime) nextTime = run.endMs;
    }
    if (scheduledWakeMs !== null && scheduledWakeMs < nextTime) {
      nextTime = scheduledWakeMs;
    }
    // Also check RPM window unlock if tasks are ready and some eligible pool is RPM-capped
    const hasReady = Array.from(taskMap.values()).some((t) => t.status === 'ready');
    if (hasReady) {
      for (const ps of poolState.values()) {
        pruneRpm(ps, nowMs);
        if (ps.rpmTimestamps.length >= ps.cfg.maxRpm) {
          const unlockAt = ps.rpmTimestamps[0] + cfg.rpmWindowMs;
          if (unlockAt > nowMs && unlockAt < nextTime) nextTime = unlockAt;
        }
      }
    }

    if (!Number.isFinite(nextTime)) {
      // No running tasks, no scheduled wake, no RPM wait -> scheduler deadlocked with ready tasks!
      if (!acceptedAny) {
        stalled = true;
        break;
      }
      continue;
    }

    if (nextTime < nowMs) nextTime = nowMs;
    nowMs = nextTime;
    if (scheduledWakeMs !== null && scheduledWakeMs <= nowMs) {
      scheduledWakeMs = null;
      pendingEvents.push({ type: 'wake', atMs: nowMs });
    }

    // Settle all running tasks completing/failing at nowMs (deterministic order by taskId)
    const finished = Array.from(runningByTaskId.values())
      .filter((r) => r.endMs <= nowMs)
      .sort((a, b) => a.task.id.localeCompare(b.task.id));

    for (const run of finished) {
      runningByTaskId.delete(run.task.id);
      const ps = poolState.get(run.poolId);
      const slot = ps.slots[run.slotIndex];
      slot.busyTaskId = null;
      slot.busyUntilMs = null;
      if (run.task.lockGroup) activeLocks.delete(run.task.lockGroup);
      totalCostUsd += run.costUsd;

      if (run.willFail) {
        failedAttempts += 1;
        ps.recentFailures += 1;
        ps.consecutiveFailures += 1;
        ps.lastFailureAtMs = nowMs;
        run.task.status = 'ready';
        pendingEvents.push({
          type: 'task_failed',
          atMs: nowMs,
          taskId: run.task.id,
          poolId: run.poolId,
          slotIndex: run.slotIndex,
          reason: run.failReason,
        });
      } else {
        ps.consecutiveFailures = 0;
        slot.warmRepoId = run.task.repoId;
        slot.warmModulePrefix = run.task.modulePrefix;
        slot.warmExpiresAtMs = nowMs + cfg.cacheTtlMs;
        run.task.status = 'completed';
        run.task.completedAtMs = nowMs;
        completedIds.add(run.task.id);
        pendingEvents.push({
          type: 'task_completed',
          atMs: nowMs,
          taskId: run.task.id,
          poolId: run.poolId,
          slotIndex: run.slotIndex,
          costUsd: Number(run.costUsd.toFixed(6)),
          warmth: run.warmth,
        });

        // Inject any dynamic follow-up tasks triggered by this task's completion
        const triggered = dynamicByTrigger.get(run.task.id);
        if (triggered) {
          for (const dt of triggered) {
            const rec = {
              ...dt,
              deps: [...dt.deps],
              attempts: 0,
              status: 'pending',
              completedAtMs: null,
            };
            taskMap.set(rec.id, rec);
            dynamicInjectedCount += 1;
            pendingDynamic.push(publicTaskView(rec));
          }
        }
      }
    }

    refreshReadyTasks();
  }

  const runtimeMs = performance.now() - tStartCpu;
  const allCompleted = !stalled && completedIds.size === taskMap.size && runningByTaskId.size === 0;
  const cacheHitRate =
    totalDispatches > 0 ? (moduleWarmHits + 0.75 * repoWarmHits) / totalDispatches : 0;

  return {
    scenario: scenario.name,
    allCompleted,
    stalled,
    makespanMs: allCompleted ? nowMs : 1e9,
    makespanSec: allCompleted ? Number((nowMs / 1000).toFixed(2)) : 1e6,
    totalCostUsd: allCompleted ? Number(totalCostUsd.toFixed(4)) : 1e6,
    totalTasks: taskMap.size,
    completedTasks: completedIds.size,
    dynamicInjectedCount,
    failedAttempts,
    invalidDispatches,
    tierViolations,
    lockViolations,
    depViolations,
    totalDispatches,
    moduleWarmHits,
    repoWarmHits,
    coldStarts,
    cacheHitRate: Number(cacheHitRate.toFixed(4)),
    runtimeMs: Number(runtimeMs.toFixed(2)),
  };
}
