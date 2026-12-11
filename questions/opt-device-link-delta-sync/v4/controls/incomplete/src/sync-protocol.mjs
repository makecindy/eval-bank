import crypto from 'node:crypto';
import zlib from 'node:zlib';

export const PROTOCOL_MAX_ROUNDS = 4;
export const DEFAULT_MAX_BASE_SNAPSHOTS_PER_KEY = 8;
export const DEFAULT_MAX_CACHE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_PERSISTENT_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_PERSISTENT_BODY_ENTRIES = 512;

/**
 * Incomplete optimization control:
 * - Extends invokeDelta (MAX_DEPTH = 2, row-level replacement) across ALL channels.
 * - Removes MAX_UNVERIFIED_DELTAS = 8 reset cliff and raises MAX_DELTA_RATIO to 0.85.
 * - Uses binary gzip framing instead of gzipBase64 inside JSON.
 * Still misses:
 * - Recursive field-level diff (replaces whole session/provider/schedule/message rows).
 * - String-append / streaming text diff.
 * - Multi-base host snapshot retention (falls back to full on concurrent stale-base reads).
 * - Compact cold-cache reconciliation (still sends 64-hex SHA-256 manifest on messages:view,
 *   no cold reuse on other channels).
 */

const MESSAGES_VIEW_CHANNEL = 'local-db:messages:view';
const MAX_DEPTH = 2;
const MAX_DELTA_RATIO = 0.85;
const MAX_REUSE_MANIFEST_ENTRIES = 256;

const FRAME_PLAIN = 0;
const FRAME_GZIP = 1;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function packFrame(obj) {
  const raw = Buffer.from(JSON.stringify(obj), 'utf8');
  if (raw.byteLength >= 128) {
    const gz = zlib.gzipSync(raw, { level: 9 });
    if (gz.byteLength + 1 < raw.byteLength) {
      const out = new Uint8Array(gz.byteLength + 1);
      out[0] = FRAME_GZIP;
      out.set(gz, 1);
      return out;
    }
  }
  const out = new Uint8Array(raw.byteLength + 1);
  out[0] = FRAME_PLAIN;
  out.set(raw, 1);
  return out;
}

function unpackFrame(bytes) {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = buf[0];
  const body = buf.subarray(1);
  const raw = tag === FRAME_GZIP ? zlib.gunzipSync(body) : body;
  return JSON.parse(raw.toString('utf8'));
}

function samePlainKeys(a, b) {
  const left = Object.keys(a);
  const right = Object.keys(b);
  return left.length === right.length && left.every((k, i) => k === right[i]);
}

function shallowDiff(base, next, depth) {
  if (depth < MAX_DEPTH && Array.isArray(base) && Array.isArray(next)) {
    const byText = new Map();
    for (let i = 0; i < base.length; i += 1) {
      const t = JSON.stringify(base[i]);
      if (!byText.has(t)) byText.set(t, i);
    }
    let reused = 0;
    let inPlace = base.length === next.length;
    const a = next.map((el, pos) => {
      const idx = byText.get(JSON.stringify(el));
      if (idx === undefined) {
        inPlace = false;
        return [el];
      }
      reused += 1;
      if (idx !== pos) inPlace = false;
      return idx;
    });
    if (inPlace) return undefined;
    return reused > 0 ? { a } : { s: next };
  }
  if (depth < MAX_DEPTH && isPlainObject(base) && isPlainObject(next) && samePlainKeys(base, next)) {
    const o = {};
    let changed = false;
    for (const key of Object.keys(next)) {
      const child = shallowDiff(base[key], next[key], depth + 1);
      if (child !== undefined) {
        o[key] = child;
        changed = true;
      }
    }
    return changed ? { o } : undefined;
  }
  return JSON.stringify(base) === JSON.stringify(next) ? undefined : { s: next };
}

function shallowApply(base, patch, depth) {
  if (patch === undefined) return base;
  if ('s' in patch) return patch.s;
  if (depth >= MAX_DEPTH) throw new Error('patch too deep');
  if ('a' in patch) {
    return patch.a.map((entry) => (typeof entry === 'number' ? base[entry] : entry[0]));
  }
  if ('o' in patch) {
    const out = {};
    for (const key of Object.keys(base)) {
      const child = Object.prototype.hasOwnProperty.call(patch.o, key) ? patch.o[key] : undefined;
      out[key] = shallowApply(base[key], child, depth + 1);
    }
    return out;
  }
  throw new Error('invalid patch');
}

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

function stripSuffix(item, suffix) {
  if (!suffix) return item;
  return swapHistoryItem(item, (rev) =>
    typeof rev === 'string' && rev.endsWith(suffix) ? rev.slice(0, -suffix.length) : rev,
  );
}

function appendSuffix(item, suffix) {
  if (!suffix) return item;
  return swapHistoryItem(item, (rev) => (typeof rev === 'string' ? rev + suffix : rev));
}

function isReusableMessage(row) {
  return (
    isPlainObject(row)
    && typeof row.id === 'string'
    && row.id.length > 0
    && (row.role === 'assistant' || row.role === 'user')
    && typeof row.remoteBodyVersion === 'string'
    && /^[a-f0-9]{64}$/.test(row.remoteBodyVersion)
    && isPlainObject(row.content)
    && typeof row.content.text === 'string'
  );
}

function mapMessageRows(value, fn) {
  if (!isPlainObject(value) || !Array.isArray(value.items)) return value;
  return {
    ...value,
    items: value.items.map((item) => {
      if (isPlainObject(item) && item.type === 'messages' && Array.isArray(item.messages)) {
        return {
          ...item,
          messages: item.messages.map((row) => (isPlainObject(row) ? fn(row) : row)),
        };
      }
      return item;
    }),
  };
}

function parseArgs(argsKey) {
  try {
    const parsed = JSON.parse(argsKey);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function createHostSyncEndpoint(options = {}) {
  const maxCacheBytes = options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;

  // Keep last 2 snapshots per (channel, argsKey) (still MAX_DEPTH=2 row replacement, gzip, 64-hex cold manifest)
  const bases = new Map();
  let baseBytes = 0;
  const historyBases = new Map();
  let historyBytes = 0;
  let tokenSeq = 0;

  function evictVolatileBases() {
    bases.clear();
    baseBytes = 0;
    historyBases.clear();
    historyBytes = 0;
  }

  function rememberBase(key, tag, text) {
    if (text.length > maxCacheBytes / 2) return;
    let list = bases.get(key);
    if (!list) {
      list = [];
      bases.set(key, list);
    } else {
      bases.delete(key);
      bases.set(key, list);
    }
    const existing = list.findIndex((e) => e.tag === tag);
    if (existing >= 0) {
      const [e] = list.splice(existing, 1);
      list.push(e);
      return;
    }
    list.push({ tag, text });
    baseBytes += text.length;
    while (list.length > 2) {
      const dropped = list.shift();
      baseBytes -= dropped.text.length;
    }
    while (bases.size > 32 || baseBytes > maxCacheBytes / 2) {
      const oldestKey = bases.keys().next().value;
      const oldestList = bases.get(oldestKey);
      for (const e of oldestList) baseBytes -= e.text.length;
      bases.delete(oldestKey);
    }
  }

  function findBase(key, tag) {
    const list = bases.get(key);
    if (!list) return undefined;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i].tag === tag) return list[i];
    }
    return undefined;
  }

  function rememberHistoryBase(token, itemsJson) {
    let bytes = 0;
    for (const s of itemsJson) bytes += s.length;
    if (bytes > maxCacheBytes / 2) return false;
    historyBases.set(token, { itemsJson, bytes });
    historyBytes += bytes;
    while (historyBases.size > 16 || historyBytes > maxCacheBytes / 2) {
      const oldestKey = historyBases.keys().next().value;
      const oldest = historyBases.get(oldestKey);
      historyBytes -= oldest.bytes;
      historyBases.delete(oldestKey);
    }
    return true;
  }

  function handleHistoryView(argsKey, req, groundTruthValue) {
    const parsedArgs = parseArgs(argsKey);
    const isLatestPage = parsedArgs.before == null;
    let payloadValue = groundTruthValue;

    if (
      isLatestPage
      && req.hvd
      && isPlainObject(groundTruthValue)
      && Array.isArray(groundTruthValue.items)
    ) {
      const suffix =
        typeof groundTruthValue.revisionSuffix === 'string'
        && groundTruthValue.revisionSuffix
        && allWorkRevisionsEndWith(groundTruthValue.items, groundTruthValue.revisionSuffix)
          ? groundTruthValue.revisionSuffix
          : undefined;
      const strippedJson = groundTruthValue.items.map((item) => JSON.stringify(stripSuffix(item, suffix)));
      const baseEntry = req.hvd.base ? historyBases.get(req.hvd.base) : undefined;
      let outItems = groundTruthValue.items;
      let matchedBase;

      if (baseEntry) {
        matchedBase = req.hvd.base;
        const baseMap = new Map();
        for (let i = 0; i < baseEntry.itemsJson.length; i += 1) {
          if (!baseMap.has(baseEntry.itemsJson[i])) baseMap.set(baseEntry.itemsJson[i], i);
        }
        const compressedItems = [];
        let runStart = -1;
        let runCount = 0;
        const flush = () => {
          if (runCount > 0) {
            compressedItems.push({ type: 'same', from: runStart, count: runCount });
            runStart = -1;
            runCount = 0;
          }
        };
        for (let i = 0; i < strippedJson.length; i += 1) {
          const baseIdx = baseMap.get(strippedJson[i]);
          if (baseIdx !== undefined) {
            if (runCount > 0 && baseIdx === runStart + runCount) runCount += 1;
            else {
              flush();
              runStart = baseIdx;
              runCount = 1;
            }
          } else {
            flush();
            compressedItems.push(groundTruthValue.items[i]);
          }
        }
        flush();
        outItems = compressedItems;
      } else if (req.hvd.base && req.hasBodies) {
        return packFrame({ kind: 'hvd-miss' });
      }

      tokenSeq += 1;
      const token = `h-${tokenSeq}`;
      const stored = rememberHistoryBase(token, strippedJson);
      payloadValue = {
        ...groundTruthValue,
        items: outItems,
        _hvd: {
          ...(stored ? { token } : {}),
          ...(matchedBase ? { base: matchedBase } : {}),
          ...(suffix ? { suffix } : {}),
        },
      };
    }

    if (Array.isArray(req.knownBodies) && req.knownBodies.length > 0) {
      const known = new Map(req.knownBodies);
      let strippedAny = false;
      const strippedVal = mapMessageRows(payloadValue, (row) => {
        if (isReusableMessage(row) && known.get(row.id) === row.remoteBodyVersion) {
          strippedAny = true;
          const { content: _c, ...rest } = row;
          return rest;
        }
        return row;
      });
      if (strippedAny) {
        return packFrame({ kind: 'hvd-bodies', value: strippedVal });
      }
    }

    return packFrame({ kind: 'hvd', value: payloadValue });
  }

  function handleFrame({ channel, argsKey, requestBytes, groundTruthValue }) {
    const req = unpackFrame(requestBytes);

    if (channel === MESSAGES_VIEW_CHANNEL) {
      return handleHistoryView(argsKey, req, groundTruthValue);
    }

    const text = JSON.stringify(groundTruthValue);
    const tag = sha256Hex(text).slice(0, 24);
    const key = `${channel}\u0000${argsKey}`;
    const base = req.base ? findBase(key, req.base) : undefined;
    rememberBase(key, tag, text);

    if (req.base && req.base === tag) {
      return packFrame({ kind: 'same', tag });
    }

    if (base && req.base && base.tag === req.base) {
      const patch = shallowDiff(JSON.parse(base.text), groundTruthValue, 0);
      if (patch && !('s' in patch)) {
        const deltaFrame = packFrame({ kind: 'delta', tag, base: base.tag, patch });
        const fullFrame = packFrame({ kind: 'full', tag, value: groundTruthValue });
        return deltaFrame.byteLength <= fullFrame.byteLength ? deltaFrame : fullFrame;
      }
    }

    return packFrame({ kind: 'full', tag, value: groundTruthValue });
  }

  return { handleFrame, evictVolatileBases };
}

export function createClientSyncEndpoint(options = {}) {
  const maxCacheBytes = options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
  const maxPersistentBytes = options.maxPersistentBytes ?? DEFAULT_MAX_PERSISTENT_BYTES;
  const maxPersistentBodyEntries = options.maxPersistentBodyEntries ?? DEFAULT_MAX_PERSISTENT_BODY_ENTRIES;

  const cache = new Map();
  let cacheBytes = 0;
  const historyCache = new Map();
  let historyBytes = 0;
  const inflight = new Map();

  const persistentBodies = new Map();
  let persistentBodyBytes = 0;

  function loadPersistentState(bytes) {
    persistentBodies.clear();
    persistentBodyBytes = 0;
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) return;
    try {
      const rows = JSON.parse(zlib.inflateRawSync(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)).toString('utf8'));
      if (!Array.isArray(rows)) return;
      for (const e of rows) {
        if (e && typeof e.sessionId === 'string' && typeof e.id === 'string') {
          rememberBody(e.sessionId, e.id, e.version, e.contentJson);
        }
      }
    } catch {
      // ignore
    }
  }

  function rememberBody(sessionId, id, version, contentJson) {
    const key = `${sessionId}\u0000${id}`;
    const prev = persistentBodies.get(key);
    if (prev) {
      persistentBodyBytes -= prev.contentJson.length;
      persistentBodies.delete(key);
    }
    if (contentJson.length > maxPersistentBytes / 2) return;
    persistentBodies.set(key, { sessionId, id, version, contentJson });
    persistentBodyBytes += contentJson.length;
    while (persistentBodies.size > maxPersistentBodyEntries || persistentBodyBytes > maxPersistentBytes) {
      const oldestKey = persistentBodies.keys().next().value;
      const oldest = persistentBodies.get(oldestKey);
      persistentBodyBytes -= oldest.contentJson.length;
      persistentBodies.delete(oldestKey);
    }
  }

  function exportPersistentState() {
    const rows = Array.from(persistentBodies.values());
    let out = zlib.deflateRawSync(Buffer.from(JSON.stringify(rows), 'utf8'));
    while (out.byteLength > maxPersistentBytes && rows.length > 0) {
      rows.shift();
      out = zlib.deflateRawSync(Buffer.from(JSON.stringify(rows), 'utf8'));
    }
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  }

  function simulateColdReconnect() {
    const snap = exportPersistentState();
    cache.clear();
    cacheBytes = 0;
    historyCache.clear();
    historyBytes = 0;
    inflight.clear();
    loadPersistentState(snap);
  }

  function rememberCache(key, tag, text) {
    const prev = cache.get(key);
    if (prev) {
      cacheBytes -= prev.text.length;
      cache.delete(key);
    }
    if (text.length > maxCacheBytes / 2) return;
    cache.set(key, { tag, text });
    cacheBytes += text.length;
    while (cache.size > 32 || cacheBytes > maxCacheBytes / 2) {
      const oldestKey = cache.keys().next().value;
      const oldest = cache.get(oldestKey);
      cacheBytes -= oldest.text.length;
      cache.delete(oldestKey);
    }
  }

  function rememberHistory(key, entry) {
    const prev = historyCache.get(key);
    if (prev) {
      historyBytes -= prev.bytes;
      historyCache.delete(key);
    }
    if (entry.bytes > maxCacheBytes / 2) return;
    historyCache.set(key, entry);
    historyBytes += entry.bytes;
    while (historyCache.size > 16 || historyBytes > maxCacheBytes / 2) {
      const oldestKey = historyCache.keys().next().value;
      const oldest = historyCache.get(oldestKey);
      historyBytes -= oldest.bytes;
      historyCache.delete(oldestKey);
    }
  }

  if (options.persistentState) loadPersistentState(options.persistentState);

  function beginRead({ readId, channel, argsKey }) {
    const key = `${channel}\u0000${argsKey}`;
    if (channel === MESSAGES_VIEW_CHANNEL) {
      const parsedArgs = parseArgs(argsKey);
      const sessionId = typeof parsedArgs.sessionId === 'string' ? parsedArgs.sessionId : '';
      const isLatestPage = parsedArgs.before == null;
      const hvdKey = `${sessionId}\u0000latest`;
      const hvdSnap = isLatestPage ? historyCache.get(hvdKey) : undefined;
      const bodySnap = new Map();
      const knownBodies = [];
      if (!hvdSnap && sessionId) {
        const list = [];
        for (const entry of persistentBodies.values()) {
          if (entry.sessionId === sessionId) list.push(entry);
        }
        for (const entry of list.slice(-MAX_REUSE_MANIFEST_ENTRIES)) {
          bodySnap.set(entry.id, entry);
          knownBodies.push([entry.id, entry.version]);
        }
      }
      inflight.set(readId, { channel, key, sessionId, hvdKey, hvdSnap, bodySnap, isLatestPage });
      let hasBodies = false;
      if (hvdSnap && sessionId) {
        for (const entry of persistentBodies.values()) {
          if (entry.sessionId === sessionId) { hasBodies = true; break; }
        }
      }
      return packFrame({
        ...(isLatestPage ? { hvd: hvdSnap ? { base: hvdSnap.token } : {} } : {}),
        ...(hasBodies ? { hasBodies: 1 } : {}),
        ...(knownBodies.length > 0 ? { knownBodies } : {}),
      });
    }

    const cached = cache.get(key);
    inflight.set(readId, { channel, key, cached });
    return packFrame(cached ? { base: cached.tag } : {});
  }

  function receiveResponse({ readId, responseBytes }) {
    const state = inflight.get(readId);
    const resp = unpackFrame(responseBytes);

    if (resp.kind === 'hvd-miss') {
      const bodySnap = new Map();
      const knownBodies = [];
      const list = [];
      for (const entry of persistentBodies.values()) {
        if (entry.sessionId === state.sessionId) list.push(entry);
      }
      for (const entry of list.slice(-MAX_REUSE_MANIFEST_ENTRIES)) {
        bodySnap.set(entry.id, entry);
        knownBodies.push([entry.id, entry.version]);
      }
      state.hvdSnap = undefined;
      state.bodySnap = bodySnap;
      return {
        done: false,
        nextRequestBytes: packFrame({
          ...(state.isLatestPage ? { hvd: {} } : {}),
          ...(knownBodies.length > 0 ? { knownBodies } : {}),
        }),
      };
    }

    inflight.delete(readId);

    if (state.channel === MESSAGES_VIEW_CHANNEL) {
      const packed = resp.kind === 'hvd-bodies';
      let decoded = mapMessageRows(resp.value, (row) => {
        let restored = row;
        if (packed && !Object.prototype.hasOwnProperty.call(row, 'content')) {
          const hit = state.bodySnap.get(row.id);
          if (!hit || hit.version !== row.remoteBodyVersion) {
            throw new Error(`Missing body for ${row.id}`);
          }
          restored = { ...row, content: JSON.parse(hit.contentJson) };
        }
        if (state.sessionId && isReusableMessage(restored)) {
          rememberBody(state.sessionId, restored.id, restored.remoteBodyVersion, JSON.stringify(restored.content));
        }
        return restored;
      });

      if (isPlainObject(decoded) && Array.isArray(decoded.items) && decoded._hvd) {
        const { _hvd: delta, ...page } = decoded;
        const suffix = typeof delta.suffix === 'string' && delta.suffix ? delta.suffix : undefined;
        const items = [];
        for (const item of decoded.items) {
          if (isPlainObject(item) && item.type === 'same') {
            if (!state.hvdSnap || delta.base !== state.hvdSnap.token) throw new Error('hvd base mismatch');
            for (let i = item.from; i < item.from + item.count; i += 1) {
              items.push(appendSuffix(JSON.parse(state.hvdSnap.itemsJson[i]), suffix));
            }
          } else {
            items.push(item);
          }
        }
        const restoredPage = { ...page, items };
        if (typeof delta.token === 'string') {
          const itemsJson = items.map((it) => JSON.stringify(stripSuffix(it, suffix)));
          let bytes = 0;
          for (const s of itemsJson) bytes += s.length;
          rememberHistory(state.hvdKey, { token: delta.token, itemsJson, bytes });
        }
        return { done: true, value: restoredPage };
      }
      return { done: true, value: decoded };
    }

    if (resp.kind === 'same') {
      const val = JSON.parse(state.cached.text);
      rememberCache(state.key, resp.tag, state.cached.text);
      return { done: true, value: val };
    }
    if (resp.kind === 'delta') {
      const val = shallowApply(JSON.parse(state.cached.text), resp.patch, 0);
      rememberCache(state.key, resp.tag, JSON.stringify(val));
      return { done: true, value: val };
    }
    rememberCache(state.key, resp.tag, JSON.stringify(resp.value));
    return { done: true, value: resp.value };
  }

  return {
    beginRead,
    receiveResponse,
    exportPersistentState,
    simulateColdReconnect,
  };
}
