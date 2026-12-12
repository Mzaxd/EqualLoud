import { expect, getPageAudioTap, getState, measurePageAudio, test } from './fixtures'

test.describe('DOM archetypes (SPA feeds, Shadow DOM, pushState nav, non-media SPA)', () => {
  test('SPA infinite feed mounts, swaps loudness, and detaches cleanly', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    const page = await context.newPage()
    await page.goto(`${scenarioServer.originA}/archetypes/spa-feed.html`)

    // Starts with zero media and zero captured tabs.
    const initState = await getState(context, extensionId)
    expect(initState.tabs.some((t) => t.url.includes('spa-feed'))).toBe(false)

    // Spawn quiet card (-28 LUFS).
    const wavQuiet = scenarioServer.wavUrl(scenarioServer.originA, {
      signal: 'pink',
      lufs: -28,
      dur: 10,
      seed: 7,
    })
    await page.evaluate((url) => {
      return (window as unknown as { __spawnCard: (u: string) => Promise<unknown> }).__spawnCard(
        url,
      )
    }, wavQuiet)

    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const t = st.tabs.find((tab) => tab.url.includes('spa-feed'))
          return t && t.blockCount >= 6 ? t.appliedGainDb : null
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBeGreaterThan(4)

    // Swap active card to loud (-6 LUFS) -> gain must swing negative.
    const wavLoud = scenarioServer.wavUrl(scenarioServer.originA, {
      signal: 'pink',
      lufs: -6,
      dur: 10,
      seed: 8,
    })
    await page.evaluate((url) => {
      return (
        window as unknown as { __swapActiveCard: (u: string) => Promise<unknown> }
      ).__swapActiveCard(url)
    }, wavLoud)

    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const t = st.tabs.find((tab) => tab.url.includes('spa-feed'))
          return t?.appliedGainDb ?? 0
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBeLessThan(-2)

    await page.evaluate(() => {
      ;(window as unknown as { __clearFeed: () => void }).__clearFeed()
    })
  })

  test('nested open Shadow DOM and dynamically appended shadow audio are captured and balanced', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    const page = await context.newPage()
    await page.goto(
      `${scenarioServer.originA}/archetypes/shadow-dom.html?signal=pink&lufs=-26&dur=10`,
    )

    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const t = st.tabs.find((tab) => tab.url.includes('shadow-dom'))
          return Boolean(t && t.isCapturing && t.blockCount >= 5 && t.appliedGainDb > 3)
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBe(true)

    await page.click('#add-shadow-audio')
    const out = await measurePageAudio(page, 600)
    expect(out.rmsDbfs).toBeGreaterThan(-45)
  })

  test('SPA history.pushState navigation updates URL and resets/re-converges cleanly', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    const page = await context.newPage()
    await page.goto(`${scenarioServer.originA}/archetypes/spa-nav-bfcache.html`)

    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const t = st.tabs.find((tab) => tab.url.includes('spa-nav-bfcache'))
          return t && t.blockCount >= 5 ? t.appliedGainDb : null
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBeGreaterThan(4)

    await page.click('#nav-next')

    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const t = st.tabs.find((tab) => tab.url.includes('watch=2'))
          return t ? t.appliedGainDb : null
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBeLessThan(-1)
  })

  test('heavy non-media SPA DOM churn creates zero AudioContexts', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    const page = await context.newPage()
    await page.goto(`${scenarioServer.originA}/archetypes/heavy-non-media-spa.html`)

    await page.evaluate(() => {
      const fn = (window as unknown as { __churnDom: (n: number) => void }).__churnDom
      for (let i = 0; i < 8; i++) fn(300)
    })

    await new Promise((r) => setTimeout(r, 600))

    const tap = await getPageAudioTap(page)
    expect(tap.contextCount).toBe(0)

    const st = await getState(context, extensionId)
    expect(st.tabs.some((t) => t.url.includes('heavy-non-media-spa'))).toBe(false)
  })
})
