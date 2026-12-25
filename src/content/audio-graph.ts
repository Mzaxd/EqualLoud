/**
 * Per-media-element audio graph (PRD §6.1.2).
 *
 * For each `<video>`/`<audio>` we attach to, we:
 *
 *   mediaElement
 *      │ createMediaElementSource  (intercepts the element's audio output)
 *      ▼
 *   MediaElementSource ──► GainNode ──► DynamicsCompressor ──► destination
 *      │                   (balance)    (limiter)              (speaker)
 *      └──► AudioWorklet("lufs-processor") ──► destination (silence)
 *
 * The worklet branch is parallel: it consumes the same source purely to
 * measure short-term LUFS and outputs silence, so the user never hears double.
 *
 * All media elements on a page share ONE AudioContext (Chrome caps concurrent
 * contexts at 6; per-element contexts broke multi-video sites instantly). Each
 * element gets its own source→gain→limiter→destination chain on that shared
 * context; dispose() tears down only that element's nodes and never closes the
 * shared context.
 *
 * If `createMediaElementSource` throws (the page already took the element, or
 * it's DRM-protected), we fall back to plain `element.volume` control so we can
 * at least attenuate (PRD §10.1, §10.5).
 *
 * ── Autoplay policy / lazy takeover ──────────────────────────────────────
 * Calling `createMediaElementSource` on a *suspended* AudioContext routes the
 * media's audio into a graph that isn't running → the element goes **silent**
 * until the context resumes. The context can only become `running` inside a
 * user-gesture handler (Chrome autoplay policy). Auto-play pages (Instagram
 * Reels, YouTube, etc.) therefore need us to *defer* the takeover:
 *
 *   1. Before the first user gesture we hand back a "lazy" handle that controls
 *      `element.volume` only (attenuate, never boost) and reports no LUFS. The
 *      SW still sees `isCapturing`/heartbeats and keeps the tab at a safe 0 dB.
 *   2. On the first gesture the content script calls `ensureContextAndUpgrade()`
 *      (this module), which creates+resumes the context *inside the gesture*
 *      and upgrades every pending element to the full Web Audio chain. The very
 *      first audible sample is already balanced — no "original then corrected"
 *      jump. The autoplay warning disappears because creation happens in-gesture.
 */

import {
  CHANNEL_BALANCE_MAX,
  CHANNEL_BALANCE_MIN,
  GAIN_ATTACK_TC,
  GAIN_RISE_RATE_DB_PER_S,
  GAIN_SMOOTH_TC,
} from '@/audio/config'
import { GainSlew } from '@/audio/gain-slew'
import { dbToGain } from '@/audio/lufs'
import type { FallbackReason, GainMode, LimiterSettings } from '@/messages/protocol'
import { createLogger } from '@/utils/logger'
import limiterProcessorUrl from '@/worklets/limiter-processor?worker&url'
import lufsProcessorUrl from '@/worklets/lufs-processor?worker&url'

import { probeCorsSupport, upgradeElementCors } from './cors-upgrade'

const log = createLogger('audio')

/** What a successful measurement update looks like to the content script. */
export interface LufsUpdate {
  shortTerm: number
  blockCount: number
  /** Momentary (400 ms, ungated). −Infinity until the worklet has a block. */
  momentary: number
  /** Integrated (BS.1770 gated). −Infinity until the worklet has gated blocks. */
  integrated: number
  /** True-peak (dBTP). −Infinity until signal arrives. 2.0. */
  truePeakDb: number
  /** Loudness Range (LU). 0 / −Infinity until enough short-term history. 2.0. */
  lra: number
}

export interface AudioGraphHandle {
  /** Apply a gain decision (dB). Smoothed over GAIN_SMOOTH_TC. */
  setGain(gainDb: number, mode?: GainMode): void
  /**
   * Rescale the gain-smoothing feel (2.1 reaction speed): multiplies the
   * smoothing time constants, divides the upward slew rate. 1 = normal. No-op
   * on the volume-only fallback (it never smooths).
   */
  setResponseScale(scale: number): void
  /** Update the output limiter. */
  setLimiter(settings: LimiterSettings): void
  /** Subscribe to LUFS measurements (~LUFS_REPORT_HZ). Returns unsubscribe. */
  onLufs(cb: (u: LufsUpdate) => void): () => void
  /**
   * Reset the LUFS pipeline (block counter, K-weighting filter states, ring
   * buffer, histories). Call when the element loads a new source (SPA video
   * swap, Reels/TikTok next clip, ad insert) or when this element becomes the
   * new primary — otherwise a warmed-up worklet keeps reporting stale block
   * counts and a half-mixed ring buffer from the *previous* content, so the
   * new clip's first few hundred ms read as "trusted" and drive the gain from
   * a contaminated measurement. No-op on the volume-only fallback (no
   * worklet) and safe to call before the worklet has loaded.
   */
  resetLufs(): void
  /** Configure mono mixdown and L/R stereo balance (3.1). */
  setChannelProcessing(opts: { monoMix: boolean; balance: number }): void
  /**
   * Reason this handle degraded to volume-only fallback (`'drm'` or `'cors'`),
   * or `null` when running full Web Audio (or pre-gesture non-degraded lazy).
   */
  getFallbackReason(): FallbackReason | null
  /** Tear everything down and release the element. */
  dispose(reason?: 'superseded'): void
}

// ---------------------------------------------------------------------------
// Shared AudioContext (per page). Chrome caps concurrent AudioContexts at ~6;
// creating one per media element broke multi-video sites (Twitter, Reddit,
// infinite-scroll YouTube) within seconds. One context serves N element
// chains — source nodes are independent.
//
// The context is NOT created at attach time (see the lazy-takeover note in the
// file header). It springs to life on the first user gesture, inside the
// gesture handler, so Chrome's autoplay policy lets it become `running`.
// ---------------------------------------------------------------------------

let sharedCtx: AudioContext | null = null
let workletReady: Promise<void> | null = null
let limiterWorkletReady: Promise<boolean> | null = null
const attachedSources = new WeakSet<HTMLMediaElement>()

/**
 * Elements that have already received a `MediaElementAudioSourceNode`. Web
 * Audio allows an element to be claimed by `createMediaElementSource` exactly
 * once per document — a second call throws InvalidStateError, and from that
 * first claim on the element's audio exists ONLY inside the graph. Keeping the
 * node here lets a re-attach (SPA removes and re-inserts the element, bfcache
 * restore after our pagehide teardown) reuse the original source instead of
 * retrying `createMediaElementSource`, which would throw, degrade to volume
 * control, and leave the element playing permanent silence. See buildWebAudioHandle.
 */
const takenSources = new WeakMap<HTMLMediaElement, MediaElementAudioSourceNode>()

/**
 * Whether routing this element through `createMediaElementSource` would taint
 * the graph into **permanent silence**: a cross-origin resource fetched WITHOUT
 * CORS clearance (`crossOrigin` attribute unset) may be connected, but Chrome
 * outputs digital zero from then on. Crucially the call itself SUCCEEDS, so no
 * try/catch can catch it — eligibility must be checked before takeover.
 *
 * Same-origin, blob:, data: and MSE (`srcObject` / MediaSource) flows are not
 * tainted; an explicit `crossOrigin="anonymous"|"use-credentials"` attribute
 * means the fetch goes through CORS and is fine too. Exported for tests.
 */
const DRM_STREAMING_HOSTS = [
  'netflix.com',
  'disneyplus.com',
  'hulu.com',
  'max.com',
  'primevideo.com',
  'tv.apple.com',
  'peacocktv.com',
  'paramountplus.com',
] as const

/**
 * Whether this media element is (or is likely) hardware-DRM / EME protected.
 * Chrome silences `createMediaElementSource` on CDM-protected media often
 * without throwing an error, so we check `el.mediaKeys` and known DRM
 * streaming domains up front to keep them on attenuation-only fallback.
 */
export function isDrmProtected(
  el: { mediaKeys?: unknown },
  pageUrl: string = typeof location !== 'undefined' ? location.href : 'https://localhost/',
): boolean {
  if (el.mediaKeys != null) return true
  try {
    const host = new URL(pageUrl).hostname.toLowerCase()
    return DRM_STREAMING_HOSTS.some((d) => host === d || host.endsWith(`.${d}`))
  } catch {
    return false
  }
}

export function isCorsTainted(
  el: Pick<HTMLMediaElement, 'crossOrigin' | 'currentSrc' | 'src'>,
  pageUrl: string = typeof location !== 'undefined' ? location.href : 'https://localhost/',
): boolean {
  // undefined (not just null) must read as "not tainted": fake elements in
  // tests / odd embeddings don't carry the property, and failing open keeps
  // them on the historical path instead of dropping their measurement branch.
  if (((el.crossOrigin as string | null | undefined) ?? null) !== null) return false
  const src = el.currentSrc || el.src
  if (!src) return false
  try {
    return new URL(src, pageUrl).origin !== new URL(pageUrl).origin
  } catch {
    return false
  }
}

/**
 * Elements that received a lazy (volume-only) handle and are waiting for the
 * first user gesture to be upgraded to a full Web Audio chain. Each entry
 * keeps the upgrade target alive so a late gesture still wires up the element.
 */
interface PendingTakeover {
  el: HTMLMediaElement
  /** Set once upgraded/disposed so a racing late gesture can't double-wire. */
  done: boolean
  upgrade?: (full: AudioGraphHandle) => void
  lufsCbs?: Set<(u: LufsUpdate) => void>
  onCorsTainted?: () => void
}
const pending: PendingTakeover[] = []
let contextHandshaken = false

/**
 * Number of currently-attached handles (lazy + upgraded). The shared
 * AudioContext is closed only when this drops to zero AND the extension
 * context is gone — never while a tab is actively producing audio. This is
 * the lifetime backstop the old code lacked: `pagehide` disposed each
 * element's nodes but the shared context lived forever, leaking across
 * extension reloads.
 */
let activeHandleCount = 0

/**
 * Close the shared AudioContext if (a) the extension context has been
 * invalidated (reload/disable) and (b) no handles remain attached. Safe to
 * call any time — it re-checks both conditions. Closing while handles are
 * live would cut their audio, so we only close on the teardown path.
 */
function maybeCloseSharedContext(): void {
  if (!sharedCtx) return
  if (sharedCtx.state === 'closed') return
  if (activeHandleCount > 0) return
  // Only close when the extension is actually going away; a transient
  // zero-handle state (e.g. between two videos on an SPA) should keep the
  // context warm for the next attach. `chrome.runtime.contextInvalidated` is
  // a boolean property (Chrome 116+); once true it stays true and every
  // chrome.* call starts throwing.
  const rt = chrome.runtime as typeof chrome.runtime & { contextInvalidated?: boolean }
  if (!rt.contextInvalidated) return
  try {
    void sharedCtx.close()
    sharedCtx = null
    workletReady = null
    limiterWorkletReady = null
    contextHandshaken = false
  } catch {
    /* already closed — ignore */
  }
}

// The extension-reload / disable signal. When this fires, every chrome.* call
// starts throwing; we respond by closing the context once handles drain.
// `onContextInvalidated` is Chrome 116+ and not in @types/chrome yet, hence
// the cast. Guarded so the module loads in test/jsdom contexts where `chrome`
// may be undefined.
if (typeof chrome !== 'undefined') {
  const onContextInvalidated = (
    chrome.runtime as typeof chrome.runtime & {
      onContextInvalidated?: { addListener: (cb: () => void) => void }
    }
  ).onContextInvalidated
  if (onContextInvalidated) {
    onContextInvalidated.addListener(() => {
      // If handles are still attached (audio playing), defer — each handle's
      // dispose() decrements the counter and re-checks. If none are attached,
      // close immediately.
      maybeCloseSharedContext()
    })
  }
}

/**
 * Whether any media element awaiting takeover is currently playing AND unmuted.
 * Such an element is already producing audible sound, which means Chrome has
 * granted the page playback permission (session-restore autoplay, a prior
 * gesture, …) — and that permission is what lets a take-over AudioContext reach
 * `running`. Used to authorise context creation without a live userActivation.
 */
function hasAudiblePlayback(): boolean {
  for (const p of pending) {
    const el = p.el
    // `paused`/`ended`/`muted` are the standard "is this making sound?" signals.
    // readyState check avoids treating a not-yet-playing element as audible.
    if (!el.paused && !el.ended && !el.muted && el.readyState >= 2) return true
  }
  return false
}

/**
 * Whether it is currently legal to *create* the AudioContext and expect it to
 * reach `running`. Chrome's autoplay policy allows this only while the document
 * has a transient user activation. A muted-autoplay `play` event does NOT carry
 * that activation, so we must NOT create the context from it — that is exactly
 * what produced the "AudioContext was not allowed to start" warning.
 *
 * `navigator.userActivation` (Chrome/Edge) is the reliable signal; we fall back
 * to `true` where it's absent (older browsers) so we never get permanently stuck
 * — the worst case there is the original warning, not a dead feature.
 *
 * `audiblePlayback` is the escape hatch for the session-restore case: when
 * Chrome reopens with a restored tab, the page's media element autoplays
 * NON-MUTED (Chrome inherited playback permission on restore), but
 * `userActivation.isActive` is still `false`. Treating that as "no permission"
 * — the old behaviour — left EqualLoud permanently dead until the user happened
 * to click the page. But an element already producing audible sound IS proof
 * that Chrome granted playback permission, and `createMediaElementSource` lifts
 * that permission onto the AudioContext. So a live, unmuted, playing element
 * authorises context creation regardless of `userActivation`. (Muted autoplay
 * stays gated: a muted element's privilege doesn't cover an audio graph.)
 */
export function canCreateContext(hint?: { audiblePlayback?: boolean }): boolean {
  // An audibly-playing media element already carries playback permission that
  // extends to a take-over AudioContext — allow creation even without a live
  // gesture. Checked first so it overrides the muted-autoplay gate below.
  if (hint?.audiblePlayback) return true
  const ua = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation
  return ua ? ua.isActive : true
}

/**
 * Create + resume the shared AudioContext, then upgrade every pending element
 * to the full source→gain→limiter→worklet chain. MUST be called from within a
 * user-gesture handler (pointerdown/keydown) — that is the whole point: it is
 * what lets the context leave the `suspended` state.
 *
 * Guards the first creation with {@link canCreateContext} so that an autoplay
 * `play` event (no user activation) can't trigger a warning-spewing creation.
 * Once the context exists, repeated calls only resume + upgrade new pending
 * elements (idempotent), which is safe regardless of activation state.
 *
 * @returns `true` if the context is (or got) `running` and takeovers happened.
 */
export function ensureContextAndUpgrade(): boolean {
  // First-time creation is gesture-gated. Subsequent calls (context already
  // exists) may resume/upgrade without an active gesture — cheap and harmless.
  if (!sharedCtx || sharedCtx.state === 'closed') {
    // If any pending media element is already producing audible sound, the page
    // already holds playback permission (session-restore autoplay, a prior
    // gesture on the element, …) and that permission lifts onto a take-over
    // context — so we may create it even without a *live* userActivation. This
    // is what unblocks the "tab restored, video autoplays, EqualLoud dead"
    // case. Muted autoplay stays gated (audible playback == false).
    if (!canCreateContext({ audiblePlayback: hasAudiblePlayback() })) return false
    // Created here, synchronously, inside the gesture → Chrome permits running.
    sharedCtx = new AudioContext()
    const workletUrl = chrome.runtime.getURL(lufsProcessorUrl)
    const limiterUrl = chrome.runtime.getURL(limiterProcessorUrl)
    workletReady = sharedCtx.audioWorklet.addModule(workletUrl).catch((err) => {
      log.warn('LUFS worklet failed to load', err)
      workletReady = null // allow retry on next attach
    })
    limiterWorkletReady = sharedCtx.audioWorklet
      .addModule(limiterUrl)
      .then(() => true)
      .catch((err) => {
        log.warn('Lookahead limiter worklet failed to load; using DynamicsCompressor fallback', err)
        limiterWorkletReady = null
        return false
      })
  }
  // resume() is the gesture-gated call; ignore the rare rejection (the context
  // is already running, or the gesture wasn't accepted).
  void sharedCtx.resume().catch(() => {
    /* retried on next gesture */
  })
  if (sharedCtx.state === 'closed') return false
  contextHandshaken = true

  // Upgrade every still-pending element. Iterate a snapshot because
  // upgradeTakeover splices entries out of `pending`. A successful takeover
  // swaps the lazy handle's internal impl in place (see attachAudioGraph) so
  // MediaManager's map reference stays valid.
  for (const p of [...pending]) {
    if (p.done) continue
    p.done = true
    upgradeTakeover(p.el)
  }
  return true
}

/**
 * Attach an audio graph to a media element.
 *
 * Returns a **lazy** handle. Before the first user gesture (see the
 * lazy-takeover note in the file header) it controls `element.volume` only;
 * `ensureContextAndUpgrade()` later swaps its internal `current` impl to the
 * full Web Audio chain (source→gain→limiter→worklet). The handle object itself
 * is stable and owns a single LUFS callback set that is shared with the full
 * chain on upgrade, so MediaManager's reference never changes and every
 * subscriber (plus its unsubscribe fn) keeps working across the swap.
 *
 * @returns A handle, or `null` if the element was already taken over.
 */
export function attachAudioGraph(el: HTMLMediaElement): AudioGraphHandle | null {
  if (attachedSources.has(el)) return null

  // Take-over eligibility check (before claiming): a cross-origin element
  // without a crossOrigin attribute, or an EME/DRM-protected element, goes
  // PERMANENTLY SILENT once routed through createMediaElementSource — the call
  // often succeeds, so nothing downstream can detect it.
  const drmProtected = isDrmProtected(el)
  const corsTainted = isCorsTainted(el)

  // Claim the element up front so any concurrent attach for the same element
  // short-circuits regardless of which internal path (web-audio vs volume
  // fallback) this one ends up on. buildWebAudioHandle used to do this only on
  // the successful createMediaElementSource branch, which left DRM/fallback
  // elements un-marked and theoretically double-attachable via a direct call.
  attachedSources.add(el)

  // Track active handles so the shared context can be closed when the extension
  // is invalidated and all elements have detached (see maybeCloseSharedContext).
  activeHandleCount++

  /** Shared dispose wrapper: bookkeep lifetime + re-check context teardown. */
  const withLifetime = (h: AudioGraphHandle): AudioGraphHandle => {
    const origDispose = h.dispose.bind(h)
    h.dispose = (reason) => {
      origDispose(reason)
      // Un-claim on every teardown path so the element stays re-attachable
      // (SPA re-inserting the same node). The web-audio handle's own dispose
      // deletes this too; the volume-fallback paths (CORS-tainted, failed
      // takeover) ONLY get it here — without it a disposed fallback element
      // stayed claimed forever and every re-attach returned null, leaving it
      // unmanaged for the rest of the document.
      attachedSources.delete(el)
      activeHandleCount = Math.max(0, activeHandleCount - 1)
      maybeCloseSharedContext()
    }
    return h
  }

  if (drmProtected) {
    log.debug('DRM/EME protected media detected; using volume-only fallback')
    return withLifetime(makeVolumeFallback(el, 'drm'))
  }

  // Already handshaken AND has a non-tainted source (or srcObject): build the
  // full chain right away, no lazy phase needed. Empty-src elements defer until
  // loadstart/loadedmetadata/play so we don't claim them before knowing if
  // the assigned src is cross-origin without CORS.
  const hasSource = Boolean(el.currentSrc || el.src || el.srcObject)
  if (!corsTainted && hasSource && contextHandshaken && sharedCtx && sharedCtx.state !== 'closed') {
    const direct = buildWebAudioHandle(el) ?? makeVolumeFallback(el)
    return withLifetime(direct)
  }

  // Swappable handle wrapper shared by lazy-gesture, CORS-upgrading, and
  // deferred-empty-src paths. `current` starts on volume fallback and swaps in
  // place to the full Web Audio chain once eligible and handshaken.
  let current: AudioGraphHandle = makeVolumeFallback(el, corsTainted ? 'cors' : null)
  let disposed = false
  let drmDetected = false
  const lufsCbs = new Set<(u: LufsUpdate) => void>()

  let lastGainDb: number | null = null
  let lastGainMode: GainMode = 'adaptive'
  let lastResponseScale: number | null = null
  let lastLimiter: LimiterSettings | null = null
  let lastChannelProcessing: { monoMix: boolean; balance: number } | null = null

  let cancelCorsUpgrade: (() => void) | null = null
  let corsUpgradeStarted = false
  let removeDeferredSrcListeners: (() => void) | null = null
  let pendingEntry: PendingTakeover | null = null

  const onEncrypted = () => {
    if (disposed || drmDetected) return
    drmDetected = true
    cancelCorsUpgrade?.()
    cancelCorsUpgrade = null
    if (pendingEntry) {
      pendingEntry.done = true
      const pIdx = pending.indexOf(pendingEntry)
      if (pIdx >= 0) pending.splice(pIdx, 1)
      pendingEntry = null
    }
    log.debug('encrypted event fired; locking element to DRM volume-only fallback')
  }
  el.addEventListener('encrypted', onEncrypted)

  const swapToFull = (full: AudioGraphHandle): void => {
    if (disposed || drmDetected || isDrmProtected(el)) {
      // Element was disposed or became DRM-protected before upgrade finished;
      // tear down the chain we just built so its nodes don't leak.
      full.dispose()
      return
    }
    // Restore baseVolume on the fallback before GainNode takes over so we never
    // double-attenuate.
    current.dispose()
    current = full
    if (lastResponseScale !== null) full.setResponseScale(lastResponseScale)
    if (lastLimiter !== null) full.setLimiter(lastLimiter)
    if (lastChannelProcessing !== null) full.setChannelProcessing(lastChannelProcessing)
    if (lastGainDb !== null) full.setGain(lastGainDb, lastGainMode)
  }

  const enqueuePending = (): void => {
    if (disposed || pendingEntry) return
    const entry: PendingTakeover = {
      el,
      done: false,
      lufsCbs,
      upgrade: swapToFull,
      onCorsTainted: () => {
        pendingEntry = null
        startCorsUpgrade()
      },
    }
    pendingEntry = entry
    pending.push(entry)
  }

  const startCorsUpgrade = (): void => {
    if (disposed || corsUpgradeStarted) return
    const src = el.currentSrc || el.src
    if (!src) return
    corsUpgradeStarted = true
    void probeCorsSupport(src).then((result) => {
      if (disposed || !el.isConnected || !isCorsTainted(el)) return
      if (result !== 'anonymous' && result !== 'use-credentials') return
      cancelCorsUpgrade = upgradeElementCors(el, result, {
        onSuccess: () => {
          cancelCorsUpgrade = null
          if (disposed || !el.isConnected || isCorsTainted(el)) return
          if (contextHandshaken && sharedCtx && sharedCtx.state !== 'closed') {
            const full = buildWebAudioHandle(el, lufsCbs)
            if (full) swapToFull(full)
          } else {
            enqueuePending()
            ensureContextAndUpgrade()
          }
        },
        onFailure: () => {
          cancelCorsUpgrade = null
        },
      })
    })
  }

  if (corsTainted) {
    // Cross-origin without `crossOrigin` attribute: start on volume-only
    // fallback, probe CORS, and upgrade seamlessly if the CDN permits CORS.
    log.debug('cross-origin media without CORS; probing CORS upgrade')
    startCorsUpgrade()
  } else if (!hasSource) {
    // Source not yet assigned: wait for loadstart/loadedmetadata/play so we
    // can inspect the actual URL before claiming createMediaElementSource.
    const onSourceSignal = () => {
      if (disposed) return
      if (!el.currentSrc && !el.src && !el.srcObject) return
      removeDeferredSrcListeners?.()
      removeDeferredSrcListeners = null
      if (drmDetected || isDrmProtected(el)) return
      if (isCorsTainted(el)) {
        startCorsUpgrade()
      } else if (contextHandshaken && sharedCtx && sharedCtx.state !== 'closed') {
        const full = buildWebAudioHandle(el, lufsCbs)
        if (full) swapToFull(full)
      } else {
        enqueuePending()
        ensureContextAndUpgrade()
      }
    }
    el.addEventListener('loadstart', onSourceSignal)
    el.addEventListener('loadedmetadata', onSourceSignal)
    el.addEventListener('play', onSourceSignal)
    removeDeferredSrcListeners = () => {
      el.removeEventListener('loadstart', onSourceSignal)
      el.removeEventListener('loadedmetadata', onSourceSignal)
      el.removeEventListener('play', onSourceSignal)
    }
  } else {
    enqueuePending()
  }

  const handle: AudioGraphHandle = {
    setGain(gainDb, mode = 'adaptive') {
      lastGainDb = gainDb
      lastGainMode = mode
      current.setGain(gainDb, mode)
    },
    setResponseScale(scale) {
      lastResponseScale = scale
      current.setResponseScale(scale)
    },
    setLimiter(settings) {
      lastLimiter = settings
      current.setLimiter(settings)
    },
    onLufs(cb) {
      lufsCbs.add(cb)
      return () => lufsCbs.delete(cb)
    },
    resetLufs() {
      current.resetLufs()
    },
    setChannelProcessing(opts) {
      lastChannelProcessing = { ...opts }
      current.setChannelProcessing(opts)
    },
    getFallbackReason() {
      if (drmDetected || isDrmProtected(el)) return 'drm'
      return current.getFallbackReason()
    },
    dispose(reason) {
      if (disposed) return
      disposed = true
      el.removeEventListener('encrypted', onEncrypted)
      removeDeferredSrcListeners?.()
      removeDeferredSrcListeners = null
      cancelCorsUpgrade?.()
      cancelCorsUpgrade = null
      if (pendingEntry) {
        pendingEntry.done = true
        // Remove the entry outright: a dispose-before-gesture element that stays
        // in `pending` would pin the HTMLMediaElement (and any detached DOM
        // subtree around it) until navigation — feed pages churning clips before
        // the first click accumulated exactly that leak.
        const pIdx = pending.indexOf(pendingEntry)
        if (pIdx >= 0) pending.splice(pIdx, 1)
        pendingEntry = null
      }
      lufsCbs.clear()
      current.dispose(reason)
      attachedSources.delete(el)
      activeHandleCount = Math.max(0, activeHandleCount - 1)
      // If the extension is being torn down and this was the last handle,
      // release the shared AudioContext rather than leaking it.
      maybeCloseSharedContext()
    },
  }
  return handle
}

/**
 * Build the full Web Audio chain for an element on the shared context.
 * Returns `null` if `createMediaElementSource` throws (page took the element /
 * DRM) — caller then falls back to volume control.
 *
 * @param sharedLufsCbs When upgrading a lazy handle, pass its callback set so
 *   the worklet fans its measurements out to the *already-subscribed* listeners
 *   through that very set — no re-subscription is needed on upgrade, and the
 *   lazy handle's unsubscribe functions keep working unchanged. Omit it for a
 *   standalone build and a fresh set is created.
 */
function buildWebAudioHandle(
  el: HTMLMediaElement,
  sharedLufsCbs?: Set<(u: LufsUpdate) => void>,
): AudioGraphHandle | null {
  if (!sharedCtx) return null
  const ctx = sharedCtx
  let source: MediaElementAudioSourceNode
  try {
    // This can throw: InvalidStateError if the page already took the element,
    // or silent DRM-mute on protected content.
    //
    // An element WE previously claimed (SPA detach → re-insert, bfcache
    // restore after pagehide teardown) must be reused from `takenSources`
    // instead of re-created: the second createMediaElementSource call always
    // throws, and falling back to volume control while the element's audio is
    // still routed into the old (now disconnected) graph would mute it for
    // good. Reconnecting a kept-alive source node revives the audio.
    const existing = takenSources.get(el)
    if (existing) {
      source = existing
    } else {
      source = ctx.createMediaElementSource(el)
      takenSources.set(el, source)
    }
  } catch (err) {
    log.warn('createMediaElementSource failed; degrading to volume', err)
    return null
  }

  const gain = ctx.createGain()
  const channelNode = ctx.createGain()
  channelNode.channelCount = 2
  channelNode.channelCountMode = 'max'
  channelNode.channelInterpretation = 'speakers'
  const panner = typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null
  const fallbackLimiter = ctx.createDynamicsCompressor()
  let currentLimiterSettings: LimiterSettings = { ...DEFAULT_LIMITER_OFF }
  applyLimiter(fallbackLimiter, ctx.currentTime, currentLimiterSettings)

  // Tracks the last gain we applied (dB) so setGain can pick a time constant
  // based on direction: attack fast when pulling a loud tab down, release slow
  // when boosting a quiet one up. Initial GainNode.gain.value is 1.0 == 0 dB.
  let currentGainDb = 0

  // Slew limiter on the DECISION path: rises capped, drops instant. Starts at
  // 0 dB, matching GainNode.gain.value's factory default on a fresh chain.
  const slew = new GainSlew({ maxRiseDbPerSec: GAIN_RISE_RATE_DB_PER_S })
  let firstDecision = true

  // Reaction-speed tier (2.1): multiplies the smoothing time constants and
  // divides the rise rate. Guarded so a corrupt SET_CONFIG value can only fall
  // back to the tuned normal feel, never zero/negative time constants.
  let responseScale = 1
  function applyResponseScale(): void {
    slew.setMaxRiseDbPerSec(GAIN_RISE_RATE_DB_PER_S / responseScale)
  }

  // Playback chain: start synchronously with DynamicsCompressorNode fallback,
  // then seamlessly hot-swap to the 5 ms 4× True-Peak lookahead AudioWorklet.
  source.connect(gain)
  gain.connect(channelNode)
  const preLimiterNode: AudioNode = panner ?? channelNode
  if (panner) {
    channelNode.connect(panner)
    panner.connect(fallbackLimiter)
  } else {
    channelNode.connect(fallbackLimiter)
  }
  fallbackLimiter.connect(ctx.destination)

  let limiterWorklet: AudioWorkletNode | null = null
  void (limiterWorkletReady ?? Promise.resolve(false)).then((ready) => {
    if (!ready || disposed || ctx.state === 'closed') return
    try {
      // Omit outputChannelCount so mono, stereo, and 6-channel surround pass natively.
      const node = new AudioWorkletNode(ctx, 'lookahead-limiter', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
      })
      node.port.postMessage({
        type: 'config',
        enabled: currentLimiterSettings.enabled,
        thresholdDb: currentLimiterSettings.thresholdDb,
        releaseMs: currentLimiterSettings.releaseMs,
      })
      preLimiterNode.connect(node)
      node.connect(ctx.destination)
      preLimiterNode.disconnect(fallbackLimiter)
      fallbackLimiter.disconnect()
      limiterWorklet = node
    } catch (err) {
      log.warn('Lookahead limiter node creation failed; using DynamicsCompressor fallback', err)
    }
  })

  // Measurement chain (parallel). We must connect the worklet to destination
  // or Chrome will not pull samples through it. The processor outputs silence.
  let worklet: AudioWorkletNode | null = null
  let listener: ((ev: MessageEvent) => void) | null = null
  // Use the caller's set when upgrading (so existing subscribers + their
  // unsubscribes keep working against the same set); otherwise a fresh one.
  const lufsCbs = sharedLufsCbs ?? new Set<(u: LufsUpdate) => void>()
  // Guard against the async worklet-ready firing after dispose(): without this,
  // a fast SPA navigation that removes the element before the worklet finishes
  // loading would resurrect nodes on a torn-down chain and throw.
  let disposed = false

  void (workletReady ?? Promise.resolve()).then(() => {
    if (disposed || ctx.state === 'closed') return
    try {
      worklet = new AudioWorkletNode(ctx, 'lufs-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        // Channel handling (Web Audio "computedNumberOfChannels" semantics):
        // 'clamped-max' delivers the source's NATIVE channel count up to
        // channelCount. A mono element therefore arrives as 1 channel and the
        // processor's mono guard can skip the R pass — 'explicit' 2ch would
        // up-mix mono to identical L/R and double the K-weighted energy,
        // biasing mono LUFS +3 dB (the mono regression shipped in 2.0.1).
        // >2-channel elements (5.1) are down-mixed to stereo by Chrome itself
        // with the 'speakers' table (centre at 0.707 into L/R, LFE dropped) —
        // the raw 6-channel input the default 'max' mode handed the processor
        // (which reads only input[0]/input[1], dropping centre/LFE) cannot
        // recur.
        channelCount: 2,
        channelCountMode: 'clamped-max',
        channelInterpretation: 'speakers',
      })
    } catch (err) {
      // Worklet construct failed (e.g. module never registered under that name).
      log.warn('LUFS worklet node creation failed', err)
      return
    }
    listener = (ev: MessageEvent) => {
      const data = ev.data as {
        type?: string
        shortTerm?: number
        blockCount?: number
        momentary?: number
        integrated?: number
        truePeakDb?: number
        lra?: number
      }
      if (data?.type !== 'lufs') return
      const update: LufsUpdate = {
        shortTerm: data.shortTerm ?? -Infinity,
        blockCount: data.blockCount ?? 0,
        // momentary/integrated are emitted by the worklet but were dropped here
        // in 1.0. 2.0 forwards them. Legacy/older worklets that don't emit
        // these fields degrade gracefully to -Infinity.
        momentary: data.momentary ?? -Infinity,
        integrated: data.integrated ?? -Infinity,
        // truePeakDb/lra arrive only from the 2.0 worklet (Phase B). Until then
        // every update carries -Infinity so downstream code can treat "absent"
        // uniformly as "not measured yet".
        truePeakDb: data.truePeakDb ?? -Infinity,
        lra: data.lra ?? -Infinity,
      }
      for (const cb of lufsCbs) cb(update)
    }
    worklet.port.onmessage = listener
    source.connect(worklet)
    worklet.connect(ctx.destination)
  })

  return {
    setGain(gainDb: number, mode = 'adaptive') {
      if (ctx.state === 'closed') return
      const now = performance.now()
      // Power-off sends exactly one decision. Slewing upward from a cut would
      // stop partway to unity without another heartbeat. Let the AudioParam
      // finish the transition itself and resume future decisions from 0 dB.
      if (mode === 'bypass') {
        firstDecision = false
        currentGainDb = 0
        slew.seed(0, now)
        gain.gain.setTargetAtTime(1, ctx.currentTime, 0.03)
        return
      }
      // A replacement element inherits the existing lock before its first
      // render. Starting again at unity would briefly undo both cuts and boosts.
      if (firstDecision && mode === 'locked') {
        currentGainDb = gainDb
        slew.seed(gainDb, now)
        gain.gain.setValueAtTime(dbToGain(gainDb), ctx.currentTime)
      }
      firstDecision = false
      // Direction-aware smoothing unchanged (see below), but the setpoint first
      // passes the slew limiter: rises may only climb GAIN_RISE_RATE_DB_PER_S
      // (÷ responseScale), drops land instantly. The volume-fallback path needs
      // no slewing (it cannot boost). Verified offline via eval/ scenarios +
      // manual listening; no unit test per the project's pure-functions-only rule.
      const slewed = slew.next(gainDb, now)
      // Direction-aware smoothing: a decrease (loud → target) attacks fast
      // because reducing gain never clicks; an increase (quiet → target)
      // releases slowly to avoid zipper noise. This is the asymmetry you want
      // for a loudness balancer — the painful case is a too-loud source, and
      // that's the one we now resolve in ~60 ms instead of ~150 ms.
      const tc = (slewed < currentGainDb ? GAIN_ATTACK_TC : GAIN_SMOOTH_TC) * responseScale
      gain.gain.setTargetAtTime(dbToGain(slewed), ctx.currentTime, tc)
      currentGainDb = slewed
    },
    setResponseScale(scale: number) {
      if (!Number.isFinite(scale) || scale <= 0) return
      responseScale = scale
      applyResponseScale()
    },
    setLimiter(settings) {
      currentLimiterSettings = { ...settings }
      if (limiterWorklet) {
        try {
          limiterWorklet.port.postMessage({
            type: 'config',
            enabled: settings.enabled,
            thresholdDb: settings.thresholdDb,
            releaseMs: settings.releaseMs,
          })
          return
        } catch {
          limiterWorklet = null
        }
      }
      applyLimiter(fallbackLimiter, ctx.currentTime, settings)
    },
    onLufs(cb) {
      lufsCbs.add(cb)
      return () => lufsCbs.delete(cb)
    },
    resetLufs() {
      // The worklet may not have been wired up yet (async addModule). Guard so
      // a reset racing the upgrade path can't throw into the audio thread.
      if (worklet) {
        try {
          worklet.port.postMessage({ type: 'reset' })
        } catch {
          /* port closed mid-teardown — ignore */
        }
      }
    },
    setChannelProcessing({ monoMix, balance }) {
      if (ctx.state === 'closed') return
      if (monoMix) {
        channelNode.channelCount = 1
        channelNode.channelCountMode = 'explicit'
      } else {
        channelNode.channelCount = 2
        channelNode.channelCountMode = 'max'
      }
      channelNode.channelInterpretation = 'speakers'
      if (panner && typeof balance === 'number' && Number.isFinite(balance)) {
        const clamped = Math.min(CHANNEL_BALANCE_MAX, Math.max(CHANNEL_BALANCE_MIN, balance))
        panner.pan.setTargetAtTime(clamped, ctx.currentTime, 0.02)
      }
    },
    getFallbackReason() {
      return null
    },
    dispose() {
      disposed = true
      lufsCbs.clear()
      try {
        if (worklet && listener) worklet.port.removeEventListener('message', listener)
        worklet?.disconnect()
      } catch {
        /* ignore */
      }
      try {
        limiterWorklet?.disconnect()
      } catch {
        /* ignore */
      }
      try {
        source.disconnect()
        gain.disconnect()
        channelNode.disconnect()
        panner?.disconnect()
        fallbackLimiter.disconnect()
      } catch {
        /* ignore */
      }
      // Do NOT close the shared context — other elements still use it.
      attachedSources.delete(el)
    },
  }
}

/**
 * Upgrade one pending lazy element to a full Web Audio chain, swapping its lazy
 * handle's internal impl in place (so MediaManager's reference stays valid).
 * Called from `ensureContextAndUpgrade()` for every pending entry. If the
 * element can't be taken over (page/DRM already claimed it) the handle stays on
 * volume control.
 *
 * The lazy handle's callback set is passed through so the worklet writes into
 * the SAME set the content script subscribed to — existing subscribers (and
 * their unsubscribe functions) keep working with zero re-subscription.
 */
function upgradeTakeover(el: HTMLMediaElement): void {
  const idx = pending.findIndex((p) => p.el === el)
  const entry = idx >= 0 ? pending[idx] : undefined
  if (idx >= 0) pending.splice(idx, 1)

  // Re-check DRM & CORS taint right before building the Web Audio graph: an
  // element attached while empty or same-origin may have since loaded a
  // protected or cross-origin src without `crossOrigin`.
  if (isDrmProtected(el)) return
  if (isCorsTainted(el)) {
    entry?.onCorsTainted?.()
    return
  }

  // Build against the lazy handle's subscriber set when present.
  const full = buildWebAudioHandle(el, entry?.lufsCbs)
  if (full && entry?.upgrade) {
    entry.upgrade(full)
  } else if (full) {
    // No lazy handle to swap (shouldn't happen in practice) — release the chain.
    full.dispose()
  }
}

// ---------------------------------------------------------------------------
// Limiter helpers — map user-facing limiter settings onto a DynamicsCompressor.
// ---------------------------------------------------------------------------

const DEFAULT_LIMITER_OFF: LimiterSettings = {
  enabled: false,
  thresholdDb: 0,
  kneeDb: 40,
  ratio: 1,
  attackMs: 0,
  releaseMs: 250,
}

// Clamp a limiter param into a [lo, hi] range. DynamicsCompressorNode would
// otherwise clamp silently AND log a console warning when fed an out-of-range
// value (e.g. "value 30 outside nominal range [1, 20]"); clamping here also
// neutralises stale persisted settings from an older extension version
// (ratio=30) so they can't re-trigger the warning on every SET_LIMITER.
export const clampLimiter = (v: number, [lo, hi]: readonly [number, number]): number =>
  v < lo ? lo : v > hi ? hi : v

function applyLimiter(node: DynamicsCompressorNode, time: number, settings: LimiterSettings): void {
  if (settings.enabled) {
    node.threshold.setValueAtTime(clampLimiter(settings.thresholdDb, [-100, 0]), time)
    node.knee.setValueAtTime(clampLimiter(settings.kneeDb, [0, 40]), time)
    node.ratio.setValueAtTime(clampLimiter(settings.ratio, [1, 20]), time)
    node.attack.setValueAtTime(clampLimiter(settings.attackMs, [0, 1000]) / 1000, time)
    node.release.setValueAtTime(clampLimiter(settings.releaseMs, [0, 1000]) / 1000, time)
  } else {
    // Bypass: threshold at 0 dB with 1:1 ratio = no compression.
    node.threshold.setValueAtTime(0, time)
    node.knee.setValueAtTime(40, time)
    node.ratio.setValueAtTime(1, time)
    node.attack.setValueAtTime(0, time)
    node.release.setValueAtTime(0.25, time)
  }
}

// ---------------------------------------------------------------------------
// Volume-only fallback (PRD §10.5)
// ---------------------------------------------------------------------------

export function makeVolumeFallback(
  el: HTMLMediaElement,
  reason: FallbackReason | null = null,
): AudioGraphHandle {
  /**
   * The element's volume as the site/user had it, captured the first time we
   * actually attenuate. Restored on dispose and whenever gain returns to ≥0 dB
   * so un-hooking or bypassing doesn't leave it parked at a reduced level.
   */
  let baseVolume: number | null = null
  return {
    // Attenuate-only, relative to the captured base. The SW drives cold /
    // bypassed / fallback tabs at a constant 0 dB ~10×/s — treating that as
    // "set el.volume = dbToGain(0) = 1" would stomp the site's own slider
    // (e.g. Netflix volume pinned to max) or blast a site-restored low
    // volume during the pre-gesture lazy phase. Unity-or-boost is therefore
    // a no-op when unattenuated; if we previously attenuated, returning to
    // ≥0 dB restores the captured baseVolume and releases it.
    setGain(gainDb: number) {
      if (gainDb >= 0) {
        if (baseVolume !== null) {
          el.volume = baseVolume
          baseVolume = null
        }
        return
      }
      if (baseVolume === null) baseVolume = el.volume
      const linear = dbToGain(gainDb)
      el.volume = Math.max(0, Math.min(1, baseVolume * linear))
    },
    setResponseScale() {
      /* no-op: volume fallback applies decisions instantly by design */
    },
    setLimiter() {
      /* no-op: volume fallback cannot limit */
    },
    onLufs() {
      /* no measurement in fallback mode */
      return () => {}
    },
    resetLufs() {
      /* no worklet to reset in fallback mode */
    },
    setChannelProcessing() {
      /* no-op: volume fallback cannot alter channel routing */
    },
    getFallbackReason() {
      return reason
    },
    dispose(reason) {
      // Native playback has no source node to disconnect. Never pause an
      // ordinary DOM move, bypass, or upgrade to the full Web Audio chain.
      if (reason === 'superseded' && !el.paused) el.pause()
      if (baseVolume !== null) el.volume = baseVolume
    },
  }
}
