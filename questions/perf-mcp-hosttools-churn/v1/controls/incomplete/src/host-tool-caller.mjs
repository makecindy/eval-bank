let providers = [];
let providerOwner = null;

export function setHostToolProviders(current, owner) {
  providers = [...current];
  providerOwner = owner ? { ...owner } : null;
}

export function clearHostToolProviders() {
  providers = [];
  providerOwner = null;
}

function pluginContext(caller, workingDir) {
  const context = {
    agentKind: 'claude-code',
    workingDir,
    hostCaller: caller,
  };
  context.getSessionContext = () => context;
  return context;
}

export function createHostToolRuntime(server, caller, workingDir = '') {
  if (
    !providerOwner
    || !caller
    || providerOwner.dataOwnerId !== caller.dataOwnerId
    || providerOwner.ownerGeneration !== caller.ownerGeneration
  ) {
    return null;
  }
  const context = pluginContext(caller, workingDir);
  const provider = providers.find((item) => item.name === server && typeof item.toHostTools === 'function');
  if (!provider || provider.isEnabled?.(context) === false) {
    return null;
  }
  return provider.toHostTools(context);
}
