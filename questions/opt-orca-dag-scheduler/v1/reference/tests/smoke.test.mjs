import test from 'node:test';
import assert from 'node:assert/strict';
import { PUBLIC_SCENARIOS, generateDagScenario } from '../sim/dag-generator.mjs';
import { runDagSimulation } from '../sim/dag-sim.mjs';
import { createDagScheduler } from '../src/scheduler.mjs';

test('completes all public DAG scenarios with zero constraint violations', () => {
  for (const spec of PUBLIC_SCENARIOS) {
    const scenario = generateDagScenario(spec);
    const res = runDagSimulation({ scenario, createDagScheduler });
    assert.equal(res.allCompleted, true, `${spec.name} did not complete all tasks`);
    assert.equal(res.stalled, false, `${spec.name} stalled`);
    assert.equal(res.invalidDispatches, 0, `${spec.name} had invalid dispatches`);
    assert.equal(res.tierViolations, 0, `${spec.name} had tier violations`);
    assert.equal(res.lockViolations, 0, `${spec.name} had lock violations`);
    assert.equal(res.depViolations, 0, `${spec.name} had dependency violations`);
    assert.ok(res.dynamicInjectedCount > 0, `${spec.name} should have processed dynamic tasks`);
    assert.ok(res.runtimeMs <= 2000, `${spec.name} exceeded 2000ms budget (${res.runtimeMs}ms)`);
  }
});

test('scheduler is deterministic and isolated across repeated runs', () => {
  const scenario = generateDagScenario(PUBLIC_SCENARIOS[0]);
  const r1 = runDagSimulation({ scenario, createDagScheduler });
  const r2 = runDagSimulation({ scenario, createDagScheduler });
  assert.equal(r1.makespanMs, r2.makespanMs);
  assert.equal(r1.totalCostUsd, r2.totalCostUsd);
  assert.equal(r1.totalDispatches, r2.totalDispatches);
  assert.equal(r1.moduleWarmHits, r2.moduleWarmHits);
  assert.equal(r1.repoWarmHits, r2.repoWarmHits);
});

test('handles single-pool outage, lock contention, and dynamic fixups cleanly', () => {
  const miniScenario = {
    name: 'unit-mini-dag',
    tasks: [
      {
        id: 't1',
        deps: [],
        minTier: 3,
        workUnits: 20,
        contextTokens: 80_000,
        newInputTokens: 2_000,
        outputTokens: 1_500,
        repoId: 'repo-core',
        modulePrefix: 'packages/runtime',
        lockGroup: 'lock-a',
        priorityTag: 'plan',
        durationFactor: 1.0,
        failOnAttempt: -1,
      },
      {
        id: 't2',
        deps: [],
        minTier: 2,
        workUnits: 20,
        contextTokens: 80_000,
        newInputTokens: 2_000,
        outputTokens: 1_500,
        repoId: 'repo-core',
        modulePrefix: 'packages/runtime',
        lockGroup: 'lock-a',
        priorityTag: 'impl',
        durationFactor: 1.0,
        failOnAttempt: 0,
      },
      {
        id: 't3',
        deps: ['t1', 't2'],
        minTier: 1,
        workUnits: 15,
        contextTokens: 40_000,
        newInputTokens: 1_000,
        outputTokens: 1_000,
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
        id: 't4-dyn',
        triggerTaskId: 't2',
        deps: ['t2'],
        minTier: 2,
        workUnits: 15,
        contextTokens: 60_000,
        newInputTokens: 1_500,
        outputTokens: 1_000,
        repoId: 'repo-core',
        modulePrefix: 'packages/runtime',
        lockGroup: null,
        priorityTag: 'dynamic-fixup',
        durationFactor: 1.0,
        failOnAttempt: -1,
      },
    ],
    outages: [{ poolId: 'frontier-value', startMs: 0, endMs: 40_000 }],
  };

  const res = runDagSimulation({ scenario: miniScenario, createDagScheduler });
  assert.equal(res.allCompleted, true);
  assert.equal(res.completedTasks, 4);
  assert.equal(res.invalidDispatches, 0);
  assert.equal(res.tierViolations, 0);
  assert.equal(res.lockViolations, 0);
  assert.equal(res.depViolations, 0);
});
