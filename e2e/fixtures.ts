/**
 * Playwright fixtures for EqualLoud E2E tests.
 *
 * Loads the built extension from ../dist into a persistent Chromium context
 * running under the new headless mode (`channel: 'chromium'`).
 */

import { existsSync, readFile } from 'node:fs'
import { createServer } from 'node:http'
import type { Socket } from 'node:net'
import { dirname, extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { test as base, expect, type BrowserContext, type Page } from '@playwright/test'

import {
  attachAudioTapToPage,
  AUDIO_TAP_INIT_SCRIPT,
  type PageAudioTap,
  type TapMetrics,
  type TapSummary,
} from './audio-tap'
import { startScenarioServer, type ScenarioServer } from './scenario-server'

const __dirname = dirname(fileURLToPath(import.meta.url))
const EXTENSION_PATH = resolve(__dirname, '..', 'dist')
const MEDIA_TEST_PATH = resolve(__dirname, '..', 'tools', 'media-test.html')
const TOOLS_DIR = resolve(__dirname, '..', 'tools')

const pageTaps = new WeakMap<Page, PageAudioTap>()
const pendingTapAttach = new WeakMap<Page, Promise<PageAudioTap | null>>()

/** Shape of GET_STATE responses — keep in sync with src/messages/protocol.ts. */
interface GetStateResponse {
  tabs: Array<{
    tabId: number
    title: string
    url: string
    isCapturing: boolean
    shortTerm: number
    blockCount: number
    momentary?: number
    integrated?: number
    truePeakDb?: number
    lra?: number
    appliedGainDb: number
    lockedGainDb?: number | null
    maxGainDb: number
    balanceEnabled: boolean
    hostname?: string
    siteDisabled?: boolean
  }>
  settings: {
    enabled: boolean
    targetLufs: number
    activePresetId: string | null
    maxBoostDb: number
    maxCutDb: number
    responseSpeed: 'fast' | 'normal' | 'slow'
    strengthPct: number
    nightMode?: boolean
  }
  limiter: {
    enabled: boolean
    thresholdDb: number
    kneeDb: number
    ratio: number
    attackMs: number
    releaseMs: number
  }
  presets: Array<{
    id: string
    name?: string
    labelKey?: string
    sourceKey?: string
    targetLufs: number
  }>
  siteRuleMode?: 'blacklist' | 'whitelist'
  siteRules?: Array<{ hostname: string; targetLufs?: number }>
}

interface SwLogEntry {
  ts: number
  level: 'debug' | 'info' | 'warn' | 'error'
  scope: string
  msg: string
  data?: unknown
}

interface EqualLoudFixtures {
  /** Whether to launch Chromium with strict user-gesture autoplay policy. */
  strictAutoplay: boolean
  /** Persistent context with the extension loaded. */
  context: BrowserContext
  /** Dynamically-derived extension id (varies per launch). */
  extensionId: string
  /** The extension's service worker handle. */
  serviceWorker: Page
  /** HTTP URL of the legacy media test page. */
  mediaUrl: string
}

interface EqualLoudWorkerFixtures {
  /** Shared multi-origin HTTP server for deterministic WAVs & HTML archetypes. */
  scenarioServer: ScenarioServer
}

async function startStaticServer(
  rootDir: string,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const mimeTypes: Record<string, string> = {
    '.html': 'text/html',
    '.js': 'application/javascript',
    '.json': 'application/json',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.wav': 'audio/wav',
  }
  return new Promise((resolveServer, reject) => {
    const server = createServer((req, res) => {
      const urlPath = decodeURIComponent(req.url ?? '/').split('?')[0]!
      const safePath = resolve(rootDir, '.' + urlPath)
      if (!safePath.startsWith(rootDir)) {
        res.statusCode = 403
        res.end('Forbidden')
        return
      }
      readFile(safePath, (err, data) => {
        if (err) {
          res.statusCode = 404
          res.end('Not found')
          return
        }
        res.setHeader('Content-Type', mimeTypes[extname(safePath)] ?? 'application/octet-stream')
        res.end(data)
      })
    })
    server.on('error', reject)
    const sockets = new Set<Socket>()
    server.on('connection', (socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolveServer({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => {
          for (const socket of sockets) socket.destroy()
          sockets.clear()
          return new Promise((r) => server.close(() => r()))
        },
      })
    })
  })
}

async function getExtensionId(context: BrowserContext): Promise<string> {
  let worker = context.serviceWorkers()[0]
  if (!worker) {
    worker = await context.waitForEvent('serviceworker', { timeout: 10_000 })
  }
  const url = worker.url()
  const match = url.match(/chrome-extension:\/\/([^/]+)\//)
  if (!match?.[1]) {
    throw new Error(`Could not parse extension id from service worker URL: ${url}`)
  }
  return match[1]
}

async function ensureTap(page: Page): Promise<PageAudioTap> {
  const existing = pageTaps.get(page)
  if (existing) return existing
  const pending = pendingTapAttach.get(page)
  if (pending) {
    const resolved = await pending
    if (resolved) return resolved
  }
  throw new Error(`No PageAudioTap attached to page ${page.url()}`)
}

async function measurePageAudio(page: Page, durationMs = 800): Promise<TapMetrics> {
  await page.bringToFront()
  const tap = await ensureTap(page)
  return tap.measureOutput(durationMs)
}

async function getPageAudioTap(page: Page): Promise<TapSummary> {
  const tap = await ensureTap(page)
  return tap.getSummary()
}

async function openPopup(context: BrowserContext, extensionId: string): Promise<Page> {
  const page = await context.newPage()
  await page.goto(`chrome-extension://${extensionId}/index.html`)
  return page
}

async function openMediaPage(
  context: BrowserContext,
  mediaUrl: string,
  gainDb: number,
): Promise<Page> {
  const page = await context.newPage()
  await page.goto(mediaUrl)
  await page.waitForSelector('#playBtn')
  await page.fill('#gainSlider', String(gainDb))
  await page.click('#playBtn')
  return page
}

async function waitForTabs(
  context: BrowserContext,
  extensionId: string,
  count: number,
  timeoutMs = 20_000,
): Promise<GetStateResponse> {
  const deadline = Date.now() + timeoutMs
  let last: GetStateResponse | null = null
  while (Date.now() < deadline) {
    last = await getState(context, extensionId)
    if (last.tabs.length >= count) return last
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`Timed out waiting for ${count} tabs; last state had ${last?.tabs.length ?? 0}`)
}

async function getMessengerPage(context: BrowserContext, extensionId: string): Promise<Page> {
  const messengerKey = '__equalloudMessenger'
  const store = context as unknown as Record<symbol, Page>
  let page = store[Symbol.for(messengerKey)]
  if (!page || page.isClosed()) {
    page = await context.newPage()
    await page.goto(`chrome-extension://${extensionId}/index.html`)
    store[Symbol.for(messengerKey)] = page
  }
  return page
}

async function sendSwMessage<T = unknown>(
  context: BrowserContext,
  extensionId: string,
  message: Record<string, unknown>,
): Promise<T> {
  const page = await getMessengerPage(context, extensionId)
  return page.evaluate(async (msg) => {
    return (await chrome.runtime.sendMessage(msg)) as T
  }, message)
}

async function getState(context: BrowserContext, extensionId: string): Promise<GetStateResponse> {
  return sendSwMessage<GetStateResponse>(context, extensionId, { type: 'GET_STATE' })
}

async function getLogs(context: BrowserContext, extensionId: string): Promise<SwLogEntry[]> {
  const resp = await sendSwMessage<{ entries?: SwLogEntry[] }>(context, extensionId, {
    type: 'GET_LOGS',
  })
  return resp?.entries ?? []
}

export const test = base.extend<EqualLoudFixtures, EqualLoudWorkerFixtures>({
  strictAutoplay: [false, { option: true }],

  scenarioServer: [
    async ({}, use) => {
      const server = await startScenarioServer()
      await use(server)
      await server.close()
    },
    { scope: 'worker' },
  ],

  context: async ({ strictAutoplay }, use, testInfo) => {
    if (!existsSync(EXTENSION_PATH)) {
      throw new Error(
        `dist/ not found at ${EXTENSION_PATH}. Run "pnpm build" before "pnpm test:e2e".`,
      )
    }
    const { chromium } = await import('@playwright/test')
    const autoplayArg = strictAutoplay
      ? '--autoplay-policy=document-user-activation-required'
      : '--autoplay-policy=no-user-gesture-required'

    const ctx = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      headless: true,
      args: [
        `--disable-extensions-except=${EXTENSION_PATH}`,
        `--load-extension=${EXTENSION_PATH}`,
        autoplayArg,
        '--allow-file-access-from-files',
        '--disable-features=Translate',
      ],
    })

    // Resolve extensionId eagerly so CDP isolated-world tapping attaches BEFORE any test page navigates.
    const extId = await getExtensionId(ctx)
    await ctx.addInitScript(AUDIO_TAP_INIT_SCRIPT)

    const activeTaps = new Set<PageAudioTap>()
    const capturedErrors: string[] = []
    const attachPageListeners = (page: Page) => {
      const tapPromise = attachAudioTapToPage(page, extId)
        .then((tap) => {
          pageTaps.set(page, tap)
          activeTaps.add(tap)
          page.on('close', () => {
            activeTaps.delete(tap)
            void tap.detach()
          })
          return tap
        })
        .catch(() => null)
      pendingTapAttach.set(page, tapPromise)
      const origGoto = page.goto.bind(page)
      page.goto = async (...args: Parameters<Page['goto']>) => {
        await tapPromise
        return origGoto(...args)
      }

      page.on('pageerror', (err) => {
        capturedErrors.push(`pageerror(${page.url()}): ${err.message}`)
      })
      page.on('console', (msg) => {
        if (msg.type() === 'error' && page.url().startsWith('chrome-extension://')) {
          capturedErrors.push(`ext-console(${page.url()}): ${msg.text()}`)
        }
      })
    }
    for (const p of ctx.pages()) attachPageListeners(p)
    ctx.on('page', attachPageListeners)

    await use(ctx)

    const allowErrors = testInfo.annotations.some((a) => a.type === 'allow-errors')
    let guardError: Error | null = null
    if (testInfo.status === 'passed' && !allowErrors) {
      try {
        const sw = ctx.serviceWorkers()[0]
        if (sw) {
          const id = sw.url().match(/chrome-extension:\/\/([^/]+)\//)?.[1]
          if (id) {
            const entries = await getLogs(ctx, id)
            const swErrors = entries.filter((e) => e.level === 'error')
            for (const e of swErrors) {
              capturedErrors.push(`sw-log[${e.scope}]: ${e.msg}`)
            }
          }
        }
      } catch {
        // Ignore if SW was intentionally killed during a chaos/teardown test
      }
      if (capturedErrors.length > 0) {
        guardError = new Error(
          `Zero-error guard detected ${capturedErrors.length} error(s):\n${capturedErrors.join('\n')}`,
        )
      }
    }

    await Promise.all([...activeTaps].map((tap) => tap.detach()))
    activeTaps.clear()
    await ctx.close()
    if (guardError) throw guardError
  },

  extensionId: async ({ context }, use) => {
    const id = await getExtensionId(context)
    await use(id)
  },

  serviceWorker: async ({ context }, use) => {
    let worker = context.serviceWorkers()[0]
    if (!worker) {
      worker = await context.waitForEvent('serviceworker', { timeout: 10_000 })
    }
    await use(worker)
  },

  mediaUrl: async ({}, use) => {
    const server = await startStaticServer(TOOLS_DIR)
    const url = `${server.baseUrl}/media-test.html`
    await use(url)
    await server.close()
  },
})

export { expect, EXTENSION_PATH, MEDIA_TEST_PATH }
export type { GetStateResponse, SwLogEntry, TapMetrics, TapSummary }
export {
  getLogs,
  getPageAudioTap,
  getState,
  measurePageAudio,
  openMediaPage,
  openPopup,
  sendSwMessage,
  waitForTabs,
}
