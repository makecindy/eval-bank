import { CongestionSendBudget, PeerReliabilityState } from './congestion.mjs';
import { RelayScheduler } from './scheduler.mjs';

const PKT_DATA = 1;
const PKT_ACK = 2;
const FIXED_HDR = 18;
const MAX_ID_OVERHEAD = 48;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeDataPacket(seq, seg, maxPacketBytes) {
  const sBytes = textEncoder.encode(seg.streamId);
  const mBytes = textEncoder.encode(seg.msgId);
  const headerLen = FIXED_HDR + sBytes.byteLength + mBytes.byteLength;
  const totalLen = headerLen + seg.data.byteLength;
  if (totalLen > maxPacketBytes) {
    throw new Error(`Packet (${totalLen}) exceeds maxPacketBytes (${maxPacketBytes})`);
  }
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  out[0] = PKT_DATA;
  out[1] = seg.isInteractive ? 1 : 0;
  dv.setUint32(2, seq);
  dv.setUint32(6, seg.streamSeq);
  dv.setUint16(10, seg.segIndex);
  dv.setUint16(12, seg.totalSegments);
  dv.setUint16(14, sBytes.byteLength);
  dv.setUint16(16, mBytes.byteLength);
  let off = FIXED_HDR;
  out.set(sBytes, off);
  off += sBytes.byteLength;
  out.set(mBytes, off);
  off += mBytes.byteLength;
  out.set(seg.data, off);
  return out;
}

function decodeDataPacket(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < FIXED_HDR || bytes[0] !== PKT_DATA) {
    return null;
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const isInteractive = bytes[1] === 1;
  const seq = dv.getUint32(2);
  const streamSeq = dv.getUint32(6);
  const segIndex = dv.getUint16(10);
  const totalSegments = dv.getUint16(12);
  const sLen = dv.getUint16(14);
  const mLen = dv.getUint16(16);
  const dataOff = FIXED_HDR + sLen + mLen;
  if (dataOff > bytes.byteLength) return null;
  const streamId = textDecoder.decode(bytes.subarray(FIXED_HDR, FIXED_HDR + sLen));
  const msgId = textDecoder.decode(bytes.subarray(FIXED_HDR + sLen, dataOff));
  const data = bytes.subarray(dataOff);
  return { seq, isInteractive, streamId, msgId, streamSeq, segIndex, totalSegments, data };
}

function encodeAckPacket(ackSeq) {
  const out = new Uint8Array(5);
  out[0] = PKT_ACK;
  new DataView(out.buffer).setUint32(1, ackSeq);
  return out;
}

function decodeAckPacket(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 5 || bytes[0] !== PKT_ACK) return null;
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1);
}

export function createRelaySender(config) {
  const maxPacketBytes = config?.maxPacketBytes ?? 1200;
  const peers = config?.peers ?? [];
  const chunkSize = Math.max(64, maxPacketBytes - FIXED_HDR - MAX_ID_OVERHEAD);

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
      const ackSeq = decodeAckPacket(packetBytes);
      if (ackSeq === null) return;
      getPeerState(peerId).onCumulativeAck(ackSeq);
    },

    pollTx(nowMs) {
      const packets = [];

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

      while (budget.remaining(nowMs) > 0) {
        const seg = scheduler.nextSegment((peerId, isInteractive) =>
          getPeerState(peerId).canSendNew(isInteractive),
        );
        if (!seg) break;
        const st = getPeerState(seg.peerId);
        const seq = st.allocateSeq();
        const bytes = encodeDataPacket(seq, seg, maxPacketBytes);
        budget.take(nowMs, 1);
        st.recordSent(seq, bytes, nowMs, seg.isInteractive);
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
  const seenSeqs = new Set();
  /** @type {Map<string, { nextStreamSeq: number, ready: Map<number, object>, pending: Map<number, object> }>} */
  const streams = new Map();

  function getStream(streamId) {
    let st = streams.get(streamId);
    if (!st) {
      st = { nextStreamSeq: 1, ready: new Map(), pending: new Map() };
      streams.set(streamId, st);
    }
    return st;
  }

  return {
    onDataPacket(nowMs, packetBytes) {
      const pkt = decodeDataPacket(packetBytes);
      if (!pkt) return { delivered: [], ackPackets: [] };

      const delivered = [];
      const isNewSeq = pkt.seq >= rcvNext && !seenSeqs.has(pkt.seq);
      if (isNewSeq) {
        seenSeqs.add(pkt.seq);
        while (seenSeqs.has(rcvNext)) {
          seenSeqs.delete(rcvNext);
          rcvNext += 1;
        }

        const st = getStream(pkt.streamId);
        if (pkt.streamSeq >= st.nextStreamSeq && !st.ready.has(pkt.streamSeq)) {
          if (pkt.totalSegments === 1) {
            st.ready.set(pkt.streamSeq, {
              streamId: pkt.streamId,
              msgId: pkt.msgId,
              payload: new Uint8Array(pkt.data),
            });
          } else {
            let entry = st.pending.get(pkt.streamSeq);
            if (!entry) {
              entry = {
                msgId: pkt.msgId,
                totalSegments: pkt.totalSegments,
                parts: new Array(pkt.totalSegments).fill(null),
                received: 0,
                totalBytes: 0,
              };
              st.pending.set(pkt.streamSeq, entry);
            }
            if (entry.parts[pkt.segIndex] === null) {
              entry.parts[pkt.segIndex] = new Uint8Array(pkt.data);
              entry.received += 1;
              entry.totalBytes += pkt.data.byteLength;
            }
            if (entry.received === entry.totalSegments) {
              st.pending.delete(pkt.streamSeq);
              const out = new Uint8Array(entry.totalBytes);
              let off = 0;
              for (let i = 0; i < entry.totalSegments; i += 1) {
                out.set(entry.parts[i], off);
                off += entry.parts[i].byteLength;
              }
              st.ready.set(pkt.streamSeq, {
                streamId: pkt.streamId,
                msgId: entry.msgId,
                payload: out,
              });
            }
          }
          while (st.ready.has(st.nextStreamSeq)) {
            delivered.push(st.ready.get(st.nextStreamSeq));
            st.ready.delete(st.nextStreamSeq);
            st.nextStreamSeq += 1;
          }
        }
      }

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
