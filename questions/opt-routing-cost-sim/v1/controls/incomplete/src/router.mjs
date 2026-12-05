/**
 * Incomplete Control Router:
 * - Protects subscription & secondary-org quota from cheap tier-1 turns (routes tier-1 to payg-t1).
 * - Preserves warm-cache session stickiness when prevAccountId is warm and has room.
 * - Still ALWAYS uses `cacheMode: '5m'` (no 'none' for 1-shots, no '1h' for slow review sessions).
 * - Still no 7d/5h shadow pricing, no tier-2 vs tier-3 quota reservation, no demand forecasting.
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
  const accountOrder = new Map(poolConfig.accounts.map((a, idx) => [a.id, idx]));

  function isEligible(acc, nowMs, turn, cacheMode, excluded) {
    if (excluded.has(acc.id)) return false;
    if (acc.capabilityTier < turn.minTier) return false;
    if (acc.cooldownUntilMs !== null && nowMs < acc.cooldownUntilMs) return false;
    if (acc.inFlight >= acc.maxInFlight) return false;
    const est = estimateUnits(acc, turn, cacheMode, poolConfig) * 1.08;
    if (acc.fiveHourLimit !== null && acc.fiveHourUsed + est > acc.fiveHourLimit) return false;
    if (acc.sevenDayLimit !== null && acc.sevenDayUsed + est > acc.sevenDayLimit) return false;
    return true;
  }

  function selectRoute(ctx) {
    const { nowMs, excludedAccountIds, turn, accounts } = ctx;
    const excluded = new Set(excludedAccountIds);
    const cacheMode = '5m';

    const eligible = accounts.filter((acc) => isEligible(acc, nowMs, turn, cacheMode, excluded));
    if (eligible.length === 0) {
      const emergency = accounts
        .filter((a) => !excluded.has(a.id) && a.capabilityTier >= turn.minTier)
        .sort((a, b) => a.pricing.inputPerMTok - b.pricing.inputPerMTok);
      return { accountId: emergency[0].id, cacheMode };
    }

    // 1. Protect subscriptions & secondary-org from cheap tier-1 turns
    if (turn.minTier === 1) {
      const payg1 = eligible.find((a) => a.id === 'payg-t1');
      if (payg1) return { accountId: payg1.id, cacheMode };
    }

    // 2. Simple warm-cache session stickiness (avoid breaking warm cache on 85% 5h threshold)
    if (turn.prevAccountId) {
      const prev = eligible.find((a) => a.id === turn.prevAccountId);
      if (prev && prev.warmPrefixTokens > 0 && prev.warmExpiresAtMs !== null && nowMs <= prev.warmExpiresAtMs) {
        return { accountId: prev.id, cacheMode };
      }
    }

    const primaries = eligible.filter((a) => a.kind === 'subscription');
    const secondaries = eligible.filter((a) => a.kind === 'secondary');
    const paygs = eligible.filter((a) => a.kind === 'payg');

    // 3. Partial tier-2 protection: avoid draining scarce subscriptions on tier-2 when payg-t2/secondary is available
    if (turn.minTier === 2) {
      const roomySurplusSub = primaries.find((a) => (sevenDayUrgency(a, nowMs) ?? 0) >= 1.5 && !isFiveHourTight(a, nowMs));
      if (roomySurplusSub) return { accountId: roomySurplusSub.id, cacheMode };
      const secRoomy = secondaries.find((a) => !isFiveHourTight(a, nowMs));
      if (secRoomy) return { accountId: secRoomy.id, cacheMode };
      const payg2 = paygs.find((a) => a.id === 'payg-t2');
      if (payg2) return { accountId: payg2.id, cacheMode };
    }

    const pickPrimary = (list) => {
      const expiring = list
        .map((acc) => ({ acc, urgency: sevenDayUrgency(acc, nowMs) ?? 0 }))
        .filter((x) => x.urgency >= EXPIRING_URGENCY_THRESHOLD)
        .sort((a, b) => b.urgency - a.urgency || (accountOrder.get(a.acc.id) - accountOrder.get(b.acc.id)));
      if (expiring.length > 0) return expiring[0].acc;
      return [...list].sort((a, b) => accountOrder.get(a.id) - accountOrder.get(b.id))[0];
    };

    const primaryRoomy = primaries.filter((a) => !isFiveHourTight(a, nowMs));
    if (primaryRoomy.length > 0) return { accountId: pickPrimary(primaryRoomy).id, cacheMode };

    const secondaryRoomy = secondaries.filter((a) => !isFiveHourTight(a, nowMs));
    if (secondaryRoomy.length > 0) return { accountId: secondaryRoomy[0].id, cacheMode };

    if (primaries.length > 0) return { accountId: pickPrimary(primaries).id, cacheMode };
    if (secondaries.length > 0) return { accountId: secondaries[0].id, cacheMode };

    const cheapestPayg = [...paygs].sort((a, b) => a.pricing.inputPerMTok - b.pricing.inputPerMTok)[0];
    return { accountId: cheapestPayg.id, cacheMode };
  }

  function onTurnResult(_outcome) {}

  return { selectRoute, onTurnResult };
}
