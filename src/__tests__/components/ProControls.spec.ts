import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { describe, it, expect, vi, beforeEach } from 'vitest'

import ProControls from '@/components/ProControls.vue'
import { i18n } from '@/i18n'

// Hoisted so the vi.mock factory (which is hoisted above every declaration)
// can share the spy instances with the tests.
const mocks = vi.hoisted(() => ({
  setProSettings: vi.fn(async () => true),
  setLimiterThreshold: vi.fn(async () => true),
}))

vi.mock('@/stores/tabs', () => ({
  useTabsStore: () => ({
    isAutoBalancing: false,
    settings: {
      enabled: false,
      targetLufs: -14,
      maxBoostDb: 24,
      maxCutDb: 60,
      responseSpeed: 'normal',
      strengthPct: 100,
    },
    limiter: {
      enabled: true,
      thresholdDb: -1,
      kneeDb: 0,
      ratio: 20,
      attackMs: 0.7,
      releaseMs: 150,
    },
    setProSettings: mocks.setProSettings,
    setLimiterThreshold: mocks.setLimiterThreshold,
  }),
}))

describe('ProControls', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setActivePinia(createPinia())
  })

  function mountComponent() {
    return mount(ProControls, { global: { plugins: [i18n] } })
  }

  it('renders five sliders with the correct adjustable ranges', () => {
    const wrapper = mountComponent()
    const sliders = wrapper.findAll('input.slider')
    expect(sliders).toHaveLength(5)
    expect(sliders[0].attributes('min')).toBe('0')
    expect(sliders[0].attributes('max')).toBe('24')
    expect(sliders[1].attributes('min')).toBe('0')
    expect(sliders[1].attributes('max')).toBe('60')
    expect(sliders[2].attributes('min')).toBe('-10')
    expect(sliders[2].attributes('max')).toBe('0')
    expect(sliders[2].attributes('step')).toBe('0.5')
    expect(sliders[3].attributes('min')).toBe('10')
    expect(sliders[3].attributes('max')).toBe('100')
    expect(sliders[3].attributes('step')).toBe('5')
    expect(sliders[4].attributes('min')).toBe('-1')
    expect(sliders[4].attributes('max')).toBe('1')
    expect(sliders[4].attributes('step')).toBe('0.05')
  })

  it('toggles mono mix', async () => {
    const wrapper = mountComponent()
    const monoBtn = wrapper.find('.mono-btn')
    expect(monoBtn.text()).toBe('OFF')
    await monoBtn.trigger('click')
    expect(mocks.setProSettings).toHaveBeenCalledWith({ monoMix: true })
  })

  it('renders the live values for all knobs incl. strength', () => {
    const wrapper = mountComponent()
    expect(wrapper.text()).toContain('+24 dB')
    expect(wrapper.text()).toContain('-60 dB')
    expect(wrapper.text()).toContain('-1.0 dBTP')
    expect(wrapper.text()).toContain('100%')
  })

  it('renders three reaction-speed tiers with the current one active', () => {
    const wrapper = mountComponent()
    const tiers = wrapper.findAll('.tier-btn')
    expect(tiers).toHaveLength(3)
    expect(tiers.map((b) => b.text())).toEqual(['Fast', 'Normal', 'Slow'])
    expect(tiers[1].classes()).toContain('on')
    expect(tiers[0].classes()).not.toContain('on')
  })

  it('disables boost/cut/strength/tiers while off but keeps the ceiling adjustable', () => {
    // The ceiling is output protection (limiter), which runs independently of
    // balancing — it must stay adjustable with the master switch off.
    const wrapper = mountComponent()
    const sliders = wrapper.findAll('input.slider')
    expect(sliders[0].attributes('disabled')).toBeDefined()
    expect(sliders[1].attributes('disabled')).toBeDefined()
    expect(sliders[2].attributes('disabled')).toBeUndefined()
    expect(sliders[3].attributes('disabled')).toBeDefined()
    for (const b of wrapper.findAll('.tier-btn')) {
      expect(b.attributes('disabled')).toBeDefined()
    }
  })

  describe('with balancing enabled', () => {
    beforeEach(() => {
      vi.doMock('@/stores/tabs', () => ({
        useTabsStore: () => ({
          isAutoBalancing: true,
          settings: {
            enabled: true,
            targetLufs: -14,
            maxBoostDb: 24,
            maxCutDb: 60,
            responseSpeed: 'normal',
            strengthPct: 100,
          },
          limiter: {
            enabled: true,
            thresholdDb: -1,
            kneeDb: 0,
            ratio: 20,
            attackMs: 0.7,
            releaseMs: 150,
          },
          setProSettings: mocks.setProSettings,
          setLimiterThreshold: mocks.setLimiterThreshold,
        }),
      }))
    })

    async function mountEnabled() {
      vi.resetModules()
      setActivePinia(createPinia())
      const { default: ProControlsOn } = await import('@/components/ProControls.vue')
      return mount(ProControlsOn, { global: { plugins: [i18n] } })
    }

    it('enables all sliders and tier buttons', async () => {
      const wrapper = await mountEnabled()
      for (const s of wrapper.findAll('input.slider')) {
        expect(s.attributes('disabled')).toBeUndefined()
      }
      for (const b of wrapper.findAll('.tier-btn')) {
        expect(b.attributes('disabled')).toBeUndefined()
      }
    })

    it('commits a boost change through the debounced setter', async () => {
      vi.useFakeTimers()
      try {
        const wrapper = await mountEnabled()
        await wrapper.findAll('input.slider')[0].setValue('6')
        await vi.advanceTimersByTimeAsync(200)
        expect(mocks.setProSettings).toHaveBeenCalledWith({ maxBoostDb: 6 })
      } finally {
        vi.useRealTimers()
      }
    })

    it('commits a strength change through the debounced setter', async () => {
      vi.useFakeTimers()
      try {
        const wrapper = await mountEnabled()
        await wrapper.findAll('input.slider')[3].setValue('50')
        await vi.advanceTimersByTimeAsync(200)
        expect(mocks.setProSettings).toHaveBeenCalledWith({ strengthPct: 50 })
      } finally {
        vi.useRealTimers()
      }
    })

    it('commits a reaction-speed change immediately on tap', async () => {
      const wrapper = await mountEnabled()
      await wrapper.findAll('.tier-btn')[2].trigger('click')
      expect(mocks.setProSettings).toHaveBeenCalledWith({ responseSpeed: 'slow' })
    })

    it('re-tapping the active tier sends nothing', async () => {
      const wrapper = await mountEnabled()
      await wrapper.findAll('.tier-btn')[1].trigger('click')
      expect(mocks.setProSettings).not.toHaveBeenCalled()
    })

    it('commits a ceiling change via the limiter patch', async () => {
      vi.useFakeTimers()
      try {
        const wrapper = await mountEnabled()
        await wrapper.findAll('input.slider')[2].setValue('-3.5')
        await vi.advanceTimersByTimeAsync(200)
        expect(mocks.setLimiterThreshold).toHaveBeenCalledWith(-3.5)
      } finally {
        vi.useRealTimers()
      }
    })
  })
})
