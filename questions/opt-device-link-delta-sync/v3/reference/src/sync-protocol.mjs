import crypto from 'node:crypto';
import zlib from 'node:zlib';

export const PROTOCOL_MAX_ROUNDS = 4;
export const DEFAULT_MAX_BASE_SNAPSHOTS_PER_KEY = 8;
export const DEFAULT_MAX_CACHE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_PERSISTENT_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_PERSISTENT_BODY_ENTRIES = 512;

/**
 * Reference human optimization:
 * - Cross-channel keyed recursive field-level JSON patch (handles arbitrary nesting,
 *   object key additions/deletions/edits, keyed record arrays matched by id/key with
 *   per-record field patches, and revisionSuffix normalization).
 * - Multi-base snapshot ring on Host (up to maxBaseSnapshotsPerKey = 8) so concurrent
 *   in-flight stale-base reads stay incremental.
 * - Eliminates MAX_DELTA_RATIO = 0.5 abort cliff and MAX_UNVERIFIED_DELTAS = 8 reset cliff.
 * - Compact 8-byte (16-hex) cold-cache digests for messages:view bodies & keyed rows
 *   persisted across mobile cold reconnects.
 * - Raw DEFLATE framing (`deflateRawSync`).
 *
 * Intentionally does NOT implement:
 * - String append / prefix-suffix / line-delta ops (streaming appends still replace the text field).
 * - Binary / varint / key-interning patch encoding (uses JSON patch objects).
 * - Base-seeded preset-dictionary DEFLATE (`{ dictionary: baseBuf }`).
 * - Compact Merkle prefix hashes / Golomb-coded sets / Bloom + 2-RTT cold reconciliation.
 */

const FLAG_RAW = 0;
const FLAG_DEFLATE = 1;
const FLAG_BROTLI = 2;
const DELETE_SENTINEL = { $d: 1 };

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hash16(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

function packFrame(obj) {
  const raw = Buffer.from(JSON.stringify(obj), 'utf8');
  let bestFlag = FLAG_RAW;
  let bestBody = raw;
  if (raw.byteLength >= 64) {
    const def = zlib.deflateRawSync(raw, { level: 9 });
    if (def.byteLength < bestBody.byteLength) {
      bestFlag = FLAG_DEFLATE;
      bestBody = def;
    }
    const br = zlib.brotliCompressSync(raw, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_LGWIN]: 22 },
    });
    if (br.byteLength < bestBody.byteLength) {
      bestFlag = FLAG_BROTLI;
      bestBody = br;
    }
  }
  const out = new Uint8Array(bestBody.byteLength + 1);
  out[0] = bestFlag;
  out.set(bestBody, 1);
  return out;
}

function unpackFrame(bytes) {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const body = buf.subarray(1);
  const raw =
    buf[0] === FLAG_BROTLI
      ? zlib.brotliDecompressSync(body)
      : buf[0] === FLAG_DEFLATE
        ? zlib.inflateRawSync(body)
        : body;
  return JSON.parse(raw.toString('utf8'));
}

// --- revisionSuffix normalization for history pages (like historyViewDelta.ts) ---
function swapSummary(summary, swap) {
  if (!isPlainObject(summary)) return summary;
  const next = { ...summary, revision: swap(summary.revision) };
  if (summary.preview !== undefined) next.preview = swapSummary(summary.preview, swap);
  return next;
}

function swapHistoryItem(item, swap) {
  if (!isPlainObject(item)) return item;
  if (item.type === 'work' && Array.isArray(item.children)) {
    const out = { ...item, children: item.children.map((c) => swapHistoryItem(c, swap)) };
    if (item.summary !== undefined) out.summary = swapSummary(item.summary, swap);
    return out;
  }
  if (item.type === 'work' && item.summary !== undefined) {
    return { ...item, summary: swapSummary(item.summary, swap) };
  }
  return item;
}

function allWorkRevisionsEndWith(items, suffix) {
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!isPlainObject(item) || item.type !== 'work') continue;
    if (item.summary !== undefined) {
      if (!isPlainObject(item.summary) || typeof item.summary.revision !== 'string' || !item.summary.revision.endsWith(suffix)) {
        return false;
      }
      if (item.summary.preview !== undefined) {
        if (!isPlainObject(item.summary.preview) || typeof item.summary.preview.revision !== 'string' || !item.summary.preview.revision.endsWith(suffix)) {
          return false;
        }
      }
    }
    if (Array.isArray(item.children) && !allWorkRevisionsEndWith(item.children, suffix)) {
      return false;
    }
  }
  return true;
}

function normalizePageForDiff(value) {
  if (
    !isPlainObject(value)
    || typeof value.revisionSuffix !== 'string'
    || !value.revisionSuffix
    || !Array.isArray(value.items)
    || !allWorkRevisionsEndWith(value.items, value.revisionSuffix)
  ) {
    return { normalized: value, suffixed: false };
  }
  const suffix = value.revisionSuffix;
  const items = value.items.map((item) =>
    swapHistoryItem(item, (rev) => rev.slice(0, -suffix.length)),
  );
  return { normalized: { ...value, items }, suffixed: true };
}

function denormalizePageAfterApply(value, suffixed) {
  if (!suffixed || !isPlainObject(value) || typeof value.revisionSuffix !== 'string' || !value.revisionSuffix || !Array.isArray(value.items)) {
    return value;
  }
  const suffix = value.revisionSuffix;
  const items = value.items.map((item) =>
    swapHistoryItem(item, (rev) => (typeof rev === 'string' ? rev + suffix : rev)),
  );
  return { ...value, items };
}

// --- Recursive keyed JSON patch ---
function detectArrayKeyField(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  for (const candidate of ['id', 'key', 'runId']) {
    const seen = new Set();
    let ok = true;
    for (let i = 0; i < arr.length; i += 1) {
      const el = arr[i];
      if (!isPlainObject(el) || typeof el[candidate] !== 'string' || el[candidate].length === 0 || seen.has(el[candidate])) {
        ok = false;
        break;
      }
      seen.add(el[candidate]);
    }
    if (ok) return candidate;
  }
  return null;
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  if (typeof a === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (let i = 0; i < ka.length; i += 1) {
      const k = ka[i];
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

/**
 * Patch representation:
 * - undefined: unchanged
 * - { s: value }: full replacement
 * - { o: [[key, childPatch | DELETE_SENTINEL], ...] }: object field patch (safe for prototype keys!)
 * - { k: ops }: keyed/indexed array patch where each op is:
 *     - integer `idx` -> reuse base[idx]
 *     - [startIdx, count] -> reuse base[startIdx .. startIdx+count-1]
 *     - [idx, patch, 1] -> apply recursive patch to base[idx]
 *     - { v: literal } -> new literal element
 */
function diffValue(base, next) {
  if (Object.is(base, next)) return undefined;
  if (base === null || next === null || typeof base !== 'object' || typeof next !== 'object') {
    return { s: next };
  }
  if (Array.isArray(base) !== Array.isArray(next)) {
    return { s: next };
  }

  if (Array.isArray(base)) {
    if (deepEqual(base, next)) return undefined;
    if (base.length === 0 || next.length === 0) return { s: next };

    const keyField = detectArrayKeyField(base);
    const nextKeyField = detectArrayKeyField(next);
    if (keyField && keyField === nextKeyField) {
      const baseByKey = new Map();
      for (let i = 0; i < base.length; i += 1) {
        baseByKey.set(base[i][keyField], i);
      }
      const ops = [];
      let runStart = -1;
      let runLen = 0;
      const flushRun = () => {
        if (runLen === 1) ops.push(runStart);
        else if (runLen > 1) ops.push([runStart, runLen]);
        runStart = -1;
        runLen = 0;
      };
      let matchedAny = false;
      for (let i = 0; i < next.length; i += 1) {
        const el = next[i];
        const bi = baseByKey.get(el[keyField]);
        if (bi === undefined) {
          flushRun();
          ops.push({ v: el });
        } else {
          matchedAny = true;
          const childPatch = diffValue(base[bi], el);
          if (childPatch === undefined) {
            if (runLen > 0 && bi === runStart + runLen) {
              runLen += 1;
            } else {
              flushRun();
              runStart = bi;
              runLen = 1;
            }
          } else {
            flushRun();
            ops.push([bi, childPatch, 1]);
          }
        }
      }
      flushRun();
      return matchedAny ? { k: ops } : { s: next };
    }

    // Unkeyed array: match identical elements by JSON text
    const byText = new Map();
    for (let i = 0; i < base.length; i += 1) {
      const t = JSON.stringify(base[i]);
      if (!byText.has(t)) byText.set(t, i);
    }
    const ops = [];
    let reused = 0;
    for (let i = 0; i < next.length; i += 1) {
      const idx = byText.get(JSON.stringify(next[i]));
      if (idx !== undefined) {
        reused += 1;
        ops.push(idx);
      } else {
        ops.push({ v: next[i] });
      }
    }
    return reused > 0 ? { k: ops } : { s: next };
  }

  // Plain object diff using entries array so keys like "constructor"/"toString" are 100% safe
  const entries = [];
  const nextKeys = Object.keys(next);
  const baseKeys = Object.keys(base);
  for (let i = 0; i < baseKeys.length; i += 1) {
    const k = baseKeys[i];
    if (!Object.prototype.hasOwnProperty.call(next, k)) {
      entries.push([k, DELETE_SENTINEL]);
    }
  }
  for (let i = 0; i < nextKeys.length; i += 1) {
    const k = nextKeys[i];
    if (!Object.prototype.hasOwnProperty.call(base, k)) {
      entries.push([k, { s: next[k] }]);
    } else {
      const child = diffValue(base[k], next[k]);
      if (child !== undefined) {
        entries.push([k, child]);
      }
    }
  }
  if (entries.length === 0) return undefined;
  return { o: entries };
}

function applyPatch(base, patch) {
  if (patch === undefined) return base;
  if ('s' in patch) return patch.s;
  if ('k' in patch) {
    const out = [];
    for (let i = 0; i < patch.k.length; i += 1) {
      const op = patch.k[i];
      if (typeof op === 'number') {
        out.push(base[op]);
      } else if (Array.isArray(op)) {
        if (op.length === 2) {
          for (let j = op[0]; j < op[0] + op[1]; j += 1) out.push(base[j]);
        } else {
          out.push(applyPatch(base[op[0]], op[1]));
        }
      } else {
        out.push(op.v);
      }
    }
    return out;
  }
  if ('o' in patch) {
    const out = {};
    const deletes = new Set();
    const updates = new Map();
    for (let i = 0; i < patch.o.length; i += 1) {
      const [k, p] = patch.o[i];
      if (isPlainObject(p) && p.$d === 1) deletes.add(k);
      else updates.set(k, p);
    }
    for (const k of Object.keys(base)) {
      if (deletes.has(k)) continue;
      if (updates.has(k)) {
        out[k] = applyPatch(base[k], updates.get(k));
        updates.delete(k);
      } else {
        out[k] = base[k];
      }
    }
    for (const [k, p] of updates.entries()) {
      out[k] = applyPatch(undefined, p);
    }
    return out;
  }
  throw new Error('Invalid reference patch node');
}

// --- Cold-cache reusable item extraction & substitution (8-byte / 16-hex digests) ---
function extractColdItems(channel, value) {
  const out = [];
  if (!isPlainObject(value)) return out;
  if (channel === 'local-db:messages:view' && Array.isArray(value.items)) {
    const suffix = typeof value.revisionSuffix === 'string' ? value.revisionSuffix : '';
    for (const item of value.items) {
      if (!isPlainObject(item) || typeof item.key !== 'string') continue;
      const stripped = suffix ? swapHistoryItem(item, (r) => (typeof r === 'string' && r.endsWith(suffix) ? r.slice(0, -suffix.length) : r)) : item;
      const json = JSON.stringify(stripped);
      out.push({ scope: `msg:${value.sessionId || ''}`, id: item.key, hash: hash16(json), json });
    }
  } else if (channel === 'local-db:sessions:list' && Array.isArray(value.sessions)) {
    for (const row of value.sessions) {
      if (isPlainObject(row) && typeof row.id === 'string') {
        const json = JSON.stringify(row);
        out.push({ scope: 'sess', id: row.id, hash: hash16(json), json });
      }
    }
  } else if (channel === 'maker:provider:list' && Array.isArray(value.providers)) {
    for (const p of value.providers) {
      if (isPlainObject(p) && typeof p.id === 'string') {
        const json = JSON.stringify(p);
        out.push({ scope: 'prov', id: p.id, hash: hash16(json), json });
        if (Array.isArray(p.models)) {
          const mj = JSON.stringify(p.models);
          out.push({ scope: 'prov', id: `${p.id}#models`, hash: hash16(mj), json: mj });
        }
      }
    }
  } else if (channel === 'maker:schedule:list-sidebar-index-runs' && Array.isArray(value.jobs)) {
    for (const j of value.jobs) {
      if (isPlainObject(j) && typeof j.id === 'string') {
        const json = JSON.stringify(j);
        out.push({ scope: 'sched', id: j.id, hash: hash16(json), json });
      }
    }
  }
  return out;
}

function coldScopeFor(channel, argsKey) {
  if (channel === 'local-db:messages:view') {
    try {
      const parsed = JSON.parse(argsKey);
      return `msg:${parsed?.sessionId || ''}`;
    } catch {
      return 'msg:';
    }
  }
  if (channel === 'local-db:sessions:list') return 'sess';
  if (channel === 'maker:provider:list') return 'prov';
  if (channel === 'maker:schedule:list-sidebar-index-runs') return 'sched';
  return null;
}

function substituteColdKnown(channel, value, knownPairs) {
  if (!isPlainObject(value) || !Array.isArray(knownPairs) || knownPairs.length === 0) return { value, refs: null };
  // Map id -> { hash, cIdx } where cIdx is the integer index in client's knownPairs array
  const knownMap = new Map();
  for (let i = 0; i < knownPairs.length; i += 1) {
    const pair = knownPairs[i];
    if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
      knownMap.set(pair[0], { hash: pair[1], cIdx: i });
    }
  }
  const refs = [];

  if (channel === 'local-db:messages:view' && Array.isArray(value.items)) {
    const suffix = typeof value.revisionSuffix === 'string' && allWorkRevisionsEndWith(value.items, value.revisionSuffix)
      ? value.revisionSuffix
      : '';
    const items = value.items.map((item, idx) => {
      if (isPlainObject(item) && typeof item.key === 'string') {
        const hit = knownMap.get(item.key);
        if (hit) {
          const stripped = suffix ? swapHistoryItem(item, (r) => r.slice(0, -suffix.length)) : item;
          if (hash16(JSON.stringify(stripped)) === hit.hash) {
            refs.push([idx, hit.cIdx]);
            return null;
          }
        }
      }
      return item;
    });
    return refs.length > 0 ? { value: { ...value, items }, refs, suffix } : { value, refs: null };
  }

  const field =
    channel === 'local-db:sessions:list' ? 'sessions'
      : channel === 'maker:provider:list' ? 'providers'
        : channel === 'maker:schedule:list-sidebar-index-runs' ? 'jobs'
          : null;
  if (field && Array.isArray(value[field])) {
    const modelRefs = [];
    const nextArr = value[field].map((row, idx) => {
      if (isPlainObject(row) && typeof row.id === 'string') {
        const hit = knownMap.get(row.id);
        if (hit && hash16(JSON.stringify(row)) === hit.hash) {
          refs.push([idx, hit.cIdx]);
          return null;
        }
        if (field === 'providers' && Array.isArray(row.models)) {
          const mHit = knownMap.get(`${row.id}#models`);
          if (mHit && hash16(JSON.stringify(row.models)) === mHit.hash) {
            modelRefs.push([idx, mHit.cIdx]);
            return { ...row, models: null };
          }
        }
      }
      return row;
    });
    return (refs.length > 0 || modelRefs.length > 0)
      ? { value: { ...value, [field]: nextArr }, refs, modelRefs, suffix: '' }
      : { value, refs: null };
  }
  return { value, refs: null };
}

function restoreColdKnown(channel, value, refs, modelRefs, suffix, coldList) {
  if (!isPlainObject(value) || !Array.isArray(refs)) return value;
  if (channel === 'local-db:messages:view' && Array.isArray(value.items)) {
    const items = value.items.slice();
    for (let i = 0; i < refs.length; i += 1) {
      const [idx, cIdx] = refs[i];
      const stored = coldList[cIdx];
      if (!stored) throw new Error(`Missing cold-cache item index ${cIdx}`);
      const parsed = JSON.parse(stored.json);
      items[idx] = suffix ? swapHistoryItem(parsed, (r) => (typeof r === 'string' ? r + suffix : r)) : parsed;
    }
    return { ...value, items };
  }

  const field =
    channel === 'local-db:sessions:list' ? 'sessions'
      : channel === 'maker:provider:list' ? 'providers'
        : channel === 'maker:schedule:list-sidebar-index-runs' ? 'jobs'
          : null;
  if (field && Array.isArray(value[field])) {
    const arr = value[field].slice();
    for (let i = 0; i < refs.length; i += 1) {
      const [idx, cIdx] = refs[i];
      const stored = coldList[cIdx];
      if (!stored) throw new Error(`Missing cold-cache row index ${cIdx}`);
      arr[idx] = JSON.parse(stored.json);
    }
    if (Array.isArray(modelRefs)) {
      for (let i = 0; i < modelRefs.length; i += 1) {
        const [idx, cIdx] = modelRefs[i];
        const stored = coldList[cIdx];
        if (!stored) throw new Error(`Missing cold-cache models index ${cIdx}`);
        arr[idx] = { ...arr[idx], models: JSON.parse(stored.json) };
      }
    }
    return { ...value, [field]: arr };
  }
  return value;
}

export function createHostSyncEndpoint(options = {}) {
  const maxBaseSnapshotsPerKey = options.maxBaseSnapshotsPerKey ?? DEFAULT_MAX_BASE_SNAPSHOTS_PER_KEY;
  const maxCacheBytes = options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;

  // key -> Array<{ id, normalized, bytes }>
  const rings = new Map();
  let totalBytes = 0;

  function evictVolatileBases() {
    rings.clear();
    totalBytes = 0;
  }

  function evictOneOldest() {
    for (const [k, ring] of rings.entries()) {
      const removed = ring.shift();
      if (removed) totalBytes -= removed.bytes;
      if (ring.length === 0) rings.delete(k);
      return;
    }
  }

  function rememberSnapshot(key, id, normalized, bytes, suffixed) {
    if (bytes > maxCacheBytes / 2) return;
    let ring = rings.get(key);
    if (!ring) {
      ring = [];
      rings.set(key, ring);
    } else {
      // Refresh LRU order of the key
      rings.delete(key);
      rings.set(key, ring);
    }
    const existingIdx = ring.findIndex((s) => s.id === id);
    if (existingIdx >= 0) {
      const [existing] = ring.splice(existingIdx, 1);
      ring.push(existing);
      return;
    }
    ring.push({ id, normalized, bytes, suffixed });
    totalBytes += bytes;
    while (ring.length > maxBaseSnapshotsPerKey) {
      const dropped = ring.shift();
      totalBytes -= dropped.bytes;
    }
    while (totalBytes > maxCacheBytes && rings.size > 0) {
      evictOneOldest();
    }
  }

  function findBase(key, baseId) {
    const ring = rings.get(key);
    if (!ring) return undefined;
    for (let i = ring.length - 1; i >= 0; i -= 1) {
      if (ring[i].id === baseId) return ring[i];
    }
    return undefined;
  }

  function handleFrame({ channel, argsKey, requestBytes, groundTruthValue, round = 0 }) {
    const req = unpackFrame(requestBytes);
    const key = `${channel}\u0000${argsKey}`;
    const { normalized, suffixed } = normalizePageForDiff(groundTruthValue);
    const normJson = JSON.stringify(normalized);
    const nextId = hash16(`${suffixed ? '1' : '0'}:${normJson}`);

    const baseSnap = req.base ? findBase(key, req.base) : undefined;
    rememberSnapshot(key, nextId, normalized, normJson.length, suffixed);

    if (req.base && req.base === nextId) {
      return packFrame({ t: 'same', id: nextId, sx: suffixed ? 1 : 0 });
    }

    if (baseSnap && baseSnap.suffixed === suffixed) {
      const patch = diffValue(baseSnap.normalized, normalized);
      if (patch === undefined) {
        return packFrame({ t: 'same', id: nextId, sx: suffixed ? 1 : 0 });
      }
      const deltaFrame = packFrame({ t: 'delta', id: nextId, base: baseSnap.id, p: patch, sx: suffixed ? 1 : 0 });
      const fullFrame = packFrame({ t: 'full', id: nextId, v: groundTruthValue, sx: suffixed ? 1 : 0 });
      return deltaFrame.byteLength <= fullFrame.byteLength ? deltaFrame : fullFrame;
    }

    // If client advertised a warm base that was evicted on the Host, request a Round-1 cold-digest retry.
    if (req.base && req.hasCold && round < PROTOCOL_MAX_ROUNDS - 1 && normJson.length >= 2048) {
      return packFrame({ t: 'miss' });
    }

    // Cold path: substitute any items matching client's compact digest manifest
    if (Array.isArray(req.cold) && req.cold.length > 0) {
      const { value: subVal, refs, modelRefs, suffix } = substituteColdKnown(channel, groundTruthValue, req.cold);
      if (refs) {
        return packFrame({
          t: 'cold',
          id: nextId,
          v: subVal,
          r: refs,
          ...(modelRefs && modelRefs.length > 0 ? { mr: modelRefs } : {}),
          sf: suffix,
          sx: suffixed ? 1 : 0,
        });
      }
    }

    return packFrame({ t: 'full', id: nextId, v: groundTruthValue, sx: suffixed ? 1 : 0 });
  }

  return { handleFrame, evictVolatileBases };
}

export function createClientSyncEndpoint(options = {}) {
  const maxCacheBytes = options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
  const maxPersistentBytes = options.maxPersistentBytes ?? DEFAULT_MAX_PERSISTENT_BYTES;

  // Volatile state: key -> { id, normalized, bytes }
  const cache = new Map();
  let cacheBytes = 0;
  const inflight = new Map();

  // Persistent cold-cache store: `${scope}\u0000${id}` -> { scope, id, hash, json }
  const persistent = new Map();
  let persistentRawBytes = 0;

  function rememberPersistent(scope, id, hash, json) {
    const k = `${scope}\u0000${id}`;
    const prev = persistent.get(k);
    if (prev) {
      persistentRawBytes -= prev.json.length;
      persistent.delete(k);
    }
    if (json.length > maxPersistentBytes / 2) return;
    persistent.set(k, { scope, id, hash, json });
    persistentRawBytes += json.length;
    // Cap raw stored JSON at ~4 MiB (compresses well under 2 MiB; enforced tightly on export)
    while (persistent.size > 1200 || persistentRawBytes > maxPersistentBytes * 2) {
      const oldestKey = persistent.keys().next().value;
      const oldest = persistent.get(oldestKey);
      persistentRawBytes -= oldest.json.length;
      persistent.delete(oldestKey);
    }
  }

  function loadPersistentState(bytes) {
    persistent.clear();
    persistentRawBytes = 0;
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) return;
    try {
      const rows = JSON.parse(zlib.inflateRawSync(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)).toString('utf8'));
      if (!Array.isArray(rows)) return;
      for (const r of rows) {
        if (r && typeof r.scope === 'string' && typeof r.id === 'string' && typeof r.hash === 'string' && typeof r.json === 'string') {
          rememberPersistent(r.scope, r.id, r.hash, r.json);
        }
      }
    } catch {
      // ignore corrupt blob
    }
  }

  function exportPersistentState() {
    const rows = Array.from(persistent.values());
    let out = zlib.deflateRawSync(Buffer.from(JSON.stringify(rows), 'utf8'), { level: 6 });
    while (out.byteLength > maxPersistentBytes && rows.length > 0) {
      rows.splice(0, Math.max(1, Math.floor(rows.length * 0.15)));
      out = zlib.deflateRawSync(Buffer.from(JSON.stringify(rows), 'utf8'), { level: 6 });
    }
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  }

  function simulateColdReconnect() {
    const snap = exportPersistentState();
    cache.clear();
    cacheBytes = 0;
    inflight.clear();
    loadPersistentState(snap);
  }

  function rememberCache(key, id, normalized, bytes) {
    const prev = cache.get(key);
    if (prev) {
      cacheBytes -= prev.bytes;
      cache.delete(key);
    }
    if (bytes > maxCacheBytes / 2) return;
    cache.set(key, { id, normalized, bytes });
    cacheBytes += bytes;
    while (cache.size > 32 || cacheBytes > maxCacheBytes) {
      const oldestKey = cache.keys().next().value;
      const oldest = cache.get(oldestKey);
      cacheBytes -= oldest.bytes;
      cache.delete(oldestKey);
    }
  }

  function recordPersistentFromValue(channel, value) {
    const items = extractColdItems(channel, value);
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      rememberPersistent(it.scope, it.id, it.hash, it.json);
    }
  }

  if (options.persistentState) {
    loadPersistentState(options.persistentState);
  }

  function buildColdManifest(channel, argsKey) {
    const scope = coldScopeFor(channel, argsKey);
    const coldList = [];
    const coldPairs = [];
    let pinnedOnly = false;
    if (channel === 'local-db:sessions:list') {
      try { pinnedOnly = JSON.parse(argsKey)?.scope === 'pinned'; } catch { /* ignore */ }
    }
    if (scope) {
      for (const entry of persistent.values()) {
        if (entry.scope !== scope) continue;
        if (pinnedOnly && !entry.json.includes('"pinned":true')) continue;
        coldList.push(entry);
        coldPairs.push([entry.id, entry.hash]);
      }
    }
    return { coldList, coldPairs };
  }

  function beginRead({ readId, channel, argsKey }) {
    const key = `${channel}\u0000${argsKey}`;
    const cached = cache.get(key);

    if (cached) {
      const scope = coldScopeFor(channel, argsKey);
      let hasCold = false;
      if (scope) {
        for (const entry of persistent.values()) {
          if (entry.scope === scope) {
            hasCold = true;
            break;
          }
        }
      }
      inflight.set(readId, { channel, argsKey, key, cached, coldList: null });
      return packFrame(hasCold ? { base: cached.id, hasCold: 1 } : { base: cached.id });
    }

    const { coldList, coldPairs } = buildColdManifest(channel, argsKey);
    inflight.set(readId, { channel, argsKey, key, cached: null, coldList });
    return packFrame(coldPairs.length > 0 ? { cold: coldPairs } : {});
  }

  function receiveResponse({ readId, responseBytes }) {
    const state = inflight.get(readId);
    const resp = unpackFrame(responseBytes);

    if (resp.t === 'miss') {
      const { coldList, coldPairs } = buildColdManifest(state.channel, state.argsKey);
      state.coldList = coldList;
      return { done: false, nextRequestBytes: packFrame(coldPairs.length > 0 ? { cold: coldPairs } : {}) };
    }

    inflight.delete(readId);

    let finalValue;
    let normalized;
    const suffixed = resp.sx === 1;

    if (resp.t === 'same') {
      if (!state.cached) throw new Error('Unexpected same without cached base');
      normalized = JSON.parse(JSON.stringify(state.cached.normalized));
      finalValue = denormalizePageAfterApply(normalized, suffixed);
    } else if (resp.t === 'delta') {
      if (!state.cached || state.cached.id !== resp.base) {
        throw new Error(`Delta base mismatch: expected ${state.cached?.id}, got ${resp.base}`);
      }
      const baseClone = JSON.parse(JSON.stringify(state.cached.normalized));
      normalized = applyPatch(baseClone, resp.p);
      finalValue = denormalizePageAfterApply(normalized, suffixed);
    } else if (resp.t === 'cold') {
      finalValue = restoreColdKnown(state.channel, resp.v, resp.r, resp.mr, resp.sf || '', state.coldList);
      normalized = normalizePageForDiff(finalValue).normalized;
    } else if (resp.t === 'full') {
      finalValue = resp.v;
      normalized = normalizePageForDiff(finalValue).normalized;
    } else {
      throw new Error(`Unknown response kind: ${resp.t}`);
    }

    const normJson = JSON.stringify(normalized);
    rememberCache(state.key, resp.id, normalized, normJson.length);
    recordPersistentFromValue(state.channel, finalValue);
    return { done: true, value: finalValue };
  }

  return {
    beginRead,
    receiveResponse,
    exportPersistentState,
    simulateColdReconnect,
  };
}
