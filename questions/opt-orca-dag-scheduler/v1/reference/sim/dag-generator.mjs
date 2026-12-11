/**
 * Deterministic multi-repo Cindy Orca workflow DAG generator.
 * Produces realistic multi-stage engineering DAGs with a deep critical-path spine,
 * parallel multi-repo fan-out/fan-in epics, shared repo/module prompt-cache locality,
 * exclusive file lock groups, pool outages, transient worker faults, and dynamically
 * injected review-fixup tasks.
 *
 * Protected file: do not modify in submissions.
 */

export function createRng(seed) {
  let s = BigInt(seed) & 0xffffffffffffffffn;
  return {
    nextU64() {
      s = (s + 0x9e3779b97f4a7c15n) & 0xffffffffffffffffn;
      let z = s;
      z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & 0xffffffffffffffffn;
      z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & 0xffffffffffffffffn;
      return z ^ (z >> 31n);
    },
    nextFloat() {
      return Number(this.nextU64() >> 11n) / 9007199254740992;
    },
    nextInt(min, max) {
      return min + Math.floor(this.nextFloat() * (max - min + 1));
    },
    pick(arr) {
      return arr[Math.floor(this.nextFloat() * arr.length)];
    },
  };
}

const REPOS = [
  { id: 'repo-core', modules: ['packages/runtime', 'packages/scheduler', 'packages/ipc'] },
  { id: 'repo-desktop', modules: ['apps/desktop/main', 'apps/desktop/renderer'] },
  { id: 'repo-bridge', modules: ['packages/anthropic-bridge', 'packages/responses-bridge'] },
  { id: 'repo-plugins', modules: ['plugins/eval-lab', 'plugins/github-pr'] },
];

export function generateDagScenario(spec) {
  const {
    name,
    seed,
    epicCount = 6,
    wavesPerEpic = 3,
    outageCount = 2,
    transientFaultRate = 0.05,
    dynamicFixupRate = 0.3,
    spineSteps = 11,
  } = spec;

  const rng = createRng(seed);
  const tasks = [];
  const dynamicTasks = [];
  let seq = 1;

  const makeId = (prefix) => `${prefix}-${String(seq++).padStart(3, '0')}`;
  const addTask = (t) => {
    const durationFactor = Number((0.88 + rng.nextFloat() * 0.24).toFixed(3));
    const failOnAttempt = rng.nextFloat() < transientFaultRate ? 0 : -1;
    tasks.push({ ...t, durationFactor, failOnAttempt });
    return t.id;
  };

  // Generate parallel multi-stage epics FIRST so naive FIFO sees wide parallel roots
  // before the deep critical-path spine (making critical-path scheduling genuinely necessary!).
  const spineRepo = REPOS[seed % REPOS.length];
  const epicFinals = [];
  for (let e = 0; e < epicCount; e += 1) {
    const repo = REPOS[(e + seed + 1) % REPOS.length];
    const sharedLock = `lock-${repo.id}-shared`;
    const primaryMod = repo.modules[0];
    const isComplexEpic = e % 3 === 0;

    const planId = addTask({
      id: makeId(`e${e}p`),
      deps: [],
      minTier: isComplexEpic ? 3 : 2,
      workUnits: rng.nextInt(24, 38),
      contextTokens: rng.nextInt(95_000, 145_000),
      newInputTokens: rng.nextInt(3_500, 8_000),
      outputTokens: rng.nextInt(2_500, 5_000),
      repoId: repo.id,
      modulePrefix: primaryMod,
      lockGroup: null,
      priorityTag: 'plan',
    });

    let prevWaveIds = [planId];
    for (let w = 0; w < wavesPerEpic; w += 1) {
      const fanOut = rng.nextInt(3, 4);
      const waveIds = [];
      for (let f = 0; f < fanOut; f += 1) {
        const mod = repo.modules[(w + f) % repo.modules.length];
        const roll = rng.nextFloat();
        // Realistic tier mix: ~10% T3, ~48% T2, ~42% T1
        const minTier = roll < 0.1 ? 3 : roll < 0.58 ? 2 : 1;
        const usesLock = f === 0 && w === 1;
        const depIds =
          prevWaveIds.length === 1
            ? [prevWaveIds[0]]
            : [
                prevWaveIds[f % prevWaveIds.length],
                prevWaveIds[(f + 1) % prevWaveIds.length],
              ].filter((v, idx, a) => a.indexOf(v) === idx);

        const tid = addTask({
          id: makeId(`e${e}w${w}`),
          deps: depIds,
          minTier,
          workUnits:
            minTier === 3
              ? rng.nextInt(26, 40)
              : minTier === 2
                ? rng.nextInt(22, 38)
                : rng.nextInt(16, 30),
          contextTokens:
            minTier === 1 ? rng.nextInt(55_000, 95_000) : rng.nextInt(100_000, 165_000),
          newInputTokens: rng.nextInt(2_500, 8_500),
          outputTokens:
            minTier === 3
              ? rng.nextInt(3_000, 6_000)
              : minTier === 2
                ? rng.nextInt(2_000, 4_500)
                : rng.nextInt(1_000, 2_500),
          repoId: repo.id,
          modulePrefix: mod,
          lockGroup: usesLock ? sharedLock : null,
          priorityTag: minTier === 3 ? 'deep-impl' : minTier === 2 ? 'impl' : 'verify',
        });
        waveIds.push(tid);

        // Dynamically inject a follow-up fixup task after completion on selected items
        if (w === 1 && f < 2 && rng.nextFloat() < dynamicFixupRate) {
          dynamicTasks.push({
            id: makeId(`fix${e}`),
            triggerTaskId: tid,
            deps: [tid],
            minTier: 2,
            workUnits: rng.nextInt(18, 30),
            contextTokens: rng.nextInt(115_000, 165_000),
            newInputTokens: rng.nextInt(2_000, 4_500),
            outputTokens: rng.nextInt(1_800, 3_600),
            repoId: repo.id,
            modulePrefix: mod,
            lockGroup: null,
            priorityTag: 'dynamic-fixup',
            durationFactor: Number((0.9 + rng.nextFloat() * 0.2).toFixed(3)),
            failOnAttempt: -1,
          });
        }
      }
      prevWaveIds = waveIds;
    }

    const reviewId = addTask({
      id: makeId(`e${e}rev`),
      deps: prevWaveIds,
      minTier: e % 2 === 0 ? 3 : 2,
      workUnits: rng.nextInt(24, 38),
      contextTokens: rng.nextInt(110_000, 165_000),
      newInputTokens: rng.nextInt(3_500, 7_500),
      outputTokens: rng.nextInt(2_500, 5_500),
      repoId: repo.id,
      modulePrefix: primaryMod,
      lockGroup: null,
      priorityTag: 'review',
    });

    const smokeId = addTask({
      id: makeId(`e${e}qa`),
      deps: [reviewId],
      minTier: 1,
      workUnits: rng.nextInt(12, 22),
      contextTokens: rng.nextInt(50_000, 85_000),
      newInputTokens: rng.nextInt(1_500, 3_500),
      outputTokens: rng.nextInt(800, 1_800),
      repoId: repo.id,
      modulePrefix: primaryMod,
      lockGroup: null,
      priorityTag: 'qa',
    });
    epicFinals.push(smokeId);
  }

  // Deep critical-path spine added AFTER epic roots so FIFO starves it!
  // Staying warm on 1 pinned slot on `frontier-fast` cuts spine time from ~600s -> ~260s.
  const spineIds = [];
  let prevSpine = null;
  const spineMod = spineRepo.modules[0];
  for (let s = 0; s < spineSteps; s += 1) {
    const isArch = s % 2 === 0 || s === spineSteps - 1;
    const isVerify = s === 5 || s === 9;
    const id = addTask({
      id: makeId('spine'),
      deps: prevSpine ? [prevSpine] : [],
      minTier: isArch ? 3 : isVerify ? 1 : 2,
      workUnits: isArch ? rng.nextInt(46, 62) : isVerify ? rng.nextInt(20, 28) : rng.nextInt(38, 52),
      contextTokens: isArch ? rng.nextInt(120_000, 175_000) : rng.nextInt(95_000, 140_000),
      newInputTokens: rng.nextInt(4_000, 8_500),
      outputTokens: isArch ? rng.nextInt(3_500, 6_500) : rng.nextInt(2_000, 4_500),
      repoId: spineRepo.id,
      modulePrefix: s % 3 === 2 ? spineRepo.modules[1] : spineMod,
      lockGroup: s === 3 || s === 7 ? `lock-${spineRepo.id}-shared` : null,
      priorityTag: 'critical-spine',
    });
    spineIds.push(id);
    prevSpine = id;
  }

  // Final integration release gate depending on spine + all epics
  const finalDeps = [...epicFinals];
  if (spineIds.length > 0) finalDeps.push(spineIds[spineIds.length - 1]);
  addTask({
    id: makeId('release'),
    deps: finalDeps,
    minTier: 3,
    workUnits: rng.nextInt(26, 36),
    contextTokens: rng.nextInt(110_000, 155_000),
    newInputTokens: rng.nextInt(3_000, 6_000),
    outputTokens: rng.nextInt(2_500, 4_500),
    repoId: spineRepo.id,
    modulePrefix: spineMod,
    lockGroup: null,
    priorityTag: 'release',
  });

  // Schedule deterministic temporary pool outages
  const outages = [];
  const outagePools = ['mid-balanced', 'frontier-value', 'economy-fast', 'frontier-fast'];
  for (let o = 0; o < outageCount; o += 1) {
    const poolId = outagePools[(o + seed) % outagePools.length];
    const startMs = (80 + o * 125 + rng.nextInt(0, 40)) * 1000;
    const durationMs = rng.nextInt(65, 95) * 1000;
    outages.push({ poolId, startMs, endMs: startMs + durationMs });
  }

  return { name, seed, tasks, dynamicTasks, outages };
}

export const PUBLIC_SCENARIOS = [
  {
    name: 'public-monorepo-release',
    seed: 20261201,
    epicCount: 6,
    wavesPerEpic: 3,
    outageCount: 2,
    transientFaultRate: 0.05,
    dynamicFixupRate: 0.3,
    spineSteps: 11,
  },
  {
    name: 'public-outage-surge',
    seed: 20261202,
    epicCount: 7,
    wavesPerEpic: 3,
    outageCount: 3,
    transientFaultRate: 0.06,
    dynamicFixupRate: 0.35,
    spineSteps: 11,
  },
];
