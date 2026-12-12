/**
 * Safe CORS probing and seamless `<video>`/`<audio>` `crossOrigin` upgrade.
 *
 * Many sites (e.g. Zhihu's `vdn3.vzuu.com` CDN) serve cross-origin media with
 * `Access-Control-Allow-Origin` headers, yet omit the `crossorigin` attribute
 * on `<video>`. Without `crossOrigin` set, `createMediaElementSource` outputs
 * digital silence. Probing with a simple CORS `GET` (no `Range` header, which
 * would trigger a failing preflight) lets us verify CORS support before
 * setting `el.crossOrigin` and reloading at the same playback position.
 */

export type CorsMode = 'anonymous' | 'use-credentials'
export type CorsProbeResult = CorsMode | 'none'

const DEFAULT_PROBE_TIMEOUT_MS = 3000
const DEFAULT_UPGRADE_TIMEOUT_MS = 8000

const originCache = new Map<string, CorsProbeResult>()
const inflightProbes = new Map<string, Promise<CorsProbeResult>>()
const failedElements = new WeakSet<HTMLMediaElement>()

/** Clear cached CORS probe results (for unit tests). */
export function clearCorsProbeCache(): void {
  originCache.clear()
  inflightProbes.clear()
}

function getHttpOrigin(src: string): string | null {
  try {
    const base = typeof location !== 'undefined' ? location.href : 'https://localhost/'
    const url = new URL(src, base)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.origin
  } catch {
    return null
  }
}

function isReadableCorsResponse(res: Response): boolean {
  return res.ok && res.type !== 'opaque' && res.type !== 'opaqueredirect'
}

async function fetchCorsHeadersOnly(
  fetchImpl: typeof fetch,
  src: string,
  credentials: RequestCredentials,
  timeoutMs: number,
): Promise<{ status: number; readable: boolean } | 'timeout' | 'error'> {
  const controller = new AbortController()
  let timedOut = false
  const timer = globalThis.setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  try {
    const res = await fetchImpl(src, {
      method: 'GET',
      mode: 'cors',
      credentials,
      signal: controller.signal,
    })
    const status = res.status
    const readable = isReadableCorsResponse(res)
    // Abort immediately once headers arrive so we don't download the media body.
    controller.abort()
    void res.body?.cancel?.().catch(() => {})
    return { status, readable }
  } catch (err) {
    if (timedOut || (err instanceof DOMException && err.name === 'AbortError')) {
      return 'timeout'
    }
    return 'error'
  } finally {
    globalThis.clearTimeout(timer)
  }
}

/**
 * Probe whether `src`'s origin allows CORS reads without triggering a preflight.
 * Caches definitive per-origin verdicts (`'anonymous'`, `'use-credentials'`,
 * or `'none'`), while avoiding cache poisoning on transient timeouts or 5xxs.
 */
export async function probeCorsSupport(
  src: string,
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<CorsProbeResult> {
  const origin = getHttpOrigin(src)
  if (!origin) return 'none'

  const cached = originCache.get(origin)
  if (cached !== undefined) return cached

  const existing = inflightProbes.get(origin)
  if (existing) return existing

  const fetchImpl = opts?.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') return 'none'
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS

  const task = (async (): Promise<CorsProbeResult> => {
    const first = await fetchCorsHeadersOnly(fetchImpl, src, 'omit', timeoutMs)
    if (first === 'timeout') return 'none'
    if (first === 'error') {
      originCache.set(origin, 'none')
      return 'none'
    }
    if (first.readable) {
      originCache.set(origin, 'anonymous')
      return 'anonymous'
    }
    if (first.status === 401 || first.status === 403) {
      const second = await fetchCorsHeadersOnly(fetchImpl, src, 'include', timeoutMs)
      if (second === 'timeout') return 'none'
      if (second === 'error') {
        originCache.set(origin, 'none')
        return 'none'
      }
      if (second.readable) {
        originCache.set(origin, 'use-credentials')
        return 'use-credentials'
      }
      if (second.status >= 500) return 'none'
      originCache.set(origin, 'none')
      return 'none'
    }
    if (first.status >= 500) return 'none'
    originCache.set(origin, 'none')
    return 'none'
  })().finally(() => {
    inflightProbes.delete(origin)
  })

  inflightProbes.set(origin, task)
  return task
}

export interface UpgradeElementCorsCallbacks {
  onSuccess: () => void
  onFailure: () => void
  timeoutMs?: number
}

function restorePlaybackState(
  el: HTMLMediaElement,
  savedTime: number,
  savedRate: number,
  wasPlaying: boolean,
): void {
  if (savedTime > 0.05 && Math.abs(el.currentTime - savedTime) > 0.25) {
    try {
      el.currentTime = savedTime
    } catch {
      /* ignore non-seekable streams */
    }
  }
  if (savedRate > 0 && el.playbackRate !== savedRate) {
    el.playbackRate = savedRate
  }
  if (wasPlaying && el.paused) {
    void el.play().catch(() => {})
  }
}

/**
 * Upgrade an un-attributed cross-origin media element by setting
 * `el.crossOrigin`, reloading, and restoring playback state. Rolls back cleanly
 * on error or timeout. Returns a `cancel()` function for teardown on dispose.
 */
export function upgradeElementCors(
  el: HTMLMediaElement,
  corsMode: CorsMode,
  callbacks: UpgradeElementCorsCallbacks,
): () => void {
  if (!el.isConnected || el.srcObject || el.crossOrigin !== null || failedElements.has(el)) {
    callbacks.onFailure()
    return () => {}
  }

  const wasPlaying = !el.paused && !el.ended
  const savedTime = Number.isFinite(el.currentTime) && el.currentTime > 0 ? el.currentTime : 0
  const savedRate = Number.isFinite(el.playbackRate) && el.playbackRate > 0 ? el.playbackRate : 1
  const srcOrigin = getHttpOrigin(el.currentSrc || el.src)
  const timeoutMs = callbacks.timeoutMs ?? DEFAULT_UPGRADE_TIMEOUT_MS

  let settled = false
  let cancelled = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let rollbackMetaListener: (() => void) | null = null

  const cleanup = () => {
    el.removeEventListener('loadedmetadata', onLoadedMetadata)
    el.removeEventListener('loadeddata', onReady)
    el.removeEventListener('canplay', onReady)
    el.removeEventListener('error', onError)
    if (timer !== null) {
      globalThis.clearTimeout(timer)
      timer = null
    }
  }

  const onLoadedMetadata = () => {
    if (settled || cancelled) return
    restorePlaybackState(el, savedTime, savedRate, wasPlaying)
  }

  const onReady = () => {
    if (settled || cancelled) return
    settled = true
    cleanup()
    callbacks.onSuccess()
  }

  const onError = () => {
    if (settled || cancelled) return
    settled = true
    cleanup()
    failedElements.add(el)
    if (srcOrigin) {
      originCache.set(srcOrigin, 'none')
    }
    el.removeAttribute('crossorigin')
    el.crossOrigin = null
    rollbackMetaListener = () => {
      rollbackMetaListener = null
      if (!cancelled) {
        restorePlaybackState(el, savedTime, savedRate, wasPlaying)
      }
    }
    el.addEventListener('loadedmetadata', rollbackMetaListener, { once: true })
    el.load()
    callbacks.onFailure()
  }

  el.addEventListener('loadedmetadata', onLoadedMetadata)
  el.addEventListener('loadeddata', onReady)
  el.addEventListener('canplay', onReady)
  el.addEventListener('error', onError)

  timer = globalThis.setTimeout(onError, timeoutMs)

  el.crossOrigin = corsMode
  el.load()

  return () => {
    if (cancelled) return
    cancelled = true
    settled = true
    cleanup()
    if (rollbackMetaListener) {
      el.removeEventListener('loadedmetadata', rollbackMetaListener)
      rollbackMetaListener = null
    }
  }
}
