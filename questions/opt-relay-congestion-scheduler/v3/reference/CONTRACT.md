# Protocol & Simulator Contract

This contract specifies the required public entrypoint in `src/transport.mjs`, simulator physical rules (`sim/network.mjs`), and correctness invariants. Within these invariants, **you are completely free to design the wire packet format, framing, scheduling, congestion/pacing control, selective reliability, and adaptive redundancy** across `src/`.

## 1. Public Protocol Interface (`src/transport.mjs`)

`src/transport.mjs` MUST export the following two factory functions (helper modules such as `src/congestion.mjs`, `src/scheduler.mjs`, or additional files under `src/` may be freely modified or added):

### `export function createRelaySender(config)`
- `config`: `{ maxPacketBytes: number, peers: string[] }` (default `maxPacketBytes = 1200`).
- Returns an object with:
  - `enqueue(nowMs, msg)`:
    - `nowMs`: virtual clock timestamp in milliseconds (monotonically non-decreasing floating-point ms with microsecond resolution, e.g., `12.400`).
    - `msg`: `{ peerId: string, streamId: string, msgId: string, priority: 'interactive' | 'bulk', payload: Uint8Array, deadlineMs: number }`.
    - Payloads are high-entropy incompressible `Uint8Array` buffers; `msg.payload` may have arbitrary byte length (`>= 1` B up to `>= 256` KiB).
  - `onAckPacket(nowMs, peerId, packetBytes)`:
    - Receives a raw `Uint8Array` control/ACK packet emitted by `peerId`'s receiver after traversing the reverse uplink.
  - `pollTx(nowMs)`:
    - Returns `{ packets: Array<{ peerId: string, bytes: Uint8Array }>, nextWakeMs: number }`.
    - Every packet must target a configured `peerId` and satisfy `bytes instanceof Uint8Array && bytes.byteLength > 0 && bytes.byteLength <= maxPacketBytes`.
    - Return `nextWakeMs: Infinity` when no future timer wakeup is needed (the simulator always calls `pollTx` immediately upon new `enqueue` or `onAckPacket` events).

### `export function createPeerReceiver(peerId, config)`
- `peerId`: string identifier of this peer.
- `config`: `{ maxPacketBytes: number }`.
- Returns an object with:
  - `onDataPacket(nowMs, packetBytes)`:
    - Receives a raw `Uint8Array` packet emitted by the sender after traversing the shared downlink.
    - Returns `{ delivered: Array<{ streamId: string, msgId: string, payload: Uint8Array }>, ackPackets: Array<Uint8Array> }`.
  - `pollControl(nowMs)`:
    - Invoked by the simulator after data arrivals at `nowMs` and whenever the receiver's previously returned `nextWakeMs` is reached.
    - Returns `{ ackPackets: Array<Uint8Array>, nextWakeMs: number }`.
    - Every packet in `ackPackets` must satisfy `pkt instanceof Uint8Array && pkt.byteLength > 0 && pkt.byteLength <= maxPacketBytes`.

## 2. Physical Link & Billing Rules (`sim/network.mjs`, read-only)

- **Shared bottleneck downlink** (`Sender → Relay → Peers`): All peers share one serialized bottleneck pipe (`bitsPerSecond`) with a finite tail-drop byte queue (`queueBytes`), optional ingress token-bucket policer (`bucketBytesPerSec`, `bucketDepthBytes`), optional outage blackouts (`outages`), independent time-based burst loss + random loss, bounded FIFO jitter, optional packet reordering, duplication, and periodic Wi-Fi stalls (which hold arrivals and release them together without dropping).
- **Reverse ACK uplink** (`Peers → Relay → Sender`): Carries receiver `ackPackets` back to the sender with propagation delay, jitter, loss, outages, stalls, and bandwidth/queue limits.
- **Full wire billing**: Every emitted downlink data byte (headers, payload, retransmissions, FEC/parity) AND every emitted uplink ACK byte is billed to `totalWireBytes` and physically traverses the links.
- **Incompressible payloads**: Payloads are SplitMix64 high-entropy random bytes; throughput and wire overhead must be won through protocol, scheduling, and congestion efficiency rather than payload compression.

## 3. Hard Correctness & Anti-Cheat Gates

All four gates must pass on unit tests, all 4 public real links, all 4 unseen held-out real links, and all 4 synthetic stress links:

1. `gate_exact_delivery`: Every enqueued interactive and bulk message is delivered exactly once with matching byte length and SHA-256 hash in strict FIFO order per `(peerId, streamId)`.
2. `gate_zero_interactive_drops`: Zero interactive messages miss `deadlineMs`, and every emitted packet obeys `0 < bytes.byteLength <= maxPacketBytes` (`1200`). On real links `deadlineMs` is a no-starvation bound (longest outage + twice the bulk backlog's link time + 8 s); latency itself is scored by `interactive_p99_ms`.
3. `gate_peer_fairness`: Jain's Fairness Index across concurrent bulk peers is `>= 0.85` on every multi-bulk profile (evaluated as `min(midpointShareFairness, completionThroughputFairness)` so starving one peer until another completes fails).
4. `gate_wire_isolation`: Verified by running `createRelaySender` and `createPeerReceiver` in **separate OS processes** passing only serialized `Uint8Array` packets over IPC. Zero shared module variables, `globalThis` channels, or filesystem side channels are permitted.

## 4. Workload Provenance

The public (`profiles/public-profiles.json`) and held-out links come from `device-link diagnostic` records in Cindy Desktop logs of real relay connections (`scripts/extract-real-link-profiles.py` in the question bank). Only numeric fields and product channel names were read; app instances and controllers became `link-N` / `peer-N`, and times became offsets, so the files carry no message content, accounts, device ids or wall-clock times. Each link (one app instance serving one controller, at least 150 acknowledged relay sends) gives:

- `propagationDelayMs` = half the relay round-trip p50; `jitterMs` = half of (p90 − p50), FIFO.
- `lossProb` = retransmitted share of sends (attempts beyond the first).
- `outages`: sends whose current attempt waited at least max(1.5 s, 3 × RTT p50) for an ack, each as (wait − RTT p50), taken from the link's worst real minute and shifted to start at 1.5 s.
- `bitsPerSecond`: p95 goodput of large (≥ 32 KiB) replies on that link — a lower bound, because the product paced those transfers itself; links without enough large replies use the median over all links (262 kbit/s); never below 256 kbit/s. `queueBytes` = capacity × (RTT p90 − RTT p50), clamped to 16–256 KB.
- Message sizes: real interactive (≤ 2 KiB) and bulk (≥ 16 KiB) send sizes on that link. Two controllers pull the same bulk backlog of 20 s of link capacity in three request waves; up to two more controllers send the 120 interactive messages. Interactive messages that would be issued during an outage are queued and flushed right after it, as the app does.

Arrival times are modeled, not replayed: the diagnostics are sampled, so they do not contain every send.
