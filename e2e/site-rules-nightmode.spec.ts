import { expect, getState, sendSwMessage, test } from './fixtures'

test.describe('Site rules (exact + subdomain), Night Mode, and per-tab bypass', () => {
  test('domain rules match exact and subdomains cleanly on localhost / sub.localhost', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    const rootPage = await context.newPage()
    const subPage = await context.newPage()

    await rootPage.goto(
      `${scenarioServer.localhostA}/archetypes/standard.html?signal=pink&lufs=-26&dur=12&seed=1`,
    )
    await subPage.goto(
      `${scenarioServer.subLocalhostA}/archetypes/standard.html?signal=pink&lufs=-26&dur=12&seed=2`,
    )

    // Initially neither is site-disabled and both boost.
    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const r = st.tabs.find((t) => t.hostname === 'localhost')
          const s = st.tabs.find((t) => t.hostname === 'sub.localhost')
          return Boolean(
            r &&
              s &&
              !r.siteDisabled &&
              !s.siteDisabled &&
              r.appliedGainDb > 4 &&
              s.appliedGainDb > 4,
          )
        },
        { timeout: 25_000, intervals: [300] },
      )
      .toBe(true)

    // Blacklist sub.localhost only -> subPage bypasses (0 dB), rootPage keeps balancing.
    await sendSwMessage(context, extensionId, {
      type: 'SET_SITE_RULES',
      rules: [{ hostname: 'sub.localhost' }],
    })
    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const r = st.tabs.find((t) => t.hostname === 'localhost')
          const s = st.tabs.find((t) => t.hostname === 'sub.localhost')
          return Boolean(
            r &&
              s &&
              !r.siteDisabled &&
              r.appliedGainDb > 4 &&
              s.siteDisabled === true &&
              Math.abs(s.appliedGainDb) < 0.05,
          )
        },
        { timeout: 15_000, intervals: [250] },
      )
      .toBe(true)

    // Blacklist parent domain 'localhost' -> matches both localhost AND sub.localhost.
    await sendSwMessage(context, extensionId, {
      type: 'SET_SITE_RULES',
      rules: [{ hostname: 'localhost' }],
    })
    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const r = st.tabs.find((t) => t.hostname === 'localhost')
          const s = st.tabs.find((t) => t.hostname === 'sub.localhost')
          return Boolean(
            r?.siteDisabled === true &&
              s?.siteDisabled === true &&
              Math.abs(r.appliedGainDb) < 0.05 &&
              Math.abs(s.appliedGainDb) < 0.05,
          )
        },
        { timeout: 15_000, intervals: [250] },
      )
      .toBe(true)

    // Clean up rules and verify per-tab bypass independently.
    await sendSwMessage(context, extensionId, { type: 'SET_SITE_RULES', rules: [] })
    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const r = st.tabs.find((t) => t.hostname === 'localhost')
          return r && !r.siteDisabled && r.appliedGainDb > 4 ? r.tabId : null
        },
        { timeout: 15_000, intervals: [250] },
      )
      .toEqual(expect.any(Number))

    const stNow = await getState(context, extensionId)
    const rootTab = stNow.tabs.find((t) => t.hostname === 'localhost')!
    await sendSwMessage(context, extensionId, { type: 'TOGGLE_BALANCE', tabId: rootTab.tabId })

    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const r = st.tabs.find((t) => t.tabId === rootTab.tabId)
          const s = st.tabs.find((t) => t.hostname === 'sub.localhost')
          return Boolean(
            r &&
              s &&
              r.balanceEnabled === false &&
              Math.abs(r.appliedGainDb) < 0.05 &&
              s.balanceEnabled === true &&
              s.appliedGainDb > 4,
          )
        },
        { timeout: 15_000, intervals: [250] },
      )
      .toBe(true)
  })

  test('Night Mode lowers effective target to -18 LUFS and restores prior target on disable', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    const page = await context.newPage()
    await page.goto(
      `${scenarioServer.originA}/archetypes/standard.html?signal=pink&lufs=-14&dur=12&seed=9`,
    )

    let normalGain = 0
    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const t = st.tabs.find((x) => x.url.includes('lufs=-14'))
          if (!t || t.blockCount < 8) return false
          normalGain = t.appliedGainDb
          return true
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBe(true)

    await sendSwMessage(context, extensionId, { type: 'SET_NIGHT_MODE', enabled: true })
    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const t = st.tabs.find((x) => x.url.includes('lufs=-14'))
          return Boolean(st.settings.nightMode && t && t.appliedGainDb <= normalGain - 2.5)
        },
        { timeout: 15_000, intervals: [250] },
      )
      .toBe(true)

    await sendSwMessage(context, extensionId, { type: 'SET_NIGHT_MODE', enabled: false })
    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const t = st.tabs.find((x) => x.url.includes('lufs=-14'))
          return Boolean(!st.settings.nightMode && t && t.appliedGainDb >= normalGain - 1.5)
        },
        { timeout: 15_000, intervals: [250] },
      )
      .toBe(true)
  })
})
