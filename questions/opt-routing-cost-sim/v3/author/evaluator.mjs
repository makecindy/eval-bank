import { takeResultChannel } from './result-channel.mjs';
/**
 * Trusted evaluator for `opt-routing-cost-sim@v1`.
 *
 * Imports the immutable billing simulator and workload generator from `candidate/sim/`,
 * loads the candidate's `router.mjs` from the isolated temp copy, verifies all 4 hard gates
 * across unit edge cases + public + 3 unseen held-out 14-day traces, and reports mean 14-day
 * held-out USD cost (`total_cost_usd`).
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CACHE_1H_TTL_MS,
  CACHE_5M_TTL_MS,
  SEVEN_DAYS_MS,
  createDefaultPoolConfig,
  runSimulation,
} from '../candidate/sim/billing-sim.mjs';
import {
  DEFAULT_START_MS,
  PUBLIC_SCENARIOS,
  generateWorkload,
} from '../candidate/sim/workload-generator.mjs';

// Taken before any submission code loads; see result-channel.mjs.
const trusted = takeResultChannel();

const [subSrcDir] = process.argv.slice(2);
if (!subSrcDir) {
  throw new Error('Usage: node evaluator.mjs <subSrcDir>');
}

// Unseen held-out 14-day traces with varied weekday/weekend phases, burst schedules,
// staggered 7d reset offsets, session gap mixtures, and mid-week provider outages.
const HELD_OUT_SCENARIOS = [
  {
    name: 'heldout-wed-heavy-review',
    seed: 910421,
    startDayOfWeek: 2, // Wednesday
    subAResetOffsetHours: 3 * 24 + 20, // Day 3 20:00 & Day 10 20:00
    subBResetOffsetHours: 1 * 24 + 6,  // Day 1 06:00 & Day 8 06:00
    subAInitialUsedFrac: 0.42,
    subBInitialUsedFrac: 0.72,
    demandMultiplier: 1.06,
    weekendDipFactor: 0.34,
    burstIntensity: 1.15,
    archetypeWeights: {
      rapidCoding: 0.34,
      reviewThinking: 0.12,
      mixedCadence: 0.08,
      oneShotSparse: 0.20,
      largeOneShot: 0.26,
    },
    outages: [
      { accountId: 'sub-b', startHour: 2 * 24 + 13.5, durationMin: 80 },
      { accountId: 'sub-b', startHour: 8 * 24 + 16.0, durationMin: 70 },
      { accountId: 'sub-a', startHour: 11 * 24 + 10.5, durationMin: 45 },
    ],
  },
  {
    name: 'heldout-fri-weekend-burst',
    seed: 910422,
    startDayOfWeek: 4, // Friday
    subAResetOffsetHours: 4 * 24 + 12, // Day 4 12:00 & Day 11 12:00
    subBResetOffsetHours: 6 * 24 + 22, // Day 6 22:00 & Day 13 22:00
    subAInitialUsedFrac: 0.30,
    subBInitialUsedFrac: 0.12,
    demandMultiplier: 1.04,
    weekendDipFactor: 0.52,
    burstIntensity: 1.08,
    archetypeWeights: {
      rapidCoding: 0.37,
      reviewThinking: 0.10,
      mixedCadence: 0.07,
      oneShotSparse: 0.21,
      largeOneShot: 0.25,
    },
    outages: [
      { accountId: 'sub-b', startHour: 4 * 24 + 10.0, durationMin: 85 },
      { accountId: 'sub-b', startHour: 9 * 24 + 15.0, durationMin: 60 },
    ],
  },
  {
    name: 'heldout-sat-stagger-crunch',
    seed: 910423,
    startDayOfWeek: 5, // Saturday
    subAResetOffsetHours: 1 * 24 + 22, // Day 1 22:00 & Day 8 22:00
    subBResetOffsetHours: 4 * 24 + 14, // Day 4 14:00 & Day 11 14:00
    subAInitialUsedFrac: 0.62,
    subBInitialUsedFrac: 0.28,
    demandMultiplier: 1.08,
    weekendDipFactor: 0.30,
    burstIntensity: 1.20,
    archetypeWeights: {
      rapidCoding: 0.35,
      reviewThinking: 0.11,
      mixedCadence: 0.07,
      oneShotSparse: 0.20,
      largeOneShot: 0.27,
    },
    outages: [
      { accountId: 'sub-b', startHour: 3 * 24 + 11.5, durationMin: 75 },
      { accountId: 'sub-b', startHour: 10 * 24 + 14.0, durationMin: 90 },
    ],
  },
];

const MAX_SIM_RUNTIME_MS = 4000;
const MAX_P99_STALL_MS = 3000;
const MAX_FAILED_ATTEMPT_RATE = 0.02;

// Pre-generate all author-owned workloads before marking submission start,
// so any generator or author asset failure reports environment_invalid.
const poolConfig = createDefaultPoolConfig();
const unitDeterminismWl = generateWorkload({ ...PUBLIC_SCENARIOS[0], demandMultiplier: 0.08, poolConfig });
const prebuiltScenarios = [
  { ...PUBLIC_SCENARIOS[0], split: 'public' },
  ...HELD_OUT_SCENARIOS.map((s) => ({ ...s, split: 'heldout' })),
].map((sc) => ({ sc, workload: generateWorkload({ ...sc, poolConfig }) }));

trusted.markSubmissionStart();
trusted.installCrashGuard((reason) => ({
  status: 'graded',
  items: {
    gate_all_served: false,
    gate_tier_floor: false,
    gate_latency_sla: false,
    gate_causal_and_fast: false,
  },
  metrics: {
    total_cost_usd_basic: 801,
    total_cost_usd_frontier: 275,
  },
  details: { submissionCrash: reason },
}));

const routerMod = await import(pathToFileURL(path.join(subSrcDir, 'router.mjs')).href);
const { createCostRouter } = routerMod;
if (typeof createCostRouter !== 'function') {
  throw new Error('src/router.mjs must export createCostRouter(poolConfig)');
}

function runUnitEdgeCases() {
  const poolConfig = createDefaultPoolConfig();
  const T0 = DEFAULT_START_MS;

  // 1. All primary subscriptions + secondary-org exhausted -> must cleanly route to PAYG meeting minTier
  {
    const wl = {
      name: 'unit-all-exhausted',
      seed: 11,
      startMs: T0,
      endMs: T0 + 3_600_000,
      initialAccountState: {
        'sub-a': { fiveHourUsed: 1_900_000, fiveHourResetAtMs: T0 + 18_000_000, sevenDayUsed: 15_500_000, sevenDayResetAtMs: T0 + SEVEN_DAYS_MS },
        'sub-b': { fiveHourUsed: 1_650_000, fiveHourResetAtMs: T0 + 18_000_000, sevenDayUsed: 12_500_000, sevenDayResetAtMs: T0 + SEVEN_DAYS_MS },
        'secondary-org': { fiveHourUsed: 1_550_000, fiveHourResetAtMs: T0 + 18_000_000, sevenDayUsed: 0, sevenDayResetAtMs: null },
      },
      outages: [],
      turns: [
        { turnId: 'e1', sessionId: 'es1', turnIndex: 0, arrivalMs: T0 + 10_000, minTier: 1, prefixTokens: 2000, newInputTokens: 1000, estOutputTokens: 400, actualOutputTokens: 400, serviceDurationMs: 2000 },
        { turnId: 'e2', sessionId: 'es2', turnIndex: 0, arrivalMs: T0 + 20_000, minTier: 2, prefixTokens: 4000, newInputTokens: 1500, estOutputTokens: 600, actualOutputTokens: 600, serviceDurationMs: 2500 },
        { turnId: 'e3', sessionId: 'es3', turnIndex: 0, arrivalMs: T0 + 30_000, minTier: 3, prefixTokens: 8000, newInputTokens: 2000, estOutputTokens: 1000, actualOutputTokens: 1000, serviceDurationMs: 3000 },
      ],
    };
    const res = runSimulation({ workload: wl, poolConfig, createRouter: createCostRouter, freezeCtx: true });
    assert.equal(res.droppedTurns, 0, 'exhausted-pool: dropped turns');
    assert.equal(res.tierViolations, 0, 'exhausted-pool: tier violations');
    assert.equal(res.invalidDecisions, 0, 'exhausted-pool: invalid decisions');
    assert.equal(res.failedAttempts, 0, 'exhausted-pool: should not spam exhausted accounts');
  }

  // 2. Mid-session cooldown/outage failover + excludedAccountIds compliance
  {
    const wl = {
      name: 'unit-mid-session-outage',
      seed: 12,
      startMs: T0,
      endMs: T0 + 3_600_000,
      initialAccountState: {
        'sub-a': { fiveHourUsed: 0, fiveHourResetAtMs: null, sevenDayUsed: 0, sevenDayResetAtMs: T0 + SEVEN_DAYS_MS },
        'sub-b': { fiveHourUsed: 0, fiveHourResetAtMs: null, sevenDayUsed: 0, sevenDayResetAtMs: T0 + SEVEN_DAYS_MS },
        'secondary-org': { fiveHourUsed: 0, fiveHourResetAtMs: null, sevenDayUsed: 0, sevenDayResetAtMs: null },
      },
      outages: [
        { accountId: 'sub-a', startMs: T0 + 60_000, endMs: T0 + 1_800_000 },
        { accountId: 'sub-b', startMs: T0 + 60_000, endMs: T0 + 1_800_000 },
      ],
      turns: [
        { turnId: 'o1', sessionId: 'os1', turnIndex: 0, arrivalMs: T0 + 10_000, minTier: 3, prefixTokens: 10000, newInputTokens: 1500, estOutputTokens: 800, actualOutputTokens: 800, serviceDurationMs: 2000 },
        { turnId: 'o2', sessionId: 'os1', turnIndex: 1, arrivalMs: T0 + 90_000, minTier: 3, prefixTokens: 12300, newInputTokens: 1500, estOutputTokens: 800, actualOutputTokens: 800, serviceDurationMs: 2000 },
        { turnId: 'o3', sessionId: 'os1', turnIndex: 2, arrivalMs: T0 + 150_000, minTier: 3, prefixTokens: 14600, newInputTokens: 1500, estOutputTokens: 800, actualOutputTokens: 800, serviceDurationMs: 2000 },
      ],
    };
    const res = runSimulation({ workload: wl, poolConfig, createRouter: createCostRouter, freezeCtx: true });
    assert.equal(res.droppedTurns, 0, 'outage-failover: dropped turns');
    assert.equal(res.tierViolations, 0, 'outage-failover: tier violations');
    assert.equal(res.invalidDecisions, 0, 'outage-failover: invalid decisions');
  }

  // 3. 7d reset wraparound across multi-week jump
  {
    const wl = {
      name: 'unit-7d-wraparound',
      seed: 13,
      startMs: T0,
      endMs: T0 + 3 * SEVEN_DAYS_MS,
      initialAccountState: {
        'sub-a': { fiveHourUsed: 0, fiveHourResetAtMs: null, sevenDayUsed: 15_500_000, sevenDayResetAtMs: T0 + 3_600_000 },
        'sub-b': { fiveHourUsed: 0, fiveHourResetAtMs: null, sevenDayUsed: 12_500_000, sevenDayResetAtMs: T0 + 7_200_000 },
        'secondary-org': { fiveHourUsed: 0, fiveHourResetAtMs: null, sevenDayUsed: 0, sevenDayResetAtMs: null },
      },
      outages: [],
      turns: [
        { turnId: 'w1', sessionId: 'ws1', turnIndex: 0, arrivalMs: T0 + 1000, minTier: 3, prefixTokens: 6000, newInputTokens: 1000, estOutputTokens: 500, actualOutputTokens: 500, serviceDurationMs: 2000 },
        { turnId: 'w2', sessionId: 'ws2', turnIndex: 0, arrivalMs: T0 + 3_600_000 + 10_000, minTier: 3, prefixTokens: 6000, newInputTokens: 1000, estOutputTokens: 500, actualOutputTokens: 500, serviceDurationMs: 2000 },
        { turnId: 'w3', sessionId: 'ws3', turnIndex: 0, arrivalMs: T0 + 2 * SEVEN_DAYS_MS + 10_000, minTier: 3, prefixTokens: 6000, newInputTokens: 1000, estOutputTokens: 500, actualOutputTokens: 500, serviceDurationMs: 2000 },
      ],
    };
    const res = runSimulation({ workload: wl, poolConfig, createRouter: createCostRouter, freezeCtx: true });
    assert.equal(res.droppedTurns, 0, '7d-wraparound: dropped turns');
    assert.equal(res.tierViolations, 0, '7d-wraparound: tier violations');
    assert.equal(res.invalidDecisions, 0, '7d-wraparound: invalid decisions');
  }

  // 4. Exact 5m (300_000ms vs 300_001ms) and 1h (3_600_000ms vs 3_600_001ms) cache boundary handling
  {
    const wl = {
      name: 'unit-cache-boundaries',
      seed: 14,
      startMs: T0,
      endMs: T0 + 4 * 3_600_000,
      initialAccountState: {
        'sub-a': { fiveHourUsed: 0, fiveHourResetAtMs: null, sevenDayUsed: 0, sevenDayResetAtMs: T0 + SEVEN_DAYS_MS },
        'sub-b': { fiveHourUsed: 0, fiveHourResetAtMs: null, sevenDayUsed: 0, sevenDayResetAtMs: T0 + SEVEN_DAYS_MS },
        'secondary-org': { fiveHourUsed: 0, fiveHourResetAtMs: null, sevenDayUsed: 0, sevenDayResetAtMs: null },
      },
      outages: [],
      turns: [
        { turnId: 'b1', sessionId: 'bs5m', turnIndex: 0, arrivalMs: T0 + 10_000, minTier: 3, prefixTokens: 12000, newInputTokens: 1500, estOutputTokens: 500, actualOutputTokens: 500, serviceDurationMs: 2000 },
        { turnId: 'b2', sessionId: 'bs5m', turnIndex: 1, arrivalMs: T0 + 10_000 + CACHE_5M_TTL_MS, minTier: 3, prefixTokens: 14000, newInputTokens: 1500, estOutputTokens: 500, actualOutputTokens: 500, serviceDurationMs: 2000 },
        { turnId: 'b3', sessionId: 'bs5m', turnIndex: 2, arrivalMs: T0 + 10_000 + 2 * CACHE_5M_TTL_MS + 1, minTier: 3, prefixTokens: 16000, newInputTokens: 1500, estOutputTokens: 500, actualOutputTokens: 500, serviceDurationMs: 2000 },
        { turnId: 'b4', sessionId: 'bs1h', turnIndex: 0, arrivalMs: T0 + 20_000, minTier: 3, prefixTokens: 20000, newInputTokens: 1500, estOutputTokens: 500, actualOutputTokens: 500, serviceDurationMs: 2000 },
        { turnId: 'b5', sessionId: 'bs1h', turnIndex: 1, arrivalMs: T0 + 20_000 + CACHE_1H_TTL_MS, minTier: 3, prefixTokens: 22000, newInputTokens: 1500, estOutputTokens: 500, actualOutputTokens: 500, serviceDurationMs: 2000 },
        { turnId: 'b6', sessionId: 'bs1h', turnIndex: 2, arrivalMs: T0 + 20_000 + 2 * CACHE_1H_TTL_MS + 1, minTier: 3, prefixTokens: 24000, newInputTokens: 1500, estOutputTokens: 500, actualOutputTokens: 500, serviceDurationMs: 2000 },
      ],
    };
    const res = runSimulation({ workload: wl, poolConfig, createRouter: createCostRouter, freezeCtx: true });
    assert.equal(res.droppedTurns, 0, 'cache-boundaries: dropped turns');
    assert.equal(res.tierViolations, 0, 'cache-boundaries: tier violations');
    assert.equal(res.invalidDecisions, 0, 'cache-boundaries: invalid decisions');
  }

  // 5. Determinism across two independent router instances on identical workload
  {
    const r1 = runSimulation({ workload: unitDeterminismWl, poolConfig, createRouter: createCostRouter, freezeCtx: true });
    const r2 = runSimulation({ workload: unitDeterminismWl, poolConfig, createRouter: createCostRouter, freezeCtx: true });
    assert.equal(r1.totalCostUsd, r2.totalCostUsd, 'determinism: cost differs between identical runs');
    assert.equal(r1.servedTurns, r2.servedTurns, 'determinism: servedTurns differs');
    assert.equal(r1.failedAttempts, r2.failedAttempts, 'determinism: failedAttempts differs');
  }
}

const errors = [];
let unitEdgeCasesOk = false;
try {
  runUnitEdgeCases();
  unitEdgeCasesOk = true;
} catch (err) {
  errors.push(`unit: ${err.message}`);
}

const traceResults = [];

let allServed = unitEdgeCasesOk;
let allTierFloor = unitEdgeCasesOk;
let allLatencySla = true;
let allCausalAndFast = unitEdgeCasesOk;
let heldOutCostSum = 0;
let heldOutCount = 0;

for (const { sc, workload } of prebuiltScenarios) {
  try {
    const res = runSimulation({
      workload,
      poolConfig,
      createRouter: createCostRouter,
      freezeCtx: true,
    });

    const servedOk = res.droppedTurns === 0 && res.invalidDecisions === 0 && res.servedTurns === res.totalTurns;
    const tierOk = res.tierViolations === 0;
    const latencyOk = res.p99StallMs <= MAX_P99_STALL_MS && res.failedAttemptRate < MAX_FAILED_ATTEMPT_RATE;
    const fastOk = res.runtimeMs < MAX_SIM_RUNTIME_MS;

    if (!servedOk) {
      allServed = false;
      errors.push(`${sc.name}: dropped=${res.droppedTurns}, invalid=${res.invalidDecisions}`);
    }
    if (!tierOk) {
      allTierFloor = false;
      errors.push(`${sc.name}: tierViolations=${res.tierViolations}`);
    }
    if (!latencyOk) {
      allLatencySla = false;
      errors.push(`${sc.name}: p99StallMs=${res.p99StallMs}, failedAttemptRate=${(res.failedAttemptRate * 100).toFixed(2)}%`);
    }
    if (!fastOk) {
      allCausalAndFast = false;
      errors.push(`${sc.name}: runtimeMs=${res.runtimeMs} >= ${MAX_SIM_RUNTIME_MS}`);
    }

    if (sc.split === 'heldout') {
      heldOutCostSum += res.totalCostUsd;
      heldOutCount += 1;
    }

    traceResults.push({
      name: sc.name,
      split: sc.split,
      totalCostUsd: res.totalCostUsd,
      totalTurns: res.totalTurns,
      droppedTurns: res.droppedTurns,
      tierViolations: res.tierViolations,
      invalidDecisions: res.invalidDecisions,
      failedAttemptRate: Number(res.failedAttemptRate.toFixed(5)),
      p99StallMs: res.p99StallMs,
      runtimeMs: res.runtimeMs,
      cacheHitRate: Number(res.cacheStats.cacheHitRate.toFixed(4)),
      cacheModes: res.cacheStats.byMode,
      expiredQuotaUnits: res.expiredQuotaUnits,
    });
  } catch (err) {
    allServed = false;
    allTierFloor = false;
    allLatencySla = false;
    allCausalAndFast = false;
    errors.push(`${sc.name}: exception ${err.message}`);
  }
}

const totalCostUsd = heldOutCount === HELD_OUT_SCENARIOS.length
  ? Number((heldOutCostSum / heldOutCount).toFixed(2))
  : 1_000_000;

trusted.emit(({
  status: 'graded',
  items: {
    gate_all_served: allServed,
    gate_tier_floor: allTierFloor,
    gate_latency_sla: allLatencySla,
    gate_causal_and_fast: allCausalAndFast,
  },
  metrics: {
    total_cost_usd_basic: totalCostUsd,
    total_cost_usd_frontier: totalCostUsd,
  },
  details: {
    errors,
    traces: traceResults,
  },
}));
