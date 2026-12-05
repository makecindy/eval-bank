# Task

You are optimizing Cindy's shared-relay weak-network congestion control, multi-peer scheduler, packet framing, and reliable delivery protocol extracted from `packages/device-link` (`congestionSendBudget.ts`, `invokeScheduler.ts`, `transport.ts`) and modeled against realistic weak-network link physics (`packages/agent-net-core/sim`).

A single sender shares one bottleneck relay downlink (and reverse ACK uplink) to serve multiple concurrent peers (`peer-0..peer-K`) simultaneously mixing:
- **Interactive messages** (`priority: 'interactive'`, 120–900 B, e.g., `maker:send`, `maker:abort`, permission approvals, UI actions) requiring ultra-low P99 latency.
- **Bulk transfers** (`priority: 'bulk'`, 24–256 KiB each, e.g., `messages:view`, file chunks, screenshots) requiring high bottleneck utilization and fair sharing across concurrent bulk peers.

## Observed Production Symptoms

1. **Multi-second interactive Head-of-Line (HoL) blocking & tail latency**: The baseline scheduler transmits multi-packet bulk messages atomically without interactive preemption across peers, uses a single per-peer ordered stream (so lost bulk packets block interactive delivery), and relies on a static `2000ms` retry timer — pushing interactive P99 above 4,000–6,000 ms on weak links.
2. **Severe wire overhead (>45–70%) from unpaced bursts and Go-Back-N retransmissions**: The byte-blind fixed frame-count window (`32 frames / 240ms`) dumps full bursts at window boundaries into shallow bottleneck queues (24–36 KB) and token-bucket policers, triggering tail/policer drops, while cumulative-ACK-only tracking forces redundant Go-Back-N retransmissions and verbose JSON metadata headers waste per-packet capacity.
3. **Poor bottleneck utilization (~15–20% bulk goodput)**: The static frame budget cannot scale up on higher-BDP links (e.g., cross-ocean 6–8 Mbps paths), collapses under random wireless loss or periodic stalls, and recovers slowly after multi-second outages.

## Requirements

- Read `CONTRACT.md` and `ENVIRONMENT.md` before making changes.
- Preserve **100% behavioral correctness and physical wire-protocol invariants** defined in `CONTRACT.md`:
  - **Exact delivery**: 100% of interactive and bulk messages must be delivered bit-exact (SHA-256 verified against high-entropy incompressible payloads) in strict FIFO order per `(peerId, streamId)`.
  - **Packet bounds & zero interactive drops**: Every emitted data and ACK packet must satisfy `0 < bytes.byteLength <= maxPacketBytes` (`1200` B), and zero interactive messages may miss their `deadlineMs`.
  - **Peer fairness**: Jain's Fairness Index across concurrent bulk peers must remain `>= 0.85` (both at transfer midpoint and at completion) on every multi-bulk profile.
  - **Strict wire-only isolation**: `createRelaySender` and `createPeerReceiver` must communicate **exclusively** via serialized `Uint8Array` packets returned/accepted through the contract methods — zero shared module state, globals, or side channels (verified across separate OS processes).
- **Open-ended optimization goal**: You control both sender and receiver inside `src/` and may freely redesign framing, scheduling, congestion control, pacing, selective ACK/SACK, RTT/loss/stall/blackout detection, and adaptive FEC/redundancy to simultaneously optimize all three metrics across diverse unseen weak-network profiles (cellular burst loss, high-BDP reordering + shallow queues, periodic Wi-Fi stalls, token-bucket policers, and multi-second blackouts):
  - `interactive_p99_ms` (weight `1/2`, lower is better, log scale): Geometric mean of Interactive P99 completion latency across held-out profiles.
  - `wire_overhead_pct` (weight `1/4`, lower is better, log scale): `(totalWireBytes - totalUniquePayloadBytes) / totalUniquePayloadBytes * 100` (all downlink data + headers + retransmissions + parity + uplink ACKs are billed).
  - `bulk_goodput_pct` (weight `1/4`, higher is better, linear scale): Mean effective bulk goodput as `%` of theoretical available bottleneck bandwidth across held-out profiles.
- Run `npm test` and `npm run bench` to verify correctness and compare public-profile numbers. Note that final grading evaluates on **both** the public profiles and unseen held-out profiles with different rates, RTTs, burst/reorder/stall/policer/blackout regimes, and seeds.
- Record your analysis, protocol design, and verified metrics in `BUGS_FOUND.md`.

允许修改的源码范围：仅限 `src/` 目录下的源码文件；可新增测试，不修改已有测试、模拟器、基准脚本、运行环境和题面。
