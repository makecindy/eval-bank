# Environment

- Runtime: Pure Node.js (`>= 18`, ESM `.mjs`), zero external npm dependencies, offline.
- Platform: Cross-platform (`platform: "any"` — macOS, Linux, Windows).
- Public checks:
  - `npm test` — baseline smoke tests covering non-colliding tool lowering, restoration, and argument repair
