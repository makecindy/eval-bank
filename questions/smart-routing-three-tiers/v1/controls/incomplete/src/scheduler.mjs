export const PROVIDER_GROUP_SIMILAR_URGENCY = 0.9;
export const ROUTE_FIVE_HOUR_SHARE_PERCENT = 15;

export function fiveHourTightFor(member) {
  if (typeof member.fiveHourLeft === 'number' && Number.isFinite(member.fiveHourLeft)) {
    return member.fiveHourLeft / (Math.max(0, member.running) + 1) <= ROUTE_FIVE_HOUR_SHARE_PERCENT;
  }
  return member.fiveHourTight === true;
}

export function applyRouteWeightStep(counters, step) {
  const next = new Map(counters);
  let total = 0;
  for (const { key, weight } of step.participants) {
    next.set(key, (next.get(key) ?? 0) + weight);
    total += weight;
  }
  next.set(step.pickedKey, (next.get(step.pickedKey) ?? 0) - total);
  return next;
}

function eligibleMembers(members, options) {
  return members.filter((m) => m.usable && !m.paused && !options.exclude?.has(m.key));
}

function openMembers(members, options) {
  return eligibleMembers(members, options).filter((m) => m.running < m.limit);
}

function byQuota(open, keepUnknown) {
  const roomy = open.filter((member) => !fiveHourTightFor(member));
  const pool = roomy.length > 0 ? roomy : open;
  const known = (member) => typeof member.urgency === 'number' && Number.isFinite(member.urgency);
  const urgencies = pool.filter(known).map((member) => member.urgency);
  if (urgencies.length === 0) return pool;
  const top = Math.max(...urgencies);
  return pool.filter((member) => (known(member) ? member.urgency >= top * PROVIDER_GROUP_SIMILAR_URGENCY : keepUnknown));
}

export function routeSchedulingCandidates(members, strategy, options = {}) {
  const reachable = openMembers(members, options);
  const withPlan = reachable.filter((m) => !m.quotaSpent);
  const open = withPlan.length > 0 ? withPlan : reachable;
  return strategy === 'expiring' ? byQuota(open, options.keepUnknownQuota === true) : open;
}

function activeLoadOf(member) {
  const value = member.selectionRunning ?? member.running;
  return Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
}

function residentOf(member) {
  return typeof member.residentLoad === 'number' && Number.isFinite(member.residentLoad) && member.residentLoad > 0
    ? member.residentLoad
    : 0;
}

function leastBusy(open, allMembers, lastIndex, rotateTies) {
  let minRunning = Number.POSITIVE_INFINITY;
  for (const m of open) {
    const load = activeLoadOf(m);
    if (load < minRunning) minRunning = load;
  }
  const leastRunning = open.filter((m) => activeLoadOf(m) === minRunning);
  let minResident = Number.POSITIVE_INFINITY;
  for (const m of leastRunning) {
    const res = residentOf(m);
    if (res < minResident) minResident = res;
  }
  const tied = leastRunning.filter((m) => residentOf(m) === minResident);
  if (rotateTies && lastIndex >= 0 && tied.length > 1) {
    return tied.find((m) => allMembers.indexOf(m) > lastIndex) ?? tied[0];
  }
  return tied[0];
}

function costOf(member) {
  return typeof member.cost === 'number' && Number.isFinite(member.cost) && member.cost >= 0
    ? member.cost
    : Number.POSITIVE_INFINITY;
}

export function pickRouteMember(members, strategy, options = {}) {
  const open = routeSchedulingCandidates(members, strategy, options);
  if (open.length === 0) return { key: null };
  const lastIndex = options.lastPicked ? members.findIndex((m) => m.key === options.lastPicked) : -1;
  const after = () => open.find((m) => members.indexOf(m) > lastIndex) ?? open[0];
  switch (strategy) {
    case 'order':
      return { key: open[0].key };
    case 'rotate': {
      const last = open.find((m) => m.key === options.lastPicked);
      if (last && (options.roundPicks ?? 1) < (last.roundSlots ?? 1)) return { key: last.key };
      return { key: after().key };
    }
    case 'drain': {
      const last = open.find((m) => m.key === options.lastPicked);
      return { key: (last ?? after()).key };
    }
    case 'weighted': {
      const rows = open.map((m) => ({ key: m.key, weight: Math.max(1, m.weight) }));
      const score = (row) => (options.weightCounters?.get(row.key) ?? 0) + row.weight;
      const best = rows.reduce((top, row) => (score(row) > score(top) ? row : top));
      return { key: best.key, weightStep: { participants: rows, pickedKey: best.key } };
    }
    case 'headroom': {
      const known = open.filter((m) => typeof m.headroom === 'number' && Number.isFinite(m.headroom));
      if (known.length === 0) return { key: open[0].key, plain: true };
      return { key: known.reduce((best, m) => (m.headroom > best.headroom ? m : best)).key };
    }
    case 'cheapest': {
      const priced = open.filter((m) => Number.isFinite(costOf(m)));
      if (priced.length === 0) return { key: open[0].key, plain: true };
      return { key: priced.reduce((best, m) => (costOf(m) < costOf(best) ? m : best)).key };
    }
    default:
      return { key: leastBusy(open, members, lastIndex, options.rotateTies === true).key };
  }
}
