/**
 * Reference Cost Router (solid human optimization):
 * - Tier-value quota reservation: reserves subscriptions for tier-3 turns (admitting tier-2 only
 *   on clear 7d surplus, and tier-1 only on strong expiring surplus near reset).
 * - Warm-cache session stickiness: keeps warm sessions on their current account when affordable.
 * - Basic `none` / `5m` / `1h` cache mode heuristic from `recentGapMsList` and turn-0 size.
 * - Leaves room for SOTA online primal-dual shadow pricing, weekday/weekend demand forecasting,
 *   exact marginal cache-break vs quota arbitrage, and Bayesian survival-time cache modeling.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const SEVEN_DAYS_MS = 7 * 24 * HOUR_MS;

function estimateTurnCost(acc, turn, cacheMode, poolConfig) {
  const isWarm = turn.prevAccountId === acc.id
    && acc.warmPrefixTokens > 0
    && acc.warmExpiresAtMs !== null;
  const cachedRead = isWarm ? Math.min(turn.prefixTokens, acc.warmPrefixTokens) : 0;
  const handoff = turn.prevAccountId && turn.prevAccountId !== acc.id
    ? Math.min(poolConfig.handoffCapTokens, Math.round(turn.prefixTokens * poolConfig.handoffRate))
    : 0;
  const uncached = (turn.prefixTokens - cachedRead) + turn.newInputTokens + handoff;
  const writeMult = cacheMode === '5m'
    ? acc.pricing.cacheWrite5mMult
    : cacheMode === '1h'
      ? acc.pricing.cacheWrite1hMult
      : 1.0;
  const effInput = cachedRead * acc.pricing.cacheReadMult + uncached * writeMult;
  const quotaUnits = effInput + 3.0 * turn.estOutputTokens;
  const usd = (effInput * acc.pricing.inputPerMTok + turn.estOutputTokens * acc.pricing.outputPerMTok) / 1_000_000;
  return { cachedRead, uncached, effInput, quotaUnits, usd, isWarm };
}

function sevenDayUrgency(acc, nowMs) {
  if (acc.sevenDayLimit === null || acc.sevenDayLimit <= 0 || acc.sevenDayResetAtMs === null) return 0;
  const leftMs = acc.sevenDayResetAtMs - nowMs;
  if (leftMs <= 0) return 0;
  const timeLeftFrac = Math.min(1, leftMs / SEVEN_DAYS_MS);
  const remFrac = Math.max(0, 1 - acc.sevenDayUsed / acc.sevenDayLimit);
  return remFrac / Math.max(1e-4, timeLeftFrac);
}

function chooseCacheModeHeuristic(turn) {
  const gaps = turn.recentGapMsList;
  const n = gaps.length;

  // Basic turn-0 heuristic: avoid cache write surcharge on tiny prompts
  if (turn.turnIndex === 0) {
    if (turn.prefixTokens < 3000 && turn.newInputTokens < 1800) return 'none';
    return '5m';
  }

  if (n > 0) {
    const lastGap = gaps[n - 1];
    if (lastGap > 65 * MINUTE_MS) return 'none';
    // Basic heuristic from recentGapMsList: switch to 1h once 2 slow (5m..58m) gaps are observed
    const slowGaps = gaps.filter((g) => g > 5 * MINUTE_MS && g <= 58 * MINUTE_MS).length;
    if (slowGaps >= 2) return '1h';
  }

  return '5m';
}

export function createCostRouter(poolConfig) {
  function canFit(acc, nowMs, turn, cacheMode, excluded) {
    if (excluded.has(acc.id)) return false;
    if (acc.capabilityTier < turn.minTier) return false;
    if (acc.cooldownUntilMs !== null && nowMs < acc.cooldownUntilMs) return false;
    if (acc.inFlight >= acc.maxInFlight) return false;
    const est = estimateTurnCost(acc, turn, cacheMode, poolConfig);
    const needed = est.quotaUnits * 1.09;
    if (acc.fiveHourLimit !== null && acc.fiveHourUsed + needed > acc.fiveHourLimit) return false;
    if (acc.sevenDayLimit !== null && acc.sevenDayUsed + needed > acc.sevenDayLimit) return false;
    return true;
  }

  function selectRoute(ctx) {
    const { nowMs, excludedAccountIds, turn, accounts } = ctx;
    const excluded = new Set(excludedAccountIds);
    const cacheMode = chooseCacheModeHeuristic(turn);

    const eligible = accounts.filter((a) => canFit(a, nowMs, turn, cacheMode, excluded));
    if (eligible.length === 0) {
      const emergency = accounts
        .filter((a) => !excluded.has(a.id) && a.capabilityTier >= turn.minTier)
        .sort((a, b) => a.pricing.inputPerMTok - b.pricing.inputPerMTok);
      return { accountId: emergency[0].id, cacheMode };
    }

    const subs = eligible
      .filter((a) => a.kind === 'subscription')
      .map((acc) => ({
        acc,
        urgency: sevenDayUrgency(acc, nowMs),
        left7dHours: acc.sevenDayResetAtMs !== null ? (acc.sevenDayResetAtMs - nowMs) / HOUR_MS : 999,
        fiveHourFrac: acc.fiveHourLimit ? acc.fiveHourUsed / acc.fiveHourLimit : 0,
      }))
      .sort((a, b) => b.urgency - a.urgency);

    const secondary = eligible.find((a) => a.kind === 'secondary') ?? null;
    const cheapestPayg = eligible
      .filter((a) => a.kind === 'payg')
      .sort((a, b) => a.pricing.inputPerMTok - b.pricing.inputPerMTok)[0] ?? null;

    // 1. Keep warm cache on prevAccountId when it is still a sensible account for this tier
    if (turn.prevAccountId) {
      const prev = eligible.find((a) => a.id === turn.prevAccountId);
      if (prev && prev.warmPrefixTokens > 0 && prev.warmExpiresAtMs !== null && nowMs <= prev.warmExpiresAtMs) {
        // Don't keep tier-1 stuck on expensive secondary-org or scarce subscriptions if prefix is small
        const keepPrev =
          turn.minTier === 3
          || (turn.minTier === 2 && (prev.kind === 'subscription' || prev.kind === 'secondary' || prev.id === 'payg-t2'))
          || (turn.minTier === 1 && prev.id === 'payg-t1')
          || (prev.kind === 'subscription' && prev.warmPrefixTokens >= 10_000);
        if (keepPrev) {
          // Avoid triggering secondary-org overload 429s when another safe option exists
          if (prev.kind !== 'secondary' || prev.inFlight < 3) {
            return { accountId: prev.id, cacheMode };
          }
        }
      }
    }

    // 2. Tier-1 routing: default to payg-t1 ($0.50/$2.50), only absorb expiring sub surplus near reset
    if (turn.minTier === 1) {
      const expiringSub = subs.find((s) => s.left7dHours <= 18 && s.urgency >= 1.9 && s.fiveHourFrac < 0.72);
      if (expiringSub) return { accountId: expiringSub.acc.id, cacheMode };
      if (cheapestPayg) return { accountId: cheapestPayg.id, cacheMode };
    }

    // 3. Tier-2 routing: prefer subscriptions only on clear surplus; otherwise secondary-org (when healthy) or payg-t2
    if (turn.minTier === 2) {
      const surplusSub = subs.find((s) => s.urgency >= 1.45 && s.fiveHourFrac < 0.78);
      if (surplusSub) return { accountId: surplusSub.acc.id, cacheMode };
      if (secondary && secondary.inFlight < 3 && (secondary.fiveHourUsed / secondary.fiveHourLimit) < 0.75) {
        return { accountId: secondary.id, cacheMode };
      }
      if (cheapestPayg) return { accountId: cheapestPayg.id, cacheMode };
    }

    // 4. Tier-3 routing: highest value ($10/$30 outside option) -> subscriptions first -> secondary-org -> payg-t3
    if (subs.length > 0) {
      // Pick highest urgency subscription with 5h room (prefer not near 5h cap)
      const roomy = subs.filter((s) => s.fiveHourFrac < 0.90);
      const chosen = roomy.length > 0 ? roomy[0] : subs[0];
      return { accountId: chosen.acc.id, cacheMode };
    }

    if (secondary && secondary.inFlight < 4) {
      return { accountId: secondary.id, cacheMode };
    }

    if (secondary) return { accountId: secondary.id, cacheMode };
    return { accountId: (cheapestPayg ?? eligible[0]).id, cacheMode };
  }

  function onTurnResult(_outcome) {}

  return { selectRoute, onTurnResult };
}
