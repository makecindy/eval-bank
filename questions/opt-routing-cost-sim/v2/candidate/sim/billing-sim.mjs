/**
 * Replay simulator for real recorded traffic (protected read-only).
 *
 * Every turn in a trace is a real turn recorded on a Cindy machine. The router picks which
 * account serves it and which prompt-cache TTL to use; the simulator bills the turn with the
 * exact rules in CONTRACT.md §2 and keeps per-account quota windows.
 */

import { CACHE_TTL_MS, FIVE_HOURS_MS, SEVEN_DAYS_MS, modelFamily } from './pool.mjs';

export const VALID_CACHE_MODES = Object.freeze(['5m', '1h']);

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

/** Write price for the chosen TTL, or null when the model has no such tier. */
export function cacheWritePrice(price, cacheMode) {
  if (cacheMode === '1h') return price.cacheWrite1h ?? null;
  if (cacheMode === '5m') return price.cacheWrite5m;
  return null;
}

/**
 * API-equivalent USD for one turn: the turn-start context is read from cache when warm,
 * otherwise written at the chosen TTL's price; in-turn volume bills the same everywhere
 * except that in-turn cache writes also follow the chosen TTL.
 */
export function computeTurnCostUsd({ turn, price, cacheMode, warmHit }) {
  const write = cacheWritePrice(price, cacheMode);
  if (write === null) return null;
  const start = turn.contextTokens * (warmHit ? price.cacheRead : write);
  const inner = turn.innerCacheReadTokens * price.cacheRead
    + turn.innerCacheWriteTokens * write
    + turn.innerInputTokens * price.input
    + turn.outputTokens * price.output;
  return (start + inner) / 1_000_000;
}

/** Load a recorded trace file (see CONTRACT.md §1) into turn objects ordered by arrival. */
export function loadTrace(traceJson, poolConfig) {
  const turns = [];
  const turnIndex = new Map();
  for (const rec of traceJson.turns) {
    const [t, d, s, model, P, ri, ci, ii, o] = rec;
    const family = modelFamily(model);
    if (!family || !poolConfig.prices[model]) continue;
    const sessionId = `s${s}`;
    const idx = turnIndex.get(sessionId) ?? 0;
    turnIndex.set(sessionId, idx + 1);
    turns.push({
      turnId: `${traceJson.name}#${turns.length}`,
      sessionId,
      turnIndex: idx,
      arrivalMs: t,
      serviceDurationMs: d,
      model,
      family,
      contextTokens: P,
      innerCacheReadTokens: ri,
      innerCacheWriteTokens: ci,
      innerInputTokens: ii,
      outputTokens: o,
    });
  }
  return { name: traceJson.name, turns };
}

export function runSimulation({ trace, poolConfig, createRouter, freezeCtx = true }) {
  const t0 = performance.now();
  const ttl = poolConfig.cacheTtlMs ?? CACHE_TTL_MS;
  const retryDelayMs = poolConfig.retryDelayMs;
  const maxAttempts = poolConfig.maxAttempts;
  const prices = poolConfig.prices;

  const routerPool = freezeCtx ? deepFreeze(clone(poolConfig)) : clone(poolConfig);
  const router = createRouter(routerPool);

  const accounts = new Map();
  for (const cfg of poolConfig.accounts) {
    accounts.set(cfg.id, {
      cfg,
      fiveHourUsedUsd: 0,
      fiveHourResetAtMs: null,
      sevenDayUsedUsd: 0,
      sevenDayResetAtMs: cfg.sevenDayResetOffsetMs,
      stats: { turns: 0, billedUsd: 0, apiUsd: 0, failedAttempts: 0, cacheModes: {} },
      expiredSevenDayUsd: 0,
    });
  }

  function syncAccount(acc, nowMs) {
    if (acc.fiveHourResetAtMs !== null && nowMs >= acc.fiveHourResetAtMs) {
      acc.fiveHourUsedUsd = 0;
      acc.fiveHourResetAtMs = null;
    }
    if (acc.sevenDayResetAtMs !== null) {
      while (nowMs >= acc.sevenDayResetAtMs) {
        if (acc.cfg.sevenDayBudgetUsd !== null) {
          acc.expiredSevenDayUsd += Math.max(0, acc.cfg.sevenDayBudgetUsd - acc.sevenDayUsedUsd);
        }
        acc.sevenDayUsedUsd = 0;
        acc.sevenDayResetAtMs += SEVEN_DAYS_MS;
      }
    }
  }

  function exhausted(acc) {
    const c = acc.cfg;
    return (c.fiveHourBudgetUsd !== null && acc.fiveHourUsedUsd >= c.fiveHourBudgetUsd)
      || (c.sevenDayBudgetUsd !== null && acc.sevenDayUsedUsd >= c.sevenDayBudgetUsd);
  }

  const sessions = new Map();
  let totalBilledUsd = 0;
  let totalApiUsd = 0;
  let droppedTurns = 0;
  let invalidDecisions = 0;
  let familyViolations = 0;
  let failedAttempts = 0;
  let totalAttempts = 0;
  let warmStarts = 0;
  let mutationDetected = false;
  const stalls = [];
  const byMode = { '5m': 0, '1h': 0 };

  for (const turn of trace.turns) {
    let sess = sessions.get(turn.sessionId);
    if (!sess) {
      sess = { prevAccountId: null, prevCacheMode: null, prevTurnEndMs: null, gaps: [], warm: new Map() };
      sessions.set(turn.sessionId, sess);
    }
    const eligible = poolConfig.accounts.filter((a) => a.families.includes(turn.family)).map((a) => a.id);
    let nowMs = turn.arrivalMs;
    const excluded = [];
    let served = false;
    let stallMs = 0;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      for (const acc of accounts.values()) syncAccount(acc, nowMs);
      const ctx = {
        nowMs,
        attempt,
        excludedAccountIds: excluded.slice(),
        turn: {
          sessionId: turn.sessionId,
          turnIndex: turn.turnIndex,
          model: turn.model,
          family: turn.family,
          contextTokens: turn.contextTokens,
          eligibleAccountIds: eligible.slice(),
          prevAccountId: sess.prevAccountId,
          prevCacheMode: sess.prevCacheMode,
          prevTurnEndMs: sess.prevTurnEndMs,
          recentGapMsList: sess.gaps.slice(-8),
        },
        accounts: [...accounts.values()].map((acc) => {
          const w = sess.warm.get(acc.cfg.id);
          return {
            id: acc.cfg.id,
            kind: acc.cfg.kind,
            families: acc.cfg.families.slice(),
            fiveHourUsedUsd: acc.fiveHourUsedUsd,
            fiveHourBudgetUsd: acc.cfg.fiveHourBudgetUsd,
            fiveHourResetAtMs: acc.fiveHourResetAtMs,
            sevenDayUsedUsd: acc.sevenDayUsedUsd,
            sevenDayBudgetUsd: acc.cfg.sevenDayBudgetUsd,
            sevenDayResetAtMs: acc.sevenDayResetAtMs,
            warmExpiresAtMs: w && w >= nowMs ? w : null,
          };
        }),
      };
      const frozenCtx = freezeCtx ? deepFreeze(ctx) : ctx;
      const snapshot = freezeCtx ? null : JSON.stringify(ctx);
      const decision = router.selectRoute(frozenCtx) ?? {};
      if (snapshot !== null && JSON.stringify(ctx) !== snapshot) mutationDetected = true;
      totalAttempts += 1;

      const accountId = decision.accountId;
      const cacheMode = decision.cacheMode;
      const acc = accounts.get(accountId);
      const price = prices[turn.model];
      let errorCode = null;
      if (!acc || excluded.includes(accountId) || !VALID_CACHE_MODES.includes(cacheMode)) {
        errorCode = 'INVALID_ROUTE';
      } else if (!acc.cfg.families.includes(turn.family)) {
        errorCode = 'FAMILY_MISMATCH';
      } else if (cacheWritePrice(price, cacheMode) === null) {
        errorCode = 'UNSUPPORTED_CACHE_MODE';
      } else if (exhausted(acc)) {
        errorCode = 'RATE_LIMITED';
      }

      if (errorCode) {
        if (errorCode === 'INVALID_ROUTE' || errorCode === 'UNSUPPORTED_CACHE_MODE') invalidDecisions += 1;
        if (errorCode === 'FAMILY_MISMATCH') familyViolations += 1;
        failedAttempts += 1;
        if (acc) acc.stats.failedAttempts += 1;
        router.onTurnResult(deepFreeze({
          nowMs, sessionId: turn.sessionId, accountId, cacheMode, ok: false, errorCode,
          billedUsd: 0, apiEquivalentUsd: 0, warmHit: false, endMs: nowMs,
        }));
        if (accountId && !excluded.includes(accountId)) excluded.push(accountId);
        nowMs += retryDelayMs;
        stallMs += retryDelayMs;
        continue;
      }

      const warmUntil = sess.warm.get(accountId);
      const warmHit = sess.prevAccountId === accountId && warmUntil !== undefined && nowMs <= warmUntil;
      const apiUsd = computeTurnCostUsd({ turn, price, cacheMode, warmHit });
      const billedUsd = acc.cfg.kind === 'payg' ? apiUsd : 0;
      if (acc.cfg.kind !== 'payg') {
        if (acc.fiveHourResetAtMs === null) acc.fiveHourResetAtMs = nowMs + FIVE_HOURS_MS;
        acc.fiveHourUsedUsd += apiUsd;
        acc.sevenDayUsedUsd += apiUsd;
      }
      const endMs = nowMs + turn.serviceDurationMs;
      if (sess.prevAccountId !== accountId) sess.warm.clear();
      sess.warm.set(accountId, endMs + ttl[cacheMode]);
      if (sess.prevTurnEndMs !== null) sess.gaps.push(Math.max(0, turn.arrivalMs - sess.prevTurnEndMs));
      sess.prevAccountId = accountId;
      sess.prevCacheMode = cacheMode;
      sess.prevTurnEndMs = endMs;

      totalBilledUsd += billedUsd;
      totalApiUsd += apiUsd;
      if (warmHit) warmStarts += 1;
      byMode[cacheMode] += 1;
      acc.stats.turns += 1;
      acc.stats.billedUsd += billedUsd;
      acc.stats.apiUsd += apiUsd;
      acc.stats.cacheModes[cacheMode] = (acc.stats.cacheModes[cacheMode] ?? 0) + 1;
      router.onTurnResult(deepFreeze({
        nowMs, sessionId: turn.sessionId, accountId, cacheMode, ok: true, errorCode: null,
        billedUsd, apiEquivalentUsd: apiUsd, warmHit, endMs,
      }));
      served = true;
      break;
    }
    if (!served) droppedTurns += 1;
    stalls.push(stallMs);
  }

  const lastMs = trace.turns.length ? trace.turns[trace.turns.length - 1].arrivalMs : 0;
  for (const acc of accounts.values()) syncAccount(acc, lastMs);
  stalls.sort((a, b) => a - b);
  const byAccount = {};
  for (const acc of accounts.values()) byAccount[acc.cfg.id] = { ...acc.stats, expiredSevenDayUsd: acc.expiredSevenDayUsd };
  return {
    traceName: trace.name,
    totalTurns: trace.turns.length,
    totalCostUsd: totalBilledUsd,
    totalApiEquivalentUsd: totalApiUsd,
    droppedTurns,
    invalidDecisions,
    familyViolations,
    failedAttempts,
    failedAttemptRate: totalAttempts ? failedAttempts / totalAttempts : 0,
    p99StallMs: percentile(stalls, 0.99),
    warmStartRate: trace.turns.length ? warmStarts / trace.turns.length : 0,
    cacheModes: byMode,
    byAccount,
    mutationDetected,
    runtimeMs: performance.now() - t0,
  };
}
