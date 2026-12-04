import {
  isKimiCodingProvider,
  isOpenCodeGoProvider,
  isZhipuCodingPlanRoute,
} from './provider-identity.mjs';

const VALID_WIRE_PROTOCOLS = new Set([
  'openai-chat',
  'openai-responses',
  'google-generative-ai',
  'anthropic-messages',
]);

export function projectRoutingForDisplay(routing) {
  if (!routing || typeof routing !== 'object' || Array.isArray(routing)) return undefined;
  const out = {};
  for (const [agent, value] of Object.entries(routing)) {
    const route = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    const wireProtocol = VALID_WIRE_PROTOCOLS.has(route?.wireProtocol)
      ? route.wireProtocol
      : route?.authStrategy && route.wireProtocol === undefined
        ? agent === 'codex'
          ? 'openai-responses'
          : agent === 'claude-code'
            ? 'anthropic-messages'
            : undefined
        : undefined;
    out[agent] = {
      ...(wireProtocol ? { wireProtocol } : {}),
      ...(route?.disabled === true ? { disabled: true } : {}),
    };
  }
  return out;
}

/**
 * Redact a provider list payload before returning it over the remote device-link tunnel.
 * Strips execution endpoints and untrusted stored hints, then advertises per-engine coding-plan
 * capabilities solely from official non-disabled routes.
 */
export function redactProviderCatalogForTunnel(result, options = {}) {
  if (!result || typeof result !== 'object' || !Array.isArray(result.providers)) return result;
  const {
    sameAccountController = false,
    readZhipuCodingPlanAccountUsage = true,
  } = options;
  const runtimeAgents = ['claude-code', 'codex', 'pi'];

  const providers = result.providers.map((p) => {
    const rest = { ...p };
    delete rest.runLocation;
    if (!sameAccountController) {
      delete rest.subscriptionPoolTarget;
      delete rest.subscriptionAccountKeys;
      if (rest.openAiAccount && typeof rest.openAiAccount === 'object') {
        const { accountKey: _key, ...account } = rest.openAiAccount;
        rest.openAiAccount = account;
      }
    }
    delete rest.remoteInvocationEnabled;
    if (typeof p.remoteInvocationEnabled === 'boolean') rest.remoteInvocationEnabled = p.remoteInvocationEnabled;

    // A display-only capability survives route redaction. Never forward a stored hint.
    delete rest.zhipuCodingPlanUsage;
    delete rest.zhipuCodingPlanUsageAgents;
    if (
      sameAccountController
      && readZhipuCodingPlanAccountUsage
      && p.remoteInvocationEnabled === true
      && p.connected && !p.suspended && !p.removed
      && p.auth?.method === 'apiKey'
    ) {
      const zhipuAgents = runtimeAgents.filter((agent) => isZhipuCodingPlanRoute(p.routing?.[agent]));
      if (zhipuAgents.length > 0) {
        rest.zhipuCodingPlanUsage = true;
        rest.zhipuCodingPlanUsageAgents = zhipuAgents;
      }
    }

    delete rest.kimiCodingUsageAgents;
    const kimiAgents = runtimeAgents.filter((agent) => isKimiCodingProvider(p, agent));
    if (kimiAgents.length > 0) rest.kimiCodingUsageAgents = kimiAgents;

    delete rest.opencodeGoUsageAgents;
    const opencodeGoAgents = runtimeAgents.filter((agent) => isOpenCodeGoProvider(p, agent));
    if (opencodeGoAgents.length > 0) rest.opencodeGoUsageAgents = opencodeGoAgents;

    rest.routing = projectRoutingForDisplay(p.routing);
    return rest;
  });

  return {
    ...result,
    providers,
  };
}
