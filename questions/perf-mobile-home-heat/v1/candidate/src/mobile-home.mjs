export const MOBILE_HOME_ALL_DEVICES = 'all';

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
    const ids = deviceIdsByName.get(name) ?? [];
    ids.push(deviceId);
    deviceIdsByName.set(name, ids);
  }

  const staleIdsByName = new Map();
  for (const raw of rawIdentities) {
    const deviceId = raw.deviceId?.trim();
    if (!deviceId || knownDeviceIds.has(deviceId)) continue;
    const name = normalizeDeviceNameKey(raw.name);
    if (!name) continue;
    const ids = staleIdsByName.get(name) ?? new Set();
    ids.add(deviceId);
    staleIdsByName.set(name, ids);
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
  return {
    ...session,
    canonicalDeviceId: resolveCanonicalDeviceId(session.deviceLinkDeviceId, session.deviceLinkDeviceName, identity),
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

function compareStrings(left, right) {
  return new Intl.Collator('en').compare(left, right);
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
  const nonDeleted = sessions.filter((session) => session.status !== 'deleted');
  const allWaiting = nonDeleted.filter((session) => (pendingInteractionIndex?.get(session.id) ?? 0) > 0).length;
  const filters = [
    {
      id: MOBILE_HOME_ALL_DEVICES,
      deviceId: null,
      label: 'All devices',
      available: true,
      state: 'online',
      sessionCount: nonDeleted.length,
      waitingCount: allWaiting,
      selected: false,
    },
  ];
  for (const device of devices) {
    const devId = device.deviceId.trim();
    const owned = nonDeleted.filter((session) => sessionDeviceKey(session) === devId);
    const waitingCount = owned.filter((session) => (pendingInteractionIndex?.get(session.id) ?? 0) > 0).length;
    filters.push({
      id: devId,
      deviceId: devId,
      label: device.name,
      available: Boolean(device.canOpen ?? device.state === 'online'),
      state: device.state ?? 'offline',
      sessionCount: owned.length,
      waitingCount,
      selected: false,
    });
  }
  const normalizedSelected = selectedDeviceId && filters.some((f) => f.deviceId === selectedDeviceId)
    ? selectedDeviceId
    : null;
  return {
    normalizedSelectedDeviceId: normalizedSelected,
    deviceFilters: filters.map((item) => ({
      ...item,
      selected: normalizedSelected === null
        ? item.id === MOBILE_HOME_ALL_DEVICES
        : item.deviceId === normalizedSelected,
    })),
  };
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
  if (!query) return true;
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

function toListItem(session, pendingInteractionIndex, scheduleIndex, messagePreviewIndex) {
  const waitingCount = pendingInteractionIndex?.get(session.id) ?? 0;
  return {
    id: session.id,
    title: session.title || 'Untitled session',
    status: session.status,
    activityAt: lastActivityTime(session),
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
  for (const item of projectItems) {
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
  return [...groups.values()].sort((a, b) => {
    const timeDiff = compareStrings(b.latestActivityAt, a.latestActivityAt);
    if (timeDiff !== 0) return timeDiff;
    return compareStrings(a.key, b.key);
  });
}

function summarizeOverview(sessions, projects, pendingInteractionIndex, selectedDeviceId) {
  const scoped = sessions.filter(
    (session) => session.status !== 'deleted' && matchesSelectedDevice(session, selectedDeviceId),
  );
  const chats = scoped.filter(isDialogueSession).length;
  const pinned = scoped.filter((session) => Boolean(session.pinnedAt)).length;
  const waiting = scoped.filter((session) => (pendingInteractionIndex?.get(session.id) ?? 0) > 0).length;
  const devices = new Set(scoped.map((session) => sessionDeviceKey(session)).filter(Boolean)).size;
  return {
    all: scoped.length,
    chats,
    devices,
    pinned,
    projects: projects.length,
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
  const deviceIdentity = buildDeviceIdentity(
    devices,
    sessions.map((session) => ({
      deviceId: session.deviceLinkDeviceId,
      name: session.deviceLinkDeviceName,
    })),
  );
  const normalizedSessions = sessions.map((session) => canonicalizeSessionDevice(session, deviceIdentity));
  const { deviceFilters, normalizedSelectedDeviceId } = buildDeviceFilters(
    devices,
    normalizedSessions,
    pendingInteractionIndex,
    selectedDeviceId,
  );
  const query = searchQuery.trim().toLowerCase();
  const filteredSessions = normalizedSessions
    .filter((session) => matchesSelectedDevice(session, normalizedSelectedDeviceId))
    .filter((session) => matchesStatusFilter(session, statusFilter, pendingInteractionIndex, scheduleIndex))
    .filter((session) => matchesSearchQuery(
      session,
      query,
      messagePreviewIndex,
      pendingInteractionIndex,
      scheduleIndex,
    ))
    .sort(compareSessionsByStatusThenActivityDesc);

  const items = filteredSessions.map((session) => toListItem(
    session,
    pendingInteractionIndex,
    scheduleIndex,
    messagePreviewIndex,
  ));
  const pinned = items.filter((item) => item.pinned);
  const groupedItems = inboxMode ? items : items.filter((item) => !item.pinned);
  const chats = groupedItems.filter((item) => item.isDialogue);
  const projects = buildProjectGroups(groupedItems.filter((item) => !item.isDialogue));
  const overview = summarizeOverview(
    normalizedSessions,
    projects,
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
