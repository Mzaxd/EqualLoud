import { expect, getPageAudioTap, getState, measurePageAudio, test } from './fixtures'

test.describe('Strict Autoplay policy (no --autoplay-policy=no-user-gesture-required)', () => {
  test('stays silent/clean before user gesture and activates full Web Audio pipeline on click without silent black hole', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    const page = await context.newPage()
    const blockedErrors: string[] = []
    page.on('console', (msg) => {
      if (msg.text().includes('AudioContext was not allowed to start')) {
        blockedErrors.push(msg.text())
      }
    })

    await page.goto(
      `${scenarioServer.originA}/archetypes/autoplay-strict.html?signal=pink&lufs=-26&dur=12`,
    )

    // Chrome blocks unmuted autoplay and EqualLoud must NOT trigger
    // "AudioContext was not allowed to start" for muted autoplay.
    await new Promise((r) => setTimeout(r, 800))
    const attemptErr = await page.evaluate(
      () => (window as unknown as { __autoplayAttemptError?: string }).__autoplayAttemptError,
    )
    expect(attemptErr).toBe('NotAllowedError')
    expect(blockedErrors).toEqual([])

    // Simulate a genuine user click gesture on #user-play.
    await page.click('#user-play')

    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const tab = st.tabs.find((t) => t.url.includes('autoplay-strict'))
          return Boolean(tab && tab.isCapturing && tab.blockCount >= 5)
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBe(true)

    const summary = await getPageAudioTap(page)
    const out = await measurePageAudio(page, 800)

    expect(summary.states).toContain('running')
    expect(out.sampleCount).toBeGreaterThan(0)
    expect(out.rmsDbfs).toBeGreaterThan(-45)
  })
})
