import { DateTime } from 'luxon';

export type ByDay = 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA' | 'SU';

export type ParsedRRule = {
  freq: 'DAILY' | 'WEEKLY';
  interval: number;
  byday?: ByDay[];
  until?: DateTime; // in tz
  count?: number;
};

const DAYS: ByDay[] = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];

export function parseRRule(rrule: string): ParsedRRule {
  const parts = new Map<string, string>();
  for (const seg of rrule.split(';')) {
    const [k, v] = seg.split('=');
    if (!k || v == null) continue;
    parts.set(k.trim().toUpperCase(), v.trim());
  }

  const freqRaw = parts.get('FREQ');
  if (freqRaw !== 'DAILY' && freqRaw !== 'WEEKLY') {
    throw new Error(`Unsupported RRULE FREQ: ${freqRaw ?? '(missing)'}`);
  }

  const interval = Math.max(1, Number(parts.get('INTERVAL') ?? '1') || 1);

  let byday: ParsedRRule['byday'] | undefined;
  const bydayRaw = parts.get('BYDAY');
  if (bydayRaw) {
    const xs = bydayRaw
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean)
      .filter((d): d is ByDay => (DAYS as string[]).includes(d));
    if (xs.length) byday = xs;
  }

  const countRaw = parts.get('COUNT');
  const count = countRaw ? Math.max(1, Number(countRaw) || 0) : undefined;

  // UNTIL in RFC5545 is typically UTC timestamp. For MVP we accept either YYYYMMDD or ISO.
  const untilRaw = parts.get('UNTIL');

  return { freq: freqRaw, interval, byday, count, until: untilRaw ? DateTime.fromISO(untilRaw, { zone: 'utc' }) : undefined };
}

export function expandOccurrences(opts: {
  rrule: string;
  tzid: string;
  anchorDueAtIso: string; // absolute time
  rangeFromIso: string;
  rangeToIso: string;
  max: number;
}): DateTime[] {
  const rule = parseRRule(opts.rrule);
  const tz = opts.tzid || 'UTC';

  const anchorUtc = DateTime.fromISO(opts.anchorDueAtIso, { zone: 'utc' });
  if (!anchorUtc.isValid) return [];

  const anchor = anchorUtc.setZone(tz);
  const rangeFrom = DateTime.fromISO(opts.rangeFromIso, { zone: 'utc' }).setZone(tz);
  const rangeTo = DateTime.fromISO(opts.rangeToIso, { zone: 'utc' }).setZone(tz);
  if (!rangeFrom.isValid || !rangeTo.isValid) return [];

  const until = rule.until ? rule.until.setZone(tz) : null;

  const out: DateTime[] = [];

  const pushIfInRange = (dt: DateTime) => {
    if (until && dt > until) return;
    if (dt < rangeFrom || dt > rangeTo) return;
    out.push(dt);
  };

  if (rule.freq === 'DAILY') {
    // Align to the first occurrence on/after rangeFrom, stepping in calendar days.
    const base = anchor;
    // Compute day diff in the tz calendar.
    const startDay = rangeFrom.startOf('day');
    const baseDay = base.startOf('day');
    const daysBetween = Math.floor(startDay.diff(baseDay, 'days').days);
    const k = daysBetween <= 0 ? 0 : Math.ceil(daysBetween / rule.interval) * rule.interval;

    let cur = base.plus({ days: k });
    let guard = 0;
    while (cur <= rangeTo && out.length < opts.max && guard < opts.max + 16) {
      pushIfInRange(cur);
      cur = cur.plus({ days: rule.interval });
      guard += 1;
    }
    return out;
  }

  // WEEKLY
  const byday: ByDay[] =
    rule.byday?.length
      ? rule.byday
      : [DAYS[(anchor.weekday - 1) % 7]!];

  const dayIndex = (d: string) => DAYS.indexOf(d as any);
  // RRULE BYDAY is defined with week starting on Monday (RFC5545). Keep it deterministic.
  const baseWeekStart = anchor.startOf('day').minus({ days: anchor.weekday - 1 });
  const rangeWeekStart = rangeFrom.startOf('day').minus({ days: rangeFrom.weekday - 1 });
  const weeksBetween = Math.floor(rangeWeekStart.diff(baseWeekStart, 'weeks').weeks);
  const wk = weeksBetween <= 0 ? 0 : Math.ceil(weeksBetween / rule.interval) * rule.interval;

  let week = baseWeekStart.plus({ weeks: wk });
  let guardWeeks = 0;
  while (week <= rangeTo && out.length < opts.max && guardWeeks < opts.max + 16) {
    const sorted = [...byday].sort((a, b) => dayIndex(a) - dayIndex(b));
    for (const d of sorted) {
      const idx = dayIndex(d);
      if (idx < 0) continue;
      const occDay = week.plus({ days: idx });
      const occ = occDay.set({
        hour: anchor.hour,
        minute: anchor.minute,
        second: anchor.second,
        millisecond: anchor.millisecond
      });
      pushIfInRange(occ);
      if (out.length >= opts.max) break;
    }
    week = week.plus({ weeks: rule.interval });
    guardWeeks += 1;
  }

  return out;
}
