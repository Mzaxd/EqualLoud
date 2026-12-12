import type { BrowserContext } from '@playwright/test'

import { expect, getState, sendSwMessage, test } from './fixtures'

async function killServiceWorker(context: BrowserContext): Promise<void> {
  const probe = await context.newPage()
  const session = await context.newCDPSession(probe)
  const { targetInfos } = (await session.send('Target.getTargets' as never)) as {
    targetInfos: Array<{ targetId: string; type: string; url: string }>
  }
  const sw = targetInfos.find(
    (t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'),
  )
  if (!sw) throw new Error('service worker target not found')
  await session.send('Target.closeTarget' as never, { targetId: sw.targetId } as never)
  await session.detach()
  await probe.close()
}

test.describe('Lifecycle chaos (tab storms, SW restart mid-playback, rapid toggles)', () => {
  test('6-tab storm cleans up rapid closes and reloads surviving tabs without zombie entries', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    test.setTimeout(90_000)
    const pages = await Promise.all(
      [1, 2, 3, 4, 5, 6].map(async (i) => {
        const p = await context.newPage()
        await p.goto(
          `${scenarioServer.originA}/archetypes/standard.html?signal=pink&lufs=${-28 + i * 3}&dur=12&seed=${i}`,
        )
        return p
      }),
    )

    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          return st.tabs.filter((t) => t.url.includes('standard.html')).length
        },
        { timeout: 25_000, intervals: [300] },
      )
      .toBe(6)

    // Rapidly close 4 tabs and reload 1 survivor.
    await Promise.all(pages.slice(0, 4).map((p) => p.close()))
    await pages[4]!.reload()

    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const active = st.tabs.filter((t) => t.url.includes('standard.html'))
          return active.length === 2 && active.every((t) => t.isCapturing && t.blockCount >= 4)
        },
        { timeout: 25_000, intervals: [300] },
      )
      .toBe(true)
  })

  test('mid-playback Service Worker restart and rapid power/target toggles settle consistently', async ({
    context,
    extensionId,
    scenarioServer,
  }) => {
    test.setTimeout(90_000)
    const page = await context.newPage()
    await page.goto(
      `${scenarioServer.originA}/archetypes/standard.html?signal=pink&lufs=-26&dur=14&seed=77`,
    )

    let preKillBlocks = 0
    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const tab = st.tabs.find((t) => t.url.includes('seed=77'))
          if (!tab || tab.blockCount < 6) return false
          preKillBlocks = tab.blockCount
          return true
        },
        { timeout: 20_000, intervals: [250] },
      )
      .toBe(true)

    await killServiceWorker(context)
    // Wake the SW and wait for re-registration + continued accumulation.
    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          const tab = st.tabs.find((t) => t.url.includes('seed=77'))
          return Boolean(tab && tab.blockCount > preKillBlocks && tab.appliedGainDb > 3)
        },
        { timeout: 25_000, intervals: [300] },
      )
      .toBe(true)

    // 10 rapid power + target toggles during playback must converge to the last write.
    for (let i = 0; i < 10; i++) {
      const enabled = i % 2 === 1
      await sendSwMessage(context, extensionId, { type: 'SET_ENABLED', enabled })
      await sendSwMessage(context, extensionId, {
        type: 'SET_TARGET_LUFS',
        targetLufs: i % 2 === 0 ? -24 : -18,
      })
    }

    await expect
      .poll(
        async () => {
          const st = await getState(context, extensionId)
          return { enabled: st.settings.enabled, targetLufs: st.settings.targetLufs }
        },
        { timeout: 10_000, intervals: [200] },
      )
      .toEqual({ enabled: true, targetLufs: -18 })
  })
})
