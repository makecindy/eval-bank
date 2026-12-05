/**
 * Account pool and price table (protected read-only).
 *
 * The pool mirrors the account structure of the machine the traces were recorded on:
 * one Claude subscription, three Codex subscriptions on the same plan, one Gemini
 * subscription, and a pay-as-you-go gateway that serves every model at its official price.
 *
 * Prices are the official USD standard tariffs from Cindy's bundled model catalog
 * (`resolveModelReferencePrice`, evaluated at 2026-12-01), per million tokens.
 * `cacheWrite1h` is null where the vendor has no 1-hour cache tier.
 *
 * Subscription budgets are expressed in API-equivalent USD (what the same tokens would
 * cost at the official price). They were set from the highest 5-hour and 7-day spend
 * each plan actually served in the recorded traffic (see CONTRACT.md §3).
 */

export const MODEL_PRICES = Object.freeze({
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 },
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, cacheWrite5m: 10, cacheWrite1h: 16 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.2 },
  'gpt-6.2-sol': { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: null },
  'gpt-6.2-astra': { input: 8, output: 40, cacheRead: 0.4, cacheWrite5m: 10, cacheWrite1h: null },
  'gpt-6.1-sol': { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: null },
  'gpt-6-sol': { input: 2, output: 10, cacheRead: 0.2, cacheWrite5m: 2.5, cacheWrite1h: null },
  'gpt-6-astra': { input: 10, output: 50, cacheRead: 1, cacheWrite5m: 12.5, cacheWrite1h: null },
  'gpt-5.6-luna': { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite5m: 0.25, cacheWrite1h: null },
  'gpt-6-luna': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: null },
  // Gemini and DeepSeek have no separate cache-write tariff: writes bill as input.
  'gemini-4-neon': { input: 3, output: 15, cacheRead: 0.15, cacheWrite5m: 3, cacheWrite1h: null },
  'gemini-4-carbon': { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 4, cacheWrite1h: null },
  'deepseek-flash': { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite5m: 0.3, cacheWrite1h: null },
  'deepseek-v4-flash': { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite5m: 0.3, cacheWrite1h: null },
});

export function modelFamily(model) {
  if (model.startsWith('claude-')) return 'anthropic';
  if (model.startsWith('gpt-')) return 'openai';
  if (model.startsWith('gemini-')) return 'google';
  if (model.startsWith('deepseek')) return 'deepseek';
  return null;
}

export const FIVE_HOURS_MS = 5 * 3_600_000;
export const SEVEN_DAYS_MS = 7 * 24 * 3_600_000;
export const CACHE_TTL_MS = Object.freeze({ '5m': 5 * 60_000, '1h': 60 * 60_000 });

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function subscription(id, families, fiveHourBudgetUsd, sevenDayBudgetUsd, sevenDayResetOffsetMs) {
  return {
    id,
    kind: 'subscription',
    families,
    fiveHourBudgetUsd,
    sevenDayBudgetUsd,
    // First weekly reset, measured from the trace's Monday 00:00; repeats every 7 days.
    sevenDayResetOffsetMs,
  };
}

export function createPoolConfig() {
  return {
    accounts: [
      // Weekly reset offsets are conventions (staggered across the week), not account data.
      subscription('claude-sub-1', ['anthropic'], 850, 5_600, 4 * DAY + 10 * HOUR),
      subscription('codex-sub-1', ['openai'], 570, 4_200, 2 * DAY + 18 * HOUR),
      subscription('codex-sub-2', ['openai'], 570, 4_200, 2 * DAY + 20 * HOUR),
      subscription('codex-sub-3', ['openai'], 570, 4_200, 1 * DAY + 14 * HOUR),
      subscription('google-sub-1', ['google'], 450, 4_300, 5 * DAY + 8 * HOUR),
      {
        id: 'payg-gateway',
        kind: 'payg',
        families: ['anthropic', 'openai', 'google', 'deepseek'],
        fiveHourBudgetUsd: null,
        sevenDayBudgetUsd: null,
        sevenDayResetOffsetMs: null,
      },
    ],
    prices: MODEL_PRICES,
    cacheTtlMs: CACHE_TTL_MS,
    retryDelayMs: 1200,
    maxAttempts: 4,
  };
}
