import type { BrowserContext } from '@playwright/test'

import { expect, getState, test } from './fixtures'

async function restartSwWithSeededStorage(
  context: BrowserContext,
  extensionId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const page = await context.newPage()
  await page.goto(`chrome-extension://${extensionId}/options.html`)
  await page.evaluate(async (data) => {
    await chrome.storage.local.clear()
    await chrome.storage.local.set(data)
  }, payload)
  await page.close()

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

  // Sending GET_STATE wakes SW cleanly, running loadSettings() + hydratePayload().
  await expect
    .poll(async () => (await getState(context, extensionId)).presets.length)
    .toBeGreaterThan(0)

  const inspectPage = await context.newPage()
  await inspectPage.goto(`chrome-extension://${extensionId}/options.html`)
  const stored = await inspectPage.evaluate(async () => chrome.storage.local.get(null))
  await inspectPage.close()
  return stored
}

test.describe('Storage schema migration and corruption recovery', () => {
  test('migrates legacy unversioned v0 and v3 storage payloads to __v: 4 preserving preferences', async ({
    context,
    extensionId,
  }) => {
    const v0Migrated = await restartSwWithSeededStorage(context, extensionId, {
      settings: { targetLufs: -21, enabled: true },
      limiter: { ratio: 30, thresholdDb: -2 },
    })
    expect(v0Migrated.__v).toBe(4)

    const st0 = await getState(context, extensionId)
    expect(st0.settings.targetLufs).toBe(-21)
    expect(st0.settings.enabled).toBe(true)
    expect(st0.limiter.ratio).toBeLessThanOrEqual(20)
    expect(st0.siteRuleMode).toBe('blacklist')
    expect(st0.presets.length).toBeGreaterThanOrEqual(2)

    const v3Migrated = await restartSwWithSeededStorage(context, extensionId, {
      __v: 3,
      settings: {
        enabled: true,
        targetLufs: -19,
        activePresetId: 'custom-pod',
        maxBoostDb: 16,
        maxCutDb: 40,
        responseSpeed: 'fast',
        strengthPct: 80,
      },
      presets: [{ id: 'custom-pod', name: 'Podcast', targetLufs: -19 }],
    })
    expect(v3Migrated.__v).toBe(4)

    const st3 = await getState(context, extensionId)
    expect(st3.settings.targetLufs).toBe(-19)
    expect(st3.settings.strengthPct).toBe(80)
    expect(st3.settings.responseSpeed).toBe('fast')
    expect(st3.settings.nightMode).toBe(false)
    expect(st3.presets.some((p) => p.name === 'Podcast')).toBe(true)
  })

  test('recovers cleanly from corrupt/malformed storage payloads without errors', async ({
    context,
    extensionId,
  }) => {
    const recovered = await restartSwWithSeededStorage(context, extensionId, {
      settings: { targetLufs: 'NaN', enabled: 'yes', strengthPct: 999 },
      limiter: { ratio: 100, attackMs: -5 },
      siteRuleMode: 'bogus',
      siteRules: [{ hostname: 'not valid host!!' }, { hostname: 'music.youtube.com' }],
    })
    expect(recovered.__v).toBe(4)

    const st = await getState(context, extensionId)
    expect(typeof st.settings.targetLufs).toBe('number')
    expect(Number.isFinite(st.settings.targetLufs)).toBe(true)
    expect(st.settings.enabled).toBe(true)
    expect(st.limiter.ratio).toBeLessThanOrEqual(20)
    expect(st.siteRuleMode).toBe('blacklist')
    expect(st.siteRules).toEqual([{ hostname: 'music.youtube.com' }])
  })
})
