import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { generateProfileMessages, runSimulation } from '../sim/network.mjs';
import { createPeerReceiver, createRelaySender } from '../src/transport.mjs';
import { realpathSync } from 'node:fs';

function isMainModule() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

const KiB = 1024;

export const PUBLIC_PROFILES = [
  {
    name: 'cellular-mixed',
    seed: 10101,
    peers: ['peer-0', 'peer-1', 'peer-2', 'peer-3'],
    downlink: {
      bitsPerSecond: 4_000_000,
      propagationDelayMs: 50,
      jitterMs: 10,
      jitterFifo: true,
      lossProb: 0.015,
      queueBytes: 64_000,
    },
    uplink: {
      bitsPerSecond: 4_000_000,
      propagationDelayMs: 50,
      jitterMs: 8,
      jitterFifo: true,
      lossProb: 0.01,
      queueBytes: 64_000,
    },
    bulkPeers: [
      {
        peerId: 'peer-0',
        streamId: 'bulk-0',
        messageSizes: [96, 128, 64, 128, 96, 128, 64, 128, 128].map((k) => k * KiB),
        waveTimesMs: [0, 900, 1800],
      },
      {
        peerId: 'peer-1',
        streamId: 'bulk-0',
        messageSizes: [128, 64, 128, 96, 128, 64, 128, 96, 128].map((k) => k * KiB),
        waveTimesMs: [0, 900, 1800],
      },
    ],
    interactive: {
      count: 120,
      minBytes: 120,
      maxBytes: 900,
      deadlineMs: 18_000,
      windows: [[120, 3600]],
      peers: ['peer-2', 'peer-3', 'peer-0', 'peer-2', 'peer-3', 'peer-1'],
    },
  },
  {
    name: 'airplane-wifi',
    seed: 20202,
    peers: ['peer-0', 'peer-1', 'peer-2'],
    downlink: {
      bitsPerSecond: 1_200_000,
      propagationDelayMs: 220,
      jitterMs: 22,
      jitterFifo: true,
      lossProb: 0.04,
      burstEveryMs: 3200,
      burstLenMs: 160,
      burstLossProb: 0.45,
      queueBytes: 48_000,
    },
    uplink: {
      bitsPerSecond: 1_200_000,
      propagationDelayMs: 220,
      jitterMs: 18,
      jitterFifo: true,
      lossProb: 0.02,
      queueBytes: 48_000,
    },
    bulkPeers: [
      {
        peerId: 'peer-0',
        streamId: 'bulk-0',
        messageSizes: [48, 64, 32, 64, 48, 64, 64].map((k) => k * KiB),
        waveTimesMs: [0, 1400, 2800],
      },
      {
        peerId: 'peer-1',
        streamId: 'bulk-0',
        messageSizes: [64, 48, 64, 32, 64, 48, 64].map((k) => k * KiB),
        waveTimesMs: [0, 1400, 2800],
      },
    ],
    interactive: {
      count: 100,
      minBytes: 120,
      maxBytes: 850,
      deadlineMs: 20_000,
      windows: [[150, 4600]],
      peers: ['peer-2', 'peer-2', 'peer-0', 'peer-2', 'peer-1'],
    },
  },
  {
    name: 'shallow-queue-fanout',
    seed: 30303,
    peers: ['peer-0', 'peer-1', 'peer-2', 'peer-3', 'peer-4'],
    downlink: {
      bitsPerSecond: 6_000_000,
      propagationDelayMs: 35,
      jitterMs: 5,
      jitterFifo: true,
      lossProb: 0.01,
      queueBytes: 24_000,
    },
    uplink: {
      bitsPerSecond: 6_000_000,
      propagationDelayMs: 35,
      jitterMs: 5,
      jitterFifo: true,
      lossProb: 0.005,
      queueBytes: 48_000,
    },
    bulkPeers: [
      {
        peerId: 'peer-0',
        streamId: 'bulk-0',
        messageSizes: [96, 128, 64, 128, 96, 128, 64, 128, 128].map((k) => k * KiB),
        waveTimesMs: [0, 900, 1800],
      },
      {
        peerId: 'peer-1',
        streamId: 'bulk-0',
        messageSizes: [128, 64, 128, 96, 128, 64, 128, 96, 128].map((k) => k * KiB),
        waveTimesMs: [0, 900, 1800],
      },
      {
        peerId: 'peer-2',
        streamId: 'bulk-0',
        messageSizes: [64, 128, 96, 128, 64, 128, 96, 128, 128].map((k) => k * KiB),
        waveTimesMs: [0, 900, 1800],
      },
    ],
    interactive: {
      count: 140,
      minBytes: 150,
      maxBytes: 900,
      deadlineMs: 18_000,
      windows: [[100, 3600]],
      peers: ['peer-3', 'peer-4', 'peer-3', 'peer-4', 'peer-0'],
    },
  },
  {
    name: 'cloud-policer-outage',
    seed: 40404,
    peers: ['peer-0', 'peer-1', 'peer-2', 'peer-3'],
    downlink: {
      bitsPerSecond: 5_000_000,
      bucketBytesPerSec: 437_500,
      bucketDepthBytes: 40_000,
      propagationDelayMs: 40,
      jitterMs: 8,
      jitterFifo: true,
      lossProb: 0.01,
      queueBytes: 64_000,
      outages: [[2200, 4000]],
    },
    uplink: {
      bitsPerSecond: 5_000_000,
      propagationDelayMs: 40,
      jitterMs: 6,
      jitterFifo: true,
      lossProb: 0.005,
      queueBytes: 64_000,
      outages: [[2200, 4000]],
    },
    bulkPeers: [
      {
        peerId: 'peer-0',
        streamId: 'bulk-0',
        messageSizes: [96, 128, 64, 128, 96, 128, 64, 128, 128].map((k) => k * KiB),
        waveTimesMs: [0, 900, 4100],
      },
      {
        peerId: 'peer-1',
        streamId: 'bulk-0',
        messageSizes: [128, 64, 128, 96, 128, 64, 128, 96, 128].map((k) => k * KiB),
        waveTimesMs: [0, 900, 4100],
      },
    ],
    interactive: {
      count: 120,
      minBytes: 120,
      maxBytes: 900,
      deadlineMs: 18_000,
      windows: [[120, 1950], [4080, 6100]],
      peers: ['peer-2', 'peer-3', 'peer-2', 'peer-3', 'peer-0'],
    },
  },
];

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
