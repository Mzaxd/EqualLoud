import { describe, expect, it } from 'vitest'

import {
  DEFAULT_NIGHT_SCHEDULE,
  formatMinutesHHMM,
  isInNightWindow,
  nextBoundaryMs,
  parseHHMM,
  reconcileNightSchedule,
  sanitizeNightSchedule,
} from '@/audio/night-schedule'

function localMs(year: number, month: number, day: number, hh: number, mm: number): number {
  return new Date(year, month - 1, day, hh, mm, 0, 0).getTime()
}

describe('night-schedule', () => {
  describe('sanitizeNightSchedule', () => {
    it('falls back to defaults for invalid inputs', () => {
      expect(sanitizeNightSchedule(null)).toEqual(DEFAULT_NIGHT_SCHEDULE)
      expect(sanitizeNightSchedule('bad')).toEqual(DEFAULT_NIGHT_SCHEDULE)
    })

    it('clamps out-of-range minutes and preserves valid overrideUntilMs', () => {
      expect(
        sanitizeNightSchedule({
          enabled: true,
          startMinutes: -10,
          endMinutes: 2000,
          overrideUntilMs: 123456,
        }),
      ).toEqual({
        enabled: true,
        startMinutes: 0,
        endMinutes: 1439,
        overrideUntilMs: 123456,
      })
    })
  })

  describe('formatMinutesHHMM / parseHHMM', () => {
    it('formats and parses valid HH:MM strings', () => {
      expect(formatMinutesHHMM(23 * 60)).toBe('23:00')
      expect(formatMinutesHHMM(7 * 60 + 5)).toBe('07:05')
      expect(parseHHMM('23:00')).toBe(23 * 60)
      expect(parseHHMM('07:05')).toBe(7 * 60 + 5)
      expect(parseHHMM('24:00')).toBeNull()
      expect(parseHHMM('abc')).toBeNull()
    })
  })

  describe('isInNightWindow', () => {
    it('handles cross-midnight windows (23:00 -> 07:00)', () => {
      const start = 23 * 60
      const end = 7 * 60
      expect(isInNightWindow(localMs(2026, 12, 12, 22, 59), start, end)).toBe(false)
      expect(isInNightWindow(localMs(2026, 12, 12, 23, 0), start, end)).toBe(true)
      expect(isInNightWindow(localMs(2026, 12, 13, 2, 30), start, end)).toBe(true)
      expect(isInNightWindow(localMs(2026, 12, 13, 6, 59), start, end)).toBe(true)
      expect(isInNightWindow(localMs(2026, 12, 13, 7, 0), start, end)).toBe(false)
    })

    it('handles same-day windows (12:30 -> 14:00)', () => {
      const start = 12 * 60 + 30
      const end = 14 * 60
      expect(isInNightWindow(localMs(2026, 12, 12, 12, 29), start, end)).toBe(false)
      expect(isInNightWindow(localMs(2026, 12, 12, 13, 15), start, end)).toBe(true)
      expect(isInNightWindow(localMs(2026, 12, 12, 14, 0), start, end)).toBe(false)
    })

    it('returns false when start equals end', () => {
      expect(isInNightWindow(localMs(2026, 12, 12, 12, 0), 720, 720)).toBe(false)
    })
  })

  describe('nextBoundaryMs', () => {
    it('picks the next upcoming start or end boundary', () => {
      const start = 23 * 60
      const end = 7 * 60
      expect(nextBoundaryMs(localMs(2026, 12, 12, 20, 0), start, end)).toBe(
        localMs(2026, 12, 12, 23, 0),
      )
      expect(nextBoundaryMs(localMs(2026, 12, 12, 23, 30), start, end)).toBe(
        localMs(2026, 12, 13, 7, 0),
      )
      expect(nextBoundaryMs(localMs(2026, 12, 13, 7, 0), start, end)).toBe(
        localMs(2026, 12, 13, 23, 0),
      )
    })
  })

  describe('reconcileNightSchedule', () => {
    it('enables nightMode inside window and schedules end alarm', () => {
      const now = localMs(2026, 12, 12, 23, 15)
      const res = reconcileNightSchedule(
        { enabled: true, startMinutes: 23 * 60, endMinutes: 7 * 60 },
        false,
        now,
      )
      expect(res.nextNightMode).toBe(true)
      expect(res.nextAlarmMs).toBe(localMs(2026, 12, 13, 7, 0))
    })

    it('respects active manual override until the next boundary', () => {
      const now = localMs(2026, 12, 12, 23, 30)
      const endMs = localMs(2026, 12, 13, 7, 0)
      const res = reconcileNightSchedule(
        { enabled: true, startMinutes: 23 * 60, endMinutes: 7 * 60, overrideUntilMs: endMs },
        false,
        now,
      )
      expect(res.nextNightMode).toBe(false)
      expect(res.clearOverride).toBe(false)
      expect(res.nextAlarmMs).toBe(endMs)
    })

    it('clears expired override and reconciles when crossing boundary', () => {
      const endMs = localMs(2026, 12, 13, 7, 0)
      const res = reconcileNightSchedule(
        { enabled: true, startMinutes: 23 * 60, endMinutes: 7 * 60, overrideUntilMs: endMs },
        true,
        endMs,
      )
      expect(res.nextNightMode).toBe(false)
      expect(res.clearOverride).toBe(true)
      expect(res.nextAlarmMs).toBe(localMs(2026, 12, 13, 23, 0))
    })
  })
})
