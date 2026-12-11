# Environment

- Runtime: Pure Node.js (`>= 18`, ESM `.mjs`), zero external npm dependencies, fully offline.
- Platform: Cross-platform (`environment: "any"` — macOS, Linux, Windows).
- Determinism: All simulations use a virtual clock and seeded deterministic traffic/failure generators — dollar cost, quota consumption, cache hits, and stall latencies are exact, hardware-independent numbers.
- Protected files: `sim/`, `bench/`, `tests/`, `package.json`, `TASK.md`, `CONTRACT.md`, `ENVIRONMENT.md` are read-only and verified by the submission gate; edit ONLY files under `src/`.
- Public checks:
  - `npm test` — functional correctness, billing physics, immutability, determinism, and edge-case smoke tests
  - `npm run bench` — deterministic 14-day public benchmark (2 distinct 14-day traces) reporting USD bill, per-account breakdown, expired `7d` quota, cache hit rate, latency SLA, and runtime
