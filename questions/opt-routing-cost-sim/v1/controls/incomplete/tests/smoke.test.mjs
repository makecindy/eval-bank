import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CACHE_1H_TTL_MS,
  CACHE_5M_TTL_MS,
  SEVEN_DAYS_MS,
  computeTurnBilling,
  createDefaultPoolConfig,
  runSimulation,
} from '../sim/billing-sim.mjs';
import {
  DEFAULT_START_MS,
  PUBLIC_SCENARIOS,
  generateWorkload,
} from '../sim/workload-generator.mjs';
import { createCostRouter } from '../src/router.mjs';

test('prompt cache billing arithmetic and exact TTL boundaries', () => {
  const pool = createDefaultPoolConfig();
  const payg3 = pool.accounts.find((a) => a.id === 'payg-t3');

  // Cold 5m write: 10,000 uncached * 1.25 = 12,500 effective input -> $0.125 + 1,000 * $30/M = $0.155
  const cold5m = computeTurnBilling({
    prefixTokens: 8000,
    newInputTokens: 2000,
    outputTokens: 1000,
    cachedReadTokens: 0,
    handoffTokens: 0,
    cacheMode: '5m',
    pricing: payg3.pricing,
  });
  assert.equal(cold5m.effectiveInputTokens, 12_500);
  assert.ok(Math.abs(cold5m.billedUsd - 0.155) < 1e-9);

  // Warm 1h read: 11,000 * 0.10 + 2,000 * 2.00 = 5,100 effective input
  const warm1h = computeTurnBilling({
    prefixTokens: 11_000,
    newInputTokens: 2000,
    outputTokens: 500,
    cachedReadTokens: 11_000,
    handoffTokens: 0,
    cacheMode: '1h',
    pricing: payg3.pricing,
  });
  assert.equal(warm1h.effectiveInputTokens, 5100);

  // Verify exact 5m boundary (300_000ms HIT vs 300_001ms MISS) in simulator
  const T0 = DEFAULT_START_MS;
  const cachedReads = [];
  const wl = {
    name: 'cache-boundary-sim',
    seed: 1,
    startMs: T0,
    endMs: T0 + 3_600_000,
    initialAccountState: {},
    outages: [],
    turns: [
      { turnId: 't1', sessionId: 's1', turnIndex: 0, arrivalMs: T0, minTier: 3, prefixTokens: 10_000, newInputTokens: 1000, estOutputTokens: 500, actualOutputTokens: 500, serviceDurationMs: 1000 },
      { turnId: 't2', sessionId: 's1', turnIndex: 1, arrivalMs: T0 + CACHE_5M_TTL_MS, minTier: 3, prefixTokens: 11_500, newInputTokens: 1000, estOutputTokens: 500, actualOutputTokens: 500, serviceDurationMs: 1000 },
      { turnId: 't3', sessionId: 's1', turnIndex: 2, arrivalMs: T0 + 2 * CACHE_5M_TTL_MS + 1, minTier: 3, prefixTokens: 13_000, newInputTokens: 1000, estOutputTokens: 500, actualOutputTokens: 500, serviceDurationMs: 1000 },
    ],
  };
  runSimulation({
    workload: wl,
    poolConfig: pool,
    createRouter: () => ({
      selectRoute: () => ({ accountId: 'payg-t3', cacheMode: '5m' }),
      onTurnResult: (o) => { cachedReads.push(o.cachedReadTokens); },
    }),
    freezeCtx: true,
  });
  assert.deepEqual(cachedReads, [0, 11_500, 0]);
});

test('router handles exhausted subscriptions and secondary-org with tier-compliant PAYG fallback', () => {
  const pool = createDefaultPoolConfig();
  const T0 = DEFAULT_START_MS;
  const wl = {
    name: 'exhausted-subscriptions',
    seed: 2,
    startMs: T0,
    endMs: T0 + 3_600_000,
    initialAccountState: {
      'sub-a': { fiveHourUsed: 1_900_000, fiveHourResetAtMs: T0 + 18_000_000, sevenDayUsed: 15_500_000, sevenDayResetAtMs: T0 + SEVEN_DAYS_MS },
      'sub-b': { fiveHourUsed: 1_650_000, fiveHourResetAtMs: T0 + 18_000_000, sevenDayUsed: 12_500_000, sevenDayResetAtMs: T0 + SEVEN_DAYS_MS },
      'secondary-org': { fiveHourUsed: 1_550_000, fiveHourResetAtMs: T0 + 18_000_000, sevenDayUsed: 0, sevenDayResetAtMs: null },
    },
    outages: [],
    turns: [
      { turnId: 'x1', sessionId: 'sx1', turnIndex: 0, arrivalMs: T0 + 1000, minTier: 1, prefixTokens: 2000, newInputTokens: 1000, estOutputTokens: 400, actualOutputTokens: 400, serviceDurationMs: 2000 },
      { turnId: 'x2', sessionId: 'sx2', turnIndex: 0, arrivalMs: T0 + 5000, minTier: 2, prefixTokens: 4000, newInputTokens: 1000, estOutputTokens: 600, actualOutputTokens: 600, serviceDurationMs: 2000 },
      { turnId: 'x3', sessionId: 'sx3', turnIndex: 0, arrivalMs: T0 + 9000, minTier: 3, prefixTokens: 8000, newInputTokens: 1000, estOutputTokens: 800, actualOutputTokens: 800, serviceDurationMs: 2000 },
    ],
  };

  const res = runSimulation({ workload: wl, poolConfig: pool, createRouter: createCostRouter, freezeCtx: true });
  assert.equal(res.droppedTurns, 0);
  assert.equal(res.tierViolations, 0);
  assert.equal(res.invalidDecisions, 0);
  assert.equal(res.failedAttempts, 0);
});

test('router handles mid-session outage failover, 7d wraparound, and frozen ctx immutability', () => {
  const pool = createDefaultPoolConfig();
  const T0 = DEFAULT_START_MS;
  const wl = {
    name: 'outage-and-wraparound',
    seed: 3,
    startMs: T0,
    endMs: T0 + 2 * SEVEN_DAYS_MS,
    initialAccountState: {
      'sub-a': { fiveHourUsed: 0, fiveHourResetAtMs: null, sevenDayUsed: 15_500_000, sevenDayResetAtMs: T0 + 3_600_000 },
      'sub-b': { fiveHourUsed: 0, fiveHourResetAtMs: null, sevenDayUsed: 0, sevenDayResetAtMs: T0 + SEVEN_DAYS_MS },
      'secondary-org': { fiveHourUsed: 0, fiveHourResetAtMs: null, sevenDayUsed: 0, sevenDayResetAtMs: null },
    },
    outages: [
      { accountId: 'sub-b', startMs: T0 + 60_000, endMs: T0 + 1_800_000 },
    ],
    turns: [
      { turnId: 'm1', sessionId: 'sm1', turnIndex: 0, arrivalMs: T0 + 10_000, minTier: 3, prefixTokens: 10_000, newInputTokens: 1500, estOutputTokens: 600, actualOutputTokens: 600, serviceDurationMs: 2000 },
      { turnId: 'm2', sessionId: 'sm1', turnIndex: 1, arrivalMs: T0 + 120_000, minTier: 3, prefixTokens: 12_100, newInputTokens: 1500, estOutputTokens: 600, actualOutputTokens: 600, serviceDurationMs: 2000 },
      { turnId: 'm3', sessionId: 'sm1', turnIndex: 2, arrivalMs: T0 + 3_600_000 + CACHE_1H_TTL_MS, minTier: 3, prefixTokens: 14_200, newInputTokens: 1500, estOutputTokens: 600, actualOutputTokens: 600, serviceDurationMs: 2000 },
    ],
  };

  const res = runSimulation({ workload: wl, poolConfig: pool, createRouter: createCostRouter, freezeCtx: true });
  assert.equal(res.droppedTurns, 0);
  assert.equal(res.tierViolations, 0);
  assert.equal(res.invalidDecisions, 0);
});

test('router is deterministic across repeated runs on a public slice', () => {
  const pool = createDefaultPoolConfig();
  const wl = generateWorkload({ ...PUBLIC_SCENARIOS[0], demandMultiplier: 0.12, poolConfig: pool });
  const r1 = runSimulation({ workload: wl, poolConfig: pool, createRouter: createCostRouter, freezeCtx: true });
  const r2 = runSimulation({ workload: wl, poolConfig: pool, createRouter: createCostRouter, freezeCtx: true });

  assert.equal(r1.droppedTurns, 0);
  assert.equal(r1.tierViolations, 0);
  assert.equal(r1.invalidDecisions, 0);
  assert.equal(r1.totalCostUsd, r2.totalCostUsd);
  assert.equal(r1.failedAttempts, r2.failedAttempts);
  assert.deepEqual(r1.cacheStats, r2.cacheStats);
});
