import { takeResultChannel } from './result-channel.mjs';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

// Taken before any submission code loads; see result-channel.mjs.
const trusted = takeResultChannel();

const [subDir, baseDir] = process.argv.slice(2);

const load = async (dir) => {
  const [sdk, sessionCtx, registry, servers, providers, caller] = await Promise.all([
    import(pathToFileURL(path.join(dir, 'lib', 'mcp-sdk.mjs')).href),
    import(pathToFileURL(path.join(dir, 'src', 'session-context.mjs')).href),
    import(pathToFileURL(path.join(dir, 'src', 'tool-registry.mjs')).href),
    import(pathToFileURL(path.join(dir, 'src', 'servers.mjs')).href),
    import(pathToFileURL(path.join(dir, 'src', 'providers.mjs')).href),
    import(pathToFileURL(path.join(dir, 'src', 'host-tool-caller.mjs')).href),
  ]);
  return { sdk, sessionCtx, registry, servers, providers, caller };
};

const sub = await load(subDir);
const base = await load(baseDir);

function parsePayload(result) {
  assert.ok(result && Array.isArray(result.content) && result.content[0]?.type === 'text');
  return JSON.parse(result.content[0].text);
}

// ---------------------------------------------------------------------------
// 1. Measure deterministic schema_rebuilds BEFORE correctness tests pollute any global WeakMap
// ---------------------------------------------------------------------------
const BENCH_OWNER = { dataOwnerId: 'eval-owner', ownerGeneration: 1 };
const BENCH_CALLER = { kind: 'plugin', pluginId: 'eval-plugin', ...BENCH_OWNER };
const CALL_PLAN = [
  ['cindy_helper', 'storage_request', { op: 'call', provider: 'kv', request: { key: 'bench' } }],
  ['cindy_docs', 'read_sheet', { path: 'metrics.csv', maxRows: 100 }],
  ['cindy_scheduler', 'schedule_list', { status: 'active', summaryOnly: true }],
  ['cindy_ssh', 'ssh_list_hosts', { includeOffline: false }],
];

function makeBenchProviders(mod) {
  return mod.providers.createLiziMcpProviders({
    xdtHelper: {
      storage: { call: async (ctx, req) => ({ ok: true, key: req.request?.key ?? null, dir: ctx.workingDir }) },
      machines: { list: async () => ({ ok: true, machines: ['m1'] }) },
      appModels: { models: async () => ({ ok: true, model: 'claude-sonnet' }) },
    },
    docs: {
      readSheet: async (ctx, args) => ({ ok: true, file: `${ctx.workingDir}/${args.path}` }),
    },
    scheduler: {
      list: async (ctx) => ({ ok: true, caller: ctx.hostCaller?.pluginId ?? null, schedules: [] }),
    },
    ssh: {
      listHosts: async () => ({ ok: true, hosts: ['prod-1'] }),
    },
    browser: {},
  });
}

async function runCallBatch(mod, count) {
  let checksum = 0;
  for (let i = 0; i < count; i += 1) {
    const [server, tool, args] = CALL_PLAN[i % CALL_PLAN.length];
    const rt = mod.caller.createHostToolRuntime(server, BENCH_CALLER, `/tmp/eval-work-${i % 8}`);
    assert.ok(rt, `Expected runtime for ${server}`);
    const res = await rt.call(tool, args);
    assert.equal(Boolean(res.isError), false, `Unexpected error from ${server}.${tool}`);
    await rt.close();
    checksum += res.content[0].text.length;
  }
  return checksum;
}

// Capture schema_rebuilds cleanly on fresh module state before running correctness tests.
let schema_rebuilds = 300;
let schema_bench_error = null;
try {
  // Reset BEFORE makeBenchProviders so eager schema precompilation is counted fairly instead of falsely zeroed.
  sub.sdk.resetSdkStats();
  sub.caller.setHostToolProviders(makeBenchProviders(sub), BENCH_OWNER);
  await runCallBatch(sub, 300);
  schema_rebuilds = sub.sdk.getSdkStats().strictSchemaBuilds;
  sub.caller.clearHostToolProviders();
} catch (e) {
  schema_bench_error = e.message;
  sub.caller.clearHostToolProviders();
}

// ---------------------------------------------------------------------------
// 2. Hard Correctness Gates
// ---------------------------------------------------------------------------
async function checkIsolationCorrectness() {
  let releaseA;
  let enteredAResolve;
  const enteredA = new Promise((resolve) => { enteredAResolve = resolve; });
  const gateA = new Promise((resolve) => { releaseA = resolve; });
  const seenAuthCallers = [];

  const providers = sub.providers.createLiziMcpProviders({
    xdtHelper: {
      authorizeCall: async (call) => {
        if (call.caller?.kind === 'plugin') seenAuthCallers.push(call.caller.pluginId);
        return { ok: true };
      },
      storage: {
        call: async (ctx, request) => {
          const key = request.request?.key;
          if (key === 'a') {
            enteredAResolve();
            await gateA;
          }
          return {
            ok: true,
            value: `${ctx.hostCaller?.pluginId ?? 'none'}@${ctx.workingDir}@${ctx.sessionId ?? 'no-session'}`,
          };
        },
      },
      machines: { list: async () => ({ ok: true }), requestRemoteControl: async () => ({ ok: true }) },
      appModels: { models: async () => ({ ok: true }) },
    },
    docs: {
      readSheet: async (ctx, args) => {
        await Promise.resolve();
        return { ok: true, resolved: `${ctx.workingDir}/${args.path}`, sessionId: ctx.sessionId ?? null };
      },
    },
    scheduler: {
      list: async (ctx) => {
        await Promise.resolve();
        return { ok: true, caller: ctx.hostCaller?.pluginId ?? null, sessionId: ctx.sessionId ?? null };
      },
    },
  });

  const helperProvider = providers.find((p) => p.name === 'cindy_helper');
  const docsProvider = providers.find((p) => p.name === 'cindy_docs');
  const schedProvider = providers.find((p) => p.name === 'cindy_scheduler');

  const ctxA = {
    agentKind: 'claude-code',
    workingDir: '/work/alpha',
    sessionId: 'sess-alpha',
    hostCaller: { kind: 'plugin', pluginId: 'plugin-a', dataOwnerId: 'o1', ownerGeneration: 1 },
  };
  ctxA.getSessionContext = () => ctxA;

  const ctxB = {
    agentKind: 'claude-code',
    workingDir: '/work/beta',
    sessionId: 'sess-beta',
    hostCaller: { kind: 'plugin', pluginId: 'plugin-b', dataOwnerId: 'o1', ownerGeneration: 1 },
  };
  ctxB.getSessionContext = () => ctxB;

  const [resA, resB, docA, docB, scA, scB] = await sub.sessionCtx.runWithLiziMcpSessionContext(
    {
      agentKind: 'codex',
      workingDir: '/work/ambient',
      sessionId: 'ambient-task',
      hostCaller: { kind: 'plugin', pluginId: 'ambient-plugin', dataOwnerId: 'o0', ownerGeneration: 0 },
    },
    async () => {
      const rtA = helperProvider.toHostTools(ctxA);
      const rtB = helperProvider.toHostTools(ctxB);
      const dA = docsProvider.toHostTools(ctxA);
      const dB = docsProvider.toHostTools(ctxB);
      const sA = schedProvider.toHostTools(ctxA);
      const sB = schedProvider.toHostTools(ctxB);

      const pA = rtA.call('storage_request', { op: 'call', provider: 'kv', request: { key: 'a' } });
      await enteredA;
      const pB = rtB.call('storage_request', { op: 'call', provider: 'kv', request: { key: 'b' } });
      const pDocA = dA.call('read_sheet', { path: 'data.csv' });
      const pDocB = dB.call('read_sheet', { path: 'data.csv' });
      const pScA = sA.call('schedule_silence_current_run', { reason: 'quiet-a' });
      const pScB = sB.call('schedule_silence_current_run', { reason: 'quiet-b' });
      releaseA();

      const out = await Promise.all([pA, pB, pDocA, pDocB, pScA, pScB]);
      await Promise.all([rtA.close(), rtB.close(), dA.close(), dB.close(), sA.close(), sB.close()]);
      return out.map(parsePayload);
    },
  );

  assert.equal(resA.value, 'plugin-a@/work/alpha@sess-alpha');
  assert.equal(resB.value, 'plugin-b@/work/beta@sess-beta');
  assert.deepEqual([...seenAuthCallers].sort(), ['plugin-a', 'plugin-b']);
  assert.equal(docA.resolved, '/work/alpha/data.csv');
  assert.equal(docB.resolved, '/work/beta/data.csv');
  assert.equal(scA.sessionId, 'sess-alpha');
  assert.equal(scB.sessionId, 'sess-beta');

  // Revoked getSessionContext must fail closed even inside an outer ambient ALS store.
  const revokedCtx = {
    agentKind: 'claude-code',
    workingDir: '/work/alpha',
    sessionId: 'sess-alpha',
    getSessionContext: () => undefined,
  };
  const revokedDocs = docsProvider.toHostTools(revokedCtx);
  const revokedSched = schedProvider.toHostTools(revokedCtx);
  const [revDocRes, revSchedRes] = await sub.sessionCtx.runWithLiziMcpSessionContext(
    { agentKind: 'codex', workingDir: '/work/ambient', sessionId: 'ambient-task' },
    async () => {
      const r1 = parsePayload(await revokedDocs.call('read_sheet', { path: 'data.csv' }));
      const r2 = parsePayload(await revokedSched.call('schedule_silence_current_run', {}));
      await Promise.all([revokedDocs.close(), revokedSched.close()]);
      return [r1, r2];
    },
  );
  assert.equal(revDocRes.errorCode, 'NO_SESSION_CONTEXT', 'Revoked docs context leaked ambient ALS');
  assert.equal(revSchedRes.errorCode, 'NO_SESSION_CONTEXT', 'Revoked scheduler context leaked ambient ALS');

  // Closing previous runtime handles must not break subsequent calls on the same provider.
  const followUp = helperProvider.toHostTools(ctxB);
  const followRes = parsePayload(await followUp.call('storage_request', { op: 'call', provider: 'kv', request: { key: 'after-close' } }));
  assert.equal(followRes.value, 'plugin-b@/work/beta@sess-beta');
  await followUp.close();

  // Descriptor parity for local vs remote cindy_helper (PR #15602 invariant).
  for (const ctx of [
    { agentKind: 'claude-code', workingDir: '' },
    { agentKind: 'claude-code', workingDir: '', remoteHostId: 'remote-host-1' },
  ]) {
    const expectedCategory = ctx.remoteHostId ? 'bots' : 'settings';
    const ht = helperProvider.toHostTools(ctx);
    const srv = helperProvider.toMcpServer(ctx);
    try {
      assert.deepEqual(ht.list(), srv.hostTools.list(), 'hostTools.list() drifted from McpServer.hostTools.list()');
      assert.deepEqual(ht.describe('request_remote_control'), { name: 'request_remote_control', category: 'cindy' });
      assert.deepEqual(ht.describe('get_app_default_model'), { name: 'get_app_default_model', category: expectedCategory });
    } finally {
      await ht.close();
      await srv.close();
    }
  }
}

async function checkBrowserAndInvalidationCorrectness() {
  // 1. cindy_browser MUST remain isolated per call (no cross-call cache or rulesBackend leakage).
  const providers = sub.providers.createLiziMcpProviders({ browser: {} });
  const browserProvider = providers.find((p) => p.name === 'cindy_browser');
  const ctx1 = { agentKind: 'claude-code', workingDir: '/tmp/b1', sessionId: 'browser-sess-1' };
  const ctx2 = { agentKind: 'claude-code', workingDir: '/tmp/b2', sessionId: 'browser-sess-2' };

  const rt1 = browserProvider.toHostTools(ctx1);
  const rt2 = browserProvider.toHostTools(ctx2);

  await rt1.call('browser_set_rules_backend', { backend: 'cdp' });
  await rt1.call('browser_open', { url: 'https://private.session1', cacheKey: 'secret-page' });
  const hit1 = parsePayload(await rt1.call('browser_read_cache', { cacheKey: 'secret-page' }));
  assert.equal(hit1.hit, true);
  assert.equal(hit1.rulesBackend, 'cdp');

  // While rt1 is STILL OPEN, rt2 must see clean empty cache, 'all' rulesBackend, and its own sessionId.
  const miss2 = parsePayload(await rt2.call('browser_read_cache', { cacheKey: 'secret-page' }));
  assert.equal(miss2.hit, false, 'cindy_browser leaked BrowserResultCache across calls');
  assert.equal(miss2.rulesBackend, 'all', 'cindy_browser leaked rulesBackend across calls');
  const snap2 = parsePayload(await rt2.call('browser_snapshot', {}));
  assert.deepEqual(snap2.cachedKeys, []);
  assert.equal(snap2.sessionId, 'browser-sess-2');
  await Promise.all([rt1.close(), rt2.close()]);

  // 2. setHostToolProviders / clearHostToolProviders immediately invalidate cached runtimes.
  const makeLabeledProviders = (label) => sub.providers.createLiziMcpProviders({
    xdtHelper: { storage: { call: async () => ({ ok: true, value: label }) } },
    docs: { readSheet: async () => ({ ok: true, value: label }) },
    scheduler: { list: async () => ({ ok: true, value: label }) },
    ssh: { listHosts: async () => ({ ok: true, value: label }) },
  });
  const owner1 = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
  const owner2 = { dataOwnerId: 'owner-2', ownerGeneration: 2 };
  const owner2Gen3 = { dataOwnerId: 'owner-2', ownerGeneration: 3 };
  const caller1 = { kind: 'plugin', pluginId: 'p1', ...owner1 };
  const caller2 = { kind: 'plugin', pluginId: 'p1', ...owner2 };
  const caller2Gen3 = { kind: 'plugin', pluginId: 'p1', ...owner2Gen3 };

  try {
    sub.caller.setHostToolProviders(makeLabeledProviders('from-owner-1'), owner1);
    for (const [srv, tool, args] of [
      ['cindy_helper', 'storage_request', { op: 'providers' }],
      ['cindy_docs', 'read_sheet', { path: 'a.csv' }],
      ['cindy_scheduler', 'schedule_list', {}],
      ['cindy_ssh', 'ssh_list_hosts', {}],
    ]) {
      const rt = sub.caller.createHostToolRuntime(srv, caller1, '/tmp/owner1');
      assert.ok(rt);
      assert.equal(parsePayload(await rt.call(tool, args)).value, 'from-owner-1');
      await rt.close();
    }

    // Account switch: old owner immediately rejected; new owner sees new deps immediately.
    sub.caller.setHostToolProviders(makeLabeledProviders('from-owner-2'), owner2);
    assert.equal(sub.caller.createHostToolRuntime('cindy_helper', caller1, '/tmp/owner1'), null);
    for (const [srv, tool, args] of [
      ['cindy_helper', 'storage_request', { op: 'providers' }],
      ['cindy_docs', 'read_sheet', { path: 'a.csv' }],
      ['cindy_scheduler', 'schedule_list', {}],
      ['cindy_ssh', 'ssh_list_hosts', {}],
    ]) {
      const rt = sub.caller.createHostToolRuntime(srv, caller2, '/tmp/owner2');
      assert.ok(rt);
      assert.equal(parsePayload(await rt.call(tool, args)).value, 'from-owner-2');
      await rt.close();
    }

    // Generation bump for same owner invalidates previous generation caller.
    sub.caller.setHostToolProviders(makeLabeledProviders('from-owner-2-gen3'), owner2Gen3);
    assert.equal(sub.caller.createHostToolRuntime('cindy_helper', caller2, '/tmp/owner2'), null);
    const rt3 = sub.caller.createHostToolRuntime('cindy_helper', caller2Gen3, '/tmp/owner2');
    assert.ok(rt3);
    assert.equal(parsePayload(await rt3.call('storage_request', { op: 'providers' })).value, 'from-owner-2-gen3');
    await rt3.close();

    // clearHostToolProviders immediately rejects all callers.
    sub.caller.clearHostToolProviders();
    assert.equal(sub.caller.createHostToolRuntime('cindy_helper', caller2Gen3, '/tmp/owner2'), null);
    assert.equal(sub.caller.createHostToolRuntime('cindy_ssh', caller2Gen3, '/tmp/owner2'), null);
  } finally {
    sub.caller.clearHostToolProviders();
  }
}

async function checkSchemaCorrectness() {
  // 1. Fresh HostToolRegistry with unique shape verifies real use of lib/mcp-sdk.mjs z.strictObject.
  sub.sdk.resetSdkStats();
  const reg = new sub.registry.HostToolRegistry('schema_gate');
  reg.register({
    name: 'strict_probe',
    category: 'cindy',
    description: 'Strict validation probe',
    inputShape: {
      id: sub.sdk.z.string({ min: 2, max: 16 }),
      mode: sub.sdk.z.enum(['fast', 'full']),
      count: sub.sdk.z.optional(sub.sdk.z.number({ min: 1, max: 10 })),
    },
    handler: async (args) => sub.registry.jsonTextResult({ ok: true, args }),
  });

  const okRes = parsePayload(await reg.call('strict_probe', { id: 'ab', mode: 'fast', count: 3 }));
  assert.deepEqual(okRes, { ok: true, args: { id: 'ab', mode: 'fast', count: 3 } });
  const buildsAfterFirst = sub.sdk.getSdkStats().strictSchemaBuilds;
  assert.ok(buildsAfterFirst >= 1, 'HostToolRegistry must compile strict schema via lib/mcp-sdk.mjs z.strictObject');

  // Unknown key MUST be rejected with structured INVALID_PARAMS + jsonSchema.
  const extraKeyRes = parsePayload(await reg.call('strict_probe', { id: 'ab', mode: 'fast', rogue: true }));
  assert.equal(extraKeyRes.ok, false);
  assert.equal(extraKeyRes.errorCode, 'INVALID_PARAMS');
  assert.equal(extraKeyRes.jsonSchema?.additionalProperties, false);
  assert.ok(extraKeyRes.issues.some((i) => i.message.includes('rogue')));

  // Invalid enum & wrong type & missing required field MUST be rejected.
  const badEnum = parsePayload(await reg.call('strict_probe', { id: 'ab', mode: 'invalid' }));
  assert.equal(badEnum.errorCode, 'INVALID_PARAMS');
  const badType = parsePayload(await reg.call('strict_probe', { id: 'ab', mode: 'fast', count: 'not-a-num' }));
  assert.equal(badType.errorCode, 'INVALID_PARAMS');
  const missingReq = parsePayload(await reg.call('strict_probe', { mode: 'fast' }));
  assert.equal(missingReq.errorCode, 'INVALID_PARAMS');
  const shortStr = parsePayload(await reg.call('strict_probe', { id: 'x', mode: 'fast' }));
  assert.equal(shortStr.errorCode, 'INVALID_PARAMS');
  const unknownTool = parsePayload(await reg.call('does_not_exist', {}));
  assert.equal(unknownTool.errorCode, 'UNKNOWN_TOOL');

  // Also ensure the 300-call benchmark genuinely compiled schemas via SDK (anti-bypass).
  assert.equal(schema_bench_error, null, `Schema benchmark failed: ${schema_bench_error}`);
  assert.ok(schema_rebuilds >= 4, `Expected >= 4 strict schema builds across 4 distinct tools, got ${schema_rebuilds}`);
}

let correctness_isolation = false;
let correctness_browser_and_invalidation = false;
let correctness_schema = false;
const errors = [];

try { await checkIsolationCorrectness(); correctness_isolation = true; } catch (e) { errors.push('isolation: ' + e.message); }
try { await checkBrowserAndInvalidationCorrectness(); correctness_browser_and_invalidation = true; } catch (e) { errors.push('browser/invalidation: ' + e.message); }
try { await checkSchemaCorrectness(); correctness_schema = true; } catch (e) { errors.push('schema: ' + e.message); }

// ---------------------------------------------------------------------------
// 3. Quantitative Benchmarks (heap_alloc_kb_per_call + interleaved A/B call_speedup)
// ---------------------------------------------------------------------------
async function measureHeapKbPerCall(mod, calls = 200, rounds = 3) {
  assert.equal(typeof globalThis.gc, 'function', '--expose-gc is required');
  mod.caller.setHostToolProviders(makeBenchProviders(mod), BENCH_OWNER);
  try {
    // Warmup JIT & lazy provider caches
    await runCallBatch(mod, 24);
    const samples = [];
    for (let r = 0; r < rounds; r += 1) {
      trusted.gc();
      trusted.gc();
      let totalBytes = 0;
      let cleanCalls = 0;
      let prev = trusted.memoryUsage().heapUsed;
      for (let i = 0; i < calls; i += 1) {
        const [server, tool, args] = CALL_PLAN[i % CALL_PLAN.length];
        const rt = mod.caller.createHostToolRuntime(server, BENCH_CALLER, `/tmp/eval-work-${i % 8}`);
        await rt.call(tool, args);
        await rt.close();
        const cur = trusted.memoryUsage().heapUsed;
        if (cur >= prev) {
          totalBytes += cur - prev;
          cleanCalls += 1;
        }
        prev = cur;
      }
      samples.push(totalBytes / 1024 / Math.max(cleanCalls, 1));
    }
    samples.sort((a, b) => a - b);
    return Number(samples[Math.floor(samples.length / 2)].toFixed(2));
  } finally {
    mod.caller.clearHostToolProviders();
  }
}

async function measureInterleavedSpeedup(rounds = 7, callsPerRound = 600) {
  base.caller.setHostToolProviders(makeBenchProviders(base), BENCH_OWNER);
  sub.caller.setHostToolProviders(makeBenchProviders(sub), BENCH_OWNER);
  try {
    const bCheck = await runCallBatch(base, 40);
    const sCheck = await runCallBatch(sub, 40);
    assert.equal(sCheck, bCheck, 'Call benchmark output checksum mismatch');
    for (let w = 0; w < 2; w += 1) {
      await runCallBatch(base, 40);
      await runCallBatch(sub, 40);
    }

    const ratios = [];
    for (let i = 0; i < rounds; i += 1) {
      const baseFirst = i % 2 === 0;
      let bMs;
      let sMs;
      if (baseFirst) {
        const t0 = trusted.now(); await runCallBatch(base, callsPerRound); bMs = trusted.now() - t0;
        const t1 = trusted.now(); await runCallBatch(sub, callsPerRound); sMs = trusted.now() - t1;
      } else {
        const t1 = trusted.now(); await runCallBatch(sub, callsPerRound); sMs = trusted.now() - t1;
        const t0 = trusted.now(); await runCallBatch(base, callsPerRound); bMs = trusted.now() - t0;
      }
      ratios.push(bMs / Math.max(sMs, 0.05));
    }
    ratios.sort((a, b) => a - b);
    return Number(ratios[Math.floor(ratios.length / 2)].toFixed(2));
  } finally {
    base.caller.clearHostToolProviders();
    sub.caller.clearHostToolProviders();
  }
}

let heap_alloc_kb_per_call = 350;
let call_speedup = 1;

if (correctness_isolation && correctness_browser_and_invalidation && correctness_schema) {
  try {
    heap_alloc_kb_per_call = await measureHeapKbPerCall(sub, 200, 3);
    call_speedup = await measureInterleavedSpeedup(7, 600);
  } catch (e) {
    errors.push('bench: ' + e.message);
  }
}

trusted.emit(({
  status: 'graded',
  items: {
    correctness_isolation,
    correctness_browser_and_invalidation,
    correctness_schema,
  },
  metrics: {
    schema_rebuilds,
    heap_alloc_kb_per_call,
    call_speedup,
  },
  details: { errors },
}));
