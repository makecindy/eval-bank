export const DEFAULT_OPEN_TTL_MS = 60_000;
export const DEFAULT_MERGED_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_CLOSED_TTL_MS = 30 * 60_000;
export const DEFAULT_MAX_CACHE_ENTRIES = 200;
export const PR_GRAPHQL_BATCH_MAX = 8;

export function prStatusKey(q) {
  return `${q.owner.toLowerCase()}/${q.repo.toLowerCase()}#${q.prNumber}`;
}

function mapRemoteStatus(remote) {
  if (remote.merged || remote.state === 'merged' || remote.state === 'MERGED') return 'merged';
  if (remote.state === 'closed' || remote.state === 'CLOSED') return 'closed';
  return 'open';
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
    this.scope = null;
    this.generation = 0;
  }

  getCacheSize() {
    return this.cache.size;
  }

  getCachedStatus(q) {
    return this.cache.get(prStatusKey(q))?.result;
  }

  invalidate(nextScope = this.scope) {
    this.generation += 1;
    this.scope = nextScope;
    this.cache.clear();
    this.rateLimitStore?.clearOnAccountSwitch(this.now());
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
    // Incomplete control: adds merged 24h TTL caching ONLY (no closed TTL, no GraphQL batching, no REST ETag fallback).
    const ttl = result.ok && result.status === 'merged' ? this.mergedTtlMs : this.openTtlMs;
    if (this.cache.size >= this.maxCacheEntries && !this.cache.has(key)) {
      this.cache.delete(this.cache.keys().next().value);
    }
    this.cache.set(key, {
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

  async _fetchOne(q) {
    try {
      const res = await this.gateway.graphqlSingle(q);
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
      try {
        const rest = await this.gateway.restGetPr(q, {});
        if (!rest?.remote) {
          return { ok: false, owner: q.owner, repo: q.repo, prNumber: q.prNumber, reason: 'not-found' };
        }
        return this._buildOkResult(q, rest.remote);
      } catch (restErr) {
        if (restErr?.status === 401) {
          return {
            ok: false,
            owner: q.owner,
            repo: q.repo,
            prNumber: q.prNumber,
            reason: 'gh-not-logged-in',
            _shortCircuit401: true,
          };
        }
        if (restErr?.status === 404) {
          return { ok: false, owner: q.owner, repo: q.repo, prNumber: q.prNumber, reason: 'not-found' };
        }
        if (restErr?.status === 429 || restErr?.code === 'GITHUB_RATE_LIMITED') {
          return { ok: false, owner: q.owner, repo: q.repo, prNumber: q.prNumber, reason: 'rate-limited' };
        }
        return { ok: false, owner: q.owner, repo: q.repo, prNumber: q.prNumber, reason: 'fetch-failed' };
      }
    }
  }

  async getStatuses(queries, opts = {}) {
    await this._checkScope();
    const generation = this.generation;
    const refresh = opts.refresh === true;
    const results = new Array(queries.length);
    let aborted401 = false;

    for (let i = 0; i < queries.length; i += 1) {
      const q = queries[i];
      const key = prStatusKey(q);
      if (aborted401) {
        results[i] = { ok: false, owner: q.owner, repo: q.repo, prNumber: q.prNumber, reason: 'gh-not-logged-in' };
        continue;
      }
      const now = this.now();
      const cached = this.cache.get(key);
      if (!refresh && cached && cached.expiresAt > now) {
        results[i] = cached.result;
        continue;
      }
      const fetched = await this._fetchOne(q);
      if (generation !== this.generation) {
        results[i] = { ok: false, owner: q.owner, repo: q.repo, prNumber: q.prNumber, reason: 'gh-not-logged-in' };
        continue;
      }
      if (fetched._shortCircuit401) {
        aborted401 = true;
        const { _shortCircuit401: _, ...clean } = fetched;
        results[i] = clean;
        continue;
      }
      if (fetched.ok || fetched.reason === 'not-found') {
        this._commitCachedResult(key, q, fetched);
      }
      results[i] = fetched;
    }

    return results;
  }
}
