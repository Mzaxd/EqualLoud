<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'

import { useSettingsStore } from '@/stores/settings'

/**
 * Three-step first-run welcome. Shown once on install (the SW opens this page
 * via `chrome.tabs.create` on `onInstalled` reason 'install').
 *
 * Step 1: what EqualLoud does.
 * Step 2: the `<all_urls>` permission — front-and-centre, because it's the one
 *         a privacy-conscious user will want explained before they trust it.
 * Step 3: it's already on; how to use it.
 *
 * Reuses the暖夜灯 tokens so the welcome feels like the popup, not a generic
 * Chrome page. Locale toggle in the corner so a non-English user can flip
 * before reading step 2 (the important one).
 */
defineOptions({ name: 'Onboarding' })

const { t, locale } = useI18n()
const settings = useSettingsStore()

const step = ref(0)
const steps = [0, 1, 2] as const

function next(): void {
  if (step.value < steps.length - 1) step.value++
  else finish()
}

function back(): void {
  if (step.value > 0) step.value--
}

function finish(): void {
  // Mark the locale choice, then close the tab. The "update notice" is
  // first-install-exempt, so no bookkeeping needed here.
  settings.locale = String(locale.value)
  // chrome.tabs may be undefined in non-extension contexts (dev preview);
  // guard so the component can be mounted standalone for styling work.
  if (typeof chrome !== 'undefined' && chrome.tabs) {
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

function toggleLocale(): void {
  // Pin the user's manual choice so the extension stops following system lang.
  settings.setLocale(locale.value === 'zh_CN' ? 'en' : 'zh_CN')
  locale.value = settings.locale
}

// Reactive: the label names the locale you'll switch TO, so it must flip with
// every toggle (a plain primitive captured at setup time froze on the initial
// language and showed the wrong label after the first switch).
const langLabel = computed(() => (locale.value === 'zh_CN' ? 'EN' : '中'))

// --- interactive A/B audio demo (100% local real audio clips) ----------------
type DemoClip = 'loud' | 'quiet' | null
const activeClip = ref<DemoClip>(null)
const demoBalanced = ref(true)

const DEMO_URLS: Record<'loud' | 'quiet', string> = {
  loud: 'audio/demo-loud.ogg',
  quiet: 'audio/demo-quiet.ogg',
}

let demoCtx: AudioContext | null = null
let demoGain: GainNode | null = null
let demoLimiter: DynamicsCompressorNode | null = null
let demoSource: AudioBufferSourceNode | null = null
let playSeq = 0
const demoBuffers: Partial<Record<'loud' | 'quiet', AudioBuffer>> = {}

function resolveAssetUrl(relPath: string): string {
  if (typeof chrome !== 'undefined' && chrome.runtime?.getURL) {
    return chrome.runtime.getURL(relPath)
  }
  return `/${relPath}`
}

function demoTargetGain(clip: 'loud' | 'quiet', balanced: boolean): number {
  // demo-loud.ogg is mastered at ~-8.5 LUFS; demo-quiet.ogg at ~-26.4 LUFS.
  // When balanced toward -14 LUFS: attenuate loud by -5.5 dB (~0.53),
  // boost quiet by +12.4 dB (~4.17, peak-protected by demoLimiter).
  if (balanced) return clip === 'loud' ? 0.53 : 4.17
  return 0.95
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
  }
  void demoCtx.resume().catch(() => {})

  if (!demoLimiter) {
    const limiter = demoCtx.createDynamicsCompressor()
    limiter.threshold.value = -1.5
    limiter.knee.value = 0
    limiter.ratio.value = 20
    limiter.attack.value = 0.002
    limiter.release.value = 0.08
    limiter.connect(demoCtx.destination)
    demoLimiter = limiter
  }

  const buffer = await loadDemoBuffer(clip, demoCtx)
  if (!buffer || seq !== playSeq || demoCtx.state === 'closed') return

  const gain = demoCtx.createGain()
  const now = demoCtx.currentTime
  const target = demoTargetGain(clip, demoBalanced.value)
  gain.gain.setValueAtTime(0.0001, now)
  gain.gain.exponentialRampToValueAtTime(target, now + 0.04)
  gain.connect(demoLimiter)
  demoGain = gain

  const src = demoCtx.createBufferSource()
  src.buffer = buffer
  src.connect(gain)
  src.onended = () => {
    if (demoSource === src) {
      demoSource = null
      activeClip.value = null
    }
  }
  demoSource = src
  src.start(now)
}

function toggleDemoBalance(): void {
  demoBalanced.value = !demoBalanced.value
  if (activeClip.value && demoGain && demoCtx) {
    const target = demoTargetGain(activeClip.value, demoBalanced.value)
    demoGain.gain.setTargetAtTime(target, demoCtx.currentTime, 0.06)
  }
}

onUnmounted(() => {
  stopDemo()
  if (demoCtx && demoCtx.state !== 'closed') {
    void demoCtx.close().catch(() => {})
  }
})
</script>

<template>
  <div class="onb" tabindex="-1" @keydown="onKeydown">
    <header class="onb-top">
      <span class="wordmark">Equal<b>Loud</b></span>
      <button class="lang" type="button" @click="toggleLocale">{{ langLabel }}</button>
    </header>

    <main class="onb-body">
      <div class="hero">
        <img src="/logo@128w.png" alt="" width="72" height="72" />
        <h1 class="tag">{{ t('onboarding.tagline') }}</h1>
      </div>

      <section :key="step" class="step">
        <h2 class="step-title">
          {{
            step === 0
              ? t('onboarding.step1Title')
              : step === 1
                ? t('onboarding.step2Title')
                : t('onboarding.step3Title')
          }}
        </h2>
        <p class="step-body">
          {{
            step === 0
              ? t('onboarding.step1Body')
              : step === 1
                ? t('onboarding.step2Body')
                : t('onboarding.step3Body')
          }}
        </p>
        <a
          v-if="step === 1"
          class="privacy"
          href="https://mzaxd.github.io/EqualLoud/privacy.html"
          target="_blank"
          rel="noopener noreferrer"
        >
          {{ t('onboarding.privacyLink') }} →
        </a>

        <!-- Step 0: interactive local A/B audio demo so new users immediately
             hear the loudness levelling effect before closing onboarding. -->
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
              {{ demoBalanced ? t('onboarding.demoOn') : t('onboarding.demoOff') }}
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
              <span class="demo-bar">
                <span
                  class="demo-fill loud"
                  :style="{ width: demoBalanced ? '58%' : '96%' }"
                ></span>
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
              <span class="demo-bar">
                <span
                  class="demo-fill quiet"
                  :style="{ width: demoBalanced ? '58%' : '18%' }"
                ></span>
              </span>
            </button>
          </div>
        </div>

        <ul v-if="step === 2" class="tips-box">
          <li>{{ t('onboarding.step3TipPin') }}</li>
          <li>{{ t('onboarding.step3TipReload') }}</li>
          <li>{{ t('onboarding.step3TipKeys') }}</li>
        </ul>
      </section>

      <div class="dots">
        <!-- Real buttons: the dots are clickable steps, so keyboard users get
             them too (the old bare <span>s were invisible to keyboard/talkback). -->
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
    </main>

    <footer class="onb-foot">
      <button v-if="step > 0" class="btn ghost" type="button" @click="back">
        {{ t('onboarding.back') }}
      </button>
      <button v-if="step === steps.length - 1" class="btn ghost" type="button" @click="openOptions">
        {{ t('onboarding.openOptions') }}
      </button>
      <button class="btn primary" type="button" @click="next">
        {{ step === steps.length - 1 ? t('onboarding.getStarted') : t('onboarding.next') }}
      </button>
    </footer>
  </div>
</template>

<style scoped>
.onb {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  background: linear-gradient(180deg, oklch(23% 0.015 52), var(--bg));
  color: var(--fg);
}

.onb:focus {
  outline: none;
}

.onb-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 22px 28px;
}

.wordmark {
  font-family: var(--font-serif);
  font-size: 22px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.wordmark b {
  color: var(--honey);
  font-weight: 600;
  font-style: italic;
}

.lang {
  font: 500 12px / 1 var(--font-ui);
  color: var(--muted);
  background: none;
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

.onb-body {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 40px 28px;
  text-align: center;
  max-width: 520px;
  margin: 0 auto;
}

.hero {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 18px;
  margin-bottom: 40px;
}

.hero img {
  border-radius: 16px;
}

.tag {
  font-family: var(--font-serif);
  font-size: 28px;
  font-weight: 500;
  line-height: 1.25;
  letter-spacing: -0.015em;
}

.step {
  min-height: 140px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
}

.step-title {
  font-family: var(--font-serif);
  font-size: 19px;
  font-weight: 600;
  color: var(--honey);
}

.step-body {
  font-size: 15px;
  line-height: 1.6;
  color: var(--muted);
  max-width: 440px;
}

.privacy {
  font-size: 13px;
  color: var(--honey-2);
  text-decoration: none;
  transition: color 0.15s;
}

.privacy:hover {
  color: var(--honey);
}

.demo-box {
  width: 100%;
  max-width: 420px;
  margin-top: 8px;
  padding: 14px 16px;
  border: 1px solid var(--hair);
  background: var(--surface);
  display: flex;
  flex-direction: column;
  gap: 10px;
  text-align: left;
}

.demo-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.demo-title {
  font-size: 12px;
  color: var(--muted);
}

.demo-toggle {
  font: 600 11px / 1 var(--font-mono);
  padding: 6px 10px;
  border: 1px solid var(--hair);
  background: none;
  color: var(--muted);
  cursor: pointer;
}

.demo-toggle.on {
  color: var(--honey);
  border-color: var(--honey);
  background: var(--honey-soft);
}

.demo-clips {
  display: flex;
  gap: 8px;
}

.demo-clip {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--hair);
  background: var(--surface-2);
  color: var(--fg);
  font: 500 12px / 1.2 var(--font-ui);
  cursor: pointer;
  text-align: left;
  transition: border-color 0.15s;
}

.demo-clip:hover,
.demo-clip.playing {
  border-color: var(--honey);
}

.demo-clip-label {
  display: flex;
  align-items: center;
  gap: 6px;
}

.demo-icon {
  font-size: 9px;
  color: var(--honey);
  line-height: 1;
}

.tips-box {
  width: 100%;
  max-width: 440px;
  margin-top: 8px;
  padding: 14px 18px 14px 30px;
  border: 1px solid var(--hair);
  background: var(--surface);
  display: flex;
  flex-direction: column;
  gap: 8px;
  text-align: left;
  font-size: 13px;
  line-height: 1.5;
  color: var(--muted);
}

.tips-box li::marker {
  color: var(--honey);
}

.demo-bar {
  width: 100%;
  height: 4px;
  background: oklch(26% 0.012 52);
  overflow: hidden;
}

.demo-fill {
  display: block;
  height: 100%;
  transition: width 0.25s ease;
}

.demo-fill.loud {
  background: oklch(68% 0.16 35);
}

.demo-fill.quiet {
  background: var(--honey);
}

/* Step enter animation — a gentle fade so the three screens flow rather than
 * snap. Respects prefers-reduced-motion (handled globally in tokens). */
.step {
  animation: step-in 0.28s ease-out;
}

@keyframes step-in {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.dots {
  display: flex;
  gap: 8px;
  margin-top: 32px;
}

.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--hair);
  cursor: pointer;
  /* Button reset — the visual stays a plain dot. */
  appearance: none;
  border: none;
  padding: 0;
  transition:
    background 0.2s,
    transform 0.2s;
}

.dot.on {
  background: var(--honey);
  transform: scale(1.25);
}

.onb-foot {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  padding: 22px 28px;
  border-top: 1px solid var(--hair);
}

.btn {
  font: 500 14px / 1 var(--font-ui);
  padding: 12px 22px;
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

@media (prefers-reduced-motion: reduce) {
  .step {
    animation: none;
  }
  .dot {
    transition: none;
  }
}
</style>
