import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage();

export function runWithLiziMcpSessionContext(ctx, fn) {
  return storage.run(ctx, fn);
}

export function getLiziMcpSessionContext() {
  return storage.getStore();
}

function withoutSessionAttribution(fallback) {
  return {
    ...fallback,
    workingDir: '',
    sessionId: undefined,
    sessionInstanceId: undefined,
    remoteHostId: undefined,
    vendorOptions: undefined,
    hostCaller: undefined,
  };
}

export function resolveLiziMcpSessionContext(fallback) {
  if (fallback.getSessionContext) {
    return fallback.getSessionContext() ?? withoutSessionAttribution(fallback);
  }
  if (
    fallback.sessionId
    || fallback.hostCaller
    || fallback.sessionInstanceId
    || fallback.workingDir
    || fallback.remoteHostId
    || (fallback.vendorOptions && Object.keys(fallback.vendorOptions).length > 0)
  ) {
    return fallback;
  }
  return storage.getStore() ?? fallback;
}
