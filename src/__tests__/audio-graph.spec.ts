import { describe, it, expect, afterEach, vi } from 'vitest'

import {
  canCreateContext,
  clampLimiter,
  isCorsTainted,
  isDrmProtected,
  makeVolumeFallback,
} from '@/content/audio-graph'

/**
 * canCreateContext() is the gesture-gate that prevents EqualLoud from creating
 * the AudioContext during a muted-autoplay `play` event (which carries no user
 * activation and would emit the "AudioContext was not allowed to start"
 * warning). It is pure logic over navigator.userActivation, so we test it
 * directly; the rest of audio-graph.ts is Web-Audio/DOM-bound and validated by
 * the manual Instagram test (per AGENT.md's "pure functions only" test rule).
 *
 * The gate also accepts an `audiblePlayback` hint: if a media element is
 * already playing NON-MUTED, Chrome has already granted playback permission
 * (session-restore autoplay, prior user gesture on the element, etc.), so it's
 * safe to create a running context even without a *live* userActivation. This
 * is what unblocks the "reload Chrome → tab restores → video autoplays →
 * EqualLoud stays dead" bug.
 */
describe('canCreateContext', () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(navigator, 'userActivation')

  afterEach(() => {
    // Restore the real navigator.userActivation between tests.
    if (originalDescriptor) {
      Object.defineProperty(navigator, 'userActivation', originalDescriptor)
    }
  })

  function setUserActivation(isActive: boolean | undefined): void {
    // navigator.userActivation is read-only in jsdom; define it per-test.
    Object.defineProperty(navigator, 'userActivation', {
      configurable: true,
      value: isActive === undefined ? undefined : { isActive, hasBeenActive: isActive },
    })
  }

  it('returns true when userActivation.isActive is true (real gesture)', () => {
    setUserActivation(true)
    expect(canCreateContext()).toBe(true)
  })

  it('returns false when userActivation.isActive is false (muted autoplay / no gesture)', () => {
    setUserActivation(false)
    expect(canCreateContext()).toBe(false)
  })

  it('falls back to true when userActivation is absent (old browsers never get stuck)', () => {
    setUserActivation(undefined)
    expect(canCreateContext()).toBe(true)
  })

  it('returns true on session-restore autoplay: no gesture BUT a media element is audibly playing', () => {
    // The bug: Chrome restart → tab restored → B站 video autoplays (non-muted,
    // Chrome inherited playback permission). userActivation.isActive is false,
    // yet the element IS producing sound — so creating a context is legal.
    setUserActivation(false)
    expect(canCreateContext({ audiblePlayback: true })).toBe(true)
  })

  it('still returns false for MUTED autoplay even with audiblePlayback hint', () => {
    // The hint must reflect *audible* playback; a muted element autoplaying
    // does NOT carry playback permission for an audio graph, and creating a
    // context would still warn.
    setUserActivation(false)
    expect(canCreateContext({ audiblePlayback: false })).toBe(false)
  })
})

/**
 * clampLimiter guards applyLimiter against out-of-range values. Without it,
 * a stale persisted ratio=30 (the default in an older extension version) is
 * fed straight to DynamicsCompressorNode.ratio.setValueAtTime, which clamps
 * silently AND logs "value 30 outside nominal range [1, 20]; value will be
 * clamped" on every SET_LIMITER. This is the regression guard for that bug.
 */
describe('clampLimiter', () => {
  it('clamps ratio above 20 down to 20 (kills the "value 30 outside nominal range" warning)', () => {
    expect(clampLimiter(30, [1, 20])).toBe(20)
  })

  it('clamps ratio below 1 up to 1', () => {
    expect(clampLimiter(0, [1, 20])).toBe(1)
  })

  it('passes an in-range value through unchanged', () => {
    expect(clampLimiter(12, [1, 20])).toBe(12)
    expect(clampLimiter(1, [1, 20])).toBe(1)
    expect(clampLimiter(20, [1, 20])).toBe(20)
  })
})

describe('makeVolumeFallback', () => {
  it('leaves element.volume untouched on unity/boost when never attenuated', () => {
    const el = { volume: 0.4 } as HTMLMediaElement
    const handle = makeVolumeFallback(el)
    handle.setGain(0)
    handle.setGain(6)
    expect(el.volume).toBe(0.4)
  })

  it('attenuates relative to captured baseVolume and restores it when returning to 0 dB', () => {
    const el = { volume: 0.8 } as HTMLMediaElement
    const handle = makeVolumeFallback(el)

    handle.setGain(-6.0206)
    expect(el.volume).toBeCloseTo(0.4, 2)

    // Returning to unity (e.g. user clicked Bypass or turned global off) must
    // restore the original 0.8 instead of leaving the element stuck at 0.4.
    handle.setGain(0)
    expect(el.volume).toBeCloseTo(0.8, 5)
  })

  it('restores baseVolume on dispose()', () => {
    const el = { volume: 0.7 } as HTMLMediaElement
    const handle = makeVolumeFallback(el)
    handle.setGain(-12)
    expect(el.volume).toBeLessThan(0.3)
    handle.dispose()
    expect(el.volume).toBeCloseTo(0.7, 5)
  })

  it('pauses only a superseded native player, preserving its original volume', () => {
    const pause = vi.fn()
    const el = { volume: 0.7, paused: false, pause } as unknown as HTMLMediaElement
    makeVolumeFallback(el, 'cors').dispose()
    expect(pause).not.toHaveBeenCalled()
    const handle = makeVolumeFallback(el, 'cors')
    handle.setGain(-12)
    handle.dispose('superseded')
    expect(pause).toHaveBeenCalledOnce()
    expect(el.volume).toBeCloseTo(0.7, 5)
  })
})

describe('isCorsTainted', () => {
  it('flags cross-origin media without crossOrigin attribute', () => {
    expect(
      isCorsTainted(
        {
          crossOrigin: null,
          currentSrc: 'https://vdn3.vzuu.com/HD/demo.mp4',
          src: '',
        },
        'https://www.zhihu.com/question/123',
      ),
    ).toBe(true)
  })

  it('allows same-origin, blob:, and explicit crossOrigin media', () => {
    expect(
      isCorsTainted(
        {
          crossOrigin: null,
          currentSrc: 'https://www.zhihu.com/video.mp4',
          src: '',
        },
        'https://www.zhihu.com/question/123',
      ),
    ).toBe(false)

    expect(
      isCorsTainted(
        {
          crossOrigin: null,
          currentSrc: 'blob:https://www.zhihu.com/8289a00e-15db-4f16-95ae-4737237831c0',
          src: '',
        },
        'https://www.zhihu.com/pin/123',
      ),
    ).toBe(false)

    expect(
      isCorsTainted(
        {
          crossOrigin: 'anonymous',
          currentSrc: 'https://vdn3.vzuu.com/HD/demo.mp4',
          src: '',
        },
        'https://www.zhihu.com/question/123',
      ),
    ).toBe(false)
  })
})

describe('isDrmProtected', () => {
  it('detects EME mediaKeys on the element', () => {
    expect(isDrmProtected({ mediaKeys: {} }, 'https://example.com/video')).toBe(true)
    expect(isDrmProtected({ mediaKeys: null }, 'https://example.com/video')).toBe(false)
  })

  it('detects known hardware-DRM streaming domains and subdomains', () => {
    expect(isDrmProtected({}, 'https://www.netflix.com/watch/123')).toBe(true)
    expect(isDrmProtected({}, 'https://www.disneyplus.com/video/abc')).toBe(true)
    expect(isDrmProtected({}, 'https://www.bilibili.com/video/BV1')).toBe(false)
  })
})
