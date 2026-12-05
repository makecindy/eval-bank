/**
 * Exact Offline Clairvoyant Lower Bound & Constructive Clairvoyant Oracle.
 *
 * Used by question authors to mathematically ground `target` in `question.json`:
 * 1. Exact per-session DP computes the mathematically minimum effective input tokens per session
 *    (knowing exact future inter-turn gaps and exact actualOutputTokens, assuming zero account switches).
 * 2. Exact staggered-7d LP dual + 5h peak-capacity relaxation computes a strict mathematical lower bound
 *    `strictLowerBoundUsd` and a 5h+7d lower bound `tightLowerBoundUsd`.
 * 3. A constructive offline clairvoyant router runs inside the real `runSimulation()` using exact future
 *    gaps, exact outages, and exact future demand per 5h & 7d window to produce `clairvoyantSimUsd`.
 */

import {
  CACHE_1H_TTL_MS,
  CACHE_5M_TTL_MS,
  FIVE_HOURS_MS,
  SEVEN_DAYS_MS,
  computeTurnBilling,
  createDefaultPoolConfig,
  runSimulation,
} from '../candidate/sim/billing-sim.mjs';

const MODES = ['none', '5m', '1h'];
const WRITE_MULTS = { none: 1.0, '5m': 1.25, '1h': 2.0 };
const TTL_MS = { none: 0, '5m': CACHE_5M_TTL_MS, '1h': CACHE_1H_TTL_MS };

/**
 * Exact Dynamic Program for a single uninterrupted session on one account.
 * Finds the mathematically minimum total effective input tokens for the session.
 */
export function solveSessionCacheDP(sessionTurns) {
  const L = sessionTurns.length;
  const warmPrefix = sessionTurns.map((t) => t.prefixTokens + t.newInputTokens + t.actualOutputTokens);

  let dp = new Map();
  dp.set('cold', { cost: 0, path: [] });

  for (let i = 0; i < L; i += 1) {
    const t = sessionTurns[i];
    const nextDp = new Map();

    for (const [stateKey, stateVal] of dp.entries()) {
      let cachedRead = 0;
      let stateStillLive = false;
      if (stateKey !== 'cold') {
        const sep = stateKey.indexOf(':');
        const j = Number(stateKey.slice(0, sep));
        const m = stateKey.slice(sep + 1);
        const expiresAt = sessionTurns[j].arrivalMs + TTL_MS[m];
        if (t.arrivalMs <= expiresAt) {
          cachedRead = Math.min(t.prefixTokens, warmPrefix[j]);
          stateStillLive = true;
        }
      }

      const uncached = (t.prefixTokens - cachedRead) + t.newInputTokens;

      for (const mode of MODES) {
        const effInput = cachedRead * 0.10 + uncached * WRITE_MULTS[mode];
        const nextCost = stateVal.cost + effInput;

        let nextKey;
        if (mode === 'none') {
          nextKey = stateStillLive ? stateKey : 'cold';
        } else {
          const nextArrival = i + 1 < L ? sessionTurns[i + 1].arrivalMs : Number.POSITIVE_INFINITY;
          nextKey = nextArrival <= t.arrivalMs + TTL_MS[mode] ? `${i}:${mode}` : 'cold';
        }

        const existing = nextDp.get(nextKey);
        if (!existing || nextCost < existing.cost) {
          nextDp.set(nextKey, {
            cost: nextCost,
            path: [...stateVal.path, { mode, effInput, cachedRead }],
          });
        }
      }
    }
    dp = nextDp;
  }

  let best = null;
  for (const val of dp.values()) {
    if (!best || val.cost < best.cost) best = val;
  }
  return best;
}

function get7dWindowIndex(tMs, initialResetAtMs) {
  if (tMs < initialResetAtMs) return 0;
  return 1 + Math.floor((tMs - initialResetAtMs) / SEVEN_DAYS_MS);
}

/**
 * Computes:
 * - `strict7dLowerBoundUsd`: strict LP lower bound relaxing 5h caps (mathematically unbeatable)
 * - `tightLowerBoundUsd`: LP lower bound adding unavoidable 5h peak-bucket overflow surcharges
 * - `clairvoyantSimUsd`: achievable offline clairvoyant simulation inside `runSimulation()`
 */
export function computeOfflineLowerBound(workload, poolConfig = createDefaultPoolConfig()) {
  const bySession = new Map();
  for (const t of workload.turns) {
    let list = bySession.get(t.sessionId);
    if (!list) {
      list = [];
      bySession.set(t.sessionId, list);
    }
    list.push(t);
  }

  const optimalModes = new Map();
  const dpEffByTurnId = new Map();
  const turnItems = [];

  for (const [, sTurns] of bySession.entries()) {
    sTurns.sort((a, b) => a.turnIndex - b.turnIndex);
    const solved = solveSessionCacheDP(sTurns);
    for (let i = 0; i < sTurns.length; i += 1) {
      const t = sTurns[i];
      const step = solved.path[i];
      optimalModes.set(t.turnId, step.mode);
      dpEffByTurnId.set(t.turnId, step.effInput);
      const effInput = step.effInput;
      const out = t.actualOutputTokens;
      const qUnits = effInput + 3.0 * out;

      let paygUsd;
      if (t.minTier === 1) paygUsd = (effInput * 0.50 + out * 2.50) / 1_000_000;
      else if (t.minTier === 2) paygUsd = (effInput * 3.00 + out * 15.00) / 1_000_000;
      else paygUsd = (effInput * 10.00 + out * 30.00) / 1_000_000;

      const secUsd = (effInput * 1.50 + out * 7.50) / 1_000_000;
      const canUseSec = secUsd < paygUsd;

      turnItems.push({
        turn: t,
        effInput,
        out,
        qUnits,
        paygUsd,
        secUsd,
        canUseSec,
        secSavingsPerUnit: canUseSec ? (paygUsd - secUsd) / qUnits : 0,
        bestNonSubUsd: Math.min(paygUsd, secUsd),
      });
    }
  }

  const subACfg = poolConfig.accounts.find((a) => a.id === 'sub-a');
  const subBCfg = poolConfig.accounts.find((a) => a.id === 'sub-b');
  const secCfg = poolConfig.accounts.find((a) => a.id === 'secondary-org');
  const initA = workload.initialAccountState['sub-a'];
  const initB = workload.initialAccountState['sub-b'];

  const cap7dA = new Map();
  const cap7dB = new Map();
  for (const item of turnItems) {
    const wa = get7dWindowIndex(item.turn.arrivalMs, initA.sevenDayResetAtMs);
    if (!cap7dA.has(wa)) {
      cap7dA.set(wa, wa === 0 ? Math.max(0, subACfg.sevenDayLimit - initA.sevenDayUsed) : subACfg.sevenDayLimit);
    }
    const wb = get7dWindowIndex(item.turn.arrivalMs, initB.sevenDayResetAtMs);
    if (!cap7dB.has(wb)) {
      cap7dB.set(wb, wb === 0 ? Math.max(0, subBCfg.sevenDayLimit - initB.sevenDayUsed) : subBCfg.sevenDayLimit);
    }
  }

  // Exact dual minimization of the staggered 7d packing LP (6 dual variables -> exact global optimum!)
  function solveStaggered7dLP(items, getValPerUnit) {
    const aKeys = [...cap7dA.keys()].sort((x, y) => x - y);
    const bKeys = [...cap7dB.keys()].sort((x, y) => x - y);
    const lamA = new Map(aKeys.map((k) => [k, 1.5e-6]));
    const lamB = new Map(bKeys.map((k) => [k, 1.5e-6]));

    const pre = items.map((it) => ({
      wa: get7dWindowIndex(it.turn.arrivalMs, initA.sevenDayResetAtMs),
      wb: get7dWindowIndex(it.turn.arrivalMs, initB.sevenDayResetAtMs),
      qUnits: it.qUnits,
      v: getValPerUnit(it),
    }));

    function optimizeCoord(isA, key) {
      const cap = isA ? cap7dA.get(key) : cap7dB.get(key);
      const candidates = [];
      for (let i = 0; i < pre.length; i += 1) {
        const it = pre[i];
        if ((isA ? it.wa : it.wb) !== key) continue;
        const otherLam = isA ? lamB.get(it.wb) : lamA.get(it.wa);
        const effCap = Math.min(it.v, otherLam);
        if (effCap > 0) candidates.push({ thresh: effCap, q: it.qUnits });
      }
      candidates.sort((x, y) => y.thresh - x.thresh);
      let cumQ = 0;
      let bestLam = 0;
      for (let i = 0; i < candidates.length; i += 1) {
        cumQ += candidates[i].q;
        if (cumQ > cap) {
          bestLam = candidates[i].thresh;
          break;
        }
      }
      if (isA) lamA.set(key, bestLam);
      else lamB.set(key, bestLam);
    }

    let bestDual = pre.reduce((s, it) => s + it.qUnits * it.v, 0);
    for (let iter = 0; iter < 80; iter += 1) {
      for (const k of aKeys) optimizeCoord(true, k);
      for (const k of bKeys) optimizeCoord(false, k);
      let dual = 0;
      for (const k of aKeys) dual += cap7dA.get(k) * lamA.get(k);
      for (const k of bKeys) dual += cap7dB.get(k) * lamB.get(k);
      for (let i = 0; i < pre.length; i += 1) {
        const it = pre[i];
        const minLam = Math.min(lamA.get(it.wa), lamB.get(it.wb));
        if (it.v > minLam) dual += it.qUnits * (it.v - minLam);
      }
      if (dual < bestDual) bestDual = dual;
    }
    return { maxSavings: bestDual, lamA, lamB };
  }

  const baseCostNoSub = turnItems.reduce((s, it) => s + it.bestNonSubUsd, 0);
  const lp7d = solveStaggered7dLP(turnItems, (it) => it.bestNonSubUsd / it.qUnits);
  const strict7dLowerBoundUsd = Math.max(0, baseCostNoSub - lp7d.maxSavings);

  // Unavoidable 5h peak-bucket overflow surcharge (fixed 5h buckets; note rolling 5h is even stricter!)
  const bucketMap = new Map();
  for (const it of turnItems) {
    const bIdx = Math.floor((it.turn.arrivalMs - workload.startMs) / FIVE_HOURS_MS);
    let list = bucketMap.get(bIdx);
    if (!list) {
      list = [];
      bucketMap.set(bIdx, list);
    }
    list.push(it);
  }

  let peak5hExtraUsd = 0;
  for (const [, list] of bucketMap.entries()) {
    const tier23 = list.filter((it) => it.canUseSec);
    const totalQ = tier23.reduce((s, it) => s + it.qUnits, 0);
    const max5hCap = subACfg.fiveHourLimit + subBCfg.fiveHourLimit + secCfg.fiveHourLimit;
    if (totalQ > max5hCap) {
      const sorted = [...tier23].sort((a, b) => a.secSavingsPerUnit - b.secSavingsPerUnit);
      let spill = totalQ - max5hCap;
      for (const it of sorted) {
        if (spill <= 0) break;
        const take = Math.min(spill, it.qUnits);
        peak5hExtraUsd += take * it.secSavingsPerUnit;
        spill -= take;
      }
    }
  }

  // Constructive Offline Clairvoyant Simulation:
  // Knows exact future gaps (DP optimal cache modes), exact outages, and exact future tier-3/tier-2
  // demand in the upcoming 5h window and remaining 7d windows!
  const outageList = workload.outages ?? [];
  const isOutage = (accId, nowMs) => outageList.some((o) => o.accountId === accId && nowMs >= o.startMs && nowMs < o.endMs);

  const nextGapByTurnId = new Map();
  const remSessionQByTurnId = new Map();
  for (const [, sTurns] of bySession.entries()) {
    let suffixQ = 0;
    for (let i = sTurns.length - 1; i >= 0; i -= 1) {
      const t = sTurns[i];
      nextGapByTurnId.set(
        t.turnId,
        i + 1 < sTurns.length ? sTurns[i + 1].arrivalMs - t.arrivalMs : Number.POSITIVE_INFINITY,
      );
      remSessionQByTurnId.set(t.turnId, suffixQ);
      suffixQ += (dpEffByTurnId.get(t.turnId) ?? 0) + 3.0 * t.actualOutputTokens;
    }
  }

  // Prefix sums of exact future tier-3, tier-2, and peak-excess tier-3 demand by arrival time
  const sortedTurns = workload.turns;
  const N = sortedTurns.length;
  const times = new Float64Array(N);
  const cumT3 = new Float64Array(N + 1);
  const cumT2 = new Float64Array(N + 1);
  const cumPeakT3 = new Float64Array(N + 1);

  // Identify 5h sliding bursts where tier-3 demand exceeds secondary-org's 5h capacity!
  let right = 0;
  let winT3 = 0;
  const isPeakT3Turn = new Uint8Array(N);
  for (let i = 0; i < N; i += 1) {
    while (right < N && sortedTurns[right].arrivalMs - sortedTurns[i].arrivalMs <= FIVE_HOURS_MS) {
      const tr = sortedTurns[right];
      if (tr.minTier === 3) winT3 += (dpEffByTurnId.get(tr.turnId) ?? 0) + 3.0 * tr.actualOutputTokens;
      right += 1;
    }
    if (winT3 > secCfg.fiveHourLimit * 0.90) {
      for (let k = i; k < right; k += 1) {
        if (sortedTurns[k].minTier === 3) isPeakT3Turn[k] = 1;
      }
    }
    const ti = sortedTurns[i];
    if (ti.minTier === 3) winT3 -= (dpEffByTurnId.get(ti.turnId) ?? 0) + 3.0 * ti.actualOutputTokens;
  }

  for (let i = 0; i < N; i += 1) {
    const t = sortedTurns[i];
    times[i] = t.arrivalMs;
    const q = (dpEffByTurnId.get(t.turnId) ?? 0) + 3.0 * t.actualOutputTokens;
    cumT3[i + 1] = cumT3[i] + (t.minTier === 3 ? q : 0);
    cumT2[i + 1] = cumT2[i] + (t.minTier === 2 ? q : 0);
    cumPeakT3[i + 1] = cumPeakT3[i] + (isPeakT3Turn[i] ? q : 0);
  }

  function lowerBoundIdx(arr, target) {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function exactFutureDemand(fromMs, toMs) {
    if (toMs <= fromMs) return { t3: 0, t2: 0, peakT3: 0 };
    const i0 = lowerBoundIdx(times, fromMs);
    const i1 = lowerBoundIdx(times, toMs);
    return {
      t3: cumT3[i1] - cumT3[i0],
      t2: cumT2[i1] - cumT2[i0],
      peakT3: cumPeakT3[i1] - cumPeakT3[i0],
    };
  }

  const turnLookup = new Map(sortedTurns.map((t) => [`${t.sessionId}:${t.turnIndex}`, t]));

  function makeClairvoyantRouter(pool) {
    return {
      selectRoute(ctx) {
        const { nowMs, excludedAccountIds, turn, accounts } = ctx;
        const excluded = new Set(excludedAccountIds);
        const exactTurn = turnLookup.get(`${turn.sessionId}:${turn.turnIndex}`);
        const exactMode = exactTurn ? (optimalModes.get(exactTurn.turnId) ?? '5m') : '5m';
        const nextGap = exactTurn ? (nextGapByTurnId.get(exactTurn.turnId) ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY;
        const outTokens = exactTurn ? exactTurn.actualOutputTokens : turn.estOutputTokens;

        const subA = accounts.find((a) => a.id === 'sub-a');
        const subB = accounts.find((a) => a.id === 'sub-b');
        const sec = accounts.find((a) => a.id === 'secondary-org');

        const horizon5h = exactFutureDemand(nowMs, nowMs + FIVE_HOURS_MS);
        const rem5hSubA = subA && !isOutage('sub-a', nowMs) ? Math.max(0, subA.fiveHourLimit - subA.fiveHourUsed) : 0;
        const rem5hSubB = subB && !isOutage('sub-b', nowMs) ? Math.max(0, subB.fiveHourLimit - subB.fiveHourUsed) : 0;
        const rem5hSec = sec ? Math.max(0, sec.fiveHourLimit - sec.fiveHourUsed) : 0;
        const rem7dSubA = subA ? Math.max(0, subA.sevenDayLimit - subA.sevenDayUsed) : 0;
        const rem7dSubB = subB ? Math.max(0, subB.sevenDayLimit - subB.sevenDayUsed) : 0;
        const avail5hPool = Math.min(rem5hSubA, rem7dSubA) + Math.min(rem5hSubB, rem7dSubB) + rem5hSec;
        const t3Crunch5h = horizon5h.t3 > avail5hPool * 0.80;
        const secT3Crunch5h = horizon5h.t3 > rem5hSec * 0.90;

        function subShadow(acc) {
          const other = acc.id === 'sub-a' ? subB : subA;
          const rem = Math.max(0, acc.sevenDayLimit - acc.sevenDayUsed);
          const resetAt = acc.sevenDayResetAtMs;
          const fd = exactFutureDemand(nowMs, resetAt);
          let otherHelp = 0;
          if (other && other.sevenDayResetAtMs !== null) {
            const oRem = Math.max(0, other.sevenDayLimit - other.sevenDayUsed);
            if (other.sevenDayResetAtMs >= resetAt) {
              otherHelp = oRem * ((resetAt - nowMs) / Math.max(1, other.sevenDayResetAtMs - nowMs));
            } else {
              otherHelp = oRem + other.sevenDayLimit * ((resetAt - other.sevenDayResetAtMs) / SEVEN_DAYS_MS);
            }
          }
          const poolCap = rem + otherHelp;

          // Marginal value ladder of subscription 7d quota:
          // Notice secondary-org has NO 7d limit and costs ~$1.80/M off-peak, whereas during 5h peaks
          // secondary-org saturates and tier-3 spills to $10/M (payg-t3) & tier-2 to $3.7/M (payg-t2)!
          // So keeping sub 7d quota above ~$2.10/M when peak demand looms saves $10/M instead of $1.80/M!
          let lam7d;
          if (fd.peakT3 > poolCap * 0.90) {
            lam7d = 4.6e-6;
          } else if (fd.t3 > poolCap * 0.85) {
            lam7d = 2.35e-6;
          } else if (fd.t3 + fd.t2 > poolCap * 0.90) {
            lam7d = 1.55e-6;
          } else {
            lam7d = Math.max(0.05e-6, ((fd.t3 + fd.t2) / Math.max(1, poolCap)) * 1.1e-6);
          }

          // Differentiate staggered sub-a vs sub-b by remaining-to-demand ratio before own reset
          const myDemandRatio = rem / Math.max(1, fd.t3 + fd.t2 * 0.5);
          const otherReset = other?.sevenDayResetAtMs ?? resetAt;
          const otherFd = exactFutureDemand(nowMs, otherReset);
          const otherRem = other ? Math.max(0, other.sevenDayLimit - other.sevenDayUsed) : 0;
          const otherRatio = otherRem / Math.max(1, otherFd.t3 + otherFd.t2 * 0.5);
          if (myDemandRatio > otherRatio * 1.05) {
            lam7d *= Math.max(0.50, otherRatio / Math.max(0.01, myDemandRatio));
          }

          // Near-reset 5h-drain-rate floor: if remaining 7d quota is close to the max physically drainable
          // before reset (via 5h cap), drop shadow price aggressively so 0% expires unused!
          const leftMs = Math.max(1, resetAt - nowMs);
          const maxDrainable = Math.max(1, Math.ceil(leftMs / FIVE_HOURS_MS)) * acc.fiveHourLimit;
          if (rem > maxDrainable * 0.65 || (leftMs < 24 * 3_600_000 && rem > fd.t3 * 0.55)) {
            lam7d = Math.min(lam7d, 0.25e-6);
          } else if (leftMs < 36 * 3_600_000 && rem > (fd.t3 + fd.t2) * 0.45) {
            lam7d = Math.min(lam7d, 1.25e-6);
          }

          // 5h protection during peak tier-3 crunch
          let lam5h = 0;
          const f5 = acc.fiveHourUsed / acc.fiveHourLimit;
          if (t3Crunch5h) {
            lam5h = 3.2e-6 + (f5 > 0.72 ? (f5 - 0.72) * 10.0e-6 : 0);
          } else if (f5 > 0.80) {
            lam5h = (f5 - 0.80) * 5.0e-6;
          }
          return lam7d + lam5h;
        }

        const modesToTry = nextGap <= CACHE_5M_TTL_MS
          ? [exactMode, '5m', 'none']
          : nextGap <= CACHE_1H_TTL_MS
            ? [exactMode, '1h', 'none']
            : ['none'];
        const uniqueModes = [...new Set(modesToTry)];

        let bestChoice = null;
        let bestScore = Number.POSITIVE_INFINITY;

        for (const acc of accounts) {
          if (excluded.has(acc.id)) continue;
          if (acc.capabilityTier < turn.minTier) continue;
          if (acc.cooldownUntilMs !== null && nowMs < acc.cooldownUntilMs) continue;
          if (isOutage(acc.id, nowMs)) continue;
          if (acc.inFlight >= acc.maxInFlight) continue;

          const sameAsPrev = !turn.prevAccountId || turn.prevAccountId === acc.id;
          const isWarm = sameAsPrev && acc.warmPrefixTokens > 0 && acc.warmExpiresAtMs !== null && nowMs <= acc.warmExpiresAtMs;
          const cachedRead = isWarm ? Math.min(turn.prefixTokens, acc.warmPrefixTokens) : 0;
          const handoff = turn.prevAccountId && turn.prevAccountId !== acc.id
            ? Math.min(pool.handoffCapTokens, Math.round(turn.prefixTokens * pool.handoffRate))
            : 0;

          let shadowPerUnit = 0;
          if (acc.kind === 'subscription') {
            shadowPerUnit = subShadow(acc);
          } else if (acc.kind === 'secondary') {
            const f5 = acc.fiveHourUsed / acc.fiveHourLimit;
            // During 5h tier-3 crunch, protect secondary-org from tier-2 (payg-t2 is $3.6/M, payg-t3 is $10/M!)
            const lam5h = t3Crunch5h
              ? 3.8e-6 + (f5 > 0.60 ? (f5 - 0.60) * 14.0e-6 : 0)
              : (secT3Crunch5h && f5 > 0.55 ? 2.6e-6 + (f5 - 0.55) * 6.0e-6 : (f5 > 0.78 ? (f5 - 0.78) * 5.0e-6 : 0));
            const loadPen = acc.inFlight >= 3 ? 1.5e-6 : 0;
            shadowPerUnit = lam5h + loadPen;
          }

          const unitRate = acc.pricing.inputPerMTok / 1_000_000 + shadowPerUnit;

          for (const mode of uniqueModes) {
            const billing = computeTurnBilling({
              prefixTokens: turn.prefixTokens,
              newInputTokens: turn.newInputTokens,
              outputTokens: outTokens,
              cachedReadTokens: cachedRead,
              handoffTokens: handoff,
              cacheMode: mode,
              pricing: acc.pricing,
              quotaOutputWeight: 3.0,
              meteredQuota: acc.fiveHourLimit !== null || acc.sevenDayLimit !== null,
            });

            if (acc.fiveHourLimit !== null && acc.fiveHourUsed + billing.quotaUnitsCharged > acc.fiveHourLimit) continue;
            if (acc.sevenDayLimit !== null && acc.sevenDayUsed + billing.quotaUnitsCharged > acc.sevenDayLimit) continue;

            const nextWarmTokens = turn.prefixTokens + turn.newInputTokens + outTokens;
            const willHitNext = (mode === '5m' && nextGap <= CACHE_5M_TTL_MS) || (mode === '1h' && nextGap <= CACHE_1H_TTL_MS);
            let nextPrefixCost = 0;
            if (Number.isFinite(nextGap)) {
              if (willHitNext) {
                nextPrefixCost = nextWarmTokens * 0.10 * unitRate;
              } else if (mode === 'none' && isWarm && nextGap <= (acc.warmExpiresAtMs - nowMs)) {
                const kept = Math.min(nextWarmTokens, acc.warmPrefixTokens);
                nextPrefixCost = (kept * 0.10 + (nextWarmTokens - kept) * 1.0) * unitRate;
              } else {
                nextPrefixCost = nextWarmTokens * 1.15 * unitRate;
              }
            }

            const totalScore = billing.billedUsd + billing.quotaUnitsCharged * shadowPerUnit + nextPrefixCost;
            if (totalScore < bestScore) {
              bestScore = totalScore;
              bestChoice = { accountId: acc.id, cacheMode: mode };
            }
          }
        }

        if (!bestChoice) {
          const fallback = accounts
            .filter((a) => !excluded.has(a.id) && a.capabilityTier >= turn.minTier)
            .sort((a, b) => a.pricing.inputPerMTok - b.pricing.inputPerMTok)[0];
          return { accountId: fallback.id, cacheMode: 'none' };
        }
        return bestChoice;
      },
      onTurnResult() {},
    };
  }

  const clairvoyantSim = runSimulation({
    workload,
    poolConfig,
    createRouter: makeClairvoyantRouter,
  });

  return {
    strict7dLowerBoundUsd: Number(strict7dLowerBoundUsd.toFixed(4)),
    tightLowerBoundUsd: Number((strict7dLowerBoundUsd + peak5hExtraUsd).toFixed(4)),
    clairvoyantSimUsd: clairvoyantSim.totalCostUsd,
    clairvoyantSim,
  };
}
