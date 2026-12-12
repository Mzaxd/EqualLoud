import { expect, getPageAudioTap, getState, measurePageAudio, test } from './fixtures'

test.describe('CORS isolation and claimed-element fallback', () => {
  test('CORS-tainted cross-origin audio uses safe volume fallback without silencing or creating Web Audio graph', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    const page = await context.newPage()
    const url = `${scenarioServer.originA}/archetypes/cors-and-claimed.html?mode=cors-tainted&remoteOrigin=${encodeURIComponent(scenarioServer.originB)}`
    await page.goto(url)
    await page.evaluate(() =>
      (window as unknown as { __startPlayback: () => Promise<void> }).__startPlayback(),
    )

    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          return st.tabs.some((t) => t.url.includes('mode=cors-tainted') && t.isCapturing)
        },
        { timeout: 15_000, intervals: [250] },
      )
      .toBe(true)

    const diag = await page.evaluate(() => {
      const p = document.getElementById('player') as HTMLAudioElement
      return {
        paused: p.paused,
        muted: p.muted,
        readyState: p.readyState,
      }
    })
    const st = await getState(context, extensionId)
    const tab = st.tabs.find((t) => t.url.includes('mode=cors-tainted'))
    const tap = await getPageAudioTap(page)
    expect(diag.paused).toBe(false)
    expect(diag.muted).toBe(false)
    expect(diag.readyState).toBeGreaterThanOrEqual(2)
    // Crucial: EqualLoud must NOT route CORS-tainted media into a Web Audio graph or worklet.
    expect(tap.destinationTapCount).toBe(0)
    expect(tab?.blockCount ?? 0).toBe(0)
  })

  test('CORS-allowed cross-origin audio attaches full Web Audio LUFS pipeline', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    const page = await context.newPage()
    const url = `${scenarioServer.originA}/archetypes/cors-and-claimed.html?mode=cors-allowed&remoteOrigin=${encodeURIComponent(scenarioServer.originB)}`
    await page.goto(url)
    await page.evaluate(() =>
      (window as unknown as { __startPlayback: () => Promise<void> }).__startPlayback(),
    )

    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const t = st.tabs.find((tab) => tab.url.includes('mode=cors-allowed'))
          return t && t.isCapturing && t.blockCount >= 5 ? t.appliedGainDb : null
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBeGreaterThan(3)

    const out = await measurePageAudio(page, 700)
    expect(out.rmsDbfs).toBeGreaterThan(-45)
  })

  test('already-claimed HTMLAudioElement degrades cleanly from InvalidStateError without muting audio', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    const page = await context.newPage()
    const url = `${scenarioServer.originA}/archetypes/cors-and-claimed.html?mode=claimed`
    await page.goto(url)
    await page.evaluate(() =>
      (window as unknown as { __startPlayback: () => Promise<void> }).__startPlayback(),
    )

    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          return st.tabs.some((t) => t.url.includes('mode=claimed') && t.isCapturing)
        },
        { timeout: 15_000, intervals: [250] },
      )
      .toBe(true)

    const out = await measurePageAudio(page, 700)
    expect(out.activeContexts).toBeGreaterThan(0)
    expect(out.rmsDbfs).toBeGreaterThan(-45)
  })
})
