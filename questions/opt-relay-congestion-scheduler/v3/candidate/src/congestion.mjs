/**
 * Baseline congestion control & retransmission state modeled on Cindy's
 * legacy fixed frame-count CongestionSendBudget + cumulative-ACK static RTO.
 */

export const FIXED_WINDOW_MS = 240;
export const FIXED_WINDOW_FRAMES = 32;
export const STATIC_RTO_MS = 2000;
export const MAX_UNACKED_PACKETS = 48;
export const RETRY_PASS_BUDGET = 16;

/**
 * Shared physical-frame budget: fixed packet-count window per 250ms,
 * byte-blind and unpaced (emits full burst at each window boundary).
 */
export class CongestionSendBudget {
  constructor(capacity = FIXED_WINDOW_FRAMES, intervalMs = FIXED_WINDOW_MS) {
    this.capacity = capacity;
    this.intervalMs = intervalMs;
    this.windowIndex = -1;
    this.spent = 0;
  }

  _syncWindow(nowMs) {
    const idx = Math.floor(nowMs / this.intervalMs);
    if (idx !== this.windowIndex) {
      this.windowIndex = idx;
      this.spent = 0;
    }
  }

  remaining(nowMs) {
    this._syncWindow(nowMs);
    return Math.max(0, this.capacity - this.spent);
  }

  take(nowMs, frames = 1) {
    this._syncWindow(nowMs);
    if (this.spent + frames > this.capacity) return false;
    this.spent += frames;
    return true;
  }

  nextRefillMs(nowMs) {
    this._syncWindow(nowMs);
    if (this.spent < this.capacity) return nowMs;
    return (this.windowIndex + 1) * this.intervalMs;
  }
}

/**
 * Per-peer cumulative-ACK tracking with static 2000ms RTO and Go-Back-N style retry.
 */
export class PeerReliabilityState {
  constructor(peerId) {
    this.peerId = peerId;
    this.nextSeq = 1;
    this.sndUna = 1;
    /** @type {Map<number, { seq: number, bytes: Uint8Array, firstSentMs: number, lastSentMs: number }>} */
    this.unacked = new Map();
    this.lastRetryPassMs = -Infinity;
  }

  canSendNew() {
    return this.unacked.size < MAX_UNACKED_PACKETS;
  }

  allocateSeq() {
    const seq = this.nextSeq;
    this.nextSeq += 1;
    return seq;
  }

  recordSent(seq, bytes, nowMs) {
    this.unacked.set(seq, {
      seq,
      bytes,
      firstSentMs: nowMs,
      lastSentMs: nowMs,
    });
  }

  onCumulativeAck(ackSeq) {
    if (ackSeq <= this.sndUna) return;
    for (let s = this.sndUna; s < ackSeq; s += 1) {
      this.unacked.delete(s);
    }
    this.sndUna = ackSeq;
  }

  hasTimedOut(nowMs) {
    const oldest = this.unacked.get(this.sndUna);
    if (!oldest) return false;
    return nowMs - oldest.lastSentMs >= STATIC_RTO_MS;
  }

  nextTimeoutMs() {
    const oldest = this.unacked.get(this.sndUna);
    if (!oldest) return Infinity;
    return oldest.lastSentMs + STATIC_RTO_MS;
  }

  /**
   * Go-Back-N style retransmit pass from sndUna onward (cumulative ACK gives no SACK info).
   */
  collectRetransmits(nowMs, maxFrames) {
    if (!this.hasTimedOut(nowMs) || maxFrames <= 0) return [];
    const limit = Math.min(maxFrames, RETRY_PASS_BUDGET);
    const out = [];
    for (let s = this.sndUna; s < this.nextSeq && out.length < limit; s += 1) {
      const entry = this.unacked.get(s);
      if (!entry) continue;
      entry.lastSentMs = nowMs;
      out.push(entry.bytes);
    }
    this.lastRetryPassMs = nowMs;
    return out;
  }
}
