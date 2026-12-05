import crypto from 'node:crypto';

export const MAX_PACKET_BYTES = 1200;

const MASK_64 = (1n << 64n) - 1n;
const SM_GAMMA = 0x9e3779b97f4a7c15n;
const SM_MUL1 = 0xbf58476d1ce4e5b9n;
const SM_MUL2 = 0x94d049bb133111ebn;
const INV_2_53 = 1 / 9007199254740992;

/** Deterministic SplitMix64 PRNG (exact 64-bit unsigned arithmetic). */
export class SplitMix64 {
  constructor(seed) {
    this.state = BigInt.asUintN(64, BigInt(seed));
  }

  nextU64() {
    this.state = (this.state + SM_GAMMA) & MASK_64;
    let z = this.state;
    z = ((z ^ (z >> 30n)) * SM_MUL1) & MASK_64;
    z = ((z ^ (z >> 27n)) * SM_MUL2) & MASK_64;
    return (z ^ (z >> 31n)) & MASK_64;
  }

  nextFloat() {
    return Number(this.nextU64() >> 11n) * INV_2_53;
  }

  chance(probability) {
    if (probability <= 0) return false;
    if (probability >= 1) return true;
    return this.nextFloat() < probability;
  }

  below(bound) {
    if (bound <= 0) return 0;
    return Number(this.nextU64() % BigInt(bound));
  }

  /** High-entropy incompressible payload bytes. */
  fillBytes(length) {
    const out = new Uint8Array(length);
    let offset = 0;
    while (offset + 8 <= length) {
      const v = this.nextU64();
      const lo = Number(v & 0xffffffffn);
      const hi = Number((v >> 32n) & 0xffffffffn);
      out[offset] = lo & 0xff;
      out[offset + 1] = (lo >>> 8) & 0xff;
      out[offset + 2] = (lo >>> 16) & 0xff;
      out[offset + 3] = (lo >>> 24) & 0xff;
      out[offset + 4] = hi & 0xff;
      out[offset + 5] = (hi >>> 8) & 0xff;
      out[offset + 6] = (hi >>> 16) & 0xff;
      out[offset + 7] = (hi >>> 24) & 0xff;
      offset += 8;
    }
    if (offset < length) {
      let v = this.nextU64();
      while (offset < length) {
        out[offset++] = Number(v & 0xffn);
        v >>= 8n;
      }
    }
    return out;
  }
}

export function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

export function jainsFairnessIndex(values) {
  if (values.length <= 1) return 1;
  let sum = 0;
  let sq = 0;
  for (const v of values) {
    sum += v;
    sq += v * v;
  }
  if (sq <= 0) return 0;
  return (sum * sum) / (values.length * sq);
}

export function computeOutageOverlapUs(outagesUs, startUs, endUs) {
  if (!outagesUs.length || endUs <= startUs) return 0;
  const clamped = [];
  for (const [s, e] of outagesUs) {
    const a = Math.max(s, startUs);
    const b = Math.min(e, endUs);
    if (b > a) clamped.push([a, b]);
  }
  if (!clamped.length) return 0;
  clamped.sort((x, y) => x[0] - y[0]);
  let total = 0;
  let curS = clamped[0][0];
  let curE = clamped[0][1];
  for (let i = 1; i < clamped.length; i += 1) {
    const [s, e] = clamped[i];
    if (s <= curE) {
      if (e > curE) curE = e;
    } else {
      total += curE - curS;
      curS = s;
      curE = e;
    }
  }
  total += curE - curS;
  return total;
}

class MinHeap {
  constructor() {
    this.items = [];
  }

  get size() {
    return this.items.length;
  }

  peek() {
    return this.items.length ? this.items[0] : null;
  }

  push(item) {
    const arr = this.items;
    arr.push(item);
    let i = arr.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (compareEvent(arr[i], arr[parent]) >= 0) break;
      const tmp = arr[parent];
      arr[parent] = arr[i];
      arr[i] = tmp;
      i = parent;
    }
  }

  pop() {
    const arr = this.items;
    if (!arr.length) return null;
    const top = arr[0];
    const last = arr.pop();
    if (arr.length) {
      arr[0] = last;
      let i = 0;
      const len = arr.length;
      while (true) {
        const left = (i << 1) + 1;
        const right = left + 1;
        let smallest = i;
        if (left < len && compareEvent(arr[left], arr[smallest]) < 0) smallest = left;
        if (right < len && compareEvent(arr[right], arr[smallest]) < 0) smallest = right;
        if (smallest === i) break;
        const tmp = arr[i];
        arr[i] = arr[smallest];
        arr[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  }
}

function compareEvent(a, b) {
  if (a.timeUs !== b.timeUs) return a.timeUs - b.timeUs;
  return a.seq - b.seq;
}

/**
 * Unidirectional virtual-clock link with:
 * - Outage windows
 * - Token-bucket policer (drops bursts above bucket rate without queue delay)
 * - Shared bottleneck serialization rate + shallow tail-drop byte queue
 * - Independent time-based burst loss calendar + random loss
 * - Bounded FIFO jitter, explicit reordering, duplication, and periodic Wi-Fi stalls
 */
export class SimLink {
  constructor(profile, seed) {
    this.bitsPerSecond = profile.bitsPerSecond ?? 0;
    this.propagationDelayUs = Math.round((profile.propagationDelayMs ?? 0) * 1000);
    this.jitterUs = Math.round((profile.jitterMs ?? 0) * 1000);
    this.jitterFifo = profile.jitterFifo !== false;
    this.lossProb = profile.lossProb ?? 0;
    this.burstEveryUs = Math.round((profile.burstEveryMs ?? 0) * 1000);
    this.burstLenUs = Math.round((profile.burstLenMs ?? 0) * 1000);
    this.burstLossProb = profile.burstLossProb ?? 0;
    this.reorderProb = profile.reorderProb ?? 0;
    this.reorderExtraUs = Math.round((profile.reorderExtraMs ?? 0) * 1000);
    this.dupProb = profile.dupProb ?? 0;
    this.queueBytes = profile.queueBytes ?? 0;
    this.bucketBytesPerSec = profile.bucketBytesPerSec ?? 0;
    this.bucketDepthBytes = profile.bucketDepthBytes ?? 0;
    this.outagesUs = (profile.outages ?? []).map(([s, e]) => [Math.round(s * 1000), Math.round(e * 1000)]);
    this.stallEveryUs = Math.round((profile.stallEveryMs ?? 0) * 1000);
    this.stallLenUs = Math.round((profile.stallLenMs ?? 0) * 1000);
    this.stallOffsetUs = Math.round((profile.stallOffsetMs ?? 0) * 1000);

    this.packetRng = new SplitMix64(BigInt(seed) ^ 0x243f6a8885a308d3n);
    this.burstRng = new SplitMix64(BigInt(seed) ^ 0x13198a2e03707344n);

    this.nextFreeUs = 0;
    this.lastFifoArrivalUs = 0;
    this.tokens = this.bucketDepthBytes;
    this.bucketFracUs = 0;
    this.bucketUpdatedUs = 0;

    this.burstStartUs = Infinity;
    this.burstEndUs = 0;
    if (this.burstEveryUs > 0 && this.burstLenUs > 0) {
      this._scheduleBurst(0);
    }

    this.stats = {
      txPackets: 0,
      txBytes: 0,
      outageDrops: 0,
      policerDrops: 0,
      queueDrops: 0,
      lossDrops: 0,
      deliveredPackets: 0,
      duplicatedPackets: 0,
      reorderedPackets: 0,
    };
  }

  _scheduleBurst(afterUs) {
    const gap = 1 + this.burstRng.below(2 * this.burstEveryUs);
    const length = 1 + this.burstRng.below(2 * this.burstLenUs);
    this.burstStartUs = afterUs + gap;
    this.burstEndUs = this.burstStartUs + length;
  }

  effectiveBottleneckBytesPerSec() {
    const linkBps = this.bitsPerSecond > 0 ? this.bitsPerSecond / 8 : Infinity;
    const bucketBps = this.bucketBytesPerSec > 0 ? this.bucketBytesPerSec : Infinity;
    return Math.min(linkBps, bucketBps);
  }

  transmit(nowUs, sizeBytes) {
    this.stats.txPackets += 1;
    this.stats.txBytes += sizeBytes;

    // 1. Outage windows
    for (let i = 0; i < this.outagesUs.length; i += 1) {
      const [s, e] = this.outagesUs[i];
      if (nowUs >= s && nowUs < e) {
        this.stats.outageDrops += 1;
        return [];
      }
    }

    // 2. Token-bucket policer (drops excess bursts without queue delay)
    if (this.bucketBytesPerSec > 0) {
      const dtUs = nowUs - this.bucketUpdatedUs;
      if (dtUs > 0) {
        if (dtUs * this.bucketBytesPerSec > 1e14) {
          this.tokens = this.bucketDepthBytes;
          this.bucketFracUs = 0;
        } else {
          const numer = dtUs * this.bucketBytesPerSec + this.bucketFracUs;
          const add = Math.floor(numer / 1_000_000);
          this.bucketFracUs = numer - add * 1_000_000;
          this.tokens = Math.min(this.bucketDepthBytes, this.tokens + add);
          if (this.tokens === this.bucketDepthBytes) this.bucketFracUs = 0;
        }
        this.bucketUpdatedUs = nowUs;
      }
      if (this.tokens < sizeBytes) {
        this.stats.policerDrops += 1;
        return [];
      }
      this.tokens -= sizeBytes;
    }

    // 3. Shared bottleneck queue & serialization
    let departureUs = nowUs;
    if (this.bitsPerSecond > 0) {
      const backlogUs = Math.max(0, this.nextFreeUs - nowUs);
      if (this.queueBytes > 0) {
        const backlogBytes = (backlogUs * this.bitsPerSecond) / 8_000_000;
        if (backlogBytes + sizeBytes > this.queueBytes) {
          this.stats.queueDrops += 1;
          return [];
        }
      }
      const txUs = Math.max(1, Math.ceil((sizeBytes * 8_000_000) / this.bitsPerSecond));
      const startUs = Math.max(nowUs, this.nextFreeUs);
      departureUs = startUs + txUs;
      this.nextFreeUs = departureUs;
    }

    // 4. Independent time-based burst loss + random loss (after consuming bottleneck airtime)
    if (this.burstEveryUs > 0 && this.burstLenUs > 0) {
      while (this.burstEndUs <= nowUs) {
        this._scheduleBurst(this.burstEndUs);
      }
    }
    const inBurst = nowUs >= this.burstStartUs && nowUs < this.burstEndUs;
    const effectiveLoss = inBurst ? this.burstLossProb : this.lossProb;
    if (effectiveLoss > 0 && this.packetRng.chance(effectiveLoss)) {
      this.stats.lossDrops += 1;
      return [];
    }

    // 5. Propagation + bounded FIFO jitter
    const jitter = this.jitterUs > 0 ? this.packetRng.below(this.jitterUs + 1) : 0;
    let arrivalUs = departureUs + this.propagationDelayUs + jitter;
    if (this.jitterFifo) {
      if (arrivalUs < this.lastFifoArrivalUs) arrivalUs = this.lastFifoArrivalUs;
      this.lastFifoArrivalUs = arrivalUs;
    }

    // 6. Explicit reordering
    if (this.reorderProb > 0 && this.packetRng.chance(this.reorderProb)) {
      this.stats.reorderedPackets += 1;
      arrivalUs += 1 + this.packetRng.below(Math.max(1, this.reorderExtraUs));
    }

    // 7. Periodic Wi-Fi stalls (holds arrivals until end of stall without dropping)
    if (this.stallEveryUs > 0 && this.stallLenUs > 0) {
      const shifted = arrivalUs + this.stallOffsetUs;
      const phase = shifted % this.stallEveryUs;
      if (phase < this.stallLenUs) {
        arrivalUs += this.stallLenUs - phase;
      }
    }

    // 8. Duplication
    if (this.dupProb > 0 && this.packetRng.chance(this.dupProb)) {
      this.stats.duplicatedPackets += 1;
      this.stats.deliveredPackets += 2;
      const dupExtra = 1 + this.packetRng.below(Math.max(1, this.propagationDelayUs));
      return [arrivalUs, arrivalUs + dupExtra];
    }

    this.stats.deliveredPackets += 1;
    return [arrivalUs];
  }
}

/**
 * Generates deterministic messages with high-entropy incompressible SplitMix64 payloads.
 */
export function generateProfileMessages(spec) {
  const rng = new SplitMix64(BigInt(spec.seed) ^ 0x9e3779b97f4a7c15n);
  const messages = [];
  let seqId = 1;

  // Bulk waves: enqueued across configured waves so all bulk peers start simultaneously
  // and remain continuously backlogged without artificial idle gaps.
  for (const peerSpec of spec.bulkPeers) {
    const peerId = peerSpec.peerId;
    const streamId = peerSpec.streamId ?? 'bulk-0';
    const sizes = peerSpec.messageSizes;
    const waveTimesMs = peerSpec.waveTimesMs ?? [0];
    for (let i = 0; i < sizes.length; i += 1) {
      const waveIdx = Math.min(waveTimesMs.length - 1, Math.floor((i * waveTimesMs.length) / sizes.length));
      const enqueuedMs = waveTimesMs[waveIdx];
      const payload = rng.fillBytes(sizes[i]);
      messages.push({
        peerId,
        streamId,
        msgId: `b-${peerId}-${seqId++}`,
        priority: 'bulk',
        payload,
        enqueuedMs,
        deadlineMs: peerSpec.deadlineMs ?? 60_000,
      });
    }
  }

  // Interactive messages across configured active windows
  const windows = spec.interactive.windows; // [[startMs, endMs], ...]
  const totalCount = spec.interactive.count;
  const minBytes = spec.interactive.minBytes ?? 120;
  const maxBytes = spec.interactive.maxBytes ?? 900;
  const deadlineMs = spec.interactive.deadlineMs ?? 18_000;
  const iPeers = spec.interactive.peers;

  let totalWindowMs = 0;
  for (const [s, e] of windows) totalWindowMs += Math.max(0, e - s);

  for (let i = 0; i < totalCount; i += 1) {
    const frac = totalCount === 1 ? 0.5 : i / (totalCount - 1);
    let targetOffset = frac * totalWindowMs;
    let enqueuedMs = windows[0][0];
    for (const [s, e] of windows) {
      const span = Math.max(0, e - s);
      if (targetOffset <= span || s === windows[windows.length - 1][0]) {
        enqueuedMs = s + Math.min(span, targetOffset);
        break;
      }
      targetOffset -= span;
    }
    // Small deterministic micro-jitter within +-4ms while staying inside window
    const jitterMs = (rng.below(8001) - 4000) / 1000;
    enqueuedMs = Math.max(0, Math.round((enqueuedMs + jitterMs) * 1000) / 1000);
    // Keep out of blackout windows if any
    for (const [os, oe] of spec.downlink.outages ?? []) {
      if (enqueuedMs >= os - 150 && enqueuedMs < oe + 50) {
        enqueuedMs = oe + 50 + (i % 7) * 5;
      }
    }

    const peerId = iPeers[i % iPeers.length];
    const streamId = `ctrl-${(i % 2)}`;
    // Real profiles list measured message sizes; synthetic ones give a uniform range.
    const realSizes = spec.interactive.sizes;
    const size = Array.isArray(realSizes) && realSizes.length > 0
      ? realSizes[i % realSizes.length]
      : minBytes + rng.below(maxBytes - minBytes + 1);
    const payload = rng.fillBytes(size);
    messages.push({
      peerId,
      streamId,
      msgId: `i-${peerId}-${seqId++}`,
      priority: 'interactive',
      payload,
      enqueuedMs,
      deadlineMs,
    });
  }

  messages.sort((a, b) => a.enqueuedMs - b.enqueuedMs || a.msgId.localeCompare(b.msgId));
  return messages;
}

/**
 * Runs a complete virtual-clock discrete-event simulation for one profile.
 */
export function runSimulation({
  profile,
  messages,
  createRelaySender,
  createPeerReceiver,
  maxSimMs = 180_000,
  maxSteps = 2_500_000,
}) {
  const maxPacketBytes = profile.maxPacketBytes ?? MAX_PACKET_BYTES;
  const peers = [...profile.peers];
  const peerSet = new Set(peers);
  const seed = BigInt(profile.seed ?? 1);

  const downlink = new SimLink(profile.downlink, seed ^ 0xa5a5a5a5a5a5a5a5n);
  const uplink = new SimLink(profile.uplink ?? profile.downlink, seed ^ 0x5a5a5a5a5a5a5a5an);

  const sender = createRelaySender({ maxPacketBytes, peers: [...peers] });
  const receivers = new Map();
  const receiverNextWakeUs = new Map();
  for (const peerId of peers) {
    receivers.set(peerId, createPeerReceiver(peerId, { maxPacketBytes }));
    receiverNextWakeUs.set(peerId, Infinity);
  }

  const heap = new MinHeap();
  let eventSeq = 0;
  const pushEvent = (timeUs, type, data) => {
    heap.push({ timeUs, seq: eventSeq++, type, data });
  };

  // Pre-compute SHA-256 hashes & expected FIFO delivery queues per (peerId, streamId)
  const expectedByStream = new Map();
  const bulkPeerTargetBytes = new Map();
  const bulkPeerDeliveredBytes = new Map();
  const bulkPeerStartUs = new Map();
  const bulkPeerFinishUs = new Map();
  const bulkPeerMidpointBytes = new Map();

  let totalUniquePayloadBytes = 0;
  let totalBulkPayloadBytes = 0;
  let totalInteractivePayloadBytes = 0;
  let bulkStartUs = Infinity;
  let bulkFinishUs = 0;
  let interactiveCount = 0;

  for (const msg of messages) {
    const hash = sha256Hex(msg.payload);
    const enqueuedUs = Math.round(msg.enqueuedMs * 1000);
    const streamKey = `${msg.peerId}\u0000${msg.streamId}`;
    let q = expectedByStream.get(streamKey);
    if (!q) {
      q = { head: 0, items: [] };
      expectedByStream.set(streamKey, q);
    }
    q.items.push({
      msgId: msg.msgId,
      sha256: hash,
      byteLength: msg.payload.byteLength,
      priority: msg.priority,
      enqueuedUs,
      deadlineMs: msg.deadlineMs,
    });

    totalUniquePayloadBytes += msg.payload.byteLength;
    if (msg.priority === 'bulk') {
      totalBulkPayloadBytes += msg.payload.byteLength;
      if (enqueuedUs < bulkStartUs) bulkStartUs = enqueuedUs;
      bulkPeerTargetBytes.set(msg.peerId, (bulkPeerTargetBytes.get(msg.peerId) ?? 0) + msg.payload.byteLength);
      if (!bulkPeerStartUs.has(msg.peerId) || enqueuedUs < bulkPeerStartUs.get(msg.peerId)) {
        bulkPeerStartUs.set(msg.peerId, enqueuedUs);
      }
    } else {
      totalInteractivePayloadBytes += msg.payload.byteLength;
      interactiveCount += 1;
    }

    pushEvent(enqueuedUs, 'ENQUEUE', {
      peerId: msg.peerId,
      streamId: msg.streamId,
      msgId: msg.msgId,
      priority: msg.priority,
      payload: msg.payload,
      deadlineMs: msg.deadlineMs,
    });
  }

  const bulkPeers = [...bulkPeerTargetBytes.keys()].sort();
  for (const p of bulkPeers) bulkPeerDeliveredBytes.set(p, 0);

  const violations = [];
  let packetBoundsOk = true;
  let exactDeliveryOk = true;
  let deliveredCount = 0;
  let totalDeliveredBulkBytes = 0;
  let midpointRecorded = false;
  const interactiveLatenciesMs = [];
  let interactiveDeadlineMisses = 0;

  const recordViolation = (msg) => {
    if (violations.length < 20) violations.push(msg);
  };

  const handleDelivered = (peerId, nowUs, delivered) => {
    if (!Array.isArray(delivered)) {
      exactDeliveryOk = false;
      recordViolation(`${peerId}: delivered is not an array`);
      return;
    }
    for (const item of delivered) {
      if (!item || typeof item.streamId !== 'string' || typeof item.msgId !== 'string' || !(item.payload instanceof Uint8Array)) {
        exactDeliveryOk = false;
        recordViolation(`${peerId}: malformed delivered item`);
        continue;
      }
      const streamKey = `${peerId}\u0000${item.streamId}`;
      const q = expectedByStream.get(streamKey);
      if (!q || q.head >= q.items.length) {
        exactDeliveryOk = false;
        recordViolation(`${peerId}/${item.streamId}: unexpected extra delivery ${item.msgId}`);
        continue;
      }
      const expected = q.items[q.head];
      if (item.msgId !== expected.msgId) {
        exactDeliveryOk = false;
        recordViolation(`${peerId}/${item.streamId}: FIFO order mismatch (got ${item.msgId}, expected ${expected.msgId})`);
        continue;
      }
      if (item.payload.byteLength !== expected.byteLength || sha256Hex(item.payload) !== expected.sha256) {
        exactDeliveryOk = false;
        recordViolation(`${peerId}/${item.streamId}/${item.msgId}: SHA-256 payload corruption`);
        continue;
      }
      q.head += 1;
      deliveredCount += 1;
      const latencyMs = (nowUs - expected.enqueuedUs) / 1000;
      if (expected.priority === 'interactive') {
        interactiveLatenciesMs.push(latencyMs);
        if (latencyMs > expected.deadlineMs) {
          interactiveDeadlineMisses += 1;
          recordViolation(`${peerId}/${item.msgId}: interactive deadline missed (${latencyMs.toFixed(1)}ms > ${expected.deadlineMs}ms)`);
        }
      } else {
        totalDeliveredBulkBytes += expected.byteLength;
        const prev = bulkPeerDeliveredBytes.get(peerId) ?? 0;
        bulkPeerDeliveredBytes.set(peerId, prev + expected.byteLength);
        if (nowUs > bulkFinishUs) bulkFinishUs = nowUs;
        if (nowUs > (bulkPeerFinishUs.get(peerId) ?? 0)) bulkPeerFinishUs.set(peerId, nowUs);
        if (!midpointRecorded && totalBulkPayloadBytes > 0 && totalDeliveredBulkBytes >= totalBulkPayloadBytes * 0.5) {
          midpointRecorded = true;
          for (const bp of bulkPeers) {
            bulkPeerMidpointBytes.set(bp, bulkPeerDeliveredBytes.get(bp) ?? 0);
          }
        }
      }
    }
  };

  const transmitAckPackets = (peerId, nowUs, ackPackets) => {
    if (!Array.isArray(ackPackets)) {
      packetBoundsOk = false;
      recordViolation(`${peerId}: ackPackets is not an array`);
      return;
    }
    for (const pkt of ackPackets) {
      if (!(pkt instanceof Uint8Array) || pkt.byteLength === 0 || pkt.byteLength > maxPacketBytes) {
        packetBoundsOk = false;
        recordViolation(`${peerId}: invalid ACK packet size ${pkt?.byteLength}`);
        continue;
      }
      const copy = new Uint8Array(pkt);
      const arrivals = uplink.transmit(nowUs, copy.byteLength);
      for (const atUs of arrivals) {
        pushEvent(atUs, 'ACK_ARRIVAL', { peerId, bytes: copy });
      }
    }
  };

  const maxSimUs = Math.round(maxSimMs * 1000);
  let nowUs = 0;
  let senderNextWakeUs = Infinity;
  let steps = 0;

  while (deliveredCount < messages.length) {
    steps += 1;
    if (steps > maxSteps) {
      exactDeliveryOk = false;
      recordViolation(`simulation step limit (${maxSteps}) exceeded at ${(nowUs / 1000).toFixed(1)}ms`);
      break;
    }
    if (nowUs > maxSimUs) {
      exactDeliveryOk = false;
      recordViolation(`simulation time limit (${maxSimMs}ms) exceeded; delivered ${deliveredCount}/${messages.length}`);
      break;
    }

    const nowMs = nowUs / 1000;
    let senderActive = senderNextWakeUs <= nowUs;
    const touchedReceivers = new Set();

    while (heap.size > 0 && heap.peek().timeUs <= nowUs) {
      const ev = heap.pop();
      if (ev.type === 'ENQUEUE') {
        const m = ev.data;
        sender.enqueue(nowMs, {
          peerId: m.peerId,
          streamId: m.streamId,
          msgId: m.msgId,
          priority: m.priority,
          payload: new Uint8Array(m.payload),
          deadlineMs: m.deadlineMs,
        });
        senderActive = true;
      } else if (ev.type === 'DATA_ARRIVAL') {
        const { peerId, bytes } = ev.data;
        const recv = receivers.get(peerId);
        const res = recv.onDataPacket(nowMs, new Uint8Array(bytes));
        if (res && res.delivered && res.delivered.length) {
          handleDelivered(peerId, nowUs, res.delivered);
        }
        if (res && res.ackPackets && res.ackPackets.length) {
          transmitAckPackets(peerId, nowUs, res.ackPackets);
        }
        touchedReceivers.add(peerId);
      } else if (ev.type === 'ACK_ARRIVAL') {
        const { peerId, bytes } = ev.data;
        sender.onAckPacket(nowMs, peerId, new Uint8Array(bytes));
        senderActive = true;
      }
    }

    // Poll receivers that either received data or reached their wake time
    for (const peerId of peers) {
      const wakeUs = receiverNextWakeUs.get(peerId);
      if (touchedReceivers.has(peerId) || wakeUs <= nowUs) {
        const res = receivers.get(peerId).pollControl(nowMs);
        if (res && res.ackPackets && res.ackPackets.length) {
          transmitAckPackets(peerId, nowUs, res.ackPackets);
        }
        const nw = res?.nextWakeMs;
        if (typeof nw === 'number' && Number.isFinite(nw)) {
          receiverNextWakeUs.set(peerId, Math.max(nowUs + 10, Math.ceil(nw * 1000)));
        } else {
          receiverNextWakeUs.set(peerId, Infinity);
        }
      }
    }

    if (deliveredCount >= messages.length) break;

    // Poll sender TX
    if (senderActive) {
      const txRes = sender.pollTx(nowMs);
      const packets = txRes?.packets ?? [];
      for (const pkt of packets) {
        if (!pkt || !peerSet.has(pkt.peerId) || !(pkt.bytes instanceof Uint8Array) || pkt.bytes.byteLength === 0 || pkt.bytes.byteLength > maxPacketBytes) {
          packetBoundsOk = false;
          recordViolation(`sender: invalid packet for peer=${pkt?.peerId} size=${pkt?.bytes?.byteLength}`);
          continue;
        }
        const copy = new Uint8Array(pkt.bytes);
        const arrivals = downlink.transmit(nowUs, copy.byteLength);
        for (const atUs of arrivals) {
          pushEvent(atUs, 'DATA_ARRIVAL', { peerId: pkt.peerId, bytes: copy });
        }
      }
      const nw = txRes?.nextWakeMs;
      if (typeof nw === 'number' && Number.isFinite(nw)) {
        senderNextWakeUs = Math.max(nowUs + 10, Math.ceil(nw * 1000));
      } else {
        senderNextWakeUs = Infinity;
      }
    }

    if (deliveredCount >= messages.length) break;

    let nextUs = heap.size > 0 ? heap.peek().timeUs : Infinity;
    if (senderNextWakeUs < nextUs) nextUs = senderNextWakeUs;
    for (const peerId of peers) {
      const rw = receiverNextWakeUs.get(peerId);
      if (rw < nextUs) nextUs = rw;
    }
    if (!Number.isFinite(nextUs)) {
      exactDeliveryOk = false;
      recordViolation(`simulation stalled with no pending events; delivered ${deliveredCount}/${messages.length}`);
      break;
    }
    nowUs = Math.max(nowUs + 1, nextUs);
  }

  if (deliveredCount !== messages.length) {
    exactDeliveryOk = false;
  }

  const downlinkWireBytes = downlink.stats.txBytes;
  const uplinkWireBytes = uplink.stats.txBytes;
  const totalWireBytes = downlinkWireBytes + uplinkWireBytes;
  const wireOverheadPct = totalUniquePayloadBytes > 0
    ? ((totalWireBytes - totalUniquePayloadBytes) / totalUniquePayloadBytes) * 100
    : 0;

  const effBottleneckBytesPerSec = downlink.effectiveBottleneckBytesPerSec();
  let bulkActiveDurationMs = 0;
  let bulkGoodputBps = 0;
  let bulkGoodputPct = 100;
  if (totalBulkPayloadBytes > 0 && bulkFinishUs > bulkStartUs) {
    const outageUs = computeOutageOverlapUs(downlink.outagesUs, bulkStartUs, bulkFinishUs);
    const activeUs = Math.max(1000, bulkFinishUs - bulkStartUs - outageUs - downlink.propagationDelayUs);
    bulkActiveDurationMs = activeUs / 1000;
    const goodputBytesPerSec = totalBulkPayloadBytes / (activeUs / 1_000_000);
    bulkGoodputBps = goodputBytesPerSec * 8;
    bulkGoodputPct = Number.isFinite(effBottleneckBytesPerSec) && effBottleneckBytesPerSec > 0
      ? Math.min(100, (goodputBytesPerSec / effBottleneckBytesPerSec) * 100)
      : 100;
  } else if (totalBulkPayloadBytes > 0) {
    bulkGoodputPct = 0;
  }

  // Jain's Fairness Index across concurrent bulk peers (min of completion throughput & midpoint share)
  const perPeerBulk = {};
  const completionNormalized = [];
  const midpointNormalized = [];
  for (const bp of bulkPeers) {
    const target = bulkPeerTargetBytes.get(bp) ?? 0;
    const startUs = bulkPeerStartUs.get(bp) ?? 0;
    const finUs = bulkPeerFinishUs.get(bp) ?? nowUs;
    const midBytes = bulkPeerMidpointBytes.get(bp) ?? 0;
    const outageUs = computeOutageOverlapUs(downlink.outagesUs, startUs, finUs);
    const activeUs = Math.max(1000, finUs - startUs - outageUs);
    const rateBytesPerSec = target / (activeUs / 1_000_000);
    completionNormalized.push(rateBytesPerSec);
    midpointNormalized.push(target > 0 ? midBytes / target : 1);
    perPeerBulk[bp] = {
      bytes: target,
      startMs: startUs / 1000,
      finishMs: finUs / 1000,
      midpointBytes: midBytes,
      throughputBps: rateBytesPerSec * 8,
    };
  }
  const jainsFairnessCompletion = jainsFairnessIndex(completionNormalized);
  const jainsFairnessMidpoint = midpointRecorded ? jainsFairnessIndex(midpointNormalized) : 0;
  const jainsFairness = bulkPeers.length <= 1
    ? 1
    : Math.min(jainsFairnessCompletion, jainsFairnessMidpoint);

  const interactiveP99Ms = percentile(interactiveLatenciesMs, 99);
  const interactiveP50Ms = percentile(interactiveLatenciesMs, 50);
  const interactiveMaxMs = interactiveLatenciesMs.length ? Math.max(...interactiveLatenciesMs) : 0;
  const interactiveDeadlineOk = interactiveDeadlineMisses === 0 && interactiveLatenciesMs.length === interactiveCount;

  return {
    name: profile.name,
    ok: exactDeliveryOk && packetBoundsOk && interactiveDeadlineOk && violations.length === 0,
    exactDeliveryOk,
    packetBoundsOk,
    interactiveDeadlineOk,
    deliveredCount,
    totalMessages: messages.length,
    interactiveCount,
    interactiveP99Ms,
    interactiveP50Ms,
    interactiveMaxMs,
    interactiveDeadlineMisses,
    totalWireBytes,
    downlinkWireBytes,
    uplinkWireBytes,
    totalUniquePayloadBytes,
    totalBulkPayloadBytes,
    totalInteractivePayloadBytes,
    wireOverheadPct,
    bulkGoodputPct,
    bulkGoodputBps,
    effectiveBottleneckBps: effBottleneckBytesPerSec * 8,
    bulkStartMs: bulkStartUs === Infinity ? 0 : bulkStartUs / 1000,
    bulkFinishMs: bulkFinishUs / 1000,
    bulkActiveDurationMs,
    finishMs: nowUs / 1000,
    jainsFairness,
    jainsFairnessCompletion,
    jainsFairnessMidpoint,
    perPeerBulk,
    downlinkStats: { ...downlink.stats },
    uplinkStats: { ...uplink.stats },
    steps,
    violations,
  };
}
