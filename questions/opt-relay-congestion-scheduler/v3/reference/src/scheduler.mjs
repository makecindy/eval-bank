/**
 * Reference relay scheduler:
 * - Strict priority preemption for interactive messages across all peers
 * - Byte-weighted Deficit Round-Robin (DRR) across bulk peers for fair sharing
 * - Independent per-(peerId, streamId) delivery sequence numbers
 */

const DRR_QUANTUM_BYTES = 2400;

export class RelayScheduler {
  constructor(peers) {
    this.peers = [];
    this.interactiveQueue = [];
    this.bulkPeers = new Map(); // peerId -> { queue: [], deficit: number }
    this.activeBulkList = [];
    this.streamMsgSeq = new Map();
    for (const peerId of peers) {
      this._ensurePeer(peerId);
    }
  }

  _ensurePeer(peerId) {
    if (!this.bulkPeers.has(peerId)) {
      this.peers.push(peerId);
      this.bulkPeers.set(peerId, { queue: [], deficit: 0, active: false });
    }
    return this.bulkPeers.get(peerId);
  }

  _nextStreamSeq(peerId, streamId) {
    const key = `${peerId}\u0000${streamId}`;
    const seq = (this.streamMsgSeq.get(key) ?? 0) + 1;
    this.streamMsgSeq.set(key, seq);
    return seq;
  }

  enqueue(msg, chunkSize) {
    const state = this._ensurePeer(msg.peerId);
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
      state.queue.push(entry);
      if (!state.active) {
        state.active = true;
        state.deficit = 0;
        this.activeBulkList.push(msg.peerId);
      }
    }
  }

  hasInteractive() {
    return this.interactiveQueue.length > 0;
  }

  hasBulk() {
    return this.activeBulkList.length > 0;
  }

  peekNextInteractiveSize() {
    if (!this.interactiveQueue.length) return 0;
    const head = this.interactiveQueue[0];
    const start = head.nextSegment * head.chunkSize;
    return Math.min(head.chunkSize, head.totalBytes - start);
  }

  popInteractiveSegment() {
    if (!this.interactiveQueue.length) return null;
    return this._popFromQueue(this.interactiveQueue, 0);
  }

  /**
   * Byte-weighted Deficit Round-Robin (DRR) across active bulk peers.
   */
  popBulkSegment(canSendBytes) {
    let rounds = this.activeBulkList.length;
    if (rounds === 0) return null;

    // Allow up to 2 passes so peers receive a fresh quantum if all deficits are low
    for (let pass = 0; pass < 2; pass += 1) {
      let checked = 0;
      const count = this.activeBulkList.length;
      while (checked < count && this.activeBulkList.length > 0) {
        checked += 1;
        const peerId = this.activeBulkList[0];
        const st = this.bulkPeers.get(peerId);
        if (!st || st.queue.length === 0) {
          this.activeBulkList.shift();
          if (st) {
            st.active = false;
            st.deficit = 0;
          }
          continue;
        }

        if (st.deficit <= 0) {
          st.deficit += DRR_QUANTUM_BYTES;
        }

        const head = st.queue[0];
        const start = head.nextSegment * head.chunkSize;
        const segBytes = Math.min(head.chunkSize, head.totalBytes - start);
        const estPacketBytes = segBytes + 48;

        if (!canSendBytes(estPacketBytes)) {
          return null;
        }

        if (segBytes <= st.deficit) {
          st.deficit -= segBytes;
          const seg = this._popFromQueue(st.queue, 0);
          if (st.queue.length === 0) {
            this.activeBulkList.shift();
            st.active = false;
            st.deficit = 0;
          } else if (st.deficit < head.chunkSize) {
            // Rotate to back of active DRR list
            this.activeBulkList.push(this.activeBulkList.shift());
          }
          return seg;
        }

        // Not enough deficit yet; rotate to back and grant quantum next turn
        this.activeBulkList.push(this.activeBulkList.shift());
      }
      // Top up all active peers by one quantum if none could fire
      for (const peerId of this.activeBulkList) {
        const st = this.bulkPeers.get(peerId);
        if (st) st.deficit += DRR_QUANTUM_BYTES;
      }
    }
    return null;
  }

  _popFromQueue(queue, idx) {
    const head = queue[idx];
    const segIndex = head.nextSegment;
    const start = segIndex * head.chunkSize;
    const end = Math.min(head.totalBytes, start + head.chunkSize);
    const data = head.payload.subarray(start, end);
    head.nextSegment += 1;
    if (head.nextSegment >= head.totalSegments) {
      queue.splice(idx, 1);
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
      data,
    };
  }
}
