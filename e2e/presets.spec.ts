/**
 * EqualLoud 2.1 E2E: Pro settings + custom presets.
 *
 * Covers the issue #6 feature end to end:
 *   - the popup Pro-panel sliders (max boost / max cut) reach the SW settings
 *   - the max-boost cap actually clamps a real quiet tab's applied gain
 *   - preset apply adopts the target and marks the preset active
 *   - the main slider writes its drag back into the ACTIVE preset
 *   - the "＋" block creates a preset from the current target
 *   - SET_PRESETS full-replace persists a user list black-box
 *
 * State is read via the same black-box GET_STATE contract as the core specs.
 */
import { test, expect, getState, openPopup, type GetStateResponse } from './fixtures'

/** Open the media test page and start playback at a given gain (dB slider). */
async function openMediaPage(
  context: Parameters<typeof openPopup>[0],
  mediaUrl: string,
  gainDb: number,
): Promise<import('@playwright/test').Page> {
  const page = await context.newPage()
  await page.goto(mediaUrl)
  await page.waitForSelector('#playBtn')
  await page.fill('#gainSlider', String(gainDb))
  await page.click('#playBtn')
  return page
}

/** Expand the popup's Pro panel via the footer toggle; returns the popup. */
async function openProPanel(context: Parameters<typeof openPopup>[0], extensionId: string) {
  const popup = await openPopup(context, extensionId)
  // The Pro toggle is the footer ghost button carrying the pro.toggle title.
  // Locale follows the system (headless Chromium = en), so the title is English.
  await popup.locator('.foot .ghost[title*="Pro"]').click()
  await expect(popup.locator('.pro-ctl')).toBeVisible()
  return popup
}

/** Drag the popup's main target slider and dispatch the input event. */
async function dragTarget(popup: import('@playwright/test').Page, value: number) {
  await popup.locator('.target-slider').fill(String(value))
  await popup.locator('.target-slider').dispatchEvent('input')
}

test.describe('EqualLoud pro settings + presets (2.1)', () => {
  test('Pro-panel sliders update SW settings', async ({ context, extensionId }) => {
    const popup = await openProPanel(context, extensionId)

    await popup.getByLabel('Max boost').fill('6')
    await popup.getByLabel('Max boost').dispatchEvent('input')
    await expect
      .poll(async () => (await getState(context, extensionId)).settings.maxBoostDb, {
        timeout: 10_000,
        message: 'max boost to become 6',
      })
      .toBe(6)

    await popup.getByLabel('Max cut').fill('12')
    await popup.getByLabel('Max cut').dispatchEvent('input')
    await expect
      .poll(async () => (await getState(context, extensionId)).settings.maxCutDb, {
        timeout: 10_000,
        message: 'max cut to become 12',
      })
      .toBe(12)

    await popup.close()
  })

  test('max-boost cap clamps a real quiet tab (issue #6)', async ({
    context,
    extensionId,
    mediaUrl,
  }) => {
    test.setTimeout(90_000)
    // Cap boosting at +6 dB BEFORE the tab attaches, so the very first gain
    // decision on the very quiet source must respect the user ceiling.
    const popup = await openProPanel(context, extensionId)
    await popup.getByLabel('Max boost').fill('6')
    await popup.getByLabel('Max boost').dispatchEvent('input')
    await expect
      .poll(async () => (await getState(context, extensionId)).settings.maxBoostDb)
      .toBe(6)

    // -45 dB-volume pink noise measures ~-57 LUFS → raw correction ~+43 dB,
    // which the factory +24 ceiling would clamp to 24 — the user cap must win.
    const media = await openMediaPage(context, mediaUrl, -45)
    await expect
      .poll(
        async () => {
          const s = await getState(context, extensionId)
          const tab = s.tabs.find((t) => t.url.includes('media-test.html'))
          if (!tab || tab.blockCount < 5) return null
          return tab.appliedGainDb
        },
        { timeout: 40_000, message: 'quiet tab gain to be clamped to the user cap' },
      )
      .toBe(6)

    await media.close()
    await popup.close()
  })

  test('tapping a preset adopts its target and marks it active', async ({
    context,
    extensionId,
  }) => {
    const popup = await openPopup(context, extensionId)

    // Fresh install: streaming (-14) is active by default. Tap broadcast.
    await popup.locator('.presets .seg', { hasText: 'Broadcast' }).click()
    await expect
      .poll(
        async () => {
          const s = await getState(context, extensionId)
          return s.settings.targetLufs === -23 && s.settings.activePresetId === 'broadcast'
        },
        { timeout: 10_000, message: 'broadcast preset to apply and activate' },
      )
      .toBe(true)

    // Drag the target away, then tap streaming to come back to -14.
    await dragTarget(popup, -30)
    await expect
      .poll(async () => (await getState(context, extensionId)).settings.targetLufs, {
        timeout: 10_000,
        message: 'target drag to land',
      })
      .toBe(-30)
    await popup.locator('.presets .seg', { hasText: 'Streaming' }).click()
    await expect
      .poll(
        async () => {
          const s = await getState(context, extensionId)
          return s.settings.targetLufs === -14 && s.settings.activePresetId === 'streaming'
        },
        { timeout: 10_000, message: 'streaming preset to restore -14 and activate' },
      )
      .toBe(true)

    await popup.close()
  })

  test('the main slider writes its drag back into the active preset', async ({
    context,
    extensionId,
  }) => {
    const popup = await openPopup(context, extensionId)
    // Streaming is active by default — dragging to -30 rewrites its scenario.
    await dragTarget(popup, -30)
    await expect
      .poll(
        async () => {
          const s = await getState(context, extensionId)
          const active = s.presets.find((p) => p.id === s.settings.activePresetId)
          return active ? active.targetLufs : null
        },
        { timeout: 10_000, message: 'active preset target to follow the drag' },
      )
      .toBe(-30)
    await popup.close()
  })

  test('the ＋ block creates a preset from the current target', async ({
    context,
    extensionId,
  }) => {
    const popup = await openPopup(context, extensionId)
    await popup.locator('.seg.add').click()
    await expect
      .poll(
        async () => {
          const s = await getState(context, extensionId)
          return s.presets.length === 3 &&
            s.settings.activePresetId !== null &&
            s.settings.activePresetId !== 'streaming' &&
            s.settings.activePresetId !== 'broadcast'
            ? s.presets.find((p) => p.id === s.settings.activePresetId)?.name
            : null
        },
        { timeout: 10_000, message: 'new preset to be created and activated' },
      )
      .toBe('Preset 3')
    // The editor panel opened for immediate renaming.
    await expect(popup.locator('.edit-row input.txt')).toBeVisible()
    await popup.close()
  })

  test('normalisation strength softens a real quiet tab (50%)', async ({
    context,
    extensionId,
    mediaUrl,
  }) => {
    test.setTimeout(90_000)
    // Dial strength to 50% BEFORE the tab attaches.
    const popup = await openProPanel(context, extensionId)
    await popup.getByLabel('Normalisation strength').fill('50')
    await popup.getByLabel('Normalisation strength').dispatchEvent('input')
    await expect
      .poll(async () => (await getState(context, extensionId)).settings.strengthPct)
      .toBe(50)

    const media = await openMediaPage(context, mediaUrl, -45)
    // The applied gain must equal ~half the raw correction — NOT the +24 the
    // full-strength clamp would produce. Compute expected from the same frame.
    await expect
      .poll(
        async () => {
          const s = await getState(context, extensionId)
          const tab = s.tabs.find((t) => t.url.includes('media-test.html'))
          if (!tab || tab.blockCount < 5) return null
          const expected = (s.settings.targetLufs - tab.shortTerm) * 0.5
          return Math.abs(tab.appliedGainDb - expected) < 2
        },
        { timeout: 40_000, message: 'quiet tab gain to follow the 50% strength' },
      )
      .toBe(true)

    await media.close()
    await popup.close()
  })

  test('reaction speed tier reaches settings (slow)', async ({ context, extensionId }) => {
    const popup = await openProPanel(context, extensionId)
    await popup.locator('.tier-btn', { hasText: 'Slow' }).click()
    await expect
      .poll(async () => (await getState(context, extensionId)).settings.responseSpeed, {
        timeout: 10_000,
        message: 'reaction speed to become slow',
      })
      .toBe('slow')
    await popup.close()
  })

  test('SET_PRESETS full-replace persists a user list (black-box)', async ({
    context,
    extensionId,
  }) => {
    const messenger = await openPopup(context, extensionId)
    await messenger.evaluate(async () => {
      await chrome.runtime.sendMessage({
        type: 'SET_PRESETS',
        presets: [{ id: 'night', name: 'Night', targetLufs: -26 }],
      })
    })

    await expect
      .poll(
        async () => {
          const s: GetStateResponse = await getState(context, extensionId)
          return s.presets.map((p) => p.id)
        },
        { timeout: 10_000, message: 'user preset list to be stored' },
      )
      .toEqual(['night'])

    // Deleting the active preset deselected it without touching the target.
    const after = await getState(context, extensionId)
    expect(after.settings.activePresetId).toBeNull()
    expect(after.settings.targetLufs).toBe(-14)

    await messenger.close()
  })
})
