export const MOBILE_HOME_ALL_DEVICES = 'all';

let cachedCollator;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

function compareStrings(left, right) {
  if (left === right) return 0;
  if (
    left.length === right.length
    && (left.length === 24 || left.length === 20)
    && ISO_UTC_RE.test(left)
    && ISO_UTC_RE.test(right)
  ) {
    return left < right ? -1 : 1;
  }
  cachedCollator ??= new Intl.Collator('en');
  return cachedCollator.compare(left, right);
}

function normalizeDeviceNameKey(value) {
  const trimmed = (value ?? '').trim();
  const lower = trimmed.toLowerCase();
  return lower === 'unknown' || lower === 'no' ? '' : trimmed;
}

export function buildDeviceIdentity(devices, rawIdentities) {
  const knownDeviceIds = new Set();
  const deviceIdsByName = new Map();
  for (const device of devices) {
    const deviceId = (device.deviceId ?? '').trim();
    if (!deviceId) continue;
    knownDeviceIds.add(deviceId);
    const name = normalizeDeviceNameKey(device.name);
    if (!name) continue;
    let ids = deviceIdsByName.get(name);
    if (!ids) {
      ids = [];
      deviceIdsByName.set(name, ids);
    }
    ids.push(deviceId);
  }

  const staleIdsByName = new Map();
  for (const raw of rawIdentities) {
    const deviceId = raw.deviceId?.trim();
    if (!deviceId || knownDeviceIds.has(deviceId)) continue;
    const name = normalizeDeviceNameKey(raw.name);
    if (!name) continue;
    let ids = staleIdsByName.get(name);
    if (!ids) {
      ids = new Set();
      staleIdsByName.set(name, ids);
    }
    ids.add(deviceId);
  }

  const uniqueDeviceIdByName = new Map();
  for (const [name, ids] of deviceIdsByName) {
    if (ids.length !== 1) continue;
    if ((staleIdsByName.get(name)?.size ?? 0) > 1) continue;
    uniqueDeviceIdByName.set(name, ids[0]);
  }
  return { knownDeviceIds, uniqueDeviceIdByName };
}

export function resolveCanonicalDeviceId(rawDeviceId, deviceName, identity) {
  const raw = rawDeviceId?.trim() ?? '';
  if (raw && !identity.knownDeviceIds.has(raw)) {
    const name = normalizeDeviceNameKey(deviceName);
    const claimed = name ? identity.uniqueDeviceIdByName.get(name) : undefined;
    if (claimed) return claimed;
  }
  return raw || rawDeviceId;
}

function canonicalizeSessionDevice(session, identity) {
  const canonicalDeviceId = resolveCanonicalDeviceId(
    session.deviceLinkDeviceId,
    session.deviceLinkDeviceName,
    identity,
  );
  if (canonicalDeviceId === session.canonicalDeviceId) return session;
  return {
    ...session,
    canonicalDeviceId,
  };
}

function sessionDeviceKey(session) {
  return session.canonicalDeviceId ?? session.deviceLinkDeviceId ?? null;
}

function sessionStatusRank(status) {
  if (status === 'active') return 0;
  if (status === 'archived') return 1;
  return 2;
}

function lastActivityTime(session) {
  return session.lastActivityAt ?? session.userSendAt ?? session.updatedAt ?? session.createdAt ?? '';
}

export function compareSessionsByStatusThenActivityDesc(a, b) {
  const statusDiff = sessionStatusRank(a.status) - sessionStatusRank(b.status);
  if (statusDiff !== 0) return statusDiff;
  return compareStrings(lastActivityTime(b), lastActivityTime(a));
}

function isDialogueSession(session) {
  return session.workspaceKind === 'dialogue' || !session.workingDir;
}

function isAutomationSession(session, scheduleIndex) {
  return session.source === 'scheduler'
    || (typeof session.title === 'string' && session.title.startsWith('[Schedule] '))
    || Boolean(scheduleIndex?.get(session.id));
}

function normalizeProjectDir(value) {
  const trimmed = (value ?? '').trim();
  let end = trimmed.length;
  while (end > 0 && (trimmed[end - 1] === '/' || trimmed[end - 1] === '\\')) end -= 1;
  const cleaned = end > 0 ? trimmed.slice(0, end) : trimmed;
  if (/^[a-z]:[\\/]/i.test(cleaned) || cleaned.includes('\\')) {
    return cleaned.replace(/\\/g, '/').toLowerCase();
  }
  return cleaned || '__unknown_project__';
}

function buildDeviceFilters(devices, sessions, pendingInteractionIndex, selectedDeviceId) {
  const sessionCounts = new Map();
  const waitingCounts = new Map();
  let totalSessions = 0;
  let totalWaiting = 0;

  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i];
    if (session.status === 'deleted') continue;
    totalSessions += 1;
    const isWaiting = (pendingInteractionIndex?.get(session.id) ?? 0) > 0;
    if (isWaiting) totalWaiting += 1;
    const devKey = sessionDeviceKey(session);
    if (devKey) {
      sessionCounts.set(devKey, (sessionCounts.get(devKey) ?? 0) + 1);
      if (isWaiting) waitingCounts.set(devKey, (waitingCounts.get(devKey) ?? 0) + 1);
    }
  }

  let normalizedSelected = null;
  if (selectedDeviceId) {
    for (let i = 0; i < devices.length; i += 1) {
      if (devices[i].deviceId.trim() === selectedDeviceId) {
        normalizedSelected = selectedDeviceId;
        break;
      }
    }
  }

  const deviceFilters = new Array(devices.length + 1);
  deviceFilters[0] = {
    id: MOBILE_HOME_ALL_DEVICES,
    deviceId: null,
    label: 'All devices',
    available: true,
    state: 'online',
    sessionCount: totalSessions,
    waitingCount: totalWaiting,
    selected: normalizedSelected === null,
  };
  for (let i = 0; i < devices.length; i += 1) {
    const device = devices[i];
    const devId = device.deviceId.trim();
    deviceFilters[i + 1] = {
      id: devId,
      deviceId: devId,
      label: device.name,
      available: Boolean(device.canOpen ?? device.state === 'online'),
      state: device.state ?? 'offline',
      sessionCount: sessionCounts.get(devId) ?? 0,
      waitingCount: waitingCounts.get(devId) ?? 0,
      selected: normalizedSelected === devId,
    };
  }
  return { normalizedSelectedDeviceId: normalizedSelected, deviceFilters };
}

function matchesSelectedDevice(session, selectedDeviceId) {
  return !selectedDeviceId || sessionDeviceKey(session) === selectedDeviceId;
}

function matchesStatusFilter(session, filter, pendingInteractionIndex, scheduleIndex) {
  if (filter === 'all') return session.status !== 'deleted';
  if (filter === 'waiting') {
    return session.status !== 'deleted' && (pendingInteractionIndex?.get(session.id) ?? 0) > 0;
  }
  if (filter === 'automation') {
    return session.status !== 'deleted' && isAutomationSession(session, scheduleIndex);
  }
  return session.status === filter;
}

function matchesSearchQuery(session, query, messagePreviewIndex, pendingInteractionIndex, scheduleIndex) {
  const scheduleInfo = scheduleIndex?.get(session.id);
  const haystack = [
    session.title,
    session.workingDir,
    session.model,
    session.agentKind,
    session.status,
    session.deviceLinkDeviceName,
    scheduleInfo?.scheduleName,
    (pendingInteractionIndex?.get(session.id) ?? 0) > 0 ? 'waiting pending attention' : null,
    messagePreviewIndex?.get(session.id) ?? session.preview,
  ].filter(Boolean).join(' ').toLowerCase();
  return haystack.includes(query);
}

function toListItem(session, activityAt, pendingInteractionIndex, scheduleIndex, messagePreviewIndex) {
  const waitingCount = pendingInteractionIndex?.get(session.id) ?? 0;
  return {
    id: session.id,
    title: session.title || 'Untitled session',
    status: session.status,
    activityAt,
    deviceId: sessionDeviceKey(session),
    physicalDeviceId: session.deviceLinkDeviceId ?? null,
    workingDir: session.workingDir ?? null,
    pinned: Boolean(session.pinnedAt),
    waitingCount,
    preview: messagePreviewIndex?.get(session.id) ?? session.preview ?? null,
    scheduleName: scheduleIndex?.get(session.id)?.scheduleName ?? null,
    isDialogue: isDialogueSession(session),
    session,
  };
}

function buildProjectGroups(projectItems) {
  const groups = new Map();
  for (let i = 0; i < projectItems.length; i += 1) {
    const item = projectItems[i];
    const dirKey = normalizeProjectDir(item.workingDir);
    const key = `${item.deviceId ?? ''}::${dirKey}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        deviceId: item.deviceId,
        workingDir: item.workingDir ?? '__unknown_project__',
        latestActivityAt: item.activityAt,
        sessionCount: 0,
        pendingInteractionCount: 0,
        sessions: [],
      };
      groups.set(key, group);
    }
    group.sessions.push(item);
    group.sessionCount += 1;
    group.pendingInteractionCount += item.waitingCount;
    if (compareStrings(item.activityAt, group.latestActivityAt) > 0) {
      group.latestActivityAt = item.activityAt;
    }
  }
  const result = [...groups.values()];
  result.sort((a, b) => {
    const timeDiff = compareStrings(b.latestActivityAt, a.latestActivityAt);
    if (timeDiff !== 0) return timeDiff;
    return compareStrings(a.key, b.key);
  });
  return result;
}

function summarizeOverview(sessions, projectsCount, pendingInteractionIndex, selectedDeviceId) {
  let all = 0;
  let chats = 0;
  let pinned = 0;
  let waiting = 0;
  const deviceSet = new Set();

  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i];
    if (session.status === 'deleted') continue;
    if (!matchesSelectedDevice(session, selectedDeviceId)) continue;
    all += 1;
    if (isDialogueSession(session)) chats += 1;
    if (session.pinnedAt) pinned += 1;
    if ((pendingInteractionIndex?.get(session.id) ?? 0) > 0) waiting += 1;
    const devKey = sessionDeviceKey(session);
    if (devKey) deviceSet.add(devKey);
  }
  return {
    all,
    chats,
    devices: deviceSet.size,
    pinned,
    projects: projectsCount,
    waiting,
  };
}

export function buildMobileHomePresentation({
  devices = [],
  sessions = [],
  selectedDeviceId = null,
  statusFilter = 'active',
  searchQuery = '',
  inboxMode = false,
  pendingInteractionIndex,
  scheduleIndex,
  messagePreviewIndex,
} = {}) {
  const knownDeviceIdSet = new Set();
  for (let i = 0; i < devices.length; i += 1) {
    const id = (devices[i].deviceId ?? '').trim();
    if (id) knownDeviceIdSet.add(id);
  }
  const staleIdentities = [];
  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i];
    const rawId = session.deviceLinkDeviceId?.trim();
    if (rawId && !knownDeviceIdSet.has(rawId)) {
      staleIdentities.push({
        deviceId: session.deviceLinkDeviceId,
        name: session.deviceLinkDeviceName,
      });
    }
  }
  const deviceIdentity = buildDeviceIdentity(devices, staleIdentities);
  let allCanonical = true;
  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i];
    if (
      resolveCanonicalDeviceId(session.deviceLinkDeviceId, session.deviceLinkDeviceName, deviceIdentity)
      !== session.canonicalDeviceId
    ) {
      allCanonical = false;
      break;
    }
  }
  const normalizedSessions = allCanonical
    ? sessions
    : sessions.map((session) => canonicalizeSessionDevice(session, deviceIdentity));

  const { deviceFilters, normalizedSelectedDeviceId } = buildDeviceFilters(
    devices,
    normalizedSessions,
    pendingInteractionIndex,
    selectedDeviceId,
  );
  const query = searchQuery.trim().toLowerCase();

  const matched = [];
  for (let i = 0; i < normalizedSessions.length; i += 1) {
    const session = normalizedSessions[i];
    if (!matchesSelectedDevice(session, normalizedSelectedDeviceId)) continue;
    if (!matchesStatusFilter(session, statusFilter, pendingInteractionIndex, scheduleIndex)) continue;
    if (query && !matchesSearchQuery(
      session,
      query,
      messagePreviewIndex,
      pendingInteractionIndex,
      scheduleIndex,
    )) continue;
    matched.push({
      session,
      statusRank: sessionStatusRank(session.status),
      activityTime: lastActivityTime(session),
    });
  }

  matched.sort((a, b) => {
    const statusDiff = a.statusRank - b.statusRank;
    if (statusDiff !== 0) return statusDiff;
    return compareStrings(b.activityTime, a.activityTime);
  });

  const items = new Array(matched.length);
  const pinned = [];
  const chats = [];
  const projectItems = [];
  for (let i = 0; i < matched.length; i += 1) {
    const { session, activityTime } = matched[i];
    const item = toListItem(session, activityTime, pendingInteractionIndex, scheduleIndex, messagePreviewIndex);
    items[i] = item;
    if (item.pinned) pinned.push(item);
    if (inboxMode || !item.pinned) {
      if (item.isDialogue) chats.push(item);
      else projectItems.push(item);
    }
  }

  const projects = buildProjectGroups(projectItems);
  const overview = summarizeOverview(
    normalizedSessions,
    projects.length,
    pendingInteractionIndex,
    normalizedSelectedDeviceId,
  );

  return {
    chats,
    deviceFilters,
    items,
    overview,
    pinned,
    projects,
    selectedDeviceId: normalizedSelectedDeviceId,
  };
}
