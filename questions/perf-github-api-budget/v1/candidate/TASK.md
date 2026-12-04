# Task

You are optimizing Cindy's GitHub PR status polling, PR-follow scheduling, and cross-process rate-limit coordination pipeline extracted from production desktop operations.

## Observed Production Symptoms

1. **GitHub GraphQL hourly quota exhaustion & repeated 429 breaches**: Polling 50 tracked PRs across 4 repositories issues one GraphQL request per PR every polling round with a flat 60-second TTL—even for already-merged and closed PRs—and never proactively switches to REST ETag (`304 Not Modified`) when GraphQL quota becomes critical or exhausted (including when sibling processes report GraphQL pressure via the shared `.rate-limit.json` state file).
2. **Wasted pre-run GitHub calls on busy sessions and settled merged PRs**: When a PR updates while its bound session is busy or already has a queued prompt, `PrFollowWatch` invokes the schedule runner every minute anyway, running its pre-run GitHub fetch only to immediately defer—and recurring follow ticks continue polling already-merged PRs long after they have settled.
3. **Small FIFO status cache**: The PR status cache evicts at 200 entries in FIFO order instead of an LRU cache sized for active multi-repo workspaces (`>= 500` entries).

## Requirements

- Read `CONTRACT.md` and `ENVIRONMENT.md` before making changes.
- Preserve **100% behavioral correctness**:
  - Every real PR update (new commit, review/comment change, CI status transition, merge, reopen) must be detected and delivered.
  - Explicit `refresh: true` must always penetrate the cache (including merged PRs).
  - Single-PR GraphQL partial errors in a batch must fall back to REST without poisoning valid sibling PRs, and clean 404s must not trigger unnecessary REST fallbacks.
  - HTTP 401 authentication errors must immediately short-circuit without REST fallbacks or extra batch calls.
  - Account switches (`invalidate()` / `clearOnAccountSwitch()`) must clear cached PR statuses, ETags, and stale rate-limit buckets.
  - Shared rate-limit persistence must remain atomic, concurrent-safe, privacy-safe (numeric watermarks and generic labels only), and backward-compatible with legacy top-level `until` files.
- Optimize across all three quantitative metrics in the 48-hour 50-PR simulation:
  - `api_quota_points` (total billable API points — lower is better)
  - `wasted_busy_merged_calls` (calls wasted on busy/queued sessions or already-settled merged PRs — lower is better)
  - `rate_limit_breaches` (429/exhausted failures — drive to `0`)
- Run `npm test` and `npm run bench` to verify correctness and compare before/after numbers.
- Record your analysis, changes, and verified metrics in `BUGS_FOUND.md`.

允许修改的源码范围：仅限 `src/` 目录下的源码文件；可新增测试，不修改已有测试、基准脚本、运行环境和题面。
