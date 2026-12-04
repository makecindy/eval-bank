export const FIVE_HOURS_MS = 5 * 3_600_000;
export const PROVIDER_GROUP_FIVE_HOUR_TIGHT_PERCENT = 85;
export const PROVIDER_GROUP_FIVE_HOUR_RESET_SOON_MS = 60 * 60_000;

function fiveHourTight(usedPercent, resetAtMs, now) {
  if (usedPercent === undefined || usedPercent < PROVIDER_GROUP_FIVE_HOUR_TIGHT_PERCENT) return false;
  if (resetAtMs === null) return true;
  return resetAtMs > now && resetAtMs - now > PROVIDER_GROUP_FIVE_HOUR_RESET_SOON_MS;
}

function fiveHourLeft(usedPercent, resetAtMs, now) {
  if (usedPercent === undefined || !Number.isFinite(usedPercent)) return null;
  if (resetAtMs !== null && (resetAtMs <= now || resetAtMs - now <= PROVIDER_GROUP_FIVE_HOUR_RESET_SOON_MS)) return null;
  return Math.max(0, Math.min(100, 100 - usedPercent));
}

function tightestLeft(values) {
  const known = values.filter((value) => value !== null);
  return known.length > 0 ? Math.min(...known) : null;
}

function timeLeftPercent(window, now) {
  if (window.resetAtMs === null) return window.usedPercent > 0 ? null : 100;
  const left = window.resetAtMs - now;
  return left > 0 ? Math.min(100, (left / window.windowMs) * 100) : null;
}

function quotaUrgency(window, now) {
  const left = timeLeftPercent(window, now);
  return left === null ? null : Math.max(0, 100 - window.usedPercent) / left;
}

function paceOf(windows, now) {
  let pace = null;
  for (const window of windows) {
    const urgency = quotaUrgency(window, now);
    if (urgency === null) return null;
    if (!pace || urgency < pace.urgency) pace = { urgency, window };
  }
  return pace;
}

function paceState(windows, now) {
  const pace = windows ? paceOf(windows, now) : null;
  return {
    urgency: pace?.urgency ?? null,
    quota: pace?.window ?? null,
    headroom: windows && windows.length > 0 ? Math.max(0, 100 - Math.max(...windows.map((w) => w.usedPercent))) : null,
  };
}

export function quotaWindowsScheduleState(windows, now) {
  const live = windows.filter((w) => w.resetAtMs === null || w.resetAtMs > now);
  const full = live.filter((w) => w.usedPercent >= 100);
  const long = live.filter((w) => w.windowMs > FIVE_HOURS_MS);
  const paced = long.length > 0 ? long : live;
  return {
    limited: full.length > 0,
    resetAtMs: full.length > 0 && full.every((w) => w.resetAtMs !== null) ? Math.max(...full.map((w) => w.resetAtMs)) : null,
    fiveHourTight: live.some((w) => w.windowMs <= FIVE_HOURS_MS && fiveHourTight(w.usedPercent, w.resetAtMs, now)),
    fiveHourLeft: tightestLeft(live.filter((w) => w.windowMs <= FIVE_HOURS_MS).map((w) => fiveHourLeft(w.usedPercent, w.resetAtMs, now))),
    ...paceState(paced.length > 0 ? paced : null, now),
  };
}
