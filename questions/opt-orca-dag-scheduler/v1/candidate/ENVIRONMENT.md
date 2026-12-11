# Environment

- **Runtime**: Node.js `>= 20` (ESM, `"type": "module"`).
- **Dependencies**: Zero external npm packages; use standard JavaScript and Node.js built-ins only.
- **Platform**: Cross-platform (`any`), deterministic CPU-bound discrete-event simulation (no network, no filesystem I/O inside `src/`).
- **Grading**: Evaluated against unseen held-out multi-repo DAG scenarios (with different seeds, epic counts, spine depths, lock patterns, outage windows, and dynamic fixup injections) plus unit/determinism/isolation checks.
