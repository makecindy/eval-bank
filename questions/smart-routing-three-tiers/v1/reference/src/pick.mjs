import {
  modelGroupCandidateKey,
  modelGroupCandidateRowKey,
  modelGroupWeight,
} from './model-groups.mjs';
import { pickRouteMember, PROVIDER_GROUP_SIMILAR_URGENCY } from './scheduler.mjs';
import { FIVE_HOURS_MS, quotaWindowsScheduleState } from './usage.mjs';
import {
  autoUsageCandidateWeight,
  effectiveRemainingTimeFactor,
} from './auto-usage-profile.mjs';

export function modelGroupHeadroom(windows, now) {
  const live = (windows ?? []).filter((window) => window.resetAtMs === null || window.resetAtMs > now);
  const long = live.filter((window) => window.windowMs > FIVE_HOURS_MS);
  let tightest = null;
  for (const window of long.length > 0 ? long : live) {
    const left = Math.max(0, 100 - window.usedPercent);
    if (!tightest || left < tightest.left) tightest = { left, window };
  }
  return tightest;
}

function keepsCurrent(strategy, keep, picked, facts) {
  switch (strategy) {
    case 'rotate':
    case 'weighted':
    case 'drain':
      return true;
    case 'cheapest':
      return costOf(facts[keep.index]) <= costOf(facts[picked.index]);
    case 'headroom':
      if (picked.headroom === null) return true;
      return keep.headroom !== null && picked.headroom - keep.headroom < KEEP_HEADROOM_GAP;
    default:
      return false;
  }
}

function costOf(fact) {
  if (fact?.windows) return 0;
  return typeof fact?.price === 'number' && Number.isFinite(fact.price) && fact.price >= 0
    ? fact.price
    : Number.POSITIVE_INFINITY;
}

const AUTO_EXPIRING_SURPLUS_URGENCY = 2.0;
const AUTO_UNKNOWN_QUOTA_SCORE = 0.78;
const AUTO_USAGE_MAX_BONUS = 0.45;
const AUTO_USAGE_FULL_CONFIDENCE = 2.5;
const AUTO_RUNNING_PENALTY = 0.30;
const AUTO_SOFT_ROTATE_GAP = 0.06;
const AUTO_KEEP_QUOTA_GAP = 0.25;
const KEEP_HEADROOM_GAP = 20;

function nextAutoCandidate(band, lastPickedKey) {
  const previous = band.findIndex(({ row }) => row.key === lastPickedKey);
  return band[(previous + 1) % band.length];
}

function pickWithinTier(pool, options) {
  const { now, lastPickedKey, usageProfile, keep } = options;
  const enriched = pool.map((row) => {
    const timeFactor = row.urgency !== null
      ? effectiveRemainingTimeFactor(usageProfile, now, row.quota?.resetAtMs ?? null)
      : 1;
    const effectiveUrgency = row.urgency !== null ? row.urgency / timeFactor : null;
    const isExpiringSurplus = effectiveUrgency !== null && effectiveUrgency >= AUTO_EXPIRING_SURPLUS_URGENCY;
    const usageWeight = autoUsageCandidateWeight(usageProfile, row.candidate);
    return { row, effectiveUrgency, isExpiringSurplus, usageWeight };
  });

  const expiring = enriched.filter((item) => item.isExpiringSurplus);
  if (expiring.length > 0) {
    const topUrgency = Math.max(...expiring.map((item) => item.effectiveUrgency));
    const band = expiring.filter((item) => item.effectiveUrgency >= topUrgency * PROVIDER_GROUP_SIMILAR_URGENCY);
    const byUrgency = [...band].sort((a, b) => b.effectiveUrgency - a.effectiveUrgency || a.row.index - b.row.index)[0];
    if (options.keepKey) {
      const kept = band.find((item) => item.row === keep);
      return { picked: (kept ?? byUrgency).row, why: 'expiring' };
    }
    const minRunning = Math.min(...band.map((item) => item.row.running));
    const idleBand = band.filter((item) => item.row.running === minRunning);
    const topUsage = Math.max(...idleBand.map((item) => item.usageWeight));
    const rotationBand = idleBand
      .filter((item) => topUsage - item.usageWeight <= 0.05)
      .sort((a, b) => b.effectiveUrgency - a.effectiveUrgency || a.row.index - b.row.index);
    const winner = nextAutoCandidate(rotationBand, lastPickedKey);
    let why = 'expiring';
    if (byUrgency.row !== winner.row && byUrgency.row.running > winner.row.running) {
      why = 'lessBusy';
    } else if (
      idleBand.length > 1
      && winner.usageWeight >= 0.5
      && topUsage - byUrgency.usageWeight > 0.05
    ) {
      why = 'usageHabit';
    }
    return { picked: winner.row, why };
  }

  const totalUsageWeight = enriched.reduce((sum, item) => sum + item.usageWeight, 0);
  const confidence = totalUsageWeight > 0 ? Math.min(1, totalUsageWeight / AUTO_USAGE_FULL_CONFIDENCE) : 0;
  const scored = enriched.map((item) => {
    const quotaScore = item.effectiveUrgency !== null
      ? item.effectiveUrgency <= 1.0
        ? Math.max(0.05, item.effectiveUrgency)
        : 1.0 + Math.min(1.0, item.effectiveUrgency - 1.0) * 0.12
      : AUTO_UNKNOWN_QUOTA_SCORE;
    const usageShare = totalUsageWeight > 0 ? item.usageWeight / totalUsageWeight : 0;
    const usageBonus = AUTO_USAGE_MAX_BONUS * confidence * usageShare;
    const busyPenalty = item.row.running * AUTO_RUNNING_PENALTY;
    const baseScore = quotaScore + usageBonus;
    const totalScore = baseScore - busyPenalty;
    return { ...item, quotaScore, usageBonus, busyPenalty, baseScore, totalScore };
  });

  if (options.keepKey) {
    const best = scored.reduce((top, item) => (item.quotaScore > top.quotaScore ? item : top));
    const kept = scored.find((item) => item.row === keep);
    const winner = kept && best.quotaScore - kept.quotaScore <= AUTO_KEEP_QUOTA_GAP ? kept : best;
    return { picked: winner.row, why: winner.effectiveUrgency === null ? 'autoBalance' : 'expiring' };
  }

  const sorted = [...scored].sort((a, b) => b.totalScore - a.totalScore || a.row.index - b.row.index);
  const [leader] = sorted;
  const rotationBand = sorted.filter((item) => leader.totalScore - item.totalScore <= AUTO_SOFT_ROTATE_GAP
    && item.row.running <= leader.row.running);
  const winner = nextAutoCandidate(rotationBand, lastPickedKey);
  const rotated = winner !== leader;
  const bestWithoutBusy = scored.reduce((top, cur) => (cur.baseScore > top.baseScore ? cur : top));
  const bestWithoutUsage = scored.reduce((top, cur) =>
    (cur.quotaScore - cur.busyPenalty) > (top.quotaScore - top.busyPenalty) ? cur : top);
  const secondUsageBonus = Math.max(0, ...scored.filter((item) => item !== winner).map((item) => item.usageBonus));

  let why;
  if (bestWithoutBusy !== winner && bestWithoutBusy.row.running > winner.row.running) {
    why = 'lessBusy';
  } else if (
    winner.usageBonus >= 0.08
    && (bestWithoutUsage !== winner || winner.usageBonus >= secondUsageBonus + 0.05)
  ) {
    why = 'usageHabit';
  } else if (
    rotated
    || (winner.effectiveUrgency === null && scored.some((item) => item.effectiveUrgency !== null && item.effectiveUrgency < AUTO_UNKNOWN_QUOTA_SCORE))
  ) {
    why = 'autoBalance';
  } else if (scored.every((item) => item.effectiveUrgency === null) && totalUsageWeight === 0) {
    why = 'order';
  } else if (winner.effectiveUrgency === null) {
    why = 'autoBalance';
  } else {
    why = 'expiring';
  }
  return { picked: winner.row, why };
}

function pickTightPool(pool, options) {
  if (options.keep && pool.includes(options.keep)) return { picked: options.keep, why: 'autoBalance' };
  const scored = pool.map((row) => ({
    row,
    urgency: row.urgency ?? AUTO_UNKNOWN_QUOTA_SCORE,
  }));
  const best = scored.reduce((top, cur) => {
    if (!options.keepKey && cur.row.running !== top.row.running) {
      return cur.row.running < top.row.running ? cur : top;
    }
    return cur.urgency > top.urgency ? cur : top;
  });
  const why = best.row.urgency !== null ? 'expiring' : 'autoBalance';
  return { picked: best.row, why };
}

function pickAutoCandidate(ready, enabled, options) {
  const { now, lastPickedKey, usageProfile } = options;
  const keep = options.keepKey ? ready.find((row) => row.key === options.keepKey) : undefined;
  const primary = ready.filter((row) => row.tier === 'primary');
  const secondary = ready.filter((row) => row.tier === 'secondary');
  const fallback = ready.filter((row) => row.tier === 'fallback');

  const primaryRoomy = primary.filter((row) => !row.tight);
  const secondaryRoomy = secondary.filter((row) => !row.tight);
  const fallbackRoomy = fallback.filter((row) => !row.tight);

  // 1. Primary (not 5h-tight)
  if (primaryRoomy.length > 0) {
    return pickWithinTier(primaryRoomy, { now, lastPickedKey, usageProfile, keepKey: options.keepKey, keep });
  }
  // 2. Secondary (not 5h-tight)
  if (secondaryRoomy.length > 0) {
    const result = pickWithinTier(secondaryRoomy, { now, lastPickedKey, usageProfile, keepKey: options.keepKey, keep });
    const hadPrimary = enabled.some((row) => row.tier === 'primary');
    return hadPrimary ? { picked: result.picked, why: 'secondaryFallback' } : result;
  }
  // 3. Primary (5h-tight)
  if (primary.length > 0) {
    return pickTightPool(primary, { keepKey: options.keepKey, keep });
  }
  // 4. Secondary (5h-tight)
  if (secondary.length > 0) {
    const result = pickTightPool(secondary, { keepKey: options.keepKey, keep });
    const hadPrimary = enabled.some((row) => row.tier === 'primary');
    return hadPrimary ? { picked: result.picked, why: 'secondaryFallback' } : result;
  }
  // 5 & 6. Fallback (roomy then 5h-tight)
  const hadHigherTier = enabled.some((row) => row.tier !== 'fallback');
  if (fallbackRoomy.length > 0) {
    const result = pickWithinTier(fallbackRoomy, { now, lastPickedKey, usageProfile, keepKey: options.keepKey, keep });
    if (!hadHigherTier) return result;
    return { picked: result.picked, why: result.picked.payAsYouGo ? 'paygFallback' : 'tierFallback' };
  }
  const result = pickTightPool(fallback, { keepKey: options.keepKey, keep });
  if (!hadHigherTier) return result;
  return { picked: result.picked, why: result.picked.payAsYouGo ? 'paygFallback' : 'tierFallback' };
}

export function pickModelGroupCandidate(route, facts, options) {
  const { now } = options;
  const anyVision = !!options.needsImage && route.candidates.some((candidate, index) =>
    !candidate.off && facts[index]?.available === true && facts[index]?.acceptsImage === true);
  const rows = route.candidates.map((candidate, index) => {
    const fact = facts[index];
    const state = fact?.windows ? quotaWindowsScheduleState(fact.windows, now) : null;
    const outerUsesHeadroom = route.strategy === 'headroom';
    const innerUsesHeadroom = candidate.via?.strategy === 'headroom';
    const headroom = outerUsesHeadroom || innerUsesHeadroom ? modelGroupHeadroom(fact?.windows ?? null, now) : null;
    const remaining = fact?.inner ? fact.inner.headroom : headroom?.left ?? null;
    const quota = headroom?.window ?? state?.quota ?? null;
    const running = typeof fact?.running === 'number' && Number.isFinite(fact.running) && fact.running > 0
      ? Math.floor(fact.running)
      : 0;
    const payAsYouGo = fact?.payAsYouGo === true && quota === null && !fact?.inner;
    const defaultTier = fact?.defaultTier ?? (payAsYouGo ? 'fallback' : 'primary');
    const innerTier = candidate.tier ?? defaultTier;
    const outerTier = candidate.via?.tier ?? innerTier;
    return {
      candidate,
      index,
      key: modelGroupCandidateKey(candidate),
      noVision: anyVision && fact?.acceptsImage !== true,
      usable: !candidate.off && fact?.available === true && !(anyVision && fact?.acceptsImage !== true),
      limited: fact?.inner ? fact.inner.limited : state?.limited ?? false,
      limitedUntilMs: fact?.inner ? null : state?.resetAtMs ?? null,
      tight: fact?.inner ? fact.inner.fiveHourTight : state?.fiveHourTight ?? false,
      urgency: fact?.inner ? fact.inner.urgency : state?.urgency ?? null,
      quota,
      headroom: outerUsesHeadroom ? remaining : null,
      weight: modelGroupWeight(candidate.via ? candidate.via.weight : candidate.weight),
      group: candidate.via?.key ?? null,
      innerHeadroom: innerUsesHeadroom ? remaining : null,
      payAsYouGo,
      innerTier,
      outerTier,
      tier: outerTier,
      running,
    };
  });

  const benched = new Set();
  const innerWhy = new Map();
  const groupRep = new Map();
  const groupSize = new Map();
  const groups = new Map();
  for (const row of rows) if (row.group) groups.set(row.group, [...(groups.get(row.group) ?? []), row]);
  for (const [group, members] of groups) {
    const inUsable = members.filter((row) => row.usable);
    const inReady = inUsable.filter((row) => !row.limited);
    groupSize.set(group, inUsable.length);
    if (inReady.length === 0) continue;
    const strategy = members[0].candidate.via.strategy;
    let winner = inReady[0];
    let reason = strategy;
    if (strategy === 'expiring') {
      const innerReady = inReady.map((row) => ({ ...row, tier: row.innerTier }));
      const innerEnabled = members.filter((row) => !row.candidate.off).map((row) => ({ ...row, tier: row.innerTier }));
      const auto = pickAutoCandidate(innerReady, innerEnabled, {
        now,
        lastPickedKey: options.lastPickedKey,
        usageProfile: options.usageProfile,
        keepKey: options.keepKey,
      });
      winner = inReady.find((row) => row.index === auto.picked.index) ?? inReady[0];
      reason = auto.why;
    } else {
      const result = pickRouteMember(members.map((row) => {
        const cost = costOf(facts[row.index]);
        return {
          key: row.key,
          usable: row.usable && !row.limited,
          paused: false,
          running: row.running,
          limit: Number.POSITIVE_INFINITY,
          weight: modelGroupWeight(row.candidate.weight),
          urgency: row.urgency,
          fiveHourTight: row.tight,
          headroom: row.innerHeadroom,
          cost: Number.isFinite(cost) ? cost : null,
        };
      }), strategy, { lastPicked: options.lastPickedKey ?? null });
      winner = inReady.find((row) => row.key === result.key) ?? inReady[0];
      const keep = options.keepKey ? inReady.find((row) => row.key === options.keepKey) : undefined;
      if (keep && keep !== winner && keepsCurrent(
        strategy,
        { index: keep.index, headroom: keep.innerHeadroom },
        { index: winner.index, headroom: winner.innerHeadroom },
        facts,
      )) winner = keep;
      if (result.plain) reason = 'order';
    }
    innerWhy.set(group, reason);
    groupRep.set(group, winner);
    for (const row of members) if (row !== winner) benched.add(row.index);
  }

  const entryKey = (row) => modelGroupCandidateRowKey(row.candidate);
  const lastRow = options.lastPickedKey ? rows.find((row) => row.key === options.lastPickedKey) : undefined;
  const outerLast = options.lastPickedRowKey ?? (lastRow ? entryKey(lastRow) : options.lastPickedKey ?? null);
  const enabledOuter = rows.filter((row) => !row.candidate.off && !benched.has(row.index));
  const usable = rows.filter((row) => row.usable && !benched.has(row.index));
  const ready = usable.filter((row) => !row.limited);
  const current = options.keepKey ? rows.find((row) => row.key === options.keepKey) : undefined;
  const keep = current ? ready.find((row) => entryKey(row) === entryKey(current)) : undefined;

  let picked = null;
  let why = 'only';
  let weightStep;
  let strategyWhy = route.strategy;
  if (ready.length > 0) {
    if (route.strategy === 'expiring') {
      const auto = pickAutoCandidate(ready, enabledOuter, {
        now,
        lastPickedKey: ready.find((row) => entryKey(row) === outerLast)?.key,
        usageProfile: options.usageProfile,
        keepKey: keep?.key ?? options.keepKey,
      });
      picked = auto.picked;
      strategyWhy = auto.why;
      why = usable.length === 1 ? 'only' : strategyWhy;
    } else {
      const entries = rows.filter((row) => !benched.has(row.index)
        && (!row.group || innerWhy.has(row.group) || row === groups.get(row.group)[0]));
      const result = pickRouteMember(entries.map((row) => {
        const cost = costOf(facts[row.index]);
        return {
          key: entryKey(row),
          usable: row.usable && !row.limited,
          paused: false,
          running: row.running,
          limit: Number.POSITIVE_INFINITY,
          weight: row.weight,
          urgency: row.urgency,
          fiveHourTight: row.tight,
          headroom: row.headroom,
          cost: Number.isFinite(cost) ? cost : null,
        };
      }), route.strategy, { lastPicked: outerLast, weightCounters: options.weightCounters });
      picked = ready.find((row) => entryKey(row) === result.key) ?? ready[0];
      weightStep = result.weightStep;
      if (keep && keep !== picked && keepsCurrent(route.strategy, keep, picked, facts)) {
        picked = keep;
        weightStep = undefined;
      }
      if (result.plain) strategyWhy = 'order';
      else if (route.strategy === 'drain' && entryKey(picked) !== outerLast && entries.some((row) => entryKey(row) === outerLast)) {
        strategyWhy = 'drainNext';
      }
      why = usable.length === 1 ? 'only' : strategyWhy;
      if (why === 'cheapest') {
        const cost = costOf(facts[picked.index]);
        why = cost === 0 && facts[picked.index]?.windows ? 'cheapestFree' : Number.isFinite(cost) ? 'cheapest' : 'order';
      }
    }
  } else if (usable.length > 0) {
    picked = usable.reduce((best, row) =>
      (row.limitedUntilMs ?? Number.POSITIVE_INFINITY) < (best.limitedUntilMs ?? Number.POSITIVE_INFINITY) ? row : best);
    why = usable.length === 1 ? 'only' : 'soonest';
  }

  if (picked?.group && why === 'only' && (groupSize.get(picked.group) ?? 0) > 1) why = innerWhy.get(picked.group) ?? why;

  const trace = rows.map((row) => {
    const fact = facts[row.index];
    const base = {
      agentKind: row.candidate.agentKind,
      providerId: row.candidate.providerId,
      model: row.candidate.model,
      ...(row.candidate.agentDeviceId ? { agentDeviceId: row.candidate.agentDeviceId } : {}),
      ...(row.candidate.accountId ? { accountId: row.candidate.accountId } : {}),
      modelName: fact?.modelName || row.candidate.model,
      sourceName: fact?.sourceName || row.candidate.providerId,
      quota: row.quota,
    };
    if (row === picked) return { ...base, state: 'picked', why, ...(row.limited ? { limitedUntilMs: row.limitedUntilMs } : {}) };
    if (row.candidate.off) return { ...base, state: 'skipped', why: 'off' };
    if (fact?.available !== true) return { ...base, state: 'skipped', why: 'unavailable' };
    if (row.noVision) return { ...base, state: 'skipped', why: 'noVision' };
    if (row.limited) return { ...base, state: 'skipped', why: 'limited', limitedUntilMs: row.limitedUntilMs };

    const isBenchedMember = !!row.group && benched.has(row.index);
    const effectiveStrategy = isBenchedMember ? row.candidate.via.strategy : route.strategy;
    const reserveRank = (reason) => (
      reason === 'paygReserve' || reason === 'tierReserve' ? 2
        : reason === 'secondaryReserve' ? 1
          : 0
    );
    const standbyReasonFor = (entry, peers, tierOf) => {
      const rowTier = tierOf(entry);
      if (rowTier === 'fallback' && peers.some((other) => tierOf(other) !== 'fallback')) {
        return { state: 'standby', why: entry.payAsYouGo ? 'paygReserve' : 'tierReserve' };
      }
      if (rowTier === 'secondary' && peers.some((other) => tierOf(other) === 'primary' && !other.tight)) {
        return { state: 'standby', why: 'secondaryReserve' };
      }
      if (entry.tight && peers.some((other) => !other.tight && (rowTier === 'fallback' || tierOf(other) !== 'fallback'))) {
        return { state: 'skipped', why: 'tight' };
      }
      if (rowTier === 'secondary' && peers.some((other) => tierOf(other) === 'primary')) {
        return { state: 'standby', why: 'secondaryReserve' };
      }
      return { state: 'standby', why: 'standby' };
    };
    const innerOutcome = effectiveStrategy === 'expiring'
      ? standbyReasonFor(
        row,
        isBenchedMember ? groups.get(row.group).filter((other) => other.usable && !other.limited) : ready,
        (entry) => (isBenchedMember ? entry.innerTier : entry.outerTier),
      )
      : { state: 'standby', why: 'standby' };

    if (isBenchedMember && innerOutcome.state === 'standby' && route.strategy === 'expiring') {
      const rep = groupRep.get(row.group);
      if (rep && rep !== picked) {
        const repOuter = standbyReasonFor(rep, ready, (entry) => entry.outerTier);
        if (repOuter.state === 'standby' && reserveRank(repOuter.why) > reserveRank(innerOutcome.why)) {
          const inheritedWhy = repOuter.why === 'paygReserve' && !row.payAsYouGo ? 'tierReserve' : repOuter.why;
          return { ...base, state: 'standby', why: inheritedWhy };
        }
      }
    }
    if (effectiveStrategy === 'expiring') return { ...base, ...innerOutcome };
    return { ...base, state: 'standby', why: 'standby' };
  });

  return {
    index: picked?.index ?? null,
    trace,
    ...(options.needsImage ? { image: anyVision ? 'applied' : 'fallback' } : {}),
    ...(weightStep ? { weightStep } : {}),
  };
}
