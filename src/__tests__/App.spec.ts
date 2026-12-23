import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { describe, it, expect, vi, beforeEach } from 'vitest'

import App from '../App.vue'
import { i18n } from '../i18n'

vi.mock('@/stores/tabs', () => {
  return {
    useTabsStore: () => ({
      tabs: [],
      isAutoBalancing: true,
      targetLufs: -14,
      // 2.1: Presets binds active state to settings.activePresetId;
      // ProControls (rendered inside the collapsed-but-mounted Pro panel)
      // reads settings/limiter the same way.
      settings: {
        enabled: true,
        targetLufs: -14,
        activePresetId: 'streaming',
        maxBoostDb: 24,
        maxCutDb: 60,
      },
      limiter: {
        enabled: true,
        thresholdDb: -2,
        kneeDb: 0,
        ratio: 20,
        attackMs: 0.7,
        releaseMs: 150,
      },
      presets: [
        {
          id: 'streaming',
          labelKey: 'preset.streaming',
          sourceKey: 'preset.sources.streaming',
          targetLufs: -14,
        },
      ],
      // Limiter is rendered inside the (collapsed) settings panel, so its store
      // slice must exist even though the panel starts hidden — mounting Limiter
      // reads these on setup.
      isLimiterEnabled: true,
      limiterThreshold: -2,
      limiterAttack: 0.7,
      limiterRelease: 150,
      limiterKnee: 0,
      limiterRatio: 20,
      setLimiterEnabled: vi.fn(async () => true),
      setLimiterThreshold: vi.fn(async () => true),
      setLimiterAttack: vi.fn(async () => true),
      setLimiterRelease: vi.fn(async () => true),
      setLimiterKnee: vi.fn(async () => true),
      setLimiterRatio: vi.fn(async () => true),
      setProSettings: vi.fn(async () => true),
      savePresets: vi.fn(async () => true),
      applyPreset: vi.fn(async () => true),
      startConnection: vi.fn(() => {}),
      stopConnection: vi.fn(() => {}),
      toggleAutoBalance: vi.fn(async () => {}),
      setTargetLufs: vi.fn(async () => true),
    }),
  }
})

vi.mock('@/stores/settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/settings')>()
  return {
    ...actual,
    useSettingsStore: () => ({
      locale: 'en',
      setLocale: vi.fn(),
    }),
  }
})

describe('App', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setActivePinia(createPinia())
  })

  it('mounts and renders the EqualLoud wordmark', () => {
    const wrapper = mount(App, {
      global: {
        plugins: [i18n],
      },
    })
    expect(wrapper.text()).toContain('EqualLoud')
  })

  it('renders the circular power toggle button in the header', () => {
    const wrapper = mount(App, {
      global: {
        plugins: [i18n],
      },
    })
    // The master on/off is now a standby power button, not a text "Settings" link.
    expect(wrapper.find('.power').exists()).toBe(true)
  })

  it('renders the Pro-mode toggle button in the footer (2.0)', () => {
    const wrapper = mount(App, {
      global: {
        plugins: [i18n],
      },
    })
    // 2.0 replaced the settings gear with a Pro-mode text toggle.
    const proBtn = wrapper
      .findAll('.ghost')
      .find(
        (b) => b.attributes('title')?.includes('Pro') || b.attributes('aria-pressed') !== undefined,
      )
    expect(proBtn).toBeTruthy()
  })

  it('keeps the loudness-analysis panel collapsed until Pro mode is enabled', async () => {
    const wrapper = mount(App, {
      global: {
        plugins: [i18n],
      },
    })
    // The Pro analysis panel (.settings WITHOUT .always) starts collapsed.
    const proPanel = wrapper.findAll('.settings').find((s) => !s.classes().includes('always'))
    expect(proPanel).toBeTruthy()
    expect(proPanel!.classes()).not.toContain('open')
  })

  it('does not render a language selector in the popup footer (moved to options)', () => {
    const wrapper = mount(App, {
      global: {
        plugins: [i18n],
      },
    })
    expect(wrapper.find('select.lang-select').exists()).toBe(false)
  })

  it('renders only the version and GitHub link in the footer without EqualLoud', () => {
    const wrapper = mount(App, {
      global: {
        plugins: [i18n],
      },
    })
    const footer = wrapper.find('.pri')
    expect(footer.exists()).toBe(true)
    expect(footer.text()).toMatch(/v\d+\.\d+\.\d+/)
    expect(footer.text()).not.toContain('EqualLoud')
    expect(footer.find('a.gh').exists()).toBe(true)
  })
})
