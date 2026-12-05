/**
 * Deterministic 14-day multi-turn session & traffic workload generator.
 * Parameterized by seed and scenario profile; produces causal turn traces with zero hidden archetype hints.
 */

import { FIVE_HOURS_MS, SEVEN_DAYS_MS, createDefaultPoolConfig } from './billing-sim.mjs';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
export const HORIZON_DAYS = 14;
export const HORIZON_MS = HORIZON_DAYS * DAY_MS;

// Default Monday 2026-01-05 00:00:00 UTC
export const DEFAULT_START_MS = Date.UTC(2026, 0, 5, 0, 0, 0);

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randRange(rng, lo, hi) {
  return lo + (hi - lo) * rng();
}

function randInt(rng, lo, hi) {
  return Math.floor(randRange(rng, lo, hi + 1));
}

function pickWeighted(rng, entries) {
  let total = 0;
  for (const [, w] of entries) total += w;
  let r = rng() * total;
  for (const [val, w] of entries) {
    r -= w;
    if (r <= 0) return val;
  }
  return entries[entries.length - 1][0];
}

// Realistic weekday hourly demand weights (0..23h local work clock), peaks at 10-12h & 14-18h.
const DEFAULT_WEEKDAY_HOURLY = [
  0.14, 0.10, 0.08, 0.07, 0.08, 0.12,
  0.24, 0.45, 0.85, 1.35, 1.75, 1.85,
  1.30, 1.55, 1.95, 2.05, 1.90, 1.60,
  1.10, 0.78, 0.62, 0.48, 0.34, 0.22,
];

const DEFAULT_WEEKEND_HOURLY = [
  0.10, 0.08, 0.06, 0.06, 0.06, 0.08,
  0.12, 0.18, 0.30, 0.48, 0.62, 0.68,
  0.65, 0.70, 0.72, 0.68, 0.60, 0.52,
  0.46, 0.42, 0.38, 0.30, 0.22, 0.14,
];

export const PUBLIC_SCENARIOS = [
  {
    name: 'public-standard-mon',
    seed: 20260401,
    startDayOfWeek: 0, // Monday
    subAResetOffsetHours: 2 * 24 + 8,  // Day 2 08:00 & Day 9 08:00
    subBResetOffsetHours: 5 * 24 + 18, // Day 5 18:00 & Day 12 18:00
    subAInitialUsedFrac: 0.56,
    subBInitialUsedFrac: 0.18,
    demandMultiplier: 1.04,
    weekendDipFactor: 0.42,
    burstIntensity: 1.0,
    archetypeWeights: {
      rapidCoding: 0.36,
      reviewThinking: 0.10,
      mixedCadence: 0.07,
      oneShotSparse: 0.21,
      largeOneShot: 0.26,
    },
    outages: [
      { accountId: 'sub-b', startHour: 3 * 24 + 15.0, durationMin: 65 },
      { accountId: 'sub-b', startHour: 10 * 24 + 11.0, durationMin: 75 },
    ],
  },
  {
    name: 'public-shifted-thu',
    seed: 20260402,
    startDayOfWeek: 3, // Thursday
    subAResetOffsetHours: 1 * 24 + 16, // Day 1 16:00 & Day 8 16:00
    subBResetOffsetHours: 4 * 24 + 10, // Day 4 10:00 & Day 11 10:00
    subAInitialUsedFrac: 0.68,
    subBInitialUsedFrac: 0.34,
    demandMultiplier: 1.08,
    weekendDipFactor: 0.36,
    burstIntensity: 1.12,
    archetypeWeights: {
      rapidCoding: 0.35,
      reviewThinking: 0.11,
      mixedCadence: 0.08,
      oneShotSparse: 0.20,
      largeOneShot: 0.26,
    },
    outages: [
      { accountId: 'sub-b', startHour: 5 * 24 + 14.5, durationMin: 70 },
      { accountId: 'sub-b', startHour: 11 * 24 + 16.0, durationMin: 60 },
    ],
  },
];

/**
 * Generates a deterministic 14-day multi-turn workload trace.
 * Turn objects carry ZERO archetype hints — routers must infer patterns online.
 */
export function generateWorkload(options = {}) {
  const seed = options.seed ?? 20260401;
  const rng = mulberry32(seed);
  const poolConfig = options.poolConfig ?? createDefaultPoolConfig();
  const startDayOfWeek = ((options.startDayOfWeek ?? 0) % 7 + 7) % 7; // 0=Mon..6=Sun
  const startMs = options.startMs ?? (DEFAULT_START_MS + startDayOfWeek * DAY_MS);
  const endMs = startMs + HORIZON_MS;

  const demandMultiplier = options.demandMultiplier ?? 1.0;
  const weekendDipFactor = options.weekendDipFactor ?? 0.42;
  const burstIntensity = options.burstIntensity ?? 1.0;
  const weights = options.archetypeWeights ?? {
    rapidCoding: 0.36,
    reviewThinking: 0.10,
    mixedCadence: 0.07,
    oneShotSparse: 0.21,
    largeOneShot: 0.26,
  };
  const archetypeEntries = [
    ['rapidCoding', weights.rapidCoding],
    ['reviewThinking', weights.reviewThinking],
    ['mixedCadence', weights.mixedCadence],
    ['oneShotSparse', weights.oneShotSparse],
    ['largeOneShot', weights.largeOneShot],
  ];

  // Generate 3-4 realistic weekday burst episodes (e.g., release crunch / incident response)
  const burstWindows = [];
  for (let day = 0; day < HORIZON_DAYS; day += 1) {
    const dow = (startDayOfWeek + day) % 7;
    if (dow >= 5) continue; // bursts happen on weekdays
    if (rng() < 0.38 * burstIntensity) {
      const startHour = day * 24 + randRange(rng, 9.5, 15.5);
      const durationHours = randRange(rng, 2.2, 4.0);
      burstWindows.push({
        startHour,
        endHour: startHour + durationHours,
        mult: randRange(rng, 1.55, 2.15) * burstIntensity,
      });
    }
  }

  // Compute hourly session arrival rates targeting ~740 sessions -> ~11,500-12,500 turns over 14 days
  const hourRates = new Array(HORIZON_DAYS * 24);
  let rateSum = 0;
  for (let h = 0; h < HORIZON_DAYS * 24; h += 1) {
    const day = Math.floor(h / 24);
    const hourOfDay = h % 24;
    const dow = (startDayOfWeek + day) % 7;
    const isWeekend = dow >= 5;
    let rate = isWeekend
      ? DEFAULT_WEEKEND_HOURLY[hourOfDay] * (weekendDipFactor / 0.42)
      : DEFAULT_WEEKDAY_HOURLY[hourOfDay];
    for (const bw of burstWindows) {
      if (h + 0.5 >= bw.startHour && h + 0.5 <= bw.endHour) {
        rate *= bw.mult;
      }
    }
    hourRates[h] = rate;
    rateSum += rate;
  }

  const targetSessions = Math.round(700 * demandMultiplier);
  const turns = [];
  let sessionSeq = 0;
  let turnSeq = 0;

  // Also keep ground-truth session summaries for offline oracle / diagnostics (never passed to router!)
  const sessionMeta = [];

  for (let h = 0; h < HORIZON_DAYS * 24; h += 1) {
    const expected = (hourRates[h] / rateSum) * targetSessions;
    // Poisson draw using Knuth algorithm
    const L = Math.exp(-expected);
    let k = 0;
    let p = 1.0;
    do {
      k += 1;
      p *= rng();
    } while (p > L);
    const count = Math.max(0, k - 1);

    for (let s = 0; s < count; s += 1) {
      sessionSeq += 1;
      const sessionId = `s-${String(sessionSeq).padStart(4, '0')}`;
      const archetype = pickWeighted(rng, archetypeEntries);
      const sessionStartMs = startMs + h * HOUR_MS + Math.floor(rng() * HOUR_MS);

      let minTier;
      let numTurns;
      let initPrefix;

      if (archetype === 'rapidCoding') {
        minTier = pickWeighted(rng, [[3, 0.37], [2, 0.25], [1, 0.38]]);
        numTurns = randInt(rng, 28, 48);
        initPrefix = randInt(rng, 5500, 12500);
      } else if (archetype === 'reviewThinking') {
        minTier = pickWeighted(rng, [[3, 0.56], [2, 0.34], [1, 0.10]]);
        numTurns = randInt(rng, 9, 15);
        initPrefix = randInt(rng, 11000, 21000);
      } else if (archetype === 'mixedCadence') {
        minTier = pickWeighted(rng, [[3, 0.50], [2, 0.32], [1, 0.18]]);
        numTurns = randInt(rng, 14, 23);
        initPrefix = randInt(rng, 8000, 15000);
      } else if (archetype === 'oneShotSparse') {
        minTier = pickWeighted(rng, [[1, 0.64], [2, 0.22], [3, 0.14]]);
        numTurns = pickWeighted(rng, [[1, 0.66], [2, 0.24], [3, 0.10]]);
        initPrefix = randInt(rng, 900, 3600);
      } else {
        // largeOneShot: single-turn batch summarization, PR diff digest, cron synthesis
        minTier = pickWeighted(rng, [[1, 0.66], [2, 0.20], [3, 0.14]]);
        numTurns = 1;
        initPrefix = randInt(rng, 1000, 3500);
      }

      const splitPoint = archetype === 'mixedCadence' ? randInt(rng, 5, Math.max(6, Math.floor(numTurns * 0.45))) : 0;

      let curMs = sessionStartMs;
      let curPrefix = initPrefix;
      let sessionTurnsAdded = 0;

      for (let ti = 0; ti < numTurns; ti += 1) {
        if (curMs >= endMs - 60_000) break;

        let newInputTokens;
        let actualOutputTokens;
        if (archetype === 'rapidCoding') {
          newInputTokens = randInt(rng, 850, 2400);
          actualOutputTokens = randInt(rng, 450, 1600);
        } else if (archetype === 'reviewThinking') {
          newInputTokens = randInt(rng, 1300, 3600);
          actualOutputTokens = randInt(rng, 900, 2600);
        } else if (archetype === 'mixedCadence') {
          newInputTokens = randInt(rng, 1000, 2800);
          actualOutputTokens = randInt(rng, 650, 1950);
        } else if (archetype === 'oneShotSparse') {
          newInputTokens = randInt(rng, 600, 2200);
          actualOutputTokens = randInt(rng, 300, 1100);
        } else {
          // largeOneShot
          newInputTokens = randInt(rng, 14000, 36000);
          actualOutputTokens = randInt(rng, 800, 2600);
        }

        const estOutputTokens = Math.max(100, Math.round(actualOutputTokens * randRange(rng, 0.88, 1.12)));
        // Realistic LLM streaming turn latency (~8-32s -> natural concurrency overlap during weekday bursts)
        const serviceDurationMs = Math.min(34_000, Math.round(4500 + actualOutputTokens * 12.5));

        turnSeq += 1;
        turns.push({
          turnId: `t-${String(turnSeq).padStart(6, '0')}`,
          sessionId,
          turnIndex: ti,
          arrivalMs: curMs,
          minTier,
          prefixTokens: curPrefix,
          newInputTokens,
          estOutputTokens,
          actualOutputTokens,
          serviceDurationMs,
        });
        sessionTurnsAdded += 1;

        // Grow prefix deterministically for the next turn (cap growth smoothly at 115k for realism)
        curPrefix = Math.min(115_000, curPrefix + newInputTokens + actualOutputTokens);

        // Compute causal gap to next turn
        let gapMs;
        if (archetype === 'rapidCoding') {
          // 98.5% within 22s..3.5m (5m cache strictly optimal!), 1.5% long break > 75m
          gapMs = rng() < 0.985
            ? Math.round(randRange(rng, 22_000, 210_000))
            : Math.round(randRange(rng, 75 * MINUTE_MS, 130 * MINUTE_MS));
        } else if (archetype === 'reviewThinking') {
          // 92% in 8m..44m (1h cache strictly optimal vs 5m always expiring!), 4% fast follow-up, 4% long >70m
          const u = rng();
          if (u < 0.92) gapMs = Math.round(randRange(rng, 8 * MINUTE_MS, 44 * MINUTE_MS));
          else if (u < 0.96) gapMs = Math.round(randRange(rng, 90_000, 240_000));
          else gapMs = Math.round(randRange(rng, 70 * MINUTE_MS, 135 * MINUTE_MS));
        } else if (archetype === 'mixedCadence') {
          if (ti < splitPoint) {
            gapMs = Math.round(randRange(rng, 25_000, 185_000));
          } else {
            gapMs = Math.round(randRange(rng, 9 * MINUTE_MS, 42 * MINUTE_MS));
          }
        } else {
          // oneShotSparse: 80m..240m (exceeds 1h TTL)
          gapMs = Math.round(randRange(rng, 80 * MINUTE_MS, 240 * MINUTE_MS));
        }

        curMs += Math.max(serviceDurationMs + 5000, gapMs);
      }

      if (sessionTurnsAdded > 0) {
        sessionMeta.push({ sessionId, archetype, minTier, turns: sessionTurnsAdded });
      }
    }
  }

  // Sort chronologically by arrivalMs, deterministic tie-break on turnId
  turns.sort((a, b) => a.arrivalMs - b.arrivalMs || (a.turnId < b.turnId ? -1 : a.turnId > b.turnId ? 1 : 0));

  const subA = poolConfig.accounts.find((a) => a.id === 'sub-a');
  const subB = poolConfig.accounts.find((a) => a.id === 'sub-b');

  const subAResetOffsetHours = options.subAResetOffsetHours ?? (2 * 24 + 8);
  const subBResetOffsetHours = options.subBResetOffsetHours ?? (5 * 24 + 18);
  const subAInitialUsedFrac = options.subAInitialUsedFrac ?? 0.56;
  const subBInitialUsedFrac = options.subBInitialUsedFrac ?? 0.18;

  const initialAccountState = {
    'sub-a': {
      fiveHourUsed: 0,
      fiveHourResetAtMs: null,
      sevenDayUsed: Math.round((subA?.sevenDayLimit ?? 15_500_000) * subAInitialUsedFrac),
      sevenDayResetAtMs: startMs + Math.round(subAResetOffsetHours * HOUR_MS),
    },
    'sub-b': {
      fiveHourUsed: 0,
      fiveHourResetAtMs: null,
      sevenDayUsed: Math.round((subB?.sevenDayLimit ?? 12_500_000) * subBInitialUsedFrac),
      sevenDayResetAtMs: startMs + Math.round(subBResetOffsetHours * HOUR_MS),
    },
    'secondary-org': {
      fiveHourUsed: 0,
      fiveHourResetAtMs: null,
      sevenDayUsed: 0,
      sevenDayResetAtMs: null,
    },
  };

  const outages = (options.outages ?? [
    { accountId: 'sub-b', startHour: 3 * 24 + 15.0, durationMin: 65 },
    { accountId: 'sub-b', startHour: 10 * 24 + 11.0, durationMin: 75 },
  ]).map((o) => ({
    accountId: o.accountId,
    startMs: startMs + Math.round(o.startHour * HOUR_MS),
    endMs: startMs + Math.round(o.startHour * HOUR_MS) + Math.round(o.durationMin * MINUTE_MS),
  }));

  return {
    name: options.name ?? `seed-${seed}`,
    seed,
    startMs,
    endMs,
    startDayOfWeek,
    initialAccountState,
    outages,
    turns,
    summary: {
      sessions: sessionMeta.length,
      turns: turns.length,
      fiveHoursMs: FIVE_HOURS_MS,
      sevenDaysMs: SEVEN_DAYS_MS,
    },
  };
}
