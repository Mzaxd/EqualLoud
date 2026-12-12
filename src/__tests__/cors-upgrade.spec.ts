import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearCorsProbeCache, probeCorsSupport, upgradeElementCors } from '@/content/cors-upgrade'

function mockResponse(opts: {
  ok?: boolean
  status?: number
  type?: ResponseType
  cancel?: () => Promise<void>
}): Response {
  return {
    ok: opts.ok ?? true,
    status: opts.status ?? 200,
    type: opts.type ?? 'cors',
    body: opts.cancel ? ({ cancel: opts.cancel } as unknown as ReadableStream<Uint8Array>) : null,
  } as unknown as Response
}

describe('probeCorsSupport', () => {
  beforeEach(() => {
    clearCorsProbeCache()
  })

  it('returns "anonymous" on CORS 200 and cancels/aborts the body download', async () => {
    const cancel = vi.fn(async () => {})
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.mode).toBe('cors')
      expect(init?.credentials).toBe('omit')
      expect(init?.headers).toBeUndefined()
      expect(init?.signal?.aborted).toBe(false)
      return mockResponse({ ok: true, status: 200, type: 'cors', cancel })
    }) as unknown as typeof fetch

    const res = await probeCorsSupport('https://vdn3.vzuu.com/HD/demo.mp4', { fetchImpl })
    expect(res).toBe('anonymous')
    expect(cancel).toHaveBeenCalledTimes(1)
    const signalUsed = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]
      ?.signal as AbortSignal
    expect(signalUsed.aborted).toBe(true)
  })

  it('falls back to "use-credentials" on 401/403 when credentialed fetch succeeds', async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.credentials === 'omit') {
        return mockResponse({ ok: false, status: 403, type: 'cors' })
      }
      expect(init?.credentials).toBe('include')
      return mockResponse({ ok: true, status: 200, type: 'cors' })
    }) as unknown as typeof fetch

    const res = await probeCorsSupport('https://cdn.example.com/private/video.mp4', { fetchImpl })
    expect(res).toBe('use-credentials')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('returns "none" and caches per origin on CORS TypeError', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }) as unknown as typeof fetch

    const first = await probeCorsSupport('https://blocked.example.com/a.mp4', { fetchImpl })
    const second = await probeCorsSupport('https://blocked.example.com/b.mp4', { fetchImpl })
    expect(first).toBe('none')
    expect(second).toBe('none')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('deduplicates concurrent probes for the same origin and caches positive results', async () => {
    let resolveFetch!: (r: Response) => void
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        }),
    ) as unknown as typeof fetch

    const p1 = probeCorsSupport('https://vdn3.vzuu.com/HD/a.mp4', { fetchImpl })
    const p2 = probeCorsSupport('https://vdn3.vzuu.com/HD/b.mp4', { fetchImpl })
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    resolveFetch(mockResponse({ ok: true, status: 200, type: 'cors' }))
    expect(await Promise.all([p1, p2])).toEqual(['anonymous', 'anonymous'])

    const p3 = await probeCorsSupport('https://vdn3.vzuu.com/HD/c.mp4', { fetchImpl })
    expect(p3).toBe('anonymous')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('does not poison the cache on timeout or 5xx', async () => {
    let call = 0
    const fetchImpl = vi.fn(async () => {
      call++
      if (call === 1) throw new DOMException('Aborted', 'AbortError')
      if (call === 2) return mockResponse({ ok: false, status: 503, type: 'cors' })
      return mockResponse({ ok: true, status: 200, type: 'cors' })
    }) as unknown as typeof fetch

    expect(await probeCorsSupport('https://flaky.example.com/1.mp4', { fetchImpl })).toBe('none')
    expect(await probeCorsSupport('https://flaky.example.com/2.mp4', { fetchImpl })).toBe('none')
    expect(await probeCorsSupport('https://flaky.example.com/3.mp4', { fetchImpl })).toBe(
      'anonymous',
    )
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('rejects invalid and non-http(s) URLs', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    expect(await probeCorsSupport('blob:https://www.zhihu.com/abc', { fetchImpl })).toBe('none')
    expect(await probeCorsSupport('data:video/mp4;base64,AAAA', { fetchImpl })).toBe('none')
    expect(await probeCorsSupport('http://[invalid', { fetchImpl })).toBe('none')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('upgradeElementCors', () => {
  beforeEach(() => {
    clearCorsProbeCache()
    document.body.innerHTML = ''
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('sets crossOrigin, reloads, restores playback state, and calls onSuccess', () => {
    const video = document.createElement('video')
    video.src = 'https://vdn3.vzuu.com/HD/test.mp4'
    Object.defineProperty(video, 'paused', { configurable: true, writable: true, value: false })
    Object.defineProperty(video, 'ended', { configurable: true, writable: true, value: false })
    let time = 12.5
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => time,
      set: (v: number) => {
        time = v
      },
    })
    video.playbackRate = 1.5
    const loadSpy = vi.spyOn(video, 'load').mockImplementation(() => {
      // Simulate browser resetting currentTime & pausing on load()
      time = 0
      Object.defineProperty(video, 'paused', { configurable: true, writable: true, value: true })
    })
    const playSpy = vi.spyOn(video, 'play').mockResolvedValue(undefined)
    document.body.appendChild(video)

    const onSuccess = vi.fn()
    const onFailure = vi.fn()
    upgradeElementCors(video, 'anonymous', { onSuccess, onFailure })

    expect(video.crossOrigin).toBe('anonymous')
    expect(loadSpy).toHaveBeenCalledTimes(1)

    video.dispatchEvent(new Event('loadedmetadata'))
    expect(time).toBe(12.5)
    expect(video.playbackRate).toBe(1.5)
    expect(playSpy).toHaveBeenCalledTimes(1)

    video.dispatchEvent(new Event('loadeddata'))
    expect(onSuccess).toHaveBeenCalledTimes(1)
    expect(onFailure).not.toHaveBeenCalled()
  })

  it('rolls back crossOrigin, reloads, restores playback state, and calls onFailure on error', () => {
    const video = document.createElement('video')
    video.src = 'https://vdn3.vzuu.com/HD/fail.mp4'
    Object.defineProperty(video, 'paused', { configurable: true, writable: true, value: false })
    Object.defineProperty(video, 'ended', { configurable: true, writable: true, value: false })
    let time = 8
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => time,
      set: (v: number) => {
        time = v
      },
    })
    video.playbackRate = 1.25
    const loadSpy = vi.spyOn(video, 'load').mockImplementation(() => {
      time = 0
      Object.defineProperty(video, 'paused', { configurable: true, writable: true, value: true })
    })
    const playSpy = vi.spyOn(video, 'play').mockResolvedValue(undefined)
    document.body.appendChild(video)

    const onSuccess = vi.fn()
    const onFailure = vi.fn()
    upgradeElementCors(video, 'anonymous', { onSuccess, onFailure })

    expect(video.crossOrigin).toBe('anonymous')
    expect(loadSpy).toHaveBeenCalledTimes(1)

    video.dispatchEvent(new Event('error'))
    expect(video.crossOrigin).toBeNull()
    expect(video.hasAttribute('crossorigin')).toBe(false)
    expect(loadSpy).toHaveBeenCalledTimes(2)
    expect(onFailure).toHaveBeenCalledTimes(1)
    expect(onSuccess).not.toHaveBeenCalled()

    // Rollback loadedmetadata restores playback position/rate/play.
    video.dispatchEvent(new Event('loadedmetadata'))
    expect(time).toBe(8)
    expect(video.playbackRate).toBe(1.25)
    expect(playSpy).toHaveBeenCalledTimes(1)
  })
})
