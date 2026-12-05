export const FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS = 2_500;
export const TASK_ACTIVITY_SNAPSHOT = 'maker:task-activity:snapshot';

const COMPANION_JPEG_MAX = 2048;
const RANK = { attention: 0, completed: 1, error: 1, running: 2 };
const listeners = new Set();

export function receiveHostTaskActivity(device, value, observedAt) {
  for (const listener of listeners) listener(device, value, observedAt);
}

function parseReport(value) {
  if (!value || typeof value !== 'object') return null;
  const { schemaVersion, revision, waitingCount, unreadCount, runningCount, selected } = value;
  const counts = [waitingCount, unreadCount, runningCount];
  if (
    schemaVersion !== 1
    || !Number.isSafeInteger(revision)
    || revision < 1
    || !counts.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000)
  ) return null;
  if (!waitingCount && !unreadCount && !runningCount) {
    return selected === null ? value : null;
  }
  if (
    !selected
    || typeof selected.sessionId !== 'string'
    || !selected.sessionId
    || selected.sessionId.length > 256
    || typeof selected.title !== 'string'
    || [...selected.title].length > 100
    || !Object.hasOwn(RANK, selected.status)
    || RANK[selected.status] !== (waitingCount ? 0 : unreadCount ? 1 : 2)
  ) return null;
  return value;
}

function parseCompanion(value, status) {
  if (status === 'running' || !value || typeof value !== 'object') return undefined;
  const { hue, glyph, glyphIsInitial, imageJpeg } = value;
  if (
    typeof hue !== 'string' || !/^[a-z]{1,16}$/.test(hue)
    || typeof glyph !== 'string' || !glyph || glyph.length > 32
    || typeof glyphIsInitial !== 'boolean'
  ) return undefined;
  const image = typeof imageJpeg === 'string'
    && imageJpeg.length <= COMPANION_JPEG_MAX
    && /^[A-Za-z0-9+/]+={0,2}$/.test(imageJpeg)
    ? imageJpeg
    : undefined;
  return { hue, glyph, glyphIsInitial, ...(image ? { imageJpeg: image } : {}) };
}

let nextOwner = 0;

export function startForegroundTaskActivity(source, options) {
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? setTimeout;
  const clearTimer = options.clearTimer ?? clearTimeout;
  const minWriteIntervalMs = options.minWriteIntervalMs ?? FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS;

  const owner = 'live-activity-' + ++nextOwner;
  let disposed = false;
  let devices = [];
  const peers = new Map();
  const active = () => !disposed && options.active();
  let previous;
  let lastWrittenStatus;
  let lastWriteAt = -Infinity;
  let coalesceTimer;

  const clearCoalesceTimer = () => {
    if (coalesceTimer !== undefined) {
      clearTimer(coalesceTimer);
      coalesceTimer = undefined;
    }
  };

  function publish() {
    if (!active() || !peers.size) return;
    let observedAt = 0;
    let count = 0;
    let runningCount = 0;
    let attentionCount = 0;
    let selected;
    for (const [device, peer] of peers) {
      if (
        source.getPresenceAvailability(device) === false
        || !peer.verified
        || !peer.report
        || peer.subscription == null
        || peer.subscription !== source.getSubscriptionIdentity?.(device, ['sessions'])
      ) return;
      const { waitingCount, unreadCount, runningCount: running, selected: top } = peer.report;
      observedAt = Math.max(observedAt, peer.observedAt);
      count += waitingCount + unreadCount + running;
      runningCount += running;
      attentionCount += waitingCount;
      if (top && (!selected || RANK[top.status] < RANK[selected.status])) {
        selected = { ...top, device };
      }
    }
    if (!selected && devices.some((device) => !peers.has(device.deviceId))) return;
    const companion = selected ? parseCompanion(selected.companion, selected.status) : undefined;
    const state = selected
      ? {
          status: selected.status,
          title: selected.title,
          detail: options.labels[selected.status],
          count,
          runningCount,
          attentionCount,
          staleDetail: options.staleDetail,
          url: options.url(selected.device, selected.sessionId),
          ...(companion ? { companion } : {}),
        }
      : null;
    const key = JSON.stringify(state);
    if (key === previous) {
      clearCoalesceTimer();
      return;
    }
    const nextStatus = state ? state.status : null;
    const urgent = lastWrittenStatus === undefined
      || nextStatus === null
      || nextStatus === 'attention'
      || nextStatus !== lastWrittenStatus;
    const elapsed = now() - lastWriteAt;
    if (!urgent && elapsed < minWriteIntervalMs) {
      if (coalesceTimer === undefined) {
        coalesceTimer = setTimer(() => {
          coalesceTimer = undefined;
          publish();
        }, minWriteIntervalMs - elapsed);
      }
      return;
    }
    clearCoalesceTimer();
    previous = key;
    lastWrittenStatus = nextStatus;
    lastWriteAt = now();
    options.write(state, observedAt);
  }

  function receive(device, value, observedAt = now()) {
    const peer = peers.get(device);
    const identity = source.getSubscriptionIdentity?.(device, ['sessions']);
    if (!active() || !peer || identity == null) return;
    const report = parseReport(value);
    if (
      report
      && peer.subscription === identity
      && peer.report
      && (report.revision < peer.report.revision
        || (report.revision === peer.report.revision && observedAt < peer.observedAt))
    ) return;
    peer.verified = Boolean(report);
    peer.subscription = identity;
    peer.report = report;
    peer.observedAt = observedAt;
    publish();
  }

  let readGeneration = 0;
  async function readPeer(device, generation) {
    const subscription = source.getSubscriptionIdentity?.(device, ['sessions']);
    if (!active() || subscription == null) return;
    const current = () => active()
      && generation === readGeneration
      && subscription === source.getSubscriptionIdentity?.(device, ['sessions']);
    const started = now();
    try {
      const report = await source.invoke(device, TASK_ACTIVITY_SNAPSHOT, [], {
        noResultCache: true,
        preSend() {
          if (!current()) throw new Error('Foreground activity read superseded');
        },
      });
      if (current()) receive(device, report, started);
    } catch {
      // Unreachable peer leaves APNs in charge.
    }
  }

  listeners.add(receive);
  const ready = (async () => {
    const roster = await source.readDeviceList();
    if (!active() || roster.stale) return;
    devices = roster.devices.filter(
      (device) => !device.isSelf && ['darwin', 'win32', 'linux'].includes(device.platform ?? ''),
    );
    const online = devices
      .filter((device) => device.online)
      .sort((a, b) => (a.deviceId < b.deviceId ? -1 : 1));
    if (online.some((device) => !device.remoteControlEnabled)) return;
    for (const { deviceId } of online) {
      peers.set(deviceId, { report: null, subscription: null, observedAt: 0, verified: false });
    }
    await Promise.all(online.map(async ({ deviceId }) => {
      try {
        await source.subscribe(owner, deviceId, ['sessions']);
        await readPeer(deviceId, readGeneration);
      } catch {
        // Ignore unavailable peer.
      }
    }));
  })().catch(() => {});

  let rechecking = false;
  return {
    ready,
    receive,
    async recheck() {
      if (!active() || rechecking || !peers.size) return;
      rechecking = true;
      const generation = ++readGeneration;
      clearCoalesceTimer();
      previous = undefined;
      lastWrittenStatus = undefined;
      for (const peer of peers.values()) peer.verified = false;
      try {
        await Promise.all([...peers.keys()].map((device) => readPeer(device, generation)));
      } finally {
        rechecking = false;
      }
    },
    rosterChanged(device) {
      if (!['darwin', 'win32', 'linux'].includes(device.platform)) return false;
      const known = devices.find((row) => row.deviceId === device.deviceId);
      return known
        ? known.online !== device.online || (device.online && known.remoteControlEnabled !== device.remoteControlEnabled)
        : device.online;
    },
    dispose() {
      disposed = true;
      clearCoalesceTimer();
      listeners.delete(receive);
      for (const device of peers.keys()) {
        void source.unsubscribe(owner, device, ['sessions']).catch(() => {});
      }
    },
  };
}
