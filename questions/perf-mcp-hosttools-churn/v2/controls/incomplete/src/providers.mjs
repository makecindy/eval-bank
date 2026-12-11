import {
  createBrowserMcpServer,
  createCindyDocsMcpServer,
  createSchedulerMcpServer,
  createSshMcpServer,
  createXdtHelperMcpServer,
} from './servers.mjs';
import { resolveLiziMcpSessionContext } from './session-context.mjs';

function selected(enabled, id) {
  return enabled === null || enabled.has(id);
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
      toHostTools: (ctx) => createBrowserMcpServer(buildDeps(ctx)).hostTools,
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
    providers.push({
      name: 'cindy_scheduler',
      toHostTools: (ctx) => createServer(ctx).hostTools,
      toMcpServer: (ctx) => createServer(ctx),
    });
  }

  if (opts.ssh && selected(enabled, 'cindy_ssh')) {
    providers.push({
      name: 'cindy_ssh',
      toHostTools: () => createSshMcpServer(opts.ssh).hostTools,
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
    providers.push({
      name: 'cindy_helper',
      toHostTools: (ctx) => createServer(ctx).hostTools,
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
    providers.push({
      name: 'cindy_docs',
      toHostTools: (ctx) => createServer(ctx).hostTools,
      toMcpServer: (ctx) => createServer(ctx),
    });
  }

  return providers;
}
