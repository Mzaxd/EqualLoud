import type { NightSchedule } from '@/messages/protocol'

/** Default Night Mode schedule: 23:00 to 07:00 local time, disabled by default. */
export const DEFAULT_NIGHT_SCHEDULE: NightSchedule = {
  enabled: false,
  startMinutes: 23 * 60,
  endMinutes: 7 * 60,
}

const MINUTES_PER_DAY = 24 * 60
const MS_PER_MINUTE = 60 * 1000

function clampMinutes(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const rounded = Math.round(value)
  if (rounded < 0) return 0
  if (rounded >= MINUTES_PER_DAY) return MINUTES_PER_DAY - 1
  return rounded
}

/** Validate and normalize a NightSchedule object, falling back to safe defaults. */
export function sanitizeNightSchedule(raw: unknown): NightSchedule {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_NIGHT_SCHEDULE }
  }
  const obj = raw as Record<string, unknown>
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_NIGHT_SCHEDULE.enabled
  const startMinutes = clampMinutes(obj.startMinutes, DEFAULT_NIGHT_SCHEDULE.startMinutes)
  const endMinutes = clampMinutes(obj.endMinutes, DEFAULT_NIGHT_SCHEDULE.endMinutes)
  const out: NightSchedule = { enabled, startMinutes, endMinutes }
  if (
    typeof obj.overrideUntilMs === 'number' &&
    Number.isFinite(obj.overrideUntilMs) &&
    obj.overrideUntilMs > 0
  ) {
    out.overrideUntilMs = obj.overrideUntilMs
  }
  return out
}

/** Format minutes since midnight (0..1439) as `HH:MM`. */
export function formatMinutesHHMM(minutes: number): string {
  const safe = clampMinutes(minutes, 0)
  const hh = Math.floor(safe / 60)
  const mm = safe % 60
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
}

/** Parse `HH:MM` into minutes since midnight (0..1439), or null if invalid. */
export function parseHHMM(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim())
  if (!m) return null
  const hh = Number(m[1])
  const mm = Number(m[2])
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return null
  }
  return hh * 60 + mm
}

function getLocalMinutesSinceMidnight(nowMs: number): number {
  const d = new Date(nowMs)
  return d.getHours() * 60 + d.getMinutes()
}

/**
 * Determine whether `nowMs` falls inside `[startMinutes, endMinutes)` in local time.
 * Supports cross-midnight windows (e.g. 23:00 → 07:00). Equal start/end returns false.
 */
export function isInNightWindow(nowMs: number, startMinutes: number, endMinutes: number): boolean {
  if (startMinutes === endMinutes) return false
  const cur = getLocalMinutesSinceMidnight(nowMs)
  if (startMinutes < endMinutes) {
    return cur >= startMinutes && cur < endMinutes
  }
  // Cross-midnight (e.g. 23:00..07:00)
  return cur >= startMinutes || cur < endMinutes
}

/**
 * Compute the next local-time boundary timestamp strictly greater than `nowMs`
 * for either `startMinutes` or `endMinutes`.
 */
export function nextBoundaryMs(nowMs: number, startMinutes: number, endMinutes: number): number {
  const base = new Date(nowMs)
  const midnight = new Date(
    base.getFullYear(),
    base.getMonth(),
    base.getDate(),
    0,
    0,
    0,
    0,
  ).getTime()
  const candidates: number[] = []
  for (const dayOffset of [0, 1]) {
    const dayStart = midnight + dayOffset * MINUTES_PER_DAY * MS_PER_MINUTE
    candidates.push(dayStart + startMinutes * MS_PER_MINUTE)
    candidates.push(dayStart + endMinutes * MS_PER_MINUTE)
  }
  const future = candidates.filter((t) => t > nowMs).sort((a, b) => a - b)
  return future[0] ?? nowMs + MINUTES_PER_DAY * MS_PER_MINUTE
}

export interface ReconcileResult {
  nextNightMode: boolean
  clearOverride: boolean
  nextAlarmMs: number | null
}

/**
 * Pure schedule reconciliation: decides whether Night Mode should change,
 * whether an expired manual override should be cleared, and when the next alarm
 * should fire.
 */
export function reconcileNightSchedule(
  schedule: NightSchedule,
  currentNightMode: boolean,
  nowMs: number,
): ReconcileResult {
  if (!schedule.enabled || schedule.startMinutes === schedule.endMinutes) {
    return {
      nextNightMode: currentNightMode,
      clearOverride: schedule.overrideUntilMs !== undefined,
      nextAlarmMs: null,
    }
  }

  const nextAlarmMs = nextBoundaryMs(nowMs, schedule.startMinutes, schedule.endMinutes)
  const hasActiveOverride =
    typeof schedule.overrideUntilMs === 'number' && nowMs < schedule.overrideUntilMs

  if (hasActiveOverride) {
    return {
      nextNightMode: currentNightMode,
      clearOverride: false,
      nextAlarmMs,
    }
  }

  return {
    nextNightMode: isInNightWindow(nowMs, schedule.startMinutes, schedule.endMinutes),
    clearOverride: schedule.overrideUntilMs !== undefined,
    nextAlarmMs,
  }
}
