import { expect, getState, measurePageAudio, sendSwMessage, test } from './fixtures'

test.describe('Audio truth (real Web Audio output verification)', () => {
  for (const transition of ['remove marker', 'reload successor']) {
    test(`Bilibili replacement stays silent after pause and rescan: ${transition}`, async ({
      context,
      scenarioServer,
    }) => {
      const page = await context.newPage()
      await page.goto(`${scenarioServer.originA}/archetypes/blank.html`)
      await page.evaluate(
        async (src) => {
          const wrap = document.createElement('div')
          wrap.className = 'bpx-player-video-wrap'
          const old = document.createElement('video')
          old.loop = true
          old.src = src
          wrap.append(old)
          document.body.append(wrap)
          await old.play()
        },
        scenarioServer.wavUrl(scenarioServer.originA, { lufs: -22 }),
      )
      const level = async () => {
        const sample = await measurePageAudio(page, 250)
        expect(sample.sampleCount).toBeGreaterThan(0)
        return sample.rmsDbfs
      }
      await expect.poll(level).toBeGreaterThan(-50)
      await page.evaluate(
        async (src) => {
          const old = document.querySelector('video')!
          old.classList.add('bpx-player-seamless-replacement')
          const next = document.createElement('video')
          next.loop = true
          next.src = src
          old.after(next)
          await next.play()
        },
        scenarioServer.wavUrl(scenarioServer.originA, { lufs: -22, seed: 73 }),
      )
      await expect.poll(level).toBeGreaterThan(-50)
      await page.evaluate(() => document.querySelectorAll('video')[1]!.pause())
      await expect.poll(level).toBeLessThan(-90)
      await page.evaluate((transition) => {
        const [old, next] = document.querySelectorAll('video')
        if (transition === 'remove marker') old!.className = ''
        else {
          next!.removeAttribute('src')
          next!.load()
        }
        document.body.append(document.createElement('span'))
      }, transition)
      // Sample a sustained window. A poll could pass before a stale graph wakes.
      const paused = await measurePageAudio(page, 900)
      expect(paused.sampleCount).toBeGreaterThan(0)
      expect(paused.rmsDbfs).toBeLessThan(-90)
      await page.evaluate(
        async (src) => {
          const next = document.querySelectorAll('video')[1]!
          if (!next.hasAttribute('src')) next.src = src
          await next.play()
        },
        scenarioServer.wavUrl(scenarioServer.originA, { lufs: -22, seed: 73 }),
      )
      await expect.poll(level).toBeGreaterThan(-50)
      await page.evaluate(() => document.querySelectorAll('video')[1]!.pause())
      await expect.poll(level).toBeLessThan(-90)
    })
  }

  test('Bilibili live keeps the host gain across a quiet break and quality switch', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    const page = await context.newPage()
    // Only the address exercises site selection. Serve all content locally.
    const url = 'https://live.bilibili.com/12345'
    await page.route('https://live.bilibili.com/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (path === '/12345') {
        return route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><video loop src="/host.wav"></video>',
        })
      }
      if (!path.endsWith('.wav')) return route.abort()
      const src = scenarioServer.wavUrl(scenarioServer.originA, {
        lufs: path === '/host.wav' ? -18 : -34,
      })
      return route.fulfill({ response: await context.request.get(src) })
    })
    await page.goto(url)
    const play = (src: string) =>
      page.evaluate(async (src) => {
        const player = document.querySelector('video')!
        player.src = src
        await player.play()
      }, src)
    const current = async () =>
      (await getState(context, extensionId)).tabs.find((t) => t.url === url)
    await play('/host.wav')
    await expect.poll(async () => (await current())?.blockCount).toBeGreaterThan(20)
    const initial = (await current())!.appliedGainDb
    expect(initial).toBeGreaterThan(1)
    for (const src of ['/quiet.wav', '/reloaded.wav']) {
      await play(src)
      await expect.poll(async () => (await current())?.blockCount).toBeLessThan(20)
      // Wait well beyond the normal 1.6 second pause release.
      await expect.poll(async () => (await current())?.blockCount).toBeGreaterThan(40)
      const tab = (await current())!
      expect(tab.shortTerm).toBeLessThan(-30)
      expect(tab.lockedGainDb).toBeNull()
      expect(Math.abs(tab.appliedGainDb - initial)).toBeLessThan(1)
    }
    await play('/host.wav')
    await expect.poll(async () => (await current())?.shortTerm).toBeGreaterThan(-22)
    expect(Math.abs((await current())!.appliedGainDb - initial)).toBeLessThan(1)
  })

  test('power, tab bypass and site exclusion each restore the original level after a deep cut', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    // Isolate gain from peak limiting. A cut > 10 dB exceeds even the maximum
    // single slew step, so the test cannot accidentally pass on a slow runner.
    const send = (message: Parameters<typeof sendSwMessage>[2]) =>
      sendSwMessage(context, extensionId, message)
    await send({ type: 'SET_LIMITER_SETTINGS', settings: { enabled: false } })
    await send({ type: 'SET_ENABLED', enabled: false })
    await send({ type: 'SET_TARGET_LUFS', targetLufs: -26 })
    const page = await context.newPage()
    const url = `${scenarioServer.originA}/archetypes/standard.html?signal=sine&lufs=-8&dur=20`
    await page.goto(url)
    const tab = async () => (await getState(context, extensionId)).tabs.find((t) => t.url === url)
    await expect.poll(async () => (await tab())?.blockCount).toBeGreaterThan(5)
    const tabId = (await tab())!.tabId
    const level = async () => {
      const sample = await measurePageAudio(page, 240)
      expect(sample.sampleCount).toBeGreaterThan(0)
      return sample.rmsDbfs
    }
    const baseline = await level()
    expect(baseline).toBeGreaterThan(-15)
    const power = (enabled: boolean) => send({ type: 'SET_ENABLED', enabled })
    const toggleTab = () => send({ type: 'TOGGLE_BALANCE', tabId })
    const toggleSite = () => send({ type: 'TOGGLE_SITE_RULE', hostname: new URL(url).hostname })
    await power(true)
    const expectCut = () => expect.poll(level).toBeLessThan(baseline - 16)
    await expectCut()
    for (const [bypass, resume] of [
      [() => power(false), () => power(true)],
      [toggleTab, toggleTab],
      [toggleSite, toggleSite],
    ] as const) {
      await bypass()
      expect((await tab())!.appliedGainDb).toBe(0)
      // Allow the short click-free ramp, but not a long series of heartbeats.
      await page.waitForTimeout(250)
      expect(Math.abs((await level()) - baseline)).toBeLessThan(0.2)
      await resume()
      await expectCut()
    }
  })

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
