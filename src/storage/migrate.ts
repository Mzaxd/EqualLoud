/**
 * Versioned storage schema + migration chain for EqualLoud.
 *
 * Problem this solves: `chrome.storage.local` persists across extension
 * upgrades, but the shape of `settings` / `limiter` evolves. The old code did a
 * defensive per-field type-check on every load — that handles "stale field of
 * the wrong type" but cannot handle renames, structural changes, or multi-step
 * upgrades (a user who skips v2 and goes v1→v3 directly).
 *
 * Pattern: each stored record carries a `__v`. On load we read the stored
 * version, then run it through a sequential chain of `migrate_vN_vNplus1`
 * functions until it reaches {@link CURRENT_SCHEMA_VERSION}. Each step is pure,
 * idempotent and defensive (assumes fields may be missing / corrupt). The SW
 * can be terminated mid-migration; a re-run converges because each step checks
 * the version it sees, not the global state.
 *
 * The existing field-type validation and the `ratio` clamp live on as the body
 * of `migrate_v0_v1` — the first migration, applied to any pre-versioning data.
 */

import {
  DEFAULT_LIMITER_SETTINGS,
  DEFAULT_MAX_GAIN_DB,
  DEFAULT_MONO_MIX,
  FACTORY_PRESETS,
  isResponseSpeed,
  MAX_TARGET_LUFS,
  MIN_TARGET_LUFS,
  normalizeChannelBalance,
  PRO_MAX_CUT_DB,
  STRENGTH_MAX_PCT,
  STRENGTH_MIN_PCT,
} from '@/audio/config'
import { sanitizeNightSchedule } from '@/audio/night-schedule'
import type {
  LimiterSettings,
  Settings,
  SiteRule,
  SiteRuleMode,
  UserPreset,
} from '@/messages/protocol'
import { sanitizePresets } from '@/storage/presets'
import { normalizeSiteRuleMode, sanitizeSiteRules } from '@/storage/site-rules'

/**
 * The current schema version. Bump this whenever you change the shape of the
 * stored `settings` / `limiter` / `presets` / `siteRules` objects, and append
 * a new `migrate_vN_vNplus1` step below.
 */
export const CURRENT_SCHEMA_VERSION = 4

/** What we expect to read back from storage (version-tagged payload). */
export interface VersionedPayload {
  /** Schema version; absent on pre-versioning data (treated as 0). */
  __v?: number
  settings?: Partial<Settings>
  limiter?: Partial<LimiterSettings>
  /** Raw (unvalidated) stored preset list — sanitize before use. */
  presets?: unknown
  /** Per-site rule strategy (added in v4 / 2.3.0). */
  siteRuleMode?: unknown
  /** Raw (unvalidated) per-site rule list (added in v4 / 2.3.0). */
  siteRules?: unknown
}

export interface MigratedPayload {
  __v: number
  settings: Settings
  limiter: LimiterSettings
  presets: UserPreset[]
  siteRuleMode: SiteRuleMode
  siteRules: SiteRule[]
}

/**
 * v0 → v1: the original defensive validation, now formalised as a migration.
 *
 * - Drops any `settings` field whose type is wrong (a corrupt or future-version
 *   object could put a non-number into `targetLufs`, which would propagate as a
 *   NaN gain and silently mute tabs).
 * - Clamps `limiter.ratio` into the Web Audio `[1, 20]` range. Older versions
 *   defaulted to ratio=30; without this the stale value re-triggers the
 *   "value 30 outside nominal range [1, 20]" console warning on every load.
 * - Clamps every other limiter param into its nominal range too, so a corrupt
 *   value never reaches the DynamicsCompressorNode.
 *
 * Idempotent: running it on an already-v1 payload is a no-op (the clamps are
 * fixed points, the type checks pass through valid values unchanged).
 */
function migrate_v0_v1(payload: VersionedPayload): VersionedPayload {
  // NOTE: do NOT set __v here — the migratePayload() loop owns version
  // bookkeeping. Each step only transforms the data shape.
  const out: VersionedPayload = {}
  // Carry forward v3/v4 fields untouched if a stored __v was missing/corrupt.
  if ('presets' in payload) out.presets = payload.presets
  if ('siteRuleMode' in payload) out.siteRuleMode = payload.siteRuleMode
  if ('siteRules' in payload) out.siteRules = payload.siteRules

  // --- settings ---
  const s = payload.settings
  if (s) {
    const picked: Partial<Settings> = {}
    if (typeof s.enabled === 'boolean') picked.enabled = s.enabled
    if (typeof s.targetLufs === 'number' && Number.isFinite(s.targetLufs)) {
      picked.targetLufs = s.targetLufs
    }
    if (Object.keys(picked).length > 0) out.settings = picked
  }

  // --- limiter ---
  const l = payload.limiter
  if (l) {
    const picked: Partial<LimiterSettings> = {}
    if (typeof l.enabled === 'boolean') picked.enabled = l.enabled
    for (const k of ['thresholdDb', 'kneeDb', 'attackMs', 'releaseMs'] as const) {
      const v = l[k]
      if (typeof v === 'number' && Number.isFinite(v)) picked[k] = v
    }
    if (typeof l.ratio === 'number' && Number.isFinite(l.ratio)) {
      // Clamp to the Web Audio DynamicsCompressorNode range [1, 20].
      picked.ratio = Math.min(20, Math.max(1, l.ratio))
    }
    if (Object.keys(picked).length > 0) out.limiter = picked
  }

  return out
}

/**
 * v1 → v2 (2.1.0): the user-facing target-LUFS axis shrank from [−60, 0] to
 * [−36, −6]
 * (docs/superpowers/specs/2026-08-30-target-lufs-slider-range-design.md).
 * Clamp a stored target into the new range so a value no slider surface can
 * display (e.g. a −50 set under the old axis) converges to the nearest
 * reachable setting instead of surviving as an invisible outlier. In-range
 * values — every preset and the −14 factory default — pass through.
 * Non-finite / corrupt values (NaN, ±Infinity, wrong type) are dropped, not
 * clamped, so hydratePayload falls back to DEFAULT_TARGET_LUFS.
 *
 * Idempotent: clamped values are fixed points. Does NOT set __v — the
 * migratePayload() loop owns version bookkeeping.
 */
function migrate_v1_v2(payload: VersionedPayload): VersionedPayload {
  const s = payload.settings
  if (!s) return payload
  const picked: Partial<Settings> = { ...s }
  const t = picked.targetLufs
  if (typeof t === 'number' && Number.isFinite(t)) {
    picked.targetLufs = Math.min(MAX_TARGET_LUFS, Math.max(MIN_TARGET_LUFS, t))
  } else {
    // Corrupt/non-finite (NaN, ±Infinity, wrong type): drop the field so
    // hydratePayload falls back to DEFAULT_TARGET_LUFS — same convention as
    // migrate_v0_v1. A bare clamp cannot rescue NaN (Math.min/max return it).
    delete picked.targetLufs
  }
  return { ...payload, settings: picked }
}

/**
 * v2 → v3 (2.2): pro settings + the user-owned preset list. v2 payloads —
 * including everything written by the 2.1.0 target-clamp release — predate
 * these fields, so this step upgrades them:
 *
 * - `settings` gains `maxBoostDb` / `maxCutDb` / `responseSpeed` /
 *   `strengthPct` (values of the right type are clamped into their adjustable
 *   ranges; absent fields stay absent — hydratePayload fills factory defaults
 *   equal to pre-2.2 behaviour, so upgrading changes nothing audibly) and
 *   `activePresetId`. The active preset is *derived* for upgraders: target
 *   sitting exactly on a factory preset → that preset is active; anything
 *   else → explicit null ("custom"), so the main slider never silently writes
 *   into a preset the user never chose.
 * - `presets` seeds the factory list (target-only scenarios) when absent. A
 *   stored array is sanitized in place (corrupt entries dropped/clamped,
 *   duplicate ids collapsed, unknown fields like the never-shipped per-preset
 *   cap fields stripped) rather than replaced, so an upgrade never discards
 *   user edits.
 */
function migrate_v2_v3(payload: VersionedPayload): VersionedPayload {
  const out: VersionedPayload = { ...payload }

  const s = payload.settings
  if (s) {
    const picked: Partial<Settings> = { ...s }
    if (typeof s.maxBoostDb === 'number' && Number.isFinite(s.maxBoostDb)) {
      picked.maxBoostDb = Math.min(DEFAULT_MAX_GAIN_DB, Math.max(0, s.maxBoostDb))
    } else {
      // Corrupt/non-number: drop rather than pass through (a string here would
      // surface as NaN gain math downstream). hydratePayload re-defaults it.
      delete picked.maxBoostDb
    }
    if (typeof s.maxCutDb === 'number' && Number.isFinite(s.maxCutDb)) {
      picked.maxCutDb = Math.min(PRO_MAX_CUT_DB, Math.max(0, s.maxCutDb))
    } else {
      delete picked.maxCutDb
    }
    // Reaction speed + strength (Pro settings): same defensive pattern as
    // the caps — valid values pass (strength clamped into its slider range),
    // anything else is dropped so hydratePayload re-defaults it.
    if (isResponseSpeed(s.responseSpeed)) {
      picked.responseSpeed = s.responseSpeed
    } else {
      delete picked.responseSpeed
    }
    if (typeof s.strengthPct === 'number' && Number.isFinite(s.strengthPct)) {
      picked.strengthPct = Math.min(STRENGTH_MAX_PCT, Math.max(STRENGTH_MIN_PCT, s.strengthPct))
    } else {
      delete picked.strengthPct
    }
    if (typeof s.activePresetId === 'string' && s.activePresetId.trim() !== '') {
      picked.activePresetId = s.activePresetId
    } else {
      const target =
        typeof s.targetLufs === 'number' && Number.isFinite(s.targetLufs) ? s.targetLufs : undefined
      const match = FACTORY_PRESETS.find((p) => p.targetLufs === target)
      picked.activePresetId = match ? match.id : null
    }
    out.settings = picked
  }

  out.presets = Array.isArray(payload.presets)
    ? sanitizePresets(payload.presets)
    : FACTORY_PRESETS.map((p) => ({ ...p }))

  return out
}

/**
 * v3 → v4 (2.3.0): per-site blacklist/whitelist rules and Night Mode overlay.
 *
 * - `settings.nightMode` defaults to `false` (valid booleans pass through).
 * - `siteRuleMode` normalises to `'blacklist'` unless explicitly `'whitelist'`.
 * - `siteRules` is sanitized (invalid hostnames dropped, deduplicated, capped).
 */
function migrate_v3_v4(payload: VersionedPayload): VersionedPayload {
  const out: VersionedPayload = { ...payload }

  const s = payload.settings
  if (s) {
    const picked: Partial<Settings> = { ...s }
    if (typeof s.nightMode !== 'boolean') {
      delete picked.nightMode
    }
    out.settings = picked
  }

  out.siteRuleMode = normalizeSiteRuleMode(payload.siteRuleMode)
  out.siteRules = sanitizeSiteRules(payload.siteRules)

  return out
}

/**
 * The ordered list of migrations. Index N migrates version N → N+1.
 * To add v4 → v5: append `{ from: 4, migrate: migrate_v4_v5 }` here.
 */
const MIGRATIONS: { from: number; migrate: (p: VersionedPayload) => VersionedPayload }[] = [
  { from: 0, migrate: migrate_v0_v1 },
  { from: 1, migrate: migrate_v1_v2 },
  { from: 2, migrate: migrate_v2_v3 },
  { from: 3, migrate: migrate_v3_v4 },
]

/**
 * Run a stored payload through every migration step it needs to reach
 * {@link CURRENT_SCHEMA_VERSION}. Pure and idempotent: safe to call on every
 * load and on already-current data.
 */
export function migratePayload(input: VersionedPayload): VersionedPayload {
  let v = input.__v ?? 0
  let current = input
  while (v < CURRENT_SCHEMA_VERSION) {
    const step = MIGRATIONS.find((m) => m.from === v)
    if (!step) {
      // No migration registered for this version gap — stop rather than risk a
      // silent data-shape mismatch. The version stays where it is so the next
      // load re-attempts (in case a step was added in the meantime).
      break
    }
    current = step.migrate(current)
    v = (current.__v ?? step.from) + 1
    current = { ...current, __v: v }
  }
  return current
}

/**
 * Build a fully-populated {@link MigratedPayload} from a (possibly partial /
 * pre-versioning) stored record, falling back to defaults for any missing
 * field. This is what the SW uses to seed its in-memory state on load.
 */
export function hydratePayload(
  input: VersionedPayload | undefined,
  defaultSettings: Settings,
): MigratedPayload {
  const migrated = migratePayload(input ?? {})
  const mergedSettings: Settings = { ...defaultSettings, ...(migrated.settings ?? {}) }
  if (typeof mergedSettings.monoMix !== 'boolean') {
    mergedSettings.monoMix = DEFAULT_MONO_MIX
  }
  mergedSettings.channelBalance = normalizeChannelBalance(mergedSettings.channelBalance)
  if (mergedSettings.nightSchedule !== undefined) {
    mergedSettings.nightSchedule = sanitizeNightSchedule(mergedSettings.nightSchedule)
  }
  return {
    __v: migrated.__v ?? CURRENT_SCHEMA_VERSION,
    settings: mergedSettings,
    limiter: { ...DEFAULT_LIMITER_SETTINGS, ...(migrated.limiter ?? {}) },
    // Absent (never seeded / corrupt non-array) → factory list. A present
    // array is taken as-is after sanitize — even empty, because "user deleted
    // every preset" is a valid state that restore-factory can reverse.
    presets: Array.isArray(migrated.presets)
      ? sanitizePresets(migrated.presets)
      : FACTORY_PRESETS.map((p) => ({ ...p })),
    siteRuleMode: normalizeSiteRuleMode(migrated.siteRuleMode),
    siteRules: sanitizeSiteRules(migrated.siteRules),
  }
}
