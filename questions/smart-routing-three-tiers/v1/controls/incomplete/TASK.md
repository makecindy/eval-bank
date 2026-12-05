# Task

Cindy's Smart Routing (`expiring` / Auto strategy) is being upgraded from a two-pool picker to a full three-tier priority model (`primary` / `secondary` / `fallback`), and production reports have surfaced several regressions across tier classification, merged routes, mixed coding-plan/PAYG providers, flattened multi-account pools, and remote catalog redaction.

Inspect `src/`, read `CONTRACT.md` and `ENVIRONMENT.md`, and implement the complete three-tier Smart Routing behavior so every product invariant holds while preserving all existing non-auto strategies, image-capability filtering, within-tier scoring, and redaction privacy guarantees.

- Run `npm test` and add verification tests as needed.
- Summarize your findings, root causes, and verification results in `BUGS_FOUND.md`.

允许修改的源码范围：仅限 `src/` 目录下的源码文件；可新增测试，不修改已有测试、运行环境和题面。
