export const MODEL_GROUP_AUTO_PREFIX = 'auto:';
export const MODEL_GROUP_EXPANDED_PREFIX = 'src:';
export const MODEL_GROUP_LIMITS = {
  id: 80,
  name: 80,
  candidates: 32,
  routes: 64,
  effort: 32,
  deviceId: 128,
  accountId: 128,
};

export const MODEL_GROUP_TIERS = ['primary', 'secondary', 'fallback'];

export function modelGroupTier(value) {
  return value === 'primary' || value === 'secondary' || value === 'fallback' ? value : undefined;
}

export function modelGroupTierRank(tier) {
  if (tier === 'primary') return 0;
  if (tier === 'secondary') return 1;
  return 2;
}

export function modelGroupWeight(value) {
  const n = typeof value === 'number' ? Math.floor(value) : NaN;
  return Number.isFinite(n) && n >= 1 ? Math.min(1000, n) : 1;
}

export function modelGroupCandidateKey(candidate) {
  const base = `${candidate.agentKind}\u0000${candidate.providerId}\u0000${candidate.model}`;
  const loc = candidate.agentDeviceId ? `\u0000@${candidate.agentDeviceId}` : '';
  const acct = candidate.accountId ? `\u0000#${candidate.accountId}` : '';
  const merged = candidate.merged ? `\u0000M:${candidate.merged.id}\u0000${candidate.merged.model}` : '';
  return `${base}${loc}${acct}${merged}`;
}

export function modelGroupCandidateBaseKey(key) {
  return key.replace(/\u0000#[^\u0000]+/, '');
}

export function modelGroupCandidateRowKey(candidate) {
  return candidate.via?.key ?? modelGroupCandidateKey(candidate);
}

export function modelGroupSourceKey(source) {
  const loc = source.agentDeviceId ? `\u0000@${source.agentDeviceId}` : '';
  const acct = source.accountId ? `\u0000#${source.accountId}` : '';
  return `${source.providerId}${loc}${acct}`;
}

const LEGACY_WHY = {
  drain: 'order',
  drainNext: 'order',
  headroom: 'expiring',
  weighted: 'rotate',
  usageHabit: 'expiring',
  autoBalance: 'expiring',
  lessBusy: 'expiring',
  paygFallback: 'order',
  paygReserve: 'standby',
  secondaryFallback: 'order',
  secondaryReserve: 'standby',
  tierFallback: 'order',
  tierReserve: 'standby',
};

function legacyWhy(entry) {
  const legacy = LEGACY_WHY[entry.why];
  return legacy ? { ...entry, why: legacy, pickWhy: entry.why } : entry;
}

function realWhy(entry) {
  const { pickWhy, ...rest } = entry;
  const known = typeof pickWhy === 'string' && Object.hasOwn(LEGACY_WHY, pickWhy);
  return known ? { ...rest, why: pickWhy } : rest;
}

export function modelGroupResolveResultForRemote(result) {
  const trace = (result.trace ?? []).map(legacyWhy);
  return result.outcome === 'routed' ? { ...legacyWhy(result), trace } : { ...result, trace };
}

export function modelGroupResolveResultFromRemote(result) {
  const trace = (result.trace ?? []).map(realWhy);
  return result.outcome === 'routed' ? { ...realWhy(result), trace } : { ...result, trace };
}

function text(value, max) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : '';
}

function normalizeCandidate(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const agentKind = ['cc', 'codex', 'pi', 'acp'].includes(raw.agentKind) ? raw.agentKind : null;
  const providerId = text(raw.providerId, MODEL_GROUP_LIMITS.id);
  const model = text(raw.model, 160);
  if (!agentKind || !providerId || !model) return null;
  const agentDeviceId = raw.agentDeviceId ? text(raw.agentDeviceId, MODEL_GROUP_LIMITS.deviceId) : '';
  const accountId = raw.accountId ? text(raw.accountId, MODEL_GROUP_LIMITS.accountId) : '';
  const weight = modelGroupWeight(raw.weight);
  const tier = modelGroupTier(raw.tier);
  const effort = text(raw.effort, MODEL_GROUP_LIMITS.effort);
  const mergedRaw = raw.merged && typeof raw.merged === 'object' ? raw.merged : null;
  const mergedId = mergedRaw ? text(mergedRaw.id, MODEL_GROUP_LIMITS.id) : '';
  const mergedModel = mergedRaw ? text(mergedRaw.model, 160) : '';
  return {
    agentKind,
    providerId,
    model,
    ...(agentDeviceId ? { agentDeviceId } : {}),
    ...(accountId ? { accountId } : {}),
    ...(mergedId && mergedModel ? { merged: { id: mergedId, model: mergedModel } } : {}),
    ...(raw.off === true ? { off: true } : {}),
    ...(weight !== 1 ? { weight } : {}),
    ...(tier ? { tier } : {}),
    ...(effort ? { effort } : {}),
  };
}

function normalizeSources(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const providerId = text(entry.providerId, MODEL_GROUP_LIMITS.id);
    if (!providerId) continue;
    const location = entry.agentDeviceId ? text(entry.agentDeviceId, MODEL_GROUP_LIMITS.deviceId) : '';
    const account = entry.accountId ? text(entry.accountId, MODEL_GROUP_LIMITS.accountId) : '';
    const key = modelGroupSourceKey({
      providerId,
      ...(location ? { agentDeviceId: location } : {}),
      ...(account ? { accountId: account } : {}),
    });
    if (seen.has(key)) continue;
    seen.add(key);
    const weight = modelGroupWeight(entry.weight);
    const tier = modelGroupTier(entry.tier);
    out.push({
      providerId,
      ...(location ? { agentDeviceId: location } : {}),
      ...(account ? { accountId: account } : {}),
      ...(entry.off === true ? { off: true } : {}),
      ...(weight !== 1 ? { weight } : {}),
      ...(tier ? { tier } : {}),
      ...(entry.sameModelsOnly === true ? { sameModelsOnly: true } : {}),
    });
  }
  return out.slice(0, MODEL_GROUP_LIMITS.candidates);
}

export function normalizeModelGroupsConfig(raw) {
  if (!raw || typeof raw !== 'object') return { routes: [] };
  const routes = Array.isArray(raw.routes)
    ? raw.routes.filter((r) => r && typeof r === 'object' && text(r.id, MODEL_GROUP_LIMITS.id)).map((r) => ({
      ...r,
      id: text(r.id, MODEL_GROUP_LIMITS.id),
      name: text(r.name, MODEL_GROUP_LIMITS.name) || text(r.id, MODEL_GROUP_LIMITS.id),
      strategy: r.strategy ?? 'expiring',
      candidates: Array.isArray(r.candidates) ? r.candidates.map(normalizeCandidate).filter(Boolean) : [],
    }))
    : [];
  const sourceRoutes = Array.isArray(raw.sourceRoutes)
    ? raw.sourceRoutes.filter((r) => r && typeof r === 'object' && text(r.id, MODEL_GROUP_LIMITS.id)).map((r) => ({
      ...r,
      id: text(r.id, MODEL_GROUP_LIMITS.id),
      name: text(r.name, MODEL_GROUP_LIMITS.name) || text(r.id, MODEL_GROUP_LIMITS.id),
      strategy: r.strategy ?? 'expiring',
      sources: normalizeSources(r.sources),
    }))
    : [];
  const autoSources = raw.autoSources && typeof raw.autoSources === 'object'
    ? Object.fromEntries(
      Object.entries(raw.autoSources)
        .filter(([id]) => id.startsWith(MODEL_GROUP_AUTO_PREFIX))
        .map(([id, list]) => [id, normalizeSources(list)])
        .filter(([, list]) => list.length > 0),
    )
    : {};
  return {
    routes,
    ...(sourceRoutes.length > 0 ? { sourceRoutes } : {}),
    ...(Object.keys(autoSources).length > 0 ? { autoSources } : {}),
    ...(raw.autoStrategy ? { autoStrategy: raw.autoStrategy } : {}),
    ...(raw.hiddenAuto ? { hiddenAuto: raw.hiddenAuto } : {}),
  };
}

export function expandMergedSources(route, config) {
  if (route.parent || !route.candidates.some((candidate) => candidate.merged)) return route;
  const seen = new Set();
  const localPools = new Set();
  const localAccounts = new Set();
  const out = [];
  const push = (candidate) => {
    const key = modelGroupCandidateKey(candidate);
    if (seen.has(key)) return;
    if (!candidate.agentDeviceId && !candidate.merged) {
      const baseKey = modelGroupCandidateBaseKey(key);
      if (candidate.accountId) {
        if (localPools.has(baseKey)) return;
        localAccounts.add(baseKey);
      } else {
        if (localAccounts.has(baseKey)) return;
        localPools.add(baseKey);
      }
    }
    seen.add(key);
    out.push(candidate);
  };
  for (const candidate of route.candidates) {
    const { merged, ...row } = candidate;
    if (!merged) {
      push(candidate);
      continue;
    }
    const owner = (config.sourceRoutes ?? []).find((item) => item.id === merged.id);
    const child = config.routes.find((item) => item.parent?.id === merged.id && (item.parent.model ?? item.id) === merged.model);
    if (!owner || !child || child.candidates.length === 0) {
      push({ ...candidate, off: true });
      continue;
    }
    const via = {
      key: modelGroupCandidateKey(candidate),
      strategy: child.strategy,
      name: owner.name,
      ...(row.weight !== undefined ? { weight: row.weight } : {}),
      ...(row.tier !== undefined ? { tier: row.tier } : {}),
    };
    for (const member of child.candidates) {
      const { merged: _nested, via: _via, ...plain } = member;
      const effort = row.effort ?? member.effort;
      push({ ...plain, ...(row.off || member.off ? { off: true } : {}), ...(effort ? { effort } : {}), via });
    }
  }
  return { ...route, candidates: out };
}
