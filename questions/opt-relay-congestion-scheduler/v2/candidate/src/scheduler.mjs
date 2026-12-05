/**
 * Baseline relay scheduler:
 * - Per-peer FIFO message queue (no interactive priority queue)
 * - Atomic multi-packet message turns (no interactive preemption mid-bulk-message)
 * - Round-robin across peers at whole-message boundaries
 */

export class RelayScheduler {
  constructor(peers) {
    this.peers = [...peers];
    /** @type {Map<string, Array<object>>} */
    this.queues = new Map();
    for (const peerId of this.peers) {
      this.queues.set(peerId, []);
    }
    this.activePeer = null;
    this.cursor = 0;
  }

  enqueue(msg, chunkSize) {
    let q = this.queues.get(msg.peerId);
    if (!q) {
      q = [];
      this.queues.set(msg.peerId, q);
      this.peers.push(msg.peerId);
    }
    const totalBytes = msg.payload.byteLength;
    const totalSegments = Math.max(1, Math.ceil(totalBytes / chunkSize));
    const entry = {
      peerId: msg.peerId,
      streamId: msg.streamId,
      msgId: msg.msgId,
      priority: msg.priority,
      payload: msg.payload,
      chunkSize,
      totalBytes,
      totalSegments,
      nextSegment: 0,
    };
    if (msg.priority === 'interactive') {
      // Admitted ahead of unstarted bulk messages on the same peer (like InvokeScheduler),
      // but never preempts an already-started atomic bulk message or other peers' turns.
      let insertIdx = q.length;
      const startIdx = q.length > 0 && q[0].nextSegment > 0 ? 1 : 0;
      for (let i = startIdx; i < q.length; i += 1) {
        if (q[i].priority !== 'interactive') {
          insertIdx = i;
          break;
        }
      }
      q.splice(insertIdx, 0, entry);
    } else {
      q.push(entry);
    }
  }

  hasPending() {
    for (const q of this.queues.values()) {
      if (q.length > 0) return true;
    }
    return false;
  }

  /**
   * Pick next segment to transmit. Keeps sending the active atomic message
   * to completion unless that peer's reliability window is temporarily full.
   */
  nextSegment(canPeerSend) {
    if (this.activePeer !== null) {
      const aq = this.queues.get(this.activePeer);
      if (aq && aq.length > 0) {
        if (canPeerSend(this.activePeer)) {
          return this._popSegmentFrom(this.activePeer, aq);
        }
      } else {
        this.activePeer = null;
      }
    }

    const n = this.peers.length;
    for (let i = 0; i < n; i += 1) {
      const idx = (this.cursor + i) % n;
      const peerId = this.peers[idx];
      const q = this.queues.get(peerId);
      if (!q || q.length === 0) continue;
      if (!canPeerSend(peerId)) continue;
      this.activePeer = peerId;
      this.cursor = (idx + 1) % n;
      return this._popSegmentFrom(peerId, q);
    }
    return null;
  }

  _popSegmentFrom(peerId, q) {
    const head = q[0];
    const segIndex = head.nextSegment;
    const start = segIndex * head.chunkSize;
    const end = Math.min(head.totalBytes, start + head.chunkSize);
    const slice = head.payload.subarray(start, end);
    head.nextSegment += 1;
    const finished = head.nextSegment >= head.totalSegments;
    if (finished) {
      q.shift();
      if (this.activePeer === peerId) {
        this.activePeer = null;
      }
    }
    return {
      peerId,
      streamId: head.streamId,
      msgId: head.msgId,
      segIndex,
      totalSegments: head.totalSegments,
      totalBytes: head.totalBytes,
      data: slice,
    };
  }
}
