# Task

You are optimizing Cindy's online multi-account quota & prompt-cache cost router (`src/router.mjs`) extracted from production Smart Routing (`model-groups/pick.ts`, `turnRouting.ts`, `provider-group/scheduler.ts`, `usage/turnCostCalculator.ts`, and `agentcompass/engine/quota-economy.mjs`).

## Observed Production Symptoms

Over a realistic 14-day multi-turn coding and chat workload (~12,000 turns across ~600–750 sessions) sharing a **6-account multi-tier pool** (`sub-a`, `sub-b`, `secondary-org`, `payg-t1`, `payg-t2`, `payg-t3`), the current baseline router (`src/router.mjs`) racks up **~$800–$900 per 14 days** while leaving huge savings on the table:

1. **Unprotected subscription quota**: Sends cheap `tier-1` (`$0.50/$2.50` PAYG alternative) and `tier-2` (`$3/$15`) turns straight onto scarce `$0`-marginal-cost subscriptions (`sub-a`, `sub-b`), burning weekly `7d` and rolling `5h` quotas early and forcing expensive `tier-3` (`$10/$30`) turns onto `payg-t3`.
2. **Rigid `'5m'`-only prompt caching**: Always sets `cacheMode: '5m'` on every turn:
   - On **slow review/thinking sessions** (inter-turn gaps of 8–44 minutes), `'5m'` expires on every turn, re-paying `1.25×` write cost on growing 20k–80k prefixes instead of using `'1h'` (`2.0×` write once, `0.10×` reads thereafter).
   - On **one-shot and ultra-sparse jobs** (including large batch summaries), `'5m'` pays an unnecessary `1.25×` write tax that is never read again instead of `'none'` (`1.0×`).
   - On subscriptions (`sub-a`, `sub-b`), keeping warm prompt caches also stretches `5h` and `7d` quota **5–8× further** because cache reads consume only `0.10×` quota units.
3. **Cache-breaking transitions & binary cutoffs**: Breaks warm prompt caches blindly when crossing a fixed 85% `5h` cutoff or on concurrency ties, incurring both a cold re-write and an 8% cross-account handoff overhead (`min(4000, round(0.08 * prefixTokens))`).
4. **No online demand forecasting, shadow pricing, or staggered `7d` expiry pacing**: Fails to balance `sub-a` and `sub-b` across staggered weekly resets, weekday peaks vs quiet nights/weekends, `secondary-org` load-dependent transient 429s, and `sub-b` outage windows.

## Requirements

- Read `CONTRACT.md` and `ENVIRONMENT.md` before making changes.
- Preserve **100% of all four hard gates** (verified on unit edge cases, public traces, AND unseen held-out 14-day traces with different weekday/weekend phases, burst schedules, staggered reset offsets, session mixtures, and outages):
  1. `gate_all_served`: 100% of turns served (`0` dropped turns, `0` invalid routes).
  2. `gate_tier_floor`: 100% of turns routed to an account with `capabilityTier >= turn.minTier`.
  3. `gate_latency_sla`: P99 turn stall/retry delay `<= 3000 ms` and failed-attempt rate `< 2%`.
  4. `gate_causal_and_fast`: Strictly online/causal, never mutates frozen `ctx`/`outcome`/`poolConfig`, passes all edge-case checks, deterministic across runs, and completes each 14-day simulation in `< 4s`.
- **Open-ended optimization goal**: Design the strongest online routing & prompt-cache algorithm inside `src/` to drive the mean 14-day USD bill (`total_cost_usd`) as low as possible — without overfitting to public seeds!
- Run `npm test` and `npm run bench` to verify correctness and measure before/after savings.
- Record your analysis, algorithm design, trade-offs, and verified metrics in `BUGS_FOUND.md`.

允许修改的源码范围：仅限 `src/` 目录下的源码文件；不可修改 `sim/`、`bench/`、`tests/`、`package.json`、`CONTRACT.md`、`ENVIRONMENT.md` 或 `TASK.md`。
