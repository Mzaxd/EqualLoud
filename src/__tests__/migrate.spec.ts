import { describe, it, expect } from 'vitest'

import {
  DEFAULT_LIMITER_SETTINGS,
  DEFAULT_MAX_GAIN_DB,
  DEFAULT_TARGET_LUFS,
  FACTORY_PRESETS,
  MAX_TARGET_LUFS,
  MIN_TARGET_LUFS,
  PRO_MAX_CUT_DB,
} from '@/audio/config'
import type { LimiterSettings, Settings } from '@/messages/protocol'
import { CURRENT_SCHEMA_VERSION, hydratePayload, migratePayload } from '@/storage/migrate'

const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  targetLufs: DEFAULT_TARGET_LUFS,
  activePresetId: 'streaming',
  maxBoostDb: DEFAULT_MAX_GAIN_DB,
  maxCutDb: PRO_MAX_CUT_DB,
  responseSpeed: 'normal',
  strengthPct: 100,
  nightMode: false,
  monoMix: false,
  channelBalance: 0,
}

describe('migratePayload', () => {
  it('returns CURRENT_SCHEMA_VERSION for empty/undefined input', () => {
    const out = migratePayload({})
    expect(out.__v).toBe(CURRENT_SCHEMA_VERSION)
  })

  it('treats a missing __v as v0 and runs the full chain to current', () => {
    // Pre-versioning data: no __v, but valid settings/limiter fields.
    const out = migratePayload({
      settings: { enabled: false, targetLufs: -20 },
      limiter: { enabled: true, thresholdDb: -2, kneeDb: 0, ratio: 4, attackMs: 1, releaseMs: 100 },
    })
    expect(out.__v).toBe(CURRENT_SCHEMA_VERSION)
    expect(out.settings?.enabled).toBe(false)
    expect(out.settings?.targetLufs).toBe(-20) // in the new range, untouched
    expect(out.limiter?.ratio).toBe(4) // in range, unchanged
  })

  it('clamps stale ratio=30 (the bug that motivated the v0→v1 clamp)', () => {
    const out = migratePayload({
      limiter: {
        enabled: true,
        thresholdDb: -2,
        kneeDb: 0,
        ratio: 30,
        attackMs: 1,
        releaseMs: 100,
      },
    })
    expect(out.limiter?.ratio).toBe(20) // clamped into [1, 20]
  })

  it('clamps ratio below 1 up to 1', () => {
    const out = migratePayload({ limiter: { ratio: 0 } })
    expect(out.limiter?.ratio).toBe(1)
  })

  it('v1→v2 clamps a stored target below the new slider floor', () => {
    const out = migratePayload({ __v: 1, settings: { targetLufs: -50 } })
    expect(out.__v).toBe(CURRENT_SCHEMA_VERSION)
    expect(out.settings?.targetLufs).toBe(MIN_TARGET_LUFS) // −50 → −36
    // Genuine fixed point: re-running from v1 converges to the same clamped record.
    expect(migratePayload({ __v: 1, settings: { targetLufs: -50 } })).toEqual(out)
  })

  it('v1→v2 clamps a stored target above the new slider ceiling', () => {
    const out = migratePayload({ __v: 1, settings: { targetLufs: 0 } })
    expect(out.__v).toBe(CURRENT_SCHEMA_VERSION)
    expect(out.settings?.targetLufs).toBe(MAX_TARGET_LUFS) // 0 → −6
  })

  it('v1→v2 passes in-range targets through untouched', () => {
    const out = migratePayload({ __v: 1, settings: { targetLufs: -14 } })
    expect(out.__v).toBe(CURRENT_SCHEMA_VERSION)
    expect(out.settings?.targetLufs).toBe(-14)
  })

  it('v1→v2 drops a non-finite stored target so hydrate falls back to the default', () => {
    for (const bad of [Infinity, -Infinity, NaN]) {
      const out = migratePayload({ __v: 1, settings: { targetLufs: bad } })
      expect(out.__v).toBe(CURRENT_SCHEMA_VERSION)
      expect(out.settings?.targetLufs).toBeUndefined()
    }
  })

  it('drops settings fields of the wrong type (corrupt storage)', () => {
    const out = migratePayload({
      settings: { enabled: 'yes' as unknown as boolean, targetLufs: 'loud' as unknown as number },
    })
    // Both invalid fields are dropped; nothing is kept.
    expect(out.settings?.enabled).toBeUndefined()
    expect(out.settings?.targetLufs).toBeUndefined()
  })

  it('keeps NaN targetLufs out (would mute tabs via NaN gain)', () => {
    const out = migratePayload({ settings: { targetLufs: NaN } })
    expect(out.settings?.targetLufs).toBeUndefined()
  })

  it('is idempotent: running it twice yields the same result', () => {
    const input = { settings: { targetLufs: -14 }, limiter: { ratio: 30 } }
    const once = migratePayload(input)
    const twice = migratePayload(once)
    expect(twice).toEqual(once)
  })

  it('is a no-op on already-current data', () => {
    const current = {
      __v: CURRENT_SCHEMA_VERSION,
      settings: { enabled: true, targetLufs: -14 },
      limiter: { ...DEFAULT_LIMITER_SETTINGS },
    }
    const out = migratePayload(current)
    expect(out).toEqual(current)
  })
})

describe('migrate v2→v3 (pro settings + presets)', () => {
  it('seeds the factory presets when a v2 payload has none', () => {
    const out = migratePayload({ __v: 2, settings: { enabled: true, targetLufs: -14 } })
    expect(out.__v).toBe(CURRENT_SCHEMA_VERSION)
    expect(out.presets).toEqual(FACTORY_PRESETS.map((p) => ({ ...p })))
    expect(out.presets).toHaveLength(2)
  })

  it('leaves absent pro fields absent (hydrate fills pre-2.2 defaults)', () => {
    const out = migratePayload({ __v: 2, settings: { targetLufs: -14 } })
    expect(out.settings?.maxBoostDb).toBeUndefined()
    expect(out.settings?.maxCutDb).toBeUndefined()
  })

  it('derives activePresetId from the stored target when it sits on a factory preset', () => {
    const streaming = migratePayload({ __v: 2, settings: { targetLufs: -14 } })
    expect(streaming.settings?.activePresetId).toBe('streaming')
    const broadcast = migratePayload({ __v: 2, settings: { targetLufs: -23 } })
    expect(broadcast.settings?.activePresetId).toBe('broadcast')
  })

  it('sets activePresetId to explicit null for a custom target (never a guess)', () => {
    const out = migratePayload({ __v: 2, settings: { targetLufs: -30 } })
    expect(out.settings?.activePresetId).toBeNull()
  })

  it('preserves an already-valid activePresetId string', () => {
    const out = migratePayload({ __v: 2, settings: { activePresetId: 'mine' } })
    expect(out.settings?.activePresetId).toBe('mine')
  })

  it('drops a corrupt non-string activePresetId (re-derived)', () => {
    const out = migratePayload({
      __v: 2,
      settings: { targetLufs: -14, activePresetId: 42 as unknown as string },
    })
    expect(out.settings?.activePresetId).toBe('streaming')
  })

  it('clamps corrupt pro fields into their adjustable ranges', () => {
    const out = migratePayload({
      __v: 2,
      settings: { maxBoostDb: 99, maxCutDb: -5 },
    })
    expect(out.settings?.maxBoostDb).toBe(DEFAULT_MAX_GAIN_DB)
    expect(out.settings?.maxCutDb).toBe(0)
  })

  it('keeps valid pro field values untouched', () => {
    const out = migratePayload({
      __v: 2,
      settings: { maxBoostDb: 6, maxCutDb: 12 },
    })
    expect(out.settings?.maxBoostDb).toBe(6)
    expect(out.settings?.maxCutDb).toBe(12)
  })

  it('drops non-number pro fields (corrupt storage) instead of clamping NaN', () => {
    const out = migratePayload({
      __v: 2,
      settings: { maxBoostDb: 'loud' as unknown as number },
    })
    expect(out.settings?.maxBoostDb).toBeUndefined()
  })

  it('keeps a valid responseSpeed tier and clamps strengthPct into range', () => {
    const out = migratePayload({
      __v: 2,
      settings: { responseSpeed: 'slow', strengthPct: 250 },
    })
    expect(out.settings?.responseSpeed).toBe('slow')
    expect(out.settings?.strengthPct).toBe(100)
  })

  it('drops corrupt responseSpeed/strengthPct (hydrate re-defaults)', () => {
    const out = migratePayload({
      __v: 2,
      settings: {
        responseSpeed: 'warp' as unknown as 'fast',
        strengthPct: NaN,
      },
    })
    expect(out.settings?.responseSpeed).toBeUndefined()
    expect(out.settings?.strengthPct).toBeUndefined()
  })

  it('sanitizes a stored preset list and strips the never-shipped cap fields', () => {
    const out = migratePayload({
      __v: 2,
      presets: [
        { id: 'mine', name: 'Mine', targetLufs: -20, maxBoostDb: 6, maxCutDb: 10, ceilingDbtp: -2 },
        null,
        { id: 'streaming' },
        { id: 'streaming', targetLufs: -9 },
      ],
    })
    expect(out.presets).toEqual([
      { id: 'mine', name: 'Mine', labelKey: undefined, sourceKey: undefined, targetLufs: -20 },
      {
        id: 'streaming',
        name: undefined,
        labelKey: undefined,
        sourceKey: undefined,
        targetLufs: -14,
      },
    ])
  })

  it('upgrades a 2.1.0 v2 payload (target-clamped, no pro fields) end-to-end', () => {
    // The exact shape the 2.1.0 release wrote: __v 2, targetLufs already in
    // the [−36, −6] range, nothing else. v2→v3 must seed presets + derive the
    // active preset without touching the stored target.
    const out = migratePayload({ __v: 2, settings: { enabled: true, targetLufs: -14 } })
    expect(out.__v).toBe(CURRENT_SCHEMA_VERSION)
    expect(out.settings?.targetLufs).toBe(-14)
    expect(out.settings?.activePresetId).toBe('streaming')
    expect(out.siteRuleMode).toBe('blacklist')
    expect(out.siteRules).toEqual([])
    expect((out.presets as Array<{ id: string }>).map((p) => p.id)).toEqual([
      'streaming',
      'broadcast',
    ])
  })
})

describe('hydratePayload presets', () => {
  it('fills the factory list when presets are absent', () => {
    const out = hydratePayload(undefined, DEFAULT_SETTINGS)
    expect(out.presets.map((p) => p.id)).toEqual(['streaming', 'broadcast'])
    expect(out.settings).toEqual(DEFAULT_SETTINGS)
  })

  it('preserves an explicitly empty list (user deleted every preset)', () => {
    const out = hydratePayload({ __v: 2, presets: [] }, DEFAULT_SETTINGS)
    expect(out.presets).toEqual([])
  })

  it('treats a corrupt non-array presets value as absent', () => {
    const out = hydratePayload({ __v: 2, presets: 'garbage' }, DEFAULT_SETTINGS)
    expect(out.presets).toEqual(FACTORY_PRESETS.map((p) => ({ ...p })))
  })
})

describe('hydratePayload', () => {
  it('fills defaults for missing settings/limiter on a fresh install', () => {
    const out = hydratePayload(undefined, DEFAULT_SETTINGS)
    expect(out.__v).toBe(CURRENT_SCHEMA_VERSION)
    expect(out.settings).toEqual(DEFAULT_SETTINGS)
    expect(out.limiter).toEqual(DEFAULT_LIMITER_SETTINGS)
  })

  it('preserves valid stored values, only defaults the missing ones', () => {
    const out = hydratePayload({ settings: { targetLufs: -18 } }, DEFAULT_SETTINGS)
    expect(out.settings.targetLufs).toBe(-18)
    expect(out.settings.enabled).toBe(true) // default filled in
    expect(out.limiter).toEqual(DEFAULT_LIMITER_SETTINGS)
  })

  it('returns the full limiter shape even when storage had a partial limiter', () => {
    const partial: Partial<LimiterSettings> = { enabled: false }
    const out = hydratePayload({ limiter: partial }, DEFAULT_SETTINGS)
    expect(out.limiter.enabled).toBe(false)
    // The rest come from DEFAULT_LIMITER_SETTINGS.
    expect(out.limiter.ratio).toBe(DEFAULT_LIMITER_SETTINGS.ratio)
    expect(out.limiter.thresholdDb).toBe(DEFAULT_LIMITER_SETTINGS.thresholdDb)
  })

  it('runs the v0→v1 ratio clamp before hydrating', () => {
    const out = hydratePayload(
      { limiter: { ratio: 30 } as Partial<LimiterSettings> },
      DEFAULT_SETTINGS,
    )
    expect(out.limiter.ratio).toBe(20)
  })
})
