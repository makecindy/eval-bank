/**
 * Incomplete optimization scheduler:
 * Adds strict interactive priority queue & packet-level preemption across peers,
 * plus simple round-robin chunking across bulk peers.
 */

export class RelayScheduler {
  constructor(peers) {
    this.peers = [...peers];
    this.interactiveQueue = [];
    this.bulkQueues = new Map();
    for (const peerId of this.peers) {
      this.bulkQueues.set(peerId, []);
    }
    this.bulkCursor = 0;
    this.streamMsgSeq = new Map();
  }

  _nextStreamSeq(peerId, streamId) {
    const key = `${peerId}\u0000${streamId}`;
    const seq = (this.streamMsgSeq.get(key) ?? 0) + 1;
    this.streamMsgSeq.set(key, seq);
    return seq;
  }

  enqueue(msg, chunkSize) {
    if (!this.bulkQueues.has(msg.peerId)) {
      this.bulkQueues.set(msg.peerId, []);
      this.peers.push(msg.peerId);
    }
    const totalBytes = msg.payload.byteLength;
    const totalSegments = Math.max(1, Math.ceil(totalBytes / chunkSize));
    const entry = {
      peerId: msg.peerId,
      streamId: msg.streamId,
      msgId: msg.msgId,
      streamSeq: this._nextStreamSeq(msg.peerId, msg.streamId),
      priority: msg.priority,
      payload: msg.payload,
      chunkSize,
      totalBytes,
      totalSegments,
      nextSegment: 0,
    };
    if (msg.priority === 'interactive') {
      this.interactiveQueue.push(entry);
    } else {
      this.bulkQueues.get(msg.peerId).push(entry);
    }
  }

  hasPending() {
    if (this.interactiveQueue.length > 0) return true;
    for (const q of this.bulkQueues.values()) {
      if (q.length > 0) return true;
    }
    return false;
  }

  nextSegment(canPeerSend) {
    // Always preempt with interactive segments first
    for (let i = 0; i < this.interactiveQueue.length; i += 1) {
      const entry = this.interactiveQueue[i];
      if (!canPeerSend(entry.peerId, true)) continue;
      return this._popSegment(this.interactiveQueue, i);
    }

    // Round-robin single chunk per bulk peer
    const n = this.peers.length;
    for (let i = 0; i < n; i += 1) {
      const idx = (this.bulkCursor + i) % n;
      const peerId = this.peers[idx];
      const q = this.bulkQueues.get(peerId);
      if (!q || q.length === 0) continue;
      if (!canPeerSend(peerId, false)) continue;
      this.bulkCursor = (idx + 1) % n;
      return this._popSegment(q, 0);
    }
    return null;
  }

  _popSegment(queue, index) {
    const head = queue[index];
    const segIndex = head.nextSegment;
    const start = segIndex * head.chunkSize;
    const end = Math.min(head.totalBytes, start + head.chunkSize);
    const slice = head.payload.subarray(start, end);
    head.nextSegment += 1;
    if (head.nextSegment >= head.totalSegments) {
      queue.splice(index, 1);
    }
    return {
      peerId: head.peerId,
      streamId: head.streamId,
      msgId: head.msgId,
      streamSeq: head.streamSeq,
      isInteractive: head.priority === 'interactive',
      segIndex,
      totalSegments: head.totalSegments,
      totalBytes: head.totalBytes,
      data: slice,
    };
  }
}
