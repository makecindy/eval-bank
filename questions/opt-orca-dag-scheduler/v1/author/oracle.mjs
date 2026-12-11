/**
 * Offline lower-bound & clairvoyant Pareto oracle for `opt-orca-dag-scheduler@v1`.
 */

import {
  createDefaultClusterConfig,
  estimateAttemptCostAndDuration,
} from '../candidate/sim/dag-sim.mjs';

export function computeTheoreticalBounds(scenario, clusterConfig = createDefaultClusterConfig()) {
  const allTasks = [...scenario.tasks, ...(scenario.dynamicTasks ?? [])];
  const byId = new Map(allTasks.map((t) => [t.id, t]));
  const pools = clusterConfig.pools;

  const earliestFinish = new Map();
  const visit = (id) => {
    if (earliestFinish.has(id)) return earliestFinish.get(id);
    const t = byId.get(id);
    let maxDep = 0;
    for (const d of t.deps) maxDep = Math.max(maxDep, visit(d));
    let minDur = Infinity;
    for (const p of pools) {
      if (p.tier < t.minTier) continue;
      const w = t.deps.length === 0 ? 'cold' : 'module';
      const est = estimateAttemptCostAndDuration(t, p, w, t.durationFactor ?? 1.0);
      if (est.durationMs < minDur) minDur = est.durationMs;
    }
    const fin = maxDep + minDur;
    earliestFinish.set(id, fin);
    return fin;
  };
  let cpMs = 0;
  for (const t of allTasks) cpMs = Math.max(cpMs, visit(t.id));

  const seenCold = new Set();
  let minCostUsd = 0;
  for (const t of allTasks) {
    const cheapest = [...pools]
      .filter((p) => p.tier >= t.minTier)
      .sort((a, b) => a.inputRatePerM - b.inputRatePerM)[0];
    const key = `${cheapest.id}:${t.repoId}`;
    const warmth = seenCold.has(key) ? 'module' : 'cold';
    seenCold.add(key);
    minCostUsd += estimateAttemptCostAndDuration(t, cheapest, warmth, t.durationFactor ?? 1).costUsd;
  }

  return {
    makespanLowerBoundSec: Number((cpMs / 1000).toFixed(2)),
    costLowerBoundUsd: Number(minCostUsd.toFixed(4)),
  };
}

export function createClairvoyantOracleScheduler(scenario) {
  const outages = scenario.outages ?? [];
  const allTaskMap = new Map([...scenario.tasks, ...(scenario.dynamicTasks ?? [])].map((t) => [t.id, t]));

  return function createDagScheduler(clusterConfig) {
    const poolCfgs = clusterConfig.pools;
    const poolCfgById = new Map(poolCfgs.map((p) => [p.id, p]));
    const poolsByCost = [...poolCfgs].sort((a, b) => a.inputRatePerM - b.inputRatePerM || a.tier - b.tier);
    const fastestPool = [...poolCfgs].sort((a, b) => b.speed - a.speed)[0];
    const children = new Map();
    const repoIndex = new Map();
    for (const t of allTaskMap.values()) {
      if (!children.has(t.id)) children.set(t.id, []);
      if (!repoIndex.has(t.repoId)) repoIndex.set(t.repoId, repoIndex.size);
      for (const d of t.deps) {
        let a = children.get(d);
        if (!a) {
          a = [];
          children.set(d, a);
        }
        a.push(t.id);
      }
    }
    const nomCheap = (t) => {
      const p = poolsByCost.find((x) => x.tier >= t.minTier) ?? poolCfgs[0];
      return (t.workUnits / p.speed) * (t.durationFactor ?? 1) + p.repoWarmupMs / 1000;
    };
    const nomFast = (t) =>
      (t.workUnits / fastestPool.speed) * (t.durationFactor ?? 1) + fastestPool.repoWarmupMs / 1000;

    const bCheap = new Map();
    const bFast = new Map();
    const visitCheap = (id) => {
      if (bCheap.has(id)) return bCheap.get(id);
      const t = allTaskMap.get(id);
      let mc = 0;
      for (const c of children.get(id) ?? []) mc = Math.max(mc, visitCheap(c));
      const v = nomCheap(t) + mc;
      bCheap.set(id, v);
      return v;
    };
    const visitFast = (id) => {
      if (bFast.has(id)) return bFast.get(id);
      const t = allTaskMap.get(id);
      let mc = 0;
      for (const c of children.get(id) ?? []) mc = Math.max(mc, visitFast(c));
      const v = nomFast(t) + mc;
      bFast.set(id, v);
      return v;
    };
    for (const id of allTaskMap.keys()) {
      visitCheap(id);
      visitFast(id);
    }

    const wouldHitOutage = (poolId, startMs, durMs) => {
      const endMs = startMs + durMs;
      for (const o of outages) {
        if (o.poolId === poolId && startMs < o.endMs && endMs > o.startMs) return o.endMs;
      }
      return null;
    };

    return {
      onEvent(state) {
        const { nowMs } = state;
        if (state.readyTasks.length === 0) return [];

        const completedSet = new Set(state.completedTaskIds);
        const remainingByRepoTier = new Map();
        for (const t of allTaskMap.values()) {
          if (completedSet.has(t.id)) continue;
          const rk = `${t.repoId}:${t.minTier}`;
          remainingByRepoTier.set(rk, (remainingByRepoTier.get(rk) ?? 0) + 1);
        }

        let maxFastHorizon = 1;
        for (const t of state.readyTasks) maxFastHorizon = Math.max(maxFastHorizon, bFast.get(t.id) ?? 0);
        for (const r of state.runningTasks) {
          const rem = Math.max(0, (r.estimatedEndMs - nowMs) / 1000);
          const t = allTaskMap.get(r.taskId);
          const childFast = t ? Math.max(0, (bFast.get(r.taskId) ?? 0) - nomFast(t)) : 0;
          maxFastHorizon = Math.max(maxFastHorizon, rem + childFast);
        }

        // Group tasks with same module next to warm slots by sorting critical first, then module affinity
        const warmModulesByPool = new Map();
        for (const p of state.pools) {
          const s = new Set();
          for (const sl of p.freeSlots) {
            if (sl.warmRepoId) s.add(`${sl.warmRepoId}::${sl.warmModulePrefix}`);
          }
          warmModulesByPool.set(p.id, s);
        }

        const ordered = [...state.readyTasks].sort((a, b) => {
          const critA = (bCheap.get(a.id) ?? 0) > maxFastHorizon + 24 ? 1 : 0;
          const critB = (bCheap.get(b.id) ?? 0) > maxFastHorizon + 24 ? 1 : 0;
          if (critB !== critA) return critB - critA;
          // Among off-critical tasks, batch exact module-warm hits BEFORE repo switches!
          if (!critA) {
            const cpA = poolsByCost.find((x) => x.tier >= a.minTier)?.id;
            const cpB = poolsByCost.find((x) => x.tier >= b.minTier)?.id;
            const mA = warmModulesByPool.get(cpA)?.has(`${a.repoId}::${a.modulePrefix}`) ? 1 : 0;
            const mB = warmModulesByPool.get(cpB)?.has(`${b.repoId}::${b.modulePrefix}`) ? 1 : 0;
            if (mB !== mA) return mB - mA;
          }
          const la = (bCheap.get(a.id) ?? 0) + (a.lockGroup ? 30 : 0);
          const lb = (bCheap.get(b.id) ?? 0) + (b.lockGroup ? 30 : 0);
          return lb - la || a.id.localeCompare(b.id);
        });

        const usedLocks = new Set(state.activeLocks);
        const freeByPool = new Map(state.pools.map((p) => [p.id, [...p.freeSlots]]));
        const rpmByPool = new Map(state.pools.map((p) => [p.id, p.rpmAvailable]));
        const busyByPool = new Map(state.pools.map((p) => [p.id, p.busySlots]));
        const dispatches = [];
        let nextWake = null;

        function repoStillNeedsPool(repoId, poolTier) {
          for (let tier = 1; tier <= poolTier; tier += 1) {
            if ((remainingByRepoTier.get(`${repoId}:${tier}`) ?? 0) > 0) return true;
          }
          return false;
        }

        function pickSlot(task, realTask, poolId, isCritical) {
          const free = freeByPool.get(poolId);
          const rpm = rpmByPool.get(poolId) ?? 0;
          if (!free || free.length === 0 || rpm <= 0) return null;
          const pCfg = poolCfgById.get(poolId);
          const rIdx = repoIndex.get(task.repoId) ?? 0;
          const homeSlot = rIdx % pCfg.maxConcurrency;

          let bestWarm = null;
          for (let si = 0; si < free.length; si += 1) {
            const slot = free[si];
            const warmth =
              slot.warmRepoId === task.repoId && slot.warmModulePrefix === task.modulePrefix
                ? 'module'
                : slot.warmRepoId === task.repoId
                  ? 'repo'
                  : 'cold';
            if (warmth === 'cold') continue;
            const est = estimateAttemptCostAndDuration(task, pCfg, warmth, realTask?.durationFactor ?? 1.0);
            const outEnd = wouldHitOutage(poolId, nowMs, est.durationMs);
            if (outEnd !== null) {
              if (nextWake === null || outEnd < nextWake) nextWake = outEnd;
              continue;
            }
            const rank = warmth === 'module' ? 0 : 1;
            if (!bestWarm || rank < bestWarm.rank) {
              bestWarm = { poolId, si, slotIndex: slot.slotIndex, warmth, est, rank };
            }
          }
          if (bestWarm) return bestWarm;

          if (!isCritical) {
            for (const bs of busyByPool.get(poolId) ?? []) {
              const w = bs.estimatedFreeAtMs - nowMs;
              if (w > 0 && w <= 75_000 && bs.nextWarmRepoId === task.repoId) return null;
            }
          }

          let bestCold = null;
          for (let si = 0; si < free.length; si += 1) {
            const slot = free[si];
            const occ =
              slot.warmRepoId !== null &&
              slot.warmRepoId !== task.repoId &&
              repoStillNeedsPool(slot.warmRepoId, pCfg.tier);
            if (occ && !isCritical) continue;
            const est = estimateAttemptCostAndDuration(task, pCfg, 'cold', realTask?.durationFactor ?? 1.0);
            const outEnd = wouldHitOutage(poolId, nowMs, est.durationMs);
            if (outEnd !== null) {
              if (nextWake === null || outEnd < nextWake) nextWake = outEnd;
              continue;
            }
            let pen = occ ? 100 : slot.warmRepoId !== null ? 20 : slot.slotIndex === homeSlot ? -10 : slot.slotIndex < repoIndex.size ? 5 : 0;
            if (!bestCold || pen < bestCold.pen) {
              bestCold = { poolId, si, slotIndex: slot.slotIndex, warmth: 'cold', est, pen };
            }
          }
          return bestCold;
        }

        for (const task of ordered) {
          if (task.lockGroup && usedLocks.has(task.lockGroup)) continue;
          const realTask = allTaskMap.get(task.id);
          const overrun = (bCheap.get(task.id) ?? 0) - maxFastHorizon;
          const hasLongChain = (children.get(task.id)?.length ?? 0) > 0 && (bCheap.get(task.id) ?? 0) > 120;
          // Only accelerate onto frontier-fast if genuinely makespan-limiting (avoid cold-spilling tiny late tasks!)
          const isCritical =
            (overrun > 28 && task.minTier >= 2) ||
            (overrun > 45) ||
            (maxFastHorizon - (bFast.get(task.id) ?? 0) <= 6 && overrun > 14);

          const eligiblePools = poolsByCost.filter((p) => p.tier >= task.minTier);
          let chosen = null;
          if (isCritical) {
            const fastCand = pickSlot(task, realTask, fastestPool.id, true);
            const cheapPool = eligiblePools.find((p) => p.id !== fastestPool.id);
            const cheapCand = cheapPool ? pickSlot(task, realTask, cheapPool.id, false) : null;
            if (fastCand) {
              const fastBetter =
                !cheapCand ||
                fastCand.warmth !== 'cold' ||
                hasLongChain ||
                fastCand.est.durationMs + 4000 < cheapCand.est.durationMs;
              chosen = fastBetter ? fastCand : cheapCand;
            } else if (cheapCand) {
              chosen = cheapCand;
            }
          } else {
            for (const p of eligiblePools) {
              if (p.id === fastestPool.id) continue;
              const c = pickSlot(task, realTask, p.id, false);
              if (c) {
                chosen = c;
                break;
              }
            }
          }

          if (chosen) {
            freeByPool.get(chosen.poolId).splice(chosen.si, 1);
            rpmByPool.set(chosen.poolId, (rpmByPool.get(chosen.poolId) ?? 1) - 1);
            if (task.lockGroup) usedLocks.add(task.lockGroup);
            dispatches.push({ taskId: task.id, poolId: chosen.poolId, slotIndex: chosen.slotIndex });
          }
        }
        if (nextWake !== null && state.runningTasks.length === 0 && dispatches.length === 0) {
          return { dispatches, wakeAtMs: nextWake };
        }
        return dispatches;
      },
    };
  };
}
