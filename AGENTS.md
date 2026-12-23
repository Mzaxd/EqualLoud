# AGENTS.md — EqualLoud

EqualLoud (v3.1.0) is a Chrome MV3 extension that automatically balances loudness across video/audio tabs toward a target LUFS (default `-14`) by intercepting `<video>`/`<audio>` elements via `createMediaElementSource`, `GainNode`, and custom `AudioWorklet` processors—without `tabCapture`, `activeTab`, or offscreen documents.

## Tech Stack

- **Runtime / Extension**: Chrome MV3 (`minimum_chrome_version: 120`), `@crxjs/vite-plugin`, `manifest.config.ts`
- **Frontend**: Vue 3 (`^3.5`), Pinia (`^3.0`), `vue-i18n` (`^11.2`), TypeScript (`~5.9`, strict)
- **Build & Tooling**: Vite 7, `vue-tsc`, ESLint 9, Prettier 3, pnpm (`10.27.0`), Node `^20.19.0 || >=22.12.0`
- **Testing & Eval**: Vitest (`jsdom` for unit tests, Node for `eval/` DSP & perceptual benchmarks), Playwright (`e2e/`)

## Project Structure

```text
src/
  background.ts          # Service Worker coordinator (handleMessage router, state & alarm pruning)
  messages/protocol.ts   # Single source of truth for all SW <-> Content <-> Popup message types
  content/               # Content script entry, MediaManager (DOM observer), AudioGraph, messenger
  audio/                 # Pure DSP & control logic: lufs, k-weighting, true-peak, lra, lookahead-limiter, gain-slew, balance, controller, config
  worklets/              # AudioWorklet processors (lufs-processor.ts, limiter-processor.ts)
  storage/               # Chrome storage persistence, schema migration, presets, site-rules
  stores/                # Pinia stores (settings.ts, tabs.ts) shared across UI surfaces
  components/            # Popup UI components (AutoBalance, TabList, Presets, ProControls, LoudnessAnalysis, Diagnostics, PowerToggle, etc.)
  options/               # Standalone options page (Options.vue, PresetManager.vue, SiteRules.vue)
  onboarding/            # Onboarding page (Onboarding.vue)
  locales/               # i18n JSON bundles (en, zh_CN, ja, ko, de, es) + plugins/i18n-locales.ts
  __tests__/             # Unit tests (Vitest + @vue/test-utils)
eval/                    # Closed-loop DSP simulator, perceptual gate benchmarks, offline parameter tuner
e2e/                     # Playwright end-to-end extension tests
scripts/                 # verify-dist.mjs, import-sample.mjs, gen-icons.cjs
```

## Common Commands

```bash
# Install & Dev
pnpm install
pnpm dev                    # Vite dev server with CRXJS HMR

# Build & Verify
pnpm build                  # Runs type-check + vite build -> dist/ & release/equalloud-v<version>.{zip,crx}
pnpm verify:dist            # Verify built dist/ bundle integrity
pnpm type-check             # vue-tsc --build
pnpm lint                   # eslint . --fix --cache
pnpm format                 # prettier --write src/

# Tests & Benchmarks
pnpm test:unit              # Vitest unit suite (pass file path to filter, e.g. pnpm test:unit src/__tests__/balance.spec.ts)
pnpm test:coverage          # Unit tests with V8 coverage
pnpm test:eval              # DSP & convergence eval suite (vitest.eval.config.ts)
pnpm test:all               # test:unit followed by test:eval
pnpm bench:algo             # Perceptual gate benchmark (eval/perceptual-gate.spec.ts)
pnpm tune                   # Offline control-loop parameter tuner (eval/tune.spec.ts)
pnpm test:e2e               # Playwright E2E suite (use test:e2e:ui for interactive UI)
```

## Architecture & Coding Rules

1. **Message Contract First**: Update `src/messages/protocol.ts` before modifying handlers or senders in `src/background.ts`, `src/content/`, or `src/stores/`. Always key tabs in the SW by `sender.tab.id`, never trust payload `tabId`.
2. **Keep Core Logic Pure**: Keep DSP, loudness, balance, and DOM-filtering helpers (`src/audio/*`, `pickPrimaryMedia()`, `shouldAttach()`) free of Chrome/DOM side effects so they remain testable in Node/Vitest.
3. **Service Worker Wake-Up**: Every SW message handler must `await settingsLoaded` before reading or mutating settings. Persist only user settings/presets/site-rules—never persist per-tab runtime state.
4. **Manifest Permissions**: Current permissions are `storage`, `tabs`, `alarms`, `favicon`, and `host_permissions: <all_urls>`. Do not add `tabCapture`, `activeTab`, `offscreen`, or `scripting` without explicit justification.
5. **Audio & Fallbacks**: If `createMediaElementSource` fails (already-captured elements or CORS/EME), `AudioGraph` degrades to `element.volume` attenuation. Do not attempt to bypass Chrome EME/DRM restrictions.
6. **Before Finishing**: Ensure `pnpm type-check`, `pnpm lint`, `pnpm test:unit`, and `pnpm build` pass for relevant changes; run `pnpm test:eval` when touching `src/audio/` or `src/worklets/`.
