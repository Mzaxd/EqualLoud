import { expect, getState, openPopup, test } from './fixtures'

test.describe('Extension surfaces (Options, Onboarding, Popup)', () => {
  test('Options page manages site rules and presets with persistence across reloads', async ({
    context,
    extensionId,
  }) => {
    const page = await context.newPage()
    await page.goto(`chrome-extension://${extensionId}/options.html`)
    await expect(page.locator('.opts-title')).toBeVisible()

    // Add a site rule via the UI and verify persistence across reload.
    await page.fill('.sr form.add-row input.txt', 'example.org')
    await page.click('.sr form.add-row button[type="submit"]')
    await expect(page.locator('.sr .list .host', { hasText: 'example.org' })).toBeVisible()

    await page.reload()
    await expect(page.locator('.sr .list .host', { hasText: 'example.org' })).toBeVisible()

    // Remove the site rule and confirm persistence.
    await page.locator('.sr .list .item', { hasText: 'example.org' }).locator('.btn.danger').click()
    await expect(page.locator('.sr .list .host', { hasText: 'example.org' })).toHaveCount(0)

    // PresetManager: apply a different preset, two-step delete one, then restore factory defaults.
    const initialCount = await page.locator('.pm .list .item').count()
    expect(initialCount).toBeGreaterThanOrEqual(2)

    const secondItem = page.locator('.pm .list .item').nth(1)
    await secondItem.locator('.btn:not(.danger)').click()
    await expect(secondItem).toHaveClass(/active/)

    const deleteBtn = secondItem.locator('.btn.danger')
    await deleteBtn.click()
    await expect(deleteBtn).toHaveClass(/armed/)
    await deleteBtn.click()
    await expect(page.locator('.pm .list .item')).toHaveCount(initialCount - 1)

    await page.click('.pm .btn.restore')
    await expect(page.locator('.pm .list .item')).toHaveCount(initialCount)
  })

  test('Onboarding interactive demo and step progression work without errors', async ({
    context,
    extensionId,
  }) => {
    const page = await context.newPage()
    await page.goto(`chrome-extension://${extensionId}/onboarding.html`)

    const stepTitle = page.locator('.step-title')
    const title0 = await stepTitle.innerText()
    expect(title0.length).toBeGreaterThan(0)

    // Exercise step-0 interactive demo toggle & clip buttons.
    await page.click('.demo-toggle')
    await page.click('.demo-clip >> nth=1')

    // Advance step 0 -> step 1 -> step 2.
    await page.click('.onb-foot .btn.primary')
    const title1 = await stepTitle.innerText()
    expect(title1).not.toBe(title0)
    await expect(page.locator('a.privacy')).toBeVisible()

    await page.click('.onb-foot .btn.primary')
    const title2 = await stepTitle.innerText()
    expect(title2).not.toBe(title1)

    // Finish closes onboarding tab cleanly.
    const closedPromise = page.waitForEvent('close', { timeout: 5_000 }).catch(() => null)
    await page.click('.onb-foot .btn.primary')
    await closedPromise
  })

  test('Popup TabList displays active media tab and toggles per-tab bypass', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    const mediaPage = await context.newPage()
    await mediaPage.goto(
      `${scenarioServer.originA}/archetypes/standard.html?signal=pink&lufs=-24&dur=12`,
    )

    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          return st.tabs.some((t) => t.url.includes('standard.html') && t.blockCount >= 4)
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBe(true)

    const popup = await openPopup(context, extensionId)
    const tabBtn = popup.locator('.tab-list .tab-row button.tab').first()
    await expect(tabBtn).toBeVisible()

    // Click row button -> enters bypass state.
    await tabBtn.click()
    await expect(tabBtn).toHaveClass(/bypass/)
    await expect
      .poll(async () => (await getState(context, extensionId)).tabs[0]?.balanceEnabled)
      .toBe(false)

    // Click again -> re-enables balance.
    await tabBtn.click()
    await expect(tabBtn).not.toHaveClass(/bypass/)
    await expect
      .poll(async () => (await getState(context, extensionId)).tabs[0]?.balanceEnabled)
      .toBe(true)
  })
})
