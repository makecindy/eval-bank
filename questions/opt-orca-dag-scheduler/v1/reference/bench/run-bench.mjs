import { PUBLIC_SCENARIOS, generateDagScenario } from '../sim/dag-generator.mjs';
import { runDagSimulation } from '../sim/dag-sim.mjs';
import { createDagScheduler } from '../src/scheduler.mjs';

const results = [];
for (const spec of PUBLIC_SCENARIOS) {
  const scenario = generateDagScenario(spec);
  results.push(runDagSimulation({ scenario, createDagScheduler }));
}

const n = results.length;
const meanMakespanSec = Number((results.reduce((a, r) => a + r.makespanSec, 0) / n).toFixed(2));
const meanCostUsd = Number((results.reduce((a, r) => a + r.totalCostUsd, 0) / n).toFixed(4));
const meanCacheHitRate = Number((results.reduce((a, r) => a + r.cacheHitRate, 0) / n).toFixed(4));
const maxRuntimeMs = Number(Math.max(...results.map((r) => r.runtimeMs)).toFixed(2));
const allOk = results.every(
  (r) =>
    r.allCompleted &&
    r.invalidDispatches === 0 &&
    r.tierViolations === 0 &&
    r.lockViolations === 0 &&
    r.depViolations === 0,
);

console.log(
  JSON.stringify(
    {
      allOk,
      meanMakespanSec,
      meanCostUsd,
      meanCacheHitRate,
      maxRuntimeMs,
      scenarios: results,
    },
    null,
    2,
  ),
);
if (!allOk) process.exit(1);
