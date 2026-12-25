/**
 * Shared message contract between content scripts, the service worker, and the
 * popup. Keeping the types here means both sides import a single source of
 * truth for the protocol (PRD §6.4).
 *
 * Transport reminder:
 * - Popup ↔ SW:           `chrome.runtime.sendMessage`     (request/response)
 * - Content → SW:         `chrome.runtime.sendMessage`     (notifications)
 * - SW → Content:         `chrome.tabs.sendMessage(tabId)` (directed)
 *                         / broadcast to every attached tab
 */

// ---------------------------------------------------------------------------
// Shared value types
// ---------------------------------------------------------------------------

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/**
 * A single diagnostic-log entry. Produced by the SW's logger ring buffer
 * (`src/utils/logger.ts`) and surfaced to the popup via {@link GetLogsResponse}
 * so users can copy warnings/errors when reporting an issue.
 */
export interface LogEntry {
  /** Epoch milliseconds. */
  ts: number
  level: LogLevel
  /** Origin realm/component, e.g. 'sw', 'audio'. */
  scope: string
  msg: string
  /** Optional structured payload (already JSON-serializable; errors flattened). */
  data?: unknown
}

export type FallbackReason = 'drm' | 'cors'

export interface LufsReading {
  momentary: number
  shortTerm: number
  integrated: number
  blockCount: number
}

export interface LimiterSettings {
  enabled: boolean
  thresholdDb: number
  kneeDb: number
  ratio: number
  attackMs: number
  releaseMs: number
}

export interface Settings {
  enabled: boolean
  targetLufs: number
  /**
   * The preset the user last applied, or null ("custom" — no preset owns the
   * current target). The main slider's drag writes back into this preset's
   * `targetLufs`, so the active preset IS the live configuration's scenario
   * axis. Processing caps (maxBoostDb/maxCutDb) and the limiter ceiling are
   * global settings and deliberately NOT per-preset.
   */
  activePresetId: string | null
  /**
   * User-set positive-gain ceiling (Pro panel, 2.1). Caps how far quiet content
   * may be boosted toward the target; factory default 24 keeps pre-2.1
   * behaviour. Effective per-tab ceiling = min(this, TabState.maxGainDb).
   */
  maxBoostDb: number
  /**
   * User-set attenuation ceiling as a positive magnitude (Pro panel, 2.1) —
   * "how far loud content may be pulled down". Applied as `-maxCutDb` to the
   * balance decision's minGainDb floor. Factory default 60 = effectively
   * unbounded (pre-2.1 behaviour).
   */
  maxCutDb: number
  /**
   * Reaction-speed tier (Pro panel, 2.1): scales the gain-smoothing time
   * constants and the balance-decision period. 'normal' equals the tuned
   * pre-2.1 constants. See RESPONSE_TIERS in @/audio/config.
   */
  responseSpeed: import('@/audio/config').ResponseSpeed
  /**
   * Normalisation strength as a percentage (Pro panel, 2.1): the fraction of
   * each needed correction actually applied (strengthPct/100 into
   * BalanceParams.strength). Range [10, 100]; factory default 100 = full
   * convergence (pre-2.1 behaviour).
   */
  strengthPct: number
  /**
   * Night Mode overlay (2.3): when true, applies NIGHT_MODE_PROFILE (fast
   * response, −18 LUFS target, strong cut, +18 dB boost) without mutating the
   * user's saved target/preset/Pro settings. Turning it off restores them.
   */
  nightMode: boolean
  /**
   * Optional scheduled Night Mode automation (local-time window + manual
   * override tracking). Absent on pre-schedule payloads; hydrated to defaults.
   */
  nightSchedule?: NightSchedule
  /**
   * Mono mixdown toggle (Pro panel, 3.1): when true, collapses stereo/multi-channel
   * audio to centered mono before panning/limiting.
   */
  monoMix?: boolean
  /**
   * L/R channel balance (Pro panel, 3.1): −1 (full left) to +1 (full right), 0 = center.
   */
  channelBalance?: number
}

/** Scheduled Night Mode automation window. */
export interface NightSchedule {
  enabled: boolean
  /** Local-time minutes since midnight (0..1439). */
  startMinutes: number
  /** Local-time minutes since midnight (0..1439). */
  endMinutes: number
  /** Timestamp (ms) until which a manual toggle overrides the schedule. */
  overrideUntilMs?: number
}

/** Per-site rule strategy (2.3): exclude listed sites, or only balance listed sites. */
export type SiteRuleMode = 'blacklist' | 'whitelist'

/** One normalised domain entry in the per-site rules list (2.3). */
export interface SiteRule {
  /** Canonical lowercase hostname without `www.` (e.g. `music.163.com`). */
  hostname: string
  /** Optional per-site target LUFS override (reserved for future per-site tuning). */
  targetLufs?: number
}

/**
 * A named loudness scenario (2.1): just a target LUFS. Stored as a user-owned
 * list in `chrome.storage.local` (seeded with the factory presets on first
 * run). The boost/cut caps and the True-Peak ceiling are global Pro settings,
 * not part of a preset — "how loud is this scenario" varies per preset, "how
 * aggressive is the processing / is my hardware protected" does not.
 */
export interface UserPreset {
  /** Stable identity. Factory presets use fixed slugs; user ones get UUIDs. */
  id: string
  /** i18n key for the factory display name. Absent once the user renames. */
  labelKey?: string
  /** User-defined display name; takes precedence over {@link labelKey}. */
  name?: string
  /** i18n key for the citation shown in the preset's InfoTip (factory only). */
  sourceKey?: string
  /**
   * User-written note shown in the block's top-left "?" bubble. Takes
   * precedence over the factory {@link sourceKey} citation when set, so a
   * renamed/retuned factory preset can carry the user's own rationale.
   */
  note?: string
  /** Target LUFS in [-60, 0]. */
  targetLufs: number
}

export interface TabState {
  tabId: number
  title: string
  url: string
  /**
   * The tab's favicon URL, populated by the SW from `chrome.tabs` (the `tabs`
   * permission exposes `tab.favIconUrl`). Empty when Chrome has none cached.
   * The popup prefers this; when absent it falls back to the local `_favicon/`
   * API keyed on the tab URL. Both paths are network-free.
   */
  favIconUrl?: string
  /** Whether the content script has successfully attached to a media element. */
  isCapturing: boolean
  shortTerm: number
  blockCount: number
  /**
   * Momentary loudness (400 ms, ungated). Optional: absent until the worklet
   * has enough samples and on legacy content scripts. Surfaced in Pro mode.
   */
  momentary?: number
  /**
   * Integrated loudness (BS.1770 gated). Optional: same conditions as
   * {@link momentary}. Surfaced in Pro mode — the authoritative "how loud is
   * this whole programme" figure (the one EBU R128 delivery specifies).
   */
  integrated?: number
  /**
   * True-peak level (dBTP), 4× oversampled per BS.1770. Optional: added in
   * 2.0. Drives the Pro "clipping safety" indicator and the Protection ceiling.
   */
  truePeakDb?: number
  /**
   * Loudness Range (LU), EBU R128 LRA. Optional: added in 2.0. Surfaced in
   * Pro mode as the "dynamic range" reading.
   */
  lra?: number
  /** Most recent gain the SW applied (dB). Displayed live in the popup. */
  appliedGainDb: number
  /** Per-tab positive gain ceiling. */
  maxGainDb: number
  /**
   * Whether auto-balance is applied to this tab. `false` means the SW pushes
   * unity gain (0 dB / passthrough) so the user can A/B the effect, while
   * LUFS measurement keeps running so re-enabling snaps to the right gain.
   * Default `true`; held in SW memory only (reset on SW restart).
   */
  balanceEnabled: boolean
  /** Normalised hostname derived from `url` (e.g. `youtube.com`), if http(s). */
  hostname?: string
  /**
   * True when this tab is bypassed by a persistent per-site rule (blacklist
   * match or missing from whitelist). Distinct from temporary `balanceEnabled`.
   */
  siteDisabled?: boolean
  /**
   * Reason this tab degraded to attenuation-only `element.volume` fallback
   * (`'drm'` for EME-protected media, `'cors'` for cross-origin tainted media).
   */
  fallbackReason?: FallbackReason
  /**
   * When set to a finite dB value, this tab's gain is pinned/locked to that
   * exact level: the adaptive controller is skipped and same-tab audio
   * refreshes (e.g. live-stream quality switches) keep the locked gain until
   * unlocked by the user. Mirrored in content-script memory only.
   */
  lockedGainDb?: number | null
}

// ---------------------------------------------------------------------------
// Content → SW (notifications; no response expected)
// ---------------------------------------------------------------------------

/** Volatile state echoed only to seed a missing tab after worker eviction. */
export interface TabGainState {
  lockedGainDb?: number | null
  balanceEnabled?: boolean
}

export interface MediaAttachedMessage extends TabGainState {
  type: 'MEDIA_ATTACHED'
  tabId: number
  title: string
  url: string
  /**
   * Last gain (dB) the content script currently has applied on its GainNode.
   * Echoed back on re-announce (PING recovery) so a SW that lost its in-memory
   * `tabs` Map can seed `TabState.appliedGainDb` instead of defaulting to 0 dB
   * — which would briefly blip the tab back to full volume. Optional: absent
   * on first-ever attach (no gain applied yet) and from older content scripts.
   */
  appliedGainDb?: number
  /** Fallback reason if element degraded to volume-only control. */
  fallbackReason?: FallbackReason
}

export interface LufsReportMessage extends TabGainState {
  type: 'LUFS_REPORT'
  tabId: number
  shortTerm: number
  blockCount: number
  /**
   * Momentary loudness (400 ms block, ungated). The worklet has always
   * computed this; 2.0 surfaces it for the Pro meter. Absent from legacy
   * content scripts (treated as −Infinity / "not yet measured").
   */
  momentary?: number
  /**
   * Integrated loudness (gated, BS.1770 two-pass). The worklet has always
   * computed this but 1.0 discarded it at the content-script boundary.
   * 2.0 pipes it through. Absent from legacy content scripts.
   */
  integrated?: number
  /**
   * True-peak level (dBTP), 4× oversampled. Added in 2.0. Absent on legacy
   * content scripts or before the worklet has seen any signal.
   */
  truePeakDb?: number
  /**
   * Loudness Range (LU), EBU R128 LRA over the recent short-term history.
   * Added in 2.0. Absent on legacy content scripts.
   */
  lra?: number
  /**
   * Last applied gain (dB) for the same recovery-seeding purpose as
   * {@link MediaAttachedMessage.appliedGainDb}. Carried on every heartbeat so
   * the SW's `LUFS_REPORT` cold-recovery branch (tab missing from the Map)
   * also seeds the gain rather than resetting to 0 dB.
   */
  appliedGainDb?: number
  /** Fallback reason if element degraded to volume-only control. */
  fallbackReason?: FallbackReason
}

export interface TabUnloadMessage {
  type: 'TAB_UNLOAD'
  tabId: number
}

export type ContentToSwMessage = MediaAttachedMessage | LufsReportMessage | TabUnloadMessage

// ---------------------------------------------------------------------------
// SW → Content (directed via chrome.tabs.sendMessage, or broadcast)
// ---------------------------------------------------------------------------

/** Bypass is a one-shot return to unity. An adaptive 0 dB still obeys the rise cap. */
export type GainMode = 'adaptive' | 'locked' | 'bypass'

export interface SetGainMessage extends TabGainState {
  type: 'SET_GAIN'
  tabId: number
  gainDb: number
  mode: GainMode
}

export interface SetConfigMessage {
  type: 'SET_CONFIG'
  target: number
  enabled: boolean
  /**
   * Gain-smoothing time-scale factor (2.1 reaction speed; 1 = normal). The
   * content script multiplies its smoothing time constants by this and
   * divides its upward slew rate — sent pre-computed so the content script
   * never needs the tier table.
   */
  responseScale: number
  /** Mono mixdown toggle (3.1). */
  monoMix?: boolean
  /** L/R channel balance in [-1, 1] (3.1). */
  channelBalance?: number
}

export interface SetLimiterMessage {
  type: 'SET_LIMITER'
  settings: LimiterSettings
}

/** A tab the SW wants the content script to report state for on demand. */
export interface PingMessage {
  type: 'PING'
}

export type SwToContentMessage = SetGainMessage | SetConfigMessage | SetLimiterMessage | PingMessage

// ---------------------------------------------------------------------------
// Popup ↔ SW (request / response)
// ---------------------------------------------------------------------------

export interface GetStateRequest {
  type: 'GET_STATE'
}
export interface GetStateResponse {
  tabs: TabState[]
  settings: Settings
  limiter: LimiterSettings
  presets: UserPreset[]
  siteRuleMode: SiteRuleMode
  siteRules: SiteRule[]
  showReviewNudge?: boolean
}

export interface SetSiteRuleModeRequest {
  type: 'SET_SITE_RULE_MODE'
  mode: SiteRuleMode
}
export interface ToggleSiteRuleRequest {
  type: 'TOGGLE_SITE_RULE'
  hostname: string
}
export interface SetSiteRulesRequest {
  type: 'SET_SITE_RULES'
  rules: SiteRule[]
}
export interface SetNightModeRequest {
  type: 'SET_NIGHT_MODE'
  enabled: boolean
}
export interface SetNightScheduleRequest {
  type: 'SET_NIGHT_SCHEDULE'
  schedule: {
    enabled: boolean
    startMinutes: number
    endMinutes: number
  }
}
export interface DismissReviewNudgeRequest {
  type: 'DISMISS_REVIEW_NUDGE'
}
export interface SiteRulesResponse {
  siteRuleMode: SiteRuleMode
  siteRules: SiteRule[]
}

export interface SetTargetLufsRequest {
  type: 'SET_TARGET_LUFS'
  targetLufs: number
}
export interface SetEnabledRequest {
  type: 'SET_ENABLED'
  enabled: boolean
}
export interface ToggleBalanceRequest {
  type: 'TOGGLE_BALANCE'
  tabId: number
}
export interface ToggleTabLockRequest {
  type: 'TOGGLE_TAB_LOCK'
  tabId: number
}
export interface SetLimiterRequest {
  type: 'SET_LIMITER_SETTINGS'
  settings: Partial<LimiterSettings>
}
export interface SetProSettingsRequest {
  type: 'SET_PRO_SETTINGS'
  maxBoostDb?: number
  maxCutDb?: number
  responseSpeed?: import('@/audio/config').ResponseSpeed
  strengthPct?: number
  monoMix?: boolean
  channelBalance?: number
}
export interface ApplyPresetRequest {
  type: 'APPLY_PRESET'
  id: string
}
export interface SetPresetsRequest {
  type: 'SET_PRESETS'
  presets: UserPreset[]
}
export interface SettingsResponse {
  settings: Settings
}
export interface TabsResponse {
  tabs: TabState[]
}
export interface LimiterResponse {
  limiter: LimiterSettings
}
export interface PresetsResponse {
  presets: UserPreset[]
}

export interface GetLogsRequest {
  type: 'GET_LOGS'
}
export interface GetLogsResponse {
  entries: LogEntry[]
}
export interface ClearLogsRequest {
  type: 'CLEAR_LOGS'
}
export interface ClearLogsResponse {
  cleared: true
}

export type PopupToSwRequest =
  | GetStateRequest
  | SetTargetLufsRequest
  | SetEnabledRequest
  | ToggleBalanceRequest
  | ToggleTabLockRequest
  | SetLimiterRequest
  | SetProSettingsRequest
  | ApplyPresetRequest
  | SetPresetsRequest
  | SetSiteRuleModeRequest
  | ToggleSiteRuleRequest
  | SetSiteRulesRequest
  | SetNightModeRequest
  | SetNightScheduleRequest
  | DismissReviewNudgeRequest
  | GetLogsRequest
  | ClearLogsRequest

// ---------------------------------------------------------------------------
// SW → Popup (long-lived Port push, replaces 4 Hz GET_STATE polling)
// ---------------------------------------------------------------------------

/**
 * A full snapshot of the SW's state, pushed down the popup Port whenever the
 * SW's view of the world changes (after a balance pass, a setting change, a
 * tab attach/detach, …). The popup binds its reactive refs directly to this,
 * so the latency is one message round-trip (~10 Hz in steady state) instead
 * of the old 250 ms poll interval.
 */
export interface StatePushMessage {
  type: 'STATE_PUSH'
  tabs: TabState[]
  settings: Settings
  limiter: LimiterSettings
  presets: UserPreset[]
  siteRuleMode: SiteRuleMode
  siteRules: SiteRule[]
  showReviewNudge?: boolean
}

/** Name of the popup ↔ SW long-lived Port (see background.ts onConnect). */
export const POPUP_PORT_NAME = 'equalloud-popup'

export type SwToPopupMessage = StatePushMessage

// ---------------------------------------------------------------------------
// Discriminated unions for the SW message router
// ---------------------------------------------------------------------------

/** Everything the SW's onMessage listener might receive. */
export type IncomingMessage = ContentToSwMessage | PopupToSwRequest | SwToContentMessage

/** Notification message types — fire-and-forget, SW returns `{ acknowledged }`. */
export const NOTIFICATION_MESSAGE_TYPES = new Set<ContentToSwMessage['type']>([
  'LUFS_REPORT',
  'TAB_UNLOAD',
  'MEDIA_ATTACHED',
])

export function isNotification(message: { type: string }): message is ContentToSwMessage {
  return (NOTIFICATION_MESSAGE_TYPES as Set<string>).has(message.type)
}
