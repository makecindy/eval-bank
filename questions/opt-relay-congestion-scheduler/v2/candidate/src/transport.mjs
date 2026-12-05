import { CongestionSendBudget, PeerReliabilityState } from './congestion.mjs';
import { RelayScheduler } from './scheduler.mjs';

const PKT_DATA = 1;
const PKT_ACK = 2;
const MAX_META_RESERVE = 140;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeDataPacket(meta, payloadSlice, maxPacketBytes) {
  const headerBytes = textEncoder.encode(JSON.stringify(meta));
  const totalLen = 3 + headerBytes.byteLength + payloadSlice.byteLength;
  if (totalLen > maxPacketBytes) {
    throw new Error(`Encoded data packet (${totalLen} B) exceeds maxPacketBytes (${maxPacketBytes} B)`);
  }
  const out = new Uint8Array(totalLen);
  out[0] = PKT_DATA;
  out[1] = (headerBytes.byteLength >>> 8) & 0xff;
  out[2] = headerBytes.byteLength & 0xff;
  out.set(headerBytes, 3);
  out.set(payloadSlice, 3 + headerBytes.byteLength);
  return out;
}

function decodeDataPacket(packetBytes) {
  if (!(packetBytes instanceof Uint8Array) || packetBytes.byteLength < 3 || packetBytes[0] !== PKT_DATA) {
    return null;
  }
  const headerLen = (packetBytes[1] << 8) | packetBytes[2];
  if (3 + headerLen > packetBytes.byteLength) return null;
  const meta = JSON.parse(textDecoder.decode(packetBytes.subarray(3, 3 + headerLen)));
  const data = packetBytes.subarray(3 + headerLen);
  return { meta, data };
}

function encodeAckPacket(ackSeq) {
  const body = textEncoder.encode(JSON.stringify({ v: 1, ackSeq }));
  const out = new Uint8Array(1 + body.byteLength);
  out[0] = PKT_ACK;
  out.set(body, 1);
  return out;
}

function decodeAckPacket(packetBytes) {
  if (!(packetBytes instanceof Uint8Array) || packetBytes.byteLength < 2 || packetBytes[0] !== PKT_ACK) {
    return null;
  }
  return JSON.parse(textDecoder.decode(packetBytes.subarray(1)));
}

export function createRelaySender(config) {
  const maxPacketBytes = config?.maxPacketBytes ?? 1200;
  const peers = config?.peers ?? [];
  const chunkSize = Math.max(64, maxPacketBytes - MAX_META_RESERVE);

  const budget = new CongestionSendBudget();
  const scheduler = new RelayScheduler(peers);
  const peerStates = new Map();
  for (const peerId of peers) {
    peerStates.set(peerId, new PeerReliabilityState(peerId));
  }

  function getPeerState(peerId) {
    let st = peerStates.get(peerId);
    if (!st) {
      st = new PeerReliabilityState(peerId);
      peerStates.set(peerId, st);
    }
    return st;
  }

  return {
    enqueue(nowMs, msg) {
      getPeerState(msg.peerId);
      scheduler.enqueue(msg, chunkSize);
    },

    onAckPacket(nowMs, peerId, packetBytes) {
      const ack = decodeAckPacket(packetBytes);
      if (!ack || typeof ack.ackSeq !== 'number') return;
      getPeerState(peerId).onCumulativeAck(ack.ackSeq);
    },

    pollTx(nowMs) {
      const packets = [];

      // 1. Retransmissions for timed-out peers (Go-Back-N from sndUna)
      for (const [peerId, st] of peerStates) {
        const rem = budget.remaining(nowMs);
        if (rem <= 0) break;
        if (st.hasTimedOut(nowMs)) {
          const retries = st.collectRetransmits(nowMs, rem);
          for (const bytes of retries) {
            if (!budget.take(nowMs, 1)) break;
            packets.push({ peerId, bytes });
          }
        }
      }

      // 2. New segments using remaining fixed-window frame budget
      while (budget.remaining(nowMs) > 0) {
        const seg = scheduler.nextSegment((peerId) => getPeerState(peerId).canSendNew());
        if (!seg) break;
        const st = getPeerState(seg.peerId);
        const seq = st.allocateSeq();
        const bytes = encodeDataPacket(
          {
            v: 1,
            seq,
            s: seg.streamId,
            m: seg.msgId,
            i: seg.segIndex,
            n: seg.totalSegments,
            t: seg.totalBytes,
          },
          seg.data,
          maxPacketBytes,
        );
        budget.take(nowMs, 1);
        st.recordSent(seq, bytes, nowMs);
        packets.push({ peerId: seg.peerId, bytes });
      }

      let nextWakeMs = Infinity;
      let hasUnacked = false;
      for (const st of peerStates.values()) {
        if (st.unacked.size > 0) {
          hasUnacked = true;
          const rtoMs = st.nextTimeoutMs();
          if (rtoMs < nextWakeMs) nextWakeMs = rtoMs;
        }
      }
      if (scheduler.hasPending() || (hasUnacked && budget.remaining(nowMs) === 0)) {
        const refillMs = budget.nextRefillMs(nowMs);
        if (refillMs > nowMs && refillMs < nextWakeMs) {
          nextWakeMs = refillMs;
        }
      }

      return { packets, nextWakeMs };
    },
  };
}

export function createPeerReceiver(peerId, config) {
  let rcvNext = 1;
  /** @type {Map<number, { meta: object, data: Uint8Array }>} */
  const reorderBuffer = new Map();
  /** @type {Map<string, { streamId: string, msgId: string, totalSegments: number, totalBytes: number, parts: Array<Uint8Array|null>, received: number }>} */
  const reassemblies = new Map();

  function assembleSegment(meta, data) {
    if (meta.n === 1) {
      return { streamId: meta.s, msgId: meta.m, payload: new Uint8Array(data) };
    }
    const key = `${meta.s}\u0000${meta.m}`;
    let entry = reassemblies.get(key);
    if (!entry) {
      entry = {
        streamId: meta.s,
        msgId: meta.m,
        totalSegments: meta.n,
        totalBytes: meta.t,
        parts: new Array(meta.n).fill(null),
        received: 0,
      };
      reassemblies.set(key, entry);
    }
    if (entry.parts[meta.i] === null) {
      entry.parts[meta.i] = new Uint8Array(data);
      entry.received += 1;
    }
    if (entry.received === entry.totalSegments) {
      reassemblies.delete(key);
      const out = new Uint8Array(entry.totalBytes);
      let offset = 0;
      for (let i = 0; i < entry.totalSegments; i += 1) {
        out.set(entry.parts[i], offset);
        offset += entry.parts[i].byteLength;
      }
      return { streamId: entry.streamId, msgId: entry.msgId, payload: out };
    }
    return null;
  }

  return {
    onDataPacket(nowMs, packetBytes) {
      const parsed = decodeDataPacket(packetBytes);
      if (!parsed) return { delivered: [], ackPackets: [] };

      const { meta, data } = parsed;
      const delivered = [];
      if (meta.seq >= rcvNext && !reorderBuffer.has(meta.seq)) {
        reorderBuffer.set(meta.seq, { meta, data: new Uint8Array(data) });
      }

      while (reorderBuffer.has(rcvNext)) {
        const item = reorderBuffer.get(rcvNext);
        reorderBuffer.delete(rcvNext);
        rcvNext += 1;
        const msg = assembleSegment(item.meta, item.data);
        if (msg) delivered.push(msg);
      }

      // Immediate cumulative-ACK-only response (no SACK, no delayed coalescing)
      return {
        delivered,
        ackPackets: [encodeAckPacket(rcvNext)],
      };
    },

    pollControl(nowMs) {
      return { ackPackets: [], nextWakeMs: Infinity };
    },
  };
}
