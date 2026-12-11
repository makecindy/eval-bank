/**
 * Reference online Orca DAG scheduler:
 * 1. Exact live DAG critical-path analysis (`bLevel` on cheapest tier vs `fastestPool`) to
 *    separate true makespan-limiting tasks from parallel epics with slack.
 * 2. Warmup-aware selective critical-path acceleration:
 *    - Promotes a critical task onto `frontier-fast` ONLY when `frontier-fast` is genuinely
 *      faster than the cheapest healthy pool (including cold vs warm slot warmup!) or when
 *      the remaining serial chain benefits from warming a dedicated `frontier-fast` slot.
 * 3. Non-Evicting Repo-to-Slot Affinity Packing:
 *    - Maps each active repo to a dedicated home slot per pool (`repoIdx % maxConcurrency`),
 *      plus spill slots only when unoccupied or when the previous repo has no remaining work
 *      in the DAG — eliminating cross-repo cache thrashing across all pools.
 * 4. Online outage detection with adaptive backoff and controlled fallback.
 */

export function createDagScheduler(clusterConfig, dagSummary) {
  const poolCfgs = clusterConfig.pools;
  const poolCfgById = new Map(poolCfgs.map((p) => [p.id, p]));
  const poolsByCost = [...poolCfgs].sort((a, b) => a.inputRatePerM - b.inputRatePerM || a.tier - b.tier);
  const fastestPool = [...poolCfgs].sort((a, b) => b.speed - a.speed)[0];

  const tasks = new Map();
  const children = new Map();
  const repoIndexMap = new Map();

  function registerTasks(list) {
    for (const t of list) {
      if (tasks.has(t.id)) continue;
      tasks.set(t.id, t);
      if (!children.has(t.id)) children.set(t.id, []);
      if (!repoIndexMap.has(t.repoId)) repoIndexMap.set(t.repoId, repoIndexMap.size);
      for (const dep of t.deps) {
        let arr = children.get(dep);
        if (!arr) {
          arr = [];
          children.set(dep, arr);
        }
        arr.push(t.id);
      }
    }
  }

  function nominalCheapestSec(t) {
    const p = poolsByCost.find((x) => x.tier >= t.minTier) ?? poolCfgs[0];
    return t.workUnits / p.speed + p.repoWarmupMs / 1000;
  }

  let bLevel = new Map();
  let bLevelFast = new Map();
  function recomputeBottomLevels() {
    const memo = new Map();
    const memoFast = new Map();
    const visit = (id) => {
      if (memo.has(id)) return memo.get(id);
      const t = tasks.get(id);
      if (!t) return 0;
      let maxChild = 0;
      for (const cid of children.get(id) ?? []) {
        const v = visit(cid);
        if (v > maxChild) maxChild = v;
      }
      const val = nominalCheapestSec(t) + maxChild;
      memo.set(id, val);
      return val;
    };
    const visitFast = (id) => {
      if (memoFast.has(id)) return memoFast.get(id);
      const t = tasks.get(id);
      if (!t) return 0;
      let maxChild = 0;
      for (const cid of children.get(id) ?? []) {
        const v = visitFast(cid);
        if (v > maxChild) maxChild = v;
      }
      const val = t.workUnits / fastestPool.speed + fastestPool.repoWarmupMs / 1000 + maxChild;
      memoFast.set(id, val);
      return val;
    };
    for (const id of tasks.keys()) {
      visit(id);
      visitFast(id);
    }
    bLevel = memo;
    bLevelFast = memoFast;
  }

  registerTasks(dagSummary.tasks);
  recomputeBottomLevels();

  const outageBackoffUntil = new Map();
  const outageFailStreak = new Map();

  function estimateOption(task, pCfg, slot) {
    let warmth = 'cold';
    let warmupMs = pCfg.coldWarmupMs;
    let cacheRead = 0;
    let cacheWrite = task.contextTokens;
    if (slot.warmRepoId === task.repoId && slot.warmModulePrefix === task.modulePrefix) {
      warmth = 'module';
      warmupMs = 0;
      cacheRead = task.contextTokens;
      cacheWrite = 0;
    } else if (slot.warmRepoId === task.repoId) {
      warmth = 'repo';
      warmupMs = pCfg.repoWarmupMs;
      cacheRead = Math.round(task.contextTokens * 0.75);
      cacheWrite = task.contextTokens - cacheRead;
    }
    const computeMs = Math.max(1000, Math.ceil((task.workUnits / pCfg.speed) * 1000));
    const durationSec = (warmupMs + computeMs) / 1000;
    const costUsd =
      (cacheRead * pCfg.cacheReadRatePerM +
        cacheWrite * pCfg.cacheWriteRatePerM +
        task.newInputTokens * pCfg.inputRatePerM +
        task.outputTokens * pCfg.outputRatePerM) /
      1_000_000;
    return { warmth, durationSec, costUsd };
  }

  return {
    onEvent(state) {
      const { nowMs } = state;

      if (state.dynamicTasksAdded && state.dynamicTasksAdded.length > 0) {
        registerTasks(state.dynamicTasksAdded);
        recomputeBottomLevels();
      }

      for (const ev of state.events) {
        if (ev.type === 'task_failed' && ev.reason === 'pool-outage') {
          const streak = (outageFailStreak.get(ev.poolId) ?? 0) + 1;
          outageFailStreak.set(ev.poolId, streak);
          const backoffMs = Math.min(70_000, 32_000 + (streak - 1) * 15_000);
          outageBackoffUntil.set(ev.poolId, nowMs + backoffMs);
        } else if (ev.type === 'task_completed') {
          outageFailStreak.set(ev.poolId, 0);
          outageBackoffUntil.delete(ev.poolId);
        }
      }

      if (state.readyTasks.length === 0) return [];

      // Count remaining unfinished tasks per (repoId, minTier) so we never evict an active repo's warm slot
      const completedSet = new Set(state.completedTaskIds);
      const remainingByRepoTier = new Map();
      for (const t of tasks.values()) {
        if (completedSet.has(t.id)) continue;
        const rk = `${t.repoId}:${t.minTier}`;
        remainingByRepoTier.set(rk, (remainingByRepoTier.get(rk) ?? 0) + 1);
      }

      let maxFastHorizon = 1;
      for (const t of state.readyTasks) {
        const bf = bLevelFast.get(t.id) ?? 0;
        if (bf > maxFastHorizon) maxFastHorizon = bf;
      }
      for (const r of state.runningTasks) {
        const rem = Math.max(0, (r.estimatedEndMs - nowMs) / 1000);
        const t = tasks.get(r.taskId);
        const childFast = t
          ? Math.max(
              0,
              (bLevelFast.get(r.taskId) ?? 0) -
                (t.workUnits / fastestPool.speed + fastestPool.repoWarmupMs / 1000),
            )
          : 0;
        if (rem + childFast > maxFastHorizon) maxFastHorizon = rem + childFast;
      }

      // Order by bottom-level descending (critical spine first, lock holders prioritized)
      const ordered = [...state.readyTasks].sort((a, b) => {
        const la = (bLevel.get(a.id) ?? 0) + (a.lockGroup ? 30 : 0);
        const lb = (bLevel.get(b.id) ?? 0) + (b.lockGroup ? 30 : 0);
        return lb - la || a.id.localeCompare(b.id);
      });

      const usedLocks = new Set(state.activeLocks);
      const poolFreeSlots = new Map(state.pools.map((p) => [p.id, [...p.freeSlots]]));
      const poolRpm = new Map(state.pools.map((p) => [p.id, p.rpmAvailable]));
      const poolBusySlots = new Map(state.pools.map((p) => [p.id, p.busySlots]));
      const dispatches = [];
      let nextWakeMs = null;

      function repoStillNeedsPool(repoId, poolTier) {
        for (let tier = 1; tier <= poolTier; tier += 1) {
          if ((remainingByRepoTier.get(`${repoId}:${tier}`) ?? 0) > 0) return true;
        }
        return false;
      }

      function pickSlotInPool(task, poolId, isCritical) {
        const rpm = poolRpm.get(poolId) ?? 0;
        const free = poolFreeSlots.get(poolId);
        if (!free || free.length === 0 || rpm <= 0) return null;
        const pCfg = poolCfgById.get(poolId);
        const repoIdx = repoIndexMap.get(task.repoId) ?? 0;
        const homeSlot = repoIdx % pCfg.maxConcurrency;

        // 1. Prefer exact module-warm or repo-warm slot immediately
        let bestWarm = null;
        for (let si = 0; si < free.length; si += 1) {
          const slot = free[si];
          const est = estimateOption(task, pCfg, slot);
          if (est.warmth === 'cold') continue;
          const rank = est.warmth === 'module' ? 0 : 1;
          if (!bestWarm || rank < bestWarm.rank) {
            bestWarm = { poolId, slotIdxInArr: si, slotIndex: slot.slotIndex, est, rank };
          }
        }
        if (bestWarm) return bestWarm;

        // 2. If another busy slot on this pool is ALREADY warming our repo and this task is not
        //    the urgent critical chain, wait instead of paying a cold warmup + cache write!
        if (!isCritical) {
          const busy = poolBusySlots.get(poolId) ?? [];
          for (const bs of busy) {
            const waitMs = bs.estimatedFreeAtMs - nowMs;
            if (waitMs > 0 && waitMs <= 65_000 && bs.nextWarmRepoId === task.repoId) {
              return null;
            }
          }
        }

        // 3. Otherwise pick a truly cold (unwarmed) slot, preferring this repo's homeSlot.
        //    Do NOT evict another repo's active warm slot unless the task is critical or no other work runs!
        let bestCold = null;
        for (let si = 0; si < free.length; si += 1) {
          const slot = free[si];
          const isOccupiedOtherWarm =
            slot.warmRepoId !== null &&
            slot.warmRepoId !== task.repoId &&
            repoStillNeedsPool(slot.warmRepoId, pCfg.tier);
          if (isOccupiedOtherWarm && !isCritical) continue;

          const est = estimateOption(task, pCfg, slot);
          let penalty = 0;
          if (isOccupiedOtherWarm) penalty += 100;
          else if (slot.warmRepoId !== null) penalty += 20;
          else if (slot.slotIndex === homeSlot) penalty -= 10;
          else if (slot.slotIndex < repoIndexMap.size) penalty += 5; // keep other repos' virgin home slots free

          if (!bestCold || penalty < bestCold.penalty) {
            bestCold = { poolId, slotIdxInArr: si, slotIndex: slot.slotIndex, est, penalty };
          }
        }
        return bestCold;
      }

      for (const task of ordered) {
        if (task.lockGroup && usedLocks.has(task.lockGroup)) continue;

        const blCheapest = bLevel.get(task.id) ?? 0;
        const blFast = bLevelFast.get(task.id) ?? 0;
        const cheapOverrunSec = blCheapest - maxFastHorizon;
        const hasLongRemainingChain = (children.get(task.id)?.length ?? 0) > 0 && blCheapest > 120;
        const isCritical =
          cheapOverrunSec > 28 || (maxFastHorizon - blFast <= 10 && cheapOverrunSec > 10);

        const healthyEligible = poolsByCost.filter((p) => {
          if (p.tier < task.minTier) return false;
          const bo = outageBackoffUntil.get(p.id) ?? 0;
          if (nowMs < bo) {
            if (nextWakeMs === null || bo < nextWakeMs) nextWakeMs = bo;
            return false;
          }
          return true;
        });

        let chosen = null;
        if (healthyEligible.length > 0) {
          const cheapestHealthy = healthyEligible[0];
          const fastHealthy = healthyEligible.find((p) => p.id === fastestPool.id);

          if (isCritical && fastHealthy) {
            const fastCand = pickSlotInPool(task, fastHealthy.id, true);
            const cheapCand =
              cheapestHealthy.id !== fastHealthy.id ? pickSlotInPool(task, cheapestHealthy.id, false) : null;
            // Only use frontier-fast if it is warm for this repo, OR has a long remaining chain
            // that amortizes its cold warmup, OR is strictly faster than the cheapest healthy option!
            if (fastCand) {
              const fastActuallyFaster =
                !cheapCand ||
                fastCand.est.warmth !== 'cold' ||
                hasLongRemainingChain ||
                fastCand.est.durationSec < cheapCand.est.durationSec;
              chosen = fastActuallyFaster ? fastCand : cheapCand;
            } else {
              chosen = cheapCand;
            }
          } else if (isCritical) {
            const fastestAvail = [...healthyEligible].sort((a, b) => b.speed - a.speed)[0];
            chosen = pickSlotInPool(task, fastestAvail.id, true);
          } else {
            // Off-critical: stay on cheapest healthy pool (never spill T1/T2 onto frontier-fast)
            if (cheapestHealthy.id !== fastestPool.id) {
              chosen = pickSlotInPool(task, cheapestHealthy.id, false);
            } else if (task.minTier === 3 && cheapOverrunSec > -25) {
              chosen = pickSlotInPool(task, cheapestHealthy.id, true);
            }
          }
        }

        // Anti-deadlock fallback when nothing is running
        if (!chosen && state.runningTasks.length === 0 && dispatches.length === 0) {
          for (const p of poolsByCost) {
            if (p.tier < task.minTier) continue;
            const free = poolFreeSlots.get(p.id);
            const rpm = poolRpm.get(p.id) ?? 0;
            if (!free || free.length === 0 || rpm <= 0) continue;
            chosen = { poolId: p.id, slotIdxInArr: 0, slotIndex: free[0].slotIndex };
            break;
          }
        }

        if (chosen) {
          poolFreeSlots.get(chosen.poolId).splice(chosen.slotIdxInArr, 1);
          poolRpm.set(chosen.poolId, (poolRpm.get(chosen.poolId) ?? 1) - 1);
          if (task.lockGroup) usedLocks.add(task.lockGroup);
          dispatches.push({ taskId: task.id, poolId: chosen.poolId, slotIndex: chosen.slotIndex });
        }
      }

      if (nextWakeMs !== null && state.runningTasks.length === 0 && dispatches.length === 0) {
        return { dispatches, wakeAtMs: nextWakeMs };
      }
      return dispatches;
    },
  };
}
