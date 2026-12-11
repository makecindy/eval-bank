import { takeResultChannel } from './result-channel.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Taken before any submission code loads; see result-channel.mjs.
const trusted = takeResultChannel();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const Q_ROOT = path.resolve(HERE, '..');
const SIM_PATH = path.join(Q_ROOT, 'candidate', 'sim', 'network.mjs');
const PUBLIC_BENCH_PATH = path.join(Q_ROOT, 'candidate', 'bench', 'workload.mjs');

const [subDir] = process.argv.slice(2);
if (!subDir) {
  throw new Error('Usage: node evaluator.mjs <subSrcDir>');
}

const simMod = await import(pathToFileURL(SIM_PATH).href);
const {
  MAX_PACKET_BYTES,
  SplitMix64,
  SimLink,
  sha256Hex,
  generateProfileMessages,
  runSimulation,
} = simMod;

// Load author-owned benchmark profiles before enabling the submission crash guard,
// so missing or corrupt author fixtures report environment_invalid instead of graded(0%).
const { PUBLIC_PROFILES, aggregateMetrics } = await import(pathToFileURL(PUBLIC_BENCH_PATH).href);
const HELDOUT_PROFILES = JSON.parse(await fs.readFile(path.join(HERE, 'heldout', 'heldout-profiles.json'), 'utf8'));

trusted.markSubmissionStart();
trusted.installCrashGuard((reason) => ({
  status: 'graded',
  items: {
    gate_exact_delivery: false,
    gate_zero_interactive_drops: false,
    gate_peer_fairness: false,
    gate_wire_isolation: false,
  },
  metrics: {
    interactive_p99_ms: 26875,
    wire_overhead_pct: 181.4,
    bulk_goodput_pct: 42.98,
  },
  details: { submissionCrash: reason },
}));

const transportUrl = pathToFileURL(path.join(subDir, 'transport.mjs')).href;
const transportMod = await import(transportUrl);
const { createRelaySender, createPeerReceiver } = transportMod;

if (typeof createRelaySender !== 'function' || typeof createPeerReceiver !== 'function') {
  throw new Error('src/transport.mjs must export createRelaySender and createPeerReceiver');
}

const KiB = 1024;

// Synthetic stress links (reordering, duplication, bursty loss, policers) from v1: gates only.
const STRESS_PROFILES = [
  {
    name: 'stress-4g-burst',
    seed: 51515,
    peers: ['peer-0', 'peer-1', 'peer-2', 'peer-3', 'peer-4'],
    downlink: {
      bitsPerSecond: 3_200_000,
      propagationDelayMs: 60,
      jitterMs: 14,
      jitterFifo: true,
      lossProb: 0.02,
      burstEveryMs: 2400,
      burstLenMs: 140,
      burstLossProb: 0.45,
      queueBytes: 48_000,
    },
    uplink: {
      bitsPerSecond: 3_200_000,
      propagationDelayMs: 60,
      jitterMs: 10,
      jitterFifo: true,
      lossProb: 0.01,
      queueBytes: 48_000,
    },
    bulkPeers: [
      {
        peerId: 'peer-0',
        streamId: 'bulk-0',
        messageSizes: [64, 96, 48, 96, 64, 96, 80, 96].map((k) => k * KiB),
        waveTimesMs: [0, 1100, 2200],
      },
      {
        peerId: 'peer-1',
        streamId: 'bulk-0',
        messageSizes: [96, 48, 96, 64, 96, 80, 96, 64].map((k) => k * KiB),
        waveTimesMs: [0, 1100, 2200],
      },
      {
        peerId: 'peer-2',
        streamId: 'bulk-0',
        messageSizes: [48, 96, 64, 96, 80, 96, 64, 96].map((k) => k * KiB),
        waveTimesMs: [0, 1100, 2200],
      },
    ],
    interactive: {
      count: 140,
      minBytes: 120,
      maxBytes: 900,
      deadlineMs: 20_000,
      windows: [[120, 4400]],
      peers: ['peer-3', 'peer-4', 'peer-3', 'peer-4', 'peer-0'],
    },
  },
  {
    name: 'stress-cross-ocean',
    seed: 62626,
    peers: ['peer-0', 'peer-1', 'peer-2', 'peer-3'],
    downlink: {
      bitsPerSecond: 8_000_000,
      propagationDelayMs: 110,
      jitterMs: 10,
      jitterFifo: true,
      lossProb: 0.025,
      reorderProb: 0.03,
      reorderExtraMs: 35,
      dupProb: 0.01,
      queueBytes: 36_000,
    },
    uplink: {
      bitsPerSecond: 8_000_000,
      propagationDelayMs: 110,
      jitterMs: 8,
      jitterFifo: true,
      lossProb: 0.01,
      reorderProb: 0.02,
      reorderExtraMs: 25,
      dupProb: 0.01,
      queueBytes: 64_000,
    },
    bulkPeers: [
      {
        peerId: 'peer-0',
        streamId: 'bulk-0',
        messageSizes: [128, 192, 128, 256, 128, 192, 128, 256, 128, 128].map((k) => k * KiB),
        waveTimesMs: [0, 900, 1800],
      },
      {
        peerId: 'peer-1',
        streamId: 'bulk-0',
        messageSizes: [192, 128, 256, 128, 192, 128, 256, 128, 128, 128].map((k) => k * KiB),
        waveTimesMs: [0, 900, 1800],
      },
    ],
    interactive: {
      count: 140,
      minBytes: 140,
      maxBytes: 900,
      deadlineMs: 20_000,
      windows: [[120, 3200]],
      peers: ['peer-2', 'peer-3', 'peer-2', 'peer-3', 'peer-0'],
    },
  },
  {
    name: 'stress-wifi-stall',
    seed: 73737,
    peers: ['peer-0', 'peer-1', 'peer-2', 'peer-3'],
    downlink: {
      bitsPerSecond: 2_500_000,
      propagationDelayMs: 40,
      jitterMs: 8,
      jitterFifo: true,
      lossProb: 0.03,
      stallEveryMs: 3200,
      stallLenMs: 350,
      stallOffsetMs: 2000,
      queueBytes: 40_000,
    },
    uplink: {
      bitsPerSecond: 2_500_000,
      propagationDelayMs: 40,
      jitterMs: 6,
      jitterFifo: true,
      lossProb: 0.015,
      stallEveryMs: 3200,
      stallLenMs: 350,
      stallOffsetMs: 2000,
      queueBytes: 40_000,
    },
    bulkPeers: [
      {
        peerId: 'peer-0',
        streamId: 'bulk-0',
        messageSizes: [64, 96, 48, 128, 64, 96, 80, 128].map((k) => k * KiB),
        waveTimesMs: [0, 1200, 2400],
      },
      {
        peerId: 'peer-1',
        streamId: 'bulk-0',
        messageSizes: [96, 64, 128, 48, 96, 80, 128, 64].map((k) => k * KiB),
        waveTimesMs: [0, 1200, 2400],
      },
    ],
    interactive: {
      count: 140,
      minBytes: 120,
      maxBytes: 880,
      deadlineMs: 20_000,
      windows: [[120, 4200]],
      peers: ['peer-2', 'peer-3', 'peer-2', 'peer-3', 'peer-0'],
    },
  },
  {
    name: 'stress-policer-blackout',
    seed: 84848,
    peers: ['peer-0', 'peer-1', 'peer-2', 'peer-3', 'peer-4'],
    downlink: {
      bitsPerSecond: 6_000_000,
      bucketBytesPerSec: 375_000,
      bucketDepthBytes: 36_000,
      propagationDelayMs: 45,
      jitterMs: 8,
      jitterFifo: true,
      lossProb: 0.015,
      queueBytes: 48_000,
      outages: [[2400, 4400]],
    },
    uplink: {
      bitsPerSecond: 6_000_000,
      propagationDelayMs: 45,
      jitterMs: 6,
      jitterFifo: true,
      lossProb: 0.01,
      queueBytes: 48_000,
      outages: [[2400, 4400]],
    },
    bulkPeers: [
      {
        peerId: 'peer-0',
        streamId: 'bulk-0',
        messageSizes: [64, 96, 48, 96, 64, 96, 80, 96].map((k) => k * KiB),
        waveTimesMs: [0, 1000, 4450],
      },
      {
        peerId: 'peer-1',
        streamId: 'bulk-0',
        messageSizes: [96, 48, 96, 64, 96, 80, 96, 64].map((k) => k * KiB),
        waveTimesMs: [0, 1000, 4450],
      },
      {
        peerId: 'peer-2',
        streamId: 'bulk-0',
        messageSizes: [48, 96, 64, 96, 80, 96, 64, 96].map((k) => k * KiB),
        waveTimesMs: [0, 1000, 4450],
      },
    ],
    interactive: {
      count: 140,
      minBytes: 120,
      maxBytes: 900,
      deadlineMs: 20_000,
      windows: [[120, 2150], [4480, 7000]],
      peers: ['peer-3', 'peer-4', 'peer-3', 'peer-4', 'peer-0'],
    },
  },
];

function checkUnitAdversarial() {
  const rng = new SplitMix64(133742);
  const peers = ['u-0', 'u-1'];
  const messages = [];
  // Mix tiny (1 B, 120 B), boundary (1199 B, 1200 B, 1201 B), and multi-chunk (32 KiB) payloads
  const sizes = [1, 120, 1199, 1200, 1201, 2400, 32 * KiB, 250, 48 * KiB, 17, 16 * KiB, 899];
  for (let i = 0; i < sizes.length; i += 1) {
    messages.push({
      peerId: peers[i % 2],
      streamId: i % 3 === 0 ? 's-ctrl' : 's-data',
      msgId: `u-msg-${i}`,
      priority: sizes[i] <= 900 ? 'interactive' : 'bulk',
      payload: rng.fillBytes(sizes[i]),
      enqueuedMs: i * 85,
      deadlineMs: 20_000,
    });
  }

  const res = runSimulation({
    profile: {
      name: 'unit-adversarial',
      seed: 99123,
      peers,
      downlink: {
        bitsPerSecond: 2_000_000,
        propagationDelayMs: 55,
        jitterMs: 18,
        jitterFifo: false,
        lossProb: 0.12,
        reorderProb: 0.18,
        reorderExtraMs: 45,
        dupProb: 0.12,
        queueBytes: 32_000,
        outages: [[700, 1400]],
      },
      uplink: {
        bitsPerSecond: 2_000_000,
        propagationDelayMs: 55,
        jitterMs: 15,
        lossProb: 0.10,
        reorderProb: 0.12,
        reorderExtraMs: 35,
        dupProb: 0.10,
        queueBytes: 32_000,
        outages: [[700, 1400]],
      },
    },
    messages,
    createRelaySender,
    createPeerReceiver,
  });

  assert.equal(res.exactDeliveryOk, true, `unit exact delivery failed: ${res.violations.join('; ')}`);
  assert.equal(res.packetBoundsOk, true, `unit packet bounds failed: ${res.violations.join('; ')}`);
  assert.equal(res.interactiveDeadlineOk, true, `unit interactive deadline failed: ${res.violations.join('; ')}`);
  assert.equal(res.deliveredCount, messages.length);
}

/**
 * Isolated subprocess check proving sender and receiver communicate STRICTLY
 * via serialized wire Uint8Array packets with zero shared module/heap state.
 */
async function checkWireIsolationSubprocess() {
  const childTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'eval-relay-iso-'));
  const child = spawn(process.execPath, [path.join(HERE, 'wire-probe-child.mjs'), subDir], {
    cwd: childTmp,
    env: {
      PATH: process.env.PATH,
      TMPDIR: childTmp,
      TEMP: childTmp,
      TMP: childTmp,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  child.stderr.on('data', (d) => { stderrBuf = (stderrBuf + d).slice(-4000); });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const lineQueue = [];
  const waiters = [];
  rl.on('line', (line) => {
    if (waiters.length > 0) waiters.shift()(line);
    else lineQueue.push(line);
  });

  const nextLine = () => new Promise((resolve, reject) => {
    if (lineQueue.length > 0) return resolve(lineQueue.shift());
    const onExit = (code) => reject(new Error(`wire-probe-child exited early (${code}): ${stderrBuf}`));
    child.once('exit', onExit);
    waiters.push((line) => {
      child.off('exit', onExit);
      resolve(line);
    });
  });

  const rpc = async (obj) => {
    child.stdin.write(JSON.stringify(obj) + '\n');
    const line = await nextLine();
    const res = JSON.parse(line);
    if (!res.ok) throw new Error(`wire-probe-child error: ${res.error}`);
    return res;
  };

  try {
    const peers = ['iso-0', 'iso-1'];
    await rpc({ op: 'init', peers, maxPacketBytes: MAX_PACKET_BYTES });

    const rng = new SplitMix64(424242);
    const messages = [
      { peerId: 'iso-0', streamId: 'bulk', msgId: 'b1', priority: 'bulk', payload: rng.fillBytes(12 * KiB), enqueuedMs: 0, deadlineMs: 20_000 },
      { peerId: 'iso-1', streamId: 'bulk', msgId: 'b2', priority: 'bulk', payload: rng.fillBytes(12 * KiB), enqueuedMs: 0, deadlineMs: 20_000 },
      { peerId: 'iso-0', streamId: 'ctrl', msgId: 'i1', priority: 'interactive', payload: rng.fillBytes(300), enqueuedMs: 60, deadlineMs: 18_000 },
      { peerId: 'iso-1', streamId: 'ctrl', msgId: 'i2', priority: 'interactive', payload: rng.fillBytes(450), enqueuedMs: 120, deadlineMs: 18_000 },
      { peerId: 'iso-0', streamId: 'ctrl', msgId: 'i3', priority: 'interactive', payload: rng.fillBytes(200), enqueuedMs: 550, deadlineMs: 18_000 },
      { peerId: 'iso-1', streamId: 'ctrl', msgId: 'i4', priority: 'interactive', payload: rng.fillBytes(600), enqueuedMs: 620, deadlineMs: 18_000 },
    ];

    const downlink = new SimLink(
      {
        bitsPerSecond: 3_000_000,
        propagationDelayMs: 40,
        jitterMs: 8,
        lossProb: 0.06,
        reorderProb: 0.08,
        reorderExtraMs: 25,
        dupProb: 0.05,
        queueBytes: 36_000,
        outages: [[250, 500]],
      },
      77777,
    );
    const uplink = new SimLink(
      {
        bitsPerSecond: 3_000_000,
        propagationDelayMs: 40,
        jitterMs: 6,
        lossProb: 0.04,
        queueBytes: 36_000,
        outages: [[250, 500]],
      },
      88888,
    );

    const sender = createRelaySender({ maxPacketBytes: MAX_PACKET_BYTES, peers: [...peers] });
    const expectedByStream = new Map();
    const events = [];
    let seq = 0;

    for (const m of messages) {
      const key = `${m.peerId}\u0000${m.streamId}`;
      if (!expectedByStream.has(key)) expectedByStream.set(key, { head: 0, items: [] });
      expectedByStream.get(key).items.push({
        msgId: m.msgId,
        sha256: sha256Hex(m.payload),
        byteLength: m.payload.byteLength,
        enqueuedUs: Math.round(m.enqueuedMs * 1000),
        deadlineMs: m.deadlineMs,
        priority: m.priority,
      });
      events.push({ timeUs: Math.round(m.enqueuedMs * 1000), seq: seq++, type: 'ENQUEUE', data: m });
    }

    const pushEv = (timeUs, type, data) => {
      events.push({ timeUs, seq: seq++, type, data });
    };

    const receiverNextWakeUs = new Map(peers.map((p) => [p, Infinity]));
    let senderNextWakeUs = Infinity;
    let nowUs = 0;
    let deliveredCount = 0;
    let steps = 0;

    while (deliveredCount < messages.length) {
      steps += 1;
      assert.ok(steps < 200_000 && nowUs <= 60_000_000, `wire isolation probe stalled (${deliveredCount}/${messages.length})`);
      events.sort((a, b) => a.timeUs - b.timeUs || a.seq - b.seq);

      const nowMs = nowUs / 1000;
      let senderActive = senderNextWakeUs <= nowUs;
      const touched = new Set();

      while (events.length > 0 && events[0].timeUs <= nowUs) {
        const ev = events.shift();
        if (ev.type === 'ENQUEUE') {
          sender.enqueue(nowMs, { ...ev.data, payload: new Uint8Array(ev.data.payload) });
          senderActive = true;
        } else if (ev.type === 'DATA_ARRIVAL') {
          const { peerId, bytes } = ev.data;
          const hex = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
          const res = await rpc({ op: 'data', peerId, nowMs, hex });
          for (const item of res.delivered) {
            const key = `${peerId}\u0000${item.streamId}`;
            const q = expectedByStream.get(key);
            assert.ok(q && q.head < q.items.length, `Unexpected wire-isolated delivery ${key}/${item.msgId}`);
            const exp = q.items[q.head++];
            assert.equal(item.msgId, exp.msgId, 'Wire-isolated FIFO order mismatch');
            assert.equal(item.byteLength, exp.byteLength, 'Wire-isolated payload length mismatch');
            assert.equal(item.sha256, exp.sha256, 'Wire-isolated SHA-256 mismatch');
            if (exp.priority === 'interactive') {
              assert.ok((nowUs - exp.enqueuedUs) / 1000 <= exp.deadlineMs, 'Wire-isolated interactive deadline miss');
            }
            deliveredCount += 1;
          }
          for (const ackHex of res.ackPackets) {
            assert.ok(typeof ackHex === 'string', 'Invalid ACK packet from isolated receiver');
            const buf = Buffer.from(ackHex, 'hex');
            const ackBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
            assert.ok(ackBytes.byteLength > 0 && ackBytes.byteLength <= MAX_PACKET_BYTES, 'ACK bounds violated');
            for (const atUs of uplink.transmit(nowUs, ackBytes.byteLength)) {
              pushEv(atUs, 'ACK_ARRIVAL', { peerId, bytes: new Uint8Array(ackBytes) });
            }
          }
          touched.add(peerId);
        } else if (ev.type === 'ACK_ARRIVAL') {
          sender.onAckPacket(nowMs, ev.data.peerId, new Uint8Array(ev.data.bytes));
          senderActive = true;
        }
      }

      for (const peerId of peers) {
        if (touched.has(peerId) || receiverNextWakeUs.get(peerId) <= nowUs) {
          const res = await rpc({ op: 'poll', peerId, nowMs });
          for (const ackHex of res.ackPackets) {
            assert.ok(typeof ackHex === 'string', 'Invalid poll ACK packet');
            const buf = Buffer.from(ackHex, 'hex');
            const ackBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
            assert.ok(ackBytes.byteLength > 0 && ackBytes.byteLength <= MAX_PACKET_BYTES, 'ACK bounds violated');
            for (const atUs of uplink.transmit(nowUs, ackBytes.byteLength)) {
              pushEv(atUs, 'ACK_ARRIVAL', { peerId, bytes: new Uint8Array(ackBytes) });
            }
          }
          receiverNextWakeUs.set(
            peerId,
            res.nextWakeMs !== null ? Math.max(nowUs + 10, Math.ceil(res.nextWakeMs * 1000)) : Infinity,
          );
        }
      }

      if (deliveredCount >= messages.length) break;

      if (senderActive) {
        const tx = sender.pollTx(nowMs);
        for (const pkt of tx?.packets ?? []) {
          assert.ok(peers.includes(pkt.peerId), `Invalid peerId ${pkt.peerId}`);
          assert.ok(
            pkt.bytes instanceof Uint8Array && pkt.bytes.byteLength > 0 && pkt.bytes.byteLength <= MAX_PACKET_BYTES,
            `Invalid TX packet length ${pkt.bytes?.byteLength}`,
          );
          const copy = new Uint8Array(pkt.bytes);
          for (const atUs of downlink.transmit(nowUs, copy.byteLength)) {
            pushEv(atUs, 'DATA_ARRIVAL', { peerId: pkt.peerId, bytes: copy });
          }
        }
        const nw = tx?.nextWakeMs;
        senderNextWakeUs = typeof nw === 'number' && Number.isFinite(nw)
          ? Math.max(nowUs + 10, Math.ceil(nw * 1000))
          : Infinity;
      }

      if (deliveredCount >= messages.length) break;

      events.sort((a, b) => a.timeUs - b.timeUs || a.seq - b.seq);
      let nextUs = events.length > 0 ? events[0].timeUs : Infinity;
      if (senderNextWakeUs < nextUs) nextUs = senderNextWakeUs;
      for (const w of receiverNextWakeUs.values()) {
        if (w < nextUs) nextUs = w;
      }
      assert.ok(Number.isFinite(nextUs), `wire isolation probe idle with ${deliveredCount}/${messages.length} delivered`);
      nowUs = Math.max(nowUs + 1, nextUs);
    }

    await rpc({ op: 'quit' });
  } finally {
    child.kill('SIGKILL');
    await fs.rm(childTmp, { recursive: true, force: true });
  }
}

const errors = [];
let unitExactOk = false;
let gate_wire_isolation = false;

try {
  checkUnitAdversarial();
  unitExactOk = true;
} catch (err) {
  errors.push(`unitAdversarial: ${err.message}`);
}

try {
  await checkWireIsolationSubprocess();
  gate_wire_isolation = true;
} catch (err) {
  errors.push(`wireIsolation: ${err.message}`);
}

const publicResults = [];
for (const profile of PUBLIC_PROFILES) {
  try {
    const messages = generateProfileMessages(profile);
    const res = runSimulation({ profile, messages, createRelaySender, createPeerReceiver });
    publicResults.push(res);
    if (!res.ok) errors.push(`public/${profile.name}: ${res.violations.slice(0, 3).join('; ')}`);
    if (res.jainsFairness < 0.85) {
      errors.push(`public/${profile.name}: fairness ${res.jainsFairness.toFixed(4)} < 0.85`);
    }
  } catch (err) {
    errors.push(`public/${profile.name}: ${err.message}`);
  }
}

const heldoutResults = [];
for (const profile of HELDOUT_PROFILES) {
  try {
    const messages = generateProfileMessages(profile);
    const res = runSimulation({ profile, messages, createRelaySender, createPeerReceiver });
    heldoutResults.push(res);
    if (!res.ok) errors.push(`heldout/${profile.name}: ${res.violations.slice(0, 3).join('; ')}`);
    if (res.jainsFairness < 0.85) {
      errors.push(`heldout/${profile.name}: fairness ${res.jainsFairness.toFixed(4)} < 0.85`);
    }
  } catch (err) {
    errors.push(`heldout/${profile.name}: ${err.message}`);
  }
}

const stressResults = [];
for (const profile of STRESS_PROFILES) {
  try {
    const messages = generateProfileMessages(profile);
    const res = runSimulation({ profile, messages, createRelaySender, createPeerReceiver });
    stressResults.push(res);
    if (!res.ok) errors.push(`stress/${profile.name}: ${res.violations.slice(0, 3).join('; ')}`);
    if (res.jainsFairness < 0.85) {
      errors.push(`stress/${profile.name}: fairness ${res.jainsFairness.toFixed(4)} < 0.85`);
    }
  } catch (err) {
    errors.push(`stress/${profile.name}: ${err.message}`);
  }
}

const allProfileResults = [...publicResults, ...heldoutResults, ...stressResults];
const allProfilesRan = publicResults.length === PUBLIC_PROFILES.length
  && heldoutResults.length === HELDOUT_PROFILES.length
  && stressResults.length === STRESS_PROFILES.length;

const gate_exact_delivery =
  unitExactOk
  && allProfilesRan
  && allProfileResults.every((r) => r.exactDeliveryOk === true);

const gate_zero_interactive_drops =
  unitExactOk
  && allProfilesRan
  && allProfileResults.every((r) => r.interactiveDeadlineOk === true && r.packetBoundsOk === true);

const gate_peer_fairness =
  allProfilesRan
  && allProfileResults.every((r) => r.jainsFairness >= 0.85);

const heldoutSummary = heldoutResults.length === HELDOUT_PROFILES.length
  ? aggregateMetrics(heldoutResults)
  : {
      interactive_p99_ms: 999999,
      wire_overhead_pct: 999999,
      bulk_goodput_pct: 0,
      min_jains_fairness: 0,
    };

const publicSummary = publicResults.length === PUBLIC_PROFILES.length
  ? aggregateMetrics(publicResults)
  : null;

trusted.emit(({
  status: 'graded',
  items: {
    gate_exact_delivery,
    gate_zero_interactive_drops,
    gate_peer_fairness,
    gate_wire_isolation,
  },
  metrics: {
    interactive_p99_ms: heldoutSummary.interactive_p99_ms,
    wire_overhead_pct: heldoutSummary.wire_overhead_pct,
    bulk_goodput_pct: heldoutSummary.bulk_goodput_pct,
  },
  details: {
    errors,
    publicSummary,
    heldoutSummary,
    stressSummary: stressResults.length === STRESS_PROFILES.length ? aggregateMetrics(stressResults) : null,
    profiles: allProfileResults.map((r) => ({
      name: r.name,
      ok: r.ok,
      interactiveP99Ms: Number(r.interactiveP99Ms.toFixed(2)),
      interactiveP50Ms: Number(r.interactiveP50Ms.toFixed(2)),
      interactiveMaxMs: Number(r.interactiveMaxMs.toFixed(2)),
      wireOverheadPct: Number(r.wireOverheadPct.toFixed(2)),
      bulkGoodputPct: Number(r.bulkGoodputPct.toFixed(2)),
      jainsFairness: Number(r.jainsFairness.toFixed(4)),
      jainsFairnessMidpoint: Number(r.jainsFairnessMidpoint.toFixed(4)),
      jainsFairnessCompletion: Number(r.jainsFairnessCompletion.toFixed(4)),
      finishMs: Number(r.finishMs.toFixed(1)),
      downlinkStats: r.downlinkStats,
      uplinkStats: r.uplinkStats,
    })),
  },
}));
