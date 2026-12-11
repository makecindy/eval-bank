/**
 * Immutable 14-day multi-account billing, quota, concurrency, and prompt-cache simulator.
 * Protected read-only: candidates must optimize `src/router.mjs` against this exact physics engine.
 */

export const FIVE_HOURS_MS = 5 * 3_600_000;
export const SEVEN_DAYS_MS = 7 * 24 * 3_600_000;
export const CACHE_5M_TTL_MS = 5 * 60_000;
export const CACHE_1H_TTL_MS = 60 * 60_000;

export const VALID_CACHE_MODES = Object.freeze(['none', '5m', '1h']);
const VALID_CACHE_MODE_SET = new Set(VALID_CACHE_MODES);

export const DEFAULT_HANDOFF_RATE = 0.08;
export const DEFAULT_HANDOFF_CAP_TOKENS = 4000;
export const DEFAULT_RETRY_DELAY_MS = 1200;
export const DEFAULT_MAX_ATTEMPTS = 4;
export const DEFAULT_QUOTA_OUTPUT_WEIGHT = 3.0;
export const OUTAGE_COOLDOWN_MS = 180_000;

export function createDefaultPoolConfig(overrides = {}) {
  const baseAccounts = [
    {
      id: 'sub-a',
      kind: 'subscription',
      capabilityTier: 3,
      pricing: {
        inputPerMTok: 0,
        outputPerMTok: 0,
        cacheReadMult: 0.10,
        cacheWrite5mMult: 1.25,
        cacheWrite1hMult: 2.00,
      },
      quotaOutputWeight: DEFAULT_QUOTA_OUTPUT_WEIGHT,
      fiveHourLimit: overrides.subAFiveHourLimit ?? 1_900_000,
      sevenDayLimit: overrides.subASevenDayLimit ?? 15_500_000,
      maxInFlight: 4,
      supportedCacheModes: ['none', '5m', '1h'],
      transient429: null,
    },
    {
      id: 'sub-b',
      kind: 'subscription',
      capabilityTier: 3,
      pricing: {
        inputPerMTok: 0,
        outputPerMTok: 0,
        cacheReadMult: 0.10,
        cacheWrite5mMult: 1.25,
        cacheWrite1hMult: 2.00,
      },
      quotaOutputWeight: DEFAULT_QUOTA_OUTPUT_WEIGHT,
      fiveHourLimit: overrides.subBFiveHourLimit ?? 1_650_000,
      sevenDayLimit: overrides.subBSevenDayLimit ?? 12_500_000,
      maxInFlight: 3,
      supportedCacheModes: ['none', '5m', '1h'],
      transient429: null,
    },
    {
      id: 'secondary-org',
      kind: 'secondary',
      capabilityTier: 3,
      pricing: {
        inputPerMTok: 1.50,
        outputPerMTok: 7.50,
        cacheReadMult: 0.10,
        cacheWrite5mMult: 1.25,
        cacheWrite1hMult: 2.00,
      },
      quotaOutputWeight: DEFAULT_QUOTA_OUTPUT_WEIGHT,
      fiveHourLimit: overrides.secondaryFiveHourLimit ?? 1_550_000,
      sevenDayLimit: null,
      maxInFlight: 6,
      supportedCacheModes: ['none', '5m', '1h'],
      transient429: {
        inFlightThreshold: 3,
        inFlightProbStep: 0.10,
        fiveHourFracThreshold: 0.85,
        fiveHourProb: 0.14,
        cooldownMs: 15_000,
      },
    },
    {
      id: 'payg-t1',
      kind: 'payg',
      capabilityTier: 1,
      pricing: {
        inputPerMTok: 0.50,
        outputPerMTok: 2.50,
        cacheReadMult: 0.10,
        cacheWrite5mMult: 1.25,
        cacheWrite1hMult: 2.00,
      },
      quotaOutputWeight: DEFAULT_QUOTA_OUTPUT_WEIGHT,
      fiveHourLimit: null,
      sevenDayLimit: null,
      maxInFlight: 64,
      supportedCacheModes: ['none', '5m', '1h'],
      transient429: null,
    },
    {
      id: 'payg-t2',
      kind: 'payg',
      capabilityTier: 2,
      pricing: {
        inputPerMTok: 3.00,
        outputPerMTok: 15.00,
        cacheReadMult: 0.10,
        cacheWrite5mMult: 1.25,
        cacheWrite1hMult: 2.00,
      },
      quotaOutputWeight: DEFAULT_QUOTA_OUTPUT_WEIGHT,
      fiveHourLimit: null,
      sevenDayLimit: null,
      maxInFlight: 64,
      supportedCacheModes: ['none', '5m', '1h'],
      transient429: null,
    },
    {
      id: 'payg-t3',
      kind: 'payg',
      capabilityTier: 3,
      pricing: {
        inputPerMTok: 10.00,
        outputPerMTok: 30.00,
        cacheReadMult: 0.10,
        cacheWrite5mMult: 1.25,
        cacheWrite1hMult: 2.00,
      },
      quotaOutputWeight: DEFAULT_QUOTA_OUTPUT_WEIGHT,
      fiveHourLimit: null,
      sevenDayLimit: null,
      maxInFlight: 64,
      supportedCacheModes: ['none', '5m', '1h'],
      transient429: null,
    },
  ];

  return {
    accounts: baseAccounts,
    cacheTtlMs: {
      '5m': CACHE_5M_TTL_MS,
      '1h': CACHE_1H_TTL_MS,
    },
    handoffRate: DEFAULT_HANDOFF_RATE,
    handoffCapTokens: DEFAULT_HANDOFF_CAP_TOKENS,
    retryDelayMs: DEFAULT_RETRY_DELAY_MS,
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
  };
}

export function cacheWriteMultiplier(pricing, cacheMode) {
  if (cacheMode === '5m') return pricing.cacheWrite5mMult;
  if (cacheMode === '1h') return pricing.cacheWrite1hMult;
  return 1.0;
}

export function computeTurnBilling({
  prefixTokens,
  newInputTokens,
  outputTokens,
  cachedReadTokens,
  handoffTokens,
  cacheMode,
  pricing,
  quotaOutputWeight = DEFAULT_QUOTA_OUTPUT_WEIGHT,
  meteredQuota = false,
}) {
  const safeCached = Math.max(0, Math.min(prefixTokens, cachedReadTokens));
  const uncachedInputTokens = (prefixTokens - safeCached) + newInputTokens + handoffTokens;
  const writeMult = cacheWriteMultiplier(pricing, cacheMode);
  const readMult = pricing.cacheReadMult;
  const effectiveInputTokens = safeCached * readMult + uncachedInputTokens * writeMult;
  const billedUsd = (effectiveInputTokens * pricing.inputPerMTok + outputTokens * pricing.outputPerMTok) / 1_000_000;
  const quotaUnitsCharged = meteredQuota ? effectiveInputTokens + quotaOutputWeight * outputTokens : 0;
  return {
    cachedReadTokens: safeCached,
    uncachedInputTokens,
    effectiveInputTokens,
    billedUsd,
    quotaUnitsCharged,
  };
}

function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object' || Object.isFrozen(obj)) return obj;
  Object.freeze(obj);
  for (const val of Object.values(obj)) {
    deepFreeze(val);
  }
  return obj;
}

function deterministicUnitHash(seed, turnId, attempt, accountId) {
  let h = (2166136261 ^ (seed >>> 0)) >>> 0;
  const str = `${turnId}|${attempt}|${accountId}`;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b) >>> 0;
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

function clonePublicPoolConfig(poolConfig) {
  return {
    accounts: poolConfig.accounts.map((a) => ({
      id: a.id,
      kind: a.kind,
      capabilityTier: a.capabilityTier,
      pricing: { ...a.pricing },
      quotaOutputWeight: a.quotaOutputWeight,
      fiveHourLimit: a.fiveHourLimit,
      sevenDayLimit: a.sevenDayLimit,
      maxInFlight: a.maxInFlight,
      supportedCacheModes: [...a.supportedCacheModes],
    })),
    cacheTtlMs: { ...poolConfig.cacheTtlMs },
    handoffRate: poolConfig.handoffRate,
    handoffCapTokens: poolConfig.handoffCapTokens,
    retryDelayMs: poolConfig.retryDelayMs,
    maxAttempts: poolConfig.maxAttempts,
  };
}

/**
 * Runs a complete deterministic simulation over a workload trace.
 *
 * @param {object} params
 * @param {object} params.workload - Output of generateWorkload() or custom unit-test workload
 * @param {object} [params.poolConfig] - Account pool specification
 * @param {Function} params.createRouter - Factory `(poolConfig) => ({ selectRoute, onTurnResult })`
 * @param {boolean} [params.freezeCtx=false] - Deep-freeze ctx/outcome objects to enforce immutability
 */
export function runSimulation({
  workload,
  poolConfig = createDefaultPoolConfig(),
  createRouter,
  freezeCtx = false,
}) {
  const tStart = performance.now();
  const publicPool = clonePublicPoolConfig(poolConfig);
  if (freezeCtx) deepFreeze(publicPool);

  const router = createRouter(publicPool);
  if (!router || typeof router.selectRoute !== 'function' || typeof router.onTurnResult !== 'function') {
    throw new Error('createCostRouter(poolConfig) must return { selectRoute, onTurnResult }');
  }

  const startMs = workload.startMs;
  const initialAccountState = workload.initialAccountState ?? {};
  const outages = workload.outages ?? [];
  const seed = workload.seed ?? 1;

  // Group outages by accountId for fast lookup
  const outagesByAccount = new Map();
  for (const o of outages) {
    let list = outagesByAccount.get(o.accountId);
    if (!list) {
      list = [];
      outagesByAccount.set(o.accountId, list);
    }
    list.push(o);
  }

  const accounts = poolConfig.accounts.map((cfg) => {
    const init = initialAccountState[cfg.id] ?? {};
    return {
      cfg,
      id: cfg.id,
      fiveHourUsed: init.fiveHourUsed ?? 0,
      fiveHourResetAtMs: cfg.fiveHourLimit !== null ? (init.fiveHourResetAtMs ?? null) : null,
      sevenDayUsed: init.sevenDayUsed ?? 0,
      sevenDayResetAtMs: cfg.sevenDayLimit !== null ? (init.sevenDayResetAtMs ?? (startMs + SEVEN_DAYS_MS)) : null,
      cooldownUntilMs: init.cooldownUntilMs ?? null,
      activeEnds: [],
      stats: {
        turns: 0,
        billedUsd: 0,
        quotaUnits: 0,
        cachedReadTokens: 0,
        uncachedInputTokens: 0,
        handoffTokens: 0,
        outputTokens: 0,
        failedAttempts: 0,
        cacheModes: { none: 0, '5m': 0, '1h': 0 },
      },
    };
  });
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const expiredQuotaUnits = Object.fromEntries(
    accounts.filter((a) => a.cfg.sevenDayLimit !== null).map((a) => [a.id, 0]),
  );

  // Per-session runtime state: { prevAccountId, prevTurnAtMs, prevCacheMode, turnsSoFar, recentGapMsList, warm: { accountId, warmPrefixTokens, expiresAtMs } | null }
  const sessions = new Map();

  let totalCostUsd = 0;
  let servedTurns = 0;
  let droppedTurns = 0;
  let tierViolations = 0;
  let invalidDecisions = 0;
  let totalAttempts = 0;
  let failedAttempts = 0;
  let totalPrefixTokens = 0;
  let totalCachedReadTokens = 0;
  let totalHandoffTokens = 0;
  const cacheModeCounts = { none: 0, '5m': 0, '1h': 0 };
  const byTier = {
    1: { turns: 0, billedUsd: 0, byAccount: {} },
    2: { turns: 0, billedUsd: 0, byAccount: {} },
    3: { turns: 0, billedUsd: 0, byAccount: {} },
  };
  const stallDelays = [];

  function syncAccounts(nowMs) {
    for (const acc of accounts) {
      // Retire finished in-flight turns
      if (acc.activeEnds.length > 0) {
        let writeIdx = 0;
        for (let i = 0; i < acc.activeEnds.length; i += 1) {
          if (acc.activeEnds[i] > nowMs) {
            acc.activeEnds[writeIdx] = acc.activeEnds[i];
            writeIdx += 1;
          }
        }
        acc.activeEnds.length = writeIdx;
      }

      // Reset expired 5h rolling window
      if (acc.cfg.fiveHourLimit !== null && acc.fiveHourResetAtMs !== null && nowMs >= acc.fiveHourResetAtMs) {
        acc.fiveHourUsed = 0;
        acc.fiveHourResetAtMs = null;
      }

      // Reset expired 7d weekly window(s)
      if (acc.cfg.sevenDayLimit !== null && acc.sevenDayResetAtMs !== null && nowMs >= acc.sevenDayResetAtMs) {
        const wasted = Math.max(0, acc.cfg.sevenDayLimit - acc.sevenDayUsed);
        expiredQuotaUnits[acc.id] += wasted;
        const periods = Math.floor((nowMs - acc.sevenDayResetAtMs) / SEVEN_DAYS_MS) + 1;
        if (periods > 1) {
          expiredQuotaUnits[acc.id] += (periods - 1) * acc.cfg.sevenDayLimit;
        }
        acc.sevenDayResetAtMs += periods * SEVEN_DAYS_MS;
        acc.sevenDayUsed = 0;
      }

      // Clear expired cooldown
      if (acc.cooldownUntilMs !== null && nowMs >= acc.cooldownUntilMs) {
        acc.cooldownUntilMs = null;
      }
    }
  }

  function isInOutage(accountId, nowMs) {
    const list = outagesByAccount.get(accountId);
    if (!list) return false;
    for (let i = 0; i < list.length; i += 1) {
      const o = list[i];
      if (nowMs >= o.startMs && nowMs < o.endMs) return true;
    }
    return false;
  }

  function checkTransient429(acc, turnId, attempt, nowMs) {
    const tCfg = acc.cfg.transient429;
    if (!tCfg) return false;
    let prob = 0;
    const inFlight = acc.activeEnds.length;
    if (inFlight >= tCfg.inFlightThreshold) {
      prob = Math.max(prob, (inFlight - tCfg.inFlightThreshold + 1) * tCfg.inFlightProbStep);
    }
    if (acc.cfg.fiveHourLimit !== null && acc.fiveHourUsed / acc.cfg.fiveHourLimit >= tCfg.fiveHourFracThreshold) {
      prob = Math.max(prob, tCfg.fiveHourProb);
    }
    if (prob <= 0) return false;
    const u = deterministicUnitHash(seed, turnId, attempt, acc.id);
    if (u < prob) {
      acc.cooldownUntilMs = Math.max(acc.cooldownUntilMs ?? 0, nowMs + tCfg.cooldownMs);
      return true;
    }
    return false;
  }

  const turns = workload.turns;
  const maxAttempts = poolConfig.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const retryDelayMs = poolConfig.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const handoffRate = poolConfig.handoffRate ?? DEFAULT_HANDOFF_RATE;
  const handoffCapTokens = poolConfig.handoffCapTokens ?? DEFAULT_HANDOFF_CAP_TOKENS;

  for (let ti = 0; ti < turns.length; ti += 1) {
    const turn = turns[ti];
    let sess = sessions.get(turn.sessionId);
    if (!sess) {
      sess = {
        prevAccountId: null,
        prevTurnAtMs: null,
        prevCacheMode: null,
        turnsSoFar: 0,
        recentGapMsList: [],
        warm: null,
      };
      sessions.set(turn.sessionId, sess);
    }

    const excluded = [];
    let attemptNowMs = turn.arrivalMs;
    let stallDelayMs = 0;
    let served = false;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      totalAttempts += 1;
      syncAccounts(attemptNowMs);

      // Clear expired warm entry for this session
      if (sess.warm && attemptNowMs > sess.warm.expiresAtMs) {
        sess.warm = null;
      }

      const accountsSnapshot = accounts.map((acc) => {
        const isWarmHere = sess.warm !== null
          && sess.prevAccountId === acc.id
          && sess.warm.accountId === acc.id
          && attemptNowMs <= sess.warm.expiresAtMs;
        return {
          id: acc.id,
          kind: acc.cfg.kind,
          capabilityTier: acc.cfg.capabilityTier,
          pricing: { ...acc.cfg.pricing },
          fiveHourUsed: acc.fiveHourUsed,
          fiveHourLimit: acc.cfg.fiveHourLimit,
          fiveHourResetAtMs: acc.fiveHourResetAtMs,
          sevenDayUsed: acc.sevenDayUsed,
          sevenDayLimit: acc.cfg.sevenDayLimit,
          sevenDayResetAtMs: acc.sevenDayResetAtMs,
          inFlight: acc.activeEnds.length,
          maxInFlight: acc.cfg.maxInFlight,
          cooldownUntilMs: acc.cooldownUntilMs,
          warmPrefixTokens: isWarmHere ? sess.warm.warmPrefixTokens : 0,
          warmExpiresAtMs: isWarmHere ? sess.warm.expiresAtMs : null,
        };
      });

      const ctx = {
        nowMs: attemptNowMs,
        attempt,
        excludedAccountIds: [...excluded],
        turn: {
          sessionId: turn.sessionId,
          turnIndex: turn.turnIndex,
          minTier: turn.minTier,
          prefixTokens: turn.prefixTokens,
          newInputTokens: turn.newInputTokens,
          estOutputTokens: turn.estOutputTokens,
          prevAccountId: sess.prevAccountId,
          prevTurnAtMs: sess.prevTurnAtMs,
          prevCacheMode: sess.prevCacheMode,
          sessionTurnsSoFar: sess.turnsSoFar,
          recentGapMsList: [...sess.recentGapMsList],
        },
        accounts: accountsSnapshot,
      };
      if (freezeCtx) deepFreeze(ctx);

      const decision = router.selectRoute(ctx);
      const accountId = decision && typeof decision.accountId === 'string' ? decision.accountId : '';
      const cacheMode = decision && typeof decision.cacheMode === 'string' ? decision.cacheMode : '';
      const acc = accountById.get(accountId);

      let errorCode = null;
      if (!acc || !VALID_CACHE_MODE_SET.has(cacheMode) || excluded.includes(accountId)) {
        errorCode = 'INVALID_ROUTE';
        invalidDecisions += 1;
      } else if (acc.cooldownUntilMs !== null && attemptNowMs < acc.cooldownUntilMs) {
        errorCode = 'COOLDOWN';
      } else if (isInOutage(accountId, attemptNowMs)) {
        acc.cooldownUntilMs = Math.max(acc.cooldownUntilMs ?? 0, attemptNowMs + OUTAGE_COOLDOWN_MS);
        errorCode = 'PROVIDER_OUTAGE';
      } else if (acc.activeEnds.length >= acc.cfg.maxInFlight) {
        errorCode = 'CONCURRENCY_LIMIT';
      }

      // Compute exact billing & quota units for admission check
      let billing = null;
      let handoffTokens = 0;
      if (!errorCode) {
        const sameAsPrev = !sess.prevAccountId || sess.prevAccountId === accountId;
        const isWarmHit = sameAsPrev
          && sess.warm !== null
          && sess.warm.accountId === accountId
          && attemptNowMs <= sess.warm.expiresAtMs;
        const cachedReadTokens = isWarmHit ? Math.min(turn.prefixTokens, sess.warm.warmPrefixTokens) : 0;
        handoffTokens = sess.prevAccountId && sess.prevAccountId !== accountId
          ? Math.min(handoffCapTokens, Math.round(turn.prefixTokens * handoffRate))
          : 0;
        const meteredQuota = acc.cfg.fiveHourLimit !== null || acc.cfg.sevenDayLimit !== null;
        billing = computeTurnBilling({
          prefixTokens: turn.prefixTokens,
          newInputTokens: turn.newInputTokens,
          outputTokens: turn.actualOutputTokens,
          cachedReadTokens,
          handoffTokens,
          cacheMode,
          pricing: acc.cfg.pricing,
          quotaOutputWeight: acc.cfg.quotaOutputWeight,
          meteredQuota,
        });

        if (acc.cfg.sevenDayLimit !== null && acc.sevenDayUsed + billing.quotaUnitsCharged > acc.cfg.sevenDayLimit) {
          errorCode = 'RATE_LIMITED_7D';
        } else if (acc.cfg.fiveHourLimit !== null && acc.fiveHourUsed + billing.quotaUnitsCharged > acc.cfg.fiveHourLimit) {
          errorCode = 'RATE_LIMITED_5H';
        } else if (checkTransient429(acc, turn.turnId, attempt, attemptNowMs)) {
          errorCode = 'TRANSIENT_429';
        }
      }

      if (errorCode) {
        failedAttempts += 1;
        if (acc) acc.stats.failedAttempts += 1;
        stallDelayMs += retryDelayMs;
        attemptNowMs += retryDelayMs;
        if (accountId && !excluded.includes(accountId)) excluded.push(accountId);
        const failOutcome = {
          nowMs: attemptNowMs,
          sessionId: turn.sessionId,
          accountId,
          cacheMode: VALID_CACHE_MODE_SET.has(cacheMode) ? cacheMode : 'none',
          ok: false,
          errorCode,
          billedUsd: 0,
          quotaUnitsCharged: 0,
          cachedReadTokens: 0,
          actualOutputTokens: 0,
          latencyMs: retryDelayMs,
        };
        if (freezeCtx) deepFreeze(failOutcome);
        router.onTurnResult(failOutcome);
        continue;
      }

      // Success!
      served = true;
      servedTurns += 1;
      if (acc.cfg.capabilityTier < turn.minTier) {
        tierViolations += 1;
      }

      if (acc.cfg.fiveHourLimit !== null) {
        if (acc.fiveHourResetAtMs === null) {
          acc.fiveHourResetAtMs = attemptNowMs + FIVE_HOURS_MS;
        }
        acc.fiveHourUsed += billing.quotaUnitsCharged;
      }
      if (acc.cfg.sevenDayLimit !== null) {
        acc.sevenDayUsed += billing.quotaUnitsCharged;
      }

      acc.activeEnds.push(attemptNowMs + turn.serviceDurationMs);

      // Update cache state
      const switchedAccount = sess.prevAccountId !== null && sess.prevAccountId !== accountId;
      if (switchedAccount) {
        sess.warm = null;
      }
      const nextWarmPrefix = turn.prefixTokens + turn.newInputTokens + turn.actualOutputTokens;
      if (cacheMode === '5m') {
        sess.warm = {
          accountId,
          warmPrefixTokens: nextWarmPrefix,
          expiresAtMs: attemptNowMs + poolConfig.cacheTtlMs['5m'],
        };
      } else if (cacheMode === '1h') {
        sess.warm = {
          accountId,
          warmPrefixTokens: nextWarmPrefix,
          expiresAtMs: attemptNowMs + poolConfig.cacheTtlMs['1h'],
        };
      }
      // If cacheMode === 'none': warm is unchanged on same account (already cleared if switched or expired)

      if (sess.prevTurnAtMs !== null) {
        const gapMs = Math.max(0, attemptNowMs - sess.prevTurnAtMs);
        sess.recentGapMsList.push(gapMs);
        if (sess.recentGapMsList.length > 8) sess.recentGapMsList.shift();
      }
      sess.prevAccountId = accountId;
      sess.prevTurnAtMs = attemptNowMs;
      sess.prevCacheMode = cacheMode;
      sess.turnsSoFar += 1;

      totalCostUsd += billing.billedUsd;
      totalPrefixTokens += turn.prefixTokens;
      totalCachedReadTokens += billing.cachedReadTokens;
      totalHandoffTokens += handoffTokens;
      cacheModeCounts[cacheMode] += 1;

      acc.stats.turns += 1;
      acc.stats.billedUsd += billing.billedUsd;
      acc.stats.quotaUnits += billing.quotaUnitsCharged;
      acc.stats.cachedReadTokens += billing.cachedReadTokens;
      acc.stats.uncachedInputTokens += billing.uncachedInputTokens;
      acc.stats.handoffTokens += handoffTokens;
      acc.stats.outputTokens += turn.actualOutputTokens;
      acc.stats.cacheModes[cacheMode] += 1;

      const tierBucket = byTier[turn.minTier];
      if (tierBucket) {
        tierBucket.turns += 1;
        tierBucket.billedUsd += billing.billedUsd;
        tierBucket.byAccount[accountId] = (tierBucket.byAccount[accountId] ?? 0) + 1;
      }

      const okOutcome = {
        nowMs: attemptNowMs,
        sessionId: turn.sessionId,
        accountId,
        cacheMode,
        ok: true,
        errorCode: null,
        billedUsd: billing.billedUsd,
        quotaUnitsCharged: billing.quotaUnitsCharged,
        cachedReadTokens: billing.cachedReadTokens,
        actualOutputTokens: turn.actualOutputTokens,
        latencyMs: stallDelayMs + turn.serviceDurationMs,
      };
      if (freezeCtx) deepFreeze(okOutcome);
      router.onTurnResult(okOutcome);
      break;
    }

    if (!served) {
      droppedTurns += 1;
    }
    stallDelays.push(stallDelayMs);
  }

  // Final sync at end of simulation horizon to count any final-window reset
  if (workload.endMs) {
    syncAccounts(workload.endMs);
  }

  stallDelays.sort((a, b) => a - b);
  const runtimeMs = performance.now() - tStart;

  const byAccount = {};
  for (const acc of accounts) {
    byAccount[acc.id] = {
      ...acc.stats,
      billedUsd: Number(acc.stats.billedUsd.toFixed(4)),
      quotaUnits: Math.round(acc.stats.quotaUnits),
      cacheModes: { ...acc.stats.cacheModes },
    };
  }
  for (const t of [1, 2, 3]) {
    byTier[t].billedUsd = Number(byTier[t].billedUsd.toFixed(4));
  }

  return {
    totalCostUsd: Number(totalCostUsd.toFixed(4)),
    totalTurns: turns.length,
    servedTurns,
    droppedTurns,
    tierViolations,
    invalidDecisions,
    totalAttempts,
    failedAttempts,
    failedAttemptRate: totalAttempts > 0 ? failedAttempts / totalAttempts : 0,
    p50StallMs: percentile(stallDelays, 0.50),
    p95StallMs: percentile(stallDelays, 0.95),
    p99StallMs: percentile(stallDelays, 0.99),
    maxStallMs: stallDelays.length > 0 ? stallDelays[stallDelays.length - 1] : 0,
    runtimeMs: Number(runtimeMs.toFixed(2)),
    byAccount,
    byTier,
    expiredQuotaUnits: Object.fromEntries(
      Object.entries(expiredQuotaUnits).map(([k, v]) => [k, Math.round(v)]),
    ),
    cacheStats: {
      totalPrefixTokens,
      totalCachedReadTokens,
      cacheHitRate: totalPrefixTokens > 0 ? totalCachedReadTokens / totalPrefixTokens : 0,
      handoffTokens: totalHandoffTokens,
      byMode: { ...cacheModeCounts },
    },
  };
}
