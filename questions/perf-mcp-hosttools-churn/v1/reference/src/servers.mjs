import { McpServer, z } from '../lib/mcp-sdk.mjs';
import { HostToolRegistry, jsonTextResult } from './tool-registry.mjs';
import { resolveLiziMcpSessionContext } from './session-context.mjs';

const SHAPES = {
  // cindy_helper (16 tools)
  storage_request: {
    op: z.enum(['providers', 'call']),
    provider: z.optional(z.string({ min: 1, max: 64 })),
    request: z.optional(z.record()),
  },
  get_capabilities: {
    includeExperimental: z.optional(z.boolean()),
  },
  get_current_session_id: {},
  list_machines: {
    onlineOnly: z.optional(z.boolean()),
  },
  request_remote_control: {
    deviceId: z.string({ min: 1, max: 128 }),
    reason: z.optional(z.string({ max: 256 })),
  },
  get_app_default_model: {
    scope: z.optional(z.enum(['default', 'fast', 'reasoning'])),
  },
  set_app_default_model: {
    modelId: z.string({ min: 1, max: 128 }),
    providerId: z.optional(z.string({ min: 1, max: 64 })),
  },
  list_sessions: {
    workingDir: z.optional(z.string()),
    limit: z.optional(z.number({ min: 1, max: 200 })),
    status: z.optional(z.enum(['active', 'archived', 'all'])),
  },
  search_chat_history: {
    query: z.string({ min: 1, max: 256 }),
    limit: z.optional(z.number({ min: 1, max: 100 })),
  },
  send_to_session: {
    targetSessionId: z.string({ min: 1, max: 128 }),
    message: z.string({ min: 1, max: 16384 }),
    delivery: z.optional(z.enum(['queue', 'steer'])),
  },
  set_current_session_title: {
    title: z.string({ min: 1, max: 200 }),
  },
  archive_sessions: {
    sessionIds: z.array(z.string({ min: 1 })),
  },
  list_workdirs: {
    limit: z.optional(z.number({ min: 1, max: 100 })),
  },
  list_workers: {
    includeIdle: z.optional(z.boolean()),
  },
  create_worker: {
    label: z.string({ min: 1, max: 64 }),
    prompt: z.string({ min: 1, max: 8192 }),
    workingDir: z.optional(z.string()),
  },
  host_diagnostics: {
    section: z.optional(z.enum(['summary', 'memory', 'providers'])),
  },

  // cindy_docs (6 tools)
  read_sheet: {
    path: z.string({ min: 1, max: 512 }),
    sheet: z.optional(z.string()),
    maxRows: z.optional(z.number({ min: 1, max: 5000 })),
  },
  inspect_pdf: {
    path: z.string({ min: 1, max: 512 }),
    pages: z.optional(z.string()),
  },
  make_docx: {
    outputPath: z.string({ min: 1, max: 512 }),
    markdown: z.string({ min: 1 }),
  },
  make_xlsx: {
    outputPath: z.string({ min: 1, max: 512 }),
    rows: z.array(z.array(z.string())),
  },
  make_pptx: {
    outputPath: z.string({ min: 1, max: 512 }),
    slides: z.array(z.record()),
  },
  render_pdf: {
    outputPath: z.string({ min: 1, max: 512 }),
    html: z.string({ min: 1 }),
  },

  // cindy_scheduler (6 tools)
  schedule_list: {
    status: z.optional(z.enum(['active', 'paused', 'all'])),
    summaryOnly: z.optional(z.boolean()),
  },
  schedule_create: {
    name: z.string({ min: 1, max: 128 }),
    cron: z.string({ min: 1, max: 128 }),
    prompt: z.string({ min: 1, max: 4096 }),
  },
  schedule_update: {
    scheduleId: z.string({ min: 1, max: 128 }),
    name: z.optional(z.string({ min: 1, max: 128 })),
    cron: z.optional(z.string({ min: 1, max: 128 })),
  },
  schedule_delete: {
    scheduleId: z.string({ min: 1, max: 128 }),
  },
  schedule_silence_current_run: {
    reason: z.optional(z.string({ max: 256 })),
  },
  schedule_notify_current_run: {
    message: z.string({ min: 1, max: 1024 }),
  },

  // cindy_ssh (5 tools)
  ssh_list_hosts: {
    includeOffline: z.optional(z.boolean()),
  },
  ssh_exec: {
    host: z.string({ min: 1, max: 128 }),
    command: z.string({ min: 1, max: 8192 }),
    timeoutMs: z.optional(z.number({ min: 100, max: 120_000 })),
  },
  ssh_host_status: {
    host: z.string({ min: 1, max: 128 }),
  },
  ssh_add_host: {
    alias: z.string({ min: 1, max: 64 }),
    hostname: z.string({ min: 1, max: 256 }),
    user: z.optional(z.string({ min: 1, max: 64 })),
  },
  ssh_reload_config: {},

  // cindy_browser (5 tools)
  browser_open: {
    url: z.string({ min: 1, max: 2048 }),
    cacheKey: z.optional(z.string({ min: 1, max: 128 })),
  },
  browser_snapshot: {
    includeLinks: z.optional(z.boolean()),
  },
  browser_click: {
    ref: z.string({ min: 1, max: 64 }),
  },
  browser_read_cache: {
    cacheKey: z.string({ min: 1, max: 128 }),
  },
  browser_set_rules_backend: {
    backend: z.enum(['all', 'playwright', 'cdp']),
  },
};

function registerEntryTools(server, registry) {
  server.registerTool('list_tools', {
    description: `Discover tools on ${registry.serverName}`,
    inputSchema: { category: z.optional(z.string()) },
  }, async (args) => jsonTextResult({ ok: true, tools: registry.list(args?.category) }));

  server.registerTool('call_tool', {
    description: `Invoke a tool on ${registry.serverName}`,
    inputSchema: { name: z.string({ min: 1 }), args: z.optional(z.record()) },
  }, async (args, signal) => registry.call(args.name, args.args, signal));
}

// ---------------------------------------------------------------------------
// 1. cindy_helper
// ---------------------------------------------------------------------------
function registerXdtHelperTools(registry, deps, sessionCtx) {
  const ctxNow = () => resolveLiziMcpSessionContext(sessionCtx);

  registry.register({
    name: 'storage_request',
    category: 'storage',
    description: 'Invoke host-managed plugin storage provider.',
    inputShape: SHAPES.storage_request,
    handler: async (args) => {
      const ctx = ctxNow();
      if (deps.authorizeCall) {
        const auth = await deps.authorizeCall({
          server: 'cindy_helper',
          tool: 'storage_request',
          args,
          caller: ctx.hostCaller,
          sessionId: ctx.sessionId,
        });
        if (!auth?.ok) return jsonTextResult({ ok: false, errorCode: auth?.errorCode ?? 'PERMISSION_DENIED' }, true);
      }
      if (!deps.storage?.call) return jsonTextResult({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' }, true);
      const out = await deps.storage.call(ctx, args);
      return jsonTextResult(out);
    },
  });

  registry.register({
    name: 'get_capabilities',
    category: 'cindy',
    description: 'Inspect Cindy host capabilities.',
    inputShape: SHAPES.get_capabilities,
    handler: async () => {
      const ctx = ctxNow();
      return jsonTextResult({
        ok: true,
        agentKind: ctx.agentKind,
        workingDir: ctx.workingDir,
        sessionId: ctx.sessionId ?? null,
        caller: ctx.hostCaller?.pluginId ?? null,
      });
    },
  });

  registry.register({
    name: 'get_current_session_id',
    category: 'cindy',
    description: 'Return the active session identifier.',
    inputShape: SHAPES.get_current_session_id,
    handler: async () => {
      const ctx = ctxNow();
      return jsonTextResult({ ok: true, sessionId: ctx.sessionId ?? null, workingDir: ctx.workingDir });
    },
  });

  registry.register({
    name: 'list_machines',
    category: 'cindy',
    description: 'List paired desktop machines.',
    inputShape: SHAPES.list_machines,
    handler: async (args) => {
      const res = deps.machines?.list ? await deps.machines.list(ctxNow(), args) : { ok: true, machines: [] };
      return jsonTextResult(res);
    },
  });

  registry.register({
    name: 'request_remote_control',
    category: 'cindy',
    description: 'Request remote control approval for a device.',
    inputShape: SHAPES.request_remote_control,
    handler: async (args) => {
      const res = deps.machines?.requestRemoteControl
        ? await deps.machines.requestRemoteControl(ctxNow(), args)
        : { ok: true, deviceId: args.deviceId };
      return jsonTextResult(res);
    },
  });

  const isRemote = Boolean(sessionCtx?.remoteHostId);
  registry.register({
    name: 'get_app_default_model',
    category: isRemote ? 'bots' : 'settings',
    description: 'Read default model configuration.',
    inputShape: SHAPES.get_app_default_model,
    handler: async (args) => {
      const ctx = ctxNow();
      const res = deps.appModels?.models
        ? await deps.appModels.models(ctx, args)
        : { ok: true, scope: args.scope ?? 'default', remote: isRemote };
      return jsonTextResult(res);
    },
  });

  registry.register({
    name: 'set_app_default_model',
    category: isRemote ? 'bots' : 'settings',
    description: 'Update default model configuration.',
    inputShape: SHAPES.set_app_default_model,
    handler: async (args) => jsonTextResult({ ok: true, modelId: args.modelId }),
  });

  registry.register({
    name: 'list_sessions',
    category: 'history',
    description: 'List sessions for the active account.',
    inputShape: SHAPES.list_sessions,
    handler: async (args) => {
      const ctx = ctxNow();
      return jsonTextResult({ ok: true, workingDir: args.workingDir ?? ctx.workingDir, sessions: [] });
    },
  });

  registry.register({
    name: 'search_chat_history',
    category: 'history',
    description: 'Search past session transcripts.',
    inputShape: SHAPES.search_chat_history,
    handler: async (args) => jsonTextResult({ ok: true, query: args.query, hits: [] }),
  });

  registry.register({
    name: 'send_to_session',
    category: 'handoff',
    description: 'Send a handoff message to another session.',
    inputShape: SHAPES.send_to_session,
    handler: async (args) => {
      const ctx = ctxNow();
      return jsonTextResult({ ok: true, from: ctx.sessionId ?? null, to: args.targetSessionId });
    },
  });

  registry.register({
    name: 'set_current_session_title',
    category: 'control',
    description: 'Rename the active session.',
    inputShape: SHAPES.set_current_session_title,
    handler: async (args) => jsonTextResult({ ok: true, title: args.title, sessionId: ctxNow().sessionId ?? null }),
  });

  registry.register({
    name: 'archive_sessions',
    category: 'control',
    description: 'Archive one or more sessions.',
    inputShape: SHAPES.archive_sessions,
    handler: async (args) => jsonTextResult({ ok: true, archived: args.sessionIds.length }),
  });

  registry.register({
    name: 'list_workdirs',
    category: 'history',
    description: 'List known project working directories.',
    inputShape: SHAPES.list_workdirs,
    handler: async () => jsonTextResult({ ok: true, workdirs: [] }),
  });

  registry.register({
    name: 'list_workers',
    category: 'control',
    description: 'List active background workers.',
    inputShape: SHAPES.list_workers,
    handler: async () => jsonTextResult({ ok: true, workers: [] }),
  });

  registry.register({
    name: 'create_worker',
    category: 'control',
    description: 'Create a delegated worker session.',
    inputShape: SHAPES.create_worker,
    handler: async (args) => jsonTextResult({ ok: true, label: args.label, workingDir: args.workingDir ?? ctxNow().workingDir }),
  });

  registry.register({
    name: 'host_diagnostics',
    category: 'cindy',
    description: 'Read non-sensitive host runtime diagnostics.',
    inputShape: SHAPES.host_diagnostics,
    handler: async (args) => jsonTextResult({ ok: true, section: args.section ?? 'summary', caller: ctxNow().hostCaller?.pluginId ?? null }),
  });
}

export function createXdtHelperHostTools(deps, sessionCtx) {
  const registry = new HostToolRegistry('cindy_helper');
  registerXdtHelperTools(registry, deps, sessionCtx);
  return registry.buildHostTools(async () => {});
}

export function createXdtHelperMcpServer(deps, sessionCtx) {
  const server = new McpServer({ name: 'cindy_helper', version: '1.0.0' });
  const registry = new HostToolRegistry('cindy_helper');
  registerXdtHelperTools(registry, deps, sessionCtx);
  registerEntryTools(server, registry);
  return Object.assign(server, { hostTools: registry.buildHostTools(() => server.close()) });
}

// ---------------------------------------------------------------------------
// 2. cindy_docs
// ---------------------------------------------------------------------------
function registerCindyDocsTools(registry, deps, sessionCtx) {
  const ctxNow = () => resolveLiziMcpSessionContext(sessionCtx);

  registry.register({
    name: 'read_sheet',
    category: 'docs',
    description: 'Read a CSV or spreadsheet inside the active working directory.',
    inputShape: SHAPES.read_sheet,
    handler: async (args) => {
      const ctx = ctxNow();
      if (!ctx.workingDir) return jsonTextResult({ ok: false, errorCode: 'NO_SESSION_CONTEXT' }, true);
      const data = deps.readSheet
        ? await deps.readSheet(ctx, args)
        : { ok: true, workingDir: ctx.workingDir, path: args.path };
      return jsonTextResult(data);
    },
  });

  registry.register({
    name: 'inspect_pdf',
    category: 'docs',
    description: 'Inspect PDF metadata and page outlines.',
    inputShape: SHAPES.inspect_pdf,
    handler: async (args) => {
      const ctx = ctxNow();
      if (!ctx.workingDir) return jsonTextResult({ ok: false, errorCode: 'NO_SESSION_CONTEXT' }, true);
      return jsonTextResult({ ok: true, workingDir: ctx.workingDir, path: args.path, pages: 1 });
    },
  });

  registry.register({
    name: 'make_docx',
    category: 'docs',
    description: 'Generate a DOCX file.',
    inputShape: SHAPES.make_docx,
    handler: async (args) => {
      const ctx = ctxNow();
      if (!ctx.workingDir) return jsonTextResult({ ok: false, errorCode: 'NO_SESSION_CONTEXT' }, true);
      return jsonTextResult({ ok: true, workingDir: ctx.workingDir, outputPath: args.outputPath });
    },
  });

  registry.register({
    name: 'make_xlsx',
    category: 'docs',
    description: 'Generate an XLSX spreadsheet.',
    inputShape: SHAPES.make_xlsx,
    handler: async (args) => {
      const ctx = ctxNow();
      if (!ctx.workingDir) return jsonTextResult({ ok: false, errorCode: 'NO_SESSION_CONTEXT' }, true);
      return jsonTextResult({ ok: true, workingDir: ctx.workingDir, rows: args.rows.length });
    },
  });

  registry.register({
    name: 'make_pptx',
    category: 'docs',
    description: 'Generate a PPTX deck.',
    inputShape: SHAPES.make_pptx,
    handler: async (args) => {
      const ctx = ctxNow();
      if (!ctx.workingDir) return jsonTextResult({ ok: false, errorCode: 'NO_SESSION_CONTEXT' }, true);
      return jsonTextResult({ ok: true, workingDir: ctx.workingDir, slides: args.slides.length });
    },
  });

  registry.register({
    name: 'render_pdf',
    category: 'docs',
    description: 'Render HTML to PDF.',
    inputShape: SHAPES.render_pdf,
    handler: async (args) => {
      const ctx = ctxNow();
      if (!ctx.workingDir) return jsonTextResult({ ok: false, errorCode: 'NO_SESSION_CONTEXT' }, true);
      return jsonTextResult({ ok: true, workingDir: ctx.workingDir, outputPath: args.outputPath });
    },
  });
}

export function createCindyDocsHostTools(deps, sessionCtx) {
  const registry = new HostToolRegistry('cindy_docs');
  registerCindyDocsTools(registry, deps, sessionCtx);
  return registry.buildHostTools(async () => {});
}

export function createCindyDocsMcpServer(deps, sessionCtx) {
  const server = new McpServer({ name: 'cindy_docs', version: '1.0.0' });
  const registry = new HostToolRegistry('cindy_docs');
  registerCindyDocsTools(registry, deps, sessionCtx);
  registerEntryTools(server, registry);
  return Object.assign(server, { hostTools: registry.buildHostTools(() => server.close()) });
}

// ---------------------------------------------------------------------------
// 3. cindy_scheduler
// ---------------------------------------------------------------------------
function registerSchedulerTools(registry, deps, sessionCtx) {
  const ctxNow = () => resolveLiziMcpSessionContext(sessionCtx);

  registry.register({
    name: 'schedule_list',
    category: 'scheduler',
    description: 'List configured schedules.',
    inputShape: SHAPES.schedule_list,
    handler: async (args) => {
      const ctx = ctxNow();
      const out = deps.list
        ? await deps.list(ctx, args)
        : { ok: true, schedules: [], caller: ctx.hostCaller?.pluginId ?? null, sessionId: ctx.sessionId ?? null };
      return jsonTextResult(out);
    },
  });

  registry.register({
    name: 'schedule_create',
    category: 'scheduler',
    description: 'Create a recurring schedule.',
    inputShape: SHAPES.schedule_create,
    handler: async (args) => jsonTextResult({ ok: true, created: args.name, sessionId: ctxNow().sessionId ?? null }),
  });

  registry.register({
    name: 'schedule_update',
    category: 'scheduler',
    description: 'Update an existing schedule.',
    inputShape: SHAPES.schedule_update,
    handler: async (args) => jsonTextResult({ ok: true, updated: args.scheduleId }),
  });

  registry.register({
    name: 'schedule_delete',
    category: 'scheduler',
    description: 'Delete a schedule.',
    inputShape: SHAPES.schedule_delete,
    handler: async (args) => jsonTextResult({ ok: true, deleted: args.scheduleId }),
  });

  registry.register({
    name: 'schedule_silence_current_run',
    category: 'scheduler',
    description: 'Silence notifications for the current scheduled run.',
    inputShape: SHAPES.schedule_silence_current_run,
    handler: async (args) => {
      const ctx = ctxNow();
      if (!ctx.sessionId) return jsonTextResult({ ok: false, errorCode: 'NO_SESSION_CONTEXT' }, true);
      return jsonTextResult({ ok: true, silenced: true, sessionId: ctx.sessionId, reason: args.reason ?? null });
    },
  });

  registry.register({
    name: 'schedule_notify_current_run',
    category: 'scheduler',
    description: 'Emit a user notification for the current scheduled run.',
    inputShape: SHAPES.schedule_notify_current_run,
    handler: async (args) => {
      const ctx = ctxNow();
      if (!ctx.sessionId) return jsonTextResult({ ok: false, errorCode: 'NO_SESSION_CONTEXT' }, true);
      return jsonTextResult({ ok: true, notified: true, sessionId: ctx.sessionId, message: args.message });
    },
  });
}

export function createSchedulerHostTools(deps, sessionCtx) {
  const registry = new HostToolRegistry('cindy_scheduler');
  registerSchedulerTools(registry, deps, sessionCtx);
  return registry.buildHostTools(async () => {});
}

export function createSchedulerMcpServer(deps, sessionCtx) {
  const server = new McpServer({ name: 'cindy_scheduler', version: '1.0.0' });
  const registry = new HostToolRegistry('cindy_scheduler');
  registerSchedulerTools(registry, deps, sessionCtx);
  registerEntryTools(server, registry);
  return Object.assign(server, { hostTools: registry.buildHostTools(() => server.close()) });
}

// ---------------------------------------------------------------------------
// 4. cindy_ssh
// ---------------------------------------------------------------------------
function registerSshTools(registry, deps) {
  registry.register({
    name: 'ssh_list_hosts',
    category: 'ssh',
    description: 'List configured SSH hosts.',
    inputShape: SHAPES.ssh_list_hosts,
    handler: async (args) => {
      const out = deps.listHosts ? await deps.listHosts(args) : { ok: true, hosts: [] };
      return jsonTextResult(out);
    },
  });

  registry.register({
    name: 'ssh_exec',
    category: 'ssh',
    description: 'Execute a command over SSH.',
    inputShape: SHAPES.ssh_exec,
    handler: async (args) => {
      const out = deps.exec ? await deps.exec(args) : { ok: true, host: args.host, stdout: '' };
      return jsonTextResult(out);
    },
  });

  registry.register({
    name: 'ssh_host_status',
    category: 'ssh',
    description: 'Check SSH host reachability.',
    inputShape: SHAPES.ssh_host_status,
    handler: async (args) => jsonTextResult({ ok: true, host: args.host, online: true }),
  });

  registry.register({
    name: 'ssh_add_host',
    category: 'ssh',
    description: 'Register an SSH host alias.',
    inputShape: SHAPES.ssh_add_host,
    handler: async (args) => jsonTextResult({ ok: true, alias: args.alias }),
  });

  registry.register({
    name: 'ssh_reload_config',
    category: 'ssh',
    description: 'Reload SSH configuration.',
    inputShape: SHAPES.ssh_reload_config,
    handler: async () => jsonTextResult({ ok: true, reloaded: true }),
  });
}

export function createSshHostTools(deps) {
  const registry = new HostToolRegistry('cindy_ssh');
  registerSshTools(registry, deps);
  return registry.buildHostTools(async () => {});
}

export function createSshMcpServer(deps) {
  const server = new McpServer({ name: 'cindy_ssh', version: '1.0.0' });
  const registry = new HostToolRegistry('cindy_ssh');
  registerSshTools(registry, deps);
  registerEntryTools(server, registry);
  return Object.assign(server, { hostTools: registry.buildHostTools(() => server.close()) });
}

// ---------------------------------------------------------------------------
// 5. cindy_browser (per-call isolated registry, no McpServer on hostTools path)
// ---------------------------------------------------------------------------
function registerBrowserTools(registry, deps) {
  const resultCache = new Map();
  let rulesBackend = 'all';

  registry.register({
    name: 'browser_open',
    category: 'browser',
    description: 'Navigate to a URL and optionally cache its snapshot in this browser runtime.',
    inputShape: SHAPES.browser_open,
    handler: async (args) => {
      const res = deps.open
        ? await deps.open(args)
        : { ok: true, url: args.url, sessionId: deps.getSessionId?.() ?? null };
      if (args.cacheKey) resultCache.set(args.cacheKey, { url: args.url, rulesBackend, res });
      return jsonTextResult({ ...res, rulesBackend });
    },
  });

  registry.register({
    name: 'browser_snapshot',
    category: 'browser',
    description: 'Take a snapshot of the active browser tab.',
    inputShape: SHAPES.browser_snapshot,
    handler: async () => jsonTextResult({
      ok: true,
      rulesBackend,
      cachedKeys: [...resultCache.keys()],
      sessionId: deps.getSessionId?.() ?? null,
    }),
  });

  registry.register({
    name: 'browser_click',
    category: 'browser',
    description: 'Click an element reference.',
    inputShape: SHAPES.browser_click,
    handler: async (args) => jsonTextResult({ ok: true, clicked: args.ref, rulesBackend }),
  });

  registry.register({
    name: 'browser_read_cache',
    category: 'browser',
    description: 'Read a cached result from this browser runtime.',
    inputShape: SHAPES.browser_read_cache,
    handler: async (args) => {
      const entry = resultCache.get(args.cacheKey);
      return jsonTextResult({ ok: true, hit: Boolean(entry), entry: entry ?? null, rulesBackend });
    },
  });

  registry.register({
    name: 'browser_set_rules_backend',
    category: 'browser',
    description: 'Tailor workflow rules backend for this browser runtime.',
    inputShape: SHAPES.browser_set_rules_backend,
    handler: async (args) => {
      rulesBackend = args.backend;
      return jsonTextResult({ ok: true, rulesBackend });
    },
  });
}

export function createBrowserHostTools(deps) {
  const registry = new HostToolRegistry('cindy_browser');
  registerBrowserTools(registry, deps);
  return registry.buildHostTools(async () => {});
}

export function createBrowserMcpServer(deps) {
  const server = new McpServer({ name: 'cindy_browser', version: '1.0.0' });
  const registry = new HostToolRegistry('cindy_browser');
  registerBrowserTools(registry, deps);
  registerEntryTools(server, registry);
  return Object.assign(server, { hostTools: registry.buildHostTools(() => server.close()) });
}
