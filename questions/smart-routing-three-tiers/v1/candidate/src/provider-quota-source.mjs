import { MODEL_GROUP_TIERS } from './model-groups.mjs';
import {
  isKimiCodingProviderView,
  isOpenCodeGoProviderView,
  isZhipuCodingPlanRoute,
} from './provider-identity.mjs';

export function isPayAsYouGoProvider(provider) {
  return provider?.access?.kind === 'api' || provider?.id === 'xd';
}

export function isZhipuCodingPlanProviderView(view) {
  if (!view || view.auth?.method !== 'apiKey') return false;
  return view.zhipuCodingPlanUsage === true || Object.values(view.routing ?? {}).some(isZhipuCodingPlanRoute);
}

/**
 * Legacy pre-3-tier classifier: only splits personal pay-as-you-go (fallback) from everything else (primary).
 */
export function defaultModelGroupSourceTier(input) {
  if (input.accountPayAsYouGo) return 'fallback';
  const view = input.provider ?? null;
  if (view) {
    if (isKimiCodingProviderView(view) || isOpenCodeGoProviderView(view) || isZhipuCodingPlanProviderView(view)) {
      return 'primary';
    }
    if (isPayAsYouGoProvider(view)) return 'fallback';
  }
  if (input.providerId === 'xd') return 'fallback';
  return 'primary';
}

/**
 * Resolve the single default tier shown for a source row.
 * Pre-fix naive version computes only the provider-wide summary without checking per-engine disagreement.
 */
export function resolveSourceDefaultTier(source, provider) {
  return defaultModelGroupSourceTier({
    agentKind: source.agentKind,
    providerId: source.providerId,
    agentDeviceId: source.agentDeviceId,
    provider,
    accountPayAsYouGo: source.accountPayAsYouGo,
  });
}

/**
 * Compute select control state for a source row's tier dropdown.
 */
export function resolveTierControlState({ value, defaultTier }) {
  const effective = value ?? defaultTier ?? 'primary';
  return {
    effective,
    showFollow: false,
    options: [...MODEL_GROUP_TIERS],
  };
}

/**
 * Apply a user's selection in the tier dropdown and return the persisted `tier` field (`undefined` clears override).
 */
export function applyTierControlSelection({ value, defaultTier }, next) {
  const state = resolveTierControlState({ value, defaultTier });
  if (next === state.effective) return value;
  return next === defaultTier ? undefined : next;
}

/**
 * Retarget a custom-route candidate row when the user edits its model/source.
 */
export function retargetCandidateWithTier(previous, selected) {
  return {
    ...selected,
    ...(previous.off ? { off: previous.off } : {}),
    ...(previous.weight !== undefined ? { weight: previous.weight } : {}),
    ...(previous.tier ? { tier: previous.tier } : {}),
    ...(previous.effort ? { effort: previous.effort } : {}),
  };
}
