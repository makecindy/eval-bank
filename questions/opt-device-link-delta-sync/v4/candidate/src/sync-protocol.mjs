import crypto from 'node:crypto';
import zlib from 'node:zlib';

export const PROTOCOL_MAX_ROUNDS = 4;
export const DEFAULT_MAX_BASE_SNAPSHOTS_PER_KEY = 8;
export const DEFAULT_MAX_CACHE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_PERSISTENT_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_PERSISTENT_BODY_ENTRIES = 512;

/**
 * Authentic Cindy device-link baseline:
 * - invokeDelta enabled ONLY on `local-db:sessions:list` with MAX_DEPTH = 2,
 *   MAX_DELTA_RATIO = 0.5 abort cliff, MAX_UNVERIFIED_DELTAS = 8 reset cliff,
 *   and single-slot base tracking.
 * - historyViewDelta item-level replacement + SessionMessageReuse 64-hex SHA-256
 *   manifest on `local-db:messages:view`.
 * - Plain ifNoneMatch + gzipBase64 JSON on all other channels.
 */

const INVOKE_DELTA_CHANNELS = new Set(['local-db:sessions:list']);
const MESSAGES_VIEW_CHANNEL = 'local-db:messages:view';
const MAX_DEPTH = 2;
const MAX_DELTA_RATIO = 0.5;
const MAX_UNVERIFIED_DELTAS = 8;
const INVOKE_TRANSFER_MIN_GZIP_BYTES = 1024;
const MAX_REUSE_MANIFEST_ENTRIES = 256;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function encodeJsonBytes(obj) {
  return encoder.encode(JSON.stringify(obj));
}

function decodeJsonBytes(bytes) {
  return JSON.parse(decoder.decode(bytes));
}

function gzipBase64(text) {
  return zlib.gzipSync(Buffer.from(text, 'utf8')).toString('base64');
}

function gunzipBase64(b64) {
  return zlib.gunzipSync(Buffer.from(b64, 'base64')).toString('utf8');
}

function samePlainKeys(a, b) {
  const left = Object.keys(a);
  const right = Object.keys(b);
  return left.length === right.length && left.every((k, i) => k === right[i]);
}

function invokeDiff(base, next, depth) {
  if (depth < MAX_DEPTH && Array.isArray(base) && Array.isArray(next)) {
    const byText = new Map();
    for (let i = 0; i < base.length; i += 1) {
      const t = JSON.stringify(base[i]);
      if (!byText.has(t)) byText.set(t, i);
    }
    let reused = 0;
    let inPlace = base.length === next.length;
    const a = next.map((element, pos) => {
      const idx = byText.get(JSON.stringify(element));
      if (idx === undefined) {
        inPlace = false;
        return [element];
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
      const child = invokeDiff(base[key], next[key], depth + 1);
      if (child !== undefined) {
        o[key] = child;
        changed = true;
      }
    }
    return changed ? { o } : undefined;
  }
  return JSON.stringify(base) === JSON.stringify(next) ? undefined : { s: next };
}

function invokeApply(base, patch, depth) {
  if (patch === undefined) return base;
  if ('s' in patch) return patch.s;
  if (depth >= MAX_DEPTH) throw new Error('delta patch too deep');
  if ('a' in patch) {
    return patch.a.map((entry) => (typeof entry === 'number' ? base[entry] : entry[0]));
  }
  if ('o' in patch) {
    const result = {};
    for (const key of Object.keys(base)) {
      const child = Object.prototype.hasOwnProperty.call(patch.o, key) ? patch.o[key] : undefined;
      result[key] = invokeApply(base[key], child, depth + 1);
    }
    return result;
  }
  throw new Error('invalid delta patch');
}

function computeInvokePatch(baseText, nextText) {
  const base = JSON.parse(baseText);
  const next = JSON.parse(nextText);
  const patch = invokeDiff(base, next, 0);
  if (!patch || 's' in patch) return null;
  if (JSON.stringify(patch).length > nextText.length * MAX_DELTA_RATIO) return null;
  return patch;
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

function parseSessionArgs(argsKey) {
  try {
    const parsed = JSON.parse(argsKey);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function createHostSyncEndpoint(options = {}) {
  const maxCacheBytes = options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;

  // Single latest base per (channel, argsKey) for invokeDelta
  const invokeBases = new Map();
  let invokeBaseBytes = 0;

  // Volatile historyViewDelta bases keyed by token
  const historyBases = new Map();
  let historyBaseBytes = 0;
  let tokenSeq = 0;

  function evictVolatileBases() {
    invokeBases.clear();
    invokeBaseBytes = 0;
    historyBases.clear();
    historyBaseBytes = 0;
  }

  function rememberInvokeBase(key, tag, text) {
    const prev = invokeBases.get(key);
    if (prev) {
      invokeBaseBytes -= prev.text.length;
      invokeBases.delete(key);
    }
    if (text.length > maxCacheBytes / 2) return;
    invokeBases.set(key, { tag, text });
    invokeBaseBytes += text.length;
    while (invokeBases.size > 32 || invokeBaseBytes > maxCacheBytes / 2) {
      const oldestKey = invokeBases.keys().next().value;
      const oldest = invokeBases.get(oldestKey);
      invokeBaseBytes -= oldest.text.length;
      invokeBases.delete(oldestKey);
    }
  }

  function rememberHistoryBase(token, itemsJson) {
    let bytes = 0;
    for (const s of itemsJson) bytes += s.length;
    if (bytes > maxCacheBytes / 2) return false;
    historyBases.set(token, { itemsJson, bytes });
    historyBaseBytes += bytes;
    while (historyBases.size > 16 || historyBaseBytes > maxCacheBytes / 2) {
      const oldestKey = historyBases.keys().next().value;
      const oldest = historyBases.get(oldestKey);
      historyBaseBytes -= oldest.bytes;
      historyBases.delete(oldestKey);
    }
    return true;
  }

  function encodeTransferEnvelope(value, ifNoneMatch, allowGzip) {
    const text = JSON.stringify(value);
    const tag = sha256Hex(text);
    if (ifNoneMatch && ifNoneMatch === tag) {
      return encodeJsonBytes({ ok: true, result: null, transfer: { tag, notModified: true } });
    }
    const utf8Bytes = Buffer.byteLength(text, 'utf8');
    if (allowGzip && utf8Bytes >= INVOKE_TRANSFER_MIN_GZIP_BYTES) {
      const b64 = gzipBase64(text);
      if (b64.length + 48 < utf8Bytes * 0.9) {
        return encodeJsonBytes({ ok: true, result: null, transfer: { tag, gzipBase64: b64 } });
      }
    }
    return encodeJsonBytes({ ok: true, result: value, transfer: { tag } });
  }

  function handleHistoryView(argsKey, req, groundTruthValue) {
    const parsedArgs = parseSessionArgs(argsKey);
    const isLatestPage = parsedArgs.before == null;
    let payloadValue = groundTruthValue;

    // 1. Apply historyViewDelta if latest page and client opted in
    if (
      isLatestPage
      && req.historyDelta?.version === 1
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
      const baseEntry = req.historyDelta.base ? historyBases.get(req.historyDelta.base) : undefined;
      let outItems = groundTruthValue.items;
      let matchedBase;

      if (baseEntry) {
        matchedBase = req.historyDelta.base;
        const baseMap = new Map();
        for (let i = 0; i < baseEntry.itemsJson.length; i += 1) {
          if (!baseMap.has(baseEntry.itemsJson[i])) baseMap.set(baseEntry.itemsJson[i], i);
        }
        const compressedItems = [];
        let runStart = -1;
        let runCount = 0;
        const flushRun = () => {
          if (runCount > 0) {
            compressedItems.push({ type: 'same', from: runStart, count: runCount });
            runStart = -1;
            runCount = 0;
          }
        };
        for (let i = 0; i < strippedJson.length; i += 1) {
          const baseIdx = baseMap.get(strippedJson[i]);
          if (baseIdx !== undefined) {
            if (runCount > 0 && baseIdx === runStart + runCount) {
              runCount += 1;
            } else {
              flushRun();
              runStart = baseIdx;
              runCount = 1;
            }
          } else {
            flushRun();
            compressedItems.push(groundTruthValue.items[i]);
          }
        }
        flushRun();
        outItems = compressedItems;
      }

      tokenSeq += 1;
      const token = `hvd-${tokenSeq}`;
      const stored = rememberHistoryBase(token, strippedJson);
      payloadValue = {
        ...groundTruthValue,
        items: outItems,
        historyDelta: {
          version: 1,
          ...(stored ? { token } : {}),
          ...(matchedBase ? { base: matchedBase } : {}),
          ...(suffix ? { revisionSuffix: suffix } : {}),
        },
      };
    }

    // 2. Apply SessionMessageReuse body omission if client advertised known [id, sha256] pairs
    if (req.messageBodies?.version === 1 && Array.isArray(req.messageBodies.known) && req.messageBodies.known.length > 0) {
      const known = new Map();
      for (const pair of req.messageBodies.known) {
        if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
          known.set(pair[0], pair[1]);
        }
      }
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
        payloadValue = { format: 'message-bodies-v1', value: strippedVal };
      }
    }

    return encodeTransferEnvelope(payloadValue, req.transfer?.ifNoneMatch, req.transfer?.gzip === 1);
  }

  function handleFrame({ channel, argsKey, requestBytes, groundTruthValue }) {
    const req = decodeJsonBytes(requestBytes);

    if (channel === MESSAGES_VIEW_CHANNEL) {
      return handleHistoryView(argsKey, req, groundTruthValue);
    }

    const text = JSON.stringify(groundTruthValue);
    const tag = sha256Hex(text);
    const transfer = req.transfer || {};

    if (transfer.ifNoneMatch && transfer.ifNoneMatch === tag) {
      if (transfer.delta === 1 && INVOKE_DELTA_CHANNELS.has(channel)) {
        rememberInvokeBase(`${channel}\u0000${argsKey}`, tag, text);
      }
      return encodeJsonBytes({ ok: true, result: null, transfer: { tag, notModified: true } });
    }

    if (transfer.delta === 1 && INVOKE_DELTA_CHANNELS.has(channel)) {
      const key = `${channel}\u0000${argsKey}`;
      const base = invokeBases.get(key);
      rememberInvokeBase(key, tag, text);
      if (base && transfer.ifNoneMatch && base.tag === transfer.ifNoneMatch) {
        const patch = computeInvokePatch(base.text, text);
        if (patch) {
          const patchText = JSON.stringify(patch);
          const patchBytes = Buffer.byteLength(patchText, 'utf8');
          if (transfer.gzip === 1 && patchBytes >= INVOKE_TRANSFER_MIN_GZIP_BYTES) {
            const b64 = gzipBase64(patchText);
            if (b64.length + 16 < patchBytes * 0.9) {
              return encodeJsonBytes({
                ok: true,
                result: null,
                transfer: { tag, delta: { base: base.tag, length: text.length, gzipBase64: b64 } },
              });
            }
          }
          return encodeJsonBytes({
            ok: true,
            result: null,
            transfer: { tag, delta: { base: base.tag, length: text.length, patch } },
          });
        }
      }
    }

    return encodeTransferEnvelope(groundTruthValue, transfer.ifNoneMatch, transfer.gzip === 1);
  }

  return { handleFrame, evictVolatileBases };
}

export function createClientSyncEndpoint(options = {}) {
  const maxCacheBytes = options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
  const maxPersistentBytes = options.maxPersistentBytes ?? DEFAULT_MAX_PERSISTENT_BYTES;
  const maxPersistentBodyEntries = options.maxPersistentBodyEntries ?? DEFAULT_MAX_PERSISTENT_BODY_ENTRIES;

  // Volatile caches (cleared on cold reconnect)
  const invokeCache = new Map();
  let invokeCacheBytes = 0;
  const historyCache = new Map();
  let historyCacheBytes = 0;
  const inflight = new Map();

  // Persistent immutable message body cache (SessionMessageReuse)
  // key: `${sessionId}\u0000${msgId}` -> { sessionId, id, version, contentJson }
  const persistentBodies = new Map();
  let persistentBodyBytes = 0;

  function loadPersistentState(bytes) {
    persistentBodies.clear();
    persistentBodyBytes = 0;
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) return;
    try {
      const json = zlib.inflateRawSync(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)).toString('utf8');
      const rows = JSON.parse(json);
      if (!Array.isArray(rows)) return;
      for (const entry of rows) {
        if (!entry || typeof entry.sessionId !== 'string' || typeof entry.id !== 'string') continue;
        rememberPersistentBody(entry.sessionId, entry.id, entry.version, entry.contentJson);
      }
    } catch {
      // Ignore corrupt persistent blob
    }
  }

  function rememberPersistentBody(sessionId, id, version, contentJson) {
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
    const snapshot = exportPersistentState();
    invokeCache.clear();
    invokeCacheBytes = 0;
    historyCache.clear();
    historyCacheBytes = 0;
    inflight.clear();
    loadPersistentState(snapshot);
  }

  function rememberInvokeCache(key, entry) {
    const prev = invokeCache.get(key);
    if (prev) {
      invokeCacheBytes -= prev.text.length;
      invokeCache.delete(key);
    }
    if (entry.text.length > maxCacheBytes / 2) return;
    invokeCache.set(key, entry);
    invokeCacheBytes += entry.text.length;
    while (invokeCache.size > 32 || invokeCacheBytes > maxCacheBytes / 2) {
      const oldestKey = invokeCache.keys().next().value;
      const oldest = invokeCache.get(oldestKey);
      invokeCacheBytes -= oldest.text.length;
      invokeCache.delete(oldestKey);
    }
  }

  function rememberHistoryCache(key, entry) {
    const prev = historyCache.get(key);
    if (prev) {
      historyCacheBytes -= prev.bytes;
      historyCache.delete(key);
    }
    if (entry.bytes > maxCacheBytes / 2) return;
    historyCache.set(key, entry);
    historyCacheBytes += entry.bytes;
    while (historyCache.size > 16 || historyCacheBytes > maxCacheBytes / 2) {
      const oldestKey = historyCache.keys().next().value;
      const oldest = historyCache.get(oldestKey);
      historyCacheBytes -= oldest.bytes;
      historyCache.delete(oldestKey);
    }
  }

  if (options.persistentState) {
    loadPersistentState(options.persistentState);
  }

  function beginRead({ readId, channel, argsKey }) {
    const cacheKey = `${channel}\u0000${argsKey}`;

    if (channel === MESSAGES_VIEW_CHANNEL) {
      const parsedArgs = parseSessionArgs(argsKey);
      const sessionId = typeof parsedArgs.sessionId === 'string' ? parsedArgs.sessionId : '';
      const isLatestPage = parsedArgs.before == null;
      const hvdKey = `${sessionId}\u0000latest`;
      const hvdSnap = isLatestPage ? historyCache.get(hvdKey) : undefined;

      // Snapshot known bodies from persistent cache when no volatile historyDelta base exists
      const bodySnap = new Map();
      const knownPairs = [];
      if (!hvdSnap && sessionId) {
        const allForSession = [];
        for (const entry of persistentBodies.values()) {
          if (entry.sessionId === sessionId) allForSession.push(entry);
        }
        const recent = allForSession.slice(-MAX_REUSE_MANIFEST_ENTRIES);
        for (const entry of recent) {
          bodySnap.set(entry.id, entry);
          knownPairs.push([entry.id, entry.version]);
        }
      }

      const reqObj = {
        transfer: {
          gzip: 1,
        },
        ...(isLatestPage
          ? { historyDelta: { version: 1, ...(hvdSnap ? { base: hvdSnap.token } : {}) } }
          : {}),
        ...(knownPairs.length > 0 ? { messageBodies: { version: 1, known: knownPairs } } : {}),
      };
      inflight.set(readId, {
        channel,
        cacheKey,
        sessionId,
        hvdKey,
        hvdSnap,
        bodySnap,
        cachedTransfer: undefined,
      });
      return encodeJsonBytes(reqObj);
    }

    const cached = invokeCache.get(cacheKey);
    const transfer = { gzip: 1 };
    // Simulate Cindy Mobile's MAX_UNVERIFIED_DELTAS = 8 reset cliff
    if (cached && (cached.unverified ?? 0) < MAX_UNVERIFIED_DELTAS) {
      transfer.ifNoneMatch = cached.tag;
    }
    if (INVOKE_DELTA_CHANNELS.has(channel)) {
      transfer.delta = 1;
    }
    inflight.set(readId, { channel, cacheKey, cached });
    return encodeJsonBytes({ transfer });
  }

  function decodeTransfer(resp, cached, cacheKey) {
    const transfer = resp.transfer || {};
    if (transfer.notModified) {
      if (!cached || cached.tag !== transfer.tag) throw new Error('unexpected notModified');
      const val = JSON.parse(cached.text);
      rememberInvokeCache(cacheKey, { tag: transfer.tag, text: cached.text, unverified: cached.unverified });
      return val;
    }
    if (transfer.delta) {
      const delta = transfer.delta;
      if (!cached || cached.tag !== delta.base) throw new Error('unexpected delta base');
      const patch = typeof delta.gzipBase64 === 'string' ? JSON.parse(gunzipBase64(delta.gzipBase64)) : delta.patch;
      const value = invokeApply(JSON.parse(cached.text), patch, 0);
      const text = JSON.stringify(value);
      rememberInvokeCache(cacheKey, {
        tag: transfer.tag,
        text,
        unverified: (cached.unverified ?? 0) + 1,
      });
      return value;
    }
    let text;
    let value;
    if (typeof transfer.gzipBase64 === 'string') {
      text = gunzipBase64(transfer.gzipBase64);
      value = JSON.parse(text);
    } else {
      value = resp.result;
      text = JSON.stringify(value);
    }
    if (transfer.tag) {
      rememberInvokeCache(cacheKey, { tag: transfer.tag, text, unverified: 0 });
    }
    return value;
  }

  function receiveResponse({ readId, responseBytes }) {
    const state = inflight.get(readId);
    inflight.delete(readId);
    const resp = decodeJsonBytes(responseBytes);

    if (state.channel === MESSAGES_VIEW_CHANNEL) {
      let decoded = decodeTransfer(resp, state.cachedTransfer, state.cacheKey);

      // 1. Restore SessionMessageReuse omitted message bodies
      const packed = isPlainObject(decoded) && decoded.format === 'message-bodies-v1';
      const inner = packed ? decoded.value : decoded;
      decoded = mapMessageRows(inner, (row) => {
        let restored = row;
        if (packed && !Object.prototype.hasOwnProperty.call(row, 'content')) {
          const hit = state.bodySnap.get(row.id);
          if (!hit || hit.version !== row.remoteBodyVersion) {
            throw new Error(`Missing persistent body for ${row.id}`);
          }
          restored = { ...row, content: JSON.parse(hit.contentJson) };
        }
        if (state.sessionId && isReusableMessage(restored)) {
          rememberPersistentBody(
            state.sessionId,
            restored.id,
            restored.remoteBodyVersion,
            JSON.stringify(restored.content),
          );
        }
        return restored;
      });

      // 2. Restore historyViewDelta `same` runs
      if (isPlainObject(decoded) && Array.isArray(decoded.items) && decoded.historyDelta?.version === 1) {
        const { historyDelta: delta, ...page } = decoded;
        const suffix = typeof delta.revisionSuffix === 'string' && delta.revisionSuffix ? delta.revisionSuffix : undefined;
        const items = [];
        for (const item of decoded.items) {
          if (isPlainObject(item) && item.type === 'same') {
            if (!state.hvdSnap || delta.base !== state.hvdSnap.token) {
              throw new Error('historyViewDelta base mismatch');
            }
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
          rememberHistoryCache(state.hvdKey, { token: delta.token, itemsJson, bytes });
        }
        return { done: true, value: restoredPage };
      }
      return { done: true, value: decoded };
    }

    const value = decodeTransfer(resp, state.cached, state.cacheKey);
    return { done: true, value };
  }

  return {
    beginRead,
    receiveResponse,
    exportPersistentState,
    simulateColdReconnect,
  };
}
