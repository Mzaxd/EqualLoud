/**
 * Pure helpers for the user-owned preset list (2.1).
 *
 * The preset list lives in `chrome.storage.local` under one key and is only
 * written through the SW (`SET_PRESETS`, full-replace). A preset is a named
 * loudness scenario — target LUFS only; the boost/cut caps and True-Peak
 * ceiling are global Pro settings by design. Everything here is pure so the
 * storage boundary can stay defensive: any unknown shape coming back from
 * storage — or off the wire — is clamped back into a valid {@link UserPreset}
 * before it reaches the balance decision or the UI.
 */

import {
  DEFAULT_TARGET_LUFS,
  FACTORY_PRESETS,
  MAX_PRESETS,
  PRESET_NAME_MAX,
  PRESET_NOTE_MAX,
} from '@/audio/config'
import type { UserPreset } from '@/messages/protocol'

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v))
}

function finite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

/** Fresh id for a user-created preset. UUID where available, else time+random. */
export function newPresetId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Coerce one unknown record into a valid UserPreset. A missing target falls
 * back to the factory default; an out-of-range one is clamped; a blank custom
 * name is dropped so display falls back to labelKey; unknown fields (e.g. the
 * per-preset cap fields of the never-shipped full-config experiment) are
 * stripped.
 */
export function sanitizePreset(raw: unknown): UserPreset | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>

  const name = typeof r.name === 'string' ? r.name.trim().slice(0, PRESET_NAME_MAX) : ''
  const note = typeof r.note === 'string' ? r.note.trim().slice(0, PRESET_NOTE_MAX) : ''
  return {
    id: typeof r.id === 'string' && r.id.trim() !== '' ? r.id.trim() : newPresetId(),
    name: name !== '' ? name : undefined,
    labelKey: typeof r.labelKey === 'string' && r.labelKey !== '' ? r.labelKey : undefined,
    sourceKey: typeof r.sourceKey === 'string' && r.sourceKey !== '' ? r.sourceKey : undefined,
    note: note !== '' ? note : undefined,
    targetLufs: Math.round(
      clamp(finite(r.targetLufs) ? r.targetLufs : DEFAULT_TARGET_LUFS, -60, 0),
    ),
  }
}

/**
 * Sanitize a whole list: drops non-objects, de-duplicates by id (factory slugs
 * are stable, so a corrupt double-seed collapses), caps length at
 * {@link MAX_PRESETS}. A non-array input yields [] — callers decide whether
 * "absent" (seed factory) vs "empty array" (user deleted everything) applies.
 */
export function sanitizePresets(raw: unknown): UserPreset[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: UserPreset[] = []
  for (const item of raw) {
    if (out.length >= MAX_PRESETS) break
    const p = sanitizePreset(item)
    if (!p || seen.has(p.id)) continue
    seen.add(p.id)
    out.push(p)
  }
  return out
}

/**
 * Re-add any factory preset the user no longer has (deleted, or never seeded).
 * Existing entries are returned untouched — a user who renamed "Streaming" to
 * "My Nite List" keeps their edit; restore only fills holes, it never resets.
 */
export function restoreFactoryPresets(current: UserPreset[]): UserPreset[] {
  const ids = new Set(current.map((p) => p.id))
  const missing = FACTORY_PRESETS.filter((p) => !ids.has(p.id)).map((p) => ({ ...p }))
  return [...current, ...missing].slice(0, MAX_PRESETS)
}
