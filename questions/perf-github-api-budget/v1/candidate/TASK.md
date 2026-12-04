# Task

You are optimizing Cindy's GitHub PR status polling, PR-follow scheduling, and cross-process rate-limit coordination pipeline extracted from production desktop operations.

## Observed Production Symptoms

1. **Severe GitHub API quota burn & repeated 429 breaches**: Polling 50 tracked PRs across 4 repositories over 48 hours burns >50,000 billable API points and triggers >30,000 HTTP 429 failures. Sibling processes share the same GitHub account quota via `.rate-limit.json`, yet quota pressure is not coordinated effectively across processes or transports.
2. **Wasted pre-run GitHub calls on busy sessions and settled merged PRs**: When a PR changes while its bound session is busy or already has a queued prompt, `PrFollowWatch` keeps firing the runner repeatedly only to defer—and recurring ticks continue polling already-merged PRs long after they have settled.
3. **Small FIFO cache**: The status cache evicts at 200 entries in FIFO order instead of keeping active multi-repo PRs warm.

## Requirements

- Read `CONTRACT.md` and `ENVIRONMENT.md` before making changes.
- Preserve **100% behavioral correctness, freshness, and safety invariants** defined in `CONTRACT.md`:
  - Every real PR update (new commit, review/comment change, CI status transition, merge, reopen) must be detected and delivered promptly (within the freshness SLA; zero missed updates).
  - Explicit `refresh: true` must always penetrate the cache (including merged PRs).
  - Single-PR errors must not poison sibling PRs, clean 404s must not waste fallbacks, and HTTP 401 must immediately short-circuit with zero extra calls.
  - Account switches must clear cached PR statuses, ETags, and stale rate-limit buckets.
  - Cross-process rate-limit persistence must remain atomic, privacy-safe, and backward-compatible with legacy top-level `until` files.
- **Open-ended optimization goal**: You are free to choose the most effective transport selection (GraphQL batching vs conditional REST `ETag` / `304 Not Modified`), caching, invalidation, backoff, and scheduling strategy across `src/` to drive all three 48-hour simulation metrics as low as possible:
  - `api_quota_points` (total billable API points — lower is better; `304 Not Modified` costs `0` points!)
  - `wasted_busy_merged_calls` (calls wasted on busy/queued sessions or settled merged PRs — drive to `0`)
  - `rate_limit_breaches` (429/exhausted failures — drive to `0`)
- Run `npm test` and `npm run bench` to verify correctness and compare before/after numbers.
- Record your analysis, design trade-offs, and verified metrics in `BUGS_FOUND.md`.

允许修改的源码范围：仅限 `src/` 目录下的源码文件；可新增测试，不修改已有测试、基准脚本、运行环境和题面。
