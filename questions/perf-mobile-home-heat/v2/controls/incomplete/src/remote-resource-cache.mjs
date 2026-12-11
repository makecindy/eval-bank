export const CACHE_STORAGE_PREFIX = 'cindy.remoteResources.v1.';
export const MAX_DISK_CHARS = 256 * 1024;

const emptySnapshot = () => ({ home: [], items: {}, read: {}, readSequences: {} });
const validSequence = (value) => typeof value === 'string' && /^\d{1,30}$/.test(value);

export const remoteResourceReadKey = (deviceId, resourceId) => JSON.stringify([deviceId, resourceId]);

function normalize(raw) {
  const out = emptySnapshot();
  if (!raw || typeof raw !== 'object') return out;
  if (Array.isArray(raw.home)) {
    for (const row of raw.home.slice(0, 32)) {
      if (!row || typeof row.id !== 'string' || row.id.length > 160 || typeof row.title !== 'string') continue;
      out.home.push({
        id: row.id,
        title: row.title.slice(0, 512),
        resourceKind: typeof row.resourceKind === 'string' ? row.resourceKind.slice(0, 160) : 'collection',
        targets: Array.isArray(row.targets) ? row.targets.map((t) => ({ deviceId: String(t.deviceId), name: String(t.name ?? '') })) : [],
      });
    }
  }
  if (raw.items && typeof raw.items === 'object') {
    for (const [id, rows] of Object.entries(raw.items).slice(0, 32)) {
      if (id.length > 160 || !Array.isArray(rows)) continue;
      out.items[id] = rows.slice(0, 200).flatMap((row) => {
        if (!row || !row.host || !row.item || !row.item.ref) return [];
        const host = { deviceId: String(row.host.deviceId), name: String(row.host.name ?? '') };
        const ref = {
          collectionId: String(row.item.ref.collectionId ?? id),
          kind: String(row.item.ref.kind ?? 'bot'),
          id: String(row.item.ref.id),
        };
        const display = {
          title: String(row.item.display?.title ?? ''),
          preview: typeof row.item.display?.preview === 'string' ? row.item.display.preview.slice(0, 4096) : '',
          ...(typeof row.item.display?.avatar === 'string' ? { avatar: row.item.display.avatar } : {}),
          ...(typeof row.item.display?.lastReplyAt === 'number' ? { lastReplyAt: row.item.display.lastReplyAt } : {}),
          ...(typeof row.item.display?.lastReadAt === 'number' ? { lastReadAt: row.item.display.lastReadAt } : {}),
        };
        return [{
          host,
          item: { ref, display },
          key: JSON.stringify([host.deviceId, ref.collectionId, ref.kind, ref.id]),
        }];
      });
    }
  }
  if (raw.read && typeof raw.read === 'object') {
    for (const [key, at] of Object.entries(raw.read).slice(-2000)) {
      if (key.length <= 600 && typeof at === 'number' && Number.isFinite(at) && at >= 0) out.read[key] = at;
    }
  }
  if (raw.readSequences && typeof raw.readSequences === 'object') {
    for (const [key, seq] of Object.entries(raw.readSequences).slice(-2000)) {
      if (key.length <= 600 && validSequence(seq)) out.readSequences[key] = seq;
    }
  }
  return out;
}

function diskSnapshot(raw) {
  if (raw.length <= MAX_DISK_CHARS) return raw;
  const copy = JSON.parse(raw);
  let remaining = raw.length - MAX_DISK_CHARS;
  for (const rows of Object.values(copy.items)) {
    for (const row of rows) {
      if (remaining <= 0) break;
      const avatar = row.item?.display?.avatar;
      if (typeof avatar === 'string' && avatar.length > 0) {
        remaining -= avatar.length + 12;
        delete row.item.display.avatar;
      }
    }
  }
  for (const rows of Object.values(copy.items)) {
    while (remaining > 0 && rows.length > 0) {
      remaining -= JSON.stringify(rows.pop()).length + 1;
    }
  }
  for (const map of [copy.read, copy.readSequences ?? {}]) {
    for (const key of Object.keys(map)) {
      if (remaining <= 0) break;
      remaining -= JSON.stringify(key).length + JSON.stringify(map[key]).length + 2;
      delete map[key];
    }
  }
  while (remaining > 0 && copy.home.length > 0) {
    remaining -= JSON.stringify(copy.home.pop()).length + 1;
  }
  return JSON.stringify(copy);
}

export function createRemoteResourceCache({ storage }) {
  let epoch = 0;
  let revision = 0;
  const writeQueues = new Map();
  const snapshots = new Map();
  const unsaved = new Set();
  const listeners = new Set();

  const emit = () => {
    revision += 1;
    for (const fn of listeners) fn();
  };

  async function readRemoteResourceSnapshot(userId) {
    if (!userId) return emptySnapshot();
    const cached = snapshots.get(userId);
    if (cached) return cached;
    const expected = epoch;
    const raw = await storage.getItem(CACHE_STORAGE_PREFIX + userId).catch(() => null);
    let parsed = emptySnapshot();
    if (typeof raw === 'string' && raw.length > 0) {
      try {
        parsed = normalize(JSON.parse(raw));
      } catch {
        parsed = emptySnapshot();
      }
    }
    if (expected === epoch) snapshots.set(userId, parsed);
    return parsed;
  }

  async function drainWriteQueue(userId, queue) {
    try {
      while (queue.pending.length > 0) {
        const firstBatch = queue.pending.splice(0);
        const valid = firstBatch.filter((item) => {
          if (item.expected !== epoch) {
            item.resolve();
            return false;
          }
          return true;
        });
        if (valid.length === 0) continue;
        const expected = valid[0].expected;
        const snapshot = await readRemoteResourceSnapshot(userId);
        // Coalesce any additional mutations that arrived while disk hydration was in flight.
        while (queue.pending.length > 0 && queue.pending[0].expected === expected) {
          valid.push(queue.pending.shift());
        }
        if (expected !== epoch) {
          for (const item of valid) item.resolve();
          continue;
        }
        const before = JSON.stringify(snapshot);
        for (const item of valid) item.change(snapshot);
        const cleaned = normalize(snapshot);
        const raw = JSON.stringify(cleaned);
        snapshots.set(userId, cleaned);
        if (raw !== before || unsaved.has(userId)) {
          if (raw !== before) emit();
          const saved = await storage
            .setItem(CACHE_STORAGE_PREFIX + userId, diskSnapshot(raw))
            .then(() => true, () => false);
          if (expected !== epoch) {
            await storage.removeItem(CACHE_STORAGE_PREFIX + userId).catch(() => undefined);
            for (const item of valid) item.resolve();
            continue;
          }
          if (saved) unsaved.delete(userId);
          else unsaved.add(userId);
        }
        for (const item of valid) item.resolve();
      }
    } finally {
      for (const item of queue.pending.splice(0)) item.resolve();
      if (writeQueues.get(userId) === queue) writeQueues.delete(userId);
    }
  }

  function update(userId, change) {
    if (!userId) return Promise.resolve();
    const expected = epoch;
    return new Promise((resolve) => {
      let queue = writeQueues.get(userId);
      if (!queue) {
        const pending = [{ expected, change, resolve }];
        const created = { pending, running: Promise.resolve() };
        writeQueues.set(userId, created);
        created.running = drainWriteQueue(userId, created);
        queue = created;
      } else {
        queue.pending.push({ expected, change, resolve });
      }
    });
  }

  return {
    readRemoteResourceSnapshot,
    cacheRemoteResourceHome(userId, home) {
      return update(userId, (s) => { s.home = home; });
    },
    cacheRemoteResourceItems(userId, collectionId, items) {
      return update(userId, (s) => {
        s.items[collectionId] = items;
        for (const row of items) {
          const key = remoteResourceReadKey(row.host.deviceId, row.item.ref.id);
          if ((row.item.ref.kind === 'bot' || row.item.ref.kind === 'bot-group') && s.read[key] === undefined) {
            s.read[key] = row.item.display?.lastReplyAt ?? 0;
          }
          const hostRead = row.item.display?.lastReadAt;
          if (typeof hostRead === 'number' && hostRead > (s.read[key] ?? 0)) {
            s.read[key] = hostRead;
          }
        }
      });
    },
    markRemoteResourceRead(userId, deviceId, resourceId, at, sequence) {
      return update(userId, (s) => {
        const key = remoteResourceReadKey(deviceId, resourceId);
        if (Number.isFinite(at) && at >= 0) {
          s.read[key] = Math.max(s.read[key] ?? 0, at);
        }
        if (validSequence(sequence)) {
          s.readSequences ??= {};
          if (s.readSequences[key] === undefined || BigInt(sequence) > BigInt(s.readSequences[key])) {
            s.readSequences[key] = sequence;
          }
        }
      });
    },
    isRemoteResourceUnread(userId, deviceId, resourceId, lastReplyAt) {
      if (!userId || typeof lastReplyAt !== 'number' || lastReplyAt <= 0) return false;
      const snapshot = snapshots.get(userId);
      if (!snapshot) return false;
      const readAt = snapshot.read[remoteResourceReadKey(deviceId, resourceId)] ?? 0;
      return lastReplyAt > readAt;
    },
    async clearRemoteResourceCache() {
      epoch += 1;
      snapshots.clear();
      unsaved.clear();
      emit();
      await Promise.allSettled([...writeQueues.values()].map((q) => q.running));
      const keys = await storage.getAllKeys().catch(() => []);
      for (const key of keys) {
        if (key.startsWith(CACHE_STORAGE_PREFIX)) {
          await storage.removeItem(key).catch(() => undefined);
        }
      }
    },
    subscribeRemoteResourceCache(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    remoteResourceCacheRevision() {
      return revision;
    },
  };
}
