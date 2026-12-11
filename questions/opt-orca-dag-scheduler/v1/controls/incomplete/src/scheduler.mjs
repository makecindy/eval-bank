/**
 * Partial optimization control:
 * - Strictly routes each task to its exact matching cost tier (`tier === minTier`, falling back
 *   to the next tier only during outages) so Tier-1/Tier-2 work never spills onto `frontier-fast`.
 * - Adds basic pool outage backoff on outage failures.
 * - Intentionally lacks critical-path (HEFT) prioritization, fast-tier acceleration for
 *   critical-path Tier-3 spine tasks, warm repo/module slot affinity, and strategic waiting.
 */

export function createDagScheduler(clusterConfig, dagSummary) {
  void dagSummary;
  const poolsByCost = [...clusterConfig.pools].sort(
    (a, b) => a.inputRatePerM - b.inputRatePerM || a.tier - b.tier,
  );
  const backoffUntil = new Map();

  return {
    onEvent(state) {
      const { nowMs } = state;
      for (const ev of state.events) {
        if (ev.type === 'task_failed' && ev.reason === 'pool-outage') {
          backoffUntil.set(ev.poolId, nowMs + 45_000);
        } else if (ev.type === 'task_completed') {
          backoffUntil.delete(ev.poolId);
        }
      }

      const dispatches = [];
      const usedLocks = new Set(state.activeLocks);
      const freeSlotsByPool = new Map(state.pools.map((p) => [p.id, p.freeSlots.map((s) => s.slotIndex)]));
      const rpmByPool = new Map(state.pools.map((p) => [p.id, p.rpmAvailable]));
      let nextWake = null;

      for (const task of state.readyTasks) {
        if (task.lockGroup && usedLocks.has(task.lockGroup)) continue;

        // Only consider cheapest non-backed-off pool tier; do not spill onto expensive tiers!
        const eligible = poolsByCost.filter((p) => {
          if (p.tier < task.minTier) return false;
          const bo = backoffUntil.get(p.id) ?? 0;
          if (nowMs < bo) {
            if (nextWake === null || bo < nextWake) nextWake = bo;
            return false;
          }
          return true;
        });

        let chosen = null;
        if (eligible.length > 0) {
          const cheapest = eligible[0];
          const slots = freeSlotsByPool.get(cheapest.id);
          const rpm = rpmByPool.get(cheapest.id) ?? 0;
          if (slots && slots.length > 0 && rpm > 0) {
            chosen = { poolId: cheapest.id, slotIndex: slots.shift() };
            rpmByPool.set(cheapest.id, rpm - 1);
          }
        } else if (state.runningTasks.length === 0 && dispatches.length === 0) {
          for (const pCfg of poolsByCost) {
            if (pCfg.tier < task.minTier) continue;
            const slots = freeSlotsByPool.get(pCfg.id);
            const rpm = rpmByPool.get(pCfg.id) ?? 0;
            if (slots && slots.length > 0 && rpm > 0) {
              chosen = { poolId: pCfg.id, slotIndex: slots.shift() };
              rpmByPool.set(pCfg.id, rpm - 1);
              break;
            }
          }
        }

        if (chosen) {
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
}
