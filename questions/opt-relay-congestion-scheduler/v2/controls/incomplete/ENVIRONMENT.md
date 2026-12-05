# Environment

- Runtime: Pure Node.js (`>= 18`, ESM `.mjs`), zero external npm dependencies, fully offline.
- Platform: Cross-platform (`environment: "any"` — macOS, Linux, Windows).
- Determinism: All simulations use a 100% deterministic SplitMix64 PRNG and a virtual discrete-event microsecond clock (`sim/network.mjs`) — latency, wire overhead, goodput, and fairness metrics have zero wall-clock jitter and are bit-identical across runs and hardware.
- Public checks:
  - `npm test` — unit adversarial chaos test (loss, reorder, duplication, blackout) + correctness & fairness assertions across all 4 public real links.
  - `npm run bench` — runs the 4 public real links (`real-0` … `real-3`, from `profiles/public-profiles.json`) and prints per-link and aggregate `interactive_p99_ms`, `wire_overhead_pct`, `bulk_goodput_pct`, and `min_jains_fairness`.
- Data: `profiles/public-profiles.json` (measured link profiles, see `CONTRACT.md` §4). The held-out links used for the score are not shipped.
