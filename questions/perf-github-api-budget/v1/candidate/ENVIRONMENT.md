# Environment

- Runtime: Pure Node.js (`>= 18`, ESM `.mjs`), zero external npm dependencies, offline.
- Platform: Cross-platform (`environment: "any"` — macOS, Linux, Windows).
- Determinism: All simulations use a virtual clock (`now()`) and an in-memory mock GitHub gateway — quota points, wasted calls, and rate-limit breaches are exact, hardware-independent integers.
- Public checks:
  - `npm test` — functional correctness smoke tests
  - `npm run bench` — deterministic 48-hour 50-PR workload benchmark reporting `api_quota_points`, `wasted_busy_merged_calls`, and `rate_limit_breaches`
