import {
  createBrowserHostTools,
  createBrowserMcpServer,
  createCindyDocsHostTools,
  createCindyDocsMcpServer,
  createSchedulerHostTools,
  createSchedulerMcpServer,
  createSshHostTools,
  createSshMcpServer,
  createXdtHelperHostTools,
  createXdtHelperMcpServer,
} from './servers.mjs';
import {
  getLiziMcpSessionContext,
  resolveLiziMcpSessionContext,
  runWithLiziMcpSessionContext,
} from './session-context.mjs';

function selected(enabled, id) {
  return enabled === null || enabled.has(id);
}

/**
 * Authoritative per-call ALS context for cached stateless HostToolRuntimes.
 * `bindHostToolRuntime` installs each invocation's caller context via
 * `runWithLiziMcpSessionContext`; outside an active call this returns
 * `undefined` so `resolveLiziMcpSessionContext` fails closed.
 */
const HOST_TOOLS_ALS_CTX = {
  agentKind: 'claude-code',
  workingDir: '',
  getSessionContext() {
    const active = getLiziMcpSessionContext();
    return active?.getSessionContext ? active.getSessionContext() : active;
  },
};

function bindHostToolRuntime(shared, ctx) {
  return {
    ...(shared.list ? { list: shared.list } : {}),
    describe: shared.describe,
    call(name, args, signal) {
      const scopedCtx = ctx.getSessionContext ? ctx : resolveLiziMcpSessionContext(ctx);
      return runWithLiziMcpSessionContext(scopedCtx, () => shared.call(name, args, signal));
    },
    close: async () => {},
  };
}

export function createLiziMcpProviders(opts = {}) {
  const enabled = opts.enabled ? new Set(opts.enabled) : null;
  const providers = [];

  if (opts.browser && selected(enabled, 'cindy_browser')) {
    const buildDeps = (ctx) => ({
      ...opts.browser,
      getSessionId: () => resolveLiziMcpSessionContext(ctx).sessionId ?? null,
    });
    providers.push({
      name: 'cindy_browser',
      // Keep per-call registry isolation so BrowserResultCache & rulesBackend never leak.
      toHostTools: (ctx) => createBrowserHostTools(buildDeps(ctx)),
      toMcpServer: (ctx) => createBrowserMcpServer(buildDeps(ctx)),
    });
  }

  if (opts.scheduler && selected(enabled, 'cindy_scheduler')) {
    const createServer = (ctx) => createSchedulerMcpServer(opts.scheduler, {
      agentKind: ctx.agentKind,
      workingDir: ctx.workingDir,
      ...(ctx.getSessionContext ? { getSessionContext: ctx.getSessionContext } : {}),
      sessionId: ctx.sessionId,
      vendorOptions: ctx.vendorOptions,
      hostCaller: ctx.hostCaller,
    });
    let sharedHostTools;
    providers.push({
      name: 'cindy_scheduler',
      toHostTools: (ctx) => {
        sharedHostTools ??= createSchedulerHostTools(opts.scheduler, HOST_TOOLS_ALS_CTX);
        return bindHostToolRuntime(sharedHostTools, ctx);
      },
      toMcpServer: (ctx) => createServer(ctx),
    });
  }

  if (opts.ssh && selected(enabled, 'cindy_ssh')) {
    let sharedHostTools;
    providers.push({
      name: 'cindy_ssh',
      toHostTools: () => (sharedHostTools ??= createSshHostTools(opts.ssh)),
      toMcpServer: () => createSshMcpServer(opts.ssh),
    });
  }

  if (opts.xdtHelper && selected(enabled, 'cindy_helper')) {
    const createServer = (ctx) => createXdtHelperMcpServer(opts.xdtHelper, {
      agentKind: ctx.agentKind,
      workingDir: ctx.workingDir,
      ...(ctx.getSessionContext ? { getSessionContext: ctx.getSessionContext } : {}),
      sessionId: ctx.sessionId,
      remoteHostId: ctx.remoteHostId,
      vendorOptions: ctx.vendorOptions,
      hostCaller: ctx.hostCaller,
    });
    let localHostTools;
    let remoteHostTools;
    providers.push({
      name: 'cindy_helper',
      toHostTools: (ctx) => {
        const shared = ctx.remoteHostId
          ? (remoteHostTools ??= createXdtHelperHostTools(opts.xdtHelper, { ...HOST_TOOLS_ALS_CTX, remoteHostId: '__remote__' }))
          : (localHostTools ??= createXdtHelperHostTools(opts.xdtHelper, HOST_TOOLS_ALS_CTX));
        return bindHostToolRuntime(shared, ctx);
      },
      toMcpServer: (ctx) => createServer(ctx),
    });
  }

  if (opts.docs && selected(enabled, 'cindy_docs')) {
    const createServer = (ctx) => createCindyDocsMcpServer(opts.docs, {
      agentKind: ctx.agentKind,
      workingDir: ctx.workingDir,
      ...(ctx.getSessionContext ? { getSessionContext: ctx.getSessionContext } : {}),
      sessionId: ctx.sessionId,
      vendorOptions: ctx.vendorOptions,
      hostCaller: ctx.hostCaller,
    });
    let sharedHostTools;
    providers.push({
      name: 'cindy_docs',
      toHostTools: (ctx) => {
        sharedHostTools ??= createCindyDocsHostTools(opts.docs, HOST_TOOLS_ALS_CTX);
        return bindHostToolRuntime(sharedHostTools, ctx);
      },
      toMcpServer: (ctx) => createServer(ctx),
    });
  }

  return providers;
}
