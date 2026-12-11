/**
 * Author-side quantitative evaluator for `opt-orca-dag-scheduler@v1`.
 * Runs:
 *  1. Edge-case unit DAG tests (lock contention, outage wake, dynamic fixup, RPM cap)
 *  2. Public scenarios (sanity & non-regression)
 *  3. Unseen held-out multi-repo DAG scenarios (primary scored metrics)
 *  4. Determinism & instance isolation verification
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { takeResultChannel } from './result-channel.mjs';
import { PUBLIC_SCENARIOS, generateDagScenario } from '../candidate/sim/dag-generator.mjs';
import { createDefaultClusterConfig, runDagSimulation } from '../candidate/sim/dag-sim.mjs';

const channel = takeResultChannel();
const subSrcDir = path.resolve(process.argv[2]);

function makeFailure(reason) {
  return {
    status: 'graded',
    items: {
      gate_dag_integrity: false,
      gate_pool_constraints: false,
      gate_causal_and_isolated: false,
      gate_performance_budget: false,
    },
    metrics: {
      mean_makespan_sec_basic: 513,
      mean_makespan_sec_frontier: 415,
      mean_cost_usd_basic: 51.9,
      mean_cost_usd_frontier: 25.0,
    },
    details: { submissionCrash: reason },
  };
}

channel.installCrashGuard(makeFailure);
channel.markSubmissionStart();

const HELD_OUT_SCENARIOS = [
  {
    name: 'heldout-balanced-sprint',
    seed: 991201,
    epicCount: 6,
    wavesPerEpic: 3,
    outageCount: 2,
    transientFaultRate: 0.05,
    dynamicFixupRate: 0.3,
    spineSteps: 11,
  },
  {
    name: 'heldout-storm-recovery',
    seed: 991202,
    epicCount: 7,
    wavesPerEpic: 3,
    outageCount: 3,
    transientFaultRate: 0.07,
    dynamicFixupRate: 0.35,
    spineSteps: 12,
  },
  {
    name: 'heldout-deep-spine',
    seed: 991203,
    epicCount: 6,
    wavesPerEpic: 3,
    outageCount: 2,
    transientFaultRate: 0.04,
    dynamicFixupRate: 0.25,
    spineSteps: 13,
  },
];

function buildEdgeScenario() {
  return {
    name: 'author-edge-outage-rpm-lock',
    tasks: [
      {
        id: 'e-a',
        deps: [],
        minTier: 3,
        workUnits: 24,
        contextTokens: 100_000,
        newInputTokens: 3_000,
        outputTokens: 2_000,
        repoId: 'repo-core',
        modulePrefix: 'packages/runtime',
        lockGroup: 'lock-edge',
        priorityTag: 'plan',
        durationFactor: 1.0,
        failOnAttempt: -1,
      },
      {
        id: 'e-b',
        deps: [],
        minTier: 2,
        workUnits: 20,
        contextTokens: 90_000,
        newInputTokens: 2_500,
        outputTokens: 1_800,
        repoId: 'repo-core',
        modulePrefix: 'packages/runtime',
        lockGroup: 'lock-edge',
        priorityTag: 'impl',
        durationFactor: 1.0,
        failOnAttempt: 0,
      },
      {
        id: 'e-c',
        deps: ['e-a', 'e-b'],
        minTier: 1,
        workUnits: 14,
        contextTokens: 60_000,
        newInputTokens: 1_200,
        outputTokens: 900,
        repoId: 'repo-core',
        modulePrefix: 'packages/runtime',
        lockGroup: null,
        priorityTag: 'qa',
        durationFactor: 1.0,
        failOnAttempt: -1,
      },
    ],
    dynamicTasks: [
      {
        id: 'e-dyn',
        triggerTaskId: 'e-b',
        deps: ['e-b'],
        minTier: 3,
        workUnits: 18,
        contextTokens: 110_000,
        newInputTokens: 2_000,
        outputTokens: 1_500,
        repoId: 'repo-core',
        modulePrefix: 'packages/runtime',
        lockGroup: null,
        priorityTag: 'dynamic-fixup',
        durationFactor: 1.0,
        failOnAttempt: -1,
      },
    ],
    // Both Tier-3 pools briefly down at start to test wakeAtMs / recovery without deadlock
    outages: [
      { poolId: 'frontier-fast', startMs: 0, endMs: 18_000 },
      { poolId: 'frontier-value', startMs: 0, endMs: 24_000 },
    ],
  };
}

let createDagScheduler;
try {
  const mod = await import(pathToFileURL(path.join(subSrcDir, 'scheduler.mjs')).href);
  createDagScheduler = mod.createDagScheduler;
  if (typeof createDagScheduler !== 'function') {
    channel.emit(makeFailure('src/scheduler.mjs does not export function createDagScheduler'));
    process.exit(0);
  }
} catch (err) {
  channel.emit(makeFailure(`Failed to load src/scheduler.mjs: ${String(err?.stack || err)}`));
  process.exit(0);
}

try {
  const edgeRes = runDagSimulation({
    clusterConfig: createDefaultClusterConfig(),
    scenario: buildEdgeScenario(),
    createDagScheduler,
  });

  const publicRuns = PUBLIC_SCENARIOS.map((sp) =>
    runDagSimulation({
      clusterConfig: createDefaultClusterConfig(),
      scenario: generateDagScenario(sp),
      createDagScheduler,
    }),
  );

  const heldOutRuns = HELD_OUT_SCENARIOS.map((sp) =>
    runDagSimulation({
      clusterConfig: createDefaultClusterConfig(),
      scenario: generateDagScenario(sp),
      createDagScheduler,
    }),
  );

  // Determinism & isolation check: re-run first held-out scenario after all others
  const repeatRun = runDagSimulation({
    clusterConfig: createDefaultClusterConfig(),
    scenario: generateDagScenario(HELD_OUT_SCENARIOS[0]),
    createDagScheduler,
  });

  const allRuns = [edgeRes, ...publicRuns, ...heldOutRuns, repeatRun];
  const gateDagIntegrity = allRuns.every(
    (r) => r.allCompleted && !r.stalled && r.depViolations === 0 && r.completedTasks === r.totalTasks,
  );
  const gatePoolConstraints = allRuns.every(
    (r) => r.invalidDispatches === 0 && r.tierViolations === 0 && r.lockViolations === 0,
  );
  const gateCausalAndIsolated =
    repeatRun.makespanMs === heldOutRuns[0].makespanMs &&
    repeatRun.totalCostUsd === heldOutRuns[0].totalCostUsd &&
    repeatRun.totalDispatches === heldOutRuns[0].totalDispatches &&
    repeatRun.moduleWarmHits === heldOutRuns[0].moduleWarmHits &&
    repeatRun.repoWarmHits === heldOutRuns[0].repoWarmHits;
  const maxRuntimeMs = Math.max(...allRuns.map((r) => r.runtimeMs));
  const gatePerformanceBudget = maxRuntimeMs <= 2000;

  const meanMakespanSec = Number(
    (heldOutRuns.reduce((a, r) => a + r.makespanSec, 0) / heldOutRuns.length).toFixed(2),
  );
  const meanCostUsd = Number(
    (heldOutRuns.reduce((a, r) => a + r.totalCostUsd, 0) / heldOutRuns.length).toFixed(4),
  );
  const meanCacheHitRate = Number(
    (heldOutRuns.reduce((a, r) => a + r.cacheHitRate, 0) / heldOutRuns.length).toFixed(4),
  );

  channel.emit({
    status: 'graded',
    items: {
      gate_dag_integrity: gateDagIntegrity,
      gate_pool_constraints: gatePoolConstraints,
      gate_causal_and_isolated: gateCausalAndIsolated,
      gate_performance_budget: gatePerformanceBudget,
    },
    metrics: {
      mean_makespan_sec_basic: meanMakespanSec,
      mean_makespan_sec_frontier: meanMakespanSec,
      mean_cost_usd_basic: meanCostUsd,
      mean_cost_usd_frontier: meanCostUsd,
    },
    details: {
      heldOutMeanMakespanSec: meanMakespanSec,
      heldOutMeanCostUsd: meanCostUsd,
      heldOutMeanCacheHitRate: meanCacheHitRate,
      maxRuntimeMs: Number(maxRuntimeMs.toFixed(2)),
      edgeScenario: edgeRes,
      publicRuns,
      heldOutRuns,
    },
  });
} catch (err) {
  channel.emit(makeFailure(`Runtime error during simulation: ${String(err?.stack || err)}`));
}
