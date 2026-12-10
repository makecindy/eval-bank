import { prStatusKey } from './pr-status-service.mjs';

export const MIN_RETRIGGER_MS = 60_000;
export const MAX_DEFER_BACKOFF_MS = 15 * 60_000;
export const PR_FOLLOW_END_GRACE_MS = 2 * 60 * 60_000;
const MAX_TRACKED = 500;

export function computeDeferredBackoffMs(deferCount) {
  if (deferCount <= 1) return MIN_RETRIGGER_MS;
  return Math.min(MAX_DEFER_BACKOFF_MS, MIN_RETRIGGER_MS * 2 ** (deferCount - 1));
}

export function prStatusSignature(result) {
  if (!result?.ok) return null;
  return [
    result.status ?? '',
    result.headSha ?? '',
    result.checks ?? '',
    String(result.unresolvedCount ?? 0),
    result.reviewDecision ?? '',
    result.updatedAt ?? '',
  ].join('|');
}

export class PrFollowWatch {
  constructor(deps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.signatures = new Map();
    this.mergedStateByKey = new Map();
    this.lastTriggered = new Map();
    this.consecutiveDeferrals = new Map();
    this.pending = new Map();
  }

  reset() {
    this.signatures.clear();
    this.mergedStateByKey.clear();
    this.lastTriggered.clear();
    this.consecutiveDeferrals.clear();
    this.pending.clear();
  }

  _recordMergedState(key, result) {
    if (!result?.ok) return;
    if (result.status !== 'merged') {
      this.mergedStateByKey.delete(key);
      return;
    }
    const now = this.now();
    const existing = this.mergedStateByKey.get(key);
    const mergedAt =
      typeof result.mergedAt === 'number' && Number.isFinite(result.mergedAt)
        ? result.mergedAt
        : existing?.mergedAt;
    if (mergedAt === undefined) return;
    this.mergedStateByKey.delete(key);
    this.mergedStateByKey.set(key, {
      mergedAt,
      observedAt: existing?.observedAt ?? now,
    });
    if (this.mergedStateByKey.size > MAX_TRACKED) {
      this.mergedStateByKey.delete(this.mergedStateByKey.keys().next().value);
    }
  }

  _resolveKnownMerge(schedule, explicitMergedAt) {
    const now = this.now();
    if (explicitMergedAt !== undefined && Number.isFinite(explicitMergedAt)) {
      const existing = this.mergedStateByKey.get(schedule.prKey);
      return { mergedAt: explicitMergedAt, observedAt: existing?.observedAt ?? now };
    }
    const tracked = this.mergedStateByKey.get(schedule.prKey);
    if (tracked) return tracked;

    // Zero-network merged cache lookup via PrStatusService.
    const cached = this.deps.prStatusService?.getCachedStatus?.(schedule.prQuery);
    if (cached?.ok && cached.status === 'merged' && typeof cached.mergedAt === 'number' && Number.isFinite(cached.mergedAt)) {
      const record = { mergedAt: cached.mergedAt, observedAt: cached.observedAt ?? now };
      this.mergedStateByKey.set(schedule.prKey, record);
      return record;
    }
    return undefined;
  }

  observe(query, result) {
    const fresh = prStatusSignature(result);
    if (fresh === null) return { changed: false, changeKind: null };
    const key = prStatusKey(query);
    this._recordMergedState(key, result);
    const previous = this.signatures.get(key);
    this.signatures.set(key, fresh);
    if (previous === undefined || previous === fresh) {
      return { changed: false, changeKind: null };
    }
    const prevStatus = previous.split('|')[0];
    const changeKind =
      result.status === 'merged' && prevStatus !== 'merged'
        ? 'merged'
        : result.status === 'open' && prevStatus === 'closed'
          ? 'reopened'
          : 'update';
    return {
      changed: true,
      changeKind,
      ...(result.status === 'merged' && result.mergedAt != null ? { mergedAt: result.mergedAt } : {}),
    };
  }

  async triggerPr(query, info = {}) {
    const key = prStatusKey(query);
    const schedules = (await this.deps.listSchedules()).filter(
      (s) => s.active && !s.expired && s.prKey === key,
    );
    for (const schedule of schedules) {
      await this._evaluateAndDispatch(schedule, info);
    }
  }

  async handleScheduledTick(schedule) {
    if (!schedule.active || schedule.expired) {
      this.consecutiveDeferrals.delete(schedule.id);
      this.pending.delete(schedule.id);
      return { status: 'skipped' };
    }
    return this._evaluateAndDispatch(schedule, { changeKind: 'scheduled-tick' });
  }

  async _evaluateAndDispatch(schedule, info) {
    const now = this.now();
    if (!schedule.active || schedule.expired) {
      this.consecutiveDeferrals.delete(schedule.id);
      this.pending.delete(schedule.id);
      return { status: 'skipped' };
    }

    const explicitMergedAt = info.changeKind === 'merged' ? info.mergedAt : undefined;
    const knownMerge = this._resolveKnownMerge(schedule, explicitMergedAt);
    if (knownMerge) {
      const createdAfterMerge = schedule.createdAt >= knownMerge.mergedAt;
      if (explicitMergedAt !== undefined && createdAfterMerge) {
        return { status: 'skipped' };
      }
      if (!createdAfterMerge && (explicitMergedAt !== undefined || (schedule.recurring && !schedule.manual))) {
        const ranSinceMerge = await this.deps.hasSuccessfulRunSince?.(schedule.id, knownMerge.mergedAt);
        if (ranSinceMerge) {
          this.consecutiveDeferrals.delete(schedule.id);
          this.pending.delete(schedule.id);
          await this.deps.expireSchedule?.(schedule.id, now);
          return { status: 'expired' };
        }
        if (
          explicitMergedAt === undefined &&
          schedule.recurring &&
          !schedule.manual &&
          now - knownMerge.observedAt >= PR_FOLLOW_END_GRACE_MS
        ) {
          this.consecutiveDeferrals.delete(schedule.id);
          this.pending.delete(schedule.id);
          await this.deps.expireSchedule?.(schedule.id, now);
          return { status: 'expired' };
        }
      }
    }

    const targetSessionId = schedule.targetSessionId;
    if (
      targetSessionId &&
      (this.deps.hasQueuedPrompt?.(targetSessionId, schedule.id) ||
        this.deps.isSessionBusy?.(targetSessionId))
    ) {
      const deferCount = (this.consecutiveDeferrals.get(schedule.id) ?? 0) + 1;
      this.consecutiveDeferrals.set(schedule.id, deferCount);
      this.pending.set(schedule.id, {
        schedule,
        info,
        notBefore: now + computeDeferredBackoffMs(deferCount),
        targetSessionId,
        busyDeferred: true,
      });
      return { status: 'deferred', reason: 'busy-short-circuit' };
    }

    const last = this.lastTriggered.get(schedule.id);
    const minDelay = computeDeferredBackoffMs(this.consecutiveDeferrals.get(schedule.id) ?? 0);
    if (last !== undefined && now - last < minDelay) {
      this.pending.set(schedule.id, {
        schedule,
        info,
        notBefore: last + minDelay,
        targetSessionId,
        busyDeferred: false,
      });
      return { status: 'deferred', reason: 'min-retrigger' };
    }

    this.pending.delete(schedule.id);
    this.lastTriggered.set(schedule.id, now);
    const outcome = await this.deps.runSchedule(schedule, info);
    if (outcome?.deferred) {
      const deferCount = (this.consecutiveDeferrals.get(schedule.id) ?? 0) + 1;
      this.consecutiveDeferrals.set(schedule.id, deferCount);
      this.pending.set(schedule.id, {
        schedule,
        info,
        notBefore: this.now() + computeDeferredBackoffMs(deferCount),
        targetSessionId,
        busyDeferred: true,
      });
      return { status: 'deferred', reason: outcome.reason ?? 'runner-deferred' };
    }
    this.consecutiveDeferrals.delete(schedule.id);
    return { status: 'ran' };
  }

  async notifySessionIdle(sessionId) {
    if (!sessionId || this.pending.size === 0) return;
    const now = this.now();
    let matched = false;
    for (const [id, entry] of this.pending.entries()) {
      if (entry.targetSessionId !== sessionId) continue;
      matched = true;
      this.consecutiveDeferrals.delete(id);
      if (entry.busyDeferred) {
        this.lastTriggered.delete(id);
      }
      entry.notBefore = now;
    }
    if (matched) {
      await this.tick(now);
    }
  }

  async tick(now = this.now()) {
    const due = [];
    for (const [id, entry] of this.pending.entries()) {
      if (entry.notBefore <= now) {
        due.push([id, entry]);
      }
    }
    if (due.length === 0) return;
    const schedules = await this.deps.listSchedules();
    const byId = new Map(schedules.map((s) => [s.id, s]));
    for (const [id, entry] of due) {
      if (!this.pending.has(id)) continue;
      const latest = byId.get(id);
      if (!latest || !latest.active || latest.expired) {
        this.pending.delete(id);
        this.consecutiveDeferrals.delete(id);
        continue;
      }
      this.pending.delete(id);
      await this._evaluateAndDispatch(latest, entry.info);
    }
  }
}
