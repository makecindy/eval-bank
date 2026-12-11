import { prStatusKey } from './pr-status-service.mjs';

export const MIN_RETRIGGER_MS = 60_000;
export const MAX_DEFER_BACKOFF_MS = 15 * 60_000;
export const PR_FOLLOW_END_GRACE_MS = 2 * 60 * 60_000;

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
    this.pending = new Map();
  }

  reset() {
    this.signatures.clear();
    this.pending.clear();
  }

  observe(query, result) {
    const fresh = prStatusSignature(result);
    if (fresh === null) return { changed: false, changeKind: null };
    const key = prStatusKey(query);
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
      await this._dispatchSchedule(schedule, info);
    }
  }

  async handleScheduledTick(schedule) {
    if (!schedule.active || schedule.expired) return { status: 'skipped' };
    // Baseline: no zero-network merged expiry, no busy/queued short-circuit before running preRunHook.
    return this._dispatchSchedule(schedule, { changeKind: 'scheduled-tick' });
  }

  async _dispatchSchedule(schedule, info) {
    const now = this.now();
    this.pending.delete(schedule.id);
    const outcome = await this.deps.runSchedule(schedule, info);
    if (outcome?.deferred) {
      // Baseline: flat 1-minute retry loop with no exponential backoff.
      this.pending.set(schedule.id, {
        schedule,
        info,
        notBefore: now + MIN_RETRIGGER_MS,
      });
      return { status: 'deferred' };
    }
    return { status: 'ran' };
  }

  async notifySessionIdle(_sessionId) {
    // Baseline: does not wake deferred schedules early on session idle.
  }

  async tick(now = this.now()) {
    const due = [];
    for (const [id, entry] of this.pending.entries()) {
      if (entry.notBefore <= now) {
        due.push([id, entry]);
      }
    }
    for (const [id, entry] of due) {
      if (!this.pending.has(id)) continue;
      const latest = (await this.deps.listSchedules()).find((s) => s.id === id);
      if (!latest || !latest.active || latest.expired) {
        this.pending.delete(id);
        continue;
      }
      await this._dispatchSchedule(latest, entry.info);
    }
  }
}
