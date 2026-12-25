# Changelog

All notable changes to **EqualLoud** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.1.1] — 2026-12-25

### Fixed
- Prevent a replaced Bilibili video from playing a second audio stream after a page update or a quality switch (#7).
- Hold the established gain during sustained quiet breaks on Bilibili Live so background audio stays quiet when the host steps away.
- Keep per-tab gain locks through extension worker restarts and apply the locked gain when a player is replaced.
- Smoothly restore 0 dB gain when balancing is turned off, a tab is bypassed, or a site is excluded, even after a large volume cut.

## [3.1.0] — 2026-12-23

### Added
- **Per-tab Gain Lock (Issue #7)** — Pin any playing tab's current gain directly in the popup (`TabList`), freezing adaptive tracking and keeping the locked gain across live-stream quality switches or audio refreshes while leaving other tabs unaffected.
- **Mono Mixdown & L/R Channel Balance** — New Pro-panel and Options controls to collapse stereo/multi-channel audio to centered mono and adjust left/right balance (`−1` to `+1`).
- **Per-site Target LUFS Overrides** — Configure custom target LUFS per domain in Site Rules, overriding the global target (while Night Mode still takes precedence when active).
- **DRM / CORS Fallback Badges** — Surface explicit `DRM` and `CORS` status badges in `TabList` when a stream degrades to attenuation-only `element.volume` fallback instead of spinning on "Analyzing…".
- **Full 6-language i18n bundles** — Complete translations across `en`, `zh_CN`, `ja`, `ko`, `de`, and `es`.

### Fixed
- **Same-URL audio refresh soft-reset** — Live-stream quality switches / ABR reloads that reset `blockCount` on the same URL now preserve `programLufs` and hold gain smoothly instead of cold-starting and boosting quiet BGM.

## [3.0.0] — 2026-12-10

### Added
- **Redesigned 3-step interactive onboarding** with live A/B loudness demo, privacy commitment, and starter mode selection.
- **Night Mode schedule automation** (`chrome.alarms` + manual override tracking) for automatic quiet-hours switching and morning restore.
- **Cross-origin CORS upgrade** (`cors-upgrade.ts`) with no-preflight probing and seamless fallback, plus Bilibili seamless source-swap ghost-audio fix.
- **6-language i18n parity** (`en`, `zh_CN`, `ja`, `ko`, `de`, `es`) and dual ZIP + CRX3 release packaging.

## [2.3.0] — 2026-11-08

### Added
- **AdaptiveLoudnessController & 4× True-Peak Lookahead Limiter** AudioWorklet, gated by a 12-category perceptual benchmark (`eval/`).
- **Night Mode overlay** (`Alt+Shift+N`), **per-site blacklist/whitelist rules**, `all_frames` + Shadow DOM media tracking, and global keyboard shortcuts (`Alt+Shift+E`, `Alt+Shift+B`).

## [2.2.0] — 2026-10-16

### Added
- **Adjustable boost/cut caps (Pro panel).** New "max boost" (0…+24 dB) and
  "max cut" (0…−60 dB) sliders inside the existing Pro panel (and on the
  options page) bound how far the balancer may push quiet content up or pull
  loud content down toward the target (#6). Caps are global — set once, they
  apply to every preset. Defaults keep full convergence with the +24 dB
  ceiling, so upgrading changes nothing audibly; changes force an immediate
  rebalance.
- **Normalisation strength.** A Pro-panel slider (10–100%) sets how much of
  each needed correction is applied — 100% keeps full equalisation; lower
  values soften every adjustment proportionally (content approaches, but
  never fully reaches, the target). The boost/cut caps still bound the
  softened corrections.
- **Reaction speed tiers.** Fast / Normal / Slow (Pro panel) rescale how
  quickly applied gains follow the measurements — the smoothing time
  constants, the upward slew rate, and the balance-decision cadence. Normal
  is the factory-tuned feel; switching re-times every attached tab
  immediately.
- **True-Peak ceiling exposed.** The output-protection ceiling (−1 dBTP per
  EBU R128 by default, −10…0 adjustable) is now a slider in the Pro panel /
  options page — previously hardcoded and hidden. The Pro panel's clipping
  indicator follows the configured ceiling instead of a fixed −1, and the
  slider's info tip explains what raising vs. lowering it does audibly.
- **User-defined presets (popup-first).** Presets are now user-owned named
  loudness scenarios (storage schema v3): the popup row gains a per-preset
  gear (rename + note + two-step delete, auto-saved) and a trailing "＋" that
  creates a new preset from the current target and activates it. Every block
  shows a top-left "?" bubble with the preset's note — the user's text wins,
  factory presets fall back to their standards citation. The applied
  preset stays highlighted and owns the main slider — dragging the target
  writes back into the active preset and the row follows live. Factory
  presets are Streaming (−14) and Broadcast (−23); the Podcast preset was
  dropped, and "restore factory presets" (options page) re-adds missing
  factory entries without touching user edits. Upgraders land on the preset
  their current target matches, or a neutral "custom" state.

### Fixed
- **Build guard for Chrome i18n key names.** The `_locales` flattener now
  fails the build when a vue-i18n key contains characters Chrome's i18n
  rejects (anything outside letters/digits/underscore). A hyphenated key
  (`pro.response-fast`) during development produced a dist that Chrome
  silently refused to load — extension dead on install while every unit test
  stayed green; the guard plus a pinned spec makes that failure class
  impossible to ship.

## [2.1.0] — 2026-08-30

### Added
- **Target range enforced end-to-end.** The [−36, −6] LUFS bounds are now a
  shared config constant, checked in every layer: the popup knob axis, the
  Options slider, a service-worker clamp on `SET_TARGET_LUFS` messages, and a
  v1→v2 storage migration that clamps any stored target into range and drops
  corrupt non-numeric values instead of passing them through.

### Changed
- **Target-LUFS slider narrowed to [−36, −6].** The old [−60, 0] axis allowed
  nonsense targets: −60 demands a ~+54 dB boost the protection limiter would
  clamp into pumping mush, and 0 LUFS forces maximum compression. The popup
  meter and knob are retargeted to the practical axis; existing stored
  targets migrate automatically.

### Fixed
- **Mono loudness over-read (2.0.1 regression).** The worklet node's `explicit`
  stereo wiring up-mixed single-channel media to identical L/R before
  measurement, so the mono energy guard never fired and mono LUFS read ~+3 dB
  high — quiet mono podcasts/clips were under-boosted. The node now uses
  `clamped-max`: mono stays natively 1-channel while >2-channel (5.1) input is
  still down-mixed to stereo by Chrome with the speakers table.
- **Volume-fallback elements can re-attach.** Disposing a CORS-tainted or
  takeover-failed handle left the element marked as claimed, so an SPA
  re-inserting the same node never re-attached and stayed unmanaged for the
  rest of the document. Dispose now un-claims on every teardown path.

## [2.0.1] — 2026-08-27

### Added
- **Eval coverage for startup slew.** The balance-algo eval suite gains a D5
  startup-overshoot scenario, slew-rate modelling in the simulator, a
  `warmup-tune` calibration report, and an S1 scenario in the tune suite to
  drive and verify the new warm-up parameters.

### Fixed
- **Startup blast eliminated.** On quiet videos the balancer could apply its
  full +24 dB boost ceiling for the first few hundred ms because the earliest
  measurement window under-reads a quiet intro by 10–20 LU. Two safeguards:
  gain *increases* are now slew-limited (+6 dB ≈ 0.3 s smooth swell, drops
  still instant), and decisions made on fewer than four measurement blocks cap
  boosts at +10 dB until the reading stabilises.

## [1.1.0] — 2026-06-18

### Added
- **Sample-rate-aware K-weighting.** The ITU-R BS.1770 filter coefficients are
  now designed for the runtime `AudioContext.sampleRate` via bilinear-transform
  pre-warping (De Man 2018 / pyloudnorm), instead of the fixed 48 kHz
  constants. Corrects a 0.3–0.7 LU drift on 44.1 kHz contexts (the macOS
  default) that biased every gain decision. At 48 kHz the output is numerically
  identical to the previous constants.
- **Popup long-lived Port.** The popup now streams state from the service
  worker over `chrome.runtime.connect` instead of polling `GET_STATE` at 4 Hz.
  Latency drops to ~10 Hz (tracks the balance loop directly) and the SW stops
  being woken by poll traffic.
- **Storage schema versioning.** Settings and limiter records now carry a
  `__v` tag and run through an idempotent migration chain on load. Existing
  per-field validation + the ratio clamp are formalised as `migrate_v0_v1`.
- **AudioContext lifecycle backstop.** The shared context is closed when the
  extension is invalidated *and* all media elements have detached, preventing
  leaks across extension reloads.
- **CI workflows.** `.github/workflows/ci.yml` runs type-check + lint + test +
  build on every push/PR; `release.yml` publishes `release/release.zip` as a
  GitHub Release asset on `v*` tags.
- **Test coverage gate.** Algorithm core (`src/audio`, `src/storage`,
  `media-manager`) is held to a 70 % line threshold via `pnpm test:coverage`.
- **Favicon privacy.** Tab favicons are now served from Chrome's local
  `_favicon/` cache (new `favicon` permission) or the SW-captured
  `tab.favIconUrl`. Zero network egress — the previous `google.com/s2/favicons`
  path leaked every open domain.
- `LICENSE` (MIT), `PRIVACY.md`, and this `CHANGELOG.md`.

### Changed
- Mono sources are no longer duplicated into both channels before K-weighting,
  fixing a +3 dB bias on podcasts and single-channel clips.
- `pnpm lint` now ignores `scripts/*.cjs`, `tools/*.mjs`, and `eval/**`
  (dev-only harnesses that don't ship).

### Fixed
- Mono input energy doubling (+3.01 dB LUFS bias on single-channel sources).
- K-weighting frequency-response drift on non-48 kHz AudioContexts.
- `loadSettings()` rejection no longer leaves `settingsLoaded` pending
  forever (which would freeze every SW handler).

## [1.0.0] — 2026-06-15

### Added
- Automatic cross-tab loudness balancing toward a configurable target LUFS
  (default −14), with no user interaction.
- ITU-R BS.1770-4 K-weighted loudness measurement via an AudioWorklet.
- Per-tab A/B bypass toggle; output limiter (DynamicsCompressor) on by default.
- Lazy AudioContext takeover to respect Chrome's autoplay policy.
- 「暖夜灯」 dark amber popup theme; bilingual UI (English / 简体中文).
- Unit test suite (vitest), e2e suite (Playwright), offline algorithm tuner.

[Unreleased]: https://github.com/mzaxd/EqualLoud/compare/v3.1.1...HEAD
[3.1.1]: https://github.com/mzaxd/EqualLoud/compare/v3.1.0...v3.1.1
[2.0.1]: https://github.com/mzaxd/EqualLoud/compare/v2.0.0...v2.0.1
[1.1.0]: https://github.com/mzaxd/EqualLoud/releases/tag/v1.1.0
[1.0.0]: https://github.com/mzaxd/EqualLoud/releases/tag/v1.0.0
