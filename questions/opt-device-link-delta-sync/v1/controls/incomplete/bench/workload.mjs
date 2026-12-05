import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { generateTrace } from '../lib/trace-generator.mjs';
import { runIsolatedTrace } from '../lib/rpc-harness.mjs';
import { realpathSync } from 'node:fs';

function isMainModule() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(HERE, '../src');

export async function runBenchmark(seed = 20260501) {
  const trace = generateTrace({ seed });
  const t0 = performance.now();
  const stats = await runIsolatedTrace({ srcDir: SRC_DIR, trace });
  const elapsedMs = Math.round(performance.now() - t0);

  return {
    seed,
    total_wire_bytes: stats.totalWireBytes,
    upstream_bytes: stats.upstreamBytes,
    downstream_bytes: stats.downstreamBytes,
    raw_json_bytes: trace.meta.rawJsonBytes,
    reduction_vs_raw_pct: Math.round((1 - stats.totalWireBytes / trace.meta.rawJsonBytes) * 10000) / 100,
    rpc_count: stats.rpcCount,
    total_rounds: stats.totalRounds,
    max_rounds_used: stats.maxRoundsUsed,
    max_persistent_bytes: stats.maxPersistentBytesSeen,
    elapsed_ms: elapsedMs,
    trace_meta: {
      cold_reconnects: trace.meta.coldReconnectCount,
      host_evictions: trace.meta.hostEvictCount,
      concurrent_pairs: trace.meta.concurrentPairCount,
      bulk_storms: trace.meta.bulkStormCount,
    },
    per_channel: stats.perChannel,
  };
}

if (isMainModule()) {
  const result = await runBenchmark();
  console.log(JSON.stringify(result, null, 2));
}
