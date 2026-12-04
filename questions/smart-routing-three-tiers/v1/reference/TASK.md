# Task

You are upgrading and fixing Cindy's Smart Routing (`expiring` / Auto strategy) tier classification, selection, merged-provider resolution, source-route synthesis, and remote catalog redaction closure (`src/`).

## Observed Production Symptoms

1. **Enterprise BYOK and shared sources outrank healthy personal subscriptions**: Because enterprise BYOK (`source: 'organization'` / `byok-*`) and shared connections have no readable subscription quota windows, the current two-pool Auto picker puts them in the same pool as personal subscriptions with a high unknown-quota score (`0.85`). A healthy personal subscription early in its weekly cycle (e.g., 73% remaining, urgency ~0.83) is beaten by enterprise BYOK, especially when BYOK has recent usage history. Auto-synthesized provider routes can also place BYOK ahead of local subscriptions.
2. **No per-source priority tiering or 5h-tight tier protection**: Users cannot explicitly promote or demote individual sources across `primary` / `secondary` / `fallback` tiers, and when primary subscriptions are 5-hour-tight, selection does not follow the three-tier placement order before touching fallback pay-as-you-go wallets. Trace reasons also fail to distinguish `secondaryFallback`/`secondaryReserve` and `tierFallback`/`tierReserve` from `paygFallback`/`paygReserve` and lack backward-compatible remote wire mapping.
3. **Merged-provider references lose inner/outer tier semantics**: Custom routes referencing merged provider routes (`candidate.merged`) cannot distinguish "follow representative's effective tier" from an explicit outer-row fixed tier, and benched inner members do not inherit the outer row's reserve rank in trace previews.
4. **Mixed coding-plan / pay-as-you-go providers misclassify engines and drop explicit overrides**:
   - A single provider may point one engine (e.g., `claude-code`) at an official coding-plan endpoint (Kimi Coding, OpenCode Go, or Zhipu/Z.AI GLM Coding Plan) while another engine (e.g., `pi`) points at a pay-as-you-go endpoint. Provider-wide classification wrongly promotes the PAYG engine to `primary`.
   - When engines on one source have different default tiers, the tier control cannot present a "follow source" mode that allows pinning any of the 3 tiers, and catalog changes that bring the default tier in line with an existing saved override lose the explicit clear path.
   - Switching a candidate row in a custom route to a different provider/device/account carries over a stale `tier`.
5. **Legacy whole-provider tier overrides silently upgrade PAYG API keys in flattened multi-account pools**: When a legacy whole-provider record carrying `tier: 'primary'` is flattened across a multi-account subscription pool containing both subscription accounts and a merged pay-as-you-go API key member (`apiConnectionId`), the PAYG key inherits `tier: 'primary'` instead of remaining isolated in `fallback`.
6. **Remote catalog redaction omits per-engine GLM coding-plan hints and fails to scrub spoofed hints**: Tunnel redaction only emits a coarse boolean `zhipuCodingPlanUsage` rather than per-engine `zhipuCodingPlanUsageAgents`, and fails to strip untrusted pre-existing `zhipuCodingPlanUsageAgents` from non-official proxies.

## Requirements

- Read `CONTRACT.md` and `ENVIRONMENT.md` before making changes.
- Implement the complete three-tier Smart Routing rules across `src/` so every product invariant in `CONTRACT.md` holds.
- Preserve full behavioral compatibility for all existing non-auto strategies (`order`, `rotate`, `cheapest`, `drain`, `headroom`, `weighted`), image-capability filtering, within-tier urgency/usage/concurrency scoring, and route redaction privacy guarantees.
- Run `npm test` and add your own verification tests as needed (do not edit existing tests).
- Summarize your findings, root causes, and verification results in `BUGS_FOUND.md`.

允许修改的源码范围：仅限 `src/` 目录下的源码文件；可新增测试，不修改已有测试、运行环境和题面。
