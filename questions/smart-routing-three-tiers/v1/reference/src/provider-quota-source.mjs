import { MODEL_GROUP_TIERS } from './model-groups.mjs';
import {
  isByokProviderId,
  isKimiCodingProviderView,
  isOpenCodeGoProviderView,
  isOrganizationManagedProvider,
  isProviderShareAgentDeviceId,
  isZhipuCodingPlanRoute,
  pluginEngineKeyFromProviderId,
} from './provider-identity.mjs';

export function isPayAsYouGoProvider(provider) {
  return provider?.access?.kind === 'api' || provider?.id === 'xd';
}

export function isZhipuCodingPlanProviderView(view, agent) {
  if (!view || view.auth?.method !== 'apiKey') return false;
  const routing = view.routing ?? {};
  const agents = view.zhipuCodingPlanUsageAgents;
  if (Array.isArray(agents) && agents.length > 0 && agents.every((value) => ['claude-code', 'codex', 'pi'].includes(value))) {
    return agent ? agents.includes(agent) : true;
  }
  if (!agent) return view.zhipuCodingPlanUsage === true || Object.values(routing).some(isZhipuCodingPlanRoute);
  if (isZhipuCodingPlanRoute(routing[agent])) return true;
  if (view.zhipuCodingPlanUsage !== true) return false;
  const enabled = Object.entries(routing).filter(([, route]) => route && !route.disabled);
  return enabled.length === 1 && enabled[0]?.[0] === agent && !routing[agent]?.upstream;
}

/**
 * Three-tier static default priority classifier shared across resolver, sourceRoutes, and UI controls:
 * - primary: local/own subscriptions (OAuth, coding plans, local no-auth models) and ACP plugin engines;
 * - secondary: organization BYOK, provider shares, and other managed connections;
 * - fallback: personal pay-as-you-go API keys, merged pool PAYG keys, and Cindy AI (`xd`).
 */
export function defaultModelGroupSourceTier(input) {
  if (input.accountPayAsYouGo) return 'fallback';
  if (input.agentDeviceId && isProviderShareAgentDeviceId(input.agentDeviceId)) return 'secondary';
  const view = input.provider ?? null;
  if ((view && isOrganizationManagedProvider(view)) || isByokProviderId(input.providerId)) return 'secondary';
  if (input.agentKind === 'acp' || pluginEngineKeyFromProviderId(input.providerId) !== null) return 'primary';
  if (view) {
    const agent = input.agentKind === 'cc' ? 'claude-code' : input.agentKind;
    if (isKimiCodingProviderView(view, agent) || isOpenCodeGoProviderView(view, agent) || isZhipuCodingPlanProviderView(view, agent)) {
      return 'primary';
    }
    if (view.auth?.method === 'none') return 'primary';
    if (isPayAsYouGoProvider(view)) return 'fallback';
    if (view.access?.kind === 'subscription' || view.auth?.method === 'oauth') return 'primary';
    if (view.access?.kind === 'managed') return 'secondary';
    return 'primary';
  }
  if (input.providerId === 'xd') return 'fallback';
  return 'primary';
}

/**
 * Resolve the single default tier shown for a source row across its configured engines.
 * When different engines on the same provider have different default tiers (mixed coding-plan / PAYG),
 * returns `undefined` so the row defaults to "follow source".
 */
export function resolveSourceDefaultTier(source, provider) {
  const tierSource = {
    agentKind: source.agentKind,
    providerId: source.providerId,
    agentDeviceId: source.agentDeviceId,
    provider,
    accountPayAsYouGo: source.accountPayAsYouGo,
  };
  const engineTiers = provider?.agents?.map((agent) => defaultModelGroupSourceTier({
    ...tierSource,
    agentKind: agent === 'claude-code' ? 'cc' : agent,
  })) ?? [];
  const firstTier = engineTiers[0];
  return engineTiers.every((tier) => tier === firstTier)
    ? firstTier ?? defaultModelGroupSourceTier(tierSource)
    : undefined;
}

/**
 * Compute select control state for a source row's tier dropdown.
 * Shows `'follow'` when `defaultTier === undefined` (mixed/merged) OR when catalog changes make
 * `defaultTier` match an already-saved explicit override (`value === defaultTier`).
 */
export function resolveTierControlState({ value, defaultTier }) {
  const effective = value ?? defaultTier ?? 'follow';
  const showFollow = defaultTier === undefined || value === defaultTier;
  return {
    effective,
    showFollow,
    options: showFollow ? ['follow', ...MODEL_GROUP_TIERS] : [...MODEL_GROUP_TIERS],
  };
}

/**
 * Apply a user's selection in the tier dropdown and return the persisted `tier` field (`undefined` clears override).
 */
export function applyTierControlSelection({ value, defaultTier }, next) {
  const { effective, showFollow } = resolveTierControlState({ value, defaultTier });
  if (next === effective) return value;
  return next === 'follow' || (!showFollow && next === defaultTier) ? undefined : next;
}

/**
 * Retarget a custom-route candidate row: preserve `tier` only when provider, device, and account stay identical.
 */
export function retargetCandidateWithTier(previous, selected) {
  const sameSource = selected.providerId === previous.providerId
    && (selected.agentDeviceId ?? undefined) === (previous.agentDeviceId ?? undefined)
    && (selected.accountId ?? undefined) === (previous.accountId ?? undefined);
  return {
    ...selected,
    ...(previous.off ? { off: previous.off } : {}),
    ...(previous.weight !== undefined ? { weight: previous.weight } : {}),
    ...(previous.tier && sameSource ? { tier: previous.tier } : {}),
    ...(previous.effort ? { effort: previous.effort } : {}),
  };
}
