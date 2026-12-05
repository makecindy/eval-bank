import { PeerSackTracker, SharedAimdController } from './congestion.mjs';
import { RelayScheduler } from './scheduler.mjs';

const PKT_DATA = 1;
const PKT_SACK = 2;
const PKT_PROBE = 3;
// Outage handling: once no ACK has arrived for STALL_RTTS smoothed RTTs (at least STALL_MIN_MS)
// while data is outstanding, stop retransmitting into the dead link and send a 5-byte probe every
// probe interval instead. The first ACK after that resends everything still outstanding at once.
const STALL_RTTS = 3;
const STALL_MIN_MS = 900;
const PROBE_MIN_MS = 200;
const PROBE_MAX_MS = 500;
const FIXED_DATA_HDR = 18;
const MAX_ID_OVERHEAD = 44;
const MAX_SACK_RANGES = 4;
const DELAYED_ACK_MS = 12;
const DELAYED_ACK_PKTS = 2;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeDataPacket(seq, seg, maxPacketBytes) {
  const sBytes = textEncoder.encode(seg.streamId);
  const mBytes = textEncoder.encode(seg.msgId);
  const headerLen = FIXED_DATA_HDR + sBytes.byteLength + mBytes.byteLength;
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
  let off = FIXED_DATA_HDR;
  out.set(sBytes, off);
  off += sBytes.byteLength;
  out.set(mBytes, off);
  off += mBytes.byteLength;
  out.set(seg.data, off);
  return out;
}

function decodeDataPacket(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < FIXED_DATA_HDR || bytes[0] !== PKT_DATA) {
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
  const dataOff = FIXED_DATA_HDR + sLen + mLen;
  if (dataOff > bytes.byteLength) return null;
  const streamId = textDecoder.decode(bytes.subarray(FIXED_DATA_HDR, FIXED_DATA_HDR + sLen));
  const msgId = textDecoder.decode(bytes.subarray(FIXED_DATA_HDR + sLen, dataOff));
  const data = bytes.subarray(dataOff);
  return { seq, isInteractive, streamId, msgId, streamSeq, segIndex, totalSegments, data };
}

function encodeSackPacket(cumAckSeq, echoSeq, ranges) {
  const count = Math.min(MAX_SACK_RANGES, ranges.length);
  const out = new Uint8Array(10 + count * 8);
  const dv = new DataView(out.buffer);
  out[0] = PKT_SACK;
  out[1] = count;
  dv.setUint32(2, cumAckSeq);
  dv.setUint32(6, echoSeq);
  let off = 10;
  for (let i = 0; i < count; i += 1) {
    dv.setUint32(off, ranges[i][0]);
    dv.setUint32(off + 4, ranges[i][1]);
    off += 8;
  }
  return out;
}

function encodeProbePacket(probeId) {
  const out = new Uint8Array(5);
  out[0] = PKT_PROBE;
  new DataView(out.buffer).setUint32(1, probeId >>> 0);
  return out;
}

function decodeSackPacket(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 10 || bytes[0] !== PKT_SACK) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes[1];
  if (10 + count * 8 > bytes.byteLength) return null;
  const cumAckSeq = dv.getUint32(2);
  const echoSeq = dv.getUint32(6);
  const ranges = [];
  let off = 10;
  for (let i = 0; i < count; i += 1) {
    ranges.push([dv.getUint32(off), dv.getUint32(off + 4)]);
    off += 8;
  }
  return { cumAckSeq, echoSeq, ranges };
}

function buildSackRanges(oooSet, rcvNext) {
  if (oooSet.size === 0) return [];
  const sorted = [...oooSet].filter((s) => s > rcvNext).sort((a, b) => a - b);
  if (!sorted.length) return [];
  const ranges = [];
  let start = sorted[0];
  let end = start + 1;
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i] === end) {
      end += 1;
    } else {
      ranges.push([start, end]);
      start = sorted[i];
      end = start + 1;
    }
  }
  ranges.push([start, end]);
  // Prioritize most recent ranges if > MAX_SACK_RANGES
  return ranges.length <= MAX_SACK_RANGES ? ranges : ranges.slice(ranges.length - MAX_SACK_RANGES);
}

export function createRelaySender(config) {
  const maxPacketBytes = config?.maxPacketBytes ?? 1200;
  const peers = config?.peers ?? [];
  const chunkSize = Math.max(64, maxPacketBytes - FIXED_DATA_HDR - MAX_ID_OVERHEAD);

  const cc = new SharedAimdController();
  const scheduler = new RelayScheduler(peers);
  const peerTrackers = new Map();
  for (const peerId of peers) {
    peerTrackers.set(peerId, new PeerSackTracker(peerId, cc));
  }

  function getTracker(peerId) {
    let t = peerTrackers.get(peerId);
    if (!t) {
      t = new PeerSackTracker(peerId, cc);
      peerTrackers.set(peerId, t);
    }
    return t;
  }

  let lastAckMs = -Infinity;
  let stalledSinceMs = null;
  let cwndBeforeStall = 0;
  let nextProbeMs = 0;
  let probeId = 0;

  function oldestOutstanding() {
    let oldest = null;
    for (const [peerId, tracker] of peerTrackers) {
      for (const entry of tracker.unacked.values()) {
        if (!oldest || entry.sentMs < oldest.sentMs) oldest = { peerId, sentMs: entry.sentMs };
      }
    }
    return oldest;
  }

  function stallThresholdMs() {
    return Math.max(STALL_MIN_MS, STALL_RTTS * (cc.srttMs ?? 350));
  }

  function probeIntervalMs() {
    return Math.min(PROBE_MAX_MS, Math.max(PROBE_MIN_MS, cc.srttMs ?? 350));
  }

  function exitStall() {
    // Everything sent before or during the outage is gone: resend it now, without treating the
    // outage as congestion.
    for (const tracker of peerTrackers.values()) {
      for (const entry of tracker.unacked.values()) {
        if (entry.sentMs <= stalledSinceMs || entry.inFlight) tracker._queueRetransmit(entry);
      }
    }
    cc.cwnd = Math.max(cc.cwnd, cwndBeforeStall);
    stalledSinceMs = null;
  }

  return {
    enqueue(nowMs, msg) {
      getTracker(msg.peerId);
      scheduler.enqueue(msg, chunkSize);
    },

    onAckPacket(nowMs, peerId, packetBytes) {
      const sack = decodeSackPacket(packetBytes);
      if (!sack) return;
      lastAckMs = nowMs;
      getTracker(peerId).onSackAck(nowMs, sack.cumAckSeq, sack.echoSeq, sack.ranges);
      if (stalledSinceMs !== null) exitStall();
    },

    pollTx(nowMs) {
      const packets = [];

      if (stalledSinceMs === null) {
        const oldest = oldestOutstanding();
        if (oldest && nowMs - Math.max(lastAckMs, oldest.sentMs) >= stallThresholdMs()) {
          stalledSinceMs = nowMs;
          cwndBeforeStall = cc.cwnd;
          nextProbeMs = nowMs;
        }
      }
      if (stalledSinceMs !== null) {
        if (nowMs >= nextProbeMs) {
          const oldest = oldestOutstanding();
          if (oldest) {
            packets.push({ peerId: oldest.peerId, bytes: encodeProbePacket(probeId++) });
          }
          nextProbeMs = nowMs + probeIntervalMs();
        }
        return { packets, nextWakeMs: nextProbeMs };
      }

      // Check RTO timeouts across all peers
      for (const tracker of peerTrackers.values()) {
        tracker.checkTimeouts(nowMs);
      }

      // 1. Interactive retransmissions (highest priority)
      for (const [peerId, tracker] of peerTrackers) {
        while (tracker.hasPendingRetransmit(true)) {
          const bytes = tracker.popRetransmit(nowMs, true);
          if (!bytes) break;
          packets.push({ peerId, bytes });
        }
      }

      // 2. New interactive segments
      while (scheduler.hasInteractive()) {
        const estBytes = scheduler.peekNextInteractiveSize() + FIXED_DATA_HDR + MAX_ID_OVERHEAD;
        if (!cc.canSend(estBytes, true)) break;
        const seg = scheduler.popInteractiveSegment();
        if (!seg) break;
        const tracker = getTracker(seg.peerId);
        const seq = tracker.allocateSeq();
        const bytes = encodeDataPacket(seq, seg, maxPacketBytes);
        tracker.recordSent(seq, bytes, nowMs, true);
        packets.push({ peerId: seg.peerId, bytes });
      }

      // 3. Bulk retransmissions (selective SACK/RTO)
      let sentBulkRetry = true;
      while (sentBulkRetry) {
        sentBulkRetry = false;
        for (const [peerId, tracker] of peerTrackers) {
          if (!tracker.hasPendingRetransmit(false)) continue;
          const bytes = tracker.popRetransmit(nowMs, false);
          if (bytes) {
            packets.push({ peerId, bytes });
            sentBulkRetry = true;
          }
        }
      }

      // 4. New bulk segments via byte-weighted DRR within shared AIMD cwnd
      while (scheduler.hasBulk()) {
        const seg = scheduler.popBulkSegment((estBytes) => cc.canSend(estBytes, false));
        if (!seg) break;
        const tracker = getTracker(seg.peerId);
        const seq = tracker.allocateSeq();
        const bytes = encodeDataPacket(seq, seg, maxPacketBytes);
        tracker.recordSent(seq, bytes, nowMs, false);
        packets.push({ peerId: seg.peerId, bytes });
      }

      let nextWakeMs = Infinity;
      for (const tracker of peerTrackers.values()) {
        const t = tracker.nextTimeoutMs();
        if (t < nextWakeMs) nextWakeMs = t;
      }

      return { packets, nextWakeMs };
    },
  };
}

export function createPeerReceiver(peerId, config) {
  let rcvNext = 1;
  const oooSet = new Set();
  const streams = new Map();

  let unackedCount = 0;
  let ackDueMs = Infinity;
  let lastEchoSeq = 0;

  function getStream(streamId) {
    let st = streams.get(streamId);
    if (!st) {
      st = { nextStreamSeq: 1, ready: new Map(), pending: new Map() };
      streams.set(streamId, st);
    }
    return st;
  }

  function makeAck() {
    unackedCount = 0;
    ackDueMs = Infinity;
    return encodeSackPacket(rcvNext, lastEchoSeq, buildSackRanges(oooSet, rcvNext));
  }

  return {
    onDataPacket(nowMs, packetBytes) {
      if (packetBytes instanceof Uint8Array && packetBytes.byteLength === 5 && packetBytes[0] === PKT_PROBE) {
        return { delivered: [], ackPackets: [makeAck()] };
      }
      const pkt = decodeDataPacket(packetBytes);
      if (!pkt) return { delivered: [], ackPackets: [] };

      const delivered = [];
      let immediateAck = pkt.isInteractive;
      const isDuplicate = pkt.seq < rcvNext || oooSet.has(pkt.seq);
      if (isDuplicate) {
        immediateAck = true;
      } else {
        lastEchoSeq = pkt.seq;
        if (pkt.seq === rcvNext) {
          rcvNext += 1;
          while (oooSet.has(rcvNext)) {
            oooSet.delete(rcvNext);
            rcvNext += 1;
          }
          if (oooSet.size > 0) immediateAck = true;
        } else {
          oooSet.add(pkt.seq);
          immediateAck = true;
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

      unackedCount += 1;
      if (immediateAck || unackedCount >= DELAYED_ACK_PKTS) {
        return { delivered, ackPackets: [makeAck()] };
      }
      if (!Number.isFinite(ackDueMs)) {
        ackDueMs = nowMs + DELAYED_ACK_MS;
      }
      return { delivered, ackPackets: [] };
    },

    pollControl(nowMs) {
      if (unackedCount > 0 && nowMs >= ackDueMs) {
        return { ackPackets: [makeAck()], nextWakeMs: Infinity };
      }
      return { ackPackets: [], nextWakeMs: ackDueMs };
    },
  };
}
