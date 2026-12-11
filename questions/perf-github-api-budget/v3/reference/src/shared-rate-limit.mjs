import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const MAX_SHARED_RATE_LIMIT_MS = 2 * 60 * 60_000;
export const DEFAULT_SHARED_READ_CACHE_MS = 5_000;
export const DEFAULT_SHARED_WRITE_THROTTLE_MS = 30_000;
const SIGNIFICANT_DROP_MIN_INTERVAL_MS = 5_000;
const SAME_WINDOW_TOLERANCE_MS = 60_000;
const RATE_LIMIT_FILENAME = '.rate-limit.json';

export function classifyQuotaPressure(remaining, limit) {
  if (remaining === 0) return 'exhausted';
  if (remaining <= Math.max(50, Math.floor(limit * 0.05))) return 'critical';
  if (remaining <= Math.max(200, Math.floor(limit * 0.2))) return 'low';
  return 'normal';
}

function resolveRateLimitFilePath(configuredDir) {
  if (configuredDir === null || configuredDir === undefined) return null;
  if (typeof configuredDir === 'string') {
    const trimmed = configuredDir.trim();
    return trimmed ? path.join(trimmed, RATE_LIMIT_FILENAME) : null;
  }
  return null;
}

function clampTimestampMs(value, now) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(Math.floor(num), now + MAX_SHARED_RATE_LIMIT_MS);
}

function parseNonNegativeInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return undefined;
  return Math.floor(num);
}

function parsePositiveInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  return Math.floor(num);
}

function parseBucketState(raw, now) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const until = clampTimestampMs(raw.until, now);
  const remaining = parseNonNegativeInt(raw.remaining);
  const limit = parsePositiveInt(raw.limit);
  const resetAt = clampTimestampMs(raw.resetAt, now) || undefined;
  const updatedAt = parseNonNegativeInt(raw.updatedAt) ?? 0;
  if (until === 0 && remaining === undefined && limit === undefined && resetAt === undefined) {
    return undefined;
  }
  return {
    until,
    ...(remaining !== undefined ? { remaining } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
    updatedAt,
  };
}

export function parseSharedRateLimitPayload(raw, now) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const topUntil = clampTimestampMs(raw.until, now);
  const topBucket = raw.bucket === 'graphql' || raw.bucket === 'rest' ? raw.bucket : undefined;
  const updatedAt = parseNonNegativeInt(raw.updatedAt) ?? parseNonNegativeInt(raw.reportedAt) ?? 0;
  const reportedAt = parseNonNegativeInt(raw.reportedAt);

  const buckets = {};
  if (raw.buckets && typeof raw.buckets === 'object' && !Array.isArray(raw.buckets)) {
    const gql = parseBucketState(raw.buckets.graphql, now);
    const rest = parseBucketState(raw.buckets.rest, now);
    if (gql) buckets.graphql = gql;
    if (rest) buckets.rest = rest;
  }

  if (topUntil > now) {
    const targetBucket = topBucket ?? 'graphql';
    const existing = buckets[targetBucket];
    if (!existing || topUntil > existing.until) {
      buckets[targetBucket] = {
        ...existing,
        until: topUntil,
        updatedAt: Math.max(existing?.updatedAt ?? 0, updatedAt),
      };
    }
  }

  if (topUntil === 0 && !buckets.graphql && !buckets.rest) return null;

  return {
    until: topUntil,
    ...(topBucket ? { bucket: topBucket } : {}),
    ...(reportedAt !== undefined ? { reportedAt } : {}),
    updatedAt,
    buckets,
  };
}

async function readRateLimitFile(filePath, now) {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    return parseSharedRateLimitPayload(JSON.parse(text), now);
  } catch {
    return null;
  }
}

async function writeRateLimitFileAtomic(filePath, payload) {
  const dir = path.dirname(filePath);
  const tmpFile = path.join(
    dir,
    `${RATE_LIMIT_FILENAME}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    const content = `${JSON.stringify(payload, null, 2)}\n`;
    await fs.writeFile(tmpFile, content, { encoding: 'utf8', mode: 0o600 });
    await fs.chmod(tmpFile, 0o600).catch(() => undefined);
    await fs.rename(tmpFile, filePath);
  } catch {
    await fs.unlink(tmpFile).catch(() => undefined);
  }
}

function mergeBucketState(existing, obs) {
  const now = obs.now;
  const obsUntil = obs.until !== undefined ? clampTimestampMs(obs.until, now) : undefined;
  const obsResetAt = obs.resetAt !== undefined ? clampTimestampMs(obs.resetAt, now) : undefined;
  const existingResetAt = existing?.resetAt ?? 0;
  const windowAdvanced =
    obsResetAt !== undefined &&
    obsResetAt > 0 &&
    existingResetAt > 0 &&
    obsResetAt > existingResetAt + SAME_WINDOW_TOLERANCE_MS;
  if (!windowAdvanced && existing && existing.updatedAt > now) {
    return existing;
  }
  const existingActiveUntil = !windowAdvanced && existing && existing.until > now ? existing.until : 0;

  let nextUntil = existingActiveUntil;
  if (obsUntil !== undefined && obsUntil > now) {
    nextUntil = Math.max(existingActiveUntil, obsUntil);
  } else if (windowAdvanced) {
    nextUntil = obsUntil && obsUntil > now ? obsUntil : 0;
  } else if (obs.remaining !== undefined && obs.remaining > 0 && existingActiveUntil <= now) {
    nextUntil = 0;
  }

  const remaining =
    obs.remaining !== undefined
      ? Math.max(0, Math.floor(obs.remaining))
      : !windowAdvanced
        ? existing?.remaining
        : undefined;
  const limit =
    obs.limit !== undefined && obs.limit > 0
      ? Math.floor(obs.limit)
      : !windowAdvanced
        ? existing?.limit
        : undefined;
  const resetAt =
    obsResetAt && obsResetAt > 0
      ? obsResetAt
      : !windowAdvanced && existingResetAt > now
        ? existingResetAt
        : undefined;

  return {
    until: nextUntil,
    ...(remaining !== undefined ? { remaining } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
    updatedAt: now,
  };
}

function buildSnapshot(existing, obs, ignoreBefore) {
  const otherBucket = obs.bucket === 'graphql' ? 'rest' : 'graphql';
  const mergedBuckets = {};
  const existingOther = existing?.buckets?.[otherBucket];
  if (existingOther && existingOther.updatedAt >= ignoreBefore) {
    mergedBuckets[otherBucket] = existingOther;
  }
  const previousBucket = existing?.buckets?.[obs.bucket];
  mergedBuckets[obs.bucket] = mergeBucketState(
    previousBucket && previousBucket.updatedAt >= ignoreBefore ? previousBucket : undefined,
    obs,
  );

  const graphqlUntil = mergedBuckets.graphql?.until ?? 0;
  const topUntil = graphqlUntil > obs.now ? graphqlUntil : 0;
  return {
    until: topUntil,
    ...(topUntil > 0
      ? {
          bucket: 'graphql',
          reportedAt:
            existing?.buckets?.graphql?.until === topUntil
              ? existing?.reportedAt ?? obs.now
              : obs.now,
          reportedBy: 'cindy-desktop',
          summary: 'GitHub GraphQL API rate limit reached',
        }
      : {}),
    updatedAt: obs.now,
    buckets: mergedBuckets,
  };
}

export class SharedRateLimitStore {
  constructor(options = {}) {
    this.stateDir = options.stateDir ?? null;
    this.readCacheMs = Math.max(0, options.readCacheMs ?? DEFAULT_SHARED_READ_CACHE_MS);
    this.writeThrottleMs = Math.max(0, options.writeThrottleMs ?? DEFAULT_SHARED_WRITE_THROTTLE_MS);
    this.cachedSnapshot = null;
    this.lastReadAt = -Infinity;
    this.inFlightRead = null;
    this.writeQueue = Promise.resolve();
    this.ignoreBefore = 0;
    this.generation = 0;
    this.lastWritten = new Map();
  }

  isCacheFresh(now) {
    return now - this.lastReadAt < this.readCacheMs;
  }

  readCached(now) {
    const filePath = resolveRateLimitFilePath(this.stateDir);
    if (!filePath) return this.cachedSnapshot;
    if (now - this.lastReadAt >= this.readCacheMs && !this.inFlightRead) {
      void this.refresh(now).catch(() => undefined);
    }
    return this.cachedSnapshot;
  }

  async refresh(now, force = false) {
    const filePath = resolveRateLimitFilePath(this.stateDir);
    if (!filePath) return this.cachedSnapshot;
    if (!force && now - this.lastReadAt < this.readCacheMs) {
      return this.cachedSnapshot;
    }
    if (this.inFlightRead) return this.inFlightRead;
    const readGeneration = this.generation;
    const op = readRateLimitFile(filePath, now)
      .then((snap) => {
        if (readGeneration !== this.generation) return null;
        this.cachedSnapshot = snap;
        this.lastReadAt = now;
        return snap;
      })
      .finally(() => {
        if (this.inFlightRead === op) this.inFlightRead = null;
      });
    this.inFlightRead = op;
    return op;
  }

  _shouldWrite(obs) {
    if (obs.immediate) return true;
    const prev = this.lastWritten.get(obs.bucket);
    if (!prev) return true;
    const elapsed = obs.now - prev.at;
    const windowChanged =
      obs.resetAt !== undefined &&
      prev.resetAt !== undefined &&
      Math.abs(obs.resetAt - prev.resetAt) > SAME_WINDOW_TOLERANCE_MS;
    if (windowChanged) return true;
    if (
      obs.remaining !== undefined &&
      prev.remaining !== undefined &&
      elapsed >= SIGNIFICANT_DROP_MIN_INTERVAL_MS
    ) {
      const dropThreshold = Math.max(100, Math.floor((obs.limit ?? 5000) * 0.05));
      if (prev.remaining - obs.remaining >= dropThreshold) return true;
    }
    if (elapsed >= this.writeThrottleMs && (obs.remaining !== prev.remaining || obs.resetAt !== prev.resetAt)) {
      return true;
    }
    return false;
  }

  record(obs) {
    const nextInMemory = buildSnapshot(this.cachedSnapshot, obs, this.ignoreBefore);
    this.cachedSnapshot = nextInMemory;
    this.lastReadAt = obs.now;

    const filePath = resolveRateLimitFilePath(this.stateDir);
    if (!filePath || !this._shouldWrite(obs)) return Promise.resolve();

    this.lastWritten.set(obs.bucket, {
      at: obs.now,
      remaining: obs.remaining,
      resetAt: obs.resetAt,
      until: obs.until ?? 0,
    });

    const writeGeneration = this.generation;
    const ignoreBefore = this.ignoreBefore;
    const run = async () => {
      if (writeGeneration !== this.generation) return;
      const dir = path.dirname(filePath);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await fs.chmod(dir, 0o700).catch(() => undefined);
      const existing = await readRateLimitFile(filePath, obs.now);
      if (writeGeneration !== this.generation) return;
      const snapshot = buildSnapshot(existing, obs, ignoreBefore);
      await writeRateLimitFileAtomic(filePath, snapshot);
      if (writeGeneration !== this.generation) return;
      if (obs.now >= this.lastReadAt) {
        this.cachedSnapshot = snapshot;
        this.lastReadAt = obs.now;
      }
    };

    this.writeQueue = this.writeQueue.then(run).catch(() => undefined);
    return this.writeQueue;
  }

  flush() {
    return this.writeQueue;
  }

  getBucket(bucket, now) {
    const snap = this.readCached(now);
    const entry = snap?.buckets?.[bucket];
    if (!entry) return undefined;
    if (this.ignoreBefore > 0 && entry.updatedAt < this.ignoreBefore) return undefined;
    return entry;
  }

  isRateLimited(bucket, now) {
    const entry = this.getBucket(bucket, now);
    return Boolean(entry && entry.until > now);
  }

  getPressure(bucket, now) {
    const entry = this.getBucket(bucket, now);
    if (this.isRateLimited(bucket, now)) {
      return {
        level: 'exhausted',
        ...(entry?.remaining !== undefined ? { remaining: entry.remaining } : {}),
        ...(entry?.limit !== undefined ? { limit: entry.limit } : {}),
        ...(entry?.resetAt !== undefined ? { resetAt: entry.resetAt } : entry?.until ? { resetAt: entry.until } : {}),
      };
    }
    if (
      !entry ||
      entry.remaining === undefined ||
      entry.limit === undefined ||
      (entry.resetAt !== undefined && entry.resetAt <= now)
    ) {
      return { level: 'normal' };
    }
    return {
      level: classifyQuotaPressure(entry.remaining, entry.limit),
      remaining: entry.remaining,
      limit: entry.limit,
      ...(entry.resetAt !== undefined ? { resetAt: entry.resetAt } : {}),
    };
  }

  /** Proactively switch to REST ETag when GraphQL is critical/exhausted and REST remains available. */
  shouldPreferRest(now) {
    const gql = this.getPressure('graphql', now);
    if (gql.level !== 'critical' && gql.level !== 'exhausted') return false;
    const rest = this.getPressure('rest', now);
    return rest.level !== 'exhausted';
  }

  clearMemoryCache(invalidatedAt) {
    this.ignoreBefore = invalidatedAt;
    this.generation += 1;
    this.inFlightRead = null;
    this.cachedSnapshot = null;
    this.lastReadAt = -Infinity;
    this.lastWritten.clear();
  }

  clearOnAccountSwitch(invalidatedAt) {
    this.clearMemoryCache(invalidatedAt);
  }
}

export function createSharedRateLimitStore(options = {}) {
  return new SharedRateLimitStore(options);
}
