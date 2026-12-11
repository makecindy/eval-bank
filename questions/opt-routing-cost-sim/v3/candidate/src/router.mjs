/**
 * Baseline Cost Router (mirrors Cindy's current pickAutoCandidate heuristics).
 *
 * Strategy:
 * - Static tier priority: primary subscriptions (`sub-a` -> `sub-b`) not 5h-tight
 *   -> `secondary-org` not 5h-tight
 *   -> primary subscriptions 5h-tight
 *   -> `secondary-org` 5h-tight
 *   -> cheapest PAYG meeting `minTier`.
 * - Binary 85% 5h tight cutoff (unless 5h resets within 60 minutes).
 * - Fixed >= 2.0x 7d expiring urgency priority within primary pool.
 * - Always uses `cacheMode: '5m'`.
 */

const FIVE_HOUR_TIGHT_FRAC = 0.85;
const FIVE_HOUR_RESET_SOON_MS = 60 * 60_000;
const SEVEN_DAYS_MS = 7 * 24 * 3_600_000;
const EXPIRING_URGENCY_THRESHOLD = 2.0;

function estimateUnits(acc, turn, cacheMode, poolConfig) {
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
  return effInput + 3.0 * turn.estOutputTokens;
}

function isFiveHourTight(acc, nowMs) {
  if (acc.fiveHourLimit === null || acc.fiveHourLimit <= 0) return false;
  const usedFrac = acc.fiveHourUsed / acc.fiveHourLimit;
  if (usedFrac < FIVE_HOUR_TIGHT_FRAC) return false;
  if (acc.fiveHourResetAtMs !== null && acc.fiveHourResetAtMs - nowMs <= FIVE_HOUR_RESET_SOON_MS) {
    return false;
  }
  return true;
}

function sevenDayUrgency(acc, nowMs) {
  if (acc.sevenDayLimit === null || acc.sevenDayLimit <= 0 || acc.sevenDayResetAtMs === null) {
    return null;
  }
  const timeLeftMs = acc.sevenDayResetAtMs - nowMs;
  if (timeLeftMs <= 0) return null;
  const timeLeftFrac = Math.min(1, timeLeftMs / SEVEN_DAYS_MS);
  const remFrac = Math.max(0, 1 - acc.sevenDayUsed / acc.sevenDayLimit);
  return remFrac / Math.max(1e-4, timeLeftFrac);
}

export function createCostRouter(poolConfig) {
  const paygOrder = new Map(poolConfig.accounts.map((a, idx) => [a.id, idx]));
  let lastPrimaryId = null;

  function hasQuotaRoom(acc, estUnits) {
    // Small safety margin for +/-12% output token estimation variance
    const needed = estUnits * 1.08;
    if (acc.fiveHourLimit !== null && acc.fiveHourUsed + needed > acc.fiveHourLimit) {
      return false;
    }
    if (acc.sevenDayLimit !== null && acc.sevenDayUsed + needed > acc.sevenDayLimit) {
      return false;
    }
    return true;
  }

  function selectRoute(ctx) {
    const { nowMs, excludedAccountIds, turn, accounts } = ctx;
    const excluded = new Set(excludedAccountIds);
    const cacheMode = '5m';

    const eligible = accounts.filter((acc) => {
      if (excluded.has(acc.id)) return false;
      if (acc.capabilityTier < turn.minTier) return false;
      if (acc.cooldownUntilMs !== null && nowMs < acc.cooldownUntilMs) return false;
      if (acc.inFlight >= acc.maxInFlight) return false;
      const est = estimateUnits(acc, turn, cacheMode, poolConfig);
      return hasQuotaRoom(acc, est);
    });

    if (eligible.length === 0) {
      // Emergency fallback: pick cheapest non-excluded PAYG meeting minTier (unlimited quota)
      const emergency = accounts
        .filter((a) => !excluded.has(a.id) && a.capabilityTier >= turn.minTier)
        .sort((a, b) => a.pricing.inputPerMTok - b.pricing.inputPerMTok || (paygOrder.get(a.id) - paygOrder.get(b.id)));
      return { accountId: emergency[0].id, cacheMode };
    }

    const primaries = eligible.filter((a) => a.kind === 'subscription');
    const secondaries = eligible.filter((a) => a.kind === 'secondary');
    const paygs = eligible.filter((a) => a.kind === 'payg');

    const pickPrimary = (list) => {
      const expiring = list
        .map((acc) => ({ acc, urgency: sevenDayUrgency(acc, nowMs) ?? 0 }))
        .filter((x) => x.urgency >= EXPIRING_URGENCY_THRESHOLD)
        .sort((a, b) => b.urgency - a.urgency || a.acc.inFlight - b.acc.inFlight || (paygOrder.get(a.acc.id) - paygOrder.get(b.acc.id)));
      if (expiring.length > 0) return expiring[0].acc;
      // Mirrors Cindy pickWithinTier: quotaScore - AUTO_RUNNING_PENALTY * running + soft round-robin
      const scored = list.map((acc) => {
        const u = sevenDayUrgency(acc, nowMs) ?? 0.78;
        const quotaScore = u <= 1.0 ? Math.max(0.05, u) : 1.0 + Math.min(1.0, u - 1.0) * 0.12;
        const score = quotaScore - acc.inFlight * 0.30;
        return { acc, score };
      });
      scored.sort((a, b) => b.score - a.score || (paygOrder.get(a.acc.id) - paygOrder.get(b.acc.id)));
      // Soft rotation band (like Cindy AUTO_SOFT_ROTATE_GAP = 0.06) across equal-load primaries
      const leader = scored[0];
      const band = scored.filter((x) => leader.score - x.score <= 0.08 && x.acc.inFlight <= leader.acc.inFlight);
      if (band.length > 1 && lastPrimaryId) {
        const idx = band.findIndex((x) => x.acc.id === lastPrimaryId);
        if (idx >= 0) return band[(idx + 1) % band.length].acc;
      }
      return leader.acc;
    };

    const primaryRoomy = primaries.filter((a) => !isFiveHourTight(a, nowMs));
    if (primaryRoomy.length > 0) {
      return { accountId: pickPrimary(primaryRoomy).id, cacheMode };
    }

    const secondaryRoomy = secondaries.filter((a) => !isFiveHourTight(a, nowMs));
    if (secondaryRoomy.length > 0) {
      return { accountId: secondaryRoomy[0].id, cacheMode };
    }

    if (primaries.length > 0) {
      return { accountId: pickPrimary(primaries).id, cacheMode };
    }

    if (secondaries.length > 0) {
      return { accountId: secondaries[0].id, cacheMode };
    }

    const cheapestPayg = [...paygs].sort(
      (a, b) => a.pricing.inputPerMTok - b.pricing.inputPerMTok || (paygOrder.get(a.id) - paygOrder.get(b.id)),
    )[0];
    return { accountId: cheapestPayg.id, cacheMode };
  }

  function onTurnResult(outcome) {
    if (outcome.ok && (outcome.accountId === 'sub-a' || outcome.accountId === 'sub-b')) {
      lastPrimaryId = outcome.accountId;
    }
  }

  return { selectRoute, onTurnResult };
}
