# Task

You are optimizing Cindy's shared-relay weak-network congestion control, multi-peer scheduler, packet framing, and reliable delivery protocol extracted from `packages/device-link` (`congestionSendBudget.ts`, `invokeScheduler.ts`, `transport.ts`) and modeled against realistic weak-network link physics (`packages/agent-net-core/sim`).

A single sender shares one bottleneck relay downlink (and reverse ACK uplink) to serve multiple concurrent peers (`peer-0..peer-K`, one per connected controller) simultaneously mixing:
- **Interactive messages** (`priority: 'interactive'`, real send sizes of about 300–1,900 B, e.g., `maker:send`, `maker:abort`, permission approvals, UI actions) requiring low P99 latency.
- **Bulk transfers** (`priority: 'bulk'`, real send sizes of about 16–165 KiB, e.g., `messages:view` history pages, file chunks, screenshots) requiring high bottleneck utilization and fair sharing across concurrent bulk peers.

The links are real: every profile was measured from Cindy Desktop's own device-link diagnostics on real relay connections (round-trip 230–410 ms, 0.3–5.4% retransmitted sends, roughly 250–510 kbit/s of usable capacity, and ack stalls of 1–45 s that become link outages). See `CONTRACT.md` §4 for how each number was derived.

## Observed Production Symptoms (the starter on the 4 public real links)

1. **Tens of seconds of interactive Head-of-Line (HoL) blocking**: The baseline scheduler transmits multi-packet bulk messages atomically without interactive preemption across peers, uses a single per-peer ordered stream (so lost bulk packets block interactive delivery), and relies on a static `2000ms` retry timer — interactive P99 is about 24 s (geomean) on the public links.
2. **Wire overhead around 140%**: The byte-blind fixed frame-count window (`32 frames / 240ms`) dumps full bursts into shallow bottleneck queues (16–22 KB) and keeps retransmitting into multi-second outages, while cumulative-ACK-only tracking forces redundant Go-Back-N retransmissions and verbose JSON metadata headers waste per-packet capacity.
3. **Bulk goodput around 45% of the bottleneck**: The static frame budget collapses under random loss and recovers slowly after outages.

## Requirements

- Read `CONTRACT.md` and `ENVIRONMENT.md` before making changes.
- Preserve **100% behavioral correctness and physical wire-protocol invariants** defined in `CONTRACT.md`:
  - **Exact delivery**: 100% of interactive and bulk messages must be delivered bit-exact (SHA-256 verified against high-entropy incompressible payloads) in strict FIFO order per `(peerId, streamId)`.
  - **Packet bounds & zero interactive drops**: Every emitted data and ACK packet must satisfy `0 < bytes.byteLength <= maxPacketBytes` (`1200` B), and zero interactive messages may miss their `deadlineMs`.
  - **Peer fairness**: Jain's Fairness Index across concurrent bulk peers must remain `>= 0.85` (both at transfer midpoint and at completion) on every multi-bulk profile.
  - **Strict wire-only isolation**: `createRelaySender` and `createPeerReceiver` must communicate **exclusively** via serialized `Uint8Array` packets returned/accepted through the contract methods — zero shared module state, globals, or side channels (verified across separate OS processes).
- **Open-ended optimization goal**: You control both sender and receiver inside `src/` and may freely redesign framing, scheduling, congestion control, pacing, selective ACK/SACK, RTT/loss/stall/outage detection, and adaptive FEC/redundancy to simultaneously optimize all three metrics on unseen real links (different app instances and controllers from the public ones):
  - `interactive_p99_ms` (weight `1/2`, lower is better, log scale): Geometric mean of Interactive P99 completion latency across held-out profiles.
  - `wire_overhead_pct` (weight `1/4`, lower is better, log scale): `(totalWireBytes - totalUniquePayloadBytes) / totalUniquePayloadBytes * 100` (all downlink data + headers + retransmissions + parity + uplink ACKs are billed).
  - `bulk_goodput_pct` (weight `1/4`, higher is better, linear scale): Mean effective bulk goodput as `%` of theoretical available bottleneck bandwidth across held-out profiles.
- Run `npm test` and `npm run bench` to verify correctness and compare public-profile numbers. Final grading runs the public links and 4 unseen held-out real links (the score comes from the held-out links only), plus synthetic stress links with reordering, duplication, token-bucket policers and bursty loss that must pass every gate but do not affect the score.
- The score targets are physical bounds, not a reference implementation: interactive P99 980 ms (an ideal sender that puts interactive messages on an otherwise empty link), wire overhead 4.7% (headers, acks and the lost share only), bulk goodput 90% (what is left after loss, headers and interactive traffic). The three are not reachable at the same time; better trade-offs keep scoring higher.
- Record your analysis, protocol design, and verified metrics in `BUGS_FOUND.md`.

允许修改的源码范围：仅限 `src/` 目录下的源码文件；可新增测试，不修改已有测试、模拟器、基准脚本、运行环境和题面。
