<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'

import { LOCALE_OPTIONS, useSettingsStore, type SupportedLocale } from '@/stores/settings'
import { useTabsStore } from '@/stores/tabs'

/**
 * Three-step first-run welcome. Shown once on install (the SW opens this page
 * via `chrome.tabs.create` on `onInstalled` reason 'install').
 *
 * Step 1 (index 0): Interactive local A/B audio demo — defaults OFF so users
 *                   hear the raw contrast first, then toggle ON to experience
 *                   convergence toward −14 LUFS with live meter bars.
 * Step 2 (index 1): Local-only privacy guarantee + starter mode selector
 *                   (Streaming Standard vs. Scheduled Night Mode).
 * Step 3 (index 2): Toolbar pin illustration, one-click reload for open audio
 *                   tabs, and global keyboard shortcuts.
 */
defineOptions({ name: 'Onboarding' })

const { t, locale } = useI18n()
const settings = useSettingsStore()
const tabsStore = useTabsStore()

const step = ref(0)
const steps = [0, 1, 2] as const

const railLabels = computed(() => [
  t('onboarding.rail1'),
  t('onboarding.rail2'),
  t('onboarding.rail3'),
])

const stepTitle = computed(() => {
  if (step.value === 0) return t('onboarding.step1Title')
  if (step.value === 1) return t('onboarding.step2Title')
  return t('onboarding.step3Title')
})

const stepBody = computed(() => {
  if (step.value === 0) return t('onboarding.step1Body')
  if (step.value === 1) return t('onboarding.step2Body')
  return t('onboarding.step3Body')
})

const nextLabel = computed(() => {
  if (step.value === 0) return t('onboarding.nextPrivacy')
  if (step.value === 1) return t('onboarding.nextStart')
  return t('onboarding.getStarted')
})

function next(): void {
  if (step.value < steps.length - 1) step.value++
  else finish()
}

function back(): void {
  if (step.value > 0) step.value--
}

function finish(): void {
  settings.locale = String(locale.value)
  if (typeof chrome !== 'undefined' && chrome.tabs?.getCurrent) {
    chrome.tabs.getCurrent((tab) => {
      if (tab?.id != null) void chrome.tabs.remove(tab.id)
    })
  }
}

function openOptions(): void {
  if (typeof chrome !== 'undefined' && chrome.runtime?.openOptionsPage) {
    void chrome.runtime.openOptionsPage()
  }
}

function onKeydown(e: KeyboardEvent): void {
  if (e.metaKey || e.ctrlKey || e.altKey) return
  if (e.key === 'ArrowRight' && step.value < steps.length - 1) step.value++
  else if (e.key === 'ArrowLeft' && step.value > 0) step.value--
}

function selectLocale(event: Event): void {
  const value = (event.target as HTMLSelectElement).value
  settings.setLocale(value)
  locale.value = settings.locale as SupportedLocale
}

// --- Step 0: Interactive A/B local audio demo + live AnalyserNode meter -------
type DemoClip = 'loud' | 'quiet' | null
const activeClip = ref<DemoClip>(null)
// Default OFF so new users hear the raw loudness gap before switching EqualLoud ON.
const demoBalanced = ref(false)

const BAR_COUNT = 14
const BASE_LOUD_OFF = [78, 94, 88, 96, 84, 92, 98, 86, 90, 95, 82, 91, 96, 88]
const BASE_QUIET_OFF = [14, 18, 12, 20, 15, 17, 11, 19, 14, 16, 12, 18, 15, 13]
const BASE_BALANCED = [42, 46, 44, 48, 45, 43, 47, 44, 46, 45, 42, 47, 44, 45]

const liveLoudBars = ref<number[]>(BASE_LOUD_OFF.map((v) => v * 0.72))
const liveQuietBars = ref<number[]>(BASE_QUIET_OFF.map((v) => v * 0.8))

const DEMO_URLS: Record<'loud' | 'quiet', string> = {
  loud: 'audio/demo-loud.ogg',
  quiet: 'audio/demo-quiet.ogg',
}

let demoCtx: AudioContext | null = null
let demoGain: GainNode | null = null
let demoAnalyser: AnalyserNode | null = null
let demoLimiter: DynamicsCompressorNode | null = null
let demoSource: AudioBufferSourceNode | null = null
let animFrameId: number | null = null
let playSeq = 0
const demoBuffers: Partial<Record<'loud' | 'quiet', AudioBuffer>> = {}

function resolveAssetUrl(relPath: string): string {
  if (typeof chrome !== 'undefined' && chrome.runtime?.getURL) {
    return chrome.runtime.getURL(relPath)
  }
  return `/${relPath}`
}

function demoTargetGain(clip: 'loud' | 'quiet', balanced: boolean): number {
  if (balanced) return clip === 'loud' ? 0.53 : 4.17
  return 0.95
}

function syncStaticMeters(): void {
  const balanced = demoBalanced.value
  const loudBase = balanced ? BASE_BALANCED : BASE_LOUD_OFF
  const quietBase = balanced ? BASE_BALANCED : BASE_QUIET_OFF
  liveLoudBars.value = loudBase.map((v) => (activeClip.value === 'loud' ? v : v * 0.78))
  liveQuietBars.value = quietBase.map((v) => (activeClip.value === 'quiet' ? v : v * 0.85))
}

function stopMeterLoop(): void {
  if (animFrameId !== null && typeof cancelAnimationFrame !== 'undefined') {
    cancelAnimationFrame(animFrameId)
    animFrameId = null
  }
  syncStaticMeters()
}

function startMeterLoop(): void {
  stopMeterLoop()
  if (typeof requestAnimationFrame === 'undefined') return
  const bins = demoAnalyser ? new Uint8Array(demoAnalyser.frequencyBinCount) : null

  const tick = () => {
    const clip = activeClip.value
    if (!clip) return
    const balanced = demoBalanced.value
    const nextBars: number[] = []
    if (demoAnalyser && bins) {
      demoAnalyser.getByteFrequencyData(bins)
      for (let i = 0; i < BAR_COUNT; i++) {
        const energy = (bins[i % bins.length] ?? 0) / 255
        if (balanced) {
          nextBars.push(Math.min(62, 28 + energy * 34))
        } else if (clip === 'loud') {
          nextBars.push(Math.min(98, 46 + energy * 52))
        } else {
          nextBars.push(Math.max(10, 10 + energy * 16))
        }
      }
    } else {
      const tNow = performance.now() / 120
      for (let i = 0; i < BAR_COUNT; i++) {
        const wave = (Math.sin(tNow + i * 0.7) + 1) * 0.5
        if (balanced) nextBars.push(36 + wave * 20)
        else if (clip === 'loud') nextBars.push(66 + wave * 30)
        else nextBars.push(10 + wave * 11)
      }
    }
    if (clip === 'loud') liveLoudBars.value = nextBars
    else liveQuietBars.value = nextBars
    animFrameId = requestAnimationFrame(tick)
  }
  animFrameId = requestAnimationFrame(tick)
}

function stopDemo(): void {
  playSeq++
  if (demoSource) {
    const src = demoSource
    demoSource = null
    src.onended = null
    try {
      src.stop()
      src.disconnect()
    } catch {
      /* already stopped */
    }
  }
  if (demoGain) {
    try {
      demoGain.disconnect()
    } catch {
      /* ignore */
    }
    demoGain = null
  }
  activeClip.value = null
  stopMeterLoop()
}

async function loadDemoBuffer(
  clip: 'loud' | 'quiet',
  ctx: AudioContext,
): Promise<AudioBuffer | null> {
  const cached = demoBuffers[clip]
  if (cached) return cached
  try {
    const res = await fetch(resolveAssetUrl(DEMO_URLS[clip]))
    if (!res.ok) return null
    const arrayBuf = await res.arrayBuffer()
    const decoded = await ctx.decodeAudioData(arrayBuf)
    demoBuffers[clip] = decoded
    return decoded
  } catch {
    return null
  }
}

async function playDemo(clip: 'loud' | 'quiet'): Promise<void> {
  if (activeClip.value === clip) {
    stopDemo()
    return
  }
  stopDemo()
  const seq = playSeq
  activeClip.value = clip

  if (typeof AudioContext === 'undefined') return
  if (!demoCtx || demoCtx.state === 'closed') {
    demoCtx = new AudioContext()
    demoLimiter = null
    demoAnalyser = null
  }
  void demoCtx.resume().catch(() => {})

  if (!demoLimiter || !demoAnalyser) {
    const analyser = demoCtx.createAnalyser()
    analyser.fftSize = 64
    const limiter = demoCtx.createDynamicsCompressor()
    limiter.threshold.value = -1.5
    limiter.knee.value = 0
    limiter.ratio.value = 20
    limiter.attack.value = 0.002
    limiter.release.value = 0.08
    analyser.connect(limiter)
    limiter.connect(demoCtx.destination)
    demoAnalyser = analyser
    demoLimiter = limiter
  }

  const buffer = await loadDemoBuffer(clip, demoCtx)
  if (!buffer || seq !== playSeq || demoCtx.state === 'closed') return

  const gain = demoCtx.createGain()
  const now = demoCtx.currentTime
  const target = demoTargetGain(clip, demoBalanced.value)
  gain.gain.setValueAtTime(0.0001, now)
  gain.gain.exponentialRampToValueAtTime(target, now + 0.04)
  gain.connect(demoAnalyser)
  demoGain = gain

  const src = demoCtx.createBufferSource()
  src.buffer = buffer
  src.connect(gain)
  src.onended = () => {
    if (demoSource === src) {
      demoSource = null
      activeClip.value = null
      stopMeterLoop()
    }
  }
  demoSource = src
  src.start(now)
  startMeterLoop()
}

function toggleDemoBalance(): void {
  demoBalanced.value = !demoBalanced.value
  if (activeClip.value && demoGain && demoCtx) {
    const target = demoTargetGain(activeClip.value, demoBalanced.value)
    demoGain.gain.setTargetAtTime(target, demoCtx.currentTime, 0.06)
  } else {
    syncStaticMeters()
  }
}

// --- Step 1: Starter mode selection (persisted via SW Night Schedule) --------
const starterMode = ref<'stream' | 'night'>('stream')

async function selectStarterMode(mode: 'stream' | 'night'): Promise<void> {
  starterMode.value = mode
  if (typeof chrome === 'undefined' || !chrome.runtime?.id) return
  try {
    await tabsStore.setNightSchedule({
      enabled: mode === 'night',
      startMinutes: 22 * 60,
      endMinutes: 7 * 60,
    })
  } catch {
    /* ignore in standalone preview */
  }
}

// --- Step 2: Reload open audio tabs -----------------------------------------
const reloadState = ref<'idle' | 'working' | 'done'>('idle')

async function reloadOpenAudioTabs(): Promise<void> {
  if (reloadState.value === 'working') return
  reloadState.value = 'working'
  try {
    if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
      const currentTab = await new Promise<chrome.tabs.Tab | undefined>((resolve) => {
        chrome.tabs.getCurrent((tab) => resolve(tab))
      })
      const allTabs = await chrome.tabs.query({})
      await Promise.all(
        allTabs
          .filter(
            (tab) => tab.id != null && tab.id !== currentTab?.id && /^https?:/i.test(tab.url ?? ''),
          )
          .map((tab) => chrome.tabs.reload(tab.id!, { bypassCache: false }).catch(() => {})),
      )
    }
    reloadState.value = 'done'
    setTimeout(() => {
      reloadState.value = 'idle'
    }, 2500)
  } catch {
    reloadState.value = 'idle'
  }
}

onMounted(() => {
  if (typeof chrome !== 'undefined' && chrome.runtime?.id) {
    tabsStore.startConnection()
    if (tabsStore.nightSchedule?.enabled) {
      starterMode.value = 'night'
    }
  }
})

onUnmounted(() => {
  stopDemo()
  if (typeof chrome !== 'undefined' && chrome.runtime?.id) {
    tabsStore.stopConnection()
  }
  if (demoCtx && demoCtx.state !== 'closed') {
    void demoCtx.close().catch(() => {})
  }
})
</script>

<template>
  <div class="onb" tabindex="-1" @keydown="onKeydown">
    <header class="onb-top">
      <div class="wordmark">
        <img src="/logo@128w.png" alt="" width="28" height="28" />
        <span>Equal<b>Loud</b></span>
      </div>

      <nav class="step-rail" :aria-label="t('onboarding.title')">
        <button
          v-for="s in steps"
          :key="s"
          type="button"
          class="rail-item"
          :class="{ active: step === s }"
          @click="step = s"
        >
          0{{ s + 1 }} · {{ railLabels[s] }}
        </button>
      </nav>

      <select
        class="lang"
        :value="locale"
        :aria-label="t('options.localeSection')"
        @change="selectLocale"
      >
        <option v-for="opt in LOCALE_OPTIONS" :key="opt.value" :value="opt.value">
          {{ opt.label }}
        </option>
      </select>
    </header>

    <main class="onb-body">
      <div class="hero">
        <img class="hero-icon" src="/logo@128w.png" alt="" width="64" height="64" />
        <h1 class="tag" :class="{ zh: ['zh_CN', 'ja', 'ko'].includes(locale) }">
          {{ t('onboarding.tagline') }}
        </h1>
        <p class="tag-sub">{{ t('onboarding.taglineSub') }}</p>
      </div>

      <section :key="step" class="panel">
        <div class="step-head">
          <h2 class="step-title">{{ stepTitle }}</h2>
          <p class="step-body">{{ stepBody }}</p>
        </div>

        <!-- Step 0: Interactive local A/B audio demo -->
        <div v-if="step === 0" class="demo-box">
          <div class="demo-head">
            <span class="demo-title">{{ t('onboarding.demoTitle') }}</span>
            <button
              type="button"
              class="demo-toggle"
              :class="{ on: demoBalanced }"
              :aria-pressed="demoBalanced"
              @click="toggleDemoBalance"
            >
              <span class="toggle-dot" aria-hidden="true"></span>
              <span>{{ demoBalanced ? t('onboarding.demoOn') : t('onboarding.demoOff') }}</span>
            </button>
          </div>

          <div class="demo-clips">
            <button
              type="button"
              class="demo-clip"
              :class="{ playing: activeClip === 'loud' }"
              :aria-pressed="activeClip === 'loud'"
              @click="playDemo('loud')"
            >
              <span class="demo-clip-label">
                <span class="demo-icon" aria-hidden="true">{{
                  activeClip === 'loud' ? '■' : '▶'
                }}</span>
                <span>{{ t('onboarding.demoLoud') }}</span>
              </span>
              <span class="meter-box" aria-hidden="true">
                <span class="target-horizon" :class="{ active: demoBalanced }">
                  <span class="target-tag">−14 LUFS</span>
                </span>
                <span
                  v-for="(barH, idx) in liveLoudBars"
                  :key="idx"
                  class="m-bar"
                  :class="{ hot: !demoBalanced }"
                  :style="{ height: `${barH}%` }"
                ></span>
              </span>
              <span class="clip-foot">
                <span class="clip-hint">{{
                  demoBalanced ? t('onboarding.demoLoudOnHint') : t('onboarding.demoLoudOffHint')
                }}</span>
                <span class="delta-pill" :class="{ cut: demoBalanced }">{{
                  demoBalanced ? '−5.5 dB' : t('onboarding.demoRawGain')
                }}</span>
              </span>
            </button>

            <button
              type="button"
              class="demo-clip"
              :class="{ playing: activeClip === 'quiet' }"
              :aria-pressed="activeClip === 'quiet'"
              @click="playDemo('quiet')"
            >
              <span class="demo-clip-label">
                <span class="demo-icon" aria-hidden="true">{{
                  activeClip === 'quiet' ? '■' : '▶'
                }}</span>
                <span>{{ t('onboarding.demoQuiet') }}</span>
              </span>
              <span class="meter-box" aria-hidden="true">
                <span class="target-horizon" :class="{ active: demoBalanced }">
                  <span class="target-tag">−14 LUFS</span>
                </span>
                <span
                  v-for="(barH, idx) in liveQuietBars"
                  :key="idx"
                  class="m-bar"
                  :class="{ cool: !demoBalanced }"
                  :style="{ height: `${barH}%` }"
                ></span>
              </span>
              <span class="clip-foot">
                <span class="clip-hint">{{
                  demoBalanced ? t('onboarding.demoQuietOnHint') : t('onboarding.demoQuietOffHint')
                }}</span>
                <span class="delta-pill" :class="{ boost: demoBalanced }">{{
                  demoBalanced ? '+12.4 dB' : t('onboarding.demoRawGain')
                }}</span>
              </span>
            </button>
          </div>
        </div>

        <!-- Step 1: Privacy Trust Cards + Starter Mode -->
        <div v-if="step === 1" class="privacy-wrap">
          <div class="trust-row">
            <div class="trust-item">
              <div class="trust-k">{{ t('onboarding.trust1Kicker') }}</div>
              <div class="trust-h">{{ t('onboarding.trust1Title') }}</div>
              <div class="trust-p">{{ t('onboarding.trust1Desc') }}</div>
            </div>
            <div class="trust-item">
              <div class="trust-k">{{ t('onboarding.trust2Kicker') }}</div>
              <div class="trust-h">{{ t('onboarding.trust2Title') }}</div>
              <div class="trust-p">{{ t('onboarding.trust2Desc') }}</div>
            </div>
            <div class="trust-item">
              <div class="trust-k">{{ t('onboarding.trust3Kicker') }}</div>
              <div class="trust-h">{{ t('onboarding.trust3Title') }}</div>
              <div class="trust-p">{{ t('onboarding.trust3Desc') }}</div>
            </div>
          </div>

          <div class="starter-block">
            <div class="starter-label">
              <span>{{ t('onboarding.starterLabel') }}</span>
              <a
                class="privacy"
                href="https://mzaxd.github.io/EqualLoud/privacy.html"
                target="_blank"
                rel="noopener noreferrer"
              >
                {{ t('onboarding.privacyLink') }} →
              </a>
            </div>
            <div class="mode-grid">
              <button
                type="button"
                class="mode-card"
                :class="{ selected: starterMode === 'stream' }"
                :aria-pressed="starterMode === 'stream'"
                @click="selectStarterMode('stream')"
              >
                <div class="mode-top">
                  <span class="mode-name">{{ t('onboarding.modeStreamTitle') }}</span>
                  <span class="mode-badge">{{ t('onboarding.modeStreamBadge') }}</span>
                </div>
                <div class="mode-desc">{{ t('onboarding.modeStreamDesc') }}</div>
              </button>
              <button
                type="button"
                class="mode-card"
                :class="{ selected: starterMode === 'night' }"
                :aria-pressed="starterMode === 'night'"
                @click="selectStarterMode('night')"
              >
                <div class="mode-top">
                  <span class="mode-name">{{ t('onboarding.modeNightTitle') }}</span>
                  <span class="mode-badge">{{ t('onboarding.modeNightBadge') }}</span>
                </div>
                <div class="mode-desc">{{ t('onboarding.modeNightDesc') }}</div>
              </button>
            </div>
          </div>
        </div>

        <!-- Step 2: Pin Diagram + Reload Audio Tabs + Shortcuts -->
        <div v-if="step === 2" class="start-wrap">
          <div class="pin-diagram">
            <div class="pin-copy">
              <div class="pin-title">{{ t('onboarding.pinTitle') }}</div>
              <div class="pin-desc">{{ t('onboarding.pinDesc') }}</div>
            </div>
            <div class="pin-visual" aria-hidden="true">
              <div class="chrome-bar-mock">
                <span class="chrome-url">youtube.com/watch</span>
                <span class="chrome-puzzle">
                  <svg
                    viewBox="0 0 24 24"
                    width="15"
                    height="15"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  >
                    <path
                      d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568c.47.47.706 1.087.706 1.704s-.235 1.233-.706 1.704l-1.611 1.611a.98.98 0 0 1-.837.276c-.47-.07-.802-.48-.968-.925a2.501 2.501 0 1 0-3.214 3.214c.446.166.855.497.925.968a.979.979 0 0 1-.276.837l-1.61 1.61a2.404 2.404 0 0 1-1.705.707 2.402 2.402 0 0 1-1.704-.706l-1.568-1.568a1.026 1.026 0 0 0-.877-.29c-.493.074-.84.504-1.02.968a2.5 2.5 0 1 1-3.237-3.237c.464-.18.894-.527.967-1.02a1.026 1.026 0 0 0-.289-.877l-1.568-1.568A2.402 2.402 0 0 1 1.998 12c0-.617.236-1.234.706-1.704L4.23 8.77c.24-.24.581-.353.917-.303.515.077.877.528 1.073 1.01a2.5 2.5 0 1 0 3.259-3.259c-.482-.196-.933-.558-1.01-1.073-.05-.336.062-.676.303-.917l1.525-1.525A2.402 2.402 0 0 1 12 1.998c.617 0 1.234.236 1.704.706l1.568 1.568c.23.23.556.338.877.29.493-.074.84-.504 1.02-.968a2.5 2.5 0 1 1 3.237 3.237c-.464.18-.894.527-.967 1.02Z"
                    />
                  </svg>
                </span>
                <img src="/logo@128w.png" width="18" height="18" alt="" />
              </div>
              <div class="pin-popover">
                <img src="/logo@128w.png" width="16" height="16" alt="" />
                <span>EqualLoud</span>
                <span class="pin-glyph">
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor">
                    <path d="M16 3H8v2h1v5l-2 2v2h4v7l1 1 1-1v-7h4v-2l-2-2V5h1V3z" />
                  </svg>
                </span>
              </div>
            </div>
          </div>

          <div class="actions-row">
            <div>
              <div class="reload-title">{{ t('onboarding.reloadTitle') }}</div>
              <div class="reload-desc">{{ t('onboarding.reloadDesc') }}</div>
            </div>
            <button
              type="button"
              class="reload-btn"
              :class="{ done: reloadState === 'done' }"
              :disabled="reloadState === 'working'"
              @click="reloadOpenAudioTabs"
            >
              {{ reloadState === 'done' ? t('onboarding.reloadDone') : t('onboarding.reloadBtn') }}
            </button>
          </div>

          <div class="keys-grid">
            <div class="key-card">
              <div class="key-cap">Alt + Shift + E</div>
              <div class="key-desc">{{ t('onboarding.key1Desc') }}</div>
            </div>
            <div class="key-card">
              <div class="key-cap">Alt + Shift + B</div>
              <div class="key-desc">{{ t('onboarding.key2Desc') }}</div>
            </div>
            <div class="key-card">
              <div class="key-cap">Alt + Shift + N</div>
              <div class="key-desc">{{ t('onboarding.key3Desc') }}</div>
            </div>
          </div>
        </div>
      </section>
    </main>

    <footer class="onb-foot">
      <div class="dots">
        <button
          v-for="s in steps"
          :key="s"
          type="button"
          class="dot"
          :class="{ on: s === step }"
          :aria-label="t('onboarding.goToStep', { n: s + 1 })"
          :aria-current="s === step ? 'step' : undefined"
          @click="step = s"
        ></button>
      </div>
      <div class="foot-actions">
        <button v-if="step > 0" class="btn ghost" type="button" @click="back">
          {{ t('onboarding.back') }}
        </button>
        <button
          v-if="step === steps.length - 1"
          class="btn ghost"
          type="button"
          @click="openOptions"
        >
          {{ t('onboarding.openOptions') }}
        </button>
        <button class="btn primary" type="button" @click="next">
          {{ nextLabel }}
        </button>
      </div>
    </footer>
  </div>
</template>

<style scoped>
.onb {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  background:
    radial-gradient(ellipse 80% 55% at 50% 0%, oklch(83% 0.118 76 / 0.08), transparent 65%),
    linear-gradient(180deg, oklch(21% 0.015 52), var(--bg-deep));
  color: var(--fg);
}

.onb:focus {
  outline: none;
}

.onb-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 20px 36px;
  border-bottom: 1px solid oklch(100% 0 0 / 0.05);
}

.wordmark {
  display: flex;
  align-items: center;
  gap: 10px;
  font-family: var(--font-serif);
  font-size: 22px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.wordmark img {
  border-radius: 6px;
}

.wordmark b {
  color: var(--honey);
  font-weight: 600;
  font-style: italic;
}

.step-rail {
  display: flex;
  align-items: center;
  gap: 8px;
}

.rail-item {
  padding: 6px 11px;
  border: 1px solid transparent;
  background: none;
  color: var(--faint);
  font: 500 11.5px / 1 var(--font-mono);
  cursor: pointer;
  transition:
    color 0.16s,
    border-color 0.16s,
    background-color 0.16s;
}

.rail-item.active {
  color: var(--honey);
  border-color: oklch(83% 0.118 76 / 0.35);
  background: var(--honey-soft);
}

.rail-item:hover:not(.active) {
  color: var(--muted);
}

.lang {
  font: 500 12px / 1 var(--font-mono);
  color: var(--muted);
  background: var(--surface);
  border: 1px solid var(--hair);
  padding: 7px 12px;
  border-radius: 0;
  cursor: pointer;
  transition:
    color 0.18s,
    border-color 0.18s;
}

.lang:hover {
  color: var(--fg);
  border-color: var(--honey-2);
}

.lang option {
  background: var(--surface);
  color: var(--fg);
}

.onb-body {
  flex: 1;
  width: 100%;
  max-width: 780px;
  margin: 0 auto;
  padding: 28px 28px 34px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 22px;
}

.hero {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 10px;
}

.hero-icon {
  filter: drop-shadow(0 12px 28px oklch(0% 0 0 / 0.5));
}

.tag {
  font-family: var(--font-serif);
  font-size: 32px;
  font-weight: 600;
  line-height: 1.2;
  letter-spacing: -0.02em;
}

.tag.zh {
  font-family: var(--font-ui);
  font-size: 29px;
  font-weight: 700;
}

.tag-sub {
  font-size: 15px;
  line-height: 1.55;
  color: var(--muted);
  max-width: 700px;
}

.panel {
  width: 100%;
  border: 1px solid var(--hair);
  background: linear-gradient(180deg, oklch(24% 0.014 52 / 0.94), oklch(19% 0.014 52 / 0.96));
  padding: 22px 24px;
  box-shadow: 0 24px 60px oklch(0% 0 0 / 0.45);
  animation: step-in 0.24s ease-out;
}

.step-head {
  margin-bottom: 16px;
}

.step-title {
  font-family: var(--font-serif);
  font-size: 18px;
  font-weight: 600;
  color: var(--honey);
  margin-bottom: 4px;
}

.step-body {
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--muted);
}

/* Step 0: A/B Demo */
.demo-box {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.demo-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--hair);
}

.demo-title {
  font-size: 12.5px;
  color: var(--muted);
}

.demo-toggle {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  font: 600 11.5px / 1 var(--font-mono);
  padding: 8px 13px;
  border: 1px solid var(--hair);
  background: var(--surface-2);
  color: var(--muted);
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  transition: all 0.18s;
}

.toggle-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--faint);
}

.demo-toggle.on {
  color: var(--honey);
  border-color: var(--honey);
  background: var(--honey-soft);
  box-shadow: 0 0 16px oklch(83% 0.118 76 / 0.18);
}

.demo-toggle.on .toggle-dot {
  background: var(--honey);
  box-shadow: 0 0 8px var(--honey);
}

.demo-clips {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
}

.demo-clip {
  display: flex;
  flex-direction: column;
  gap: 11px;
  padding: 15px 16px;
  border: 1px solid var(--hair);
  background: oklch(17% 0.014 52 / 0.85);
  color: var(--fg);
  font: 500 13px / 1.2 var(--font-ui);
  cursor: pointer;
  text-align: left;
  transition:
    border-color 0.16s,
    background-color 0.16s;
}

.demo-clip:hover {
  border-color: var(--honey-2);
}

.demo-clip.playing {
  border-color: var(--honey);
  background: oklch(24% 0.02 56 / 0.9);
}

.demo-clip-label {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
}

.demo-icon {
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  border: 1px solid oklch(83% 0.118 76 / 0.4);
  font-size: 9px;
  color: var(--honey);
  line-height: 1;
  flex-shrink: 0;
}

.meter-box {
  position: relative;
  height: 40px;
  background: oklch(100% 0 0 / 0.03);
  border: 1px solid oklch(100% 0 0 / 0.06);
  padding: 7px 9px;
  display: flex;
  align-items: flex-end;
  gap: 5px;
}

.target-horizon {
  position: absolute;
  left: 0;
  right: 0;
  top: 44%;
  height: 2px;
  background: var(--honey);
  opacity: 0.25;
  transition: opacity 0.2s;
}

.target-horizon.active {
  opacity: 0.9;
  box-shadow: 0 0 10px var(--honey);
}

.target-tag {
  position: absolute;
  right: 6px;
  top: -14px;
  font-family: var(--font-mono);
  font-size: 9px;
  color: var(--honey);
  opacity: 0;
  transition: opacity 0.2s;
}

.target-horizon.active .target-tag {
  opacity: 1;
}

.m-bar {
  flex: 1;
  background: var(--honey);
  transition:
    height 0.08s ease-out,
    background-color 0.2s;
}

.m-bar.hot {
  background: oklch(68% 0.16 32);
}

.m-bar.cool {
  background: var(--cut);
}

.clip-foot {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  font-size: 11px;
}

.clip-hint {
  color: var(--muted);
}

.delta-pill {
  font-family: var(--font-mono);
  padding: 2px 7px;
  border: 1px solid var(--hair);
  color: var(--muted);
  white-space: nowrap;
}

.delta-pill.cut {
  color: var(--cut);
  border-color: oklch(72% 0.055 245 / 0.4);
}

.delta-pill.boost {
  color: var(--honey);
  border-color: oklch(83% 0.118 76 / 0.45);
}

/* Step 1: Privacy + Starter Mode */
.trust-row {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 12px;
}

.trust-item {
  border: 1px solid var(--hair);
  background: oklch(17% 0.014 52 / 0.8);
  padding: 13px 14px;
}

.trust-k {
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--honey);
  letter-spacing: 0.06em;
}

.trust-h {
  font-size: 13.5px;
  font-weight: 600;
  margin: 4px 0;
}

.trust-p {
  font-size: 12px;
  color: var(--muted);
  line-height: 1.45;
}

.starter-block {
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--hair);
}

.starter-label {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  font-size: 12.5px;
  color: var(--muted);
  margin-bottom: 10px;
}

.privacy {
  font-size: 12px;
  color: var(--honey-2);
  text-decoration: none;
  white-space: nowrap;
}

.privacy:hover {
  color: var(--honey);
  text-decoration: underline;
}

.mode-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.mode-card {
  border: 1px solid var(--hair);
  background: oklch(17% 0.014 52 / 0.8);
  padding: 13px 15px;
  text-align: left;
  color: var(--fg);
  cursor: pointer;
  transition: all 0.16s;
}

.mode-card:hover {
  border-color: var(--honey-2);
}

.mode-card.selected {
  border-color: var(--honey);
  background: var(--honey-soft);
}

.mode-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
}

.mode-name {
  font-size: 13.5px;
  font-weight: 600;
}

.mode-badge {
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--honey);
}

.mode-desc {
  font-size: 12px;
  color: var(--muted);
  line-height: 1.45;
}

/* Step 2: Pin + Reload + Shortcuts */
.pin-diagram {
  border: 1px solid var(--hair);
  background: oklch(16% 0.014 52 / 0.88);
  padding: 14px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.pin-title {
  font-size: 14.5px;
  font-weight: 600;
  margin-bottom: 3px;
}

.pin-desc {
  font-size: 12.5px;
  color: var(--muted);
}

.pin-visual {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
  flex-shrink: 0;
}

.chrome-bar-mock {
  display: flex;
  align-items: center;
  gap: 10px;
  background: #2b2d31;
  padding: 7px 12px;
  border-radius: 999px;
  border: 1px solid oklch(100% 0 0 / 0.08);
}

.chrome-bar-mock img {
  border-radius: 4px;
}

.chrome-url {
  font-family: var(--font-mono);
  font-size: 11px;
  color: #9aa0a6;
  padding-right: 10px;
  border-right: 1px solid #3c4043;
}

.chrome-puzzle {
  display: inline-flex;
  color: #e8eaed;
}

.pin-popover {
  display: flex;
  align-items: center;
  gap: 9px;
  background: #1f1914;
  border: 1px solid oklch(83% 0.118 76 / 0.45);
  padding: 5px 10px;
  font-size: 12px;
}

.pin-popover img {
  border-radius: 3px;
}

.pin-glyph {
  display: inline-flex;
  color: var(--honey);
}

.actions-row {
  margin-top: 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 13px 16px;
  border: 1px solid oklch(83% 0.118 76 / 0.3);
  background: oklch(83% 0.118 76 / 0.07);
}

.reload-title {
  font-size: 13.5px;
  font-weight: 600;
}

.reload-desc {
  font-size: 12px;
  color: var(--muted);
  margin-top: 2px;
}

.reload-btn {
  padding: 9px 15px;
  border: 1px solid var(--honey);
  background: var(--honey);
  color: oklch(16% 0.02 50);
  font: 600 12.5px / 1 var(--font-ui);
  cursor: pointer;
  white-space: nowrap;
}

.reload-btn:hover {
  background: var(--honey-2);
}

.reload-btn.done {
  background: var(--ok);
  border-color: var(--ok);
  color: oklch(15% 0.03 150);
}

.keys-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 10px;
  margin-top: 14px;
}

.key-card {
  border: 1px solid var(--hair);
  background: oklch(17% 0.014 52 / 0.8);
  padding: 11px 12px;
}

.key-cap {
  display: inline-block;
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 700;
  color: var(--honey);
  border: 1px solid oklch(83% 0.118 76 / 0.35);
  background: oklch(83% 0.118 76 / 0.08);
  padding: 3px 7px;
  margin-bottom: 5px;
}

.key-desc {
  font-size: 12px;
  color: var(--muted);
}

@keyframes step-in {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.onb-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 18px 36px;
  border-top: 1px solid var(--hair);
}

.dots {
  display: flex;
  gap: 8px;
  align-items: center;
}

.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--hair);
  cursor: pointer;
  appearance: none;
  border: none;
  padding: 0;
  transition:
    background-color 0.2s,
    width 0.2s;
}

.dot.on {
  background: var(--honey);
  width: 22px;
  border-radius: 4px;
}

.foot-actions {
  display: flex;
  gap: 10px;
}

.btn {
  font: 500 13.5px / 1 var(--font-ui);
  padding: 11px 20px;
  border-radius: 0;
  cursor: pointer;
  transition:
    color 0.18s,
    background-color 0.18s,
    border-color 0.18s;
}

.btn.primary {
  background: var(--honey);
  color: oklch(16% 0.02 50);
  border: 1px solid var(--honey);
  font-weight: 600;
}

.btn.primary:hover {
  background: var(--honey-2);
  border-color: var(--honey-2);
}

.btn.ghost {
  background: none;
  color: var(--muted);
  border: 1px solid var(--hair);
}

.btn.ghost:hover {
  color: var(--fg);
  border-color: var(--honey-2);
}

@media (max-width: 700px) {
  .step-rail {
    display: none;
  }
  .demo-clips,
  .trust-row,
  .mode-grid,
  .keys-grid {
    grid-template-columns: 1fr;
  }
  .pin-diagram,
  .actions-row {
    flex-direction: column;
    align-items: flex-start;
  }
}

@media (prefers-reduced-motion: reduce) {
  .panel {
    animation: none;
  }
  .dot,
  .m-bar {
    transition: none;
  }
}
</style>
