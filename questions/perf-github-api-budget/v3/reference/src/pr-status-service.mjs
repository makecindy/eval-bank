import { classifyQuotaPressure } from './shared-rate-limit.mjs';

export const DEFAULT_OPEN_TTL_MS = 60_000;
export const DEFAULT_MERGED_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_CLOSED_TTL_MS = 30 * 60_000;
export const DEFAULT_MAX_CACHE_ENTRIES = 500;
export const PR_GRAPHQL_BATCH_MAX = 8;

export function prStatusKey(q) {
  return `${q.owner.toLowerCase()}/${q.repo.toLowerCase()}#${q.prNumber}`;
}

function mapRemoteStatus(remote) {
  if (remote.merged || remote.state === 'merged' || remote.state === 'MERGED') return 'merged';
  if (remote.state === 'closed' || remote.state === 'CLOSED') return 'closed';
  return 'open';
}

function readHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v == null ? null : String(v);
  }
  return null;
}

function bucketFromHeaders(headers, fallback) {
  const res = readHeader(headers, 'x-ratelimit-resource')?.trim().toLowerCase();
  if (res === 'graphql') return 'graphql';
  if (res === 'core' || res === 'rest') return 'rest';
  return fallback;
}

export class PrStatusService {
  constructor(deps) {
    this.deps = deps;
    this.gateway = deps.gateway;
    this.rateLimitStore = deps.rateLimitStore ?? null;
    this.now = deps.now ?? Date.now;
    this.openTtlMs = deps.openTtlMs ?? DEFAULT_OPEN_TTL_MS;
    this.mergedTtlMs = Math.max(this.openTtlMs, deps.mergedTtlMs ?? DEFAULT_MERGED_TTL_MS);
    this.closedTtlMs = Math.max(this.openTtlMs, deps.closedTtlMs ?? DEFAULT_CLOSED_TTL_MS);
    this.maxCacheEntries = Math.max(1, Math.floor(deps.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES));
    this.cache = new Map();
    this.etagCache = new Map();
    this.scope = null;
    this.generation = 0;
  }

  getCacheSize() {
    return this.cache.size;
  }

  _touchCache(key, entry) {
    this.cache.delete(key);
    this.cache.set(key, entry);
  }

  _putCache(key, entry) {
    this.cache.delete(key);
    while (this.cache.size >= this.maxCacheEntries) {
      this.cache.delete(this.cache.keys().next().value);
    }
    this.cache.set(key, entry);
  }

  _baseTtlForResult(result) {
    if (!result.ok) return this.openTtlMs;
    if (result.status === 'merged') return this.mergedTtlMs;
    if (result.status === 'closed') return this.closedTtlMs;
    return this.openTtlMs;
  }

  getCachedStatus(q) {
    const key = prStatusKey(q);
    const entry = this.cache.get(key);
    if (entry) this._touchCache(key, entry);
    return entry?.result;
  }

  invalidate(nextScope = this.scope) {
    this.generation += 1;
    this.scope = nextScope;
    this.cache.clear();
    this.etagCache.clear();
    this.rateLimitStore?.clearOnAccountSwitch(this.now());
  }

  _recordQuotaHeaders(fallbackBucket, headers, isRateLimitErr = false, retryAfterMs = undefined) {
    if (!this.rateLimitStore) return;
    const now = this.now();
    const bucket = bucketFromHeaders(headers, fallbackBucket);
    const rawRemaining = readHeader(headers, 'x-ratelimit-remaining');
    const rawLimit = readHeader(headers, 'x-ratelimit-limit');
    const rawReset = readHeader(headers, 'x-ratelimit-reset');
    const remaining = rawRemaining !== null ? Number(rawRemaining.trim()) : NaN;
    const limit = rawLimit !== null ? Number(rawLimit.trim()) : NaN;
    const resetSec = rawReset !== null ? Number(rawReset.trim()) : NaN;

    const hasQuota =
      Number.isFinite(remaining) &&
      remaining >= 0 &&
      Number.isFinite(limit) &&
      limit > 0 &&
      Number.isFinite(resetSec) &&
      resetSec > 0;

    const resetAt = hasQuota ? Math.floor(resetSec) * 1000 : undefined;
    const prevLevel = this.rateLimitStore.getPressure(bucket, now).level;
    const nextLevel = hasQuota ? classifyQuotaPressure(Math.floor(remaining), Math.floor(limit)) : prevLevel;
    const pressureChanged = nextLevel !== prevLevel;

    if (isRateLimitErr) {
      const until = Math.max(resetAt ?? 0, retryAfterMs ? now + retryAfterMs : 0) || now + 60_000;
      void this.rateLimitStore.record({
        bucket,
        until,
        ...(hasQuota
          ? { remaining: Math.floor(remaining), limit: Math.floor(limit), resetAt }
          : { remaining: 0, resetAt: until }),
        immediate: true,
        now,
      });
      return;
    }

    if (hasQuota) {
      const exhausted = Math.floor(remaining) === 0;
      void this.rateLimitStore.record({
        bucket,
        remaining: Math.floor(remaining),
        limit: Math.floor(limit),
        resetAt,
        ...(exhausted && resetAt && resetAt > now ? { until: resetAt } : {}),
        immediate: pressureChanged || exhausted,
        now,
      });
    }
  }

  _buildOkResult(q, remote) {
    const status = mapRemoteStatus(remote);
    const mergedAt =
      remote.merged_at !== undefined && remote.merged_at !== null
        ? typeof remote.merged_at === 'number'
          ? remote.merged_at
          : Date.parse(remote.merged_at)
        : null;
    return {
      ok: true,
      owner: q.owner,
      repo: q.repo,
      prNumber: q.prNumber,
      status,
      headSha: remote.head_sha ?? '',
      title: remote.title ?? '',
      checks: remote.checks ?? 'pending',
      unresolvedCount: remote.unresolved_count ?? 0,
      reviewDecision: remote.review_decision ?? null,
      updatedAt: remote.updated_at ?? '',
      mergedAt: Number.isFinite(mergedAt) ? mergedAt : null,
      observedAt: this.now(),
    };
  }

  _commitCachedResult(key, q, result) {
    const fetchedAt = this.now();
    const ttl = this._baseTtlForResult(result);
    this._putCache(key, {
      result,
      fetchedAt,
      expiresAt: fetchedAt + ttl,
    });
    try {
      this.deps.onObserved?.(q, result);
    } catch {
      // Observers are best-effort.
    }
  }

  async _checkScope() {
    if (!this.deps.scope) return;
    const nextScope = await this.deps.scope();
    if (this.scope === null) {
      this.scope = nextScope;
      return;
    }
    if (nextScope !== this.scope) {
      this.invalidate(nextScope);
    }
  }

  async _fetchViaRestEtag(q) {
    const key = prStatusKey(q);
    const cachedEtag = this.etagCache.get(key);
    try {
      const rest = await this.gateway.restGetPr(
        q,
        cachedEtag?.etag ? { etag: cachedEtag.etag } : {},
      );
      if (rest?.headers && rest.status !== 304) {
        this._recordQuotaHeaders('rest', rest.headers, false);
      }
      if (rest?.status === 304 || rest?.notModified) {
        const priorResult = this.cache.get(key)?.result ?? cachedEtag?.result;
        if (priorResult && priorResult.ok) {
          return { ...priorResult, observedAt: this.now() };
        }
        // Fallback if ETag existed without cached payload: refetch unconditionally.
        const fresh = await this.gateway.restGetPr(q, {});
        if (fresh?.headers) this._recordQuotaHeaders('rest', fresh.headers, false);
        if (!fresh?.remote) {
          return { ok: false, owner: q.owner, repo: q.repo, prNumber: q.prNumber, reason: 'not-found' };
        }
        const built = this._buildOkResult(q, fresh.remote);
        if (fresh.etag) this.etagCache.set(key, { etag: fresh.etag, result: built });
        return built;
      }
      if (!rest?.remote) {
        return { ok: false, owner: q.owner, repo: q.repo, prNumber: q.prNumber, reason: 'not-found' };
      }
      const built = this._buildOkResult(q, rest.remote);
      if (rest.etag) {
        if (this.etagCache.size >= this.maxCacheEntries && !this.etagCache.has(key)) {
          this.etagCache.delete(this.etagCache.keys().next().value);
        }
        this.etagCache.set(key, { etag: rest.etag, result: built });
      }
      return built;
    } catch (err) {
      const status = err?.status;
      if (status === 401) {
        return {
          ok: false,
          owner: q.owner,
          repo: q.repo,
          prNumber: q.prNumber,
          reason: 'gh-not-logged-in',
          _shortCircuit401: true,
        };
      }
      if (status === 404) {
        return { ok: false, owner: q.owner, repo: q.repo, prNumber: q.prNumber, reason: 'not-found' };
      }
      if (status === 429 || err?.code === 'GITHUB_RATE_LIMITED') {
        this._recordQuotaHeaders('rest', err?.headers, true, err?.retryAfterMs);
        return { ok: false, owner: q.owner, repo: q.repo, prNumber: q.prNumber, reason: 'rate-limited' };
      }
      return { ok: false, owner: q.owner, repo: q.repo, prNumber: q.prNumber, reason: 'fetch-failed' };
    }
  }

  async _fetchSingle(q) {
    if (this.rateLimitStore?.shouldPreferRest(this.now())) {
      return this._fetchViaRestEtag(q);
    }
    try {
      const res = await this.gateway.graphqlSingle(q);
      if (res?.headers) this._recordQuotaHeaders('graphql', res.headers, false);
      if (!res?.remote) {
        return { ok: false, owner: q.owner, repo: q.repo, prNumber: q.prNumber, reason: 'not-found' };
      }
      return this._buildOkResult(q, res.remote);
    } catch (err) {
      const status = err?.status;
      if (status === 401) {
        return {
          ok: false,
          owner: q.owner,
          repo: q.repo,
          prNumber: q.prNumber,
          reason: 'gh-not-logged-in',
          _shortCircuit401: true,
        };
      }
      if (status === 404) {
        return { ok: false, owner: q.owner, repo: q.repo, prNumber: q.prNumber, reason: 'not-found' };
      }
      if (status === 429 || err?.code === 'GITHUB_RATE_LIMITED') {
        this._recordQuotaHeaders('graphql', err?.headers, true, err?.retryAfterMs);
      }
      return this._fetchViaRestEtag(q);
    }
  }

  async _fetchRepoChunk(chunk) {
    const out = new Map();
    if (this.rateLimitStore?.shouldPreferRest(this.now()) || chunk.length === 1 || !this.gateway.graphqlBatch) {
      for (const { key, q } of chunk) {
        const res =
          this.rateLimitStore?.shouldPreferRest(this.now())
            ? await this._fetchViaRestEtag(q)
            : await this._fetchSingle(q);
        out.set(key, res);
        if (res._shortCircuit401) return { results: out, aborted401: true };
      }
      return { results: out, aborted401: false };
    }

    const { owner, repo } = chunk[0].q;
    const prNumbers = chunk.map((c) => c.q.prNumber);
    try {
      const batchRes = await this.gateway.graphqlBatch({ owner, repo, prNumbers });
      if (batchRes?.headers) this._recordQuotaHeaders('graphql', batchRes.headers, false);
      const items = batchRes?.items ?? {};
      const fallback = [];

      for (const entry of chunk) {
        const item = items[entry.q.prNumber];
        if (item?.ok && item.remote) {
          out.set(entry.key, this._buildOkResult(entry.q, item.remote));
        } else if (item && item.notFound) {
          out.set(entry.key, {
            ok: false,
            owner: entry.q.owner,
            repo: entry.q.repo,
            prNumber: entry.q.prNumber,
            reason: 'not-found',
          });
        } else {
          if (item?.error?.status === 401) {
            out.set(entry.key, {
              ok: false,
              owner: entry.q.owner,
              repo: entry.q.repo,
              prNumber: entry.q.prNumber,
              reason: 'gh-not-logged-in',
              _shortCircuit401: true,
            });
            return { results: out, aborted401: true };
          }
          fallback.push(entry);
        }
      }

      for (const entry of fallback) {
        const res = await this._fetchViaRestEtag(entry.q);
        out.set(entry.key, res);
        if (res._shortCircuit401) return { results: out, aborted401: true };
      }
      return { results: out, aborted401: false };
    } catch (err) {
      if (err?.status === 401) {
        for (const entry of chunk) {
          out.set(entry.key, {
            ok: false,
            owner: entry.q.owner,
            repo: entry.q.repo,
            prNumber: entry.q.prNumber,
            reason: 'gh-not-logged-in',
            _shortCircuit401: true,
          });
        }
        return { results: out, aborted401: true };
      }
      if (err?.status === 429 || err?.code === 'GITHUB_RATE_LIMITED') {
        this._recordQuotaHeaders('graphql', err?.headers, true, err?.retryAfterMs);
      }
      for (const entry of chunk) {
        const res = await this._fetchViaRestEtag(entry.q);
        out.set(entry.key, res);
        if (res._shortCircuit401) return { results: out, aborted401: true };
      }
      return { results: out, aborted401: false };
    }
  }

  async getStatuses(queries, opts = {}) {
    await this._checkScope();
    const generation = this.generation;
    const refresh = opts.refresh === true;
    const now = this.now();

    const results = new Array(queries.length);
    const missOrder = [];
    const missMap = new Map();

    for (let i = 0; i < queries.length; i += 1) {
      const q = queries[i];
      const key = prStatusKey(q);
      const cached = this.cache.get(key);
      if (!refresh && cached && cached.expiresAt > now) {
        this._touchCache(key, cached);
        results[i] = cached.result;
        continue;
      }
      if (!missMap.has(key)) {
        const item = { key, q, indices: [i] };
        missMap.set(key, item);
        missOrder.push(item);
      } else {
        missMap.get(key).indices.push(i);
      }
    }

    if (missOrder.length === 0) return results;

    if (this.rateLimitStore && !this.rateLimitStore.isCacheFresh(this.now())) {
      await this.rateLimitStore.refresh(this.now());
      if (generation !== this.generation) {
        for (const miss of missOrder) {
          const errRes = { ok: false, owner: miss.q.owner, repo: miss.q.repo, prNumber: miss.q.prNumber, reason: 'gh-not-logged-in' };
          for (const idx of miss.indices) results[idx] = errRes;
        }
        return results;
      }
    }

    // Split cache misses:
    // - Previously observed PRs (already in cache or etagCache) use REST conditional GET (ETag / 304 = 0 billable pts).
    // - Brand-new unseen PRs use GraphQL batch discovery (up to 8 PRs per 1 pt) to triage open vs terminal cheaply.
    const restEtagMisses = [];
    const batchMisses = [];
    for (const miss of missOrder) {
      const prior = this.cache.get(miss.key);
      const hasEtag = this.etagCache.has(miss.key);
      if (hasEtag || (prior && prior.result?.ok && (prior.result.status === 'open' || refresh))) {
        restEtagMisses.push(miss);
      } else {
        batchMisses.push(miss);
      }
    }

    const fetchedByKey = new Map();
    let aborted401 = false;

    for (const miss of restEtagMisses) {
      if (aborted401) {
        fetchedByKey.set(miss.key, {
          ok: false,
          owner: miss.q.owner,
          repo: miss.q.repo,
          prNumber: miss.q.prNumber,
          reason: 'gh-not-logged-in',
        });
        continue;
      }
      const res = await this._fetchViaRestEtag(miss.q);
      if (res._shortCircuit401) aborted401 = true;
      const { _shortCircuit401: _, ...clean } = res;
      fetchedByKey.set(miss.key, clean);
      if (generation === this.generation && (clean.ok || clean.reason === 'not-found')) {
        this._commitCachedResult(miss.key, miss.q, clean);
      }
    }

    // Group brand-new misses by repository (case-insensitive) into chunks of at most PR_GRAPHQL_BATCH_MAX (8).
    const repoGroups = new Map();
    for (const miss of batchMisses) {
      const repoKey = `${miss.q.owner.toLowerCase()}/${miss.q.repo.toLowerCase()}`;
      let list = repoGroups.get(repoKey);
      if (!list) {
        list = [];
        repoGroups.set(repoKey, list);
      }
      list.push(miss);
    }

    const chunks = [];
    for (const group of repoGroups.values()) {
      for (let offset = 0; offset < group.length; offset += PR_GRAPHQL_BATCH_MAX) {
        chunks.push(group.slice(offset, offset + PR_GRAPHQL_BATCH_MAX));
      }
    }

    for (const chunk of chunks) {
      if (aborted401) {
        for (const miss of chunk) {
          fetchedByKey.set(miss.key, {
            ok: false,
            owner: miss.q.owner,
            repo: miss.q.repo,
            prNumber: miss.q.prNumber,
            reason: 'gh-not-logged-in',
          });
        }
        continue;
      }

      const { results: chunkRes, aborted401: hit401 } = await this._fetchRepoChunk(chunk);
      if (hit401) aborted401 = true;
      for (const miss of chunk) {
        const res = chunkRes.get(miss.key) ?? {
          ok: false,
          owner: miss.q.owner,
          repo: miss.q.repo,
          prNumber: miss.q.prNumber,
          reason: aborted401 ? 'gh-not-logged-in' : 'fetch-failed',
        };
        const { _shortCircuit401: _, ...clean } = res;
        fetchedByKey.set(miss.key, clean);
        if (generation === this.generation && (clean.ok || clean.reason === 'not-found')) {
          this._commitCachedResult(miss.key, miss.q, clean);
        }
      }
    }

    for (const miss of missOrder) {
      const finalRes =
        generation !== this.generation
          ? { ok: false, owner: miss.q.owner, repo: miss.q.repo, prNumber: miss.q.prNumber, reason: 'gh-not-logged-in' }
          : fetchedByKey.get(miss.key);
      for (const idx of miss.indices) {
        results[idx] = finalRes;
      }
    }

    return results;
  }
}
