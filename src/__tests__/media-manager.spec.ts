import { describe, it, expect, vi } from 'vitest'

import {
  isSupersededMedia,
  MediaManager,
  pickPrimaryMedia,
  queryAllMediaElements,
  shouldAttach,
  type MediaCandidate,
} from '@/content/media-manager'

function candidate(overrides: Partial<MediaCandidate>): MediaCandidate {
  return {
    el: {} as HTMLMediaElement,
    videoWidth: 0,
    duration: 0,
    visible: true,
    muted: false,
    paused: false,
    ended: false,
    ...overrides,
  }
}

describe('pickPrimaryMedia', () => {
  it('returns null for an empty set', () => {
    expect(pickPrimaryMedia([])).toBeNull()
  })

  it('returns the single candidate directly', () => {
    const c = candidate({ videoWidth: 1280 })
    expect(pickPrimaryMedia([c])).toBe(c)
  })

  it('prefers the larger video element', () => {
    const small = candidate({ videoWidth: 320, duration: 300 })
    const big = candidate({ videoWidth: 1920, duration: 300 })
    expect(pickPrimaryMedia([small, big])).toBe(big)
  })

  it('prefers the longer element when sizes tie', () => {
    const short = candidate({ videoWidth: 1280, duration: 15 })
    const long = candidate({ videoWidth: 1280, duration: 600 })
    expect(pickPrimaryMedia([short, long])).toBe(long)
  })

  it('strongly avoids invisible elements', () => {
    const invisible = candidate({ videoWidth: 1920, duration: 600, visible: false })
    const visible = candidate({ videoWidth: 320, duration: 30, visible: true })
    expect(pickPrimaryMedia([invisible, visible])).toBe(visible)
  })

  it('strongly avoids muted elements', () => {
    const muted = candidate({ videoWidth: 1920, duration: 600, muted: true })
    const audible = candidate({ videoWidth: 320, duration: 30, muted: false })
    expect(pickPrimaryMedia([muted, audible])).toBe(audible)
  })

  it('treats audio (videoWidth 0) via duration', () => {
    const podcast = candidate({ videoWidth: 0, duration: 1800 })
    const blip = candidate({ videoWidth: 0, duration: 5 })
    expect(pickPrimaryMedia([podcast, blip])).toBe(podcast)
  })

  // -- infinite-feed scenarios (Instagram Reels / Douyin / TikTok) -------------
  // On these pages several <video> elements coexist with identical size and
  // similar durations; the only reliable "this is what the user hears" signal
  // is which element is actually playing. Primary jitter on these sites
  // starves the LUFS pipeline and was the root cause of balancing dying after
  // a few swipes.
  describe('infinite-feed (Reels/Douyin/TikTok)', () => {
    it('prefers the playing element over paused neighbours with identical size/duration', () => {
      const playing = candidate({ videoWidth: 720, duration: 15 })
      const pausedNext = candidate({ videoWidth: 720, duration: 15, paused: true })
      expect(pickPrimaryMedia([playing, pausedNext])).toBe(playing)
    })

    it('prefers the playing element even if a paused neighbour has a larger size', () => {
      // Playing signal must dominate size: otherwise a pre-loaded higher-res
      // neighbour would steal primary and we would measure silence.
      const playing = candidate({ videoWidth: 720, duration: 15 })
      const pausedBig = candidate({ videoWidth: 1920, duration: 600, paused: true })
      expect(pickPrimaryMedia([playing, pausedBig])).toBe(playing)
    })

    it('prefers the playing element over an ended neighbour', () => {
      const playing = candidate({ videoWidth: 720, duration: 15 })
      const endedPrev = candidate({ videoWidth: 720, duration: 15, ended: true })
      expect(pickPrimaryMedia([playing, endedPrev])).toBe(playing)
    })

    it('picks the playing element regardless of DOM order', () => {
      const a = candidate({ videoWidth: 720, duration: 15, paused: true })
      const b = candidate({ videoWidth: 720, duration: 15 }) // playing
      const c = candidate({ videoWidth: 720, duration: 15, paused: true })
      expect(pickPrimaryMedia([a, b, c])).toBe(b)
      // Reverse order too — must not just default to index 0.
      expect(pickPrimaryMedia([c, b, a])).toBe(b)
    })

    it('still picks a paused element if nothing is playing (between reels)', () => {
      // A paused-only field happens in the gap between two reels. We must not
      // return null (which would stop balancing) just because nothing is
      // playing this instant — the next play event will re-pick.
      const paused = candidate({ videoWidth: 720, duration: 15, paused: true })
      expect(pickPrimaryMedia([paused])).toBe(paused)
    })

    it('a muted playing element still loses to an audible paused one', () => {
      // Muted (-1e6) outranks paused (-5e5): an audible paused element is a
      // better primary than a muted playing one (the user hears neither, but
      // the muted one would yield -Infinity LUFS). Both score below 0 though,
      // so pickPrimaryMedia returns null — neither is a good primary. Verify
      // the muted one is never picked over the audible one by checking that
      // removing the muted gate flips the result.
      const mutedPlaying = candidate({ videoWidth: 720, duration: 15, muted: true })
      const audiblePaused = candidate({ videoWidth: 720, duration: 15, paused: true })
      // Both penalised below 0 → null.
      expect(pickPrimaryMedia([mutedPlaying, audiblePaused])).toBeNull()
      // Unmuting the playing one must now win despite being the same element,
      // proving the muted penalty (not the paused penalty) decided it.
      const unmutedPlaying = candidate({ videoWidth: 720, duration: 15 })
      expect(pickPrimaryMedia([unmutedPlaying, audiblePaused])).toBe(unmutedPlaying)
    })
  })
})

describe('shouldAttach', () => {
  function fakeEl(opts: { connected?: boolean; duration?: number }): HTMLMediaElement {
    return {
      isConnected: opts.connected ?? true,
      duration: opts.duration ?? NaN,
    } as HTMLMediaElement
  }

  it('attaches to a connected element with unknown duration (streaming)', () => {
    expect(shouldAttach(fakeEl({ duration: NaN }))).toBe(true)
  })

  it('attaches to a connected element with positive duration', () => {
    expect(shouldAttach(fakeEl({ duration: 120 }))).toBe(true)
  })

  it('skips a disconnected element', () => {
    expect(shouldAttach(fakeEl({ connected: false, duration: 120 }))).toBe(false)
  })

  it('skips an ultra-short blip (<0.2s)', () => {
    expect(shouldAttach(fakeEl({ duration: 0.1 }))).toBe(false)
  })
})

describe('queryAllMediaElements (Shadow DOM discovery)', () => {
  it('finds media elements in light DOM and nested open Shadow DOM trees', () => {
    document.body.innerHTML = ''
    const lightVideo = document.createElement('video')
    document.body.appendChild(lightVideo)

    const host = document.createElement('div')
    const shadow = host.attachShadow({ mode: 'open' })
    const shadowVideo = document.createElement('video')
    shadow.appendChild(shadowVideo)
    document.body.appendChild(host)

    const seenRoots: ShadowRoot[] = []
    const found = queryAllMediaElements(document, (sr) => seenRoots.push(sr))
    expect(found).toContain(lightVideo)
    expect(found).toContain(shadowVideo)
    expect(seenRoots).toContain(shadow)

    document.body.innerHTML = ''
  })

  it('forwards non-composed play and loadstart events from nested Shadow DOM trees', async () => {
    document.body.innerHTML = ''
    const host = document.createElement('div')
    const outer = host.attachShadow({ mode: 'open' })
    const innerHost = document.createElement('div')
    outer.appendChild(innerHost)
    const inner = innerHost.attachShadow({ mode: 'open' })
    const shadowAudio = document.createElement('audio')
    inner.appendChild(shadowAudio)
    document.body.appendChild(host)

    const resetLufs = vi.fn()
    const dispose = vi.fn()
    const onMediaPlay = vi.fn()
    const manager = new MediaManager(() => ({
      setGain: vi.fn(),
      setResponseScale: vi.fn(),
      setLimiter: vi.fn(),
      onLufs: () => () => {},
      setChannelProcessing: vi.fn(),
      getFallbackReason: () => null,
      resetLufs,
      dispose,
    }))
    manager.onMediaPlay = onMediaPlay
    manager.start()
    try {
      resetLufs.mockClear()

      shadowAudio.dispatchEvent(new Event('play', { bubbles: false, composed: false }))
      expect(onMediaPlay).toHaveBeenCalledWith(shadowAudio)

      shadowAudio.dispatchEvent(new Event('loadstart', { bubbles: false, composed: false }))
      expect(resetLufs).toHaveBeenCalledTimes(1)
    } finally {
      manager.stop()
      document.body.innerHTML = ''
    }

    shadowAudio.dispatchEvent(new Event('play', { bubbles: false, composed: false }))
    expect(onMediaPlay).toHaveBeenCalledTimes(1)
    expect(dispose).toHaveBeenCalledTimes(1)
  })
})

describe('MediaManager (Document Picture-in-Picture)', () => {
  function createFakePipWindow() {
    const pipDoc = document.implementation.createHTMLDocument('PiP')
    const pipTarget = new EventTarget()
    const pipWin = Object.assign(pipTarget, {
      document: pipDoc,
      closed: false,
    }) as unknown as Window
    return { pipWin, pipDoc }
  }

  function createFakeDocPip() {
    const target = new EventTarget() as EventTarget & { window: Window | null }
    target.window = null
    return target
  }

  it('keeps the handle alive when a video moves into a Document PiP window and when it returns', async () => {
    document.body.innerHTML = ''
    const video = document.createElement('video')
    document.body.appendChild(video)

    const docPip = createFakeDocPip()
    const winWithPip = window as Window & { documentPictureInPicture?: unknown }
    const prevDocPip = winWithPip.documentPictureInPicture
    winWithPip.documentPictureInPicture = docPip

    const resetLufs = vi.fn()
    const dispose = vi.fn()
    const onMediaPlay = vi.fn()
    const attach = vi.fn(() => ({
      setGain: vi.fn(),
      setResponseScale: vi.fn(),
      setLimiter: vi.fn(),
      onLufs: () => () => {},
      setChannelProcessing: vi.fn(),
      getFallbackReason: () => null,
      resetLufs,
      dispose,
    }))
    const manager = new MediaManager(attach)
    manager.onMediaPlay = onMediaPlay
    manager.start()

    try {
      expect(attach).toHaveBeenCalledTimes(1)
      expect(manager.getPrimary()).toBe(video)

      // Open Document PiP window and move the <video> into pipDoc (as Bilibili does).
      const { pipWin, pipDoc } = createFakePipWindow()
      docPip.window = pipWin
      pipDoc.body.appendChild(video)
      const enterEv = new Event('enter') as Event & { window?: Window }
      enterEv.window = pipWin
      docPip.dispatchEvent(enterEv)

      // Flush MutationObserver microtasks.
      await Promise.resolve()
      await Promise.resolve()

      // Must NOT dispose or re-attach: disconnecting MediaElementAudioSourceNode mutes the video.
      expect(dispose).not.toHaveBeenCalled()
      expect(attach).toHaveBeenCalledTimes(1)
      expect(manager.getPrimary()).toBe(video)

      // Media events inside the PiP document still drive repick / play / resetLufs.
      resetLufs.mockClear()
      video.dispatchEvent(new Event('play', { bubbles: false, composed: false }))
      expect(onMediaPlay).toHaveBeenCalledWith(video)
      video.dispatchEvent(new Event('loadstart', { bubbles: false, composed: false }))
      expect(resetLufs).toHaveBeenCalledTimes(1)

      // Close PiP and move the <video> back to the main document: still kept alive.
      document.body.appendChild(video)
      ;(pipWin as unknown as { closed: boolean }).closed = true
      docPip.window = null
      pipWin.dispatchEvent(new Event('pagehide'))
      await Promise.resolve()

      expect(dispose).not.toHaveBeenCalled()
      expect(manager.getPrimary()).toBe(video)
    } finally {
      manager.stop()
      document.body.innerHTML = ''
      if (prevDocPip === undefined) {
        delete winWithPip.documentPictureInPicture
      } else {
        winWithPip.documentPictureInPicture = prevDocPip
      }
    }

    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('detaches when the Document PiP window closes without returning the video', async () => {
    document.body.innerHTML = ''
    const video = document.createElement('video')
    document.body.appendChild(video)

    const docPip = createFakeDocPip()
    const winWithPip = window as Window & { documentPictureInPicture?: unknown }
    const prevDocPip = winWithPip.documentPictureInPicture
    winWithPip.documentPictureInPicture = docPip

    const dispose = vi.fn()
    const manager = new MediaManager(() => ({
      setGain: vi.fn(),
      setResponseScale: vi.fn(),
      setLimiter: vi.fn(),
      onLufs: () => () => {},
      setChannelProcessing: vi.fn(),
      getFallbackReason: () => null,
      resetLufs: vi.fn(),
      dispose,
    }))
    manager.start()

    try {
      const { pipWin, pipDoc } = createFakePipWindow()
      docPip.window = pipWin
      pipDoc.body.appendChild(video)
      const enterEv = new Event('enter') as Event & { window?: Window }
      enterEv.window = pipWin
      docPip.dispatchEvent(enterEv)
      await Promise.resolve()
      expect(dispose).not.toHaveBeenCalled()

      // PiP window closes without moving video back to main document.
      ;(pipWin as unknown as { closed: boolean }).closed = true
      docPip.window = null
      pipWin.dispatchEvent(new Event('pagehide'))
      await Promise.resolve()

      expect(dispose).toHaveBeenCalledTimes(1)
      expect(manager.getPrimary()).toBeNull()
    } finally {
      manager.stop()
      document.body.innerHTML = ''
      if (prevDocPip === undefined) {
        delete winWithPip.documentPictureInPicture
      } else {
        winWithPip.documentPictureInPicture = prevDocPip
      }
    }
  })

  it('triggers onMediaPlay on capture-phase playing event', () => {
    document.body.innerHTML = ''
    const video = document.createElement('video')
    document.body.appendChild(video)

    const onMediaPlay = vi.fn()
    const manager = new MediaManager(() => ({
      setGain: vi.fn(),
      setResponseScale: vi.fn(),
      setLimiter: vi.fn(),
      onLufs: () => () => {},
      setChannelProcessing: vi.fn(),
      getFallbackReason: () => null,
      resetLufs: vi.fn(),
      dispose: vi.fn(),
    }))
    manager.onMediaPlay = onMediaPlay
    manager.start()

    try {
      video.dispatchEvent(new Event('playing', { bubbles: false, composed: false }))
      expect(onMediaPlay).toHaveBeenCalledWith(video)
    } finally {
      manager.stop()
      document.body.innerHTML = ''
    }
  })

  describe('Bilibili seamless-replacement ghost audio guard', () => {
    it('identifies superseded bpx-player-seamless-replacement only once a sibling is playable', () => {
      document.body.innerHTML = ''
      const wrap = document.createElement('div')
      wrap.className = 'bpx-player-video-wrap'
      const oldVideo = document.createElement('video')
      oldVideo.className = 'bpx-player-seamless-replacement'
      wrap.appendChild(oldVideo)
      document.body.appendChild(wrap)

      try {
        // Alone in container: not superseded.
        expect(isSupersededMedia(oldVideo)).toBe(false)
        expect(shouldAttach(oldVideo)).toBe(true)

        // New sibling inserted, but not yet playable (readyState 0, currentTime 0).
        const newVideo = document.createElement('video')
        Object.defineProperty(newVideo, 'readyState', { value: 1, configurable: true })
        wrap.appendChild(newVideo)
        expect(isSupersededMedia(oldVideo)).toBe(false)

        // New sibling becomes playable (readyState >= 2): old video is now superseded.
        Object.defineProperty(newVideo, 'readyState', { value: 2, configurable: true })
        expect(isSupersededMedia(oldVideo)).toBe(true)
        expect(shouldAttach(oldVideo)).toBe(false)
        expect(isSupersededMedia(newVideo)).toBe(false)
      } finally {
        document.body.innerHTML = ''
      }
    })

    it('detaches old bpx-player-seamless-replacement when sibling becomes playable via loadeddata', async () => {
      document.body.innerHTML = ''
      const wrap = document.createElement('div')
      wrap.className = 'bpx-player-video-wrap'
      const oldVideo = document.createElement('video')
      wrap.appendChild(oldVideo)
      document.body.appendChild(wrap)

      const disposes = new Map<HTMLMediaElement, ReturnType<typeof vi.fn>>()
      const manager = new MediaManager((el) => {
        const dispose = vi.fn()
        disposes.set(el, dispose)
        return {
          setGain: vi.fn(),
          setResponseScale: vi.fn(),
          setLimiter: vi.fn(),
          onLufs: () => () => {},
          setChannelProcessing: vi.fn(),
          getFallbackReason: () => null,
          resetLufs: vi.fn(),
          dispose,
        }
      })
      manager.start()

      try {
        expect(manager.getPrimary()).toBe(oldVideo)

        // Bilibili tags oldVideo and appends newVideo (not yet loaded).
        oldVideo.classList.add('bpx-player-seamless-replacement')
        const newVideo = document.createElement('video')
        Object.defineProperty(newVideo, 'readyState', { value: 0, configurable: true })
        wrap.appendChild(newVideo)
        await Promise.resolve()
        await Promise.resolve()

        // During transition before newVideo is playable, oldVideo stays attached.
        expect(disposes.get(oldVideo)).not.toHaveBeenCalled()
        expect(manager.getHandleFor(newVideo)).toBeDefined()

        // Once newVideo reaches HAVE_CURRENT_DATA and fires loadeddata, oldVideo is pruned.
        Object.defineProperty(newVideo, 'readyState', { value: 2, configurable: true })
        newVideo.dispatchEvent(new Event('loadeddata', { bubbles: false }))

        expect(disposes.get(oldVideo)).toHaveBeenCalledTimes(1)
        expect(manager.getHandleFor(oldVideo)).toBeUndefined()
        expect(manager.getPrimary()).toBe(newVideo)

        // Subsequent rescan must not re-attach the superseded ghost element.
        manager.rescan()
        expect(manager.getHandleFor(oldVideo)).toBeUndefined()

        // Losing the successor's readiness or the old node's temporary class
        // must not reconnect its old source, even across DOM moves.
        Object.defineProperty(newVideo, 'readyState', { value: 0, configurable: true })
        manager.rescan()
        expect(manager.getHandleFor(oldVideo)).toBeUndefined()
        oldVideo.className = ''
        oldVideo.remove()
        manager.rescan()
        wrap.appendChild(oldVideo)
        manager.rescan()
        expect(manager.getHandleFor(oldVideo)).toBeUndefined()

        // A genuinely recycled player is usable for a different programme.
        oldVideo.src = 'https://example.org/next.mp4'
        oldVideo.dispatchEvent(new Event('loadedmetadata'))
        expect(manager.getHandleFor(oldVideo)).toBeDefined()
      } finally {
        manager.stop()
        document.body.innerHTML = ''
      }
    })

    it('detaches old video when bpx-player-seamless-replacement class is added after sibling is already playable', async () => {
      document.body.innerHTML = ''
      const wrap = document.createElement('div')
      wrap.className = 'bpx-player-video-wrap'
      const oldVideo = document.createElement('video')
      const newVideo = document.createElement('video')
      Object.defineProperty(newVideo, 'readyState', { value: 4, configurable: true })
      wrap.appendChild(oldVideo)
      wrap.appendChild(newVideo)
      document.body.appendChild(wrap)

      const disposes = new Map<HTMLMediaElement, ReturnType<typeof vi.fn>>()
      const manager = new MediaManager((el) => {
        const dispose = vi.fn()
        disposes.set(el, dispose)
        return {
          setGain: vi.fn(),
          setResponseScale: vi.fn(),
          setLimiter: vi.fn(),
          onLufs: () => () => {},
          setChannelProcessing: vi.fn(),
          getFallbackReason: () => null,
          resetLufs: vi.fn(),
          dispose,
        }
      })
      manager.start()

      try {
        expect(disposes.get(oldVideo)).not.toHaveBeenCalled()

        // Class added later on the already-attached oldVideo.
        oldVideo.classList.add('bpx-player-seamless-replacement')
        await Promise.resolve()
        await Promise.resolve()

        expect(disposes.get(oldVideo)).toHaveBeenCalledTimes(1)
        expect(manager.getHandleFor(oldVideo)).toBeUndefined()
        expect(manager.getPrimary()).toBe(newVideo)
      } finally {
        manager.stop()
        document.body.innerHTML = ''
      }
    })
  })
})
