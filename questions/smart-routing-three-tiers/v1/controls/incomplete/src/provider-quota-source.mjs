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

// Incomplete: checks provider-wide coding plan only, ignoring per-engine distinction.
export function isZhipuCodingPlanProviderView(view) {
  if (!view || view.auth?.method !== 'apiKey') return false;
  return view.zhipuCodingPlanUsage === true || Object.values(view.routing ?? {}).some(isZhipuCodingPlanRoute);
}

// Incomplete: implements 3-tier static defaults at provider level, missing per-engine coding plan awareness.
export function defaultModelGroupSourceTier(input) {
  if (input.accountPayAsYouGo) return 'fallback';
  if (input.agentDeviceId && isProviderShareAgentDeviceId(input.agentDeviceId)) return 'secondary';
  const view = input.provider ?? null;
  if ((view && isOrganizationManagedProvider(view)) || isByokProviderId(input.providerId)) return 'secondary';
  if (input.agentKind === 'acp' || pluginEngineKeyFromProviderId(input.providerId) !== null) return 'primary';
  if (view) {
    if (isKimiCodingProviderView(view) || isOpenCodeGoProviderView(view) || isZhipuCodingPlanProviderView(view)) {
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

// Incomplete: omits per-engine mixed-tier follow-source and override preservation.
export function resolveSourceDefaultTier(source, provider) {
  return defaultModelGroupSourceTier({
    agentKind: source.agentKind,
    providerId: source.providerId,
    agentDeviceId: source.agentDeviceId,
    provider,
    accountPayAsYouGo: source.accountPayAsYouGo,
  });
}

export function resolveTierControlState({ value, defaultTier }) {
  const effective = value ?? defaultTier ?? 'primary';
  return {
    effective,
    showFollow: false,
    options: [...MODEL_GROUP_TIERS],
  };
}

export function applyTierControlSelection({ value, defaultTier }, next) {
  const state = resolveTierControlState({ value, defaultTier });
  if (next === state.effective) return value;
  return next === defaultTier ? undefined : next;
}

export function retargetCandidateWithTier(previous, selected) {
  return {
    ...selected,
    ...(previous.off ? { off: previous.off } : {}),
    ...(previous.weight !== undefined ? { weight: previous.weight } : {}),
    ...(previous.tier ? { tier: previous.tier } : {}),
    ...(previous.effort ? { effort: previous.effort } : {}),
  };
}
