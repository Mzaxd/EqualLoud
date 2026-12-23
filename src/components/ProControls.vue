<script setup lang="ts">
/**
 * Pro-panel adjustment controls (2.1): max boost / max cut / True-Peak ceiling
 * sliders, plus the normalisation-strength slider and the reaction-speed
 * tier buttons.
 *
 * The knobs that used to be hardcoded constants (issue #6: "quiet boosted too
 * much, loud cut too hard"). Boost/cut/strength reshape the balance decision
 * in the SW; the ceiling is the limiter threshold and the reaction speed is
 * the gain-smoothing scale, both already plumbed end to end.
 *
 * Sliders share the drag contract of AutoBalance/Options: a local optimistic
 * value follows the finger synchronously, a 150 ms trailing debounce carries
 * the change to the SW, and thumb release flushes the commit.
 */
import { computed, ref, watch, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'

import {
  CEILING_MAX_DBTP,
  CEILING_MIN_DBTP,
  CHANNEL_BALANCE_MAX,
  CHANNEL_BALANCE_MIN,
  DEFAULT_CHANNEL_BALANCE,
  DEFAULT_MAX_GAIN_DB,
  DEFAULT_MONO_MIX,
  normalizeResponseSpeed,
  PRO_MAX_CUT_DB,
  STRENGTH_MAX_PCT,
  STRENGTH_MIN_PCT,
  type ResponseSpeed,
} from '@/audio/config'
import InfoTip from '@/components/InfoTip.vue'
import { useDebouncedCallback } from '@/composables/useDebouncedRef'
import { useTabsStore } from '@/stores/tabs'

defineOptions({ name: 'ProControls' })

const tabsStore = useTabsStore()
const { t } = useI18n()

/**
 * One slider's optimistic-drag wiring (see AutoBalance's header comment for
 * the rationale: binding the knob to the store made it freeze mid-drag).
 * `source` is a getter over the store mirror; `commit` sends the SW message.
 */
function useProSlider(
  source: () => number,
  commit: (value: number) => void,
): {
  dragValue: Ref<number>
  onInput: (event: Event) => void
  onGrab: () => void
  onRelease: () => void
} {
  const dragValue = ref(source())
  let dragging = false
  // Re-sync from the store (SW round-trip after a drag, preset applied on
  // another surface) — never while the finger is still down.
  watch(source, (v) => {
    if (!dragging) dragValue.value = v
  })
  const debouncedCommit = useDebouncedCallback(commit, 150)

  function onInput(event: Event): void {
    const value = parseFloat((event.target as HTMLInputElement).value)
    if (Number.isNaN(value)) return
    dragValue.value = value
    debouncedCommit(value)
  }
  function onGrab(): void {
    dragging = true
  }
  function onRelease(): void {
    dragging = false
    // A plain click fires input → pointerup ~100 ms apart, inside the trailing
    // window; flush so release-time reads never see a stale store value snap.
    debouncedCommit.flush()
  }
  return { dragValue, onInput, onGrab, onRelease }
}

// Boost/cut/strength ride `settings` via SET_PRO_SETTINGS; the ceiling rides
// the limiter's existing SET_LIMITER_SETTINGS → SET_LIMITER broadcast.
const boost = useProSlider(
  () => tabsStore.settings.maxBoostDb,
  (v) => void tabsStore.setProSettings({ maxBoostDb: v }),
)
const cut = useProSlider(
  () => tabsStore.settings.maxCutDb,
  (v) => void tabsStore.setProSettings({ maxCutDb: v }),
)
const ceiling = useProSlider(
  () => tabsStore.limiter.thresholdDb,
  (v) => void tabsStore.setLimiterThreshold(v),
)
const strength = useProSlider(
  () => tabsStore.settings.strengthPct,
  (v) => void tabsStore.setProSettings({ strengthPct: v }),
)
const channelBalance = useProSlider(
  () => tabsStore.settings.channelBalance ?? DEFAULT_CHANNEL_BALANCE,
  (v) => void tabsStore.setProSettings({ channelBalance: v }),
)
const monoMix = computed(() => tabsStore.settings.monoMix ?? DEFAULT_MONO_MIX)

function toggleMonoMix(): void {
  void tabsStore.setProSettings({ monoMix: !monoMix.value })
}

function resetChannelBalance(): void {
  channelBalance.dragValue.value = 0
  void tabsStore.setProSettings({ channelBalance: 0 })
}

// Reaction speed is a discrete choice — no drag contract, commit on tap.
// NOTE: the label keys are camelCase because the _locales flattener requires
// Chrome-i18n-safe names (letters/digits/underscore only) — a hyphenated key
// makes Chrome reject the whole extension at load time.
const TIERS: Array<{ id: ResponseSpeed; labelKey: string }> = [
  { id: 'fast', labelKey: 'pro.responseFast' },
  { id: 'normal', labelKey: 'pro.responseNormal' },
  { id: 'slow', labelKey: 'pro.responseSlow' },
]
const currentResponse = computed(() => normalizeResponseSpeed(tabsStore.settings.responseSpeed))

function setResponse(tier: ResponseSpeed): void {
  if (tier !== currentResponse.value) {
    void tabsStore.setProSettings({ responseSpeed: tier })
  }
}

const isAutoBalancing = computed(() => tabsStore.isAutoBalancing)

function fmtBoost(v: number): string {
  return `+${v} dB`
}
function fmtCut(v: number): string {
  return `-${v} dB`
}
function fmtCeiling(v: number): string {
  return `${v.toFixed(1)} dBTP`
}
function fmtStrength(v: number): string {
  return `${v}%`
}
function fmtBalance(v: number): string {
  if (Math.abs(v) < 0.01) return t('pro.balanceCenter')
  const pct = Math.round(Math.abs(v) * 100)
  return v < 0 ? `L ${pct}%` : `R ${pct}%`
}
</script>

<template>
  <div class="pro-ctl">
    <!-- Max boost -->
    <div class="ctl">
      <div class="row">
        <span class="lab">
          {{ t('pro.maxBoost') }}
          <InfoTip :tip="t('pro.maxBoostTip')" />
        </span>
        <span class="val">{{ fmtBoost(boost.dragValue.value) }}</span>
      </div>
      <input
        type="range"
        class="slider"
        min="0"
        :max="DEFAULT_MAX_GAIN_DB"
        step="1"
        :value="boost.dragValue.value"
        :disabled="!isAutoBalancing"
        :aria-label="t('pro.maxBoost')"
        :aria-valuetext="fmtBoost(boost.dragValue.value)"
        @input="boost.onInput"
        @pointerdown="boost.onGrab"
        @pointerup="boost.onRelease"
        @pointercancel="boost.onRelease"
      />
    </div>

    <!-- Max cut -->
    <div class="ctl">
      <div class="row">
        <span class="lab">
          {{ t('pro.maxCut') }}
          <InfoTip :tip="t('pro.maxCutTip')" />
        </span>
        <span class="val">{{ fmtCut(cut.dragValue.value) }}</span>
      </div>
      <input
        type="range"
        class="slider"
        min="0"
        :max="PRO_MAX_CUT_DB"
        step="1"
        :value="cut.dragValue.value"
        :disabled="!isAutoBalancing"
        :aria-label="t('pro.maxCut')"
        :aria-valuetext="fmtCut(cut.dragValue.value)"
        @input="cut.onInput"
        @pointerdown="cut.onGrab"
        @pointerup="cut.onRelease"
        @pointercancel="cut.onRelease"
      />
    </div>

    <!-- True-Peak ceiling (limiter protection — independent of balancing) -->
    <div class="ctl">
      <div class="row">
        <span class="lab">
          {{ t('pro.ceiling') }}
          <InfoTip :tip="t('pro.ceilingTip')" />
        </span>
        <span class="val">{{ fmtCeiling(ceiling.dragValue.value) }}</span>
      </div>
      <input
        type="range"
        class="slider"
        :min="CEILING_MIN_DBTP"
        :max="CEILING_MAX_DBTP"
        step="0.5"
        :value="ceiling.dragValue.value"
        :aria-label="t('pro.ceiling')"
        :aria-valuetext="fmtCeiling(ceiling.dragValue.value)"
        @input="ceiling.onInput"
        @pointerdown="ceiling.onGrab"
        @pointerup="ceiling.onRelease"
        @pointercancel="ceiling.onRelease"
      />
    </div>

    <!-- Normalisation strength -->
    <div class="ctl">
      <div class="row">
        <span class="lab">
          {{ t('pro.strength') }}
          <InfoTip :tip="t('pro.strengthTip')" />
        </span>
        <span class="val">{{ fmtStrength(strength.dragValue.value) }}</span>
      </div>
      <input
        type="range"
        class="slider"
        :min="STRENGTH_MIN_PCT"
        :max="STRENGTH_MAX_PCT"
        step="5"
        :value="strength.dragValue.value"
        :disabled="!isAutoBalancing"
        :aria-label="t('pro.strength')"
        :aria-valuetext="fmtStrength(strength.dragValue.value)"
        @input="strength.onInput"
        @pointerdown="strength.onGrab"
        @pointerup="strength.onRelease"
        @pointercancel="strength.onRelease"
      />
    </div>

    <!-- Reaction speed: discrete tier buttons -->
    <div class="ctl">
      <div class="row">
        <span class="lab">
          {{ t('pro.response') }}
          <InfoTip :tip="t('pro.responseTip')" />
        </span>
      </div>
      <div class="tier-row" role="group" :aria-label="t('pro.response')">
        <button
          v-for="tier in TIERS"
          :key="tier.id"
          type="button"
          class="tier-btn"
          :class="{ on: currentResponse === tier.id }"
          :aria-pressed="currentResponse === tier.id"
          :disabled="!isAutoBalancing"
          @click="setResponse(tier.id)"
        >
          {{ t(tier.labelKey) }}
        </button>
      </div>
    </div>

    <!-- Mono mixdown (accessibility & single-channel fix) -->
    <div class="ctl">
      <div class="row">
        <span class="lab">
          {{ t('pro.monoMix') }}
          <InfoTip :tip="t('pro.monoMixTip')" />
        </span>
        <button
          type="button"
          class="mono-btn"
          :class="{ on: monoMix }"
          :aria-pressed="monoMix"
          @click="toggleMonoMix"
        >
          {{ monoMix ? t('pro.monoOn') : t('pro.monoOff') }}
        </button>
      </div>
    </div>

    <!-- L/R channel balance -->
    <div class="ctl">
      <div class="row">
        <span class="lab">
          {{ t('pro.channelBalance') }}
          <InfoTip :tip="t('pro.channelBalanceTip')" />
        </span>
        <span class="val-group">
          <button
            v-if="Math.abs(channelBalance.dragValue.value) >= 0.01"
            type="button"
            class="reset-link"
            @click="resetChannelBalance"
          >
            {{ t('pro.balanceReset') }}
          </button>
          <span class="val">{{ fmtBalance(channelBalance.dragValue.value) }}</span>
        </span>
      </div>
      <input
        type="range"
        class="slider"
        :min="CHANNEL_BALANCE_MIN"
        :max="CHANNEL_BALANCE_MAX"
        step="0.05"
        :value="channelBalance.dragValue.value"
        :aria-label="t('pro.channelBalance')"
        :aria-valuetext="fmtBalance(channelBalance.dragValue.value)"
        @input="channelBalance.onInput"
        @pointerdown="channelBalance.onGrab"
        @pointerup="channelBalance.onRelease"
        @pointercancel="channelBalance.onRelease"
        @dblclick="resetChannelBalance"
      />
    </div>
  </div>
</template>

<style scoped>
/* Divider from whatever sits above (LoudnessAnalysis in the popup pro panel,
 * the card title on the options page reuses this inside its own card). */
.pro-ctl {
  display: flex;
  flex-direction: column;
  gap: 14px;
  margin-top: 16px;
  padding-top: 16px;
  border-top: 1px solid var(--hair);
}

.ctl {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
}

.lab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--muted);
}

.val {
  font-family: var(--font-mono);
  font-size: 14px;
  font-weight: 700;
  color: var(--honey);
  font-variant-numeric: tabular-nums;
}

/* Native fader, same geometry as the options-page target slider: 4px track,
 * 6×18 "fader cap" thumb with honey rails, square aesthetic throughout. */
.slider {
  -webkit-appearance: none;
  appearance: none;
  width: 100%;
  height: 4px;
  background: oklch(30% 0.012 52);
  outline: none;
  cursor: pointer;
}

.slider::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 6px;
  height: 18px;
  background: oklch(96% 0.01 72);
  border-top: 2px solid var(--honey);
  border-bottom: 2px solid var(--honey);
  cursor: pointer;
}

.slider::-moz-range-thumb {
  width: 6px;
  height: 18px;
  background: oklch(96% 0.01 72);
  border: none;
  border-top: 2px solid var(--honey);
  border-bottom: 2px solid var(--honey);
  cursor: pointer;
}

/* The options page has no global focus rule (App.vue's is popup-scoped), so
 * the ring is declared here for both surfaces. */
.slider:focus-visible {
  outline: 2px solid var(--honey);
  outline-offset: 4px;
}

.slider:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

/* Reaction-speed tier buttons — the honey-active segmented idiom shared with
 * the options-page locale picker. */
.tier-row {
  display: flex;
  gap: 6px;
}

.tier-btn {
  flex: 1;
  font: 500 12px / 1 var(--font-ui);
  color: var(--muted);
  background: none;
  border: 1px solid var(--hair);
  border-radius: 0;
  padding: 8px 0;
  cursor: pointer;
  transition:
    color 0.18s,
    border-color 0.18s,
    background 0.18s;
}

.tier-btn:hover:not(:disabled) {
  color: var(--fg);
  border-color: var(--honey-2);
}

.tier-btn.on {
  color: var(--honey);
  border-color: var(--honey-2);
  background: var(--honey-soft);
}

.tier-btn:focus-visible {
  outline: 2px solid var(--honey);
  outline-offset: 1px;
}

.tier-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.mono-btn {
  font: 600 11px / 1 var(--font-mono);
  color: var(--muted);
  background: none;
  border: 1px solid var(--hair);
  border-radius: 0;
  padding: 5px 12px;
  cursor: pointer;
  transition:
    color 0.18s,
    border-color 0.18s,
    background 0.18s;
}

.mono-btn:hover {
  color: var(--fg);
  border-color: var(--honey-2);
}

.mono-btn.on {
  color: var(--honey);
  border-color: var(--honey);
  background: var(--honey-soft);
}

.val-group {
  display: inline-flex;
  align-items: baseline;
  gap: 8px;
}

.reset-link {
  font: 500 11px / 1 var(--font-ui);
  color: var(--muted);
  background: none;
  border: 0;
  padding: 0;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.reset-link:hover {
  color: var(--honey);
}
</style>
