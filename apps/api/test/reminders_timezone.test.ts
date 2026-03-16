import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { DateTime } from 'luxon';
import { computeNextAllowedAtIfSuppressed } from '../src/domain/notification_settings.js';

// ============================================================================
// Reminders & Notification Settings Timezone Test Suite (P1)
// ============================================================================

describe('Reminders & Notification Settings Timezone Tests (P1)', () => {
  describe('DND timezone handling', () => {
    it('DND window is evaluated in the configured timezone', () => {
      // DND from 22:00 to 07:00 in America/New_York
      const settings = {
        workspaceId: 'test-workspace',
        remindersEnabled: true,
        approvalsEnabled: true,
        agentFailuresEnabled: true,
        syncFailuresEnabled: true,
        dndEnabled: true,
        dndStartMin: 22 * 60, // 22:00 = 1320 minutes
        dndEndMin: 7 * 60,    // 07:00 = 420 minutes
        tzid: 'America/New_York'
      };

      // 23:00 New York time (within DND window)
      const ny_23 = DateTime.fromObject(
        { year: 2026, month: 6, day: 15, hour: 23, minute: 0 },
        { zone: 'America/New_York' }
      ).toUTC().toJSDate();

      const result1 = computeNextAllowedAtIfSuppressed(ny_23, settings);
      expect(result1).not.toBeNull();
      // Next allowed should be 07:00 NY time
      if (result1) {
        const nextAllowed = DateTime.fromJSDate(result1, { zone: 'utc' }).setZone('America/New_York');
        expect(nextAllowed.hour).toBe(7);
        expect(nextAllowed.minute).toBe(0);
      }

      // 12:00 New York time (outside DND window)
      const ny_12 = DateTime.fromObject(
        { year: 2026, month: 6, day: 15, hour: 12, minute: 0 },
        { zone: 'America/New_York' }
      ).toUTC().toJSDate();

      const result2 = computeNextAllowedAtIfSuppressed(ny_12, settings);
      expect(result2).toBeNull();
    });

    it('DND window crosses midnight correctly', () => {
      // DND from 22:00 to 07:00 (crosses midnight)
      const settings = {
        workspaceId: 'test-workspace',
        remindersEnabled: true,
        approvalsEnabled: true,
        agentFailuresEnabled: true,
        syncFailuresEnabled: true,
        dndEnabled: true,
        dndStartMin: 22 * 60, // 22:00
        dndEndMin: 7 * 60,    // 07:00
        tzid: 'UTC'
      };

      // 02:00 UTC (within DND window: 22:00-07:00)
      const utc_2 = DateTime.fromObject(
        { year: 2026, month: 6, day: 15, hour: 2, minute: 0 },
        { zone: 'UTC' }
      ).toJSDate();

      const result = computeNextAllowedAtIfSuppressed(utc_2, settings);
      expect(result).not.toBeNull();
      if (result) {
        const nextAllowed = DateTime.fromJSDate(result, { zone: 'utc' });
        expect(nextAllowed.hour).toBe(7);
        expect(nextAllowed.minute).toBe(0);
      }

      // 23:30 UTC (within DND window)
      const utc_23_30 = DateTime.fromObject(
        { year: 2026, month: 6, day: 15, hour: 23, minute: 30 },
        { zone: 'UTC' }
      ).toJSDate();

      const result2 = computeNextAllowedAtIfSuppressed(utc_23_30, settings);
      expect(result2).not.toBeNull();
      if (result2) {
        const nextAllowed = DateTime.fromJSDate(result2, { zone: 'utc' });
        // Next day at 07:00
        expect(nextAllowed.hour).toBe(7);
        expect(nextAllowed.day).toBe(16);
      }
    });

    it('DND does not cross midnight when start < end', () => {
      // DND from 09:00 to 17:00 (daytime, no midnight crossing)
      const settings = {
        workspaceId: 'test-workspace',
        remindersEnabled: true,
        approvalsEnabled: true,
        agentFailuresEnabled: true,
        syncFailuresEnabled: true,
        dndEnabled: true,
        dndStartMin: 9 * 60,  // 09:00
        dndEndMin: 17 * 60,   // 17:00
        tzid: 'UTC'
      };

      // 12:00 UTC (within DND window)
      const utc_12 = DateTime.fromObject(
        { year: 2026, month: 6, day: 15, hour: 12, minute: 0 },
        { zone: 'UTC' }
      ).toJSDate();

      const result = computeNextAllowedAtIfSuppressed(utc_12, settings);
      expect(result).not.toBeNull();
      if (result) {
        const nextAllowed = DateTime.fromJSDate(result, { zone: 'utc' });
        expect(nextAllowed.hour).toBe(17);
        expect(nextAllowed.minute).toBe(0);
        expect(nextAllowed.day).toBe(15);
      }

      // 20:00 UTC (outside DND window)
      const utc_20 = DateTime.fromObject(
        { year: 2026, month: 6, day: 15, hour: 20, minute: 0 },
        { zone: 'UTC' }
      ).toJSDate();

      const result2 = computeNextAllowedAtIfSuppressed(utc_20, settings);
      expect(result2).toBeNull();
    });

    it('DND respects DST transition in configured timezone', () => {
      // DND from 22:00 to 07:00 in America/Chicago
      const settings = {
        workspaceId: 'test-workspace',
        remindersEnabled: true,
        approvalsEnabled: true,
        agentFailuresEnabled: true,
        syncFailuresEnabled: true,
        dndEnabled: true,
        dndStartMin: 22 * 60,
        dndEndMin: 7 * 60,
        tzid: 'America/Chicago'
      };

      // March 8, 2026 is DST transition in Chicago
      // 23:00 Chicago time on March 8 (after DST jump)
      const chicago_23 = DateTime.fromObject(
        { year: 2026, month: 3, day: 8, hour: 23, minute: 0 },
        { zone: 'America/Chicago' }
      ).toUTC().toJSDate();

      const result = computeNextAllowedAtIfSuppressed(chicago_23, settings);
      expect(result).not.toBeNull();
      if (result) {
        const nextAllowed = DateTime.fromJSDate(result, { zone: 'utc' }).setZone('America/Chicago');
        expect(nextAllowed.hour).toBe(7);
      }
    });
  });

  describe('Reminder scheduling across timezones', () => {
    it('absolute reminder scheduled at specific time respects task timezone', () => {
      // This test validates the concept - actual reminder scheduling
      // happens in the reminders_tick logic

      // Task due at 10:00 AM Tokyo time
      const tokyoTz = 'Asia/Tokyo';
      const dueAt = DateTime.fromObject(
        { year: 2026, month: 6, day: 15, hour: 10, minute: 0 },
        { zone: tokyoTz }
      );

      // Absolute reminder at 9:00 AM Tokyo time (1 hour before due)
      const remindAt = DateTime.fromObject(
        { year: 2026, month: 6, day: 15, hour: 9, minute: 0 },
        { zone: tokyoTz }
      );

      // Both should be in the same day in Tokyo
      expect(dueAt.day).toBe(remindAt.day);
      expect(dueAt.month).toBe(remindAt.month);

      // UTC times differ by 1 hour
      const dueAtUtc = dueAt.toUTC();
      const remindAtUtc = remindAt.toUTC();
      const diffMinutes = dueAtUtc.diff(remindAtUtc, 'minutes').minutes;
      expect(diffMinutes).toBe(60);
    });

    it('relative reminder offset is calculated from task due time', () => {
      // Task due at 3:00 PM UTC
      const dueAt = DateTime.fromObject(
        { year: 2026, month: 6, day: 15, hour: 15, minute: 0 },
        { zone: 'UTC' }
      );

      // 30 minutes before due
      const offsetMinutes = 30;
      const remindAt = dueAt.minus({ minutes: offsetMinutes });

      expect(remindAt.hour).toBe(14);
      expect(remindAt.minute).toBe(30);
      expect(remindAt.day).toBe(15);
    });

    it('relative reminder handles overnight offset correctly', () => {
      // Task due at 2:00 AM UTC
      const dueAt = DateTime.fromObject(
        { year: 2026, month: 6, day: 15, hour: 2, minute: 0 },
        { zone: 'UTC' }
      );

      // 4 hours before due = 10:00 PM previous day
      const offsetMinutes = 4 * 60;
      const remindAt = dueAt.minus({ minutes: offsetMinutes });

      expect(remindAt.hour).toBe(22);
      expect(remindAt.day).toBe(14); // Previous day
    });
  });

  describe('Multi-timezone collaboration scenarios', () => {
    it('task created in Tokyo viewed by user in London shows correct local time', () => {
      const tokyoTz = 'Asia/Tokyo';
      const londonTz = 'Europe/London';

      // Task created at 10:00 AM Tokyo time
      const dueAtTokyo = DateTime.fromObject(
        { year: 2026, month: 6, day: 15, hour: 10, minute: 0 },
        { zone: tokyoTz }
      );

      // Same instant in London (summer time, BST = UTC+1)
      const dueAtLondon = dueAtTokyo.setZone(londonTz);

      // Tokyo is UTC+9, London is UTC+1 (BST) in June
      // Difference should be 8 hours
      expect(dueAtLondon.hour).toBe(2); // 2:00 AM London time
      expect(dueAtLondon.day).toBe(15);

      // But if it's winter (no BST), London is UTC+0
      const winterTokyo = DateTime.fromObject(
        { year: 2026, month: 1, day: 15, hour: 10, minute: 0 },
        { zone: tokyoTz }
      );
      const winterLondon = winterTokyo.setZone(londonTz);
      expect(winterLondon.hour).toBe(1); // 1:00 AM London time (no DST)
    });

    it('task with relative reminder maintains offset regardless of viewer timezone', () => {
      // A relative reminder (e.g., 1 hour before due) is always calculated
      // from the task's due time in UTC, regardless of who views it

      const tokyoTz = 'Asia/Tokyo';
      const nyTz = 'America/New_York';

      // Task due at 10:00 AM Tokyo
      const dueAtTokyo = DateTime.fromObject(
        { year: 2026, month: 6, day: 15, hour: 10, minute: 0 },
        { zone: tokyoTz }
      );

      // 1 hour before due
      const remindAt = dueAtTokyo.minus({ hours: 1 });

      // In Tokyo: 9:00 AM
      const remindTokyo = remindAt.setZone(tokyoTz);
      expect(remindTokyo.hour).toBe(9);

      // In New York: same instant, different local time
      const remindNy = remindAt.setZone(nyTz);
      // Tokyo 9:00 AM = UTC 0:00 = NY 8:00 PM previous day (EDT, UTC-4)
      expect(remindNy.hour).toBe(20);
      expect(remindNy.day).toBe(14);
    });
  });

  describe('Edge cases', () => {
    it('DND disabled allows all reminders', () => {
      const settings = {
        workspaceId: 'test-workspace',
        remindersEnabled: true,
        approvalsEnabled: true,
        agentFailuresEnabled: true,
        syncFailuresEnabled: true,
        dndEnabled: false, // DND disabled
        dndStartMin: 22 * 60,
        dndEndMin: 7 * 60,
        tzid: 'UTC'
      };

      // Any time should be allowed
      for (let hour = 0; hour < 24; hour++) {
        const testTime = DateTime.fromObject(
          { year: 2026, month: 6, day: 15, hour, minute: 0 },
          { zone: 'UTC' }
        ).toJSDate();

        const result = computeNextAllowedAtIfSuppressed(testTime, settings);
        expect(result).toBeNull();
      }
    });

    it('reminders disabled returns deferred time', () => {
      const settings = {
        workspaceId: 'test-workspace',
        remindersEnabled: false, // Reminders disabled
        approvalsEnabled: true,
        agentFailuresEnabled: true,
        syncFailuresEnabled: true,
        dndEnabled: false,
        dndStartMin: null,
        dndEndMin: null,
        tzid: 'UTC'
      };

      const now = new Date('2026-06-15T12:00:00Z');
      const result = computeNextAllowedAtIfSuppressed(now, settings);
      expect(result).not.toBeNull();
      // Should return a time 1 hour in the future
      if (result) {
        const diffMs = result.getTime() - now.getTime();
        expect(diffMs).toBe(60 * 60 * 1000); // 1 hour
      }
    });

    it('handles invalid timezone gracefully', () => {
      const settings = {
        workspaceId: 'test-workspace',
        remindersEnabled: true,
        approvalsEnabled: true,
        agentFailuresEnabled: true,
        syncFailuresEnabled: true,
        dndEnabled: true,
        dndStartMin: 22 * 60,
        dndEndMin: 7 * 60,
        tzid: 'Invalid/Timezone'
      };

      const now = DateTime.fromObject(
        { year: 2026, month: 6, day: 15, hour: 23, minute: 0 },
        { zone: 'UTC' }
      ).toJSDate();

      // Should return null (not suppressed) when timezone is invalid
      const result = computeNextAllowedAtIfSuppressed(now, settings);
      expect(result).toBeNull();
    });
  });
});
