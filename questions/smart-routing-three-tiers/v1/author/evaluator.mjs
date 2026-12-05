import { takeResultChannel } from './result-channel.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Taken before any submission code loads; see result-channel.mjs.
const trusted = takeResultChannel();

const [subDir] = process.argv.slice(2);
const load = async (file) => import(pathToFileURL(path.join(subDir, file)).href);

const [mg, pqs, pickMod, sr, resolverMod, remoteMod, profileMod, schedMod] = await Promise.all([
  load('model-groups.mjs'),
  load('provider-quota-source.mjs'),
  load('pick.mjs'),
  load('source-routes.mjs'),
  load('resolver.mjs'),
  load('remote-catalog.mjs'),
  load('auto-usage-profile.mjs'),
  load('scheduler.mjs'),
]);

const {
  expandMergedSources,
  normalizeModelGroupsConfig,
  modelGroupResolveResultForRemote,
  modelGroupResolveResultFromRemote,
} = mg;
const {
  defaultModelGroupSourceTier,
  resolveSourceDefaultTier,
  resolveTierControlState,
  applyTierControlSelection,
  retargetCandidateWithTier,
} = pqs;
const { pickModelGroupCandidate } = pickMod;
const { effectiveModelGroupsConfig } = sr;
const { createModelGroupResolver } = resolverMod;
const { redactProviderCatalogForTunnel } = remoteMod;
const { buildAutoUsageProfile } = profileMod;
const { applyRouteWeightStep } = schedMod;

const NOW = Date.UTC(2026, 11, 3, 14, 0, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const week = (usedPercent, resetHours) => ({
  usedPercent,
  resetAtMs: NOW + resetHours * HOUR,
  windowMs: 7 * DAY,
});

const fiveHour = (usedPercent, resetHours = 4) => ({
  usedPercent,
  resetAtMs: NOW + resetHours * HOUR,
  windowMs: 5 * HOUR,
});

const fact = (windows, extra = {}) => ({
  available: true,
  modelName: 'Model',
  sourceName: 'Source',
  windows,
  ...extra,
});

const makeView = (id, name, agent, modelIds, extra = {}) => ({
  id,
  name,
  source: 'builtin',
  connected: true,
  agents: [agent],
  models: { [agent]: modelIds.map((m) => ({ id: m, name: m.toUpperCase(), mode: 'chat' })) },
  routing: { [agent]: { enabled: true } },
  ...extra,
});

// True when any key or string value in `value` names `host`, either as the
// hostname of a parseable URL or as a bare host token such as "host:443".
const mentionsHost = (value, host) => {
  const strings = [];
  const walk = (v) => {
    if (typeof v === 'string') strings.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        strings.push(k);
        walk(x);
      }
    }
  };
  walk(value);
  return strings.some((s) => {
    try {
      if (new URL(s).hostname === host) return true;
    } catch {}
    return (s.toLowerCase().match(/[a-z0-9-]+(?:\.[a-z0-9-]+)+/g) ?? []).some((t) => t === host);
  });
};

const childrenOf = (config, parentId) => (config.routes ?? []).filter((r) => r.parent?.id === parentId);

async function runItem(name, fn, items, errors) {
  try {
    await fn();
    items[name] = true;
  } catch (err) {
    items[name] = false;
    errors.push(`${name}: ${err?.message ?? String(err)}`);
  }
}

const items = {};
const errors = [];

// Group 1: static_three_tier_defaults
await runItem('default_tier_classification', async () => {
  const zhipuLocal = {
    id: 'zhipu-coding',
    source: 'user',
    connected: true,
    auth: { method: 'apiKey' },
    access: { kind: 'api' },
    routing: { 'claude-code': { upstream: 'https://open.bigmodel.cn/api/coding/paas/v4' } },
  };
  const ollamaLocal = {
    id: 'ollama',
    source: 'user',
    connected: true,
    auth: { method: 'none' },
    access: { kind: 'api' },
    routing: { pi: { upstream: 'http://127.0.0.1:11434/v1' } },
  };
  const oauthSub = {
    id: 'openai',
    source: 'builtin',
    connected: true,
    auth: { method: 'oauth' },
    access: { kind: 'subscription' },
  };
  const orgByok = {
    id: 'byok-openai-codex',
    source: 'organization',
    connected: true,
    auth: { method: 'managed' },
    access: { kind: 'managed' },
  };
  const managedOther = {
    id: 'corp-gateway',
    source: 'user',
    connected: true,
    access: { kind: 'managed' },
  };
  const paygKey = {
    id: 'openai-api',
    source: 'user',
    connected: true,
    auth: { method: 'apiKey' },
    access: { kind: 'api' },
  };
  const xdView = { id: 'xd', source: 'builtin', connected: true, access: { kind: 'api' } };

  assert.equal(defaultModelGroupSourceTier({ providerId: 'openai', provider: oauthSub }), 'primary');
  assert.equal(defaultModelGroupSourceTier({ providerId: 'zhipu-coding', provider: zhipuLocal }), 'primary');
  assert.equal(defaultModelGroupSourceTier({ providerId: 'ollama', provider: ollamaLocal }), 'primary');
  assert.equal(defaultModelGroupSourceTier({ agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy' }), 'primary');
  assert.equal(defaultModelGroupSourceTier({ providerId: 'byok-openai-codex', provider: orgByok }), 'secondary');
  assert.equal(defaultModelGroupSourceTier({ providerId: 'byok-only-id' }), 'secondary');
  assert.equal(defaultModelGroupSourceTier({ providerId: 'openai', agentDeviceId: 'share:s1', provider: oauthSub }), 'secondary');
  assert.equal(defaultModelGroupSourceTier({ providerId: 'corp-gateway', provider: managedOther }), 'secondary');
  assert.equal(defaultModelGroupSourceTier({ providerId: 'openai-api', provider: paygKey }), 'fallback');
  assert.equal(defaultModelGroupSourceTier({ providerId: 'xd', provider: xdView }), 'fallback');
  assert.equal(defaultModelGroupSourceTier({ providerId: 'xd' }), 'fallback');
  assert.equal(defaultModelGroupSourceTier({ providerId: 'openai', provider: oauthSub, accountPayAsYouGo: true }), 'fallback');
}, items, errors);

await runItem('byok_vs_healthy_subscription', async () => {
  const subView = makeView('openai', 'OpenAI', 'codex', ['gpt-6.2-astra'], {
    access: { kind: 'subscription' },
    auth: { method: 'oauth' },
  });
  const byokView = makeView('byok-openai-codex', 'OpenAI-Codex', 'codex', ['byok-openai-codex/gpt-6.2-astra'], {
    source: 'organization',
    auth: { method: 'managed' },
    access: { kind: 'managed' },
  });
  const apiView = makeView('openai-api', 'OpenAI API', 'codex', ['gpt-6.2-astra'], {
    source: 'user',
    auth: { method: 'apiKey' },
    access: { kind: 'api' },
  });
  const ollamaView = makeView('ollama', 'Ollama', 'pi', ['qwen3'], {
    source: 'user',
    auth: { method: 'none' },
    access: { kind: 'api' },
  });
  const zhipuView = makeView('zhipu-coding', 'Zhipu Coding', 'claude-code', ['glm-5'], {
    source: 'user',
    auth: { method: 'apiKey' },
    access: { kind: 'api' },
    routing: { 'claude-code': { upstream: 'https://open.bigmodel.cn/api/coding/paas/v4' } },
  });

  const byokHeavyProfile = buildAutoUsageProfile([
    { providerId: 'byok-openai-codex', model: 'byok-openai-codex/gpt-6.2-astra', atMs: NOW - HOUR, tokens: 120_000 },
    { providerId: 'byok-openai-codex', model: 'byok-openai-codex/gpt-6.2-astra', atMs: NOW - DAY, tokens: 120_000 },
    { providerId: 'byok-openai-codex', model: 'byok-openai-codex/gpt-6.2-astra', atMs: NOW - 2 * DAY, tokens: 120_000 },
  ], NOW);

  let route = {
    id: 'r-tiers',
    name: 'GPT-6.2-Astra',
    strategy: 'expiring',
    candidates: [
      { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-astra' },
      { agentKind: 'codex', providerId: 'byok-openai-codex', model: 'byok-openai-codex/gpt-6.2-astra' },
      { agentKind: 'codex', providerId: 'openai-api', model: 'gpt-6.2-astra' },
    ],
  };
  const subWindows = [week(27, Math.round(6.15 * 24))];
  const resolver = createModelGroupResolver({
    config: () => ({ routes: [route] }),
    views: async () => [subView, byokView, apiView, ollamaView, zhipuView],
    agents: () => ['claude-code', 'codex', 'pi'],
    quotaWindows: async () => new Map([['openai', subWindows]]),
    usageProfile: () => byokHeavyProfile,
    now: () => NOW,
  });

  // Default 3 tiers: primary sub beats heavily-used BYOK even when sub urgency (~0.83) < old 0.85
  const def = await resolver.resolve({ selection: { type: 'route', id: 'r-tiers' } });
  assert.equal(def.outcome, 'routed');
  assert.equal(def.route.providerId, 'openai');
  assert.deepEqual(def.trace.map((e) => [e.providerId, e.state, e.why]), [
    ['openai', 'picked', 'expiring'],
    ['byok-openai-codex', 'standby', 'secondaryReserve'],
    ['openai-api', 'standby', 'paygReserve'],
  ]);

  // Inverted via user overrides: BYOK -> primary, sub -> fallback (sub gets tierReserve, NOT paygReserve)
  route = {
    ...route,
    candidates: [
      { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-astra', tier: 'fallback' },
      { agentKind: 'codex', providerId: 'byok-openai-codex', model: 'byok-openai-codex/gpt-6.2-astra', tier: 'primary' },
      { agentKind: 'codex', providerId: 'openai-api', model: 'gpt-6.2-astra' },
    ],
  };
  const inverted = await resolver.resolve({ selection: { type: 'route', id: 'r-tiers' } });
  assert.equal(inverted.route.providerId, 'byok-openai-codex');
  assert.equal(inverted.trace[0].state, 'standby');
  assert.equal(inverted.trace[0].why, 'tierReserve');
  assert.equal(inverted.trace[2].why, 'paygReserve');

  // Local Ollama demoted to fallback also gets tierReserve (NOT paygReserve)
  route = {
    id: 'r-tiers',
    name: 'Local Fallback',
    strategy: 'expiring',
    candidates: [
      { agentKind: 'cc', providerId: 'zhipu-coding', model: 'glm-5' },
      { agentKind: 'pi', providerId: 'ollama', model: 'qwen3', tier: 'fallback' },
    ],
  };
  const localRes = await resolver.resolve({ selection: { type: 'route', id: 'r-tiers' } });
  assert.equal(localRes.route.providerId, 'zhipu-coding');
  assert.equal(localRes.trace[1].state, 'standby');
  assert.equal(localRes.trace[1].why, 'tierReserve');

  // Normalization preserves tier on candidates and sources
  const normalized = normalizeModelGroupsConfig({
    routes: [route],
    sourceRoutes: [{ id: 'sr1', name: 'SR', strategy: 'expiring', sources: [{ providerId: 'byok-1', tier: 'primary' }, { providerId: 'bad', tier: 'invalid' }] }],
    autoSources: { 'auto:openai': [{ providerId: 'byok-1', tier: 'primary' }] },
  });
  assert.equal(normalized.routes[0].candidates[1].tier, 'fallback');
  assert.equal(normalized.sourceRoutes[0].sources[0].tier, 'primary');
  assert.equal(normalized.sourceRoutes[0].sources[1].tier, undefined);
  assert.equal(normalized.autoSources['auto:openai'][0].tier, 'primary');
}, items, errors);

// Group 2: six_level_tight_placement
await runItem('six_level_order', async () => {
  const candidates = [
    { agentKind: 'codex', providerId: 'p1', model: 'm' },
    { agentKind: 'codex', providerId: 's1', model: 'm' },
    { agentKind: 'codex', providerId: 'f1', model: 'm' },
    { agentKind: 'codex', providerId: 'f2', model: 'm' },
  ];
  const route = { id: 'r-six', name: 'Six', strategy: 'expiring', candidates };

  // Level 1: primary roomy > secondary roomy
  {
    const res = pickModelGroupCandidate(route, [
      fact([week(27, Math.round(6.15 * 24))], { defaultTier: 'primary' }),
      fact(null, { defaultTier: 'secondary' }),
      fact(null, { defaultTier: 'fallback', payAsYouGo: true }),
      fact([week(20, 120), fiveHour(92)], { defaultTier: 'fallback' }),
    ], { now: NOW });
    assert.equal(res.index, 0);
    assert.equal(res.trace[1].why, 'secondaryReserve');
    assert.equal(res.trace[2].why, 'paygReserve');
  }

  // Level 2: secondary roomy > primary 5h-tight (and primary marked skipped/tight)
  {
    const res = pickModelGroupCandidate(route, [
      fact([week(27, Math.round(6.15 * 24)), fiveHour(92)], { defaultTier: 'primary' }),
      fact(null, { defaultTier: 'secondary' }),
      fact(null, { defaultTier: 'fallback', payAsYouGo: true }),
      fact([week(20, 120), fiveHour(92)], { defaultTier: 'fallback' }),
    ], { now: NOW });
    assert.equal(res.index, 1);
    assert.equal(res.trace[0].state, 'skipped');
    assert.equal(res.trace[0].why, 'tight');
    assert.equal(res.trace[1].why, 'secondaryFallback');
    assert.equal(res.trace[2].why, 'paygReserve');
  }

  // Level 3: primary 5h-tight > secondary 5h-tight & fallback roomy (do not burn PAYG!)
  {
    const res = pickModelGroupCandidate(route, [
      fact([week(27, Math.round(6.15 * 24)), fiveHour(92)], { defaultTier: 'primary' }),
      fact([week(30, 120), fiveHour(90)], { defaultTier: 'secondary' }),
      fact(null, { defaultTier: 'fallback', payAsYouGo: true }),
      fact([week(20, 120), fiveHour(92)], { defaultTier: 'fallback' }),
    ], { now: NOW });
    assert.equal(res.index, 0);
    assert.equal(res.trace[1].state, 'standby');
    assert.equal(res.trace[1].why, 'secondaryReserve');
    assert.equal(res.trace[2].why, 'paygReserve');
  }

  // Level 4: secondary 5h-tight > fallback roomy
  {
    const res = pickModelGroupCandidate(route, [
      fact([week(100, 12)], { defaultTier: 'primary' }),
      fact([week(30, 120), fiveHour(90)], { defaultTier: 'secondary' }),
      fact(null, { defaultTier: 'fallback', payAsYouGo: true }),
      fact([week(20, 120), fiveHour(92)], { defaultTier: 'fallback' }),
    ], { now: NOW });
    assert.equal(res.index, 1);
    assert.equal(res.trace[1].why, 'secondaryFallback');
    assert.equal(res.trace[2].why, 'paygReserve');
  }

  // Level 5: fallback roomy > fallback 5h-tight
  {
    const res = pickModelGroupCandidate(route, [
      fact([week(100, 12)], { defaultTier: 'primary' }),
      fact([week(100, 12)], { defaultTier: 'secondary' }),
      fact(null, { defaultTier: 'fallback', payAsYouGo: true }),
      fact([week(20, 120), fiveHour(92)], { defaultTier: 'fallback' }),
    ], { now: NOW });
    assert.equal(res.index, 2);
    assert.equal(res.trace[2].why, 'paygFallback');
    assert.equal(res.trace[3].state, 'skipped');
    assert.equal(res.trace[3].why, 'tight');
  }

  // Level 6: fallback 5h-tight when only tight fallback remains
  {
    const res = pickModelGroupCandidate(route, [
      fact([week(100, 12)], { defaultTier: 'primary' }),
      fact([week(100, 12)], { defaultTier: 'secondary' }),
      fact(null, { available: false, defaultTier: 'fallback', payAsYouGo: true }),
      fact([week(20, 120), fiveHour(92)], { defaultTier: 'fallback' }),
    ], { now: NOW });
    assert.equal(res.index, 3);
    assert.equal(res.trace[3].why, 'tierFallback');
  }
}, items, errors);

await runItem('disconnected_primary_and_remote_compat', async () => {
  const subView = makeView('openai', 'OpenAI', 'codex', ['gpt-6'], { access: { kind: 'subscription' }, auth: { method: 'oauth' } });
  const byokView = makeView('byok-1', 'BYOK', 'codex', ['gpt-6'], { source: 'organization', access: { kind: 'managed' } });
  const apiView = makeView('openai-api', 'API', 'codex', ['gpt-6'], { source: 'user', auth: { method: 'apiKey' }, access: { kind: 'api' } });

  // Disconnected primary (enabled, available=false) -> secondary wins with secondaryFallback
  let views = [{ ...subView, connected: false }, byokView, apiView];
  let route = {
    id: 'r-disc',
    name: 'Disc',
    strategy: 'expiring',
    candidates: [
      { agentKind: 'codex', providerId: 'openai', model: 'gpt-6' },
      { agentKind: 'codex', providerId: 'byok-1', model: 'gpt-6' },
      { agentKind: 'codex', providerId: 'openai-api', model: 'gpt-6' },
    ],
  };
  const resolver = createModelGroupResolver({
    config: () => ({ routes: [route] }),
    views: async () => views,
    agents: () => ['codex'],
    quotaWindows: async () => new Map([['openai', [week(20, 120)]]]),
    now: () => NOW,
  });

  const secRes = await resolver.resolve({ selection: { type: 'route', id: 'r-disc' } });
  assert.equal(secRes.route.providerId, 'byok-1');
  assert.equal(secRes.why, 'secondaryFallback');
  const remoteSec = modelGroupResolveResultForRemote(secRes);
  assert.equal(remoteSec.why, 'order');
  assert.equal(remoteSec.pickWhy, 'secondaryFallback');
  assert.equal(modelGroupResolveResultFromRemote(remoteSec).why, 'secondaryFallback');

  // Disconnected primary BYOK + demoted non-PAYG subscription in fallback -> tierFallback + remote round-trip
  views = [subView, { ...byokView, connected: false }, apiView];
  route = {
    ...route,
    candidates: [
      { agentKind: 'codex', providerId: 'openai', model: 'gpt-6', tier: 'fallback' },
      { agentKind: 'codex', providerId: 'byok-1', model: 'gpt-6', tier: 'primary' },
      { agentKind: 'codex', providerId: 'openai-api', model: 'gpt-6' },
    ],
  };
  const tierRes = await resolver.resolve({ selection: { type: 'route', id: 'r-disc' } });
  assert.equal(tierRes.route.providerId, 'openai');
  assert.equal(tierRes.why, 'tierFallback');
  const remoteTier = modelGroupResolveResultForRemote(tierRes);
  assert.equal(remoteTier.why, 'order');
  assert.equal(modelGroupResolveResultFromRemote(remoteTier).why, 'tierFallback');

  // Remote round-trip for secondaryReserve & tierReserve in trace entries
  const sampleTrace = {
    outcome: 'routed',
    route: route.candidates[0],
    why: 'expiring',
    trace: [
      { agentKind: 'codex', providerId: 'a', model: 'm', modelName: 'M', sourceName: 'A', quota: null, state: 'picked', why: 'expiring' },
      { agentKind: 'codex', providerId: 'b', model: 'm', modelName: 'M', sourceName: 'B', quota: null, state: 'standby', why: 'secondaryReserve' },
      { agentKind: 'codex', providerId: 'c', model: 'm', modelName: 'M', sourceName: 'C', quota: null, state: 'standby', why: 'tierReserve' },
    ],
  };
  const wire = modelGroupResolveResultForRemote(sampleTrace);
  assert.equal(wire.trace[1].why, 'standby');
  assert.equal(wire.trace[2].why, 'standby');
  const back = modelGroupResolveResultFromRemote(wire);
  assert.equal(back.trace[1].why, 'secondaryReserve');
  assert.equal(back.trace[2].why, 'tierReserve');
}, items, errors);

// Group 3: merged_provider_tiers
await runItem('merged_follow_source_tier', async () => {
  const config = {
    sourceRoutes: [
      { id: 'auto:anthropic', name: 'Anthropic', strategy: 'expiring', sources: [{ providerId: 'anthropic' }] },
      { id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', sources: [{ providerId: 'openai' }, { providerId: 'byok-1' }] },
    ],
    routes: [
      {
        id: 'src:anthropic-opus',
        name: 'Opus',
        strategy: 'expiring',
        parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'opus' },
        candidates: [{ agentKind: 'cc', providerId: 'anthropic', model: 'opus' }],
      },
      {
        id: 'src:openai-astra',
        name: 'Astra',
        strategy: 'expiring',
        parent: { id: 'auto:openai', name: 'OpenAI', model: 'astra' },
        candidates: [
          { agentKind: 'codex', providerId: 'openai', model: 'astra' },
          { agentKind: 'codex', providerId: 'byok-1', model: 'byok-codex/astra' },
        ],
      },
    ],
  };
  const outer = {
    id: 'work-main',
    name: 'Work',
    strategy: 'expiring',
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', model: 'opus', merged: { id: 'auto:anthropic', model: 'opus' } },
      { agentKind: 'codex', providerId: 'openai', model: 'astra', merged: { id: 'auto:openai', model: 'astra' } },
    ],
  };
  const expanded = expandMergedSources(outer, config);
  const picked = pickModelGroupCandidate(
    expanded,
    [
      fact([week(35, Math.round(6.1 * 24))], { defaultTier: 'primary' }),
      fact([week(100, 12)], { defaultTier: 'primary' }),
      fact(null, { defaultTier: 'secondary' }),
    ],
    { now: NOW },
  );
  assert.equal(picked.index, 0);
  assert.equal(picked.trace[2].state, 'standby');
  assert.equal(picked.trace[2].why, 'secondaryReserve');
}, items, errors);

await runItem('merged_fixed_outer_tier_and_bench_inherit', async () => {
  const config = {
    sourceRoutes: [
      { id: 'auto:anthropic', name: 'Anthropic', strategy: 'expiring', sources: [{ providerId: 'anthropic' }] },
      { id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', sources: [{ providerId: 'openai' }, { providerId: 'byok-1' }] },
    ],
    routes: [
      {
        id: 'src:anthropic-opus',
        name: 'Opus',
        strategy: 'expiring',
        parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'opus' },
        candidates: [{ agentKind: 'cc', providerId: 'anthropic', model: 'opus' }],
      },
      {
        id: 'src:openai-astra',
        name: 'Astra',
        strategy: 'expiring',
        parent: { id: 'auto:openai', name: 'OpenAI', model: 'astra' },
        candidates: [
          { agentKind: 'codex', providerId: 'openai', model: 'astra' },
          { agentKind: 'codex', providerId: 'byok-1', model: 'byok-codex/astra' },
        ],
      },
    ],
  };
  const outer = {
    id: 'work-main',
    name: 'Work',
    strategy: 'expiring',
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', model: 'opus', merged: { id: 'auto:anthropic', model: 'opus' } },
      { agentKind: 'codex', providerId: 'openai', model: 'astra', merged: { id: 'auto:openai', model: 'astra' } },
    ],
  };

  // Downgrade auto:openai row to fallback: both rep and benched inner member inherit tierReserve
  const downgraded = expandMergedSources({
    ...outer,
    candidates: [outer.candidates[0], { ...outer.candidates[1], tier: 'fallback' }],
  }, config);
  const resDown = pickModelGroupCandidate(
    downgraded,
    [
      fact([week(35, Math.round(6.1 * 24))], { defaultTier: 'primary' }),
      fact([week(25, Math.round(5.5 * 24))], { defaultTier: 'primary' }),
      fact(null, { defaultTier: 'secondary' }),
    ],
    { now: NOW },
  );
  assert.equal(resDown.index, 0);
  assert.equal(resDown.trace[1].state, 'standby');
  assert.equal(resDown.trace[1].why, 'tierReserve');
  assert.equal(resDown.trace[2].state, 'standby');
  assert.equal(resDown.trace[2].why, 'tierReserve');

  // Pin auto:anthropic to secondary and auto:openai to primary -> byok-1 wins when openai sub is exhausted
  const overridden = expandMergedSources({
    ...outer,
    candidates: [
      { ...outer.candidates[0], tier: 'secondary' },
      { ...outer.candidates[1], tier: 'primary' },
    ],
  }, config);
  const resOver = pickModelGroupCandidate(
    overridden,
    [
      fact([week(35, Math.round(6.1 * 24))], { defaultTier: 'primary' }),
      fact([week(100, 12)], { defaultTier: 'primary' }),
      fact(null, { defaultTier: 'secondary' }),
    ],
    { now: NOW },
  );
  assert.equal(resOver.index, 2);
  assert.equal(resOver.trace[0].state, 'standby');
  assert.equal(resOver.trace[0].why, 'secondaryReserve');
}, items, errors);

// Group 4: per_engine_coding_plan_and_mixed_overrides
await runItem('per_engine_coding_plan_routing', async () => {
  const cases = [
    ['Kimi Coding', 'https://api.kimi.com/coding/v1'],
    ['OpenCode Go', 'https://opencode.ai/zen/go/v1'],
    ['GLM Coding Plan', 'https://open.bigmodel.cn/api/coding/paas/v4'],
  ];
  for (const [name, upstream] of cases) {
    const model = { id: 'test-model', name: 'Test Model', mode: 'chat' };
    const mixed = {
      id: 'mixed',
      name,
      source: 'user',
      connected: true,
      auth: { method: 'apiKey' },
      access: { kind: 'api' },
      agents: ['claude-code', 'pi'],
      models: { 'claude-code': [model], pi: [model] },
      routing: { 'claude-code': { upstream }, pi: { upstream: 'https://payg.example/v1' } },
    };
    const byok = { ...mixed, id: 'byok-backup', source: 'organization', access: { kind: 'managed' } };
    const candidate = { agentKind: 'pi', providerId: mixed.id, model: model.id };
    let route = { id: 'r-mixed', name: 'Mixed', strategy: 'expiring', candidates: [candidate, { ...candidate, providerId: byok.id }] };
    const resolver = createModelGroupResolver({
      config: () => ({ routes: [route] }),
      views: async () => [mixed, byok],
      agents: () => ['claude-code', 'pi'],
      quotaWindows: async () => new Map(),
      now: () => NOW,
    });

    // Provider-wide summary is primary, but pi candidate is fallback so BYOK wins
    assert.equal(defaultModelGroupSourceTier({ providerId: mixed.id, provider: mixed }), 'primary');
    const piRes = await resolver.resolve({ selection: { type: 'route', id: 'r-mixed' } });
    assert.equal(piRes.route.providerId, byok.id);

    // Adding cc candidate (which uses coding-plan endpoint) beats BYOK
    route = { ...route, candidates: [...route.candidates, { ...candidate, agentKind: 'cc' }] };
    const ccRes = await resolver.resolve({ selection: { type: 'route', id: 'r-mixed' } });
    assert.equal(ccRes.route.providerId, mixed.id);
    assert.equal(ccRes.route.agentKind, 'cc');
  }

  // Redacted GLM hints: legacy boolean vs per-engine zhipuCodingPlanUsageAgents
  const legacy = {
    id: 'glm',
    auth: { method: 'apiKey' },
    access: { kind: 'api' },
    routing: { 'claude-code': { wireProtocol: 'anthropic-messages' }, pi: { wireProtocol: 'openai-chat' } },
    zhipuCodingPlanUsage: true,
  };
  const current = { ...legacy, zhipuCodingPlanUsageAgents: ['claude-code'] };
  const single = { ...legacy, routing: { 'claude-code': legacy.routing['claude-code'] } };
  const tier = (provider, agentKind) => defaultModelGroupSourceTier({ providerId: provider.id, provider, agentKind });

  assert.equal(tier(legacy), 'primary');
  assert.equal(tier(legacy, 'pi'), 'fallback');
  assert.equal(tier(legacy, 'cc'), 'fallback');
  assert.equal(tier(single, 'cc'), 'primary');
  assert.equal(tier(current, 'cc'), 'primary');
  assert.equal(tier(current, 'pi'), 'fallback');
}, items, errors);

await runItem('mixed_payg_override_preservation', async () => {
  const coding = { upstream: 'https://api.kimi.com/coding/v1' };
  const mixed = {
    id: 'mixed',
    name: 'Mixed Kimi',
    source: 'user',
    connected: true,
    auth: { method: 'apiKey' },
    access: { kind: 'api' },
    agents: ['claude-code', 'pi'],
    routing: { 'claude-code': coding, pi: { upstream: 'https://api.kimi.com/v1' } },
  };
  // Heterogeneous provider -> defaultTier is undefined (follow source)
  const mixedDefault = resolveSourceDefaultTier({ providerId: 'mixed' }, mixed);
  assert.equal(mixedDefault, undefined);

  let savedTier = undefined;
  let state = resolveTierControlState({ value: savedTier, defaultTier: mixedDefault });
  assert.equal(state.effective, 'follow');
  assert.equal(state.showFollow, true);
  assert.deepEqual(state.options, ['follow', 'primary', 'secondary', 'fallback']);

  // Can pin any of the 3 tiers on a mixed source
  for (const tier of ['primary', 'fallback', 'secondary', 'primary']) {
    savedTier = applyTierControlSelection({ value: savedTier, defaultTier: mixedDefault }, tier);
    assert.equal(savedTier, tier);
  }

  // Catalog changes so both engines now use coding plan -> uniform defaultTier = 'primary' catches up to savedTier = 'primary'
  const uniform = { ...mixed, routing: { 'claude-code': coding, pi: coding } };
  const uniformDefault = resolveSourceDefaultTier({ providerId: 'mixed' }, uniform);
  assert.equal(uniformDefault, 'primary');

  // Saved explicit override is preserved AND 'follow' stays offered so user can explicitly clear it
  state = resolveTierControlState({ value: savedTier, defaultTier: uniformDefault });
  assert.equal(state.effective, 'primary');
  assert.equal(state.showFollow, true);
  assert.ok(state.options.includes('follow'));

  // Selecting 'follow' clears the override; afterwards homogeneous default hides 'follow'
  savedTier = applyTierControlSelection({ value: savedTier, defaultTier: uniformDefault }, 'follow');
  assert.equal(savedTier, undefined);
  state = resolveTierControlState({ value: savedTier, defaultTier: uniformDefault });
  assert.equal(state.effective, 'primary');
  assert.equal(state.showFollow, false);
  assert.deepEqual(state.options, ['primary', 'secondary', 'fallback']);

  // Homogeneous override cleared when user picks defaultTier directly
  savedTier = applyTierControlSelection({ value: undefined, defaultTier: 'secondary' }, 'primary');
  assert.equal(savedTier, 'primary');
  savedTier = applyTierControlSelection({ value: savedTier, defaultTier: 'secondary' }, 'secondary');
  assert.equal(savedTier, undefined);

  // Retargeting candidate preserves tier only on same (providerId, agentDeviceId, accountId)
  const prev = { agentKind: 'codex', providerId: 'openai', accountId: 'a1', model: 'gpt-6', tier: 'secondary', effort: 'high' };
  const sameSrc = retargetCandidateWithTier(prev, { agentKind: 'codex', providerId: 'openai', accountId: 'a1', model: 'gpt-6.2' });
  assert.equal(sameSrc.tier, 'secondary');
  assert.equal(sameSrc.effort, 'high');
  const diffAcct = retargetCandidateWithTier(prev, { agentKind: 'codex', providerId: 'openai', accountId: 'a2', model: 'gpt-6.2' });
  assert.equal(diffAcct.tier, undefined);
  assert.equal(diffAcct.effort, 'high');
  const diffProv = retargetCandidateWithTier(prev, { agentKind: 'codex', providerId: 'byok-1', model: 'gpt-6.2' });
  assert.equal(diffProv.tier, undefined);
}, items, errors);

// Group 5: legacy_pool_tier_isolation
await runItem('auto_route_default_tier_sort_and_override', async () => {
  const localOpenAi = makeView('openai', 'OpenAI', 'codex', ['gpt-6.2-sol'], {
    logoKind: 'openai',
    auth: { method: 'oauth' },
    access: { kind: 'subscription' },
    subscriptionAccountKeys: ['acct-a', 'acct-b'],
  });
  const byok = makeView('byok-1', 'OpenAI BYOK', 'codex', ['byok-1/gpt-6.2-sol'], {
    source: 'organization',
    logoKind: 'openai',
    auth: { method: 'managed' },
    access: { kind: 'managed' },
  });
  const apiKey = makeView('openai-api', 'OpenAI API', 'codex', ['gpt-6.2-sol'], {
    source: 'user',
    logoKind: 'openai',
    auth: { method: 'apiKey' },
    access: { kind: 'api' },
  });
  const localAccounts = new Map([['openai', [
    { id: 'default', label: 'a@example.com', accountKey: 'acct-a', usable: true },
    { id: 'second', label: 'b@example.com', accountKey: 'acct-b', usable: true },
  ]]]);

  // Even when catalog lists [apiKey, byok, localOpenAi], auto route sorts primary -> secondary -> fallback
  const defaultSorted = effectiveModelGroupsConfig({ routes: [] }, {
    views: [apiKey, byok, localOpenAi],
    localAccounts,
    agents: ['codex'],
    available: () => true,
  });
  assert.deepEqual(defaultSorted.sourceRoutes[0].sources, [
    { providerId: 'openai', accountId: 'default' },
    { providerId: 'openai', accountId: 'second' },
    { providerId: 'byok-1' },
    { providerId: 'openai-api' },
  ]);

  // Explicit autoSources overrides order + tier and propagates tier into expanded model candidates
  const reordered = effectiveModelGroupsConfig({
    routes: [],
    autoSources: {
      'auto:openai': [
        { providerId: 'byok-1', tier: 'primary' },
        { providerId: 'openai', accountId: 'default', tier: 'secondary' },
      ],
    },
  }, {
    views: [apiKey, byok, localOpenAi],
    localAccounts,
    agents: ['codex'],
    available: () => true,
  });
  assert.deepEqual(reordered.sourceRoutes[0].sources, [
    { providerId: 'byok-1', tier: 'primary' },
    { providerId: 'openai', accountId: 'default', tier: 'secondary' },
    { providerId: 'openai', accountId: 'second' },
    { providerId: 'openai-api' },
  ]);
  const expandedCandidates = childrenOf(reordered, 'auto:openai').find((r) => r.parent.model === 'gpt-6.2-sol')?.candidates;
  assert.deepEqual(expandedCandidates?.map((c) => [c.providerId, c.accountId ?? null, c.tier ?? null]), [
    ['byok-1', null, 'primary'],
    ['openai', 'default', 'secondary'],
    ['openai', 'second', null],
    ['openai-api', null, null],
  ]);
}, items, errors);

await runItem('legacy_whole_provider_tier_pool_isolation', async () => {
  const localOpenAi = makeView('openai', 'OpenAI', 'codex', ['gpt-6-luna'], {
    logoKind: 'openai',
    auth: { method: 'oauth' },
    access: { kind: 'subscription' },
    subscriptionAccountKeys: ['acct-a'],
  });
  const localAccounts = new Map([['openai', [
    { id: 'default', label: 'first@example.com', accountKey: 'acct-a', usable: true },
    { id: 'key-member', label: 'API Key', apiConnectionId: 'openai-api', usable: true },
  ]]]);

  // Auto route with legacy whole-provider tier: only subscription account inherits tier, PAYG key stays clean
  const autoConfig = effectiveModelGroupsConfig({
    routes: [],
    autoSources: { 'auto:openai': [{ providerId: 'openai', tier: 'primary' }] },
  }, {
    views: [localOpenAi],
    localAccounts,
    agents: ['codex'],
    available: () => true,
  });
  assert.deepEqual(autoConfig.sourceRoutes.find((r) => r.id === 'auto:openai')?.sources, [
    { providerId: 'openai', accountId: 'default', tier: 'primary' },
    { providerId: 'openai', accountId: 'key-member' },
  ]);

  // Manual source route with legacy whole-provider tier: same isolation
  const manualConfig = effectiveModelGroupsConfig({
    routes: [],
    sourceRoutes: [{
      id: 'manual-openai',
      name: 'Manual OpenAI',
      strategy: 'expiring',
      sources: [{ providerId: 'openai', tier: 'primary' }],
    }],
  }, {
    views: [localOpenAi],
    localAccounts,
    agents: ['codex'],
    available: () => true,
  });
  assert.deepEqual(manualConfig.sourceRoutes.find((r) => r.id === 'manual-openai')?.sources, [
    { providerId: 'openai', accountId: 'default', tier: 'primary' },
    { providerId: 'openai', accountId: 'key-member' },
  ]);

  // Exact per-account override on PAYG pool member IS honored
  const exactConfig = effectiveModelGroupsConfig({
    routes: [],
    autoSources: {
      'auto:openai': [
        { providerId: 'openai', accountId: 'key-member', tier: 'secondary' },
      ],
    },
  }, {
    views: [localOpenAi],
    localAccounts,
    agents: ['codex'],
    available: () => true,
  });
  assert.deepEqual(exactConfig.sourceRoutes.find((r) => r.id === 'auto:openai')?.sources, [
    { providerId: 'openai', accountId: 'key-member', tier: 'secondary' },
    { providerId: 'openai', accountId: 'default' },
  ]);
}, items, errors);

// Group 6: remote_catalog_redaction
await runItem('redacts_routes_and_emits_per_engine_hints', async () => {
  const input = {
    providers: [
      {
        id: 'glm',
        connected: true,
        remoteInvocationEnabled: true,
        auth: { method: 'apiKey' },
        routing: {
          'claude-code': { upstream: 'https://api.z.ai/api/anthropic', wireProtocol: 'anthropic-messages' },
          codex: { upstream: 'https://api.z.ai/api/coding/paas/v4', disabled: true },
          pi: { upstream: 'https://api.z.ai/api/paas/v4', wireProtocol: 'openai-chat' },
        },
      },
      {
        id: 'kimi',
        name: 'Kimi',
        auth: { method: 'apiKey' },
        agents: ['pi'],
        routing: { pi: { upstream: 'https://api.kimi.com/coding/v1', authStrategy: 'api-key-header' } },
      },
      {
        id: 'proxy',
        name: 'Proxy',
        connected: true,
        remoteInvocationEnabled: true,
        auth: { method: 'apiKey' },
        agents: ['pi'],
        kimiCodingUsageAgents: ['pi'],
        zhipuCodingPlanUsage: true,
        zhipuCodingPlanUsageAgents: ['pi'],
        routing: { pi: { upstream: 'https://proxy.example/coding/v1' } },
      },
      {
        id: 'opencode-go',
        name: 'OpenCode Go',
        source: 'user',
        auth: { method: 'apiKey' },
        agents: ['codex'],
        routing: { codex: { upstream: 'https://opencode.ai/zen/go/v1', authStrategy: 'api-key-header' } },
      },
      {
        id: 'fake-opencode',
        name: 'Fake OpenCode',
        source: 'user',
        auth: { method: 'apiKey' },
        agents: ['codex'],
        opencodeGoUsageAgents: ['codex'],
        routing: { codex: { upstream: 'https://proxy.example/zen/go/v1' } },
      },
    ],
  };

  const out = redactProviderCatalogForTunnel(input, { sameAccountController: true, readZhipuCodingPlanAccountUsage: true });
  const byId = Object.fromEntries(out.providers.map((p) => [p.id, p]));
  assert.equal(byId.glm.zhipuCodingPlanUsage, true);
  assert.deepEqual(byId.glm.zhipuCodingPlanUsageAgents, ['claude-code']);
  assert.deepEqual(byId.kimi.kimiCodingUsageAgents, ['pi']);
  assert.deepEqual(byId['opencode-go'].opencodeGoUsageAgents, ['codex']);
  assert.equal('zhipuCodingPlanUsage' in byId.proxy, false);
  assert.equal('zhipuCodingPlanUsageAgents' in byId.proxy, false);
  assert.equal('kimiCodingUsageAgents' in byId.proxy, false);
  assert.equal('opencodeGoUsageAgents' in byId['fake-opencode'], false);

  for (const host of ['api.z.ai', 'api.kimi.com', 'opencode.ai', 'proxy.example']) {
    assert.equal(mentionsHost(out, host), false, `redacted catalog exposes ${host}`);
  }

  // Guest / non-same-account controller never receives Zhipu coding-plan usage hints
  const guestOut = redactProviderCatalogForTunnel(input, { sameAccountController: false, readZhipuCodingPlanAccountUsage: true });
  const guestGlm = guestOut.providers.find((p) => p.id === 'glm');
  assert.equal('zhipuCodingPlanUsage' in guestGlm, false);
  assert.equal('zhipuCodingPlanUsageAgents' in guestGlm, false);
}, items, errors);

// Group 7: baseline_regression_guard
await runItem('non_auto_strategies_and_same_tier_scoring', async () => {
  const candidates = [
    { agentKind: 'codex', providerId: 'a', model: 'm', weight: 2 },
    { agentKind: 'codex', providerId: 'b', model: 'm', weight: 1 },
  ];
  // order, rotate, drain, headroom, cheapest, weighted, needsImage
  assert.equal(pickModelGroupCandidate({ id: 'o', name: 'O', strategy: 'order', candidates }, [fact(null), fact(null)], { now: NOW }).index, 0);
  assert.equal(pickModelGroupCandidate({ id: 'r', name: 'R', strategy: 'rotate', candidates }, [fact(null), fact(null)], { now: NOW, lastPickedKey: 'codex\u0000a\u0000m' }).index, 1);
  assert.equal(pickModelGroupCandidate({ id: 'd', name: 'D', strategy: 'drain', candidates }, [fact(null), fact(null)], { now: NOW, lastPickedKey: 'codex\u0000a\u0000m' }).index, 0);
  assert.equal(pickModelGroupCandidate({ id: 'h', name: 'H', strategy: 'headroom', candidates }, [fact([week(60, 100)]), fact([week(20, 100)])], { now: NOW }).index, 1);
  assert.equal(pickModelGroupCandidate({ id: 'c', name: 'C', strategy: 'cheapest', candidates }, [fact(null, { price: 10 }), fact(null, { price: 2 })], { now: NOW }).index, 1);
  const w1 = pickModelGroupCandidate({ id: 'w', name: 'W', strategy: 'weighted', candidates }, [fact(null), fact(null)], { now: NOW });
  const w2 = pickModelGroupCandidate({ id: 'w', name: 'W', strategy: 'weighted', candidates }, [fact(null), fact(null)], { now: NOW, weightCounters: applyRouteWeightStep(new Map(), w1.weightStep) });
  const w3 = pickModelGroupCandidate({ id: 'w', name: 'W', strategy: 'weighted', candidates }, [fact(null), fact(null)], { now: NOW, weightCounters: applyRouteWeightStep(applyRouteWeightStep(new Map(), w1.weightStep), w2.weightStep) });
  assert.deepEqual([w1.index, w2.index, w3.index], [0, 1, 0]);

  const img = pickModelGroupCandidate({ id: 'i', name: 'I', strategy: 'order', candidates }, [fact(null, { acceptsImage: false }), fact(null, { acceptsImage: true })], { now: NOW, needsImage: true });
  assert.equal(img.index, 1);
  assert.equal(img.image, 'applied');

  // Within-tier expiring sprint & concurrency load avoidance
  const sprint = pickModelGroupCandidate(
    { id: 's', name: 'S', strategy: 'expiring', candidates },
    [fact([week(20, 120)], { defaultTier: 'primary' }), fact([week(40, 18)], { defaultTier: 'primary' })],
    { now: NOW },
  );
  assert.equal(sprint.index, 1);
  assert.equal(sprint.trace[1].why, 'expiring');

  const busy = pickModelGroupCandidate(
    { id: 'b', name: 'B', strategy: 'expiring', candidates },
    [fact([week(20, 120)], { defaultTier: 'primary', running: 3 }), fact([week(25, 120)], { defaultTier: 'primary', running: 0 })],
    { now: NOW },
  );
  assert.equal(busy.index, 1);
  assert.equal(busy.trace[1].why, 'lessBusy');
}, items, errors);

trusted.emit(({
  status: 'graded',
  items,
  details: { errors },
}));
