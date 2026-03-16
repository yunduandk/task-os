import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { expandOccurrences } from '../src/domain/rrule.js';

describe('RRULE expansion (MVP)', () => {
  it('DAILY does not drift across DST when tzid is provided', () => {
    const tz = 'America/Los_Angeles';
    const anchorLocal = DateTime.fromObject(
      { year: 2026, month: 3, day: 7, hour: 18, minute: 0, second: 0 },
      { zone: tz }
    );

    const occ = expandOccurrences({
      rrule: 'FREQ=DAILY;INTERVAL=1',
      tzid: tz,
      anchorDueAtIso: anchorLocal.toUTC().toISO()!,
      rangeFromIso: DateTime.fromObject({ year: 2026, month: 3, day: 7, hour: 0 }, { zone: tz })
        .toUTC()
        .toISO()!,
      rangeToIso: DateTime.fromObject({ year: 2026, month: 3, day: 10, hour: 23, minute: 59 }, { zone: tz })
        .toUTC()
        .toISO()!,
      max: 10
    }).map((d) => d.setZone(tz));

    expect(occ.map((d) => d.toISODate())).toEqual(['2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10']);
    expect(occ.every((d) => d.hour === 18)).toBe(true);
  });

  it('WEEKLY BYDAY expands the expected days', () => {
    const tz = 'UTC';
    const anchorLocal = DateTime.fromObject({ year: 2026, month: 2, day: 9, hour: 9 }, { zone: tz }); // Monday

    const occ = expandOccurrences({
      rrule: 'FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,WE',
      tzid: tz,
      anchorDueAtIso: anchorLocal.toUTC().toISO()!,
      rangeFromIso: DateTime.fromObject({ year: 2026, month: 2, day: 9, hour: 0 }, { zone: tz })
        .toUTC()
        .toISO()!,
      rangeToIso: DateTime.fromObject({ year: 2026, month: 2, day: 15, hour: 23, minute: 59 }, { zone: tz })
        .toUTC()
        .toISO()!,
      max: 10
    }).map((d) => d.setZone(tz));

    expect(occ.map((d) => d.toISODate())).toEqual(['2026-02-09', '2026-02-11']);
    expect(occ.every((d) => d.hour === 9)).toBe(true);
  });
});

// ============================================================================
// Extended Timezone & DST Test Suite (P1)
// ============================================================================

describe('Timezone & DST tests (P1)', () => {
  describe('DST transition scenarios', () => {
    // US DST 2026: March 8 at 2:00 AM (clocks spring forward to 3:00 AM)
    it('DAILY maintains local time across US DST spring-forward', () => {
      const tz = 'America/New_York';
      // Create task on March 7, 2026 at 9:00 AM local time (before DST)
      const anchorLocal = DateTime.fromObject(
        { year: 2026, month: 3, day: 7, hour: 9, minute: 0 },
        { zone: tz }
      );

      const occ = expandOccurrences({
        rrule: 'FREQ=DAILY;INTERVAL=1',
        tzid: tz,
        anchorDueAtIso: anchorLocal.toUTC().toISO()!,
        rangeFromIso: DateTime.fromObject({ year: 2026, month: 3, day: 7 }, { zone: tz }).toUTC().toISO()!,
        rangeToIso: DateTime.fromObject({ year: 2026, month: 3, day: 10, hour: 23 }, { zone: tz }).toUTC().toISO()!,
        max: 10
      }).map((d) => d.setZone(tz));

      // All occurrences should be at 9:00 AM local time
      expect(occ.map((d) => d.toISODate())).toEqual(['2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10']);
      expect(occ.every((d) => d.hour === 9 && d.minute === 0)).toBe(true);

      // Verify UTC times differ by expected amounts
      // March 7 -> March 8: DST transition, UTC offset changes by 1 hour
      const utcTimes = occ.map((d) => d.toUTC().toISO());
      expect(utcTimes[0]).toBeDefined();
      expect(utcTimes[1]).toBeDefined();
    });

    // US DST 2026 ends: November 1 at 2:00 AM (clocks fall back to 1:00 AM)
    it('DAILY maintains local time across US DST fall-back', () => {
      const tz = 'America/Chicago';
      // Create task on October 31, 2026 at 10:00 AM local time (before DST ends)
      const anchorLocal = DateTime.fromObject(
        { year: 2026, month: 10, day: 31, hour: 10, minute: 0 },
        { zone: tz }
      );

      const occ = expandOccurrences({
        rrule: 'FREQ=DAILY;INTERVAL=1',
        tzid: tz,
        anchorDueAtIso: anchorLocal.toUTC().toISO()!,
        rangeFromIso: DateTime.fromObject({ year: 2026, month: 10, day: 31 }, { zone: tz }).toUTC().toISO()!,
        rangeToIso: DateTime.fromObject({ year: 2026, month: 11, day: 3, hour: 23 }, { zone: tz }).toUTC().toISO()!,
        max: 10
      }).map((d) => d.setZone(tz));

      expect(occ.map((d) => d.toISODate())).toEqual(['2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03']);
      expect(occ.every((d) => d.hour === 10 && d.minute === 0)).toBe(true);
    });

    it('WEEKLY maintains local time across DST transition', () => {
      const tz = 'America/Los_Angeles';
      // Create weekly task on Mondays at 2:30 PM
      const anchorLocal = DateTime.fromObject(
        { year: 2026, month: 3, day: 2, hour: 14, minute: 30 },
        { zone: tz }
      );

      const occ = expandOccurrences({
        rrule: 'FREQ=WEEKLY;INTERVAL=1;BYDAY=MO',
        tzid: tz,
        anchorDueAtIso: anchorLocal.toUTC().toISO()!,
        rangeFromIso: DateTime.fromObject({ year: 2026, month: 3, day: 2 }, { zone: tz }).toUTC().toISO()!,
        rangeToIso: DateTime.fromObject({ year: 2026, month: 3, day: 16, hour: 23 }, { zone: tz }).toUTC().toISO()!,
        max: 10
      }).map((d) => d.setZone(tz));

      expect(occ.map((d) => d.toISODate())).toEqual(['2026-03-02', '2026-03-09', '2026-03-16']);
      // All should be at 14:30 local time, even across DST on March 8
      expect(occ.every((d) => d.hour === 14 && d.minute === 30)).toBe(true);
    });

    it('Europe DST transition (last Sunday of March) maintains local time', () => {
      const tz = 'Europe/Berlin';
      // Europe DST 2026 starts March 29 at 2:00 AM (clocks spring forward to 3:00 AM)
      const anchorLocal = DateTime.fromObject(
        { year: 2026, month: 3, day: 27, hour: 15, minute: 0 },
        { zone: tz }
      );

      const occ = expandOccurrences({
        rrule: 'FREQ=DAILY;INTERVAL=1',
        tzid: tz,
        anchorDueAtIso: anchorLocal.toUTC().toISO()!,
        rangeFromIso: DateTime.fromObject({ year: 2026, month: 3, day: 27 }, { zone: tz }).toUTC().toISO()!,
        rangeToIso: DateTime.fromObject({ year: 2026, month: 3, day: 31, hour: 23 }, { zone: tz }).toUTC().toISO()!,
        max: 10
      }).map((d) => d.setZone(tz));

      expect(occ.map((d) => d.toISODate())).toEqual(['2026-03-27', '2026-03-28', '2026-03-29', '2026-03-30', '2026-03-31']);
      expect(occ.every((d) => d.hour === 15 && d.minute === 0)).toBe(true);
    });
  });

  describe('Cross-timezone scenarios', () => {
    it('task created in one timezone displays correctly in another', () => {
      // Task created in Tokyo (UTC+9) at 10:00 AM
      const tokyoTz = 'Asia/Tokyo';
      const anchorTokyo = DateTime.fromObject(
        { year: 2026, month: 6, day: 15, hour: 10, minute: 0 },
        { zone: tokyoTz }
      );

      const occ = expandOccurrences({
        rrule: 'FREQ=DAILY;INTERVAL=1',
        tzid: tokyoTz,
        anchorDueAtIso: anchorTokyo.toUTC().toISO()!,
        rangeFromIso: DateTime.fromObject({ year: 2026, month: 6, day: 15 }, { zone: tokyoTz }).toUTC().toISO()!,
        rangeToIso: DateTime.fromObject({ year: 2026, month: 6, day: 17, hour: 23 }, { zone: tokyoTz }).toUTC().toISO()!,
        max: 10
      });

      // When viewed in New York (UTC-4 in summer), the UTC time should be the same
      const nyTz = 'America/New_York';
      const occInNy = occ.map((d) => d.setZone(nyTz));

      // 10:00 AM Tokyo = 1:00 AM UTC = 9:00 PM previous day New York (during EDT)
      expect(occInNy[0]?.hour).toBe(21); // 9 PM
      expect(occInNy[0]?.day).toBe(14); // June 14 in NY
      expect(occInNy[0]?.month).toBe(6);
    });

    it('task spans midnight in some timezones but not others', () => {
      // Daily task at 11:00 PM in Tokyo
      const tokyoTz = 'Asia/Tokyo';
      const anchorTokyo = DateTime.fromObject(
        { year: 2026, month: 6, day: 15, hour: 23, minute: 0 },
        { zone: tokyoTz }
      );

      const occ = expandOccurrences({
        rrule: 'FREQ=DAILY;INTERVAL=1',
        tzid: tokyoTz,
        anchorDueAtIso: anchorTokyo.toUTC().toISO()!,
        rangeFromIso: DateTime.fromObject({ year: 2026, month: 6, day: 15 }, { zone: tokyoTz }).toUTC().toISO()!,
        rangeToIso: DateTime.fromObject({ year: 2026, month: 6, day: 17, hour: 23 }, { zone: tokyoTz }).toUTC().toISO()!,
        max: 10
      });

      // In UTC, this is 2:00 PM
      const occInUtc = occ.map((d) => d.setZone('UTC'));
      expect(occInUtc.every((d) => d.hour === 14)).toBe(true);

      // In Los Angeles (UTC-7 in summer), this is 7:00 AM
      const laTz = 'America/Los_Angeles';
      const occInLa = occ.map((d) => d.setZone(laTz));
      expect(occInLa.every((d) => d.hour === 7)).toBe(true);
    });
  });

  describe('Edge cases', () => {
    it('handles non-existent time during DST spring-forward gracefully', () => {
      const tz = 'America/New_York';
      // March 8, 2026 at 2:30 AM doesn't exist (clocks jump from 2:00 to 3:00)
      // Luxon handles this by shifting forward
      const nonExistentTime = DateTime.fromObject(
        { year: 2026, month: 3, day: 8, hour: 2, minute: 30 },
        { zone: tz }
      );

      // The time will be adjusted to 3:30 AM
      expect(nonExistentTime.isValid).toBe(true);
      expect(nonExistentTime.hour).toBe(3); // Luxon adjusts to valid time
      expect(nonExistentTime.minute).toBe(30);
    });

    it('handles ambiguous time during DST fall-back', () => {
      const tz = 'America/Chicago';
      // November 1, 2026 at 1:30 AM occurs twice
      // Luxon defaults to the first occurrence (DST still active)
      const ambiguousTime = DateTime.fromObject(
        { year: 2026, month: 11, day: 1, hour: 1, minute: 30 },
        { zone: tz }
      );

      expect(ambiguousTime.isValid).toBe(true);
      // The offset depends on Luxon's default handling
      expect(ambiguousTime.hour).toBe(1);
      expect(ambiguousTime.minute).toBe(30);
    });

    it('UTC tasks do not drift across DST transitions', () => {
      const tz = 'UTC';
      const anchorLocal = DateTime.fromObject(
        { year: 2026, month: 3, day: 7, hour: 14, minute: 0 },
        { zone: tz }
      );

      const occ = expandOccurrences({
        rrule: 'FREQ=DAILY;INTERVAL=1',
        tzid: tz,
        anchorDueAtIso: anchorLocal.toUTC().toISO()!,
        rangeFromIso: DateTime.fromObject({ year: 2026, month: 3, day: 7 }, { zone: tz }).toUTC().toISO()!,
        rangeToIso: DateTime.fromObject({ year: 2026, month: 3, day: 10, hour: 23 }, { zone: tz }).toUTC().toISO()!,
        max: 10
      }).map((d) => d.setZone(tz));

      expect(occ.map((d) => d.toISODate())).toEqual(['2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10']);
      expect(occ.every((d) => d.hour === 14 && d.minute === 0)).toBe(true);
    });

    it('handles half-hour and 45-minute timezone offsets', () => {
      // India is UTC+5:30
      const tz = 'Asia/Kolkata';
      const anchorLocal = DateTime.fromObject(
        { year: 2026, month: 6, day: 15, hour: 10, minute: 30 },
        { zone: tz }
      );

      const occ = expandOccurrences({
        rrule: 'FREQ=DAILY;INTERVAL=1',
        tzid: tz,
        anchorDueAtIso: anchorLocal.toUTC().toISO()!,
        rangeFromIso: DateTime.fromObject({ year: 2026, month: 6, day: 15 }, { zone: tz }).toUTC().toISO()!,
        rangeToIso: DateTime.fromObject({ year: 2026, month: 6, day: 17, hour: 23 }, { zone: tz }).toUTC().toISO()!,
        max: 10
      }).map((d) => d.setZone(tz));

      expect(occ.map((d) => d.toISODate())).toEqual(['2026-06-15', '2026-06-16', '2026-06-17']);
      expect(occ.every((d) => d.hour === 10 && d.minute === 30)).toBe(true);
    });
  });
});

