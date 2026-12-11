# Router & Simulator Contract

This contract specifies the immutable billing/quota/prompt-cache physics (`sim/billing-sim.mjs`) and the causal online router interface (`src/router.mjs`). Within these invariants, you are free to implement any online algorithm inside `src/` (including helper modules imported by `src/router.mjs`).

## 1. Public Router API (`src/router.mjs`)

- Must export `createCostRouter(poolConfig)` returning `{ selectRoute(ctx), onTurnResult(outcome) }`.
- Both `poolConfig`, `ctx`, and `outcome` may be deeply frozen; mutating any input object is forbidden and fails `gate_causal_and_fast`.
- The router must be **strictly deterministic** (no `Math.random()`, no `Date.now()` wall-clock branching).

### `poolConfig`
- `accounts`: array of 6 account specs (`sub-a`, `sub-b`, `secondary-org`, `payg-t1`, `payg-t2`, `payg-t3`), each with `{ id, kind, capabilityTier, pricing: { inputPerMTok, outputPerMTok, cacheReadMult, cacheWrite5mMult, cacheWrite1hMult }, quotaOutputWeight, fiveHourLimit, sevenDayLimit, maxInFlight, supportedCacheModes }`.
- `cacheTtlMs`: `{ '5m': 300_000, '1h': 3_600_000 }`.
- `handoffRate`: `0.08`, `handoffCapTokens`: `4000`, `retryDelayMs`: `1200`, `maxAttempts`: `4`.

### `selectRoute(ctx)` → `{ accountId: string, cacheMode: 'none' | '5m' | '1h' }`
`ctx` contains ONLY causal present and past state (zero future lookahead, zero session archetype labels):
- `nowMs`: virtual timestamp (ms).
- `attempt`: `0 .. maxAttempts - 1`.
- `excludedAccountIds`: accounts already attempted and failed for this turn (must NOT be selected again).
- `turn`: `{ sessionId, turnIndex, minTier, prefixTokens, newInputTokens, estOutputTokens, prevAccountId, prevTurnAtMs, prevCacheMode, sessionTurnsSoFar, recentGapMsList }`.
  - `estOutputTokens` is an unbiased estimate within ±12% of the turn's actual output tokens.
  - `recentGapMsList` holds up to the last 8 observed inter-turn gaps (ms) in this session (empty on `turnIndex === 0`).
- `accounts`: snapshot of all 6 accounts at `nowMs`:
  `{ id, kind, capabilityTier, pricing, fiveHourUsed, fiveHourLimit, fiveHourResetAtMs, sevenDayUsed, sevenDayLimit, sevenDayResetAtMs, inFlight, maxInFlight, cooldownUntilMs, warmPrefixTokens, warmExpiresAtMs }`.
  - `warmPrefixTokens > 0 && warmExpiresAtMs !== null && nowMs <= warmExpiresAtMs` iff this session currently has a live warm prompt cache on that account (which requires continuing on `prevAccountId`).

### `onTurnResult(outcome)`
Called after every attempt (both failed and succeeded):
- `{ nowMs, sessionId, accountId, cacheMode, ok, errorCode, billedUsd, quotaUnitsCharged, cachedReadTokens, actualOutputTokens, latencyMs }`.

## 2. Exact Billing, Prompt-Cache & Quota Physics (`sim/billing-sim.mjs`)

### Account Pool
| Account | Kind | Tier | Pricing (`$/MTok` in / out) | `5h` Cap (weighted tok) | `7d` Cap (weighted tok) | `maxInFlight` | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `sub-a` | `subscription` | 3 | `$0.00 / $0.00` | `1,900,000` | `15,500,000` | 4 | Staggered weekly `7d` reset; unused `7d` expires |
| `sub-b` | `subscription` | 3 | `$0.00 / $0.00` | `1,650,000` | `12,500,000` | 3 | Different staggered `7d` reset + occasional outages |
| `secondary-org` | `secondary` | 3 | `$1.50 / $7.50` | `1,550,000` | unlimited | 6 | Discounted org pool; transient 429 risk when `inFlight >= 3` or `5h >= 85%` |
| `payg-t1` | `payg` | 1 | `$0.50 / $2.50` | unlimited | unlimited | 64 | Unlimited PAYG fast/mini |
| `payg-t2` | `payg` | 2 | `$3.00 / $15.00` | unlimited | unlimited | 64 | Unlimited PAYG balanced |
| `payg-t3` | `payg` | 3 | `$10.00 / $30.00` | unlimited | unlimited | 64 | Unlimited PAYG frontier |

All 6 accounts support `cacheMode` in `['none', '5m', '1h']`.

### Prompt Cache & Handoff Arithmetic
For a turn `(prefixTokens, newInputTokens, actualOutputTokens)` served on `accountId` with `cacheMode`:
1. **Cache read**: If `(!prevAccountId || prevAccountId === accountId)` and a live cache exists for `(sessionId, accountId)` with `nowMs <= warm.expiresAtMs`, then `cachedReadTokens = min(prefixTokens, warm.warmPrefixTokens)`. Otherwise `cachedReadTokens = 0`.
2. **Cross-account handoff**: If `prevAccountId && prevAccountId !== accountId`, `handoffTokens = min(4000, Math.round(prefixTokens * 0.08))`; otherwise `0`.
3. **Uncached input**: `uncachedInputTokens = (prefixTokens - cachedReadTokens) + newInputTokens + handoffTokens`.
4. **Effective input tokens**:
   - `'none'`: `cachedReadTokens * 0.10 + uncachedInputTokens * 1.00` (leaves same-account warm entry unchanged; does not populate new cache).
   - `'5m'`: `cachedReadTokens * 0.10 + uncachedInputTokens * 1.25` (sets warm cache to `{ warmPrefixTokens: prefixTokens + newInputTokens + actualOutputTokens, expiresAtMs: nowMs + 300_000 }`).
   - `'1h'`: `cachedReadTokens * 0.10 + uncachedInputTokens * 2.00` (sets warm cache to `{ warmPrefixTokens: prefixTokens + newInputTokens + actualOutputTokens, expiresAtMs: nowMs + 3_600_000 }`).
5. **Dollar cost**: `billedUsd = (effectiveInputTokens * inputPerMTok + actualOutputTokens * outputPerMTok) / 1_000_000`.
6. **Quota units** (on accounts with finite `5h` or `7d` limits): `quotaUnitsCharged = effectiveInputTokens + 3.0 * actualOutputTokens`.
   - `5h` rolling window starts on first spend (`fiveHourResetAtMs = nowMs + 5h`) and resets to `0` once `nowMs >= fiveHourResetAtMs`.
   - `7d` weekly window resets on its staggered schedule (`sevenDayResetAtMs += 7d`); any unused `7d` quota expires at reset.

### Failure, Outage & Retry Semantics
- An attempt fails (returning `errorCode` and incurring `1200 ms` stall delay before immediate re-query up to 4 attempts) if:
  - `INVALID_ROUTE` (unknown account, excluded account, or invalid `cacheMode`),
  - `COOLDOWN` (`nowMs < cooldownUntilMs`),
  - `PROVIDER_OUTAGE` (scheduled outage; sets `cooldownUntilMs = nowMs + 180_000`),
  - `CONCURRENCY_LIMIT` (`inFlight >= maxInFlight`),
  - `RATE_LIMITED_7D` (`sevenDayUsed + quotaUnitsCharged > sevenDayLimit`),
  - `RATE_LIMITED_5H` (`fiveHourUsed + quotaUnitsCharged > fiveHourLimit`),
  - `TRANSIENT_429` (`secondary-org` load-dependent transient rate limit; sets `cooldownUntilMs = nowMs + 15_000`).
- Failing all 4 attempts drops the turn (`droppedTurns += 1`, failing `gate_all_served`).

## 3. Hard Gates & Metric

- `gate_all_served`: `droppedTurns === 0 && invalidDecisions === 0` across all unit tests, public trace, and unseen held-out traces.
- `gate_tier_floor`: `tierViolations === 0` (`capabilityTier >= turn.minTier` on 100% of turns).
- `gate_latency_sla`: `p99StallMs <= 3000` and `failedAttemptRate < 0.02` on every trace.
- `gate_causal_and_fast`: passes all frozen-context immutability and edge-case tests, deterministic, and `< 4000 ms` per 14-day simulation.
- **Primary metric**: `total_cost_usd` — mean 14-day USD bill across unseen held-out 14-day traces (lower is better, log-scaled between baseline and offline lower-bound target).
