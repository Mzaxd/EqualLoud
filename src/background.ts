/**
 * EqualLoud background service worker — the coordinator (PRD §6.2).
 *
 * Responsibilities:
 *  - Aggregate per-tab state reported by content scripts (LUFS heartbeat).
 *  - Run the pure {@link computeBalanceGains} decision and push each gain back
 *    to the owning content script via `chrome.tabs.sendMessage`.
 *  - Persist user settings (target LUFS, enabled, limiter) to
 *    `chrome.storage.local` so they survive SW restarts.
 *  - Answer popup requests.
 *
 * The SW never touches audio: content scripts own the per-element audio graphs
 * and the SW only sees LUFS numbers in and sends gain numbers out. No offscreen
 * document, no tabCapture.
 */

import { shouldThrottleBalance, type GainDecision } from '@/audio/balance'
import {
  ALARM_SCAN_PERIOD_MIN,
  DEFAULT_CHANNEL_BALANCE,
  DEFAULT_LIMITER_SETTINGS,
  DEFAULT_MAX_GAIN_DB,
  DEFAULT_MIN_GAIN_DB,
  DEFAULT_MONO_MIX,
  DEFAULT_TARGET_LUFS,
  FACTORY_PRESETS,
  MAX_TARGET_LUFS,
  MIN_TARGET_LUFS,
  NIGHT_MODE_PROFILE,
  normalizeChannelBalance,
  normalizeResponseSpeed,
  PRO_MAX_CUT_DB,
  RESPONSE_TIERS,
  REVIEW_NUDGE_MIN_DAYS,
  REVIEW_NUDGE_MIN_TABS,
  STRENGTH_MAX_PCT,
  STRENGTH_MIN_PCT,
  UNINSTALL_SURVEY_URL,
} from '@/audio/config'
import { AdaptiveLoudnessController } from '@/audio/controller'
import {
  DEFAULT_NIGHT_SCHEDULE,
  nextBoundaryMs,
  reconcileNightSchedule,
  sanitizeNightSchedule,
} from '@/audio/night-schedule'
import {
  isNotification,
  POPUP_PORT_NAME,
  type FallbackReason,
  type IncomingMessage,
  type LimiterSettings,
  type SetGainMessage,
  type Settings,
  type SiteRule,
  type SiteRuleMode,
  type TabGainState,
  type TabState,
  type UserPreset,
} from '@/messages/protocol'
import { CURRENT_SCHEMA_VERSION, hydratePayload } from '@/storage/migrate'
import { sanitizePresets } from '@/storage/presets'
import {
  isSiteBalanced,
  normalizeSiteRuleMode,
  sanitizeSiteRules,
  toggleSiteRuleList,
} from '@/storage/site-rules'
import { clearLogs, createLogger, getRecentLogs, loadLogs } from '@/utils/logger'

const log = createLogger('sw')

// ---------------------------------------------------------------------------
// In-memory state
// ---------------------------------------------------------------------------

const tabs = new Map<number, TabState>()

/**
 * Per-tab multi-frame measurement registry (v2.3.0, required by `all_frames: true`).
 * Each tab may host a top frame (frameId 0) and one or more embedded player
 * iframes (frameId > 0). Tracking readings per frame prevents an idle main
 * frame from clobbering an active iframe's LUFS, and prevents an ad iframe's
 * `TAB_UNLOAD` from evicting the entire tab row.
 */
interface FrameReading {
  shortTerm: number
  blockCount: number
  momentary: number
  integrated: number
  truePeakDb: number
  lra: number
  updatedAt: number
}
const tabFrames = new Map<number, Map<number, FrameReading>>()
const tabControllers = new Map<number, AdaptiveLoudnessController>()
/**
 * Last normalized page URL (origin + path + query, without hash) seen by each
 * tab's controller. Used to distinguish same-page audio stream refreshes (e.g.
 * live-stream quality switches → `softReset()`) from navigations to a new
 * video/page (`reset()`).
 */
const tabControllerUrls = new Map<number, string>()

function normalizePageUrl(url: string): string {
  if (!url) return ''
  try {
    const u = new URL(url)
    return `${u.origin}${u.pathname}${u.search}`
  } catch {
    return url.split('#')[0] ?? ''
  }
}

function extractUrlHostname(url: string): string {
  if (!url) return ''
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}

function normalizeFallbackReason(raw: unknown): FallbackReason | undefined {
  return raw === 'drm' || raw === 'cors' ? raw : undefined
}

function getOrCreateController(tabId: number): AdaptiveLoudnessController {
  let ctl = tabControllers.get(tabId)
  if (!ctl) {
    ctl = new AdaptiveLoudnessController()
    tabControllers.set(tabId, ctl)
  }
  return ctl
}

let settings: Settings = {
  enabled: true,
  targetLufs: DEFAULT_TARGET_LUFS,
  // First factory preset is active by default: fresh installs sit on -14 with
  // "Streaming" selected, so the main slider's write-back has an owner from
  // the very first drag. Upgraders get this derived by the v2→v3 migration.
  activePresetId: FACTORY_PRESETS[0]?.id ?? null,
  // Pro caps (2.1): factory values equal pre-2.1 behaviour — full convergence
  // with the generous boost ceiling — so upgrading changes nothing audibly.
  maxBoostDb: DEFAULT_MAX_GAIN_DB,
  maxCutDb: PRO_MAX_CUT_DB,
  // Reaction speed + strength (2.1): 'normal' / 100% = the tuned pre-2.1
  // constants and full correction.
  responseSpeed: 'normal',
  strengthPct: 100,
  nightMode: false,
  nightSchedule: { ...DEFAULT_NIGHT_SCHEDULE },
  monoMix: DEFAULT_MONO_MIX,
  channelBalance: DEFAULT_CHANNEL_BALANCE,
}

let limiter: LimiterSettings = { ...DEFAULT_LIMITER_SETTINGS }

/** The user-owned preset list (seeded with the factory presets on load). */
let presets: UserPreset[] = FACTORY_PRESETS.map((p) => ({ ...p }))

/** Per-site rule strategy + domain list (2.3). */
let siteRuleMode: SiteRuleMode = 'blacklist'
let siteRules: SiteRule[] = []

/** Local-only review nudge bookkeeping (zero telemetry). */
interface ReviewNudgeState {
  installedAt: number
  balancedCount: number
  dismissed: boolean
}
let reviewNudge: ReviewNudgeState = {
  installedAt: Date.now(),
  balancedCount: 0,
  dismissed: false,
}
const seenBalancedTabs = new Set<number>()

function shouldShowReviewNudge(): boolean {
  if (reviewNudge.dismissed) return false
  const ageDays = (Date.now() - reviewNudge.installedAt) / (1000 * 60 * 60 * 24)
  return ageDays >= REVIEW_NUDGE_MIN_DAYS && reviewNudge.balancedCount >= REVIEW_NUDGE_MIN_TABS
}

/** Active balancing parameters, applying the Night Mode overlay when enabled. */
function getEffectiveBalanceConfig() {
  if (settings.nightMode) {
    return {
      targetLufs: NIGHT_MODE_PROFILE.targetLufs,
      maxBoostDb: NIGHT_MODE_PROFILE.maxBoostDb,
      maxCutDb: NIGHT_MODE_PROFILE.maxCutDb,
      responseSpeed: NIGHT_MODE_PROFILE.responseSpeed,
      strengthPct: NIGHT_MODE_PROFILE.strengthPct,
    }
  }
  return {
    targetLufs: settings.targetLufs,
    maxBoostDb: settings.maxBoostDb,
    maxCutDb: settings.maxCutDb,
    responseSpeed: settings.responseSpeed,
    strengthPct: settings.strengthPct,
  }
}

/** Epoch ms of the last balance run; throttle per BALANCE_THROTTLE_MS. */
let lastBalanceMs = 0

/**
 * Currently-connected popup Ports. The popup opens one on mount and receives
 * {@link StatePushMessage} pushes whenever the SW's state changes — replacing
 * the old 4 Hz GET_STATE polling with a ~10 Hz push that tracks balance runs.
 * Ports are dropped on disconnect (popup closed / SW recycled).
 */
const popupPorts = new Set<chrome.runtime.Port>()

/**
 * Push the full current state to every connected popup Port. Cheap when there
 * are no popups open (the set is empty). Called from every state-mutation site
 * (balance pass, setting change, tab attach/detach) so the popup never shows
 * stale data and never needs to poll.
 */
function pushStateToPopups(): void {
  if (popupPorts.size === 0) return
  const msg = {
    type: 'STATE_PUSH' as const,
    tabs: Array.from(tabs.values()),
    settings,
    limiter,
    presets,
    siteRuleMode,
    siteRules,
    showReviewNudge: shouldShowReviewNudge(),
  }
  for (const port of popupPorts) {
    try {
      port.postMessage(msg)
    } catch {
      // Port may have disconnected between events; the onDisconnect handler
      // will reap it. Ignore here to avoid blocking the state mutation.
    }
  }
}

/**
 * Resolves once settings have been (re)loaded from storage. Every handler
 * awaits this so a freshly-woken SW answers with the user's real settings,
 * not the defaults.
 */
let settingsLoaded: Promise<void> = loadSettings().catch((err) => {
  // A storage read failure must NOT leave settingsLoaded pending forever —
  // every handler awaits it, so a rejection here would freeze the SW. Fall
  // back to defaults and log so the user has a signal.
  log.error('settings load failed; using defaults', err)
})

/**
 * Resolves once the diagnostic-log ring buffer has been restored from
 * `chrome.storage.session`. Awaited before `GET_LOGS` so a freshly-woken SW
 * (whose in-memory buffer was lost) still reports pre-sleep history.
 */
let logsLoaded: Promise<void> = loadLogs()

// ---------------------------------------------------------------------------
// Storage (versioned — see @/storage/migrate)
// ---------------------------------------------------------------------------

/**
 * Load settings + limiter from storage through the migration chain, then seed
 * the in-memory state. The stored records are version-tagged (`__v`); any
 * pre-versioning data (no `__v`) is run through `migrate_v0_v1`, which is where
 * the old per-field type validation + ratio clamp now live.
 */
async function loadSettings(): Promise<void> {
  const result = await chrome.storage.local.get([
    'settings',
    'limiter',
    'presets',
    'siteRuleMode',
    'siteRules',
    'reviewNudge',
    '__v',
  ])
  const hydrated = hydratePayload(
    {
      __v: result.__v as number | undefined,
      settings: result.settings as Partial<Settings> | undefined,
      limiter: result.limiter as Partial<LimiterSettings> | undefined,
      presets: result.presets as unknown,
      siteRuleMode: result.siteRuleMode as unknown,
      siteRules: result.siteRules as unknown,
    },
    settings,
  )
  settings = hydrated.settings
  limiter = hydrated.limiter
  presets = hydrated.presets
  siteRuleMode = hydrated.siteRuleMode
  siteRules = hydrated.siteRules

  const rawNudge = result.reviewNudge as Partial<ReviewNudgeState> | undefined
  if (rawNudge && typeof rawNudge === 'object') {
    reviewNudge = {
      installedAt:
        typeof rawNudge.installedAt === 'number' && Number.isFinite(rawNudge.installedAt)
          ? rawNudge.installedAt
          : Date.now(),
      balancedCount:
        typeof rawNudge.balancedCount === 'number' && Number.isFinite(rawNudge.balancedCount)
          ? Math.max(0, Math.floor(rawNudge.balancedCount))
          : 0,
      dismissed: Boolean(rawNudge.dismissed),
    }
  } else {
    reviewNudge = { installedAt: Date.now(), balancedCount: 0, dismissed: false }
  }

  // Persist the newly-migrated payload alongside the version tag so subsequent
  // cold starts skip the migration chain WITHOUT reloading unmigrated legacy
  // data (writing only `__v` would leave stale fields like ratio=30 or
  // out-of-range targets untouched in storage).
  if (hydrated.__v !== (result.__v as number | undefined)) {
    void chrome.storage.local.set({
      __v: hydrated.__v,
      settings: hydrated.settings,
      limiter: hydrated.limiter,
      presets: hydrated.presets,
      siteRuleMode: hydrated.siteRuleMode,
      siteRules: hydrated.siteRules,
    })
  }
}

async function persistSettings(): Promise<void> {
  await chrome.storage.local.set({ settings, __v: CURRENT_SCHEMA_VERSION })
}

async function persistLimiter(): Promise<void> {
  await chrome.storage.local.set({ limiter, __v: CURRENT_SCHEMA_VERSION })
}

async function persistPresets(): Promise<void> {
  await chrome.storage.local.set({ presets, __v: CURRENT_SCHEMA_VERSION })
}

async function persistSiteRules(): Promise<void> {
  await chrome.storage.local.set({ siteRuleMode, siteRules, __v: CURRENT_SCHEMA_VERSION })
}

async function persistReviewNudge(): Promise<void> {
  await chrome.storage.local.set({ reviewNudge })
}

// ---------------------------------------------------------------------------
// Tab state helpers
// ---------------------------------------------------------------------------

function refreshTabSiteStatus(tab: TabState): void {
  const verdict = isSiteBalanced(tab.url, siteRuleMode, siteRules)
  tab.hostname = verdict.hostname ?? undefined
  tab.siteDisabled = !verdict.allowed
}

function syncTabMetricsFromFrames(tabId: number): void {
  const tab = tabs.get(tabId)
  const frames = tabFrames.get(tabId)
  if (!tab || !frames || frames.size === 0) return

  let best: FrameReading | null = null
  for (const reading of frames.values()) {
    if (!best) {
      best = reading
      continue
    }
    const rFinite = Number.isFinite(reading.shortTerm)
    const bFinite = Number.isFinite(best.shortTerm)
    if (rFinite && !bFinite) {
      best = reading
    } else if (rFinite && bFinite) {
      if (reading.shortTerm > best.shortTerm) best = reading
    } else if (reading.updatedAt > best.updatedAt) {
      best = reading
    }
  }
  if (!best) return
  tab.shortTerm = best.shortTerm
  tab.blockCount = best.blockCount
  tab.momentary = best.momentary
  tab.integrated = best.integrated
  tab.truePeakDb = best.truePeakDb
  tab.lra = best.lra
}

function ensureTab(
  tabId: number,
  title: string,
  url: string,
  seed?: TabGainState & { appliedGainDb?: number; favIconUrl?: string },
): TabState {
  let tab = tabs.get(tabId)
  if (!tab) {
    const seedGain = seed?.appliedGainDb
    const lock = seed?.lockedGainDb
    tab = {
      tabId,
      title,
      url,
      favIconUrl: seed?.favIconUrl ?? '',
      isCapturing: true,
      shortTerm: -Infinity,
      blockCount: 0,
      // 2.0 Pro measurements: -Infinity until the first finite heartbeat arrives
      // (the worklet emits these once it has enough blocks). Explicit init keeps
      // the popup from reading `undefined` on the first STATE_PUSH.
      momentary: -Infinity,
      integrated: -Infinity,
      truePeakDb: -Infinity,
      lra: -Infinity,
      // Seed from the content script's last-applied gain when available so a
      // SW recovering from sleep doesn't reset a loud tab to 0 dB (full
      // volume) and blip the user before the next heartbeat re-balances it.
      // Falls back to 0 dB (unity) for first-ever attach or older CS.
      appliedGainDb: typeof seedGain === 'number' && Number.isFinite(seedGain) ? seedGain : 0,
      maxGainDb: DEFAULT_MAX_GAIN_DB,
      balanceEnabled: seed?.balanceEnabled !== false,
      lockedGainDb:
        typeof lock === 'number' &&
        Number.isFinite(lock) &&
        lock >= DEFAULT_MIN_GAIN_DB &&
        lock <= DEFAULT_MAX_GAIN_DB
          ? lock
          : null,
    }
    refreshTabSiteStatus(tab)
    if (!settings.enabled || !tab.balanceEnabled || tab.siteDisabled) tab.appliedGainDb = 0
    else if (tab.lockedGainDb != null) tab.appliedGainDb = tab.lockedGainDb
    tabs.set(tabId, tab)
    const normUrl = normalizePageUrl(url)
    if (normUrl) tabControllerUrls.set(tabId, normUrl)
    if (typeof seedGain === 'number' && Number.isFinite(seedGain)) {
      getOrCreateController(tabId).seedGain(seedGain)
    }
  } else {
    if (title) tab.title = title
    if (url) {
      const prevHost = extractUrlHostname(tab.url)
      const nextHost = extractUrlHostname(url)
      if (prevHost && nextHost && prevHost !== nextHost) {
        tab.lockedGainDb = null
      }
      tab.url = url
      if (!tabControllerUrls.has(tabId)) {
        const normUrl = normalizePageUrl(url)
        if (normUrl) tabControllerUrls.set(tabId, normUrl)
      }
    }
    tab.isCapturing = true
    refreshTabSiteStatus(tab)
  }
  return tab
}

function removeTab(tabId: number): void {
  tabs.delete(tabId)
  tabFrames.delete(tabId)
  tabControllers.delete(tabId)
  tabControllerUrls.delete(tabId)
  // Keep the strike counter from leaking entries for tabs we already dropped.
  pingFailures.delete(tabId)
}

// ---------------------------------------------------------------------------
// Balance decision + dispatch
// ---------------------------------------------------------------------------

/** Run one balance pass and push each gain decision to its content script. */
async function balanceOnce(): Promise<void> {
  if (!settings.enabled) return
  if (tabs.size === 0) return

  const eff = getEffectiveBalanceConfig()

  // Partition tabs: balanced ones feed the adaptive controller; bypassed
  // (manual A/B or persistent per-site rule) get unity. LUFS measurement keeps
  // running so re-enabling snaps to the right gain without a cold start.
  const decisions: GainDecision[] = []
  const bypassed: number[] = []
  const nowMs = Date.now()
  const strength = eff.strengthPct / 100
  const minGainDb = -eff.maxCutDb

  for (const t of tabs.values()) {
    const verdict = isSiteBalanced(t.url, siteRuleMode, siteRules)
    t.hostname = verdict.hostname ?? undefined
    t.siteDisabled = !verdict.allowed

    if (!t.balanceEnabled || t.siteDisabled) {
      bypassed.push(t.tabId)
      continue
    }
    if (typeof t.lockedGainDb === 'number' && Number.isFinite(t.lockedGainDb)) {
      decisions.push({ tabId: t.tabId, gainDb: t.lockedGainDb })
      continue
    }
    if (!t.isCapturing) continue

    const targetLufs =
      !settings.nightMode && verdict.matchedRule?.targetLufs !== undefined
        ? verdict.matchedRule.targetLufs
        : eff.targetLufs

    const gainDb = getOrCreateController(t.tabId).update({
      nowMs,
      shortTerm: t.shortTerm,
      blockCount: t.blockCount,
      momentary: t.momentary,
      integrated: t.integrated,
      truePeakDb: t.truePeakDb,
      lra: t.lra,
      maxGainDb: Math.min(t.maxGainDb, eff.maxBoostDb),
      minGainDb,
      strength,
      targetLufs,
      limiterCeilingDb: limiter.thresholdDb,
      responseSpeed: eff.responseSpeed,
      nightMode: settings.nightMode,
      protectLivePauses: verdict.hostname === 'live.bilibili.com',
    })
    decisions.push({ tabId: t.tabId, gainDb })
  }

  // Append unity-gain decisions for bypassed tabs so they're driven to 0 dB
  // on every pass (self-correcting after SW restart / re-attach).
  for (const tabId of bypassed) {
    decisions.push({ tabId, gainDb: 0 })
  }
  // Apply to in-memory state synchronously, then dispatch SET_GAIN in parallel
  // (serial dispatch delayed the last tab's update by a round-trip per prior tab).
  const sends: Promise<boolean>[] = []
  let nudgeCountChanged = false
  for (const d of decisions) {
    const t = tabs.get(d.tabId)
    if (!t) continue
    t.appliedGainDb = d.gainDb
    if (!t.siteDisabled && t.balanceEnabled && t.blockCount > 0 && !seenBalancedTabs.has(d.tabId)) {
      seenBalancedTabs.add(d.tabId)
      if (!reviewNudge.dismissed) {
        reviewNudge.balancedCount++
        nudgeCountChanged = true
      }
    }
    sends.push(sendGain(t))
  }
  if (nudgeCountChanged) {
    void persistReviewNudge()
  }
  await Promise.all(sends)
  // Reflect the new applied gains to any open popup (live gain readouts).
  pushStateToPopups()
}

/**
 * Balance if enabled and the throttle window has elapsed. Fire-and-forget.
 *
 * @param force Bypass the {@link BALANCE_THROTTLE_MS} throttle. Used by
 *   user-initiated changes (target slider drag release, enable toggle, per-tab
 *   A/B) where the user expects to hear the effect immediately — a 100 ms
 *   throttle delay there reads as lag. Heartbeat-driven rebalances pass no
 *   argument and stay throttled so a 10 Hz measurement stream doesn't run the
 *   decision loop faster than ~10 Hz.
 */
function maybeBalance(force = false): void {
  const now = Date.now()
  const eff = getEffectiveBalanceConfig()
  // The reaction-speed tier sets the decision period (fast 50 / normal 100 /
  // slow 200 ms); user-initiated changes still bypass the throttle.
  if (
    !force &&
    shouldThrottleBalance(lastBalanceMs, now, RESPONSE_TIERS[eff.responseSpeed].throttleMs)
  ) {
    return
  }
  lastBalanceMs = now
  balanceOnce().catch((err) => log.error('balance failed', err))
}

// ---------------------------------------------------------------------------
// Messaging: SW → content script
// ---------------------------------------------------------------------------

async function sendToTab(tabId: number, message: unknown): Promise<boolean> {
  try {
    await chrome.tabs.sendMessage(tabId, message)
    return true
  } catch {
    // Tab may have navigated/closed before we could deliver; it'll either
    // re-attach on next MEDIA_ATTACHED or get cleaned up on the next alarm.
    // Returning the outcome lets the alarm sweep tell "no content script"
    // apart from a delivered ping (the old swallowing version kept ghost rows
    // for discarded tabs alive forever).
    return false
  }
}

/** Send the lock separately from the effective gain (unity during bypass). */
function sendGain(t: TabState): Promise<boolean> {
  const bypass = !settings.enabled || !t.balanceEnabled || t.siteDisabled
  const message: SetGainMessage = {
    type: 'SET_GAIN',
    tabId: t.tabId,
    gainDb: bypass ? 0 : t.appliedGainDb,
    mode: bypass ? 'bypass' : t.lockedGainDb != null ? 'locked' : 'adaptive',
    lockedGainDb: t.lockedGainDb ?? null,
    balanceEnabled: t.balanceEnabled,
  }
  return sendToTab(t.tabId, message)
}

/** Push current settings + limiter to a content script (used on attach/ping). */
async function pushConfigToTab(tabId: number): Promise<void> {
  const eff = getEffectiveBalanceConfig()
  await sendToTab(tabId, {
    type: 'SET_CONFIG',
    target: eff.targetLufs,
    enabled: settings.enabled,
    responseScale: RESPONSE_TIERS[eff.responseSpeed].scale,
    monoMix: settings.monoMix ?? DEFAULT_MONO_MIX,
    channelBalance: settings.channelBalance ?? DEFAULT_CHANNEL_BALANCE,
  })
  await sendToTab(tabId, { type: 'SET_LIMITER', settings: limiter })
}

// ---------------------------------------------------------------------------
// Badge
// ---------------------------------------------------------------------------

async function updateBadge(): Promise<void> {
  // Default (enabled) state shows no badge at all — keeps the toolbar icon clean.
  // Only when the user has explicitly turned balancing OFF do we mark the icon,
  // so it's obvious at a glance that nothing is being balanced.
  if (!settings.enabled) {
    await chrome.action.setBadgeText({ text: 'OFF' })
    await chrome.action.setBadgeBackgroundColor({ color: '#718096' })
  } else {
    await chrome.action.setBadgeText({ text: '' })
  }
}

// ---------------------------------------------------------------------------
// Popup request handlers (each returns a serialisable response)
// ---------------------------------------------------------------------------

function handleGetState() {
  return {
    tabs: Array.from(tabs.values()),
    settings,
    limiter,
    presets,
    siteRuleMode,
    siteRules,
    showReviewNudge: shouldShowReviewNudge(),
  }
}

async function handleSetTargetLufs(targetLufs: number): Promise<{ settings: Settings }> {
  settings.targetLufs = Math.max(MIN_TARGET_LUFS, Math.min(MAX_TARGET_LUFS, targetLufs))
  // Write-back: the main slider edits the ACTIVE preset's scenario — the
  // preset row's value follows the drag (STATE_PUSH) and survives restarts.
  // With no active preset ("custom") the target stays live-only.
  if (settings.activePresetId !== null) {
    const i = presets.findIndex((p) => p.id === settings.activePresetId)
    if (i >= 0 && presets[i]!.targetLufs !== settings.targetLufs) {
      presets[i] = { ...presets[i]!, targetLufs: settings.targetLufs }
      await persistPresets()
    }
  }
  await persistSettings()
  maybeBalance(true)
  pushStateToPopups()
  return { settings }
}

async function handleSetEnabled(enabled: boolean): Promise<{ settings: Settings }> {
  settings.enabled = enabled
  await persistSettings()
  if (!enabled) {
    // When disabled, restore unity gain on every tab so we stop touching audio.
    const sends: Promise<boolean>[] = []
    for (const t of tabs.values()) {
      t.appliedGainDb = 0
      sends.push(sendGain(t))
    }
    await Promise.all(sends)
  } else {
    maybeBalance(true)
  }
  await updateBadge()
  pushStateToPopups()
  return { settings }
}

async function handleToggleBalance(tabId: number): Promise<{ tabs: TabState[] }> {
  const t = tabs.get(tabId)
  if (t) {
    t.balanceEnabled = !t.balanceEnabled
    // Force an immediate rebalance so the toggle is heard instantly: enabling
    // needs to push the computed gain, disabling needs to push unity.
    maybeBalance(true)
    // maybeBalance is fire-and-forget; push the balanceEnabled flip now so the
    // popup's BYPASS/passthrough label updates without waiting for the gain pass.
    pushStateToPopups()
  }
  return { tabs: Array.from(tabs.values()) }
}

async function handleToggleTabLock(tabId: number): Promise<{ tabs: TabState[] }> {
  const t = tabs.get(tabId)
  if (t) {
    if (typeof t.lockedGainDb === 'number' && Number.isFinite(t.lockedGainDb)) {
      t.lockedGainDb = null
    } else if (settings.enabled && t.balanceEnabled && !t.siteDisabled) {
      t.lockedGainDb = Number.isFinite(t.appliedGainDb) ? t.appliedGainDb : 0
    }
    if (settings.enabled) maybeBalance(true)
    else await sendGain(t)
    pushStateToPopups()
  }
  return { tabs: Array.from(tabs.values()) }
}

async function handleSetLimiter(
  partial: Partial<LimiterSettings>,
): Promise<{ limiter: LimiterSettings }> {
  limiter = { ...limiter, ...partial }
  await persistLimiter()
  // Broadcast to every content script so their DynamicsCompressor updates.
  await Promise.all(
    Array.from(tabs.values()).map((t) =>
      sendToTab(t.tabId, { type: 'SET_LIMITER', settings: limiter }),
    ),
  )
  pushStateToPopups()
  return { limiter }
}

/**
 * Pro-panel global knobs. Partial like the limiter patch: the popup sends
 * whichever control moved. Clamped here (the UI also clamps, but the wire is
 * not trusted — same posture as the target clamp in handleSetTargetLufs).
 *
 * responseSpeed changes how gains are *applied*, not what they are: broadcast
 * SET_CONFIG (with the pre-computed smoothing scale) so content scripts
 * re-time immediately — no rebalance needed. Everything else changes the
 * decision itself and forces a rebalance so the new bound is heard now.
 */
async function handleSetProSettings(partial: {
  maxBoostDb?: number
  maxCutDb?: number
  responseSpeed?: string
  strengthPct?: number
  monoMix?: boolean
  channelBalance?: number
}): Promise<{ settings: Settings }> {
  let configChanged = false
  let decisionChanged = false

  if (typeof partial.maxBoostDb === 'number' && Number.isFinite(partial.maxBoostDb)) {
    const next = Math.round(Math.min(DEFAULT_MAX_GAIN_DB, Math.max(0, partial.maxBoostDb)))
    if (next !== settings.maxBoostDb) decisionChanged = true
    settings.maxBoostDb = next
  }
  if (typeof partial.maxCutDb === 'number' && Number.isFinite(partial.maxCutDb)) {
    const next = Math.round(Math.min(PRO_MAX_CUT_DB, Math.max(0, partial.maxCutDb)))
    if (next !== settings.maxCutDb) decisionChanged = true
    settings.maxCutDb = next
  }
  if (partial.responseSpeed !== undefined) {
    const next = normalizeResponseSpeed(partial.responseSpeed)
    if (next !== settings.responseSpeed) configChanged = true
    settings.responseSpeed = next
  }
  if (typeof partial.strengthPct === 'number' && Number.isFinite(partial.strengthPct)) {
    const next = Math.round(
      Math.min(STRENGTH_MAX_PCT, Math.max(STRENGTH_MIN_PCT, partial.strengthPct)),
    )
    if (next !== settings.strengthPct) decisionChanged = true
    settings.strengthPct = next
  }
  if (typeof partial.monoMix === 'boolean') {
    if (partial.monoMix !== (settings.monoMix ?? DEFAULT_MONO_MIX)) configChanged = true
    settings.monoMix = partial.monoMix
  }
  if (typeof partial.channelBalance === 'number' && Number.isFinite(partial.channelBalance)) {
    const next = normalizeChannelBalance(partial.channelBalance)
    if (next !== (settings.channelBalance ?? DEFAULT_CHANNEL_BALANCE)) configChanged = true
    settings.channelBalance = next
  }

  await persistSettings()
  if (configChanged) {
    const eff = getEffectiveBalanceConfig()
    await Promise.all(
      Array.from(tabs.values()).map((t) =>
        sendToTab(t.tabId, {
          type: 'SET_CONFIG',
          target: eff.targetLufs,
          enabled: settings.enabled,
          responseScale: RESPONSE_TIERS[eff.responseSpeed].scale,
          monoMix: settings.monoMix ?? DEFAULT_MONO_MIX,
          channelBalance: settings.channelBalance ?? DEFAULT_CHANNEL_BALANCE,
        }),
      ),
    )
  }
  if (decisionChanged) maybeBalance(true)
  pushStateToPopups()
  return { settings }
}

/**
 * Apply a preset by id: adopt its target as the live target and mark it active
 * (the single write-back owner for future main-slider drags). Caps/ceiling are
 * global and deliberately untouched.
 */
async function handleApplyPreset(id: string): Promise<{ settings: Settings }> {
  const preset = presets.find((p) => p.id === id)
  if (preset) {
    settings.targetLufs = Math.max(MIN_TARGET_LUFS, Math.min(MAX_TARGET_LUFS, preset.targetLufs))
    settings.activePresetId = preset.id
    await persistSettings()
    maybeBalance(true)
  }
  pushStateToPopups()
  return { settings }
}

/** Full-replace preset list save (editor + restore-factory both land here). */
async function handleSetPresets(list: unknown): Promise<{ presets: UserPreset[] }> {
  presets = sanitizePresets(list)
  let settingsDirty = false
  // The active preset was renamed/deleted out of the list → deselect without
  // touching the live target (the user keeps hearing what they configured).
  if (settings.activePresetId !== null && !presets.some((p) => p.id === settings.activePresetId)) {
    settings.activePresetId = null
    settingsDirty = true
  } else {
    // Editing the ACTIVE preset's target in the editor panel is heard
    // immediately — the live target follows the preset it belongs to.
    const active = presets.find((p) => p.id === settings.activePresetId)
    if (active && active.targetLufs !== settings.targetLufs) {
      settings.targetLufs = Math.max(MIN_TARGET_LUFS, Math.min(MAX_TARGET_LUFS, active.targetLufs))
      settingsDirty = true
      maybeBalance(true)
    }
  }
  if (settingsDirty) await persistSettings()
  await persistPresets()
  pushStateToPopups()
  return { presets }
}

async function handleSetSiteRuleMode(
  mode: unknown,
): Promise<{ siteRuleMode: SiteRuleMode; siteRules: SiteRule[] }> {
  siteRuleMode = normalizeSiteRuleMode(mode)
  for (const t of tabs.values()) refreshTabSiteStatus(t)
  await persistSiteRules()
  maybeBalance(true)
  pushStateToPopups()
  return { siteRuleMode, siteRules }
}

async function handleToggleSiteRule(
  hostname: string,
): Promise<{ siteRuleMode: SiteRuleMode; siteRules: SiteRule[] }> {
  siteRules = toggleSiteRuleList(siteRules, hostname)
  for (const t of tabs.values()) refreshTabSiteStatus(t)
  await persistSiteRules()
  maybeBalance(true)
  pushStateToPopups()
  return { siteRuleMode, siteRules }
}

async function handleSetSiteRules(
  list: unknown,
): Promise<{ siteRuleMode: SiteRuleMode; siteRules: SiteRule[] }> {
  siteRules = sanitizeSiteRules(list)
  for (const t of tabs.values()) refreshTabSiteStatus(t)
  await persistSiteRules()
  maybeBalance(true)
  pushStateToPopups()
  return { siteRuleMode, siteRules }
}

const NIGHT_ALARM_NAME = 'equalloud-night'

async function syncNightAlarm(nextAlarmMs: number | null): Promise<void> {
  try {
    if (nextAlarmMs === null) {
      await chrome.alarms?.clear?.(NIGHT_ALARM_NAME)
    } else {
      await chrome.alarms?.create?.(NIGHT_ALARM_NAME, { when: nextAlarmMs })
    }
  } catch {
    /* unsupported in test/mock env */
  }
}

async function applyNightModeConfig(enabled: boolean): Promise<void> {
  settings.nightMode = enabled
  await persistSettings()
  const eff = getEffectiveBalanceConfig()
  await Promise.all(
    Array.from(tabs.values()).map((t) =>
      sendToTab(t.tabId, {
        type: 'SET_CONFIG',
        target: eff.targetLufs,
        enabled: settings.enabled,
        responseScale: RESPONSE_TIERS[eff.responseSpeed].scale,
        monoMix: settings.monoMix ?? DEFAULT_MONO_MIX,
        channelBalance: settings.channelBalance ?? DEFAULT_CHANNEL_BALANCE,
      }),
    ),
  )
  maybeBalance(true)
}

async function reconcileNightScheduleState(nowMs = Date.now()): Promise<void> {
  const schedule = sanitizeNightSchedule(settings.nightSchedule)
  settings.nightSchedule = schedule
  const res = reconcileNightSchedule(schedule, settings.nightMode, nowMs)
  let dirty = false

  if (res.clearOverride && schedule.overrideUntilMs !== undefined) {
    delete schedule.overrideUntilMs
    dirty = true
  }

  if (res.nextNightMode !== settings.nightMode) {
    await applyNightModeConfig(res.nextNightMode)
    dirty = false // applyNightModeConfig already persisted settings
    pushStateToPopups()
  } else if (dirty) {
    await persistSettings()
    pushStateToPopups()
  }

  await syncNightAlarm(res.nextAlarmMs)
}

async function handleSetNightMode(
  enabled: boolean,
  options: { fromSchedule?: boolean } = {},
): Promise<{ settings: Settings }> {
  const next = Boolean(enabled)
  let dirty = false

  if (!options.fromSchedule && settings.nightSchedule?.enabled) {
    const sched = sanitizeNightSchedule(settings.nightSchedule)
    sched.overrideUntilMs = nextBoundaryMs(Date.now(), sched.startMinutes, sched.endMinutes)
    settings.nightSchedule = sched
    dirty = true
  }

  if (next !== settings.nightMode) {
    await applyNightModeConfig(next)
  } else if (dirty) {
    await persistSettings()
  }

  pushStateToPopups()
  return { settings }
}

async function handleSetNightSchedule(raw: {
  enabled: boolean
  startMinutes: number
  endMinutes: number
}): Promise<{ settings: Settings }> {
  const sanitized = sanitizeNightSchedule({
    enabled: Boolean(raw?.enabled),
    startMinutes: raw?.startMinutes,
    endMinutes: raw?.endMinutes,
  })
  // Explicit schedule edit clears any prior manual override.
  delete sanitized.overrideUntilMs
  settings.nightSchedule = sanitized
  await persistSettings()
  await reconcileNightScheduleState(Date.now())
  pushStateToPopups()
  return { settings }
}

async function handleDismissReviewNudge(): Promise<{ dismissed: true }> {
  reviewNudge.dismissed = true
  await persistReviewNudge()
  pushStateToPopups()
  return { dismissed: true }
}

// ---------------------------------------------------------------------------
// Content-script notification handlers
// ---------------------------------------------------------------------------

async function handleNotification(
  message: Extract<IncomingMessage, { type: string }> & { tabId?: number },
  sender: chrome.runtime.MessageSender,
): Promise<void> {
  const senderTabId = sender.tab?.id
  const frameId = sender.frameId ?? 0
  switch (message.type) {
    case 'MEDIA_ATTACHED': {
      // Content scripts don't know their own tabId; use the sender's.
      if (senderTabId == null) return
      const wasMissing = !tabs.has(senderTabId)
      const seedGain = message.appliedGainDb
      // Prefer the top-level tab title/url from Chrome when an embedded iframe
      // (frameId > 0) reports MEDIA_ATTACHED so site rules & popup titles reflect
      // the page the user actually sees.
      const resolvedTitle =
        frameId > 0
          ? sender.tab?.title || message.title || ''
          : message.title || sender.tab?.title || ''
      const resolvedUrl =
        frameId > 0 ? sender.tab?.url || message.url || '' : message.url || sender.tab?.url || ''
      const attachedTab = ensureTab(senderTabId, resolvedTitle, resolvedUrl, {
        appliedGainDb: seedGain,
        lockedGainDb: message.lockedGainDb,
        balanceEnabled: message.balanceEnabled,
        favIconUrl: sender.tab?.favIconUrl,
      })
      attachedTab.fallbackReason = normalizeFallbackReason(message.fallbackReason)
      let frames = tabFrames.get(senderTabId)
      if (!frames) {
        frames = new Map()
        tabFrames.set(senderTabId, frames)
      }
      if (!frames.has(frameId)) {
        frames.set(frameId, {
          shortTerm: -Infinity,
          blockCount: 0,
          momentary: -Infinity,
          integrated: -Infinity,
          truePeakDb: -Infinity,
          lra: -Infinity,
          updatedAt: Date.now(),
        })
      }
      await pushConfigToTab(senderTabId)
      if ((wasMissing && Number.isFinite(seedGain)) || !settings.enabled) {
        await sendGain(attachedTab)
      } else {
        maybeBalance(true)
      }
      await updateBadge()
      pushStateToPopups()
      return
    }
    case 'LUFS_REPORT': {
      if (senderTabId == null) return
      let t = tabs.get(senderTabId)
      if (!t) {
        t = ensureTab(senderTabId, sender.tab?.title ?? '', sender.tab?.url ?? '', {
          appliedGainDb: message.appliedGainDb,
          lockedGainDb: message.lockedGainDb,
          balanceEnabled: message.balanceEnabled,
          favIconUrl: sender.tab?.favIconUrl,
        })
        void pushConfigToTab(senderTabId)
      }
      t.fallbackReason = normalizeFallbackReason(message.fallbackReason)
      let frames = tabFrames.get(senderTabId)
      if (!frames) {
        frames = new Map()
        tabFrames.set(senderTabId, frames)
      }
      const prev = frames.get(frameId)
      const nextBlockCount = message.blockCount ?? 0
      const currentPageUrl = normalizePageUrl(t.url)
      if (prev && nextBlockCount < prev.blockCount) {
        const prevControllerUrl = tabControllerUrls.get(senderTabId)
        if (currentPageUrl && prevControllerUrl && currentPageUrl === prevControllerUrl) {
          // Same-URL audio refresh (e.g. live-stream quality switch): keep
          // programLufs prior instead of cold-starting on quiet BGM.
          tabControllers.get(senderTabId)?.softReset()
        } else {
          tabControllers.get(senderTabId)?.reset()
          if (currentPageUrl) tabControllerUrls.set(senderTabId, currentPageUrl)
        }
      } else if (currentPageUrl && !tabControllerUrls.has(senderTabId)) {
        tabControllerUrls.set(senderTabId, currentPageUrl)
      }
      frames.set(frameId, {
        shortTerm: message.shortTerm ?? -Infinity,
        blockCount: nextBlockCount,
        momentary:
          message.momentary !== undefined ? message.momentary : (prev?.momentary ?? -Infinity),
        integrated:
          message.integrated !== undefined ? message.integrated : (prev?.integrated ?? -Infinity),
        truePeakDb:
          message.truePeakDb !== undefined ? message.truePeakDb : (prev?.truePeakDb ?? -Infinity),
        lra: message.lra !== undefined ? message.lra : (prev?.lra ?? -Infinity),
        updatedAt: Date.now(),
      })
      syncTabMetricsFromFrames(senderTabId)
      maybeBalance()
      pushStateToPopups()
      return
    }
    case 'TAB_UNLOAD': {
      if (senderTabId == null) return
      const frames = tabFrames.get(senderTabId)
      if (frames && frames.size > 0) {
        frames.delete(frameId)
        if (frames.size > 0) {
          // Another frame in this tab (e.g. main player while an ad iframe
          // closed) is still active — keep the tab row alive and resync.
          syncTabMetricsFromFrames(senderTabId)
          maybeBalance(true)
          pushStateToPopups()
          return
        }
      }
      removeTab(senderTabId)
      await updateBadge()
      pushStateToPopups()
      return
    }
  }
}

// ---------------------------------------------------------------------------
// Single message router (popup + content) — exported for unit testing
// ---------------------------------------------------------------------------

export async function handleMessage(
  message: IncomingMessage,
  sender: chrome.runtime.MessageSender = {} as chrome.runtime.MessageSender,
): Promise<unknown> {
  await Promise.all([settingsLoaded, logsLoaded])

  if (isNotification(message)) {
    await handleNotification(message, sender)
    return { acknowledged: true }
  }

  switch (message.type) {
    case 'GET_STATE':
      return handleGetState()
    case 'SET_TARGET_LUFS':
      return handleSetTargetLufs(message.targetLufs)
    case 'SET_ENABLED':
      return handleSetEnabled(message.enabled)
    case 'TOGGLE_BALANCE':
      return handleToggleBalance(message.tabId)
    case 'TOGGLE_TAB_LOCK':
      return handleToggleTabLock(message.tabId)
    case 'SET_LIMITER_SETTINGS':
      return handleSetLimiter(message.settings)
    case 'SET_PRO_SETTINGS':
      return handleSetProSettings({
        maxBoostDb: message.maxBoostDb,
        maxCutDb: message.maxCutDb,
        responseSpeed: message.responseSpeed,
        strengthPct: message.strengthPct,
        monoMix: message.monoMix,
        channelBalance: message.channelBalance,
      })
    case 'APPLY_PRESET':
      return handleApplyPreset(message.id)
    case 'SET_PRESETS':
      return handleSetPresets(message.presets)
    case 'SET_SITE_RULE_MODE':
      return handleSetSiteRuleMode(message.mode)
    case 'TOGGLE_SITE_RULE':
      return handleToggleSiteRule(message.hostname)
    case 'SET_SITE_RULES':
      return handleSetSiteRules(message.rules)
    case 'SET_NIGHT_MODE':
      return handleSetNightMode(message.enabled)
    case 'SET_NIGHT_SCHEDULE':
      return handleSetNightSchedule(message.schedule)
    case 'DISMISS_REVIEW_NUDGE':
      return handleDismissReviewNudge()
    case 'GET_LOGS':
      return { entries: getRecentLogs() }
    case 'CLEAR_LOGS':
      clearLogs()
      return { cleared: true as const }
    default:
      return { error: 'Unknown message type' }
  }
}

// ---------------------------------------------------------------------------
// Chrome event wiring
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message: IncomingMessage, sender, sendResponse) => {
  // Defensive: a port/message callback can be invoked after the extension
  // context was invalidated; check lastError before touching the channel so we
  // never throw into Chrome's internals (which only surfaces a confusing
  // "Unchecked runtime.lastError" in the page console).
  if (chrome.runtime.lastError) {
    log.warn('onMessage lastError', chrome.runtime.lastError)
    return false
  }
  handleMessage(message, sender)
    .then((resp) => sendResponse(resp))
    .catch((err) => {
      log.error('message handler error', err)
      sendResponse({ error: err instanceof Error ? err.message : String(err) })
    })
  return true // keep the channel open for the async response
})

// Popup long-lived Port: replaces the 4 Hz GET_STATE polling. On connect we
// immediately push the full current state (cold-start sync), then every
// state-mutation site calls pushStateToPopups() to stream updates down.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== POPUP_PORT_NAME) return
  popupPorts.add(port)
  // Wait for storage hydration before sending the initial snapshot so a
  // cold-woken SW doesn't flash factory defaults before real settings load.
  void settingsLoaded.then(() => {
    if (popupPorts.has(port)) pushStateToPopups()
  })
  port.onDisconnect.addListener(() => {
    popupPorts.delete(port)
  })
})

// Tab lifecycle: drop state when a tab closes.
chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabs.has(tabId)) {
    removeTab(tabId)
    void updateBadge()
  }
})

// Refresh title/url/favIconUrl as the page navigates.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  const t = tabs.get(tabId)
  if (!t) return
  if (info.url !== undefined && !/^https?:/i.test(info.url)) {
    // A capturing tab navigated to a non-http(s) URL (chrome://, file:, …):
    // the content script is gone and the scheme filter in scanTabs would
    // never revisit this tabId, so the row survived every prune pass as a
    // ghost with stale meters. Remove it; if the tab comes back to a normal
    // page, MEDIA_ATTACHED re-registers it.
    removeTab(tabId)
    void updateBadge()
    pushStateToPopups()
    return
  }
  if (info.title) t.title = info.title
  if (info.url) {
    const prevHost = extractUrlHostname(t.url)
    const nextHost = extractUrlHostname(info.url)
    const wasLocked = typeof t.lockedGainDb === 'number' && Number.isFinite(t.lockedGainDb)
    t.url = info.url
    if (prevHost && nextHost && prevHost !== nextHost && wasLocked) {
      t.lockedGainDb = null
      maybeBalance(true)
      pushStateToPopups()
    }
  }
  if (info.favIconUrl) t.favIconUrl = info.favIconUrl
})

// Prerender/swap replaces the tab id without onRemoved firing in the order we
// expect; drop the stale id so it doesn't linger as a ghost entry (the new id
// re-registers itself via MEDIA_ATTACHED on its next heartbeat).
chrome.tabs.onReplaced.addListener((_addedTabId, removedTabId) => {
  if (tabs.has(removedTabId)) {
    removeTab(removedTabId)
    void updateBadge()
  }
})

// Fallback alarm: ping every attached tab so state rebuilds after a SW nap,
// and prune tabs that are no longer there.
chrome.alarms.create('equalloud-scan', { periodInMinutes: ALARM_SCAN_PERIOD_MIN })
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === NIGHT_ALARM_NAME) {
    void settingsLoaded.then(() => reconcileNightScheduleState())
    return
  }
  if (alarm.name !== 'equalloud-scan') return
  void settingsLoaded.then(() => reconcileNightScheduleState())
  void scanTabs()
})

/**
 * Consecutive unanswered PINGs per known tabId. A discarded tab still appears
 * in `chrome.tabs.query({})` and its PING failure is invisible to the state
 * map — without this counter the ghost row (with stale meters and dead
 * balance inputs) survived every sweep until the user reloaded the tab.
 */
const pingFailures = new Map<number, number>()
/** Drop a tab's ghost row after this many consecutive sweeps with no reply. */
const MAX_PING_FAILURES = 3

async function scanTabs(): Promise<void> {
  // Query every real http(s) tab in Chrome (not chrome://, not the popup).
  // This is the source of truth after a SW restart — the in-memory Map is
  // empty and useless in that case. Iterating it (the old code) meant the
  // post-wake rebuild loop ran zero times, so PINGs were never sent and
  // state stayed empty forever.
  const allTabs = await chrome.tabs.query({})
  const knownTabIds = new Set(tabs.keys())
  // Fan the PINGs out instead of awaiting them serially: O(tabs × RTT) of
  // sequential round-trips on every wake-up and alarm tick delayed each tab's
  // re-registration by all the tabs before it.
  await Promise.all(
    allTabs.map(async (tab) => {
      const tabId = tab.id
      if (tabId == null) return
      // Skip non-http(s) pages — content scripts don't run there, so PING
      // would just throw "Receiving end does not exist".
      if (!tab.url || !/^https?:/i.test(tab.url)) return
      // Refresh title/url/favIconUrl from Chrome's authoritative tab record.
      // The content script only knows title+url; favIconUrl comes from here.
      const known = tabs.get(tabId)
      if (known) {
        if (tab.title) known.title = tab.title
        if (tab.url) known.url = tab.url
        if (tab.favIconUrl) known.favIconUrl = tab.favIconUrl
      }
      let delivered: boolean
      try {
        await chrome.tabs.sendMessage(tabId, { type: 'PING' })
        delivered = true
      } catch {
        // Tab exists in Chrome but has no content script yet. Not an error
        // for unknown tabs — but a KNOWN tab that stopped answering is a
        // discard/suspend candidate; prune it after a few silent sweeps.
        delivered = false
      }
      knownTabIds.delete(tabId)
      if (!known) return

      if (tab.discarded) {
        // Frozen by Chrome's memory saver: the content script can't respond
        // and can't heartbeat either. Drop the row; reviving the tab (focus)
        // makes the script re-announce via MEDIA_ATTACHED.
        removeTab(tabId)
        void updateBadge()
        pushStateToPopups()
        return
      }
      if (delivered) {
        pingFailures.delete(tabId)
      } else {
        const strikes = (pingFailures.get(tabId) ?? 0) + 1
        if (strikes >= MAX_PING_FAILURES) {
          removeTab(tabId)
          pingFailures.delete(tabId)
          void updateBadge()
          pushStateToPopups()
        } else {
          pingFailures.set(tabId, strikes)
        }
      }
    }),
  )
  // Any tabId we knew but Chrome no longer lists is gone — drop it.
  for (const staleTabId of knownTabIds) {
    removeTab(staleTabId)
  }
  await updateBadge()
}

// Keyboard shortcuts (manifest `commands` — zero permission warnings).
chrome.commands?.onCommand?.addListener((command) => {
  void (async () => {
    await settingsLoaded
    if (command === 'toggle-global-balance') {
      await handleSetEnabled(!settings.enabled)
    } else if (command === 'toggle-current-tab-bypass') {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true })
      if (active?.id != null && tabs.has(active.id)) {
        await handleToggleBalance(active.id)
      }
    } else if (command === 'toggle-night-mode') {
      await handleSetNightMode(!settings.nightMode)
    }
  })().catch((err) => log.error('command handler failed', err))
})

function registerUninstallSurvey(): void {
  try {
    chrome.runtime.setUninstallURL?.(UNINSTALL_SURVEY_URL)
  } catch {
    /* unsupported in test/mock env */
  }
}

// (Re)load on install/startup.
chrome.runtime.onInstalled.addListener((details) => {
  void updateBadge()
  registerUninstallSurvey()
  // First install: open the onboarding page so the user sees what the
  // extension does and why <all_urls> is needed, before they encounter it in
  // the popup. Skipped on update (UpdateNotice handles that surface) and on
  // Chrome install (details.reason === 'chrome_update').
  if (details.reason === 'install') {
    reviewNudge = { installedAt: Date.now(), balancedCount: 0, dismissed: false }
    void persistReviewNudge()
    void chrome.tabs.create({ url: chrome.runtime.getURL('onboarding.html') })
  }
})
chrome.runtime.onStartup.addListener(() => {
  void updateBadge()
  registerUninstallSurvey()
  void settingsLoaded.then(() => reconcileNightScheduleState())
})

// Eagerly update badge and uninstall URL on every wake-up.
void updateBadge()
registerUninstallSurvey()

// On SW wake-up the in-memory `tabs` Map is empty. The 1-minute alarm would
// eventually rebuild it, but that's up to 60s of dead audio. Kick an immediate
// scan so PINGs go out within ~1s and tabs re-announce within a few seconds.
// (scanTabs is async and self-contained; fire-and-forget on module load.)
void scanTabs().catch((err) => log.error('initial scan failed', err))
void settingsLoaded
  .then(() => (settings.nightSchedule?.enabled ? reconcileNightScheduleState() : undefined))
  .catch((err) => log.error('initial night schedule reconcile failed', err))

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Reset all in-memory state to defaults. Used by tests. */
export function resetState(): void {
  tabs.clear()
  tabFrames.clear()
  tabControllers.clear()
  tabControllerUrls.clear()
  seenBalancedTabs.clear()
  settings = {
    enabled: true,
    targetLufs: DEFAULT_TARGET_LUFS,
    activePresetId: FACTORY_PRESETS[0]?.id ?? null,
    maxBoostDb: DEFAULT_MAX_GAIN_DB,
    maxCutDb: PRO_MAX_CUT_DB,
    responseSpeed: 'normal',
    strengthPct: 100,
    nightMode: false,
    nightSchedule: { ...DEFAULT_NIGHT_SCHEDULE },
  }
  limiter = { ...DEFAULT_LIMITER_SETTINGS }
  presets = FACTORY_PRESETS.map((p) => ({ ...p }))
  siteRuleMode = 'blacklist'
  siteRules = []
  reviewNudge = { installedAt: Date.now(), balancedCount: 0, dismissed: false }
  lastBalanceMs = 0
  popupPorts.clear()
  pingFailures.clear()
  settingsLoaded = loadSettings()
  logsLoaded = loadLogs()
}

/** Inject a tab directly (test-only). */
export function seedTab(tab: Partial<TabState> & { tabId: number }): TabState {
  const full: TabState = {
    title: 'Tab',
    url: 'https://example.com',
    favIconUrl: '',
    isCapturing: true,
    shortTerm: -14,
    blockCount: 50,
    // 2.0 Pro measurements: sensible test defaults so seeded tabs render full
    // data without each test having to specify them.
    momentary: tab.shortTerm ?? -14,
    integrated: tab.shortTerm ?? -14,
    truePeakDb: -1,
    lra: 7,
    appliedGainDb: 0,
    maxGainDb: DEFAULT_MAX_GAIN_DB,
    balanceEnabled: true,
    ...tab,
  }
  refreshTabSiteStatus(full)
  tabs.set(full.tabId, full)
  return full
}

export {
  DEFAULT_MAX_GAIN_DB,
  DEFAULT_MIN_GAIN_DB,

  // Catch promise rejections that slipped past every per-call .catch() — without
  // this they'd surface only as silent "unchecked" warnings with no buffer entry,
  // meaning the popup export path could never see them.
}
;(self as unknown as { addEventListener: typeof addEventListener }).addEventListener(
  'unhandledrejection',
  (event: PromiseRejectionEvent) => {
    log.error('unhandled rejection', event.reason)
  },
)

log.info('background service worker loaded')
