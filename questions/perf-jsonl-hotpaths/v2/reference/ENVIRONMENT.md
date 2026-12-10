# Environment

- Runtime: Pure Node.js (`>= 18`, ESM `.mjs`), zero external npm dependencies, offline.
- Platform: Cross-platform (`platform: "any"` — macOS, Linux, Windows).
- Public checks:
  - `npm test` — functional smoke checks
  - `npm run bench` — representative large-frame, small-frame, and payload-parsing workloads
