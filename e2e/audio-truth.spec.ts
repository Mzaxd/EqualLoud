import { expect, getState, measurePageAudio, sendSwMessage, test } from './fixtures'

test.describe('Audio truth (real Web Audio output verification)', () => {
  test('quiet (-28 LUFS) and loud (-8 LUFS) tabs converge in real speaker output and unbalance when toggled off', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    const quietPage = await context.newPage()
    const loudPage = await context.newPage()

    await quietPage.goto(
      `${scenarioServer.originA}/archetypes/standard.html?signal=pink&lufs=-28&dur=12&seed=101`,
    )
    await loudPage.goto(
      `${scenarioServer.originA}/archetypes/standard.html?signal=pink&lufs=-8&dur=12&seed=202`,
    )

    // Wait for both tabs to attach and converge toward their gains.
    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const q = st.tabs.find((t) => t.url.includes('lufs=-28'))
          const l = st.tabs.find((t) => t.url.includes('lufs=-8'))
          if (!q || !l || q.blockCount < 10 || l.blockCount < 10) return null
          return { qGain: q.appliedGainDb, lGain: l.appliedGainDb }
        },
        { timeout: 25_000, intervals: [300] },
      )
      .toEqual({
        qGain: expect.any(Number),
        lGain: expect.any(Number),
      })

    // Wait until smoothed output gain finishes ramping close to steady state.
    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const q = st.tabs.find((t) => t.url.includes('lufs=-28'))
          const l = st.tabs.find((t) => t.url.includes('lufs=-8'))
          return Boolean(q && l && q.appliedGainDb > 9 && l.appliedGainDb < -3)
        },
        { timeout: 15_000, intervals: [300] },
      )
      .toBe(true)

    const quietOutOn = await measurePageAudio(quietPage, 800)
    const loudOutOn = await measurePageAudio(loudPage, 800)

    expect(quietOutOn.activeContexts).toBeGreaterThan(0)
    expect(quietOutOn.sampleCount).toBeGreaterThan(0)
    expect(loudOutOn.sampleCount).toBeGreaterThan(0)
    // Raw gap was ~20 dB (-28 vs -8). Balanced speaker output must converge within 3.5 dB.
    expect(Math.abs(quietOutOn.rmsDbfs - loudOutOn.rmsDbfs)).toBeLessThanOrEqual(3.5)

    // Turn global power OFF -> appliedGainDb returns to 0 and ~20 dB gap returns.
    await sendSwMessage(context, extensionId, { type: 'SET_ENABLED', enabled: false })
    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          return st.tabs.every((t) => Math.abs(t.appliedGainDb) < 0.1)
        },
        { timeout: 10_000, intervals: [200] },
      )
      .toBe(true)

    // Wait for the 30 ms fast bypass GainNode ramp to finish.
    await new Promise((r) => setTimeout(r, 250))

    const quietOutOff = await measurePageAudio(quietPage, 800)
    const loudOutOff = await measurePageAudio(loudPage, 800)
    expect(loudOutOff.rmsDbfs - quietOutOff.rmsDbfs).toBeGreaterThan(14)

    // Toggle back ON -> balancing resumes.
    await sendSwMessage(context, extensionId, { type: 'SET_ENABLED', enabled: true })
    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const q = st.tabs.find((t) => t.url.includes('lufs=-28'))
          return q?.appliedGainDb ?? 0
        },
        { timeout: 15_000, intervals: [300] },
      )
      .toBeGreaterThan(8)
  })

  test('mono 44.1kHz and 6-channel 48kHz audio streams capture and emit non-silent output', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    const monoPage = await context.newPage()
    const surroundPage = await context.newPage()

    await monoPage.goto(
      `${scenarioServer.originA}/archetypes/standard.html?signal=pink&lufs=-22&ch=1&sr=44100&dur=10`,
    )
    await surroundPage.goto(
      `${scenarioServer.originA}/archetypes/standard.html?signal=pink&lufs=-22&ch=6&sr=48000&dur=10`,
    )

    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const m = st.tabs.find((t) => t.url.includes('ch=1'))
          const s = st.tabs.find((t) => t.url.includes('ch=6'))
          return Boolean(
            m && s && m.isCapturing && s.isCapturing && m.blockCount >= 4 && s.blockCount >= 4,
          )
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBe(true)

    const monoOut = await measurePageAudio(monoPage, 800)
    const surroundOut = await measurePageAudio(surroundPage, 800)
    expect(monoOut.rmsDbfs).toBeGreaterThan(-45)
    expect(surroundOut.rmsDbfs).toBeGreaterThan(-45)
  })
})
