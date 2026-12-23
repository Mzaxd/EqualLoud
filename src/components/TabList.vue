<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import { useTabsStore, hasEnoughSamples } from '@/stores/tabs'

/**
 * The "Now playing" list. Each row is a single button — clicking the whole row
 * toggles that tab's balance (A/B) — no separate ⚖️ affordance. Layout: favicon
 * → title (ellipsis) → live gain readout. A row dims when bypassed; the gain
 * badge swaps to a 「BYPASS」 word, or 「—」 when balancing is globally off.
 */
defineOptions({ name: 'TabList' })

/** Pro mode shows per-tab integrated LUFS + LRA micro-readings (2.0). */
withDefaults(defineProps<{ professional?: boolean }>(), { professional: false })

const tabsStore = useTabsStore()
const { t } = useI18n()

function formatGain(gainDb: number): string {
  const prefix = gainDb >= 0 ? '+' : ''
  return `${prefix}${gainDb.toFixed(1)} dB`
}

/**
 * Format the per-tab Pro micro-reading: "−8 LUFS · 5 LU" (integrated + LRA).
 * Returns empty string when either value is unmeasured (no point cluttering
 * the row with "—"). Shown only in professional mode, at low contrast so it
 * doesn't compete with the primary gain readout.
 */
function formatMicro(tab: { integrated?: number; lra?: number }): string {
  const i = tab.integrated
  const l = tab.lra
  if (!Number.isFinite(i ?? -Infinity) || !Number.isFinite(l ?? -Infinity)) return ''
  return `${i!.toFixed(0)} LUFS · ${l!.toFixed(0)} LU`
}

/**
 * "Big boost" emphasis threshold: ~80% of the boost ceiling, recomputed from
 * the live Pro setting (2.1) instead of the old compile-time constant — a user
 * who caps boosting at +12 dB should see +10 flagged as big, not wait for +19.
 */
const bigGainBadgeDb = computed(() => Math.round(Math.max(1, tabsStore.settings.maxBoostDb) * 0.8))

/** Tailwind-style class for the gain badge: big boost → bright honey, normal
 *  boost → honey, cut (attenuation) → cool blue. */
function gainClass(gainDb: number): string {
  if (gainDb >= 0) return Math.abs(gainDb) >= bigGainBadgeDb.value ? 'gain big' : 'gain'
  return 'gain cut'
}

/**
 * Resolve a tab's favicon with zero network egress.
 *
 * Priority: the favIconUrl the SW captured from `chrome.tabs` (Chrome's own
 * cached URL for the site) → otherwise the local `_favicon/` virtual resource
 * (Chrome 118+, gated by the `favicon` permission), which serves from Chrome's
 * in-memory icon cache. Both paths keep the icon fetch on-device; the old
 * `google.com/s2/favicons` endpoint leaked every open domain to a third party
 * and is removed.
 *
 * `favIconUrl` can itself be a remote http(s) URL, but Chrome serves it via the
 * extension's own image loader subject to the popup CSP, and it points at the
 * site's own origin (not a tracker). The `_favicon/` fallback is fully local.
 */
function getFaviconUrl(tab: { url: string; favIconUrl?: string }): string {
  // Prefer the SW-captured favIconUrl when Chrome actually has one.
  if (tab.favIconUrl) return tab.favIconUrl
  // Otherwise ask Chrome's local favicon cache via the _favicon/ API.
  if (!tab.url) return ''
  try {
    // Validate the URL (also guards against injecting arbitrary pageUrl values).
    new URL(tab.url)
    const extId = chrome.runtime.id
    return `chrome-extension://${extId}/_favicon/?pageUrl=${encodeURIComponent(tab.url)}&size=32`
  } catch {
    return ''
  }
}

/**
 * Whether a tab is still gathering LUFS samples (the "analyzing" state).
 * Inlined so we can show the pulsing indicator in the gain-readout slot
 * instead of a separate sub-row, avoiding extra vertical space.
 */
function isAnalyzing(tab: {
  isCapturing: boolean
  blockCount: number
  shortTerm: number
}): boolean {
  return (
    tab.isCapturing && !hasEnoughSamples({ blockCount: tab.blockCount, shortTerm: tab.shortTerm })
  )
}

/** First character of the hostname, used as the favicon fallback glyph. */
function fallbackGlyph(url: string, title: string): string {
  try {
    const host = new URL(url).hostname
    const lead = host.replace(/^www\./, '')[0]
    return (lead || title[0] || '?').toUpperCase()
  } catch {
    return (title[0] || '?').toUpperCase()
  }
}

async function handleToggleBalance(tabId: number): Promise<void> {
  await tabsStore.toggleBalance(tabId)
}

async function handleToggleLock(tabId: number): Promise<void> {
  await tabsStore.toggleTabLock(tabId)
}

function isLocked(tab: { lockedGainDb?: number | null }): boolean {
  return typeof tab.lockedGainDb === 'number' && Number.isFinite(tab.lockedGainDb)
}

async function handleToggleSiteRule(hostname: string | undefined): Promise<void> {
  if (!hostname) return
  await tabsStore.toggleSiteRule(hostname)
}

function siteActionTitle(tab: { hostname?: string; siteDisabled?: boolean }): string {
  const host = tab.hostname ?? ''
  if (tabsStore.siteRuleMode === 'blacklist') {
    return tab.siteDisabled
      ? t('siteRules.reEnableSite', { host })
      : t('siteRules.disableSite', { host })
  }
  return tab.siteDisabled
    ? t('siteRules.allowSite', { host })
    : t('siteRules.disallowSite', { host })
}

const tabs = computed(() => tabsStore.tabs)
// Per-tab balance toggle is meaningless when the global switch is off, so the
// rows disable + dim in that state.
const globalEnabled = computed(() => tabsStore.isAutoBalancing)
</script>

<template>
  <div class="tab-list">
    <div v-if="tabs.length === 0" class="empty-state">
      <p class="empty-title">{{ t('tabs.empty.title') }}</p>
      <p class="empty-hint">{{ t('tabs.empty.hint') }}</p>
    </div>

    <TransitionGroup name="tab-item" tag="div" class="tab-list-rows">
      <div v-for="tab in tabs" :key="tab.tabId" class="tab-item">
        <div class="tab-row">
          <button
            type="button"
            class="tab"
            :class="{ bypass: globalEnabled && (!tab.balanceEnabled || tab.siteDisabled) }"
            :disabled="!globalEnabled || tab.siteDisabled"
            :title="
              !globalEnabled
                ? t('popup.status.disabled')
                : tab.siteDisabled
                  ? t('siteRules.siteDisabledBadge')
                  : tab.balanceEnabled
                    ? t('tabs.balance.onHint')
                    : t('tabs.balance.offHint')
            "
            @click="handleToggleBalance(tab.tabId)"
          >
            <span class="fav">
              <img
                v-if="tab.url"
                :src="getFaviconUrl(tab)"
                alt=""
                @error="($event.target as HTMLImageElement).style.display = 'none'"
              />
              <span v-else class="g">{{ fallbackGlyph(tab.url, tab.title) }}</span>
            </span>
            <span class="ttitle">{{ tab.title }}</span>

            <!-- No aria-live here: this readout churns at the ~10 Hz balance
                 rate and a live region on it floods screen-reader announcement
                 queues; the row label + tooltip already convey the state. -->
            <span v-if="globalEnabled && tab.siteDisabled" class="gain muted">{{
              t('siteRules.siteDisabledBadge')
            }}</span>
            <span
              v-else-if="globalEnabled && tab.balanceEnabled && tab.fallbackReason === 'drm'"
              class="gain muted fallback"
              :title="t('tabs.status.drmHint')"
            >
              {{ t('tabs.status.drmBadge') }}
            </span>
            <span
              v-else-if="globalEnabled && tab.balanceEnabled && tab.fallbackReason === 'cors'"
              class="gain muted fallback"
              :title="t('tabs.status.corsHint')"
            >
              {{ t('tabs.status.corsBadge') }}
            </span>
            <span
              v-else-if="globalEnabled && tab.balanceEnabled && isLocked(tab)"
              :class="[gainClass(tab.lockedGainDb!), 'locked']"
            >
              {{ formatGain(tab.lockedGainDb!) }}
            </span>
            <span
              v-else-if="globalEnabled && tab.balanceEnabled && !isAnalyzing(tab)"
              :class="gainClass(tab.appliedGainDb)"
            >
              {{ formatGain(tab.appliedGainDb) }}
            </span>
            <!-- "Analyzing" indicator: takes over the gain-readout slot while the
                 worklet gathers LUFS samples. No extra row, zero added height. -->
            <span
              v-else-if="globalEnabled && tab.balanceEnabled && isAnalyzing(tab)"
              class="analyzing"
            >
              <span class="status-dot"></span>
              <span class="analyzing-text">{{ t('tabs.status.collecting') }}</span>
            </span>
            <span v-else-if="globalEnabled && !tab.balanceEnabled" class="gain muted">{{
              t('tabs.balance.bypass')
            }}</span>
            <span v-else class="gain muted">{{ t('tabs.balance.dash') }}</span>

            <!-- Pro-mode micro-reading: this tab's integrated loudness + LRA.
                 Low-contrast mono so it sits behind the primary gain readout. -->
            <span v-if="professional && formatMicro(tab)" class="micro">{{
              formatMicro(tab)
            }}</span>
          </button>

          <button
            v-if="
              globalEnabled &&
              !tab.siteDisabled &&
              !tab.fallbackReason &&
              (tab.balanceEnabled || isLocked(tab))
            "
            type="button"
            class="lock-btn"
            :class="{ locked: isLocked(tab) }"
            :aria-label="isLocked(tab) ? t('tabs.lock.unlockHint') : t('tabs.lock.lockHint')"
            :aria-pressed="isLocked(tab)"
            :title="isLocked(tab) ? t('tabs.lock.unlockHint') : t('tabs.lock.lockHint')"
            @click.stop="handleToggleLock(tab.tabId)"
          >
            <svg
              v-if="isLocked(tab)"
              viewBox="0 0 24 24"
              width="13"
              height="13"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <rect x="4" y="11" width="16" height="10" rx="2" />
              <path d="M8 11V7a4 4 0 0 1 8 0v4" />
            </svg>
            <svg
              v-else
              viewBox="0 0 24 24"
              width="13"
              height="13"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <rect x="4" y="11" width="16" height="10" rx="2" />
              <path d="M8 11V7a4 4 0 0 1 7.4-2" />
            </svg>
          </button>

          <button
            v-if="tab.hostname"
            type="button"
            class="site-btn"
            :class="{ excluded: tab.siteDisabled }"
            :aria-label="siteActionTitle(tab)"
            :title="siteActionTitle(tab)"
            @click.stop="handleToggleSiteRule(tab.hostname)"
          >
            <svg
              viewBox="0 0 24 24"
              width="13"
              height="13"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="9" />
              <path d="M5.6 5.6l12.8 12.8" />
            </svg>
          </button>
        </div>
      </div>
    </TransitionGroup>
  </div>
</template>

<style scoped>
.tab-list {
  display: flex;
  flex-direction: column;
}

/* Empty state — no icon, just calm serif text. */
.empty-state {
  text-align: center;
  padding: 28px 16px;
}

.empty-title {
  font-family: var(--font-serif);
  font-size: 14px;
  font-weight: 500;
  color: var(--muted);
  margin-bottom: 4px;
}

.empty-hint {
  font-size: 12px;
  color: var(--faint);
}

.tab-list-rows {
  display: flex;
  flex-direction: column;
}

.tab-item {
  display: flex;
  flex-direction: column;
}

.tab-row {
  display: flex;
  align-items: center;
  gap: 2px;
  margin: 0 -6px;
}

/* Whole-row button: clicking anywhere toggles this tab's balance. */
.tab {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 11px 6px;
  border-radius: 0;
  background: none;
  border: 0;
  cursor: pointer;
  text-align: left;
  color: inherit;
  font: inherit;
  transition:
    background 0.16s,
    opacity 0.2s;
}

.lock-btn,
.site-btn {
  width: 26px;
  height: 26px;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  background: none;
  border: 1px solid transparent;
  border-radius: 0;
  color: var(--faint);
  cursor: pointer;
  opacity: 0.45;
  transition:
    opacity 0.15s,
    color 0.15s,
    border-color 0.15s;
}

.tab-row:hover .lock-btn,
.lock-btn:focus-visible,
.lock-btn.locked,
.tab-row:hover .site-btn,
.site-btn:focus-visible,
.site-btn.excluded {
  opacity: 1;
}

.lock-btn:hover,
.site-btn:hover {
  color: var(--fg);
  border-color: var(--hair);
}

.lock-btn.locked {
  color: var(--honey);
  border-color: color-mix(in oklch, var(--honey) 55%, transparent);
}

.site-btn.excluded {
  color: oklch(72% 0.16 30);
  border-color: oklch(45% 0.12 30);
}

.tab:hover {
  background: oklch(26% 0.014 52);
}

.tab:disabled {
  cursor: not-allowed;
}

.tab.bypass {
  opacity: 0.42;
}

.fav {
  width: 20px;
  height: 20px;
  border-radius: 0;
  flex-shrink: 0;
  overflow: hidden;
  background: var(--surface);
  display: grid;
  place-items: center;
}

.fav img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.fav .g {
  width: 100%;
  height: 100%;
  display: grid;
  place-items: center;
  font: 700 9px / 1 var(--font-mono);
  color: oklch(16% 0.02 52);
}

.ttitle {
  flex: 1;
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.gain {
  font-family: var(--font-mono);
  font-size: 12.5px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--honey);
  flex-shrink: 0;
}

.gain.cut {
  color: var(--cut);
}

.gain.big {
  color: var(--honey);
}

.gain.muted {
  color: var(--faint);
  font-weight: 500;
  font-size: 11.5px;
  font-family: var(--font-ui);
}

.gain.muted.fallback {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.04em;
  padding: 2px 5px;
  border: 1px solid var(--hair);
}

/* Pro-mode micro-reading (integrated · LRA). Sits at the far right, dimmed. */
.micro {
  font-family: var(--font-mono);
  font-size: 9.5px;
  color: var(--faint);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
  margin-left: 4px;
  white-space: nowrap;
}

/* "Analyzing" indicator — inline in the gain slot, no extra row. A pulsing
 * dot + short text, low-contrast so it sits in the layout without demanding
 * attention. Replaces the old .tab-status sub-row that added ~20px height. */
.analyzing {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  font-family: var(--font-ui);
  font-size: 10px;
  color: var(--honey-2);
}

.analyzing-text {
  white-space: nowrap;
}

.status-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--honey-2);
  animation: pulse 1.5s infinite;
}

@keyframes pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.4;
  }
}

/* Row transitions — enumerate properties (opacity + transform are the only
 * ones the enter/leave states touch). */
.tab-item-enter-active,
.tab-item-leave-active {
  transition:
    opacity 0.25s ease,
    transform 0.25s ease;
}

.tab-item-enter-from {
  opacity: 0;
  transform: translateY(-8px);
}

.tab-item-leave-to {
  opacity: 0;
  transform: translateX(16px);
}

.tab-item-move {
  transition: transform 0.25s ease;
}

@media (prefers-reduced-motion: reduce) {
  .status-dot {
    animation: none;
  }
}
</style>
