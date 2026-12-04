import { expandMergedSources } from './model-groups.mjs';
import { pickModelGroupCandidate } from './pick.mjs';
import { pluginEngineKeyFromProviderId } from './provider-identity.mjs';
import { defaultModelGroupSourceTier } from './provider-quota-source.mjs';
import { effectiveModelGroupsConfig } from './source-routes.mjs';

const AGENT_FOR_KIND = { cc: 'claude-code', codex: 'codex', pi: 'pi' };

export function createModelGroupResolver(deps) {
  const now = deps.now ?? Date.now;

  async function resolve(request) {
    const rawConfig = deps.config();
    const views = await deps.views();
    const agents = deps.agents ? deps.agents() : ['claude-code', 'codex', 'pi'];
    const effectiveConfig = deps.catalog
      ? effectiveModelGroupsConfig(rawConfig, deps.catalog(views, agents))
      : rawConfig;

    const rawRoute = (effectiveConfig.routes ?? []).find((r) => r.id === request.selection?.id);
    if (!rawRoute) {
      return { outcome: 'unavailable', reason: 'route_not_found', trace: [] };
    }
    const route = expandMergedSources(rawRoute, effectiveConfig);
    const windowsMap = deps.quotaWindows ? await deps.quotaWindows() : new Map();
    const usageProfile = deps.usageProfile ? deps.usageProfile() : null;

    const facts = await Promise.all(route.candidates.map(async (candidate) => {
      const agentDeviceId = candidate.agentDeviceId ?? null;
      const isAcp = candidate.agentKind === 'acp' || pluginEngineKeyFromProviderId(candidate.providerId) !== null;
      if (isAcp) {
        const engine = deps.pluginEngines ? (await deps.pluginEngines()).find((e) => e.providerId === candidate.providerId) : null;
        const available = engine ? !engine.suspended && engine.availability?.state !== 'unavailable' : false;
        const windows = windowsMap.get(candidate.providerId) ?? null;
        const defaultTier = defaultModelGroupSourceTier({
          agentKind: 'acp',
          providerId: candidate.providerId,
          agentDeviceId,
        });
        return {
          available,
          modelName: candidate.model,
          sourceName: engine?.name ?? candidate.providerId,
          windows: windows && windows.length > 0 ? windows : null,
          defaultTier,
          acceptsImage: true,
        };
      }

      const locationViews = agentDeviceId && deps.remoteViews
        ? (await deps.remoteViews(agentDeviceId))
        : views;
      const view = locationViews.find((v) => v.id === candidate.providerId) ?? null;
      const agent = AGENT_FOR_KIND[candidate.agentKind];
      const modelEntry = view?.models?.[agent]?.find((m) => m.id === candidate.model) ?? null;
      const installed = deps.harnessInstalled ? await deps.harnessInstalled(agent, agentDeviceId) : true;
      const accountFact = !agentDeviceId && candidate.accountId && deps.localAccount
        ? deps.localAccount(candidate.providerId, candidate.accountId, candidate.model, candidate.agentKind)
        : null;
      const available = Boolean(
        view && view.connected && !view.suspended && !view.removed
        && installed
        && modelEntry && !modelEntry.disabled
        && (!accountFact || accountFact.usable !== false),
      );
      const defaultTier = defaultModelGroupSourceTier({
        agentKind: candidate.agentKind,
        providerId: candidate.providerId,
        agentDeviceId,
        provider: view,
        accountPayAsYouGo: accountFact?.payAsYouGo,
      });
      const payAsYouGo = defaultTier === 'fallback';
      const keyForQuota = candidate.accountId ? `${candidate.providerId}#${candidate.accountId}` : candidate.providerId;
      const windows = accountFact?.windows ?? windowsMap.get(keyForQuota) ?? windowsMap.get(candidate.providerId) ?? null;
      const running = candidate.accountId
        ? (accountFact?.running ?? 0)
        : (deps.runningCount ? deps.runningCount(candidate.providerId, agentDeviceId) : 0);

      return {
        available,
        modelName: modelEntry?.name ?? candidate.model,
        sourceName: view?.name ?? candidate.providerId,
        windows: windows && windows.length > 0 ? windows : null,
        ...(payAsYouGo ? { payAsYouGo: true } : {}),
        defaultTier,
        ...(running > 0 ? { running } : {}),
        acceptsImage: modelEntry?.imageInput !== false,
        ...(typeof modelEntry?.price === 'number' ? { price: modelEntry.price } : {}),
      };
    }));

    const picked = pickModelGroupCandidate(route, facts, {
      now: now(),
      lastPickedKey: request.lastPickedKey ?? null,
      lastPickedRowKey: request.lastPickedRowKey ?? null,
      needsImage: request.needsImage === true,
      weightCounters: request.weightCounters,
      usageProfile,
      keepKey: request.keepKey ?? null,
    });

    if (picked.index === null) {
      return { outcome: 'unavailable', reason: 'no_available_candidate', trace: picked.trace };
    }
    const chosen = route.candidates[picked.index];
    const pickedEntry = picked.trace[picked.index];
    return {
      outcome: 'routed',
      route: chosen,
      why: pickedEntry.why,
      trace: picked.trace,
      ...(picked.weightStep ? { weightStep: picked.weightStep } : {}),
    };
  }

  return { resolve };
}
