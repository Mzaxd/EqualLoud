import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { describe, it, expect, vi, beforeEach } from 'vitest'

import InfoTip from '@/components/InfoTip.vue'
import Presets from '@/components/Presets.vue'
import { i18n } from '@/i18n'

const mocks = vi.hoisted(() => ({
  applyPreset: vi.fn(async () => true),
  savePresets: vi.fn(async () => true),
}))

const FACTORY_STREAMING = {
  id: 'streaming',
  labelKey: 'preset.streaming',
  sourceKey: 'preset.sources.streaming',
  targetLufs: -14,
}

const CUSTOM_EVENING = {
  id: 'mine',
  name: 'Evening',
  targetLufs: -20,
}

vi.mock('@/stores/tabs', () => ({
  useTabsStore: () => ({
    presets: [FACTORY_STREAMING, CUSTOM_EVENING],
    settings: {
      enabled: true,
      targetLufs: -14,
      activePresetId: 'streaming',
      maxBoostDb: 24,
      maxCutDb: 60,
    },
    applyPreset: mocks.applyPreset,
    savePresets: mocks.savePresets,
  }),
}))

describe('Presets', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setActivePinia(createPinia())
  })

  function mountComponent() {
    return mount(Presets, { global: { plugins: [i18n] } })
  }

  it('renders the factory label via i18n, custom names verbatim, and targets', () => {
    const wrapper = mountComponent()
    expect(wrapper.text()).toContain('Streaming')
    expect(wrapper.text()).toContain('Evening')
    expect(wrapper.text()).toContain('-14')
    expect(wrapper.text()).toContain('-20')
  })

  it('highlights the preset named by settings.activePresetId (stateful, not derived)', () => {
    const wrapper = mountComponent()
    const segs = wrapper.findAll('.seg:not(.add)')
    expect(segs).toHaveLength(2)
    expect(segs[0].classes()).toContain('active')
    expect(segs[1].classes()).not.toContain('active')
  })

  it('applies a preset by id on block tap', async () => {
    const wrapper = mountComponent()
    await wrapper.findAll('.seg:not(.add)')[1].trigger('click')
    expect(mocks.applyPreset).toHaveBeenCalledWith('mine')
  })

  it('shows the "?" bubble on every preset: note > factory citation > hint', () => {
    const wrapper = mountComponent()
    // Every block gets the "?" — custom presets included.
    expect(wrapper.findAll('.seg-info')).toHaveLength(2)
    const tips = wrapper.findAllComponents(InfoTip).map((c) => c.props('tip') as string)
    // Factory without a note → the standards citation.
    expect(tips[0]).toContain('Spotify')
    // Custom without a note → the "add one" hint.
    expect(tips[1]).toContain('No note yet')
  })

  describe('per-preset editor panel', () => {
    it('opens on gear tap with the preset display name seeded', async () => {
      const wrapper = mountComponent()
      expect(wrapper.find('.edit-row').exists()).toBe(false)
      await wrapper.findAll('.seg-gear')[1].trigger('click')
      const input = wrapper.get('input.txt')
      expect(input.attributes('value')).toBe('Evening')
    })

    it('toggles closed on a second gear tap and switches on another gear', async () => {
      const wrapper = mountComponent()
      const gears = wrapper.findAll('.seg-gear')
      await gears[0].trigger('click')
      expect(wrapper.find('.edit-row').exists()).toBe(true)
      // Switch to the other preset: seeds its name instead.
      await gears[1].trigger('click')
      expect(wrapper.get('input.txt').attributes('value')).toBe('Evening')
      // Second tap on the same gear closes.
      await gears[1].trigger('click')
      expect(wrapper.find('.edit-row').exists()).toBe(false)
    })

    it('auto-saves a rename through the debounced SET_PRESETS path', async () => {
      vi.useFakeTimers()
      try {
        const wrapper = mountComponent()
        await wrapper.findAll('.seg-gear')[1].trigger('click')
        await wrapper.get('input.txt').setValue('Late Night')
        await vi.advanceTimersByTimeAsync(400)
        expect(mocks.savePresets).toHaveBeenCalledTimes(1)
        const saved = mocks.savePresets.mock.calls[0]![0] as Array<{ id: string; name?: string }>
        expect(saved.find((p) => p.id === 'mine')?.name).toBe('Late Night')
      } finally {
        vi.useRealTimers()
      }
    })

    it('auto-saves the note (shown in the ? bubble)', async () => {
      vi.useFakeTimers()
      try {
        const wrapper = mountComponent()
        await wrapper.findAll('.seg-gear')[0].trigger('click')
        await wrapper.get('textarea.note').setValue('My everyday target')
        await vi.advanceTimersByTimeAsync(400)
        const saved = mocks.savePresets.mock.calls[0]![0] as Array<{
          id: string
          note?: string
        }>
        expect(saved.find((p) => p.id === 'streaming')?.note).toBe('My everyday target')
      } finally {
        vi.useRealTimers()
      }
    })

    it('deletes via two-step confirm and closes the panel', async () => {
      const wrapper = mountComponent()
      await wrapper.findAll('.seg-gear')[1].trigger('click')
      const del = wrapper.get('.del-btn')
      // First tap arms (label flips), nothing sent yet.
      await del.trigger('click')
      expect(mocks.savePresets).not.toHaveBeenCalled()
      expect(del.text()).toContain('Delete?')
      // Second tap commits.
      await del.trigger('click')
      expect(mocks.savePresets).toHaveBeenCalledTimes(1)
      const saved = mocks.savePresets.mock.calls[0]![0] as Array<{ id: string }>
      expect(saved.map((p) => p.id)).toEqual(['streaming'])
      expect(wrapper.find('.edit-row').exists()).toBe(false)
    })
  })

  describe('create block', () => {
    it('creates a preset from the current target, activates it, opens the editor', async () => {
      const wrapper = mountComponent()
      await wrapper.get('.seg.add').trigger('click')
      expect(mocks.savePresets).toHaveBeenCalledTimes(1)
      const saved = mocks.savePresets.mock.calls[0]![0] as Array<{
        id: string
        name?: string
        targetLufs: number
      }>
      expect(saved).toHaveLength(3)
      const created = saved[2]!
      expect(created.name).toBe('Preset 3')
      expect(created.targetLufs).toBe(-14) // current live target
      expect(mocks.applyPreset).toHaveBeenCalledWith(created.id)
    })
  })

  describe('with a user note stored on a factory preset (SW round-trip done)', () => {
    beforeEach(() => {
      vi.doMock('@/stores/tabs', () => ({
        useTabsStore: () => ({
          presets: [{ ...FACTORY_STREAMING, note: 'My everyday target' }, CUSTOM_EVENING],
          settings: {
            enabled: true,
            targetLufs: -14,
            activePresetId: 'streaming',
            maxBoostDb: 24,
            maxCutDb: 60,
          },
          applyPreset: mocks.applyPreset,
          savePresets: mocks.savePresets,
        }),
      }))
    })

    async function mountNoted() {
      vi.resetModules()
      setActivePinia(createPinia())
      const { default: PresetsNoted } = await import('@/components/Presets.vue')
      return mount(PresetsNoted, { global: { plugins: [i18n] } })
    }

    it('prefers the note over the factory citation in the ? bubble', async () => {
      const wrapper = await mountNoted()
      const tips = wrapper.findAllComponents(InfoTip).map((c) => c.props('tip') as string)
      expect(tips[0]).toBe('My everyday target')
    })

    it('seeds the note textarea with the stored note when editing', async () => {
      const wrapper = await mountNoted()
      await wrapper.findAll('.seg-gear')[0].trigger('click')
      expect(wrapper.get('textarea.note').element.value).toBe('My everyday target')
    })
  })

  describe('when Night Mode is active', () => {
    beforeEach(() => {
      vi.doMock('@/stores/tabs', () => ({
        useTabsStore: () => ({
          presets: [FACTORY_STREAMING, CUSTOM_EVENING],
          settings: {
            enabled: true,
            targetLufs: -14,
            activePresetId: 'streaming',
            maxBoostDb: 24,
            maxCutDb: 60,
            nightMode: true,
          },
          isNightMode: true,
          applyPreset: mocks.applyPreset,
          savePresets: mocks.savePresets,
          toggleNightMode: vi.fn(async () => true),
          setNightMode: vi.fn(async () => true),
        }),
      }))
    })

    it('unhighlights all preset blocks while keeping the night bar active', async () => {
      vi.resetModules()
      setActivePinia(createPinia())
      const { default: PresetsNight } = await import('@/components/Presets.vue')
      const wrapper = mount(PresetsNight, { global: { plugins: [i18n] } })

      const segs = wrapper.findAll('.seg:not(.add)')
      expect(segs).toHaveLength(2)
      for (const seg of segs) {
        expect(seg.classes()).not.toContain('active')
        expect(seg.attributes('aria-pressed')).toBe('false')
      }

      const nightBar = wrapper.get('.night-bar')
      expect(nightBar.classes()).toContain('active')
      expect(nightBar.attributes('aria-pressed')).toBe('true')
    })
  })
})
