/**
 * Public 14-day routing cost benchmark (protected read-only).
 * Runs the 2 public 14-day scenarios with frozen contexts and reports full diagnostics.
 */

import { createDefaultPoolConfig, runSimulation } from '../sim/billing-sim.mjs';
import { PUBLIC_SCENARIOS, generateWorkload } from '../sim/workload-generator.mjs';
import { createCostRouter } from '../src/router.mjs';

const poolConfig = createDefaultPoolConfig();
let costSum = 0;
let allGatesPass = true;

console.log('=== opt-routing-cost-sim Public 14-Day Benchmark ===\n');

for (const sc of PUBLIC_SCENARIOS) {
  const workload = generateWorkload({ ...sc, poolConfig });
  const res = runSimulation({
    workload,
    poolConfig,
    createRouter: createCostRouter,
    freezeCtx: true,
  });

  const servedOk = res.droppedTurns === 0 && res.invalidDecisions === 0;
  const tierOk = res.tierViolations === 0;
  const slaOk = res.p99StallMs <= 3000 && res.failedAttemptRate < 0.02;
  const fastOk = res.runtimeMs < 4000;
  const pass = servedOk && tierOk && slaOk && fastOk;
  if (!pass) allGatesPass = false;

  costSum += res.totalCostUsd;

  console.log(`[${sc.name}] sessions=${workload.summary.sessions} turns=${res.totalTurns}`);
  console.log(`  Total 14d Cost   : $${res.totalCostUsd.toFixed(2)}`);
  console.log(`  Gates            : served=${servedOk} tierFloor=${tierOk} latencySla=${slaOk} fast=${fastOk}`);
  console.log(`  SLA & Perf       : p99Stall=${res.p99StallMs}ms failRate=${(res.failedAttemptRate * 100).toFixed(2)}% runtime=${res.runtimeMs.toFixed(1)}ms`);
  console.log(`  Prompt Cache     : hitRate=${(res.cacheStats.cacheHitRate * 100).toFixed(1)}% handoffTok=${res.cacheStats.handoffTokens} modes=${JSON.stringify(res.cacheStats.byMode)}`);
  console.log(`  Expired 7d Quota : sub-a=${(res.expiredQuotaUnits['sub-a'] / 1e6).toFixed(2)}M  sub-b=${(res.expiredQuotaUnits['sub-b'] / 1e6).toFixed(2)}M`);
  console.log('  Account Breakdown:');
  for (const [id, st] of Object.entries(res.byAccount)) {
    console.log(
      `    ${id.padEnd(14)} turns=${String(st.turns).padStart(5)}  usd=$${st.billedUsd.toFixed(2).padStart(7)}  quota=${(st.quotaUnits / 1e6).toFixed(2).padStart(5)}M  fails=${String(st.failedAttempts).padStart(3)}  modes=${JSON.stringify(st.cacheModes)}`,
    );
  }
  console.log('');
}

const meanCost = costSum / PUBLIC_SCENARIOS.length;
console.log(`Public Mean 14-day Cost: $${meanCost.toFixed(2)} (gates=${allGatesPass ? 'PASS' : 'FAIL'})`);
if (!allGatesPass) process.exitCode = 1;
