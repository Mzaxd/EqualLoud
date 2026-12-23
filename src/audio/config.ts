/**
 * Centralised, tunable configuration for EqualLoud.
 *
 * Every knob that might need tuning lives here so the rest of the codebase can
 * `import { ... } from '@/audio/config'` instead of scattering magic numbers.
 * See PRD §9 for the rationale behind each default.
 */

import type { UserPreset } from '@/messages/protocol'

// ---------------------------------------------------------------------------
// User-facing settings (persisted via chrome.storage.local by the SW)
// ---------------------------------------------------------------------------

/** Default target loudness each tab converges toward (LUFS, EBU R128-ish). */
export const DEFAULT_TARGET_LUFS = -14

/**
 * Slider-range bounds for the user-facing target control (popup meter and
 * options page). The old [−60, 0] axis wasted ~40 % of its travel: above
 * −8 LUFS a target can never converge (a full-scale sine integrates to
 * ≈ −3 LUFS and the −1 dBTP output limiter caps real program material near
 * −9), and below −36 is near-silence nobody targets (lowest real delivery
 * standard: broadcast −23). [−36, −6] covers every preset with ≥ 8 LU
 * headroom above and 13 LU margin below, and roughly doubles the popup
 * track's drag resolution (~5 px/LU → ~10 px/LU on the 348 px popup).
 */
export const MIN_TARGET_LUFS = -36
export const MAX_TARGET_LUFS = -6

/**
 * Per-tab maximum positive gain. Boosting quiet content toward the target is
 * desirable, but an unbounded boost amplifies the noise floor unpleasantly.
 *
 * +24 dB lets a −38 LUFS source reach the −14 streaming target — covering ASMR,
 * quiet podcasts, and old recordings that +12 dB left inaudible. The output
 * Protection limiter (−1 dBTP) is the safety net against clipping at high
 * boost, so the only cost of a generous ceiling is more audible noise floor on
 * genuinely quiet/low-quality sources, which is an acceptable trade-off
 * (the user couldn't hear the content anyway).
 */
export const DEFAULT_MAX_GAIN_DB = 24

/** Per-tab minimum gain (slider floor). Effectively silence. */
export const DEFAULT_MIN_GAIN_DB = -60

/**
 * Upper bound of the user-facing "max cut" Pro setting (positive magnitude).
 * Matches the balance floor (−{@link DEFAULT_MIN_GAIN_DB}): at the default the
 * user attenuation ceiling is effectively unbounded (pre-2.1 behaviour).
 */
export const PRO_MAX_CUT_DB = 60

/**
 * True-Peak ceiling adjustable range for the Pro panel / presets. The factory
 * default stays {@link DEFAULT_CEILING_DBTP} (−1 dBTP, EBU R128); the lower
 * bound only exists so a corrupt value can never be un-clamped.
 */
export const CEILING_MIN_DBTP = -10
export const CEILING_MAX_DBTP = 0

/** Longest allowed user preset name (kept short for the popup segmented row). */
export const PRESET_NAME_MAX = 24

/** Longest allowed preset note (the "?" bubble wraps, but not forever). */
export const PRESET_NOTE_MAX = 100

/** Cap on the stored preset list — the popup row wraps, but not forever. */
export const MAX_PRESETS = 20

/** Cap on the stored per-site rule list. */
export const MAX_SITE_RULES = 200

/**
 * Night Mode overlay (v2.3.0): a single-tap consumer profile that tames loud
 * explosions/ads and lifts quiet dialogue without overwriting the user's own
 * presets or Pro settings. Toggling Night Mode off restores the user's exact
 * saved settings.
 */
export const NIGHT_MODE_PROFILE = {
  targetLufs: -18,
  maxBoostDb: 18,
  maxCutDb: 60,
  responseSpeed: 'fast' as const,
  strengthPct: 100,
} as const

/** Uninstall survey / feedback page opened when the user removes EqualLoud. */
export const UNINSTALL_SURVEY_URL = 'https://tally.so/r/RWz0Md'

/** Public Chrome Web Store listing URL (used by the gentle review nudge). */
export const CHROME_WEB_STORE_URL =
  'https://chromewebstore.google.com/detail/equalloud/indjkibjlajgngohiclekacackpephan/reviews'

/** Days installed before the one-time, dismissible review nudge may appear. */
export const REVIEW_NUDGE_MIN_DAYS = 7
/** Minimum distinct tabs balanced before the review nudge may appear. */
export const REVIEW_NUDGE_MIN_TABS = 10

// ---------------------------------------------------------------------------
// Normalisation strength + response speed (2.1 Pro settings)
// ---------------------------------------------------------------------------

/** Default mono-mix state (Pro panel, 3.1): false = preserve stereo. */
export const DEFAULT_MONO_MIX = false

/** Default L/R channel balance (Pro panel, 3.1): 0 = center. */
export const DEFAULT_CHANNEL_BALANCE = 0

/** Inclusive L/R channel balance bounds (−1 = full left, +1 = full right). */
export const CHANNEL_BALANCE_MIN = -1
export const CHANNEL_BALANCE_MAX = 1

/**
 * Clamp and round a channel balance value to 2 decimal places.
 * Non-finite inputs fall back to {@link DEFAULT_CHANNEL_BALANCE}.
 */
export function normalizeChannelBalance(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_CHANNEL_BALANCE
  const clamped = Math.min(CHANNEL_BALANCE_MAX, Math.max(CHANNEL_BALANCE_MIN, raw))
  return Math.round(clamped * 100) / 100
}

/**
 * Inclusive slider range for the "normalisation strength" percentage. The
 * floor exists so the extension can never be dialed into a does-nothing
 * state by accident — 10% is already extremely soft.
 */
export const STRENGTH_MIN_PCT = 10
export const STRENGTH_MAX_PCT = 100

/**
 * User-facing reaction-speed tier. `scale` multiplies the gain-smoothing time
 * constants (and divides the upward slew rate); `throttleMs` is the balance
 * decision period in the SW. 'normal' equals the pre-2.1 tuned constants.
 */
export type ResponseSpeed = 'fast' | 'normal' | 'slow'

export interface ResponseTier {
  /** Multiplier on GAIN_SMOOTH_TC / GAIN_ATTACK_TC; rise rate divides by it. */
  scale: number
  /** Balance-decision throttle period (epoch ms) in the SW. */
  throttleMs: number
}

export const RESPONSE_TIERS: Record<ResponseSpeed, ResponseTier> = {
  fast: { scale: 0.5, throttleMs: 50 },
  normal: { scale: 1, throttleMs: 100 },
  slow: { scale: 2, throttleMs: 200 },
}

/** Type guard for a stored/wire reaction-speed value. */
export function isResponseSpeed(raw: unknown): raw is ResponseSpeed {
  return raw === 'fast' || raw === 'normal' || raw === 'slow'
}

/** Coerce an unknown stored value into a valid tier (default 'normal'). */
export function normalizeResponseSpeed(raw: unknown): ResponseSpeed {
  return isResponseSpeed(raw) ? raw : 'normal'
}

// ---------------------------------------------------------------------------
// Auto-balance tuning (re-exported from balance.ts for single import site)
// ---------------------------------------------------------------------------

export {
  /** Minimum LUFS blocks before a tab's measurement is trusted. */
  MIN_BLOCKS_FOR_RELIABLE_LUFS,
  /** Minimum spacing between auto-balance runs (epoch ms). */
  BALANCE_THROTTLE_MS,
} from './balance'

// ---------------------------------------------------------------------------
// Content script tuning
// ---------------------------------------------------------------------------

/**
 * Time constant (seconds) used by GainNode.setTargetAtTime when applying a new
 * gain decision. 50 ms glides between the ~10 Hz balance updates without
 * zipper clicks. Used for gain *increases* (boosting quiet content toward
 * the target); gain decreases use the faster {@link GAIN_ATTACK_TC}.
 *
 * Note: the offline tuner (eval/tune.ts) explored reducing this to 0.02 but
 * the improvement was marginal (~2%) and it would eliminate the deliberate
 * attack/release asymmetry (fast decrease / slow increase) that protects
 * against zipper noise on boosts. Kept at 0.05 pending real-audio validation.
 */
export const GAIN_SMOOTH_TC = 0.05

/**
 * Faster time constant for gain *decreases* (attenuating loud content). A gain
 * drop never causes a click (there is less energy, never a discontinuity that
 * exceeds the previous sample), so we can attack faster than the release —
 * this lets a too-loud tab be pulled down in ~60 ms (3τ) instead of ~150 ms,
 * which is exactly the case where fast response matters most (a blaring video
 * at start). Boosts still use {@link GAIN_SMOOTH_TC} to avoid zipper noise on
 * the way up.
 */
export const GAIN_ATTACK_TC = 0.02

/**
 * Upward gain slew rate cap applied by GainSlew at the setGain entry point.
 * +6 dB arrives in ~0.3 s as a smooth swell; a wrong (too-high) decision can
 * only climb rate × time-before-correction before the corrected decision
 * lands, so startup blasts are bounded instead of instantaneous (spec §1.3).
 */
export const GAIN_RISE_RATE_DB_PER_S = 20

/** How often the content script reports its measured LUFS to the SW (Hz). */
export const LUFS_REPORT_HZ = 10

/**
 * Boosted report rate used during the first ~1 s after a primary media element
 * attaches. Faster heartbeats during warm-up cut the message-alignment latency
 * from ~100 ms to ~40 ms, so the SW sees the first usable measurement within a
 * couple of quantum ticks instead of waiting up to one full 10 Hz period. After
 * {@link BOOST_REPORT_MS} elapses the rate drops back to {@link LUFS_REPORT_HZ}.
 */
export const BOOST_REPORT_HZ = 25

/** Wall-clock window after attach during which the boosted report rate applies. */
export const BOOST_REPORT_MS = 1000

// ---------------------------------------------------------------------------
// Limiter defaults (output protection against post-boost clipping)
// ---------------------------------------------------------------------------

export const DEFAULT_LIMITER_SETTINGS = {
  // Tuned by the offline tuner (eval/tune.ts). The Stage-2 sweep showed a
  // strong directional preference toward more aggressive limiting (lower
  // threshold, higher ratio, faster attack, slower release) — the optimizer
  // hit the grid boundary on every axis. We adopt the midpoint between the
  // old defaults and the optimizer's edge recommendation as a conservative
  // step: more responsive on transients than before, but not at the extreme.
  // Subject to A/B listening validation; revert if it sounds "pumped/squashed".
  //
  // 2.0: thresholdDb is now the user-facing "True-Peak Ceiling". Default
  // lowered from −2 to −1 dBTP to align with EBU R128's delivery ceiling
  // (EBU Tech 3341 §6.7). The other four params are no longer exposed in the
  // UI — a professional review found them imperceptible for the
  // DynamicsCompressorNode-based protection used here (it has a fixed ~6 ms
  // lookahead and hidden makeup gain, so ratio/attack/release/knee tweaks are
  // inaudible below the ceiling). They stay as fixed, tuner-validated values.
  enabled: true,
  thresholdDb: -1,
  kneeDb: 0,
  ratio: 20,
  attackMs: 0.7,
  releaseMs: 150,
} as const

// ---------------------------------------------------------------------------
// Loudness presets (2.0)
// ---------------------------------------------------------------------------

/**
 * The true-peak ceiling every preset uses. Aligns with EBU R128's −1 dBTP
 * delivery spec — the value the broadcast/streaming industry has converged on.
 * Kept constant across presets because the ceiling is about clipping safety,
 * not loudness target, and there's no reason a "louder" preset should clip more.
 */
export const DEFAULT_CEILING_DBTP = -1

/**
 * The factory presets (2.1): named loudness scenarios, target LUFS only (the
 * processing caps and ceiling are global Pro settings). Each target is a
 * published industry value, not a guess — see `sourceKey` for the citation.
 * The first entry matches the factory default settings and is the default
 * active preset on fresh installs.
 *
 * These seed the user's preset list on first run and can be renamed, edited or
 * deleted there; "restore factory presets" re-adds missing ones without
 * touching user-modified entries. The 1.x/2.0 "Podcast" preset (−16, Apple
 * Podcasts/AES) was dropped in 2.1 to keep the factory row minimal — two
 * anchors (loudest common target / broadcast standard) plus the user's own
 * "+"; a "Loud" preset was considered and dropped for the same reason: no
 * major platform targets louder than −14, and a "make it louder" button would
 * work against this extension's purpose (normalise, not join the war).
 */
export const FACTORY_PRESETS: ReadonlyArray<UserPreset> = [
  {
    id: 'streaming',
    labelKey: 'preset.streaming',
    sourceKey: 'preset.sources.streaming',
    targetLufs: -14,
  },
  {
    id: 'broadcast',
    labelKey: 'preset.broadcast',
    sourceKey: 'preset.sources.broadcast',
    targetLufs: -23,
  },
]

// ---------------------------------------------------------------------------
// Service-worker housekeeping
// ---------------------------------------------------------------------------

/** Fallback alarm period: ping content scripts in case a tab's heartbeat
 *  was lost (e.g. after the SW slept). */
export const ALARM_SCAN_PERIOD_MIN = 1

/** Sample rate assumed by the LUFS worklet when `globalThis.sampleRate` is
 *  unavailable (worklet scope). Real AudioContext overrides this. */
export const FALLBACK_SAMPLE_RATE = 48000
