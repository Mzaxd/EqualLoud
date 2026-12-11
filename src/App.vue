<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { CHROME_WEB_STORE_URL } from '@/audio/config'
import AutoBalance from '@/components/AutoBalance.vue'
import Diagnostics from '@/components/Diagnostics.vue'
import LoudnessAnalysis from '@/components/LoudnessAnalysis.vue'
import PowerToggle from '@/components/PowerToggle.vue'
import Presets from '@/components/Presets.vue'
import ProControls from '@/components/ProControls.vue'
import TabList from '@/components/TabList.vue'
import UpdateNotice from '@/components/UpdateNotice.vue'
import { useSettingsStore } from '@/stores/settings'
import { useTabsStore } from '@/stores/tabs'

const version = __APP_VERSION__

const tabsStore = useTabsStore()
const { t, locale } = useI18n()
const settings = useSettingsStore()

// The footer 「中 / EN」 button is a single two-state toggle (the prototype's
// behaviour), not a dropdown: each click flips between the two supported
// locales. The bilingual label reads naturally in either active locale.
const showDiagnostics = ref(false)
// Ref to the Diagnostics component so we can refresh its entry count whenever
// the panel is expanded (avoids polling the SW while it's collapsed).
const diagnosticsRef = ref<InstanceType<typeof Diagnostics> | null>(null)

/** Pro mode drives the loudness-analysis panel + per-tab micro-readings. */
const professionalMode = computed({
  get: () => settings.professionalMode,
  set: (v: boolean) => {
    settings.professionalMode = v
  },
})

function toggleDiagnostics(): void {
  showDiagnostics.value = !showDiagnostics.value
  // On expand, ask the panel to pull a fresh entry count from the SW. Done on
  // next tick so the v-show/transition has committed the mount before refresh.
  if (showDiagnostics.value) {
    void nextTick(() => diagnosticsRef.value?.refreshCount())
  }
}

/**
 * Label shown on the language button: the locale you'll switch *to* on click.
 * Computed from the current locale so it always names the OTHER language — a
 * user reading English sees "中" (click for Chinese) and vice versa. Single
 * glyph, not the old "中 / EN" pair which was ambiguous in both locales.
 */
const langLabel = computed(() => (locale.value === 'zh_CN' ? 'EN' : '中'))

/**
 * Pluralised "N tab(s)" label for the popup header. Resolves the count here
 * rather than relying on vue-i18n's plural overload (whose composition-API
 * signature is awkward and version-sensitive). The English message carries a
 * `|` plural separator ("{count} tab | {count} tabs"); Chinese has no plural
 * distinction so its message has no separator and is returned verbatim.
 */
const tabCountLabel = computed(() => {
  const n = tabsStore.tabs.length
  const raw = t('popup.tabCount', { count: n }) as string
  const sep = raw.indexOf('|')
  if (sep < 0) return raw // no plural distinction (e.g. Chinese)
  return (n === 1 ? raw.slice(0, sep) : raw.slice(sep + 1)).trim()
})

function toggleLocale(): void {
  // Route through settings.setLocale so the choice is pinned (localeManuallySet
  // = true) and the extension stops following the system language afterwards.
  settings.setLocale(locale.value === 'zh_CN' ? 'en' : 'zh_CN')
  locale.value = settings.locale
}

function openOptions(): void {
  if (typeof chrome !== 'undefined' && chrome.runtime?.openOptionsPage) {
    void chrome.runtime.openOptionsPage()
  }
}

onMounted(() => {
  tabsStore.startConnection()
  // Locale is resolved in main.ts (resolveLocale) — follow system language
  // unless the user manually picked one. Sync the i18n instance here in case
  // the system language changed since the popup was last opened.
  if (!settings.localeManuallySet) {
    const sys = typeof navigator !== 'undefined' ? navigator.language : 'en'
    const normalized = sys.toLowerCase().startsWith('zh') ? 'zh_CN' : 'en'
    locale.value = normalized
    settings.locale = normalized
  }
})

watch(
  locale,
  (val) => {
    settings.locale = String(val)
  },
  { flush: 'post' },
)

onUnmounted(() => {
  tabsStore.stopConnection()
})
</script>

<template>
  <div class="popup">
    <!-- Header: wordmark + circular standby power button (the master on/off). -->
    <header class="top">
      <span class="name">Equal<b>Loud</b></span>
      <PowerToggle />
    </header>

    <div class="body">
      <!-- Update recovery notice — sits above the target meter, only shows when
           the extension version changed since the last dismissal. -->
      <UpdateNotice />

      <!-- Target volume + the combined loudness meter. -->
      <AutoBalance />

      <!-- 2.0: one-tap loudness presets (Spotify/Podcast/Broadcast/Loud). -->
      <Presets />

      <!-- Now-playing tab list (whole-row click = A/B). -->
      <div class="tabs-head">
        <span class="lab">{{ t('popup.playing') }}</span>
        <span class="n">{{ tabCountLabel }}</span>
      </div>
      <TabList :professional="professionalMode" />

      <!-- Pro panel: loudness analysis (true-peak / integrated / LRA) + the
           2.1 adjustment sliders (max boost / max cut / True-Peak ceiling).
           Default collapsed; "专业" in the footer toggles it. -->
      <div class="settings" :class="{ open: professionalMode }">
        <div class="settings-inner">
          <div class="panel-pad">
            <LoudnessAnalysis />
            <ProControls />
          </div>
        </div>
      </div>

      <!-- Collapsible diagnostics panel (log export), default hidden. -->
      <div class="settings" :class="{ open: showDiagnostics }">
        <div class="settings-inner">
          <div class="panel-pad">
            <Diagnostics ref="diagnosticsRef" />
          </div>
        </div>
      </div>

      <!-- One-time, dismissible review nudge (shown after ≥7 days & ≥10 balanced tabs). -->
      <div v-if="tabsStore.showReviewNudge" class="review-nudge">
        <span class="review-text">{{ t('reviewNudge.text') }}</span>
        <div class="review-actions">
          <a
            class="review-link"
            :href="CHROME_WEB_STORE_URL"
            target="_blank"
            rel="noopener noreferrer"
            @click="tabsStore.dismissReviewNudge()"
          >
            {{ t('reviewNudge.cta') }}
          </a>
          <button
            class="review-dismiss"
            type="button"
            :aria-label="t('reviewNudge.dismiss')"
            @click="tabsStore.dismissReviewNudge()"
          >
            ×
          </button>
        </div>
      </div>
    </div>

    <!-- Footer: privacy/version/GitHub on the left, language + pro + diagnostics + options on the right. -->
    <footer class="foot">
      <span class="pri"
        >EqualLoud · v{{ version }} ·
        <a
          class="gh"
          href="https://github.com/mzaxd/EqualLoud"
          target="_blank"
          rel="noopener noreferrer"
          :aria-label="t('footer.source')"
        >
          <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">
            <path
              d="M12 .5C5.7.5.5 5.7.5 12c0 5.1 3.3 9.4 7.9 10.9.6.1.8-.3.8-.6v-2c-3.2.7-3.9-1.5-3.9-1.5-.5-1.3-1.3-1.7-1.3-1.7-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.7-1.6-2.6-.3-5.3-1.3-5.3-5.8 0-1.3.5-2.3 1.2-3.1-.1-.3-.5-1.5.1-3.1 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0C17 4.6 18 4.9 18 4.9c.6 1.6.2 2.8.1 3.1.8.8 1.2 1.8 1.2 3.1 0 4.5-2.7 5.5-5.3 5.8.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6 4.6-1.5 7.9-5.8 7.9-10.9C23.5 5.7 18.3.5 12 .5z"
            />
          </svg>
        </a>
      </span>
      <div class="actions">
        <button class="ghost" type="button" @click="toggleLocale">{{ langLabel }}</button>
        <button
          class="ghost"
          :class="{ active: professionalMode }"
          type="button"
          :aria-pressed="professionalMode"
          :title="t('pro.toggle')"
          @click="professionalMode = !professionalMode"
        >
          {{ t('pro.label') }}
        </button>
        <button
          class="ghost"
          :class="{ active: showDiagnostics }"
          type="button"
          :aria-label="t('diagnostics.expand')"
          :title="t('diagnostics.expand')"
          @click="toggleDiagnostics"
        >
          {{ t('diagnostics.expand') }}
        </button>
        <button
          class="icon-btn"
          type="button"
          :aria-label="t('settings.title')"
          :title="t('settings.title')"
          @click="openOptions"
        >
          <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true">
            <path
              d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.5.5 0 0 0 .12-.61l-1.92-3.32a.5.5 0 0 0-.59-.22l-2.39.96a7.3 7.3 0 0 0-1.62-.94l-.36-2.54a.48.48 0 0 0-.48-.41h-3.84a.48.48 0 0 0-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.5.5 0 0 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58a.5.5 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32a.5.5 0 0 0-.12-.61l-2.01-1.58ZM12 15.6a3.6 3.6 0 1 1 0-7.2 3.6 3.6 0 0 1 0 7.2Z"
            />
          </svg>
        </button>
      </div>
    </footer>
  </div>
</template>

<style>
/* ── Global ──────────────────────────────────────────────────────────────
 * Chrome renders the popup as a plain rectangle sized to <body>. There is no
 * way to round the *window* itself, so the outermost surface must fill that
 * rectangle edge-to-edge — no margin, no flex-centering, no card with rounded
 * corners floating on a darker backdrop (that produced the "rectangle around a
 * rounded card" mismatch the user flagged). The whole popup is square-cornered;
 * internal elements are square-cornered too, for a consistent hard-edged look.
 */
* {
  box-sizing: border-box;
  margin: 0;
  padding: 0;
}

html,
body,
#app {
  /* min-width rather than a fixed 348px: Chrome sizes the popup window to the
   * body's width, so a fixed value cramped the layout on laptops running a
   * 125–150 % system UI scale (the text overflowed its rows). min-width lets
   * the body grow with the font when the OS scales up, while the fixed-width
   * children below (which are designed against 348 px) still anchor the floor. */
  min-width: 348px;
  width: 348px;
}

body {
  font-family: var(--font-ui);
  color: var(--fg);
  background: var(--bg);
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}

/* Global keyboard-focus ring. Chrome's default outline is a thin blue line
 * that all but vanishes on this dark amber theme, so keyboard users couldn't
 * see where focus was. A 2 px honey outline matches the slider's focus style
 * (AutoBalance.vue) and is consistent across every button in the popup. Only
 * :focus-visible fires (not :focus), so mouse clicks don't show a ring —
 * keeping the mouse path clean. */
:focus-visible {
  outline: 2px solid var(--honey);
  outline-offset: 2px;
}
button:focus:not(:focus-visible) {
  outline: none;
}
</style>

<style scoped>
.popup {
  /* Inherit the body's width (348 px floor, grows with OS UI scale). Was a
   * hard 348 px which clipped content under 125–150 % system font scaling. */
  min-width: 348px;
  background: linear-gradient(180deg, oklch(23% 0.015 52), var(--bg));
  overflow: hidden;
}

/* Header */
.top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 20px 22px 16px;
}

.name {
  font-family: var(--font-serif);
  font-size: 24px;
  font-weight: 600;
  letter-spacing: -0.01em;
  line-height: 1;
}

.name b {
  color: var(--honey);
  font-weight: 600;
  font-style: italic;
}

/* Body */
.body {
  padding: 6px 22px 18px;
  /* overflow-x: clip is the GLOBAL guard against horizontal scrollbars: any
     descendant that spills past the popup's right edge (e.g. an absolutely-
     positioned tooltip bubble) is clipped invisibly instead of inflating
     scrollWidth and surfacing a horizontal scrollbar. Carried over from the
     pre-theme .app-content block so the InfoTip overflow fix still holds under
     the new structure. */
  overflow-x: clip;
}

.tabs-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin: 28px 0 4px;
}

.tabs-head .lab {
  font-family: var(--font-serif);
  font-size: 15px;
  font-weight: 500;
}

.tabs-head .n {
  font-size: 12.5px;
  color: var(--muted);
}

/* Collapsible settings — animates grid-template-rows 0fr→1fr. The grid track
 * height is interpolated by the compositor (no per-frame layout reflow, unlike
 * max-height), and 1fr sizes to the content automatically so there's no
 * overshoot guess. For 0fr to actually collapse to zero the grid item needs
 * min-height:0 + overflow:hidden, and its own margins/borders must NOT sit on
 * the item itself (they'd push past the 0fr track) — spacing lives on an inner
 * wrapper instead. */
.settings {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 0.26s ease;
}

.settings.open {
  grid-template-rows: 1fr;
}

.settings-inner {
  min-height: 0;
  overflow: hidden;
}

/* Divider + top spacing between the panel and the tab list above. On a child
 * of the clipped grid item so it's hidden at 0fr and revealed at 1fr, never
 * fighting the track height. */
.panel-pad {
  padding-top: 18px;
  margin-top: 20px;
  border-top: 1px solid var(--hair);
}

/* Footer */
.foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 13px 18px;
  border-top: 1px solid var(--hair);
  gap: 8px;
}

.pri {
  font-size: 10.5px;
  color: var(--faint);
}

.pri a {
  color: var(--muted);
  text-decoration: none;
  transition: color 0.15s;
}

.pri a:hover {
  color: var(--honey);
}

.pri a.gh {
  display: inline-flex;
  align-items: center;
  vertical-align: middle;
}

.actions {
  display: flex;
  gap: 7px;
}

.ghost {
  font: 500 11.5px / 1 var(--font-ui);
  color: var(--muted);
  background: none;
  border: 1px solid var(--hair);
  padding: 7px 12px;
  border-radius: 0;
  cursor: pointer;
  transition:
    color 0.18s,
    border-color 0.18s,
    background 0.18s;
  white-space: nowrap;
}

.ghost:hover {
  color: var(--fg);
  border-color: var(--honey-2);
}

.icon-btn {
  width: 34px;
  height: 34px;
  border-radius: 0;
  padding: 0;
  display: grid;
  place-items: center;
  cursor: pointer;
  color: var(--muted);
  background: none;
  border: 1px solid var(--hair);
  transition:
    color 0.18s,
    border-color 0.18s,
    background 0.18s,
    transform 0.12s;
}

.icon-btn svg {
  width: 16px;
  height: 16px;
  display: block;
}

.icon-btn:hover {
  color: var(--fg);
  border-color: var(--honey-2);
}

.icon-btn:active {
  transform: scale(0.94);
}

.icon-btn.active {
  color: var(--honey);
  border-color: var(--honey-2);
  background: var(--honey-soft);
}

/* The diagnostics text-button's active state mirrors the icon-btn: honey text
 * on a faint honey fill, so the open panel is signalled the same way as the
 * open settings gear. */
.ghost.active {
  color: var(--honey);
  border-color: var(--honey-2);
  background: var(--honey-soft);
}

.review-nudge {
  margin-top: 16px;
  padding: 9px 10px;
  border: 1px solid var(--hair);
  background: var(--surface);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.review-text {
  font-size: 11px;
  color: var(--muted);
}

.review-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.review-link {
  font-size: 11px;
  font-weight: 600;
  color: var(--honey);
  text-decoration: none;
}

.review-link:hover {
  text-decoration: underline;
}

.review-dismiss {
  background: none;
  border: 0;
  color: var(--faint);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  padding: 0 2px;
}

.review-dismiss:hover {
  color: var(--fg);
}

@media (prefers-reduced-motion: reduce) {
  * {
    animation: none !important;
    transition: none !important;
  }
}
</style>
