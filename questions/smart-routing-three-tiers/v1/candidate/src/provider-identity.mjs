export const PLUGIN_ENGINE_PROVIDER_PREFIX = 'acp-plugin:';
export const PROVIDER_SHARE_AGENT_DEVICE_PREFIX = 'share:';

export function isByokProviderId(value) {
  return typeof value === 'string' && /^byok-[a-z0-9][a-z0-9-]{0,185}$/.test(value);
}

export function isOrganizationManagedProvider(provider) {
  return provider?.source === 'organization';
}

export function isProviderShareAgentDeviceId(value) {
  return typeof value === 'string' && value.startsWith(PROVIDER_SHARE_AGENT_DEVICE_PREFIX);
}

export function pluginEngineKeyFromProviderId(providerId) {
  if (!providerId || !providerId.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX)) return null;
  const key = providerId.slice(PLUGIN_ENGINE_PROVIDER_PREFIX.length);
  const separator = key.lastIndexOf(':');
  return separator > 0 && separator < key.length - 1 ? key : null;
}

/** Exact product scope, not brand/name matching. Never send a proxy's credential to Kimi. */
export function kimiCodingUsageEndpoint(upstream) {
  if (typeof upstream !== 'string' || !upstream) return null;
  try {
    const url = new URL(upstream);
    if (url.username || url.password || url.search || url.hash) return null;
    if (!['https://api.kimi.com', 'https://api.kimi.ai'].includes(url.origin)) return null;
    if (!['/coding', '/coding/', '/coding/v1', '/coding/v1/'].includes(url.pathname)) return null;
    return `${url.origin}/coding/v1/usages`;
  } catch {
    return null;
  }
}

export function isKimiCodingProvider(provider, agent) {
  if (!provider || !['apiKey', 'oauth'].includes(provider.auth?.method)) return false;
  if (
    provider.auth.method === 'oauth'
    && !['https://auth.kimi.com/api/oauth/token', 'https://auth.kimi.ai/api/oauth/token'].includes(
      provider.auth.oauth?.tokenUrl ?? '',
    )
  ) {
    return false;
  }
  return (agent ? [provider.routing?.[agent]] : Object.values(provider.routing ?? {})).some(
    (route) => route && !route.disabled && kimiCodingUsageEndpoint(route.upstream) !== null,
  );
}

export function isKimiCodingProviderView(provider, agent) {
  if (!provider) return false;
  const agents = provider.kimiCodingUsageAgents;
  if (Array.isArray(agents) && agents.length > 0 && agents.every((value) => ['claude-code', 'codex', 'pi'].includes(value))) {
    return agent ? agents.includes(agent) : true;
  }
  return isKimiCodingProvider(provider, agent);
}

/** Resolve only OpenCode Go's official inference route, never a user proxy. */
export function opencodeGoUsageEndpoint(upstream) {
  if (typeof upstream !== 'string' || !upstream) return null;
  try {
    const url = new URL(upstream);
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.origin !== 'https://opencode.ai') return null;
    if (!['/zen/go', '/zen/go/v1'].includes(url.pathname.replace(/\/+$/, ''))) return null;
    return 'https://opencode.ai/zen/go/v1/usage';
  } catch {
    return null;
  }
}

export function isOpenCodeGoProvider(provider, agent) {
  if (!provider || provider.auth?.method !== 'apiKey') return false;
  const routes = agent ? [provider.routing?.[agent]] : Object.values(provider.routing ?? {});
  return routes.some(
    (route) => route && !route.disabled && opencodeGoUsageEndpoint(route.upstream) !== null,
  );
}

export function isOpenCodeGoProviderView(provider, agent) {
  if (!provider) return false;
  const agents = provider.opencodeGoUsageAgents;
  if (Array.isArray(agents) && agents.length > 0 && agents.every((value) => ['claude-code', 'codex', 'pi'].includes(value))) {
    return agent ? agents.includes(agent) : true;
  }
  return isOpenCodeGoProvider(provider, agent);
}

export const ZHIPU_CODING_PLAN_ORIGINS = ['https://open.bigmodel.cn', 'https://api.z.ai'];

export function isZhipuCodingPlanPath(pathname) {
  return pathname === '/api/anthropic' || pathname.startsWith('/api/anthropic/') || pathname.startsWith('/api/coding/');
}

export function isZhipuCodingPlanRoute(route) {
  if (!route?.upstream || route.disabled) return false;
  let url;
  try {
    url = new URL(route.upstream);
  } catch {
    return false;
  }
  return ZHIPU_CODING_PLAN_ORIGINS.includes(url.origin) && isZhipuCodingPlanPath(url.pathname);
}
