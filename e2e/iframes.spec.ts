import { expect, getState, test } from './fixtures'

test.describe('Iframe capture and balancing (same-origin and cross-origin)', () => {
  test('same-origin iframe audio is captured, reported under parent tab, and balanced', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    const page = await context.newPage()
    const targetUrl = `${scenarioServer.originA}/archetypes/iframe-embed.html?iframeOrigin=${encodeURIComponent(scenarioServer.originA)}&lufs=-28`
    await page.goto(targetUrl)

    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const tab = st.tabs.find((t) => t.url.includes('iframe-embed'))
          return tab && tab.isCapturing && tab.blockCount >= 6 ? tab.appliedGainDb : null
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBeGreaterThan(4)
  })

  test('cross-origin iframe audio is captured by all_frames script and balanced without errors', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    const page = await context.newPage()
    const targetUrl = `${scenarioServer.originA}/archetypes/iframe-embed.html?iframeOrigin=${encodeURIComponent(scenarioServer.originB)}&lufs=-8&cors=1`
    await page.goto(targetUrl)

    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const tab = st.tabs.find((t) => t.url.includes('iframe-embed'))
          return tab && tab.isCapturing && tab.blockCount >= 6 ? tab.appliedGainDb : null
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBeLessThan(-1)
  })
})
