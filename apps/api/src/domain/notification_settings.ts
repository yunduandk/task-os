import { DateTime } from 'luxon';

export function defaultWorkspaceNotificationSettings(workspaceId: string) {
  return {
    workspaceId,
    remindersEnabled: true,
    approvalsEnabled: true,
    agentFailuresEnabled: true,
    syncFailuresEnabled: true,
    dndEnabled: false,
    dndStartMin: null as number | null,
    dndEndMin: null as number | null,
    tzid: null as string | null
  };
}

export function computeNextAllowedAtIfSuppressed(now: Date, settings: ReturnType<typeof defaultWorkspaceNotificationSettings>) {
  if (!settings.remindersEnabled) {
    return new Date(now.getTime() + 60 * 60 * 1000);
  }

  if (!settings.dndEnabled) return null;
  const start = settings.dndStartMin;
  const end = settings.dndEndMin;
  if (typeof start !== 'number' || typeof end !== 'number') return null;

  const zone = settings.tzid ?? 'UTC';
  const local = DateTime.fromJSDate(now, { zone: 'utc' }).setZone(zone);
  if (!local.isValid) return null;

  const mins = local.hour * 60 + local.minute;
  const crossesMidnight = start > end;
  const inWindow = crossesMidnight ? mins >= start || mins < end : mins >= start && mins < end;
  if (!inWindow) return null;

  // Next allowed is today's end, unless the DND crosses midnight and we're in the late-night segment.
  const baseDay = mins >= start && crossesMidnight ? local.plus({ days: 1 }) : local;
  const nextAllowedLocal = baseDay.startOf('day').plus({ minutes: end });
  const nextAllowedUtc = nextAllowedLocal.toUTC();
  return nextAllowedUtc.isValid ? nextAllowedUtc.toJSDate() : null;
}

