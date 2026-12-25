import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

import type { TabState } from '@/messages/protocol'
import { clearLogs } from '@/utils/logger'

// Holds the onConnect callback background.ts registered at module load. Lives
// at module scope (not inside createChromeMock) because beforeEach rebuilds the
// chrome mock every test, yet background.ts is a cached module that only runs
// its top-level onConnect.addListener once — so a per-mock capture would be
// empty for every test after the first. Keeping it here gives every test a
// stable handle to simulate a popup Port connecting.
let onConnectHandler: ((port: unknown) => void) | undefined

function createChromeMock() {
  return {
    runtime: {
      onMessage: { addListener: vi.fn() },
      onInstalled: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      // The popup Port listener; background.ts registers onConnect on load.
      // addListener stashes the handler in the module-scope `onConnectHandler`
      // so any test can simulate a popup connecting regardless of mock state.
      onConnect: {
        addListener: vi.fn((cb: (port: unknown) => void) => {
          onConnectHandler = cb
        }),
      },
    },
    tabs: {
      onRemoved: { addListener: vi.fn() },
      onUpdated: { addListener: vi.fn() },
      onReplaced: { addListener: vi.fn() },
      get: vi.fn().mockResolvedValue({ id: 1, title: 'Tab', url: 'https://example.com' }),
      // scanTabs calls chrome.tabs.query on SW wake-up; must be mocked or the
      // startup self-heal path silently throws and is never exercised.
      query: vi.fn().mockResolvedValue([]),
      sendMessage: vi.fn().mockResolvedValue(undefined),
    },
    storage: {
      local: {
        get: vi.fn().mockResolvedValue({}),
        set: vi.fn().mockResolvedValue(undefined),
      },
      // session mirrors the logger ring buffer across SW sleep. Defaults to an
      // empty object so loadLogs() reads nothing and the buffer starts clean.
      session: {
        get: vi.fn().mockResolvedValue({}),
        set: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
      },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    action: {
      setBadgeText: vi.fn().mockResolvedValue(undefined),
      setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined),
    },
    alarms: {
      create: vi.fn(),
      onAlarm: { addListener: vi.fn() },
    },
  }
}

describe('background service worker (EqualLoud coordinator)', () => {
  let background: typeof import('@/background')
  let chrome: ReturnType<typeof createChromeMock>

  beforeEach(async () => {
    vi.clearAllMocks()
    vi.stubGlobal('chrome', (chrome = createChromeMock()))
    vi.useFakeTimers()
    // The logger buffer is a module singleton shared across tests; reset it so
    // one test's entries don't leak into another's GET_LOGS assertions.
    clearLogs()
    background = await import('@/background')
    background.resetState()
    // Drain the loadSettings()/loadLogs() promise chain triggered by resetState.
    await vi.runOnlyPendingTimersAsync()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function seedTab(overrides: Partial<TabState> & { tabId: number }): TabState {
    return background.seedTab(overrides)
  }

  // --- balance decision drives SET_GAIN to the content script ----------------

  it('applies balanced gain to the content script when LUFS_REPORT arrives', async () => {
    seedTab({ tabId: 1, shortTerm: -20, blockCount: 50, maxGainDb: 24 })

    await background.handleMessage(
      { type: 'LUFS_REPORT', tabId: 1, shortTerm: -20, blockCount: 50 },
      { tab: { id: 1 } } as chrome.runtime.MessageSender,
    )

    // default target -14; -14 - (-20) = +6 dB
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 1, gainDb: 6 }),
    )
  })

  it('uses sender.tab.id as the authoritative tab id (content sends -1)', async () => {
    await background.handleMessage(
      { type: 'MEDIA_ATTACHED', tabId: -1, title: 'YT', url: 'https://youtube.com' },
      { tab: { id: 42 } } as chrome.runtime.MessageSender,
    )
    // GET_STATE after attach should list the tab under id 42.
    const state = (await background.handleMessage({ type: 'GET_STATE' })) as {
      tabs: TabState[]
    }
    expect(state.tabs.find((t) => t.tabId === 42)).toBeTruthy()
  })

  it('drives a too-few-samples tab to unity gain (no stale-gain freeze)', async () => {
    seedTab({ tabId: 2, shortTerm: -20, blockCount: 1, maxGainDb: 24 })
    ;(chrome.tabs.sendMessage as ReturnType<typeof vi.fn>).mockClear()

    await background.handleMessage(
      { type: 'LUFS_REPORT', tabId: 2, shortTerm: -20, blockCount: 0 },
      { tab: { id: 2 } } as chrome.runtime.MessageSender,
    )

    // computeBalanceGains now emits a unity decision for below-MIN_BLOCKS tabs
    // so a jittery primary (Reels/Douyin) can't freeze the GainNode at a stale
    // gain forever.
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      2,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 2, gainDb: 0 }),
    )
  })

  // --- settings persistence across SW restarts --------------------------------

  it('restores target LUFS from storage when the worker wakes', async () => {
    chrome.storage.local.get.mockResolvedValue({
      settings: { enabled: true, targetLufs: -20 },
    })
    background.resetState()
    await vi.runOnlyPendingTimersAsync()

    const state = (await background.handleMessage({ type: 'GET_STATE' })) as {
      settings: { targetLufs: number }
    }
    expect(state.settings.targetLufs).toBe(-20)
  })

  // --- SET_TARGET_LUFS applies immediately ------------------------------------

  it('rebalances immediately when SET_TARGET_LUFS changes', async () => {
    seedTab({ tabId: 3, shortTerm: -14, blockCount: 50, maxGainDb: 24 })

    await background.handleMessage({ type: 'SET_TARGET_LUFS', targetLufs: -30 })

    // -30 - (-14) = -16 dB
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      3,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 3, gainDb: -16 }),
    )
  })

  it('clamps SET_TARGET_LUFS into the [−36, −6] slider range', async () => {
    await background.handleMessage({ type: 'SET_TARGET_LUFS', targetLufs: -50 })

    const state = (await background.handleMessage({ type: 'GET_STATE' })) as {
      settings: { targetLufs: number }
    }
    expect(state.settings.targetLufs).toBe(-36)
  })

  // --- per-tab balance bypass (A/B toggle) ------------------------------------

  it('pushes unity gain (0 dB) to a tab whose balance is toggled off', async () => {
    seedTab({ tabId: 4, shortTerm: -20, blockCount: 50, maxGainDb: 24 })

    await background.handleMessage({ type: 'TOGGLE_BALANCE', tabId: 4 })

    // Bypass is expressed as unity gain via the standard SET_GAIN channel —
    // no separate SET_MUTED message. The SW drives the content graph to 0 dB.
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      4,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 4, gainDb: 0, mode: 'bypass' }),
    )
  })

  it('re-applies the computed gain when balance is toggled back on', async () => {
    const t = seedTab({ tabId: 7, shortTerm: -20, blockCount: 50, maxGainDb: 24 })
    t.balanceEnabled = false

    await background.handleMessage({ type: 'TOGGLE_BALANCE', tabId: 7 })

    // -14 - (-20) = +6 dB — back to balancing.
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 7, gainDb: 6, mode: 'adaptive' }),
    )
  })

  // --- disable restores unity gain --------------------------------------------

  it('restores unity gain on every tab when disabled', async () => {
    seedTab({ tabId: 5, shortTerm: -30, blockCount: 50, appliedGainDb: 12, maxGainDb: 24 })

    await background.handleMessage({ type: 'SET_ENABLED', enabled: false })

    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      5,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 5, gainDb: 0, mode: 'bypass' }),
    )
  })

  it('distinguishes adaptive unity, a zero dB lock and explicit bypass', async () => {
    seedTab({ tabId: 56, shortTerm: -14 })
    const expectMode = (mode: string) => {
      expect(chrome.tabs.sendMessage).toHaveBeenLastCalledWith(
        56,
        expect.objectContaining({ type: 'SET_GAIN', gainDb: 0, mode }),
      )
    }
    await background.handleMessage({ type: 'SET_ENABLED', enabled: true })
    expectMode('adaptive')
    await background.handleMessage({ type: 'TOGGLE_TAB_LOCK', tabId: 56 })
    expectMode('locked')
    await background.handleMessage({ type: 'SET_ENABLED', enabled: false })
    expectMode('bypass')
    await background.handleMessage({ type: 'SET_ENABLED', enabled: true })
    expectMode('locked')
  })

  // --- TAB_UNLOAD drops the tab -----------------------------------------------

  it('drops a tab on TAB_UNLOAD', async () => {
    seedTab({ tabId: 6 })
    await background.handleMessage({ type: 'TAB_UNLOAD', tabId: 6 }, {
      tab: { id: 6 },
    } as chrome.runtime.MessageSender)
    const state = (await background.handleMessage({ type: 'GET_STATE' })) as {
      tabs: TabState[]
    }
    expect(state.tabs.find((t) => t.tabId === 6)).toBeUndefined()
  })

  // --- SW recovery: don't blip a tab back to 0 dB after sleep ----------------
  //
  // When the SW wakes from sleep its in-memory `tabs` Map is empty. The content
  // script's PING reply carries the gain it currently has applied so the SW can
  // seed `appliedGainDb` and echo it back instead of forcing a unity (0 dB)
  // decision on a cold tab — which would briefly restore full volume.

  it("echoes the content script's last gain on recovery instead of 0 dB", async () => {
    // Empty Map ⇒ simulate SW just woke. Tab 9 reports it was held at -8 dB.
    ;(chrome.tabs.sendMessage as ReturnType<typeof vi.fn>).mockClear()

    await background.handleMessage(
      {
        type: 'MEDIA_ATTACHED',
        tabId: -1,
        title: 'Loud',
        url: 'https://yt.com',
        appliedGainDb: -8,
      },
      { tab: { id: 9 } } as chrome.runtime.MessageSender,
    )

    // The recovered gain (-8 dB) must be echoed immediately so the GainNode
    // stays put. Crucially, no 0 dB decision should be emitted.
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      9,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 9, gainDb: -8 }),
    )
    const sent = (chrome.tabs.sendMessage as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => c[1] as { type: string; gainDb?: number },
    )
    const setGains = sent.filter((m) => m.type === 'SET_GAIN')
    expect(setGains.every((m) => m.gainDb !== 0)).toBe(true)

    // And the tab's persisted state should carry the seeded gain.
    const state = (await background.handleMessage({ type: 'GET_STATE' })) as {
      tabs: TabState[]
    }
    expect(state.tabs.find((t) => t.tabId === 9)?.appliedGainDb).toBe(-8)
  })

  it('still rebalances a known tab on MEDIA_ATTACHED (no cold-recovery path)', async () => {
    // Tab 10 already exists (primary switch on a live SW). MEDIA_ATTACHED here
    // is NOT a recovery, so the SW should run maybeBalance() as before rather
    // than blindly echoing whatever gain the CS reports.
    seedTab({ tabId: 10, shortTerm: -20, blockCount: 50, appliedGainDb: -8, maxGainDb: 24 })
    ;(chrome.tabs.sendMessage as ReturnType<typeof vi.fn>).mockClear()

    await background.handleMessage(
      { type: 'MEDIA_ATTACHED', tabId: 10, title: 'YT', url: 'https://yt.com', appliedGainDb: -8 },
      { tab: { id: 10 } } as chrome.runtime.MessageSender,
    )

    // -14 (default target) - (-20) = +6 dB — the recomputed decision, not the
    // echoed -8 dB. Confirms the recovery shortcut only fires for missing tabs.
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      10,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 10, gainDb: 6 }),
    )
  })

  it('falls back to the 0 dB path for an older content script (no appliedGainDb)', async () => {
    // Legacy CS that doesn't send appliedGainDb. The SW must not break; it
    // creates the tab and runs maybeBalance() (which yields 0 dB for a cold
    // tab) — i.e. the original pre-fix behaviour, preserving compatibility.
    ;(chrome.tabs.sendMessage as ReturnType<typeof vi.fn>).mockClear()

    await background.handleMessage(
      { type: 'MEDIA_ATTACHED', tabId: -1, title: 'Old', url: 'https://yt.com' },
      { tab: { id: 11 } } as chrome.runtime.MessageSender,
    )

    // Tab exists with default appliedGainDb: 0.
    const state = (await background.handleMessage({ type: 'GET_STATE' })) as {
      tabs: TabState[]
    }
    expect(state.tabs.find((t) => t.tabId === 11)?.appliedGainDb).toBe(0)
  })

  // --- Diagnostic logs (logger ring buffer) ----------------------------------

  it('GET_LOGS returns the buffered entries', async () => {
    // Produce a warning by forcing the SW to log one. scanTabs failure path
    // calls log.error('initial scan failed'); we instead drive a direct path:
    // an error inside handleNotification's MEDIA_ATTACHED with a missing sender
    // is a no-op, so seed a log via the unhandled-rejection-free route — just
    // send a MEDIA_ATTACHED then a TOGGLE_BALANCE which logs nothing. Instead,
    // assert the empty-buffer contract here and the round-trip in the next test.
    const empty = (await background.handleMessage({ type: 'GET_LOGS' })) as {
      entries: unknown[]
    }
    expect(Array.isArray(empty.entries)).toBe(true)
    // A freshly-reset SW (clearLogs in beforeEach) reports nothing yet.
    expect(empty.entries).toHaveLength(0)
  })

  it('CLEAR_LOGS empties the buffer and removes the session mirror', async () => {
    // Seed the buffer indirectly: a LUFS_REPORT on an unknown tab triggers the
    // recovery branch (ensureTab) but no error. Instead, we verify the clear
    // contract directly — CLEAR_LOGS must (a) return { cleared: true } and
    // (b) call storage.session.remove('elogs') so the sleep-mirror is wiped too.
    const resp = (await background.handleMessage({ type: 'CLEAR_LOGS' })) as {
      cleared?: boolean
    }
    expect(resp).toEqual({ cleared: true })
    expect(chrome.storage.session.remove).toHaveBeenCalledWith('elogs')

    // And a subsequent GET_LOGS confirms the buffer is empty.
    const after = (await background.handleMessage({ type: 'GET_LOGS' })) as {
      entries: unknown[]
    }
    expect(after.entries).toHaveLength(0)
  })

  it('restores the log buffer from storage.session after resetState (SW wake)', async () => {
    // Simulate a pre-sleep buffer persisted to session. The next resetState
    // (mirroring a SW wake) must reload it so the popup can still export the
    // history that preceded the sleep.
    const stored = [{ ts: 1, level: 'warn', scope: 'sw', msg: 'pre-sleep-warn' }]
    chrome.storage.session.get.mockResolvedValue({ elogs: stored })

    background.resetState()
    await vi.runOnlyPendingTimersAsync() // drain loadLogs()

    const resp = (await background.handleMessage({ type: 'GET_LOGS' })) as {
      entries: { msg: string }[]
    }
    expect(resp.entries.map((e) => e.msg)).toContain('pre-sleep-warn')
  })

  // --- Popup push: LUFS_REPORT must always stream to the popup ----------------
  //
  // Regression guard for the "live meter stays empty" bug. The popup's loudness
  // meter binds to `tab.shortTerm`, whose ONLY continuous source is the ~10 Hz
  // LUFS_REPORT heartbeat. pushStateToPopups() used to fire only at the tail of
  // balanceOnce(), which maybeBalance() short-circuits whenever the
  // BALANCE_THROTTLE_MS window (100 ms) hasn't elapsed — the SAME period as the
  // heartbeat. So most reports updated shortTerm in memory but never reached the
  // popup, freezing the meter (showed empty/black) until an untimed push (a
  // setting change, MEDIA_ATTACHED) happened to arrive.

  /** Build a fake popup Port and register it with the SW as if it just opened. */
  function connectPopup(): {
    port: { name: string; postMessage: ReturnType<typeof vi.fn> }
    sent: () => { type: string }[]
  } {
    const port = {
      name: 'equalloud-popup',
      postMessage: vi.fn(),
      onDisconnect: { addListener: vi.fn() },
    }
    // Use the module-scope handler captured at background.ts load time.
    onConnectHandler!(port)
    const sent = () => (port.postMessage as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
    return { port, sent }
  }

  it('pushes state to the popup on every LUFS_REPORT even when balance is throttled', async () => {
    seedTab({ tabId: 12, shortTerm: -30, blockCount: 50, maxGainDb: 24 })
    const { sent } = connectPopup()
    // Drain the cold-start snapshot pushed on connect.
    ;(chrome.tabs.sendMessage as ReturnType<typeof vi.fn>).mockClear()
    const initialPushCount = sent().length

    // First report runs balance (not throttled) and pushes. balanceOnce() is
    // fire-and-forget inside maybeBalance(), so await a microtask flush for its
    // trailing pushStateToPopups() to land.
    await background.handleMessage(
      { type: 'LUFS_REPORT', tabId: 12, shortTerm: -25, blockCount: 51 },
      { tab: { id: 12 } } as chrome.runtime.MessageSender,
    )
    await vi.runAllTimersAsync()
    expect(sent().length).toBeGreaterThan(initialPushCount)

    // Second report arrives within the 100 ms throttle window. balance is
    // skipped, but the popup's meter must STILL see the fresh shortTerm —
    // otherwise the live meter freezes (the reported bug).
    const beforeSecond = sent().length
    await background.handleMessage(
      { type: 'LUFS_REPORT', tabId: 12, shortTerm: -18, blockCount: 52 },
      { tab: { id: 12 } } as chrome.runtime.MessageSender,
    )
    await vi.runAllTimersAsync()
    expect(sent().length).toBeGreaterThan(beforeSecond)
    const lastPush = sent()[sent().length - 1] as unknown as { tabs: TabState[] }
    expect(lastPush.tabs.find((t) => t.tabId === 12)?.shortTerm).toBe(-18)
  })

  // --- Pro settings (2.1): user boost/cut caps reach the decision -------------

  it('caps a boost at the user max-boost setting and rebalances immediately', async () => {
    seedTab({ tabId: 20, shortTerm: -50, blockCount: 50, maxGainDb: 24 })

    await background.handleMessage({ type: 'SET_PRO_SETTINGS', maxBoostDb: 6 })

    // raw = -14 - (-50) = +36; user cap 6 wins over both the tab bound and raw.
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      20,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 20, gainDb: 6 }),
    )
  })

  it('caps an attenuation at the user max-cut setting', async () => {
    seedTab({ tabId: 21, shortTerm: 0, blockCount: 50, maxGainDb: 24 })

    await background.handleMessage({ type: 'SET_PRO_SETTINGS', maxCutDb: 6 })

    // raw = -14 - 0 = -14 dB cut; user cut cap 6 limits it to -6.
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      21,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 21, gainDb: -6 }),
    )
  })

  it('clamps out-of-range pro settings before persisting', async () => {
    const resp = (await background.handleMessage({
      type: 'SET_PRO_SETTINGS',
      maxBoostDb: 99,
      maxCutDb: -5,
    })) as { settings: { maxBoostDb: number; maxCutDb: number } }
    expect(resp.settings.maxBoostDb).toBe(24)
    expect(resp.settings.maxCutDb).toBe(0)
    expect(chrome.storage.local.set).toHaveBeenCalledWith(
      expect.objectContaining({
        settings: expect.objectContaining({ maxBoostDb: 24, maxCutDb: 0 }),
      }),
    )
  })

  it('softens corrections with the strength percentage', async () => {
    seedTab({ tabId: 22, shortTerm: -30, blockCount: 50, maxGainDb: 24 })

    await background.handleMessage({ type: 'SET_PRO_SETTINGS', strengthPct: 50 })

    // raw = -14 - (-30) = +16 → 50% = +8.
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      22,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 22, gainDb: 8 }),
    )
  })

  it('broadcasts SET_CONFIG with the tier scale when reaction speed changes', async () => {
    seedTab({ tabId: 23, shortTerm: -14, blockCount: 50, maxGainDb: 24 })
    ;(chrome.tabs.sendMessage as ReturnType<typeof vi.fn>).mockClear()

    const resp = (await background.handleMessage({
      type: 'SET_PRO_SETTINGS',
      responseSpeed: 'slow',
    })) as { settings: { responseSpeed: string } }
    expect(resp.settings.responseSpeed).toBe('slow')
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      23,
      expect.objectContaining({ type: 'SET_CONFIG', responseScale: 2 }),
    )
  })

  it('coerces an invalid reaction-speed value to normal (wire not trusted)', async () => {
    const resp = (await background.handleMessage({
      type: 'SET_PRO_SETTINGS',
      responseSpeed: 'warp' as unknown as 'fast',
    })) as { settings: { responseSpeed: string } }
    expect(resp.settings.responseSpeed).toBe('normal')
  })

  // --- presets (2.1) -------------------------------------------------------------

  it('GET_STATE seeds the factory presets and current defaults', async () => {
    const state = (await background.handleMessage({ type: 'GET_STATE' })) as {
      presets: { id: string }[]
      settings: { activePresetId: string | null; maxBoostDb: number; maxCutDb: number }
    }
    expect(state.presets.map((p) => p.id)).toEqual(['streaming', 'broadcast'])
    expect(state.settings.activePresetId).toBe('streaming')
    expect(state.settings.maxBoostDb).toBe(24)
    expect(state.settings.maxCutDb).toBe(60)
  })

  it('sanitizes and persists a full-replace SET_PRESETS list', async () => {
    // Deliberately corrupt input: out-of-range value, unknown fields (the
    // never-shipped per-preset caps) and a null entry. The protocol type is
    // UserPreset[], so the garbage needs a cast to reach the SW's sanitizer.
    const garbage = [
      { id: 'mine', name: 'Evening', targetLufs: -20, maxBoostDb: 6 },
      { id: 'streaming', targetLufs: 999 }, // corrupt value → clamped to range
      null, // dropped
    ] as unknown as import('@/messages/protocol').UserPreset[]
    const resp = (await background.handleMessage({
      type: 'SET_PRESETS',
      presets: garbage,
    })) as { presets: { id: string; targetLufs: number; maxBoostDb?: number }[] }
    expect(resp.presets.map((p) => p.id)).toEqual(['mine', 'streaming'])
    expect(resp.presets[1]!.targetLufs).toBe(0)
    // Unknown per-preset cap fields were stripped, not stored.
    expect(resp.presets[0]!.maxBoostDb).toBeUndefined()
    expect(chrome.storage.local.set).toHaveBeenCalledWith(
      expect.objectContaining({ presets: expect.any(Array) }),
    )
  })

  it('APPLY_PRESET adopts the preset target and marks it active', async () => {
    seedTab({ tabId: 30, shortTerm: -14, blockCount: 50, maxGainDb: 24 })

    const resp = (await background.handleMessage({ type: 'APPLY_PRESET', id: 'broadcast' })) as {
      settings: { targetLufs: number; activePresetId: string | null }
    }
    expect(resp.settings.targetLufs).toBe(-23)
    expect(resp.settings.activePresetId).toBe('broadcast')
    // Forced rebalance with the new target: -23 - (-14) = -9 dB.
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      30,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 30, gainDb: -9 }),
    )
  })

  it('APPLY_PRESET with an unknown id is a no-op that still answers settings', async () => {
    const resp = (await background.handleMessage({ type: 'APPLY_PRESET', id: 'ghost' })) as {
      settings: { targetLufs: number; activePresetId: string | null }
    }
    expect(resp.settings.targetLufs).toBe(-14)
    expect(resp.settings.activePresetId).toBe('streaming')
  })

  it('SET_TARGET_LUFS writes the new target back into the active preset', async () => {
    await background.handleMessage({ type: 'SET_TARGET_LUFS', targetLufs: -30 })
    const state = (await background.handleMessage({ type: 'GET_STATE' })) as {
      presets: { id: string; targetLufs: number }[]
    }
    // Default active preset is 'streaming' — the drag rewrote its scenario.
    expect(state.presets.find((p) => p.id === 'streaming')?.targetLufs).toBe(-30)
  })

  it('SET_PRESETS deleting the active preset deselects without touching the target', async () => {
    await background.handleMessage({
      type: 'SET_PRESETS',
      presets: [{ id: 'only', name: 'Only', targetLufs: -18 }],
    })
    const state = (await background.handleMessage({ type: 'GET_STATE' })) as {
      settings: { targetLufs: number; activePresetId: string | null }
    }
    expect(state.settings.activePresetId).toBeNull()
    // The user keeps hearing what they configured — target survives.
    expect(state.settings.targetLufs).toBe(-14)
  })

  it('SET_PRESETS retuning the active preset follows it live', async () => {
    seedTab({ tabId: 31, shortTerm: -14, blockCount: 50, maxGainDb: 24 })

    await background.handleMessage({
      type: 'SET_PRESETS',
      presets: [
        { id: 'streaming', labelKey: 'preset.streaming', targetLufs: -20 },
        { id: 'broadcast', labelKey: 'preset.broadcast', targetLufs: -23 },
      ],
    })
    // Editing the ACTIVE preset's target (rename panel path) is heard now:
    // -20 - (-14) = -6 dB.
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      31,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 31, gainDb: -6 }),
    )
    const state = (await background.handleMessage({ type: 'GET_STATE' })) as {
      settings: { targetLufs: number; activePresetId: string | null }
    }
    expect(state.settings.targetLufs).toBe(-20)
    expect(state.settings.activePresetId).toBe('streaming')
  })

  it('restores a stored preset list and pro caps when the worker wakes', async () => {
    // What persistSettings/persistPresets actually write: version-tagged v2
    // storage. A wake must return exactly this, not a factory re-seed.
    chrome.storage.local.get.mockResolvedValue({
      __v: 2,
      settings: {
        enabled: true,
        targetLufs: -18,
        activePresetId: 'only-mine',
        maxBoostDb: 12,
        maxCutDb: 30,
      },
      presets: [
        // Carries the never-shipped cap fields (local dev builds) — sanitized
        // away on load without touching the target.
        { id: 'only-mine', name: 'Solo', targetLufs: -18, maxBoostDb: 12 },
      ],
    })
    background.resetState()
    await vi.runOnlyPendingTimersAsync()

    const state = (await background.handleMessage({ type: 'GET_STATE' })) as {
      presets: { id: string; maxBoostDb?: number }[]
      settings: { activePresetId: string | null; maxBoostDb: number; maxCutDb: number }
    }
    expect(state.presets.map((p) => p.id)).toEqual(['only-mine'])
    // The stale cap field was stripped by the sanitize-on-load pass.
    expect(state.presets[0]!.maxBoostDb).toBeUndefined()
    expect(state.settings.activePresetId).toBe('only-mine')
    expect(state.settings.maxBoostDb).toBe(12)
    expect(state.settings.maxCutDb).toBe(30)
  })

  it('persists the migrated payload alongside __v so legacy fields are not reloaded on next wake', async () => {
    chrome.storage.local.get.mockResolvedValue({
      __v: 1,
      settings: { enabled: true, targetLufs: -50 },
      limiter: {
        enabled: true,
        thresholdDb: -1,
        kneeDb: 0,
        ratio: 20,
        attackMs: 0.7,
        releaseMs: 150,
      },
    })
    chrome.storage.local.set.mockClear()

    background.resetState()
    await vi.runOnlyPendingTimersAsync()

    // Migration from v1 → v4 must write back the clamped targetLufs (-36) and
    // hydrated settings/limiter/presets/siteRules together with __v: 4.
    expect(chrome.storage.local.set).toHaveBeenCalledWith(
      expect.objectContaining({
        __v: 4,
        settings: expect.objectContaining({ targetLufs: -36, nightMode: false }),
        limiter: expect.objectContaining({ thresholdDb: -1 }),
        presets: expect.any(Array),
        siteRuleMode: 'blacklist',
        siteRules: [],
      }),
    )
  })

  // --- per-site rules (2.3) ---------------------------------------------------

  it('bypasses a blacklisted domain and restores balancing when removed', async () => {
    seedTab({
      tabId: 40,
      url: 'https://open.spotify.com/track/1',
      shortTerm: -22,
      blockCount: 50,
      maxGainDb: 24,
    })

    await background.handleMessage({ type: 'TOGGLE_SITE_RULE', hostname: 'spotify.com' })
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      40,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 40, gainDb: 0, mode: 'bypass' }),
    )
    ;(chrome.tabs.sendMessage as ReturnType<typeof vi.fn>).mockClear()
    await background.handleMessage({ type: 'TOGGLE_SITE_RULE', hostname: 'spotify.com' })
    // -14 - (-22) = +8 dB once removed from blacklist.
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      40,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 40, gainDb: 8 }),
    )
  })

  it('supports whitelist mode (only listed domains are balanced)', async () => {
    seedTab({ tabId: 41, url: 'https://youtube.com/watch?v=1', shortTerm: -20, blockCount: 50 })
    seedTab({ tabId: 42, url: 'https://bilibili.com/video/1', shortTerm: -20, blockCount: 50 })

    await background.handleMessage({
      type: 'SET_SITE_RULES',
      rules: [{ hostname: 'youtube.com' }],
    })
    ;(chrome.tabs.sendMessage as ReturnType<typeof vi.fn>).mockClear()
    await background.handleMessage({ type: 'SET_SITE_RULE_MODE', mode: 'whitelist' })

    // youtube.com allowed (+6 dB), bilibili.com excluded (0 dB).
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      41,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 41, gainDb: 6 }),
    )
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      42,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 42, gainDb: 0 }),
    )
  })

  // --- Night Mode overlay (2.3) -----------------------------------------------

  it('applies Night Mode overlay (-18 LUFS, fast) and restores user target when turned off', async () => {
    seedTab({ tabId: 43, shortTerm: -10, blockCount: 50, maxGainDb: 24 })

    await background.handleMessage({ type: 'SET_NIGHT_MODE', enabled: true })
    // Night Mode target is -18: -18 - (-10) = -8 dB; responseScale for fast is 0.5.
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      43,
      expect.objectContaining({ type: 'SET_CONFIG', target: -18, responseScale: 0.5 }),
    )
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      43,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 43, gainDb: -8 }),
    )
    ;(chrome.tabs.sendMessage as ReturnType<typeof vi.fn>).mockClear()
    await background.handleMessage({ type: 'SET_NIGHT_MODE', enabled: false })
    // User target (-14) was preserved: -14 - (-10) = -4 dB.
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      43,
      expect.objectContaining({ type: 'SET_GAIN', tabId: 43, gainDb: -4 }),
    )
  })

  it('reconciles Night Mode schedule and respects manual override until next boundary', async () => {
    const now = new Date()
    const curMinutes = now.getHours() * 60 + now.getMinutes()
    const startMinutes = (curMinutes - 30 + 1440) % 1440
    const endMinutes = (curMinutes + 60) % 1440

    const res = (await background.handleMessage({
      type: 'SET_NIGHT_SCHEDULE',
      schedule: { enabled: true, startMinutes, endMinutes },
    })) as { settings: { nightMode: boolean; nightSchedule?: { enabled: boolean } } }

    expect(res.settings.nightSchedule?.enabled).toBe(true)
    expect(res.settings.nightMode).toBe(true)

    const offRes = (await background.handleMessage({
      type: 'SET_NIGHT_MODE',
      enabled: false,
    })) as { settings: { nightMode: boolean; nightSchedule?: { overrideUntilMs?: number } } }

    expect(offRes.settings.nightMode).toBe(false)
    expect(typeof offRes.settings.nightSchedule?.overrideUntilMs).toBe('number')
  })

  // --- multi-frame isolation (all_frames: true, 2.3) --------------------------

  it('keeps the tab alive when a secondary iframe unloads while another frame is active', async () => {
    const tabId = 50
    await background.handleMessage(
      { type: 'MEDIA_ATTACHED', tabId: -1, title: 'Blog', url: 'https://blog.example.com' },
      {
        tab: { id: tabId, title: 'Blog', url: 'https://blog.example.com' },
        frameId: 0,
      } as chrome.runtime.MessageSender,
    )
    await background.handleMessage(
      { type: 'MEDIA_ATTACHED', tabId: -1, title: 'Ad', url: 'https://ads.example.com' },
      {
        tab: { id: tabId, title: 'Blog', url: 'https://blog.example.com' },
        frameId: 7,
      } as chrome.runtime.MessageSender,
    )

    // Secondary ad iframe unloads — tab must NOT be dropped.
    await background.handleMessage({ type: 'TAB_UNLOAD', tabId: -1 }, {
      tab: { id: tabId },
      frameId: 7,
    } as chrome.runtime.MessageSender)
    let state = (await background.handleMessage({ type: 'GET_STATE' })) as { tabs: TabState[] }
    expect(state.tabs.find((t) => t.tabId === tabId)).toBeTruthy()

    // Once the final frame unloads, the tab row is removed.
    await background.handleMessage({ type: 'TAB_UNLOAD', tabId: -1 }, {
      tab: { id: tabId },
      frameId: 0,
    } as chrome.runtime.MessageSender)
    state = (await background.handleMessage({ type: 'GET_STATE' })) as { tabs: TabState[] }
    expect(state.tabs.find((t) => t.tabId === tabId)).toBeUndefined()
  })

  it('propagates fallbackReason, monoMix/channelBalance, and clamps presets to [-36, -6]', async () => {
    const tabId = 51
    await background.handleMessage(
      {
        type: 'MEDIA_ATTACHED',
        tabId: -1,
        title: 'Netflix',
        url: 'https://www.netflix.com/watch/1',
        fallbackReason: 'drm',
      },
      {
        tab: { id: tabId, title: 'Netflix', url: 'https://www.netflix.com/watch/1' },
      } as chrome.runtime.MessageSender,
    )

    const state = (await background.handleMessage({ type: 'GET_STATE' })) as { tabs: TabState[] }
    expect(state.tabs.find((t) => t.tabId === tabId)?.fallbackReason).toBe('drm')

    const proRes = (await background.handleMessage({
      type: 'SET_PRO_SETTINGS',
      monoMix: true,
      channelBalance: 0.5,
    })) as { settings: { monoMix?: boolean; channelBalance?: number } }
    expect(proRes.settings.monoMix).toBe(true)
    expect(proRes.settings.channelBalance).toBe(0.5)

    // Preset target clamping uses [-36, -6], not [-60, 0].
    await background.handleMessage({
      type: 'SET_PRESETS',
      presets: [{ id: 'custom-low', name: 'TooQuiet', targetLufs: -50 }],
    })
    const applied = (await background.handleMessage({
      type: 'APPLY_PRESET',
      id: 'custom-low',
    })) as { settings: { targetLufs: number } }
    expect(applied.settings.targetLufs).toBe(-36)
  })

  it('pins tab gain via TOGGLE_TAB_LOCK and survives same-tab audio refreshes', async () => {
    const tabId = 60
    const sender = {
      tab: { id: tabId, title: 'Bilibili Live', url: 'https://live.bilibili.com/12345' },
      frameId: 0,
    } as chrome.runtime.MessageSender

    await background.handleMessage(
      {
        type: 'MEDIA_ATTACHED',
        tabId: -1,
        title: 'Bilibili Live',
        url: 'https://live.bilibili.com/12345',
      },
      sender,
    )
    await vi.advanceTimersByTimeAsync(200)
    await background.handleMessage(
      { type: 'LUFS_REPORT', tabId: -1, shortTerm: -20, momentary: -20, blockCount: 20 },
      sender,
    )
    await vi.runAllTimersAsync()

    let state = (await background.handleMessage({ type: 'GET_STATE' })) as { tabs: TabState[] }
    const initialGain = state.tabs.find((t) => t.tabId === tabId)!.appliedGainDb
    expect(initialGain).toBeCloseTo(6, 1)

    // Lock the current gain
    const lockedRes = (await background.handleMessage({
      type: 'TOGGLE_TAB_LOCK',
      tabId,
    })) as { tabs: TabState[] }
    expect(lockedRes.tabs.find((t) => t.tabId === tabId)?.lockedGainDb).toBeCloseTo(initialGain, 2)

    // Audio refreshes (blockCount drops to 0 then quiet BGM arrives): gain must stay pinned
    await vi.advanceTimersByTimeAsync(200)
    await background.handleMessage(
      { type: 'LUFS_REPORT', tabId: -1, shortTerm: -38, momentary: -38, blockCount: 1 },
      sender,
    )
    await vi.advanceTimersByTimeAsync(200)
    await background.handleMessage(
      { type: 'LUFS_REPORT', tabId: -1, shortTerm: -38, momentary: -38, blockCount: 25 },
      sender,
    )
    await vi.runAllTimersAsync()
    state = (await background.handleMessage({ type: 'GET_STATE' })) as { tabs: TabState[] }
    const tabAfterRefresh = state.tabs.find((t) => t.tabId === tabId)!
    expect(tabAfterRefresh.lockedGainDb).toBeCloseTo(initialGain, 2)
    expect(tabAfterRefresh.appliedGainDb).toBeCloseTo(initialGain, 2)

    // Unlock resumes normal adaptive balancing
    const unlockedRes = (await background.handleMessage({
      type: 'TOGGLE_TAB_LOCK',
      tabId,
    })) as { tabs: TabState[] }
    expect(unlockedRes.tabs.find((t) => t.tabId === tabId)?.lockedGainDb).toBeNull()
  })

  it.each(['MEDIA_ATTACHED', 'LUFS_REPORT'] as const)(
    'restores lock on cold %s only',
    async (type) => {
      const sender = {
        tab: { id: 70, url: 'https://example.org/watch' },
      } as chrome.runtime.MessageSender
      const report = {
        type: 'LUFS_REPORT' as const,
        tabId: 999,
        appliedGainDb: 4,
        lockedGainDb: 4,
        shortTerm: -38,
        momentary: -38,
        blockCount: 30,
      }
      await background.handleMessage(
        type === 'LUFS_REPORT'
          ? report
          : {
              ...report,
              type,
              title: 'Watch',
              url: sender.tab!.url!,
            },
        sender,
      )
      await vi.advanceTimersByTimeAsync(200)
      const state = async () =>
        (await background.handleMessage({ type: 'GET_STATE' })) as { tabs: TabState[] }
      expect((await state()).tabs).toMatchObject([{ tabId: 70, lockedGainDb: 4, appliedGainDb: 4 }])
      expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
        70,
        expect.objectContaining({ type: 'SET_GAIN', lockedGainDb: 4, gainDb: 4 }),
      )
      await background.handleMessage({ type: 'TOGGLE_TAB_LOCK', tabId: 70 })
      await vi.advanceTimersByTimeAsync(200)
      // A late message from another frame must never undo a user unlock.
      await background.handleMessage(report, { ...sender, frameId: 2 })
      expect((await state()).tabs[0]!.lockedGainDb).toBeNull()
    },
  )

  it('keeps a restored zero dB lock distinct from bypass and rejects invalid lock values', async () => {
    const report = {
      type: 'LUFS_REPORT' as const,
      tabId: -1,
      appliedGainDb: 0,
      lockedGainDb: 0,
      balanceEnabled: false,
      shortTerm: -38,
      blockCount: 30,
    }
    await background.handleMessage(report, { tab: { id: 71 } } as chrome.runtime.MessageSender)
    await background.handleMessage({ ...report, lockedGainDb: 500 }, {
      tab: { id: 72 },
    } as chrome.runtime.MessageSender)
    const state = (await background.handleMessage({ type: 'GET_STATE' })) as { tabs: TabState[] }
    expect(state.tabs).toMatchObject([
      { tabId: 71, lockedGainDb: 0, balanceEnabled: false, appliedGainDb: 0 },
      { tabId: 72, lockedGainDb: null },
    ])
  })

  it('protects prolonged BGM only on the live host', async () => {
    const live = seedTab({ tabId: 81, url: 'https://live.bilibili.com/1234', shortTerm: -18 })
    const video = seedTab({ tabId: 82, url: 'https://www.bilibili.com/video/BV1', shortTerm: -18 })
    await background.handleMessage({ type: 'SET_TARGET_LUFS', targetLufs: -14 })
    for (let tick = 0; tick < 20; tick++) {
      await vi.advanceTimersByTimeAsync(1000)
      live.shortTerm = video.shortTerm = live.momentary = video.momentary = -34
      await background.handleMessage({ type: 'SET_TARGET_LUFS', targetLufs: -14 })
    }
    expect(live.appliedGainDb).toBeCloseTo(4)
    expect(video.appliedGainDb).toBeGreaterThan(12)
  })

  it('uses softReset on same-URL audio refresh so quiet BGM does not cold-start boost', async () => {
    const tabId = 61
    const sender = {
      tab: { id: tabId, title: 'Live Room', url: 'https://live.bilibili.com/999' },
      frameId: 0,
    } as chrome.runtime.MessageSender

    await background.handleMessage(
      {
        type: 'MEDIA_ATTACHED',
        tabId: -1,
        title: 'Live Room',
        url: 'https://live.bilibili.com/999',
      },
      sender,
    )
    await vi.advanceTimersByTimeAsync(200)
    await background.handleMessage(
      { type: 'LUFS_REPORT', tabId: -1, shortTerm: -18, momentary: -18, blockCount: 30 },
      sender,
    )
    await vi.runAllTimersAsync()
    let state = (await background.handleMessage({ type: 'GET_STATE' })) as { tabs: TabState[] }
    const beforeRefresh = state.tabs.find((t) => t.tabId === tabId)!.appliedGainDb
    expect(beforeRefresh).toBeCloseTo(4, 1)

    // Same URL quality drop resets blockCount to 0, then quiet BGM (-44 LUFS) plays
    await vi.advanceTimersByTimeAsync(200)
    await background.handleMessage(
      { type: 'LUFS_REPORT', tabId: -1, shortTerm: -Infinity, momentary: -Infinity, blockCount: 0 },
      sender,
    )
    await vi.advanceTimersByTimeAsync(200)
    await background.handleMessage(
      { type: 'LUFS_REPORT', tabId: -1, shortTerm: -44, momentary: -44, blockCount: 2 },
      sender,
    )
    await vi.runAllTimersAsync()

    state = (await background.handleMessage({ type: 'GET_STATE' })) as { tabs: TabState[] }
    const afterRefresh = state.tabs.find((t) => t.tabId === tabId)!.appliedGainDb
    // Should remain near +4 dB rather than cold-starting and jumping to +10/+24 dB
    expect(afterRefresh).toBeCloseTo(beforeRefresh, 1)
  })
})
