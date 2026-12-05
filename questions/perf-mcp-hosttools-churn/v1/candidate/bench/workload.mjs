import { performance } from 'node:perf_hooks';

import { getSdkStats, resetSdkStats } from '../lib/mcp-sdk.mjs';
import { createLiziMcpProviders } from '../src/providers.mjs';
import {
  clearHostToolProviders,
  createHostToolRuntime,
  setHostToolProviders,
} from '../src/host-tool-caller.mjs';

const owner = { dataOwnerId: 'bench-owner', ownerGeneration: 1 };
const caller = { kind: 'plugin', pluginId: 'bench-plugin', ...owner };

const providers = createLiziMcpProviders({
  xdtHelper: {
    storage: { call: async (ctx, req) => ({ ok: true, key: req.request?.key ?? null, dir: ctx.workingDir }) },
    machines: { list: async () => ({ ok: true, machines: [] }) },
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

setHostToolProviders(providers, owner);

const CALL_PLAN = [
  ['cindy_helper', 'storage_request', { op: 'call', provider: 'kv', request: { key: 'k1' } }],
  ['cindy_docs', 'read_sheet', { path: 'report.csv', maxRows: 50 }],
  ['cindy_scheduler', 'schedule_list', { status: 'active', summaryOnly: true }],
  ['cindy_ssh', 'ssh_list_hosts', { includeOffline: false }],
];

async function invokeOne(i) {
  const [server, tool, args] = CALL_PLAN[i % CALL_PLAN.length];
  const rt = createHostToolRuntime(server, caller, `/tmp/work-${i % 8}`);
  const res = await rt.call(tool, args);
  await rt.close();
  return res.content[0].text.length;
}

// 1. Deterministic schema rebuild count across 300 calls
resetSdkStats();
let totalLen = 0;
for (let i = 0; i < 300; i += 1) {
  totalLen += await invokeOne(i);
}
const { strictSchemaBuilds: schemaRebuilds300, mcpServerBuilds: mcpServerBuilds300 } = getSdkStats();

// 2. Heap allocation per call across 200 calls (requires --expose-gc)
let heapAllocKbPerCall = null;
if (typeof globalThis.gc === 'function') {
  for (let w = 0; w < 20; w += 1) await invokeOne(w);
  globalThis.gc();
  globalThis.gc();
  let bytes = 0;
  let clean = 0;
  let prev = process.memoryUsage().heapUsed;
  for (let i = 0; i < 200; i += 1) {
    await invokeOne(i);
    const cur = process.memoryUsage().heapUsed;
    if (cur >= prev) {
      bytes += cur - prev;
      clean += 1;
    }
    prev = cur;
  }
  heapAllocKbPerCall = Number((bytes / 1024 / Math.max(clean, 1)).toFixed(2));
}

// 3. Throughput across 300 calls
const t0 = performance.now();
for (let i = 0; i < 300; i += 1) {
  await invokeOne(i);
}
const calls300Ms = Number((performance.now() - t0).toFixed(2));

clearHostToolProviders();

console.log(JSON.stringify({
  schemaRebuilds300,
  mcpServerBuilds300,
  heapAllocKbPerCall,
  calls300Ms,
  checksum: totalLen,
}, null, 2));
