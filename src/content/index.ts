/**
 * EqualLoud content script entry point (PRD §6.1).
 *
 * Injected into every http(s) page at `document_idle`. If there's no media
 * element we bail almost instantly (near-zero overhead). Otherwise we attach
 * an audio graph to each media element, measure loudness, report it to the
 * service worker ~10 Hz, and apply the gain decisions the SW sends back.
 */

import {
  BOOST_REPORT_HZ,
  BOOST_REPORT_MS,
  DEFAULT_CHANNEL_BALANCE,
  DEFAULT_MONO_MIX,
  LUFS_REPORT_HZ,
} from '@/audio/config'
import type {
  FallbackReason,
  GainMode,
  SwToContentMessage,
  TabGainState,
} from '@/messages/protocol'

import { attachAudioGraph, ensureContextAndUpgrade } from './audio-graph'
import { MediaManager, queryAllMediaElements } from './media-manager'
import { notifySw, onSwMessage } from './messenger'

// --- early exit: no media, no work ------------------------------------------------
function hasAnyMedia(): boolean {
  return queryAllMediaElements(document).length > 0
}

function mutationMayIntroduceMedia(mutations: readonly MutationRecord[]): boolean {
  for (let i = 0; i < mutations.length; i++) {
    const added = mutations[i]!.addedNodes
    for (let j = 0; j < added.length; j++) {
      const node = added[j]!
      if (node.nodeType !== Node.ELEMENT_NODE) continue
      const el = node as Element
      const tag = el.tagName
      if (tag === 'VIDEO' || tag === 'AUDIO') return true
      // Container elements or custom elements (potential Shadow DOM players)
      if (el.childElementCount > 0 || el.shadowRoot !== null) return true
    }
  }
  return false
}

if (hasAnyMedia()) {
  startEqualLoud()
} else {
  // The page might add media later (SPA, lazy player, scroll-triggered embed).
  // Filter addedNodes first and throttle full scans to 250 ms so heavy non-media
  // SPAs (GitHub, Notion, Gmail) don't run full-tree queries on every DOM tick.
  let probeTimer: number | null = null
  const probe = new MutationObserver((mutations) => {
    if (!mutationMayIntroduceMedia(mutations)) return
    if (probeTimer !== null) return
    probeTimer = window.setTimeout(() => {
      probeTimer = null
      if (hasAnyMedia()) {
        probe.disconnect()
        startEqualLoud()
      }
    }, 250)
  })
  probe.observe(document.documentElement, { childList: true, subtree: true })
}

/**
 * Set by the active session's `pagehide` teardown. If the page then comes back
 * via back/forward cache (`pageshow` fires WITHOUT re-executing this script —
 * same JS heap), everything it owned is still torn down: reporting timer,
 * SW listener, media handles. A live-looking page would sit silent and
 * unmanaged forever. The listener below restarts a fresh session in that case.
 * Re-attaching works because audio-graph keeps claimed MediaElementSourceNodes
 * alive in `takenSources` and reconnects them instead of re-creating.
 */
let needsRestart = false
window.addEventListener('pageshow', () => {
  if (!needsRestart) return
  needsRestart = false
  startEqualLoud()
})

function startEqualLoud(): void {
  // Content scripts can't read their own tab id (it's not exposed to the page
  // context). Every message we send carries this sentinel; the SW overwrites it
  // with `sender.tab.id` on receipt. Kept as a named const for readability.
  const TAB_ID_SENTINEL = -1

  // Tracks the handle whose LUFS we report upstream.
  let lastShortTerm = -Infinity
  let lastBlockCount = 0
  // 2.0 Pro-mode measurements. Carried alongside shortTerm so the SW can
  // forward them to the popup without a separate channel. Reset whenever the
  // primary changes (see onPrimaryChange below).
  let lastMomentary = -Infinity
  let lastIntegrated = -Infinity
  let lastTruePeakDb = -Infinity
  let lastLra = -Infinity
  /**
   * The most recent gain (dB) applied to this tab's GainNode(s), captured from
   * `SET_GAIN`. Echoed back in `MEDIA_ATTACHED` / `LUFS_REPORT` so a SW that
   * lost its in-memory `tabs` Map on sleep can seed `appliedGainDb` instead of
   * defaulting to 0 dB — which would briefly blip the tab to full volume before
   * the next heartbeat re-balances it. 0 (unity) until the first decision.
   */
  let lastAppliedGainDb = 0
  let lastGainMode: GainMode = 'adaptive'
  // Only the worker changes a lock. Echo it while this document lives so a
  // replacement worker can distinguish a fixed gain from an adaptive decision.
  const gainState: TabGainState = {}
  const manager = new MediaManager((el) => {
    const handle = attachAudioGraph(el)
    if (lastGainMode === 'locked') {
      handle?.setGain(lastAppliedGainDb, lastGainMode)
    }
    return handle
  })
  let lastMonoMix = DEFAULT_MONO_MIX
  let lastChannelBalance = DEFAULT_CHANNEL_BALANCE
  let hasPrimary = false
  let unsubLufs: (() => void) | null = null
  const getPrimaryFallbackReason = (): FallbackReason | undefined => {
    const primary = manager.getPrimary()
    if (!primary) return undefined
    return manager.getHandleFor(primary)?.getFallbackReason() ?? undefined
  }
  /**
   * Epoch ms when the current primary attached. Used to run a faster LUFS
   * heartbeat during the first {@link BOOST_REPORT_MS} so the SW sees the first
   * measurement (and can issue the first gain decision) with ~40 ms alignment
   * instead of ~100 ms. Reset on every primary change.
   */
  let primaryAttachedAt = 0

  // LUFS heartbeat: report measurements so the SW can balance and survive
  // restarts. We use a self-rescheduling timeout instead of a fixed interval so
  // the period can shrink during warm-up: the first {@link BOOST_REPORT_MS}
  // after a primary attaches runs at {@link BOOST_REPORT_HZ} (≈40 ms alignment),
  // then drops to the steady {@link LUFS_REPORT_HZ} (≈100 ms).
  //
  // Paused / ended primary elements pause the heartbeat loop outright so idle
  // tabs don't keep waking the MV3 Service Worker at 10 Hz. Any `play` event or
  // active primary change restarts it via `ensureHeartbeatRunning()`.
  let reportTimer: number | null = null
  const isPrimaryActivelyPlaying = (): boolean => {
    const primary = manager.getPrimary()
    return primary !== null && !primary.paused && !primary.ended
  }
  const scheduleReport = () => {
    const sinceAttach = Date.now() - primaryAttachedAt
    const hz = sinceAttach < BOOST_REPORT_MS ? BOOST_REPORT_HZ : LUFS_REPORT_HZ
    reportTimer = window.setTimeout(reportAndReschedule, 1000 / hz)
  }
  const ensureHeartbeatRunning = () => {
    if (reportTimer === null && isPrimaryActivelyPlaying()) {
      scheduleReport()
    }
  }
  const reportAndReschedule = () => {
    reportTimer = null
    if (!hasPrimary || !isPrimaryActivelyPlaying()) {
      // Stop rescheduling while paused/idle so the SW can sleep; resumed on
      // the next `play` event or primary switch.
      return
    }
    notifySw({
      type: 'LUFS_REPORT',
      tabId: TAB_ID_SENTINEL,
      shortTerm: lastShortTerm,
      blockCount: lastBlockCount,
      // 2.0 Pro measurements. Sent on every heartbeat; the SW forwards
      // whatever is finite. Legacy SWs ignore unknown fields harmlessly.
      momentary: lastMomentary,
      integrated: lastIntegrated,
      truePeakDb: lastTruePeakDb,
      lra: lastLra,
      appliedGainDb: lastAppliedGainDb,
      ...gainState,
      fallbackReason: getPrimaryFallbackReason(),
    })
    scheduleReport()
  }

  // Wire LUFS reporting to whichever element is currently primary.
  manager.onPrimaryChange = (primary) => {
    // Unsubscribe from the previous primary's worklet.
    unsubLufs?.()
    unsubLufs = null
    hasPrimary = primary !== null
    if (primary) {
      primaryAttachedAt = Date.now()
      const handle = manager.getHandleFor(primary)
      if (handle) {
        handle.setChannelProcessing({ monoMix: lastMonoMix, balance: lastChannelBalance })
        // Reset all cached measurements — the new primary is a different source
        // so the previous primary's integrated/LRA/true-peak are meaningless.
        lastShortTerm = -Infinity
        lastBlockCount = 0
        lastMomentary = -Infinity
        lastIntegrated = -Infinity
        lastTruePeakDb = -Infinity
        lastLra = -Infinity
        unsubLufs = handle.onLufs((u) => {
          lastShortTerm = u.shortTerm
          lastBlockCount = u.blockCount
          lastMomentary = u.momentary
          lastIntegrated = u.integrated
          lastTruePeakDb = u.truePeakDb
          lastLra = u.lra
        })
      }
      notifySw({
        type: 'MEDIA_ATTACHED',
        tabId: TAB_ID_SENTINEL,
        title: document.title,
        url: location.href,
        appliedGainDb: lastAppliedGainDb,
        ...gainState,
        fallbackReason: handle?.getFallbackReason() ?? undefined,
      })
      ensureHeartbeatRunning()
    }
  }

  // React to SW directives.
  const off = onSwMessage((msg: SwToContentMessage) => {
    switch (msg.type) {
      case 'SET_GAIN':
        // Apply to every handle on the page (multi-video sites); the SW
        // computes one gain per tab, which is the right call for the main
        // player and harmless for incidental previews.
        gainState.lockedGainDb = msg.lockedGainDb ?? null
        gainState.balanceEnabled = msg.balanceEnabled ?? true
        lastGainMode = msg.mode
        for (const h of manager.getHandles()) h.setGain(msg.gainDb, msg.mode)
        lastAppliedGainDb = msg.gainDb
        break
      case 'SET_CONFIG':
        // The SW sends config so newly-attached tabs pick up the current
        // target + the reaction-speed smoothing scale (and re-sends it when
        // the tier changes). Target itself stays SW-side (balancing is
        // centralised); the scale must reach every handle's gain smoothing.
        if (typeof msg.responseScale === 'number' && Number.isFinite(msg.responseScale)) {
          for (const h of manager.getHandles()) h.setResponseScale(msg.responseScale)
        }
        if (typeof msg.monoMix === 'boolean') lastMonoMix = msg.monoMix
        if (typeof msg.channelBalance === 'number' && Number.isFinite(msg.channelBalance)) {
          lastChannelBalance = msg.channelBalance
        }
        for (const h of manager.getHandles()) {
          h.setChannelProcessing({ monoMix: lastMonoMix, balance: lastChannelBalance })
        }
        break
      case 'SET_LIMITER':
        for (const h of manager.getHandles()) h.setLimiter(msg.settings)
        break
      case 'PING':
        // SW is checking we're alive. Re-announce so state rebuilds. Carry the
        // last applied gain so a recovering SW seeds it instead of 0 dB.
        notifySw({
          type: 'MEDIA_ATTACHED',
          tabId: TAB_ID_SENTINEL,
          title: document.title,
          url: location.href,
          appliedGainDb: lastAppliedGainDb,
          ...gainState,
          fallbackReason: getPrimaryFallbackReason(),
        })
        break
    }
  })

  // Start watching the DOM and catch Shadow DOM play events (composed: false).
  const onMediaPlay = () => {
    ensureContextAndUpgrade()
    ensureHeartbeatRunning()
  }
  manager.onMediaPlay = () => onMediaPlay()
  manager.start()

  // Session-restore / late-injection recovery: if the content script injected
  // AFTER a media element was already playing (e.g. Chrome restart → tab
  // restored → B站 video resumed autoplay), no NEW `play` event will fire, so
  // the lazy→full takeover would never be triggered. Probe once after the
  // MutationObserver has had a chance to discover and attach the element: if an
  // audibly-playing element exists, ensureContextAndUpgrade() is now authorised
  // (audible playback == playback permission) and lifts it onto a running
  // context. Harmless no-op when nothing is playing yet (gesture path handles
  // it later). Wrapped in setTimeout so the observer's initial rescan callback
  // runs first and populates the pending list.
  setTimeout(() => {
    ensureContextAndUpgrade()
  }, 0)

  // SPA navigation: re-scan on URL changes (YouTube, Reddit, etc.).
  // Use Chrome's native Navigation API (works across ISOLATED/MAIN worlds,
  // unlike monkey-patching history.pushState in an isolated content script).
  const onNav = () => manager.rescan()
  window.addEventListener('popstate', onNav)
  const nav = (
    window as Window & {
      navigation?: {
        addEventListener: (type: string, cb: () => void) => void
        removeEventListener: (type: string, cb: () => void) => void
      }
    }
  ).navigation
  nav?.addEventListener('navigatesuccess', onNav)

  // Autoplay policy: the shared AudioContext can only become `running` inside a
  // user-gesture handler, and until it does the media elements stay on the lazy
  // volume-only handles (see audio-graph.ts). The first gesture triggers the
  // real takeover: context is created+resumed in-gesture and every pending
  // element is upgraded to the full Web Audio chain — so the first audible
  // sample is already balanced, with no "original then corrected" jump and no
  // "AudioContext was not allowed to start" warning.
  //
  // `pointerdown`/`keydown` use capture phase so players calling stopPropagation()
  // cannot swallow the initial gesture handshake, and remove themselves once
  // `ensureContextAndUpgrade()` succeeds. `play`/`playing` stay persistent: a
  // user-initiated play (or delayed readyState transition to playing) is also a
  // valid activation, and ensureContextAndUpgrade is idempotent.
  const handshake = () => {
    if (ensureContextAndUpgrade()) {
      window.removeEventListener('pointerdown', handshake, { capture: true })
      window.removeEventListener('keydown', handshake, { capture: true })
    }
  }
  window.addEventListener('pointerdown', handshake, { capture: true })
  window.addEventListener('keydown', handshake, { capture: true })
  document.addEventListener('play', onMediaPlay, { capture: true })
  document.addEventListener('playing', onMediaPlay, { capture: true })

  // Clean up on page unload so the SW drops this tab. Capture every listener we
  // added so nothing leaks; also restore the history API patch (important if the
  // extension is reloaded on an open tab — without this, patchHistoryApi would
  // wrap an already-wrapped method and nav callbacks would accumulate).
  const onPageHide = () => {
    if (reportTimer !== null) {
      window.clearTimeout(reportTimer)
      reportTimer = null
    }
    off()
    window.removeEventListener('popstate', onNav)
    nav?.removeEventListener('navigatesuccess', onNav)
    window.removeEventListener('pointerdown', handshake, { capture: true })
    window.removeEventListener('keydown', handshake, { capture: true })
    document.removeEventListener('play', onMediaPlay, { capture: true })
    document.removeEventListener('playing', onMediaPlay, { capture: true })
    window.removeEventListener('pagehide', onPageHide)
    notifySw({ type: 'TAB_UNLOAD', tabId: TAB_ID_SENTINEL })
    manager.stop()
    // A bfcache restore will replay this heap without re-running the script;
    // flag the revival listener (module scope) to start a fresh session.
    needsRestart = true
  }
  window.addEventListener('pagehide', onPageHide)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// (The TAB_ID_SENTINEL constant and its rationale live at the top of
// startEqualLoud, where it's first used. No module-level helpers remain — the
// history-patch helper moved to ./history-patch.ts for testability.)
