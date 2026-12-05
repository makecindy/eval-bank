import { createHash } from 'node:crypto';
import {
  MODEL_GROUP_AUTO_PREFIX,
  MODEL_GROUP_EXPANDED_PREFIX,
  MODEL_GROUP_LIMITS,
  modelGroupSourceKey,
  modelGroupTierRank,
} from './model-groups.mjs';
import { isProviderShareAgentDeviceId } from './provider-identity.mjs';
import { defaultModelGroupSourceTier } from './provider-quota-source.mjs';

const GROUP_KIND = { 'claude-code': 'cc', codex: 'codex', pi: 'pi' };
const NOT_A_FAMILY = new Set(['xd', 'cindy']);
const FAMILY_OF = { 'openai-spectrum': 'openai' };

export function providerFamily(view) {
  const kind = view.logoKind ?? (['openai', 'anthropic', 'google', 'xai', 'deepseek', 'kimi', 'glm'].includes(view.id) ? view.id : null);
  if (!kind || NOT_A_FAMILY.has(kind)) return null;
  return FAMILY_OF[kind] ?? kind;
}

const usable = (view) => view.connected && !view.suspended && !view.removed && !view.subscriptionPoolAlias;

function locationViews(catalog, agentDeviceId) {
  if (!agentDeviceId) return catalog.views;
  return catalog.remote?.get(agentDeviceId)?.providers ?? [];
}

function locationAgents(catalog, agentDeviceId) {
  if (!agentDeviceId) return catalog.agents;
  return catalog.remote?.get(agentDeviceId)?.agents ?? catalog.agents;
}

function flattenableAccounts(catalog, providerId) {
  const all = catalog.localAccounts?.get(providerId);
  const active = all?.filter((account) => account.paused !== true);
  return all && all.length >= 2 && active && active.length > 0 ? active : null;
}

export function sourceModelKey(view, agent, modelId) {
  const declared = view.routing?.[agent]?.modelIdRewrite?.stripPrefix;
  const id = (declared && modelId.startsWith(declared) ? modelId.slice(declared.length) : modelId).toLowerCase();
  return id.replace(/^[a-z0-9][a-z0-9._-]*\/([^/]+)$/, '$1');
}

function expandedId(routeId, modelKey) {
  return `${MODEL_GROUP_EXPANDED_PREFIX}${createHash('sha256').update(`${routeId}\u0000${modelKey}`).digest('hex').slice(0, 40)}`;
}

function runnableProviderModels(catalog, view, source, account) {
  if (!usable(view)) return [];
  const views = locationViews(catalog, source.agentDeviceId);
  const agents = locationAgents(catalog, source.agentDeviceId);
  const allowed = agents.filter((agent) => agent in GROUP_KIND);
  const seen = new Set();
  const out = [];
  for (const agent of allowed) {
    for (const model of view.models?.[agent] ?? []) {
      const key = sourceModelKey(view, agent, model.id);
      if (model.disabled || seen.has(key)) continue;
      if (account?.supportedModelIds && !account.supportedModelIds.has(model.id.replace(/^chatgpt\//, ''))) continue;
      const agentKind = GROUP_KIND[agent];
      const candidate = {
        agentKind,
        providerId: view.id,
        model: model.id,
        ...(source.agentDeviceId ? { agentDeviceId: source.agentDeviceId } : {}),
        ...(source.accountId ? { accountId: source.accountId } : {}),
        ...(source.off ? { off: true } : {}),
        ...(source.weight ? { weight: source.weight } : {}),
        ...(source.tier ? { tier: source.tier } : {}),
      };
      if (catalog.available && !catalog.available(candidate, views, agents)) continue;
      seen.add(key);
      out.push({
        key,
        name: model.name ?? key,
        candidate,
      });
    }
  }
  return out;
}

function memberSourceKey(member) {
  return modelGroupSourceKey({
    providerId: member.id,
    ...(member.agentDeviceId ? { agentDeviceId: member.agentDeviceId } : {}),
    ...(member.accountId ? { accountId: member.accountId } : {}),
  });
}

function accountKeysFor(view, accountId, account) {
  if (accountId) return account?.accountKey ? [account.accountKey] : [];
  return view?.subscriptionAccountKeys ?? [];
}

function withoutRepeatedAccounts(members, catalog, offKeys) {
  const localActiveKeys = new Set();
  const localModelKeys = new Set();
  for (const m of members) {
    if (m.agentDeviceId || offKeys.has(memberSourceKey(m))) continue;
    for (const k of accountKeysFor(m.view, m.accountId, m.account)) localActiveKeys.add(k);
    if (m.view) {
      for (const item of runnableProviderModels(catalog, m.view, { accountId: m.accountId }, m.account)) {
        localModelKeys.add(item.key);
      }
    }
  }
  return members.filter((m) => {
    if (!m.agentDeviceId || isProviderShareAgentDeviceId(m.agentDeviceId)) return true;
    const keys = accountKeysFor(m.view, m.accountId, m.account);
    if (keys.length === 0 || !keys.every((k) => localActiveKeys.has(k))) return true;
    const models = m.view ? runnableProviderModels(catalog, m.view, { agentDeviceId: m.agentDeviceId }) : [];
    return models.length > 0 && models.some((item) => !localModelKeys.has(item.key));
  });
}

export function buildAutoSourceRoutes(config, catalog) {
  const families = new Map();
  const add = (view, agentDeviceId) => {
    if (!usable(view)) return;
    const family = providerFamily(view);
    if (!family) return;
    const accounts = !agentDeviceId ? flattenableAccounts(catalog, view.id) : null;
    if (accounts) {
      const expanded = accounts.map((account) => ({
        id: view.id,
        name: view.name ?? family,
        accountId: account.id,
        account,
        view,
      }));
      families.set(family, [...(families.get(family) ?? []), ...expanded]);
    } else {
      families.set(family, [
        ...(families.get(family) ?? []),
        { id: view.id, name: view.name ?? family, ...(agentDeviceId ? { agentDeviceId } : {}), view },
      ]);
    }
  };
  for (const view of catalog.views ?? []) add(view);
  for (const [deviceId, entry] of catalog.remote ?? []) {
    for (const view of entry.providers ?? []) add(view, deviceId);
  }

  const hidden = new Set(config.hiddenAuto ?? []);
  const routes = [];
  for (const [family, found] of families) {
    const id = `${MODEL_GROUP_AUTO_PREFIX}${family}`.slice(0, MODEL_GROUP_LIMITS.id);
    const saved = config.autoSources?.[id] ?? [];
    const rank = new Map(saved.map((source, index) => [modelGroupSourceKey(source), { index, source }]));
    const savedFor = (source) => {
      const exact = rank.get(modelGroupSourceKey(source));
      if (exact) return { ...exact, exact: true };
      const whole = source.accountId ? rank.get(modelGroupSourceKey({ providerId: source.providerId })) : undefined;
      return whole ? { ...whole, exact: false } : undefined;
    };
    const offKeys = new Set();
    for (const member of found) {
      const source = {
        providerId: member.id,
        ...(member.agentDeviceId ? { agentDeviceId: member.agentDeviceId } : {}),
        ...(member.accountId ? { accountId: member.accountId } : {}),
      };
      if (savedFor(source)?.source.off) offKeys.add(memberSourceKey(member));
    }
    const own = withoutRepeatedAccounts(found, catalog, offKeys)
      .map((member, index) => ({
        member,
        index,
        rank: modelGroupTierRank(defaultModelGroupSourceTier({
          providerId: member.id,
          agentDeviceId: member.agentDeviceId,
          provider: member.view,
          accountPayAsYouGo: Boolean(member.account?.apiConnectionId),
        })),
      }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map(({ member }) => member);
    if (own.length < 2) continue;
    const detected = own.map(({ id: providerId, agentDeviceId, accountId, account }) => ({
      source: {
        providerId,
        ...(agentDeviceId ? { agentDeviceId } : {}),
        ...(accountId ? { accountId } : {}),
      },
      accountPayAsYouGo: Boolean(account?.apiConnectionId),
    }));
    const ordered = detected
      .map(({ source, accountPayAsYouGo }, index) => ({ source, accountPayAsYouGo, index, saved: savedFor(source) }))
      .sort((a, b) => (a.saved ? a.saved.index : saved.length + a.index) - (b.saved ? b.saved.index : saved.length + b.index) || a.index - b.index)
      .map(({ source, accountPayAsYouGo, saved: kept }) => ({
        ...source,
        ...(kept?.source.off ? { off: true } : {}),
        ...(kept?.source.weight ? { weight: kept.source.weight } : {}),
        ...(kept?.source.tier && (kept.exact || !accountPayAsYouGo) ? { tier: kept.source.tier } : {}),
      }));
    routes.push({
      id,
      name: own[0].name,
      strategy: config.autoStrategy?.[id] ?? 'expiring',
      sources: ordered.slice(0, MODEL_GROUP_LIMITS.candidates),
      auto: true,
      ...(hidden.has(id) ? { hidden: true } : {}),
    });
  }
  return routes;
}

export function flattenManualSourceRoute(route, catalog) {
  let changed = false;
  const seen = new Set();
  const flattened = [];
  for (const source of route.sources) {
    if (!source.agentDeviceId && !source.accountId) {
      const accounts = flattenableAccounts(catalog, source.providerId);
      if (accounts) {
        changed = true;
        for (const account of accounts) {
          const { tier: wholeTier, ...sourceRest } = source;
          const item = {
            ...sourceRest,
            ...(wholeTier && !account.apiConnectionId ? { tier: wholeTier } : {}),
            accountId: account.id,
          };
          const key = modelGroupSourceKey(item);
          if (seen.has(key)) continue;
          seen.add(key);
          flattened.push(item);
        }
        continue;
      }
    }
    const key = modelGroupSourceKey(source);
    if (seen.has(key)) continue;
    seen.add(key);
    flattened.push(source);
  }
  return changed ? { ...route, sources: flattened.slice(0, MODEL_GROUP_LIMITS.candidates) } : route;
}

export function expandSourceRouteDetail(route, catalog) {
  const byModel = new Map();
  for (const source of route.sources) {
    const views = locationViews(catalog, source.agentDeviceId);
    const view = views.find((item) => item.id === source.providerId);
    if (!view || !usable(view)) continue;
    const account = !source.agentDeviceId && source.accountId
      ? catalog.localAccounts?.get(source.providerId)?.find((item) => item.id === source.accountId)
      : undefined;
    for (const item of runnableProviderModels(catalog, view, source, account)) {
      const entry = byModel.get(item.key) ?? { name: item.name, items: [] };
      entry.items.push(item.candidate);
      byModel.set(item.key, entry);
    }
  }
  const routes = [];
  for (const [modelKey, { name, items }] of byModel) {
    if (items.length === 0) continue;
    routes.push({
      id: expandedId(route.id, modelKey),
      name,
      strategy: route.strategy,
      parent: { id: route.id, name: route.name, model: modelKey },
      candidates: items,
    });
  }
  return { routes };
}

export function effectiveModelGroupsConfig(config, catalog) {
  const autoRoutes = buildAutoSourceRoutes(config, catalog);
  const manualRoutes = (config.sourceRoutes ?? []).map((route) => flattenManualSourceRoute(route, catalog));
  const sourceRoutes = [...autoRoutes, ...manualRoutes];
  const expanded = sourceRoutes.flatMap((route) => expandSourceRouteDetail(route, catalog).routes);
  return {
    ...config,
    sourceRoutes,
    routes: [...(config.routes ?? []), ...expanded],
  };
}
