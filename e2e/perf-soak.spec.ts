import type { CDPSession } from '@playwright/test'

import {
  expect,
  getPageAudioTap,
  getState,
  measurePageAudio,
  sendSwMessage,
  test,
} from './fixtures'

async function getJsHeapMb(cdp: CDPSession): Promise<number> {
  const { metrics } = await cdp.send('Performance.getMetrics')
  const used = metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0
  return used / (1024 * 1024)
}

test.describe('Performance & memory soak', () => {
  test('20s active playback soak with DOM mutations and target sweeps keeps heap and AudioContext count bounded', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    test.setTimeout(60_000)
    const page = await context.newPage()
    const cdp = await context.newCDPSession(page)
    await cdp.send('Performance.enable')

    await page.goto(
      `${scenarioServer.originA}/archetypes/standard.html?signal=pink&lufs=-24&dur=12&seed=55`,
    )

    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const t = st.tabs.find((tab) => tab.url.includes('seed=55'))
          return t?.blockCount ?? 0
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBeGreaterThanOrEqual(6)

    const startHeapMb = await getJsHeapMb(cdp)

    // 20-second soak (10 x 2s ticks) with alternating targets and minor DOM activity.
    for (let i = 0; i < 10; i++) {
      await sendSwMessage(context, extensionId, {
        type: 'SET_TARGET_LUFS',
        targetLufs: i % 2 === 0 ? -14 : -20,
      })
      await page.evaluate((idx) => {
        const marker = document.getElementById('soak-marker') ?? document.createElement('div')
        marker.id = 'soak-marker'
        marker.textContent = `tick-${idx}`
        document.body.appendChild(marker)
      }, i)
      await new Promise((r) => setTimeout(r, 2_000))
    }

    const endHeapMb = await getJsHeapMb(cdp)
    const tap = await getPageAudioTap(page)
    const out = await measurePageAudio(page, 600)

    expect(endHeapMb - startHeapMb).toBeLessThan(40)
    expect(tap.contextCount).toBeLessThanOrEqual(2)
    expect(out.rmsDbfs).toBeGreaterThan(-45)

    await cdp.detach().catch(() => {})
  })

  test('non-media heavy SPA soak allocates zero AudioContexts', async ({
    context,
    scenarioServer,
  }) => {
    const page = await context.newPage()
    await page.goto(`${scenarioServer.originA}/archetypes/heavy-non-media-spa.html`)

    for (let i = 0; i < 15; i++) {
      await page.evaluate(() => {
        ;(window as unknown as { __churnDom: (n: number) => void }).__churnDom(200)
      })
      await new Promise((r) => setTimeout(r, 150))
    }

    const tap = await getPageAudioTap(page)
    expect(tap.contextCount).toBe(0)
  })
})
