/**
 * Baseline FIFO greedy Orca DAG scheduler.
 *
 * Iterates ready tasks in arrival order and dispatches each to the first eligible pool
 * with an open slot and RPM budget. Does not compute critical path, does not respect
 * cost tiers or warm repo/module prompt-cache affinity, and does not back off from
 * failing pools.
 */

export function createDagScheduler(clusterConfig, dagSummary) {
  void clusterConfig;
  void dagSummary;

  return {
    onEvent(state) {
      const dispatches = [];
      const usedLocks = new Set(state.activeLocks);
      const poolSlots = new Map();
      const poolRpm = new Map();

      for (const p of state.pools) {
        poolSlots.set(p.id, p.freeSlots.map((s) => s.slotIndex));
        poolRpm.set(p.id, p.rpmAvailable);
      }

      for (const task of state.readyTasks) {
        if (task.lockGroup && usedLocks.has(task.lockGroup)) continue;
        for (const pool of state.pools) {
          if (pool.tier < task.minTier) continue;
          const slots = poolSlots.get(pool.id);
          const rpm = poolRpm.get(pool.id);
          if (!slots || slots.length === 0 || rpm <= 0) continue;

          const slotIndex = slots.shift();
          poolRpm.set(pool.id, rpm - 1);
          if (task.lockGroup) usedLocks.add(task.lockGroup);
          dispatches.push({ taskId: task.id, poolId: pool.id, slotIndex });
          break;
        }
      }

      return dispatches;
    },
  };
}
