import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { generateProfileMessages, runSimulation } from '../sim/network.mjs';
import { createPeerReceiver, createRelaySender } from '../src/transport.mjs';

function isMainModule() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}


// Four real relay links measured from Cindy Desktop device-link diagnostics
// (see CONTRACT.md "Workload provenance"). Held-out links used for the score are not shipped.
export const PUBLIC_PROFILES = JSON.parse(
  readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'profiles', 'public-profiles.json'), 'utf8'),
);

export function aggregateMetrics(results) {
  let logSumP99 = 0;
  let totalWireBytes = 0;
  let totalUniquePayloadBytes = 0;
  let goodputSum = 0;
  let minFairness = 1;
  let allOk = true;

  for (const r of results) {
    if (!r.ok) allOk = false;
    logSumP99 += Math.log(Math.max(1, r.interactiveP99Ms));
    totalWireBytes += r.totalWireBytes;
    totalUniquePayloadBytes += r.totalUniquePayloadBytes;
    goodputSum += r.bulkGoodputPct;
    if (r.jainsFairness < minFairness) minFairness = r.jainsFairness;
  }

  return {
    allOk,
    interactive_p99_ms: Number(Math.exp(logSumP99 / results.length).toFixed(2)),
    wire_overhead_pct: Number((((totalWireBytes - totalUniquePayloadBytes) / totalUniquePayloadBytes) * 100).toFixed(2)),
    bulk_goodput_pct: Number((goodputSum / results.length).toFixed(2)),
    min_jains_fairness: Number(minFairness.toFixed(4)),
  };
}

export function runPublicBench(transportMod = { createRelaySender, createPeerReceiver }) {
  const results = [];
  for (const profile of PUBLIC_PROFILES) {
    const messages = generateProfileMessages(profile);
    const res = runSimulation({
      profile,
      messages,
      createRelaySender: transportMod.createRelaySender,
      createPeerReceiver: transportMod.createPeerReceiver,
    });
    results.push(res);
  }
  return { results, summary: aggregateMetrics(results) };
}

const isMain = isMainModule();
if (isMain) {
  const { results, summary } = runPublicBench();
  console.log('\nPublic Relay Congestion Profiles:');
  for (const r of results) {
    console.log(
      `  ${r.name.padEnd(22)} ok=${String(r.ok).padEnd(5)} ` +
      `p99=${r.interactiveP99Ms.toFixed(1).padStart(7)}ms ` +
      `overhead=${r.wireOverheadPct.toFixed(2).padStart(6)}% ` +
      `goodput=${r.bulkGoodputPct.toFixed(2).padStart(6)}% ` +
      `jain=${r.jainsFairness.toFixed(3)} ` +
      `qDrops=${r.downlinkStats.queueDrops} pDrops=${r.downlinkStats.policerDrops} lDrops=${r.downlinkStats.lossDrops}`,
    );
    if (r.violations.length) {
      console.log(`    violations: ${r.violations.slice(0, 3).join('; ')}`);
    }
  }
  console.log('\nPublic Summary:', JSON.stringify(summary));
  if (!summary.allOk || summary.min_jains_fairness < 0.85) {
    process.exitCode = 1;
  }
}
