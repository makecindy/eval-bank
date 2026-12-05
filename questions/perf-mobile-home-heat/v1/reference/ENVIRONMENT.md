# Environment

- Runtime: Pure Node.js (`>= 18`, ESM `.mjs`), zero external npm dependencies, offline.
- Platform: Cross-platform (`environment: "any"` — macOS, Linux, Windows).
- Virtual time: Time-sensitive modules accept injected `{ now, setTimer, clearTimer }` so tests and benchmarks run deterministically without real multi-second sleeps.
- Public checks:
  - `npm test` — functional smoke tests covering all four modules
  - `npm run bench` — representative workload reporting home presentation timing, coalesced storage writes, schedule RPC calls, and widget writes
