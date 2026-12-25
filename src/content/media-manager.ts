/**
 * Media-element discovery for the content script (PRD §6.1.1, §10.4).
 *
 * Video/audio sites are SPAs: `<video>` elements come and go as the user
 * navigates or as ads insert themselves. The MediaManager watches the DOM with
 * a MutationObserver, attaches to every new media element, and detaches from
 * ones that leave. The "which element do we report loudness for?" decision is
 * the pure, unit-tested {@link pickPrimaryMedia} function below.
 */

import type { AudioGraphHandle } from './audio-graph'

/** Minimal shape we need from a media element to pick a primary one. */
export interface MediaCandidate {
  el: HTMLMediaElement
  videoWidth: number
  duration: number
  /** offsetParent === null means the element is not rendered (display:none etc). */
  visible: boolean
  muted: boolean
  /**
   * Whether the element is actively playing. On infinite-feed sites (Instagram
   * Reels, Douyin, TikTok) several `<video>` elements coexist in the DOM — the
   * currently visible reel plus pre-loaded neighbours. They share the same
   * videoWidth and similar durations, so size/duration scoring alone can't tell
   * them apart and the primary jitters between elements as the user scrolls,
   * which starves the LUFS pipeline. `!paused && !ended` is the only reliable
   * "this is the one the user is hearing right now" signal.
   */
  paused: boolean
  ended: boolean
}

/**
 * Decide which media element on a page should drive the loudness report.
 *
 * Heuristic (PRD §10.4): the primary element is the one that is biggest,
 * longest, visible and not muted — the union-optimal pick. Ads and preview
 * thumbnails lose to the main player.
 *
 * Pure and side-effect free so it can be unit-tested without a DOM.
 */
export function pickPrimaryMedia(candidates: MediaCandidate[]): MediaCandidate | null {
  if (candidates.length === 0) return null
  if (candidates.length === 1) return candidates[0]!

  let best = candidates[0]!
  let bestScore = score(best)
  for (let i = 1; i < candidates.length; i++) {
    const c = candidates[i]!
    const sc = score(c)
    if (sc > bestScore) {
      best = c
      bestScore = sc
    }
  }
  // If every candidate is invisible or muted, the "winner" is still penalised
  // (score < 0). Don't promote a muted preview thumbnail to primary — return
  // null so the SW stops balancing against a meaningless target.
  return bestScore < 0 ? null : best
}

/**
 * Score a candidate higher when it is visible, unmuted, larger and longer.
 * Visibility and mutedness are gates (invisible/muted elements are heavily
 * penalised); size/duration break ties.
 */
function score(c: MediaCandidate): number {
  let s = 0
  // Gates: invisible or muted elements are almost certainly not the main media.
  s += c.visible ? 0 : -1_000_000
  s += c.muted ? -1_000_000 : 0
  // Playing gate: on multi-video feed pages (Reels/Douyin/TikTok) many elements
  // coexist with identical size/duration, so the deciding signal is "which one
  // is actually playing". A paused/ended element is almost never what the user
  // is hearing — penalise it harder than muted (which is -1e6) but below the
  // "all candidates bad" threshold so a single paused element can still win if
  // nothing else is playing (e.g. between reels). Picked via 1e6 > x > 5e5.
  s += c.paused || c.ended ? -500_000 : 0
  // videoWidth is the strongest signal for video (a 1280px-wide main player
  // dwarfs a 320px ad). Use 1 for audio (videoWidth is 0).
  s += (c.videoWidth || 0) * 10
  // Duration: the main video is usually minutes long; ads/previews are short.
  if (Number.isFinite(c.duration) && c.duration > 0) {
    s += Math.min(c.duration, 3600)
  }
  return s
}

/**
 * Whether `el` is a superseded seamless-replacement placeholder node that must
 * not stay connected to the Web Audio output graph.
 *
 * Bilibili's `bpx-player` swaps `<video>` elements during background/Space
 * resume or quality changes by tagging the old `<video>` with
 * `bpx-player-seamless-replacement` and inserting a new `<video>` sibling in
 * `.bpx-player-video-wrap`. When the player's teardown stalls, the old
 * `<video>` remains in the DOM playing (`paused === false`) while controls bind
 * to the new `<video>`, producing offset double audio that keeps playing even
 * after pausing.
 *
 * Once a non-replacement sibling media element in the same parent has playable
 * data (`readyState >= 2`) or has advanced (`currentTime > 0`), detaching the
 * `bpx-player-seamless-replacement` element disconnects its
 * `MediaElementAudioSourceNode` and silences the ghost stream immediately.
 */
export function isSupersededMedia(el: HTMLMediaElement): boolean {
  if (!el.classList?.contains(REPLACEMENT_CLASS)) return false
  const parent = el.parentElement
  if (!parent) return false
  const siblings = parent.querySelectorAll<HTMLMediaElement>('video, audio')
  for (let i = 0; i < siblings.length; i++) {
    const sibling = siblings[i]!
    if (sibling === el) continue
    if (sibling.classList?.contains(REPLACEMENT_CLASS)) continue
    if (sibling.readyState >= 2 || sibling.currentTime > 0) return true
  }
  return false
}

const REPLACEMENT_CLASS = 'bpx-player-seamless-replacement'

function mediaSource(el: HTMLMediaElement): MediaProvider | string {
  return el.srcObject ?? (el.currentSrc || el.src)
}

/**
 * Whether the manager should attach to a media element at all. We skip elements
 * that are far too short to be real media (data: URIs, zero-length beeps),
 * ones already detached from the DOM, and superseded replacement placeholders.
 * Attaching is cheap but re-creating an AudioContext source for a 0.1s blip is
 * wasteful.
 */
export function shouldAttach(el: HTMLMediaElement): boolean {
  if (!el.isConnected) return false
  if (isSupersededMedia(el)) return false
  // A media element with no source at all can still load one later, so don't
  // reject on missing src; but a finite non-positive duration usually means a
  // decorative blip. NaN duration (streaming, not yet known) is fine.
  const d = el.duration
  if (Number.isFinite(d) && d > 0 && d < 0.2) return false
  return true
}

/**
 * Discover every `<video>` and `<audio>` element under `root`, recursing into
 * open Shadow DOM trees (e.g. modern Web Component players such as Reddit's
 * `shreddit-player`). Optionally invokes `onShadowRoot` for each discovered
 * open shadow root so callers can attach a MutationObserver to it once.
 */
export function queryAllMediaElements(
  root: Document | ShadowRoot = document,
  onShadowRoot?: (sr: ShadowRoot) => void,
): HTMLMediaElement[] {
  const results: HTMLMediaElement[] = []
  const stack: Array<Document | ShadowRoot> = [root]
  const visited = new Set<Document | ShadowRoot>([root])

  while (stack.length > 0) {
    const current = stack.pop()!
    const media = current.querySelectorAll<HTMLMediaElement>('video, audio')
    for (let i = 0; i < media.length; i++) {
      results.push(media[i]!)
    }
    const all = current.querySelectorAll('*')
    for (let i = 0; i < all.length; i++) {
      const sr = all[i]!.shadowRoot
      if (sr && !visited.has(sr)) {
        visited.add(sr)
        onShadowRoot?.(sr)
        stack.push(sr)
      }
    }
  }
  return results
}

/**
 * Watches the document (and any open Shadow DOM subtrees) for media elements
 * and keeps an {@link AudioGraphHandle} attached to each. Tracks which element
 * is the "primary" one so the content script knows where to read loudness from.
 */
export class MediaManager {
  private readonly handles = new Map<HTMLMediaElement, AudioGraphHandle>()
  // A replacement marker can disappear or the successor can temporarily lose
  // readyState. Neither event makes the old, still-playing source safe to reconnect.
  private readonly retired = new WeakMap<HTMLMediaElement, MediaProvider | string>()
  private readonly observedRoots = new Set<ShadowRoot>()
  private readonly observedPipWindows = new Map<Window, { doc: Document; onPageHide: () => void }>()
  private readonly observer: MutationObserver
  private readonly classObserver: MutationObserver
  private primary: HTMLMediaElement | null = null
  private lastHandledEvent: Event | null = null
  private stopped = false
  /** Called whenever the primary media element changes (may be null). */
  onPrimaryChange: ((primary: HTMLMediaElement | null) => void) | null = null
  /** Called on capture-phase `play`/`playing` (including inside Shadow DOM). */
  onMediaPlay: ((el: HTMLMediaElement) => void) | null = null

  /**
   * Document-level delegate for media events that change which element is
   * "playing" or change its scored attributes (duration, videoWidth). Wired in
   * {@link start}, removed in {@link stop}. Capture phase so we hear events
   * from elements that stopPropagation (some SPAs do). One listener for all
   * elements — cheaper than per-element addEventListener and survives DOM
   * recycling without re-binding.
   */
  private readonly onMediaEvent = (ev: Event): void => {
    if (ev === this.lastHandledEvent) return
    this.lastHandledEvent = ev
    const el = ev.target as HTMLMediaElement | null
    if (!el) return
    if (this.retired.has(el) && (ev.type === 'loadedmetadata' || ev.type === 'play')) {
      // srcObject and <source> changes need not mutate the element's src attribute.
      if (this.canReuse(el)) this.rescan()
    }
    if (!this.handles.has(el)) return
    // A new source loaded into an existing media element (SPA video swap,
    // Reels/TikTok next clip, ad insert, …). The worklet's block counter, ring
    // buffer and K-weighting states still reflect the PREVIOUS content; without
    // a reset the new clip's first few hundred ms would be measured against a
    // half-mixed window and reported as "trusted" (blockCount > 0), driving the
    // gain from a contaminated reading. Reset BEFORE the repick so a primary
    // change driven by loadstart (the common Reels case) sees a clean pipeline.
    if (ev.type === 'loadstart' || ev.type === 'emptied') {
      this.handles.get(el)?.resetLufs()
    }
    // A replacement <video> becoming playable/playing/paused supersedes any
    // lingering `bpx-player-seamless-replacement` sibling; prune it before
    // repicking so we disconnect its ghost audio immediately.
    this.pruneSuperseded()
    // play/pause/durationchange/loadedmetadata all shift the primary scoring
    // (F4 weights !paused heavily; duration/videoWidth feed the tie-breakers).
    // A cheap repick — no DOM query, no attach/detach — so firing on every
    // play/pause is fine even on Reels/Douyin where these fire constantly.
    this.repickPrimary()
    if (ev.type === 'play' || ev.type === 'playing') {
      this.onMediaPlay?.(el)
    }
  }

  constructor(private readonly attach: (el: HTMLMediaElement) => AudioGraphHandle | null) {
    // attributeFilter on 'src': Reels/Douyin recycle <video> nodes by swapping
    // src rather than creating new elements, so childList-only observation
    // missed the "new clip loaded into the same node" transition entirely.
    // Without this the primary stayed glued to a stale clip's LUFS readings.
    //
    // Mutation coalescing: on DOM-busy sites (Twitter, Reddit, infinite-scroll)
    // the observer can fire dozens of times per frame. Each synchronous rescan()
    // does a querySelectorAll + full diff, which is wasteful when the next
    // mutation is already queued. We set a dirty flag and schedule ONE rescan
    // per microtask via queueMicrotask — within a single JS turn every batched
    // mutation collapses into a single query.
    let rescanQueued = false
    let pendingRepick = false
    this.observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'attributes' && m.attributeName === 'src') {
          pendingRepick = true
        }
      }
      if (!rescanQueued) {
        rescanQueued = true
        queueMicrotask(() => {
          rescanQueued = false
          const shouldRepick = pendingRepick
          pendingRepick = false
          if (this.stopped) return
          this.rescan()
          if (shouldRepick) this.repickPrimary()
        })
      }
    })

    // Per-element class observer (non-subtree, attached media elements only) so
    // tagging an existing `<video>` as `bpx-player-seamless-replacement` after
    // its replacement is already ready detaches the ghost element immediately
    // without observing document-wide `class` churn.
    let pruneQueued = false
    this.classObserver = new MutationObserver(() => {
      if (!pruneQueued) {
        pruneQueued = true
        queueMicrotask(() => {
          pruneQueued = false
          if (this.stopped) return
          this.pruneSuperseded()
        })
      }
    })
  }

  private readonly onPipEnter = (ev: Event): void => {
    const pipWin = (ev as Event & { window?: Window }).window ?? getDocumentPip()?.window ?? null
    if (!pipWin || this.stopped) return
    this.attachPipWindow(pipWin)
    this.rescan()
  }

  /** Begin watching. Performs an initial scan. */
  start(): void {
    this.stopped = false
    const docPip = getDocumentPip()
    if (docPip) {
      docPip.addEventListener('enter', this.onPipEnter)
      if (docPip.window) this.attachPipWindow(docPip.window)
    }
    this.rescan()
    this.observer.observe(document.documentElement, MEDIA_OBSERVER_OPTIONS)
    // Media-event delegation: these fire before/around DOM mutations on feed
    // sites and carry the "which element is actually playing now" truth that
    // neither childList nor src-attribute observation can infer.
    for (const type of MEDIA_REPICK_EVENTS) {
      document.addEventListener(type, this.onMediaEvent, { capture: true })
    }
  }

  stop(): void {
    this.stopped = true
    this.observer.disconnect()
    this.classObserver.disconnect()
    getDocumentPip()?.removeEventListener('enter', this.onPipEnter)
    for (const pipWin of Array.from(this.observedPipWindows.keys())) {
      this.detachPipWindow(pipWin)
    }
    for (const type of MEDIA_REPICK_EVENTS) {
      document.removeEventListener(type, this.onMediaEvent, { capture: true })
    }
    for (const sr of this.observedRoots) {
      for (const type of MEDIA_REPICK_EVENTS) {
        sr.removeEventListener(type, this.onMediaEvent, { capture: true })
      }
    }
    this.observedRoots.clear()
    for (const handle of this.handles.values()) handle.dispose()
    this.handles.clear()
    this.primary = null
  }

  /** Current primary media element, or null if none attached. */
  getPrimary(): HTMLMediaElement | null {
    return this.primary
  }

  /** All currently-attached handles. */
  getHandles(): AudioGraphHandle[] {
    return Array.from(this.handles.values())
  }

  /** Handle for a specific element, or undefined if not attached. */
  getHandleFor(el: HTMLMediaElement): AudioGraphHandle | undefined {
    return this.handles.get(el)
  }

  /** Re-scan the DOM (and open Shadow DOMs / Document PiP windows), attach to new media, detach from gone media, re-pick primary. */
  rescan(): void {
    const onShadowRoot = (sr: ShadowRoot): void => {
      if (this.observedRoots.has(sr)) return
      this.observedRoots.add(sr)
      this.observer.observe(sr, MEDIA_OBSERVER_OPTIONS)
      for (const type of MEDIA_REPICK_EVENTS) {
        sr.addEventListener(type, this.onMediaEvent, { capture: true })
      }
    }

    const activePipWin = getDocumentPip()?.window
    if (activePipWin && !activePipWin.closed && !this.observedPipWindows.has(activePipWin)) {
      this.attachPipWindow(activePipWin)
    }

    const elements = queryAllMediaElements(document, onShadowRoot)
    for (const [pipWin, entry] of Array.from(this.observedPipWindows.entries())) {
      if (pipWin.closed) {
        this.detachPipWindow(pipWin)
        continue
      }
      elements.push(...queryAllMediaElements(entry.doc, onShadowRoot))
    }

    // A DOM move (e.g. PiP) is reversible. A confirmed replacement retires
    // this source even if Bilibili leaves its element in the document.
    for (const el of Array.from(this.handles.keys())) {
      if (!elements.includes(el)) this.detach(el)
    }

    // Attach new elements.
    let attached = false
    for (const el of elements) {
      if (isSupersededMedia(el)) {
        this.retire(el)
        continue
      }
      if (this.handles.has(el)) continue
      if (this.retired.has(el) && !this.canReuse(el)) continue
      if (!shouldAttach(el)) continue
      const handle = this.attach(el)
      if (handle) {
        this.retired.delete(el)
        this.handles.set(el, handle)
        this.classObserver.observe(el, { attributes: true, attributeFilter: ['class'] })
        attached = true
      }
    }

    // Re-pick primary whenever the candidate set may have changed.
    if (attached || this.primary === null || !this.primary.isConnected) {
      this.repickPrimary()
    }
  }

  private attachPipWindow(pipWin: Window): void {
    const pipDoc = pipWin.document
    if (!pipDoc || this.observedPipWindows.has(pipWin)) return
    const onPageHide = (): void => {
      this.detachPipWindow(pipWin)
      if (!this.stopped) this.rescan()
    }
    this.observedPipWindows.set(pipWin, { doc: pipDoc, onPageHide })
    pipWin.addEventListener('pagehide', onPageHide, { once: true })
    if (pipDoc.documentElement) {
      this.observer.observe(pipDoc.documentElement, MEDIA_OBSERVER_OPTIONS)
    }
    for (const type of MEDIA_REPICK_EVENTS) {
      pipDoc.addEventListener(type, this.onMediaEvent, { capture: true })
    }
  }

  private detachPipWindow(pipWin: Window): void {
    const entry = this.observedPipWindows.get(pipWin)
    if (!entry) return
    this.observedPipWindows.delete(pipWin)
    pipWin.removeEventListener('pagehide', entry.onPageHide)
    for (const type of MEDIA_REPICK_EVENTS) {
      entry.doc.removeEventListener(type, this.onMediaEvent, { capture: true })
    }
  }

  private pruneSuperseded(): void {
    let pruned = false
    for (const el of Array.from(this.handles.keys())) {
      if (isSupersededMedia(el)) {
        this.retire(el)
        pruned = true
      }
    }
    // While two hidden players coexist, neither may have won the last pick.
    if (pruned && this.primary === null) this.repickPrimary()
  }

  private canReuse(el: HTMLMediaElement): boolean {
    const source = mediaSource(el)
    return !!source && source !== this.retired.get(el) && !el.classList.contains(REPLACEMENT_CLASS)
  }

  private retire(el: HTMLMediaElement): void {
    if (this.retired.has(el)) return
    this.retired.set(el, mediaSource(el))
    if (this.handles.has(el)) this.detach(el, 'superseded')
    else if (!el.paused) el.pause() // Already replaced before our first scan, still native.
  }

  private detach(el: HTMLMediaElement, reason?: 'superseded'): void {
    const handle = this.handles.get(el)
    if (handle) {
      handle.dispose(reason)
      this.handles.delete(el)
    }
    const wasPrimary = this.primary === el
    if (wasPrimary) this.primary = null
    // If we just removed the primary, re-pick synchronously so the orchestrator
    // is told immediately (it unsubscribes the dead element's LUFS callback and
    // stops reporting stale readings) rather than waiting for the next rescan.
    if (wasPrimary) this.repickPrimary()
  }

  private repickPrimary(): void {
    const candidates: MediaCandidate[] = Array.from(this.handles.keys()).map((el) => ({
      el,
      videoWidth: (el as HTMLVideoElement).videoWidth || 0,
      duration: Number.isFinite(el.duration) ? el.duration : 0,
      visible: el.offsetParent !== null,
      muted: el.muted,
      paused: el.paused,
      ended: el.ended,
    }))
    const picked = pickPrimaryMedia(candidates)
    const next = picked ? picked.el : null
    if (next !== this.primary) {
      // Before the new primary's loudness drives anything, reset its LUFS
      // pipeline. A newly-promoted element was previously a non-primary (or a
      // detached neighbour on a feed page): its worklet has been accumulating
      // blocks against whatever it was playing before, and those stale readings
      // would bleed into the first balance decisions after the switch. The
      // loadstart/emptied handler above covers src swaps on the SAME element;
      // this covers a switch BETWEEN elements. The volume-only fallback's
      // resetLufs() is a no-op, so this is safe unconditionally.
      if (next) this.handles.get(next)?.resetLufs()
      this.primary = next
      this.onPrimaryChange?.(next)
    }
  }
}

const MEDIA_OBSERVER_OPTIONS: MutationObserverInit = {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ['src'],
}

interface DocumentPictureInPictureLike extends EventTarget {
  window?: Window | null
}

function getDocumentPip(): DocumentPictureInPictureLike | undefined {
  return (window as Window & { documentPictureInPicture?: DocumentPictureInPictureLike })
    .documentPictureInPicture
}

/**
 * Media events whose firing should trigger a primary re-pick. Each changes a
 * scored attribute: play/pause flip the dominant `!paused` signal;
 * durationchange/loadedmetadata fill in duration (and videoWidth for video)
 * which break size/duration ties; loadstart fires when a recycled node loads a
 * new src. Captured at the document level by {@link MediaManager.start}.
 */
const MEDIA_REPICK_EVENTS = [
  'play',
  'playing',
  'pause',
  'durationchange',
  'loadedmetadata',
  'loadeddata',
  'loadstart',
  'emptied',
] as const
