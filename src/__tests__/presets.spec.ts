import { describe, it, expect } from 'vitest'

import { FACTORY_PRESETS, MAX_PRESETS } from '@/audio/config'
import {
  newPresetId,
  restoreFactoryPresets,
  sanitizePreset,
  sanitizePresets,
} from '@/storage/presets'

describe('sanitizePreset', () => {
  it('rebuilds a valid preset from minimal input using factory defaults', () => {
    const p = sanitizePreset({ id: 'x' })
    expect(p).toEqual({
      id: 'x',
      name: undefined,
      labelKey: undefined,
      sourceKey: undefined,
      targetLufs: -14,
    })
  })

  it('clamps the target into [-60, 0] and rounds to whole LUFS', () => {
    expect(sanitizePreset({ id: 'x', targetLufs: -900 })?.targetLufs).toBe(-60)
    expect(sanitizePreset({ id: 'x', targetLufs: 12 })?.targetLufs).toBe(0)
    expect(sanitizePreset({ id: 'x', targetLufs: -14.6 })?.targetLufs).toBe(-15)
  })

  it('strips unknown fields (the never-shipped per-preset cap fields)', () => {
    const p = sanitizePreset({
      id: 'x',
      targetLufs: -20,
      maxBoostDb: 6,
      maxCutDb: 10,
      ceilingDbtp: -2,
    })
    expect(p).toEqual({
      id: 'x',
      name: undefined,
      labelKey: undefined,
      sourceKey: undefined,
      targetLufs: -20,
    })
  })

  it('drops NaN targets (corrupt storage) instead of clamping to NaN', () => {
    expect(sanitizePreset({ id: 'x', targetLufs: NaN })?.targetLufs).toBe(-14)
  })

  it('truncates over-long names and drops blank ones', () => {
    expect(sanitizePreset({ id: 'x', name: '  '.repeat(5) })?.name).toBeUndefined()
    expect(sanitizePreset({ id: 'x', name: 'a'.repeat(40) })?.name).toHaveLength(24)
  })

  it('keeps labelKey/sourceKey only when non-empty strings', () => {
    const p = sanitizePreset({ id: 'x', labelKey: '', sourceKey: 'preset.sources.streaming' })
    expect(p?.labelKey).toBeUndefined()
    expect(p?.sourceKey).toBe('preset.sources.streaming')
  })

  it('sanitizes the note: trims, slices to PRESET_NOTE_MAX, drops when blank', () => {
    expect(sanitizePreset({ id: 'x', note: '  night mode  ' })?.note).toBe('night mode')
    expect(sanitizePreset({ id: 'x', note: '   ' })?.note).toBeUndefined()
    expect(sanitizePreset({ id: 'x', note: 'x'.repeat(500) })?.note).toHaveLength(100)
    // A non-string note is dropped, not coerced.
    expect(sanitizePreset({ id: 'x', note: 42 as unknown as string })?.note).toBeUndefined()
  })

  it('generates an id when the stored one is blank', () => {
    const p = sanitizePreset({ name: 'No id' })
    expect(p?.id).toBeTruthy()
    expect(p?.id).not.toBe('')
  })

  it('returns null for non-object input', () => {
    expect(sanitizePreset(null)).toBeNull()
    expect(sanitizePreset('x')).toBeNull()
    expect(sanitizePreset(42)).toBeNull()
  })
})

describe('sanitizePresets', () => {
  it('returns [] for non-array input', () => {
    expect(sanitizePresets(undefined)).toEqual([])
    expect(sanitizePresets('nope')).toEqual([])
  })

  it('drops invalid entries and duplicate ids (first wins)', () => {
    const out = sanitizePresets([
      { id: 'a', name: 'A' },
      null,
      { id: 'a', name: 'A dupe' },
      { id: 'b', name: 'B' },
    ])
    expect(out.map((p) => p.id)).toEqual(['a', 'b'])
    expect(out[0]!.name).toBe('A')
  })

  it('caps the list at MAX_PRESETS', () => {
    const raw = Array.from({ length: MAX_PRESETS + 10 }, (_, i) => ({ id: `p${i}` }))
    expect(sanitizePresets(raw)).toHaveLength(MAX_PRESETS)
  })
})

describe('restoreFactoryPresets', () => {
  it('re-adds missing factory presets after user deletions', () => {
    const out = restoreFactoryPresets([{ id: 'mine', name: 'Mine', targetLufs: -20 }])
    expect(out.map((p) => p.id)).toEqual(['mine', 'streaming', 'broadcast'])
  })

  it('never overwrites user edits to a factory preset', () => {
    const out = restoreFactoryPresets([{ id: 'streaming', name: 'Renamed', targetLufs: -10 }])
    const streaming = out.find((p) => p.id === 'streaming')
    expect(streaming?.name).toBe('Renamed')
    expect(streaming?.targetLufs).toBe(-10)
  })

  it('is a no-op when everything is present', () => {
    const list = FACTORY_PRESETS.map((p) => ({ ...p }))
    expect(restoreFactoryPresets(list)).toEqual(list)
  })
})

describe('newPresetId', () => {
  it('produces unique ids', () => {
    const ids = new Set(Array.from({ length: 50 }, () => newPresetId()))
    expect(ids.size).toBe(50)
  })
})
