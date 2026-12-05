/**
 * Reference congestion control & reliability:
 * - Shared-link AIMD (wireless-tolerant high-speed AIMD) congestion window across all peers
 * - Delay cap: stops growing (and drains) once the latest RTT says more than 4 packets sit in
 *   the bottleneck queue, so interactive packets are not queued behind or tail-dropped by bulk
 * - Jacobson/Karels SRTT / RTTVAR / RTO estimation
 * - Selective ACK (SACK ranges) + 3-dup-SACK fast retransmit
 * - Outage mode lives in transport.mjs (probe instead of retransmitting into a dead link)
 *
 * Intentionally leaves headroom:
 * - Unpaced window bursts (no fine-grained inter-packet pacing)
 * - No BBR / delivery-rate / policer-aware rate control
 * - No proactive FEC on interactive packets
 * - No RACK / Tail-Loss Probe (TLP); outage detection waits for 3 RTTs of silence
 */

export const MSS = 1200;
const INITIAL_CWND = 20 * MSS;
const MIN_CWND = 10 * MSS;
const MAX_CWND = 240 * MSS;
const INITIAL_SSTHRESH = 64 * MSS;
const INTERACTIVE_CWND_RESERVE = 6 * MSS;
const DUP_SACK_THRESHOLD = 3;
const MIN_RTO_MS = 160;
const QUEUE_TARGET_BYTES = 4 * MSS;
const QUEUE_JITTER_ALLOWANCE = 0;
const MAX_RTO_MS = 1800;

export class SharedAimdController {
  constructor() {
    this.cwnd = INITIAL_CWND;
    this.ssthresh = INITIAL_SSTHRESH;
    this.inflightBytes = 0;

    this.srttMs = null;
    this.rttVarMs = 50;
    this.minRttMs = Infinity;
    this.lastRttMs = null;
    this.lastLossReductionMs = -Infinity;
    this.lastBurstLossCount = 0;
  }

  onRttSample(sampleMs) {
    if (!Number.isFinite(sampleMs) || sampleMs <= 0) return;
    const clamped = Math.min(4000, sampleMs);
    this.lastRttMs = clamped;
    if (clamped < this.minRttMs) this.minRttMs = clamped;
    if (this.srttMs === null) {
      this.srttMs = clamped;
      this.rttVarMs = clamped / 2;
    } else {
      this.rttVarMs = 0.75 * this.rttVarMs + 0.25 * Math.abs(this.srttMs - clamped);
      this.srttMs = 0.875 * this.srttMs + 0.125 * clamped;
    }
  }

  rtoMs(retries = 0) {
    const base = this.srttMs === null
      ? 350
      : Math.max(MIN_RTO_MS, Math.min(MAX_RTO_MS, this.srttMs + Math.max(25, 4 * this.rttVarMs)));
    const backoff = Math.min(4, 2 ** Math.min(3, retries));
    return Math.min(MAX_RTO_MS, base * backoff);
  }

  canSend(bytes, isInteractive) {
    const limit = isInteractive ? this.cwnd + INTERACTIVE_CWND_RESERVE : this.cwnd;
    return this.inflightBytes + bytes <= limit || (isInteractive && this.inflightBytes < INTERACTIVE_CWND_RESERVE);
  }

  onPacketSent(bytes) {
    this.inflightBytes += bytes;
  }

  onPacketFreed(bytes) {
    this.inflightBytes = Math.max(0, this.inflightBytes - bytes);
  }

  onBytesAcked(ackedBytes) {
    if (ackedBytes <= 0) return;
    // Delay cap: estimate bytes sitting in the bottleneck queue from the latest RTT above the
    // minimum; past QUEUE_TARGET stop growing and drain slowly, so interactive packets never wait
    // behind (or get tail-dropped by) a full bulk queue.
    if (this.lastRttMs !== null && Number.isFinite(this.minRttMs)) {
      const queued = (this.cwnd * Math.max(0, this.lastRttMs - this.minRttMs - QUEUE_JITTER_ALLOWANCE * this.rttVarMs)) / this.lastRttMs;
      if (queued > QUEUE_TARGET_BYTES) {
        this.cwnd = Math.max(MIN_CWND, this.cwnd - (MSS * ackedBytes) / Math.max(MSS, this.cwnd));
        return;
      }
    }
    if (this.cwnd < this.ssthresh) {
      this.cwnd = Math.min(MAX_CWND, this.cwnd + ackedBytes);
    } else {
      // Standard AIMD growth (+3 MSS per RTT)
      this.cwnd = Math.min(MAX_CWND, this.cwnd + (3 * MSS * ackedBytes) / Math.max(MSS, this.cwnd));
    }
  }

  onCongestionEvent(nowMs, isTimeout, lostInEvent = 1) {
    const minInterval = this.srttMs !== null ? Math.max(60, this.srttMs) : 150;
    if (nowMs - this.lastLossReductionMs < minInterval) return;
    this.lastLossReductionMs = nowMs;
    this.lastBurstLossCount = lostInEvent;
    const beta = isTimeout ? 0.6 : (lostInEvent >= 3 ? 0.7 : 0.8);
    this.ssthresh = Math.max(MIN_CWND, Math.floor(this.cwnd * beta));
    this.cwnd = this.ssthresh;
  }
}

export class PeerSackTracker {
  constructor(peerId, cc) {
    this.peerId = peerId;
    this.cc = cc;
    this.nextSeq = 1;
    this.sndUna = 1;
    this.highestSacked = 0;
    this.unacked = new Map();
    this.retransmitQueueInteractive = [];
    this.retransmitQueueBulk = [];
  }

  allocateSeq() {
    const seq = this.nextSeq;
    this.nextSeq += 1;
    return seq;
  }

  recordSent(seq, bytes, nowMs, isInteractive) {
    const size = bytes.byteLength;
    this.unacked.set(seq, {
      seq,
      bytes,
      size,
      isInteractive,
      sentMs: nowMs,
      firstSentMs: nowMs,
      retries: 0,
      retransmitEpochSeq: seq,
      inFlight: true,
      needsRetransmit: false,
    });
    this.cc.onPacketSent(size);
  }

  _queueRetransmit(entry) {
    if (entry.needsRetransmit) return;
    entry.needsRetransmit = true;
    if (entry.inFlight) {
      entry.inFlight = false;
      this.cc.onPacketFreed(entry.size);
    }
    if (entry.isInteractive) {
      this.retransmitQueueInteractive.push(entry.seq);
    } else {
      this.retransmitQueueBulk.push(entry.seq);
    }
  }

  onSackAck(nowMs, cumAckSeq, echoSeq, sackRanges) {
    let newlyAckedBytes = 0;
    let lossCount = 0;

    if (echoSeq > 0) {
      const echoed = this.unacked.get(echoSeq);
      if (echoed && echoed.retries === 0) {
        this.cc.onRttSample(nowMs - echoed.firstSentMs);
      }
    }

    if (cumAckSeq > this.sndUna) {
      for (let s = this.sndUna; s < cumAckSeq; s += 1) {
        const entry = this.unacked.get(s);
        if (!entry) continue;
        this.unacked.delete(s);
        if (entry.inFlight) {
          entry.inFlight = false;
          this.cc.onPacketFreed(entry.size);
        }
        newlyAckedBytes += entry.size;
      }
      this.sndUna = cumAckSeq;
    }

    for (const [start, end] of sackRanges) {
      if (end - 1 > this.highestSacked) this.highestSacked = end - 1;
      for (let s = Math.max(start, this.sndUna); s < end; s += 1) {
        const entry = this.unacked.get(s);
        if (!entry) continue;
        this.unacked.delete(s);
        if (entry.inFlight) {
          entry.inFlight = false;
          this.cc.onPacketFreed(entry.size);
        }
        newlyAckedBytes += entry.size;
      }
    }

    if (newlyAckedBytes > 0) {
      this.cc.onBytesAcked(newlyAckedBytes);
    }

    if (this.highestSacked >= this.sndUna + DUP_SACK_THRESHOLD) {
      const thresholdSeq = this.highestSacked - DUP_SACK_THRESHOLD;
      for (const entry of this.unacked.values()) {
        if (entry.retransmitEpochSeq <= thresholdSeq && entry.inFlight && !entry.needsRetransmit) {
          this._queueRetransmit(entry);
          lossCount += 1;
        }
      }
    }

    if (lossCount > 0) {
      this.cc.onCongestionEvent(nowMs, false, lossCount);
    }
  }

  checkTimeouts(nowMs) {
    let timeoutCount = 0;
    for (const entry of this.unacked.values()) {
      if (!entry.inFlight || entry.needsRetransmit) continue;
      const rto = this.cc.rtoMs(entry.retries);
      if (nowMs - entry.sentMs >= rto) {
        this._queueRetransmit(entry);
        timeoutCount += 1;
      }
    }
    if (timeoutCount > 0) {
      this.cc.onCongestionEvent(nowMs, true, timeoutCount);
    }
  }

  popRetransmit(nowMs, interactiveOnly) {
    const queue = interactiveOnly ? this.retransmitQueueInteractive : this.retransmitQueueBulk;
    while (queue.length > 0) {
      const seq = queue.shift();
      const entry = this.unacked.get(seq);
      if (!entry || !entry.needsRetransmit) continue;
      if (!this.cc.canSend(entry.size, entry.isInteractive)) {
        queue.unshift(seq);
        return null;
      }
      entry.needsRetransmit = false;
      entry.inFlight = true;
      entry.retries += 1;
      entry.sentMs = nowMs;
      entry.retransmitEpochSeq = this.nextSeq;
      this.cc.onPacketSent(entry.size);
      return entry.bytes;
    }
    return null;
  }

  hasPendingRetransmit(interactiveOnly) {
    const q = interactiveOnly ? this.retransmitQueueInteractive : this.retransmitQueueBulk;
    return q.length > 0;
  }

  nextTimeoutMs() {
    let earliest = Infinity;
    for (const entry of this.unacked.values()) {
      if (!entry.inFlight || entry.needsRetransmit) continue;
      const t = entry.sentMs + this.cc.rtoMs(entry.retries);
      if (t < earliest) earliest = t;
    }
    return earliest;
  }
}
