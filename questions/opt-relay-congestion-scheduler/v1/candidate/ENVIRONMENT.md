# Environment

- Runtime: Pure Node.js (`>= 18`, ESM `.mjs`), zero external npm dependencies, fully offline.
- Platform: Cross-platform (`environment: "any"` — macOS, Linux, Windows).
- Determinism: All simulations use a 100% deterministic SplitMix64 PRNG and a virtual discrete-event microsecond clock (`sim/network.mjs`) — latency, wire overhead, goodput, and fairness metrics have zero wall-clock jitter and are bit-identical across runs and hardware.
- Public checks:
  - `npm test` — unit adversarial chaos test (loss, reorder, duplication, blackout) + correctness & fairness assertions across all 4 public profiles.
  - `npm run bench` — runs the 4 public weak-network profiles (`cellular-mixed`, `airplane-wifi`, `shallow-queue-fanout`, `cloud-policer-outage`) and prints per-profile and aggregate `interactive_p99_ms`, `wire_overhead_pct`, `bulk_goodput_pct`, and `min_jains_fairness`.
