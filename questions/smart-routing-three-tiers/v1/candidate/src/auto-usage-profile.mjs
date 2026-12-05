export const AUTO_USAGE_WINDOW_DAYS = 14;
const AUTO_USAGE_WINDOW_MS = AUTO_USAGE_WINDOW_DAYS * 86_400_000;
const MAX_PRIORITY_MODELS = 128;

function localDayKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function canonicalUsageModelId(model) {
  const trimmed = String(model ?? '').trim().toLowerCase();
  if (!trimmed) return '';
  const slash = trimmed.lastIndexOf('/');
  return slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed;
}

export function autoUsageSourceKey(agentDeviceId, providerId) {
  return `${agentDeviceId ?? ''}\u0000${providerId}`;
}

export function autoUsageCandidateKey(agentDeviceId, providerId, model) {
  return `${agentDeviceId ?? ''}\u0000${providerId}\u0000${canonicalUsageModelId(model)}`;
}

function recencyDecay(ageMs) {
  const days = Math.max(0, ageMs / 86_400_000);
  if (days <= 3) return 1.0;
  if (days <= 7) return 0.7;
  if (days <= AUTO_USAGE_WINDOW_DAYS) return 0.4;
  return 0;
}

function sampleWeight(ageMs, tokens) {
  const decay = recencyDecay(ageMs);
  if (decay <= 0) return 0;
  const safeTokens = Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
  const volumeBoost = safeTokens > 0 ? Math.min(3, Math.log10(1 + safeTokens / 10_000)) : 0;
  return decay * (1 + volumeBoost);
}

function addStats(map, key, weight, tokens, atMs) {
  const existing = map.get(key);
  if (existing) {
    existing.weight += weight;
    existing.sessions += 1;
    existing.tokens += tokens;
    if (atMs > existing.lastActiveAt) existing.lastActiveAt = atMs;
  } else {
    map.set(key, { weight, sessions: 1, tokens, lastActiveAt: atMs });
  }
}

function computeModelPriorities(byModel) {
  const modelEntries = [...byModel.entries()]
    .filter(([, stats]) => stats.weight > 0)
    .sort((a, b) => b[1].weight - a[1].weight || b[1].lastActiveAt - a[1].lastActiveAt)
    .slice(0, MAX_PRIORITY_MODELS);
  const topModelWeight = modelEntries[0]?.[1].weight ?? 0;
  const modelPriorities = {};
  if (topModelWeight > 0) {
    for (const [modelId, stats] of modelEntries) {
      modelPriorities[modelId] = Math.max(0.001, Math.round((stats.weight / topModelWeight) * 1000) / 1000);
    }
  }
  return modelPriorities;
}

export function buildAutoUsageProfile(samples, nowMs) {
  const cutoffMs = nowMs - AUTO_USAGE_WINDOW_MS;
  const bySource = new Map();
  const byCandidate = new Map();
  const byModel = new Map();
  const sessionRoutes = new Map();
  const activeDayKeys = new Set();
  const weekdayKeys = new Set();
  const weekendKeys = new Set();

  for (const sample of samples) {
    if (!sample.providerId || !Number.isFinite(sample.atMs)) continue;
    const providerId = sample.providerId.trim();
    const agentDeviceId = sample.agentDeviceId?.trim() || null;
    if (sample.sessionId) {
      sessionRoutes.set(sample.sessionId, { providerId, agentDeviceId });
    }
    if (sample.atMs < cutoffMs || sample.atMs > nowMs + 60_000) continue;
    const tokens = typeof sample.tokens === 'number' && Number.isFinite(sample.tokens) && sample.tokens > 0 ? sample.tokens : 0;
    const weight = sampleWeight(nowMs - sample.atMs, tokens);
    if (weight <= 0) continue;

    const dayKey = localDayKey(sample.atMs);
    activeDayKeys.add(dayKey);
    const dow = new Date(sample.atMs).getDay();
    if (dow === 0 || dow === 6) weekendKeys.add(dayKey);
    else weekdayKeys.add(dayKey);

    const srcKey = autoUsageSourceKey(agentDeviceId, providerId);
    addStats(bySource, srcKey, weight, tokens, sample.atMs);

    const canonicalModel = canonicalUsageModelId(sample.model);
    if (canonicalModel) {
      addStats(byCandidate, `${srcKey}\u0000${canonicalModel}`, weight, tokens, sample.atMs);
      addStats(byModel, canonicalModel, weight, tokens, sample.atMs);
    }
  }

  return {
    computedAtMs: nowMs,
    activeDays: activeDayKeys.size,
    weekdayActiveDays: weekdayKeys.size,
    weekendActiveDays: weekendKeys.size,
    bySource,
    byCandidate,
    byModel,
    modelPriorities: computeModelPriorities(byModel),
    sessionRoutes,
  };
}

export function autoUsageCandidateWeight(profile, candidate) {
  if (!profile) return 0;
  const exact = profile.byCandidate.get(autoUsageCandidateKey(candidate.agentDeviceId, candidate.providerId, candidate.model))?.weight ?? 0;
  const source = profile.bySource.get(autoUsageSourceKey(candidate.agentDeviceId, candidate.providerId))?.weight ?? 0;
  if (exact <= 0 && source <= 0) return 0;
  return exact * 0.7 + source * 0.3;
}

export function effectiveRemainingTimeFactor(profile, nowMs, resetAtMs) {
  if (!profile || profile.activeDays < 4 || resetAtMs === null || resetAtMs <= nowMs) return 1;
  const remainingDays = (resetAtMs - nowMs) / 86_400_000;
  if (remainingDays < 0.25 || remainingDays > 7.5) return 1;
  const weekdayRate = profile.weekdayActiveDays / 10;
  const weekendRate = profile.weekendActiveDays / 4;
  const avgRate = (weekdayRate * 5 + weekendRate * 2) / 7;
  if (avgRate <= 0.05) return 1;

  const steps = Math.max(1, Math.min(28, Math.ceil(remainingDays * 4)));
  const stepMs = (resetAtMs - nowMs) / steps;
  let expectedRateSum = 0;
  for (let i = 0; i < steps; i += 1) {
    const mid = nowMs + stepMs * (i + 0.5);
    const dow = new Date(mid).getDay();
    expectedRateSum += dow === 0 || dow === 6 ? weekendRate : weekdayRate;
  }
  const remainingAvgRate = expectedRateSum / steps;
  const ratio = remainingAvgRate / avgRate;
  return Math.max(0.75, Math.min(1.25, ratio));
}
