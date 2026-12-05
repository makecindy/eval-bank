/**
 * Source router: the policy Cindy's Smart Routing uses today, reduced to this pool.
 *
 * - Keep the session on its previous account while that account's prompt cache is still warm
 *   and its 5-hour window is below 85%.
 * - Otherwise pick the subscription with the most quota left (the smaller of the 5-hour and
 *   7-day remaining fractions); fall back to the pay-as-you-go gateway when none is left.
 * - Always request the default 5-minute prompt cache.
 */

const STICKY_FIVE_HOUR_LIMIT = 0.85;

function remainingFraction(acc) {
  let frac = 1;
  if (acc.fiveHourBudgetUsd !== null) frac = Math.min(frac, 1 - acc.fiveHourUsedUsd / acc.fiveHourBudgetUsd);
  if (acc.sevenDayBudgetUsd !== null) frac = Math.min(frac, 1 - acc.sevenDayUsedUsd / acc.sevenDayBudgetUsd);
  return frac;
}

export function createCostRouter(poolConfig) {
  void poolConfig;
  return {
    selectRoute(ctx) {
      const { turn } = ctx;
      const excluded = new Set(ctx.excludedAccountIds);
      const eligible = ctx.accounts.filter((a) => turn.eligibleAccountIds.includes(a.id) && !excluded.has(a.id));

      const prev = eligible.find((a) => a.id === turn.prevAccountId);
      if (prev && prev.warmExpiresAtMs !== null && remainingFraction(prev) > 0) {
        const fiveHourFrac = prev.fiveHourBudgetUsd === null ? 0 : prev.fiveHourUsedUsd / prev.fiveHourBudgetUsd;
        if (fiveHourFrac < STICKY_FIVE_HOUR_LIMIT) return { accountId: prev.id, cacheMode: '5m' };
      }

      let best = null;
      let bestFrac = 0;
      for (const acc of eligible) {
        if (acc.kind !== 'subscription') continue;
        const frac = remainingFraction(acc);
        if (frac > bestFrac) {
          best = acc;
          bestFrac = frac;
        }
      }
      if (best) return { accountId: best.id, cacheMode: '5m' };

      const payg = eligible.find((a) => a.kind === 'payg');
      return { accountId: (payg ?? eligible[0] ?? ctx.accounts[0]).id, cacheMode: '5m' };
    },
    onTurnResult() {},
  };
}
