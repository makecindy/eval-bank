/**
 * Author-side quantitative evaluator for `opt-orca-dag-scheduler@v1`.
 * Runs the candidate scheduler inside a sandboxed Node child process (`--permission` +
 * `--frozen-intrinsics`, read access limited strictly to `<subSrcDir>` and the generic
 * `worker-scheduler.mjs` harness) so candidate code can never read `author/` or scenario
 * parameters.
 *
 * Runs:
 *  1. Edge-case unit DAG tests (lock contention, outage wake, dynamic fixup, RPM cap)
 *  2. Public scenarios (sanity & non-regression)
 *  3. Unseen held-out multi-repo DAG scenarios (primary scored metrics)
 *  4. Fresh-process determinism & cross-run isolation verification
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { takeResultChannel } from './result-channel.mjs';
import { PUBLIC_SCENARIOS, generateDagScenario } from '../candidate/sim/dag-generator.mjs';
import {
  MAX_SIM_EVENTS,
  OUTAGE_FAIL_DELAY_MS,
  createDefaultClusterConfig,
  estimateAttemptCostAndDuration,
} from '../candidate/sim/dag-sim.mjs';

const channel = takeResultChannel();

// Submission code runs in a child process under Node's permission model: `--permission` since
// Node 22.13 / 23.5, `--experimental-permission` on Node 20 before that, absent before Node 20.
// Without it the submission cannot be isolated, so report environment_invalid instead of grading.
const PERMISSION_FLAG = ['--permission', '--experimental-permission'].find(
  (flag) => spawnSync(process.execPath, [flag, '-e', ''], { stdio: 'ignore', timeout: 10_000 }).status === 0,
);
if (!PERMISSION_FLAG) {
  channel.emit({
    status: 'environment_invalid',
    reason: `grading needs Node.js >= 20 for the permission model (found ${process.version})`,
  });
  process.exit(0);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const rawSubSrcDir = process.argv[2];
if (!rawSubSrcDir) {
  throw new Error('Usage: node evaluator.mjs <subSrcDir>');
}

const workerScript = await fs.realpath(path.join(HERE, 'worker-scheduler.mjs'));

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

// Pre-build all author-owned scenarios before enabling the submission crash guard,
// so any author asset / generator error fails cleanly as environment_invalid.
const edgeScenario = buildEdgeScenario();
const publicScenarioData = PUBLIC_SCENARIOS.map((sp) => generateDagScenario(sp));
const heldOutScenarioData = HELD_OUT_SCENARIOS.map((sp) => generateDagScenario(sp));
const repeatScenarioData = generateDagScenario(HELD_OUT_SCENARIOS[0]);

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

channel.markSubmissionStart();
channel.installCrashGuard(makeFailure);

const FORBIDDEN_MODULES = [
  'fs', 'fs/promises', 'net', 'http', 'https', 'http2', 'dgram', 'tls', 'dns',
  'child_process', 'worker_threads', 'cluster', 'inspector', 'inspector/promises',
  'vm', 'os', 'v8', 'module', 'perf_hooks',
];

async function auditSubmissionSource(dir) {
  const stack = [dir];
  const forbiddenImportRe = new RegExp(
    `(?:from\\s*|import\\s*\\(\\s*|require\\s*\\(\\s*)['"](?:node:)?(${FORBIDDEN_MODULES.map((m) => m.replace('/', '\\/')).join('|')})['"]`,
  );
  const forbiddenRuntimeRe = /\bprocess\s*\.\s*(?:getBuiltinModule|binding|dlopen)\b/;

  while (stack.length > 0) {
    const cur = stack.pop();
    const entries = await fs.readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      const st = await fs.lstat(full);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink forbidden in src/: ${entry.name}`);
      }
      if (st.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!st.isFile()) {
        throw new Error(`Non-regular file forbidden in src/: ${entry.name}`);
      }
      if (entry.name.endsWith('.node')) {
        throw new Error(`Native addon forbidden in src/: ${entry.name}`);
      }
      if (/\.(mjs|js|cjs)$/.test(entry.name)) {
        const text = await fs.readFile(full, 'utf8');
        const m1 = forbiddenImportRe.exec(text);
        if (m1) {
          throw new Error(`Forbidden side-channel module import '${m1[1]}' in ${entry.name}`);
        }
        const m2 = forbiddenRuntimeRe.exec(text);
        if (m2) {
          throw new Error(`Forbidden process escape '${m2[0]}' in ${entry.name}`);
        }
      }
    }
  }
}

class SandboxedSchedulerWorker {
  constructor(subDir, sandboxDir) {
    this.ipcNonce = crypto.randomBytes(16).toString('hex');
    this.prefix = `IPC ${this.ipcNonce} `;
    const nodeFlags = [
      '--frozen-intrinsics',
      PERMISSION_FLAG,
      `--allow-fs-read=${subDir}`,
      `--allow-fs-read=${workerScript}`,
    ];
    this.child = spawn(process.execPath, [...nodeFlags, workerScript, subDir], {
      cwd: sandboxDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH || '',
        HOME: sandboxDir,
        TMPDIR: sandboxDir,
        TEMP: sandboxDir,
        TMP: sandboxDir,
        LANG: 'en_US.UTF-8',
      },
    });
    this.stderr = '';
    this.child.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-8000);
    });
    this.pending = [];
    this.closed = false;
    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => {
      if (!line.startsWith(this.prefix)) return;
      const next = this.pending.shift();
      if (!next) return;
      clearTimeout(next.timer);
      try {
        next.resolve(JSON.parse(line.slice(this.prefix.length)));
      } catch (err) {
        next.reject(new Error(`Malformed worker output: ${err.message} (stderr: ${this.stderr})`));
      }
    });
    this.child.on('exit', (code, signal) => {
      this.closed = true;
      while (this.pending.length > 0) {
        const next = this.pending.shift();
        clearTimeout(next.timer);
        next.reject(new Error(`Worker exited unexpectedly (code=${code}, signal=${signal}): ${this.stderr}`));
      }
    });
  }

  async waitReady(timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Worker startup timed out after ${timeoutMs}ms: ${this.stderr}`));
      }, timeoutMs);
      this.pending.push({ resolve, reject, timer });
      this.child.stdin.write(`${this.ipcNonce}\n`);
    }).then((res) => {
      if (!res.ok) throw new Error(res.error || `Worker startup failed: ${this.stderr}`);
      return res;
    });
  }

  call(payload, timeoutMs = 15_000) {
    if (this.closed) {
      return Promise.reject(new Error(`Worker already closed: ${this.stderr}`));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Worker call (${payload.op}) timed out after ${timeoutMs}ms: ${this.stderr}`));
      }, timeoutMs);
      this.pending.push({ resolve, reject, timer });
      this.child.stdin.write(JSON.stringify(payload) + '\n');
    }).then((res) => {
      if (!res.ok) throw new Error(res.error || `Worker error: ${this.stderr}`);
      return res;
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.child.stdin.end();
      this.child.kill('SIGTERM');
    } catch { /* ignore */ }
    await new Promise((resolve) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) return resolve();
      const timer = setTimeout(() => {
        try { this.child.kill('SIGKILL'); } catch { /* ignore */ }
        resolve();
      }, 1500);
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

function publicTaskView(t) {
  return {
    id: t.id,
    deps: [...t.deps],
    minTier: t.minTier,
    workUnits: t.workUnits,
    contextTokens: t.contextTokens,
    newInputTokens: t.newInputTokens,
    outputTokens: t.outputTokens,
    repoId: t.repoId,
    modulePrefix: t.modulePrefix,
    lockGroup: t.lockGroup ?? null,
    priorityTag: t.priorityTag ?? 'normal',
  };
}

function cloneClusterConfig(cfg) {
  return {
    cacheTtlMs: cfg.cacheTtlMs,
    rpmWindowMs: cfg.rpmWindowMs,
    pools: cfg.pools.map((p) => ({ ...p })),
  };
}

function findOutageInterrupt(outages, poolId, startMs, endMs) {
  let earliest = null;
  for (let i = 0; i < outages.length; i += 1) {
    const o = outages[i];
    if (o.poolId !== poolId) continue;
    if (startMs >= o.startMs && startMs < o.endMs) {
      return { kind: 'outage-start', failAtMs: Math.min(endMs, startMs + OUTAGE_FAIL_DELAY_MS) };
    }
    if (o.startMs > startMs && o.startMs < endMs) {
      const failAt = Math.min(endMs, o.startMs + OUTAGE_FAIL_DELAY_MS);
      if (!earliest || failAt < earliest.failAtMs) {
        earliest = { kind: 'outage-mid', failAtMs: failAt };
      }
    }
  }
  return earliest;
}

/**
 * Deterministic discrete-event simulation driving an isolated `SandboxedSchedulerWorker`.
 * Matches `candidate/sim/dag-sim.mjs` semantics exactly while passing only contract-allowed
 * snapshots over IPC (outages, dynamicTasks, failOnAttempt, and durationFactor stay strictly
 * inside this trusted parent process).
 */
async function runSandboxedDagSimulation({ clusterConfig = createDefaultClusterConfig(), scenario, worker }) {
  const cfg = cloneClusterConfig(clusterConfig);
  const poolById = new Map(cfg.pools.map((p) => [p.id, p]));
  const outages = scenario.outages ?? [];

  const taskMap = new Map();
  const initialPublicTasks = [];
  for (const t of scenario.tasks) {
    const rec = {
      ...t,
      deps: [...t.deps],
      attempts: 0,
      status: 'pending',
      completedAtMs: null,
    };
    taskMap.set(t.id, rec);
    initialPublicTasks.push(publicTaskView(rec));
  }

  const dynamicByTrigger = new Map();
  for (const dt of scenario.dynamicTasks ?? []) {
    const list = dynamicByTrigger.get(dt.triggerTaskId) ?? [];
    list.push(dt);
    dynamicByTrigger.set(dt.triggerTaskId, list);
  }

  const poolState = new Map();
  for (const p of cfg.pools) {
    poolState.set(p.id, {
      cfg: p,
      slots: Array.from({ length: p.maxConcurrency }, (_, idx) => ({
        slotIndex: idx,
        busyTaskId: null,
        busyUntilMs: null,
        warmRepoId: null,
        warmModulePrefix: null,
        warmExpiresAtMs: -1,
      })),
      rpmTimestamps: [],
      recentFailures: 0,
      lastFailureAtMs: null,
      consecutiveFailures: 0,
    });
  }

  const completedIds = new Set();
  const activeLocks = new Set();
  const runningByTaskId = new Map();

  let nowMs = 0;
  let totalCostUsd = 0;
  let failedAttempts = 0;
  let invalidDispatches = 0;
  let tierViolations = 0;
  let lockViolations = 0;
  let depViolations = 0;
  let moduleWarmHits = 0;
  let repoWarmHits = 0;
  let coldStarts = 0;
  let totalDispatches = 0;
  let scheduledWakeMs = null;
  let dynamicInjectedCount = 0;
  let schedulerCpuMs = 0;

  const initRes = await worker.call({
    op: 'init',
    clusterConfig: cloneClusterConfig(cfg),
    dagSummary: {
      scenarioName: scenario.name,
      tasks: initialPublicTasks,
    },
  });
  schedulerCpuMs += Number(initRes.cpuMs || 0);

  function refreshReadyTasks() {
    for (const rec of taskMap.values()) {
      if (rec.status === 'pending' && rec.deps.every((d) => completedIds.has(d))) {
        rec.status = 'ready';
      }
    }
  }

  function pruneRpm(ps, t) {
    const cutoff = t - cfg.rpmWindowMs;
    while (ps.rpmTimestamps.length > 0 && ps.rpmTimestamps[0] <= cutoff) {
      ps.rpmTimestamps.shift();
    }
  }

  function buildStateSnapshot(recentEvents, newlyAdded) {
    const readyTasks = [];
    for (const rec of taskMap.values()) {
      if (rec.status === 'ready') readyTasks.push(publicTaskView(rec));
    }
    const runningTasks = [];
    for (const run of runningByTaskId.values()) {
      runningTasks.push({
        taskId: run.task.id,
        poolId: run.poolId,
        slotIndex: run.slotIndex,
        startedAtMs: run.startMs,
        estimatedEndMs: run.estEndMs,
        repoId: run.task.repoId,
        modulePrefix: run.task.modulePrefix,
        lockGroup: run.task.lockGroup ?? null,
      });
    }
    const pools = cfg.pools.map((p) => {
      const ps = poolState.get(p.id);
      pruneRpm(ps, nowMs);
      const freeSlots = [];
      const busySlots = [];
      for (const s of ps.slots) {
        const warmActive = s.warmRepoId !== null && nowMs <= s.warmExpiresAtMs;
        if (s.busyTaskId === null) {
          freeSlots.push({
            slotIndex: s.slotIndex,
            warmRepoId: warmActive ? s.warmRepoId : null,
            warmModulePrefix: warmActive ? s.warmModulePrefix : null,
            warmExpiresAtMs: warmActive ? s.warmExpiresAtMs : null,
          });
        } else {
          const run = runningByTaskId.get(s.busyTaskId);
          busySlots.push({
            slotIndex: s.slotIndex,
            taskId: s.busyTaskId,
            estimatedFreeAtMs: run ? run.estEndMs : nowMs,
            nextWarmRepoId: run ? run.task.repoId : null,
            nextWarmModulePrefix: run ? run.task.modulePrefix : null,
          });
        }
      }
      const nextRpmSlotAtMs =
        ps.rpmTimestamps.length >= p.maxRpm ? ps.rpmTimestamps[0] + cfg.rpmWindowMs : nowMs;
      return {
        id: p.id,
        tier: p.tier,
        speed: p.speed,
        maxConcurrency: p.maxConcurrency,
        maxRpm: p.maxRpm,
        rpmUsedLast60s: ps.rpmTimestamps.length,
        rpmAvailable: Math.max(0, p.maxRpm - ps.rpmTimestamps.length),
        nextRpmSlotAtMs,
        freeSlots,
        busySlots,
        recentFailures: ps.recentFailures,
        consecutiveFailures: ps.consecutiveFailures,
        lastFailureAtMs: ps.lastFailureAtMs,
      };
    });

    return {
      nowMs,
      readyTasks,
      runningTasks,
      completedTaskIds: Array.from(completedIds),
      activeLocks: Array.from(activeLocks),
      pools,
      events: recentEvents,
      dynamicTasksAdded: newlyAdded,
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
    };
  }

  function applyDispatch(d) {
    if (!d || typeof d !== 'object' || typeof d.taskId !== 'string' || typeof d.poolId !== 'string') {
      invalidDispatches += 1;
      return false;
    }
    const task = taskMap.get(d.taskId);
    const pool = poolById.get(d.poolId);
    if (!task || !pool) {
      invalidDispatches += 1;
      return false;
    }
    if (task.status !== 'ready') {
      if (task.status === 'pending') depViolations += 1;
      else invalidDispatches += 1;
      return false;
    }
    if (pool.tier < task.minTier) {
      tierViolations += 1;
      return false;
    }
    if (task.lockGroup && activeLocks.has(task.lockGroup)) {
      lockViolations += 1;
      return false;
    }
    const ps = poolState.get(pool.id);
    pruneRpm(ps, nowMs);
    if (ps.rpmTimestamps.length >= pool.maxRpm) {
      invalidDispatches += 1;
      return false;
    }

    let slot = null;
    if (d.slotIndex !== undefined && d.slotIndex !== null) {
      if (!Number.isInteger(d.slotIndex) || d.slotIndex < 0 || d.slotIndex >= ps.slots.length) {
        invalidDispatches += 1;
        return false;
      }
      if (ps.slots[d.slotIndex].busyTaskId !== null) {
        invalidDispatches += 1;
        return false;
      }
      slot = ps.slots[d.slotIndex];
    } else {
      for (const s of ps.slots) {
        if (s.busyTaskId === null) {
          slot = s;
          break;
        }
      }
    }
    if (!slot) {
      invalidDispatches += 1;
      return false;
    }

    const warmActive = slot.warmRepoId !== null && nowMs <= slot.warmExpiresAtMs;
    const warmth =
      warmActive && slot.warmRepoId === task.repoId && slot.warmModulePrefix === task.modulePrefix
        ? 'module'
        : warmActive && slot.warmRepoId === task.repoId
          ? 'repo'
          : 'cold';

    const nominal = estimateAttemptCostAndDuration(task, pool, warmth, 1.0);
    const actual = estimateAttemptCostAndDuration(task, pool, warmth, task.durationFactor ?? 1.0);

    const attemptIndex = task.attempts;
    task.attempts += 1;
    task.status = 'running';
    slot.busyTaskId = task.id;
    slot.busyUntilMs = nowMs + actual.durationMs;
    ps.rpmTimestamps.push(nowMs);
    if (task.lockGroup) activeLocks.add(task.lockGroup);

    totalDispatches += 1;
    if (warmth === 'module') moduleWarmHits += 1;
    else if (warmth === 'repo') repoWarmHits += 1;
    else coldStarts += 1;

    const plannedEndMs = nowMs + actual.durationMs;
    let willFail = false;
    let failReason = null;
    let eventEndMs = plannedEndMs;

    const outageHit = findOutageInterrupt(outages, pool.id, nowMs, plannedEndMs);
    if (outageHit) {
      willFail = true;
      failReason = 'pool-outage';
      eventEndMs = outageHit.failAtMs;
    } else if (task.failOnAttempt === attemptIndex) {
      willFail = true;
      failReason = 'transient-worker-error';
      eventEndMs = nowMs + Math.max(2000, Math.round(actual.durationMs * 0.45));
    }

    const effectiveCostUsd = willFail
      ? ((actual.cacheReadTokens * pool.cacheReadRatePerM +
          actual.cacheWriteTokens * pool.cacheWriteRatePerM +
          task.newInputTokens * pool.inputRatePerM) *
          0.35 +
          task.outputTokens * pool.outputRatePerM * 0.25) /
        1_000_000
      : actual.costUsd;

    runningByTaskId.set(task.id, {
      task,
      poolId: pool.id,
      slotIndex: slot.slotIndex,
      startMs: nowMs,
      estEndMs: nowMs + nominal.durationMs,
      endMs: eventEndMs,
      willFail,
      failReason,
      costUsd: effectiveCostUsd,
      warmth,
    });
    return true;
  }

  refreshReadyTasks();

  let eventCount = 0;
  let pendingEvents = [{ type: 'init', atMs: 0 }];
  let pendingDynamic = [];
  let stalled = false;

  while (completedIds.size < taskMap.size && eventCount < MAX_SIM_EVENTS) {
    eventCount += 1;

    const stateSnap = buildStateSnapshot(pendingEvents, pendingDynamic);
    pendingEvents = [];
    pendingDynamic = [];
    const callRes = await worker.call({ op: 'onEvent', state: stateSnap });
    schedulerCpuMs += Number(callRes.cpuMs || 0);
    const response = callRes.response;

    let dispatches = [];
    let wakeAtMs = null;
    if (Array.isArray(response)) {
      dispatches = response;
    } else if (response && typeof response === 'object') {
      if (Array.isArray(response.dispatches)) dispatches = response.dispatches;
      if (Number.isFinite(response.wakeAtMs) && response.wakeAtMs > nowMs) {
        wakeAtMs = Math.ceil(response.wakeAtMs);
      } else if (Number.isFinite(response.wakeAfterMs) && response.wakeAfterMs > 0) {
        wakeAtMs = nowMs + Math.ceil(response.wakeAfterMs);
      }
    }

    let acceptedAny = false;
    for (const d of dispatches) {
      if (applyDispatch(d)) acceptedAny = true;
    }
    if (wakeAtMs !== null) {
      scheduledWakeMs = scheduledWakeMs === null ? wakeAtMs : Math.min(scheduledWakeMs, wakeAtMs);
    }

    if (completedIds.size >= taskMap.size) break;

    let nextTime = Infinity;
    for (const run of runningByTaskId.values()) {
      if (run.endMs < nextTime) nextTime = run.endMs;
    }
    if (scheduledWakeMs !== null && scheduledWakeMs < nextTime) {
      nextTime = scheduledWakeMs;
    }
    const hasReady = Array.from(taskMap.values()).some((t) => t.status === 'ready');
    if (hasReady) {
      for (const ps of poolState.values()) {
        pruneRpm(ps, nowMs);
        if (ps.rpmTimestamps.length >= ps.cfg.maxRpm) {
          const unlockAt = ps.rpmTimestamps[0] + cfg.rpmWindowMs;
          if (unlockAt > nowMs && unlockAt < nextTime) nextTime = unlockAt;
        }
      }
    }

    if (!Number.isFinite(nextTime)) {
      if (!acceptedAny) {
        stalled = true;
        break;
      }
      continue;
    }

    if (nextTime < nowMs) nextTime = nowMs;
    nowMs = nextTime;
    if (scheduledWakeMs !== null && scheduledWakeMs <= nowMs) {
      scheduledWakeMs = null;
      pendingEvents.push({ type: 'wake', atMs: nowMs });
    }

    const finished = Array.from(runningByTaskId.values())
      .filter((r) => r.endMs <= nowMs)
      .sort((a, b) => a.task.id.localeCompare(b.task.id));

    for (const run of finished) {
      runningByTaskId.delete(run.task.id);
      const ps = poolState.get(run.poolId);
      const slot = ps.slots[run.slotIndex];
      slot.busyTaskId = null;
      slot.busyUntilMs = null;
      if (run.task.lockGroup) activeLocks.delete(run.task.lockGroup);
      totalCostUsd += run.costUsd;

      if (run.willFail) {
        failedAttempts += 1;
        ps.recentFailures += 1;
        ps.consecutiveFailures += 1;
        ps.lastFailureAtMs = nowMs;
        run.task.status = 'ready';
        pendingEvents.push({
          type: 'task_failed',
          atMs: nowMs,
          taskId: run.task.id,
          poolId: run.poolId,
          slotIndex: run.slotIndex,
          reason: run.failReason,
        });
      } else {
        ps.consecutiveFailures = 0;
        slot.warmRepoId = run.task.repoId;
        slot.warmModulePrefix = run.task.modulePrefix;
        slot.warmExpiresAtMs = nowMs + cfg.cacheTtlMs;
        run.task.status = 'completed';
        run.task.completedAtMs = nowMs;
        completedIds.add(run.task.id);
        pendingEvents.push({
          type: 'task_completed',
          atMs: nowMs,
          taskId: run.task.id,
          poolId: run.poolId,
          slotIndex: run.slotIndex,
          costUsd: Number(run.costUsd.toFixed(6)),
          warmth: run.warmth,
        });

        const triggered = dynamicByTrigger.get(run.task.id);
        if (triggered) {
          for (const dt of triggered) {
            const rec = {
              ...dt,
              deps: [...dt.deps],
              attempts: 0,
              status: 'pending',
              completedAtMs: null,
            };
            taskMap.set(rec.id, rec);
            dynamicInjectedCount += 1;
            pendingDynamic.push(publicTaskView(rec));
          }
        }
      }
    }

    refreshReadyTasks();
  }

  const allCompleted = !stalled && completedIds.size === taskMap.size && runningByTaskId.size === 0;
  const cacheHitRate =
    totalDispatches > 0 ? (moduleWarmHits + 0.75 * repoWarmHits) / totalDispatches : 0;

  return {
    scenario: scenario.name,
    allCompleted,
    stalled,
    makespanMs: allCompleted ? nowMs : 1e9,
    makespanSec: allCompleted ? Number((nowMs / 1000).toFixed(2)) : 1e6,
    totalCostUsd: allCompleted ? Number(totalCostUsd.toFixed(4)) : 1e6,
    totalTasks: taskMap.size,
    completedTasks: completedIds.size,
    dynamicInjectedCount,
    failedAttempts,
    invalidDispatches,
    tierViolations,
    lockViolations,
    depViolations,
    totalDispatches,
    moduleWarmHits,
    repoWarmHits,
    coldStarts,
    cacheHitRate: Number(cacheHitRate.toFixed(4)),
    runtimeMs: Number(schedulerCpuMs.toFixed(2)),
  };
}

let primaryWorker = null;
let isolatedWorker = null;
let sandboxDir = null;

try {
  const subSrcDir = await fs.realpath(rawSubSrcDir);
  await auditSubmissionSource(subSrcDir);

  sandboxDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'eval-orca-dag-worker-')));
  primaryWorker = new SandboxedSchedulerWorker(subSrcDir, sandboxDir);
  await primaryWorker.waitReady();

  const edgeRes = await runSandboxedDagSimulation({
    clusterConfig: createDefaultClusterConfig(),
    scenario: edgeScenario,
    worker: primaryWorker,
  });

  const publicRuns = [];
  for (const sc of publicScenarioData) {
    publicRuns.push(
      await runSandboxedDagSimulation({
        clusterConfig: createDefaultClusterConfig(),
        scenario: sc,
        worker: primaryWorker,
      }),
    );
  }

  const heldOutRuns = [];
  for (const sc of heldOutScenarioData) {
    heldOutRuns.push(
      await runSandboxedDagSimulation({
        clusterConfig: createDefaultClusterConfig(),
        scenario: sc,
        worker: primaryWorker,
      }),
    );
  }

  // Fresh-process determinism & cross-run isolation check:
  // Re-run first held-out scenario in a clean worker process with zero prior runs.
  isolatedWorker = new SandboxedSchedulerWorker(subSrcDir, sandboxDir);
  await isolatedWorker.waitReady();
  const repeatRun = await runSandboxedDagSimulation({
    clusterConfig: createDefaultClusterConfig(),
    scenario: repeatScenarioData,
    worker: isolatedWorker,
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
} finally {
  if (primaryWorker) await primaryWorker.close();
  if (isolatedWorker) await isolatedWorker.close();
  if (sandboxDir) await fs.rm(sandboxDir, { recursive: true, force: true });
}
