/**
 * Incomplete optimization control:
 * Adds interactive priority queue & chunk preemption plus slightly faster static
 * interactive retry timer, but still uses an unpaced fixed frame-count window,
 * cumulative-ACK-only (no SACK), Go-Back-N retransmission, and no RTT/congestion control.
 */

export const FIXED_WINDOW_MS = 100;
export const FIXED_WINDOW_FRAMES = 24;
export const BULK_STATIC_RTO_MS = 1800;
export const INTERACTIVE_STATIC_RTO_MS = 600;
export const MAX_UNACKED_PACKETS = 56;
export const RETRY_PASS_BUDGET = 16;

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

export class PeerReliabilityState {
  constructor(peerId) {
    this.peerId = peerId;
    this.nextSeq = 1;
    this.sndUna = 1;
    this.unacked = new Map();
  }

  canSendNew(isInteractive) {
    const cap = isInteractive ? MAX_UNACKED_PACKETS + 16 : MAX_UNACKED_PACKETS;
    return this.unacked.size < cap;
  }

  allocateSeq() {
    const seq = this.nextSeq;
    this.nextSeq += 1;
    return seq;
  }

  recordSent(seq, bytes, nowMs, isInteractive) {
    this.unacked.set(seq, {
      seq,
      bytes,
      isInteractive,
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

  _headRtoMs() {
    const oldest = this.unacked.get(this.sndUna);
    if (!oldest) return Infinity;
    for (const entry of this.unacked.values()) {
      if (entry.isInteractive) return INTERACTIVE_STATIC_RTO_MS;
    }
    return BULK_STATIC_RTO_MS;
  }

  hasTimedOut(nowMs) {
    const oldest = this.unacked.get(this.sndUna);
    if (!oldest) return false;
    return nowMs - oldest.lastSentMs >= this._headRtoMs();
  }

  nextTimeoutMs() {
    const oldest = this.unacked.get(this.sndUna);
    if (!oldest) return Infinity;
    return oldest.lastSentMs + this._headRtoMs();
  }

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
    return out;
  }
}
