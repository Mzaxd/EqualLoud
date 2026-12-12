import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface ScenarioServer {
  portA: number
  portB: number
  originA: string
  originB: string
  localhostA: string
  subLocalhostA: string
  wavUrl: (base: string, params?: WavParams) => string
  close: () => Promise<void>
}

export interface WavParams {
  signal?: 'pink' | 'sine' | 'step' | 'silence' | 'clip'
  lufs?: number
  ch?: 1 | 2 | 6
  sr?: 44100 | 48000
  dur?: number
  cors?: 0 | 1
  seed?: number
}

function makePrng(seed: number): () => number {
  let s = seed | 0 || 42
  return () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return ((s >>> 0) / 0x100000000) * 2 - 1
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

/**
 * Generates a deterministic 16-bit PCM WAV buffer with calibrated loudness.
 */
function buildWavBuffer(params: URLSearchParams): Buffer {
  const signal = params.get('signal') ?? 'pink'
  const lufs = Number(params.get('lufs') ?? -20)
  const chRaw = Number(params.get('ch') ?? 2)
  const ch = chRaw === 1 || chRaw === 6 ? chRaw : 2
  const srRaw = Number(params.get('sr') ?? 48000)
  const sr = srRaw === 44100 ? 44100 : 48000
  const dur = clamp(Number(params.get('dur') ?? 8), 1, 30)
  const seed = Number(params.get('seed') ?? 42) | 0

  const totalFrames = Math.floor(sr * dur)
  const rand = makePrng(seed)

  // Generate base mono signal first, then adapt to channels with mild stereo decorrelation.
  const data = new Float32Array(totalFrames * ch)

  if (signal !== 'silence') {
    // State per channel for Paul Kellet pink noise filter
    const b0 = new Float64Array(ch)
    const b1 = new Float64Array(ch)
    const b2 = new Float64Array(ch)
    const b3 = new Float64Array(ch)
    const b4 = new Float64Array(ch)
    const b5 = new Float64Array(ch)
    const b6 = new Float64Array(ch)

    for (let i = 0; i < totalFrames; i++) {
      for (let c = 0; c < ch; c++) {
        let sample = 0
        if (signal === 'sine') {
          const freq = c === 0 ? 1000 : 1000
          sample = Math.sin((2 * Math.PI * freq * i) / sr)
        } else if (signal === 'clip') {
          sample = Math.sin((2 * Math.PI * 440 * i) / sr) * 1.4
        } else {
          // Pink noise (pink & step both use pink carrier)
          const white = rand()
          b0[c] = 0.99886 * b0[c] + white * 0.0555179
          b1[c] = 0.99332 * b1[c] + white * 0.0750759
          b2[c] = 0.969 * b2[c] + white * 0.153852
          b3[c] = 0.8665 * b3[c] + white * 0.3104856
          b4[c] = 0.55 * b4[c] + white * 0.5329522
          b5[c] = -0.7616 * b5[c] - white * 0.016898
          sample = (b0[c] + b1[c] + b2[c] + b3[c] + b4[c] + b5[c] + b6[c] + white * 0.5362) * 0.11
          b6[c] = white * 0.115926
        }
        data[i * ch + c] = sample
      }
    }

    // Calibrate overall RMS to target LUFS (ITU-R BS.1770 sums channel powers).
    let sumSq = 0
    for (let i = 0; i < data.length; i++) sumSq += data[i] * data[i]
    const rms = Math.sqrt(sumSq / data.length) || 1e-6
    const channelScale = Math.sqrt(ch === 6 ? 5 : ch)
    const targetRms = Math.pow(10, (clamp(lufs, -70, -1) + 0.691) / 20) / channelScale
    const baseGain = targetRms / rms

    const halfFrame = Math.floor(totalFrames / 2)
    const stepLow = Math.pow(10, -10 / 20)
    const stepHigh = Math.pow(10, 10 / 20)

    for (let i = 0; i < totalFrames; i++) {
      const mul = signal === 'step' ? baseGain * (i < halfFrame ? stepLow : stepHigh) : baseGain
      for (let c = 0; c < ch; c++) {
        data[i * ch + c] = clamp(data[i * ch + c] * mul, -0.999, 0.999)
      }
    }
  }

  const dataBytes = data.length * 2
  const buf = Buffer.allocUnsafe(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(ch, 22)
  buf.writeUInt32LE(sr, 24)
  buf.writeUInt32LE(sr * ch * 2, 28)
  buf.writeUInt16LE(ch * 2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)

  for (let i = 0; i < data.length; i++) {
    const s = clamp(data[i], -1, 1)
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2)
  }

  return buf
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function wavSrcFromParams(params: URLSearchParams, defaults: Record<string, string> = {}): string {
  const custom = params.get('src')
  if (custom) return custom
  const q = new URLSearchParams()
  for (const key of ['signal', 'lufs', 'ch', 'sr', 'dur', 'cors', 'seed']) {
    const v = params.get(key) ?? defaults[key]
    if (v !== undefined) q.set(key, v)
  }
  return `/audio.wav?${q.toString()}`
}

function renderArchetype(path: string, params: URLSearchParams): string | null {
  switch (path) {
    case '/archetypes/standard.html': {
      const src = escapeHtml(wavSrcFromParams(params))
      const autoplay = params.get('autoplay') === '0' ? '' : 'autoplay'
      const muted = params.get('muted') === '1' ? 'muted' : ''
      const crossorigin = params.get('crossorigin') === 'anonymous' ? 'crossorigin="anonymous"' : ''
      return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Standard Audio</title></head>
  <body>
    <h1>Standard Audio Archetype</h1>
    <audio id="player" src="${src}" loop controls ${autoplay} ${muted} ${crossorigin}></audio>
    <button id="play-btn" type="button">Play</button>
    <button id="pause-btn" type="button">Pause</button>
    <button id="switch-src-btn" type="button">Switch Source</button>
    <script>
      const p = document.getElementById('player');
      window.__player = p;
      document.getElementById('play-btn').addEventListener('click', () => p.play());
      document.getElementById('pause-btn').addEventListener('click', () => p.pause());
      document.getElementById('switch-src-btn').addEventListener('click', () => {
        const cur = new URL(p.src, location.href);
        const lufs = Number(cur.searchParams.get('lufs') || '-20') === -28 ? '-8' : '-28';
        cur.searchParams.set('lufs', lufs);
        p.src = cur.toString();
        p.play();
      });
    </script>
  </body>
</html>`
    }

    case '/archetypes/spa-feed.html': {
      return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>SPA Feed</title></head>
  <body>
    <h1>SPA Dynamic Feed</h1>
    <div id="feed"></div>
    <script>
      const feed = document.getElementById('feed');
      window.__spawnCard = async (url) => {
        const card = document.createElement('div');
        card.className = 'card';
        const audio = document.createElement('audio');
        audio.src = url;
        audio.loop = true;
        audio.controls = true;
        card.appendChild(audio);
        feed.appendChild(card);
        await audio.play();
        return card;
      };
      window.__swapActiveCard = async (url) => {
        feed.innerHTML = '';
        return window.__spawnCard(url);
      };
      window.__clearFeed = () => {
        for (const a of feed.querySelectorAll('audio')) a.pause();
        feed.innerHTML = '';
      };
    </script>
  </body>
</html>`
    }

    case '/archetypes/shadow-dom.html': {
      const src1 = escapeHtml(wavSrcFromParams(params, { lufs: '-28', dur: '8' }))
      return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Nested Shadow DOM</title></head>
  <body>
    <h1>Nested Shadow DOM Archetype</h1>
    <div id="host"></div>
    <button id="add-shadow-audio" type="button">Add Shadow Audio</button>
    <script>
      const host = document.getElementById('host');
      const outer = host.attachShadow({ mode: 'open' });
      const innerHost = document.createElement('div');
      outer.appendChild(innerHost);
      const inner = innerHost.attachShadow({ mode: 'open' });
      const audio = document.createElement('audio');
      audio.id = 'shadow-player';
      audio.src = '${src1}';
      audio.loop = true;
      audio.autoplay = true;
      audio.controls = true;
      inner.appendChild(audio);
      window.__shadowPlayer = audio;
      document.getElementById('add-shadow-audio').addEventListener('click', () => {
        const dynHost = document.createElement('div');
        const dynRoot = dynHost.attachShadow({ mode: 'open' });
        const dynAudio = document.createElement('audio');
        dynAudio.src = '/audio.wav?signal=pink&lufs=-24&dur=8&seed=99';
        dynAudio.loop = true;
        dynRoot.appendChild(dynAudio);
        inner.appendChild(dynHost);
        dynAudio.play();
        window.__dynShadowPlayer = dynAudio;
      });
    </script>
  </body>
</html>`
    }

    case '/archetypes/iframe-embed.html': {
      const iframeOrigin = params.get('iframeOrigin') ?? ''
      const lufs = params.get('lufs') ?? '-28'
      const cors = params.get('cors') ?? '1'
      const src = escapeHtml(
        `${iframeOrigin}/archetypes/standard.html?signal=pink&lufs=${encodeURIComponent(lufs)}&cors=${encodeURIComponent(cors)}&dur=8`,
      )
      const sandbox =
        params.get('sandbox') === '1' ? 'sandbox="allow-scripts allow-same-origin"' : ''
      return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Iframe Embed</title></head>
  <body>
    <h1>Iframe Embed Archetype</h1>
    <iframe id="embed-frame" src="${src}" ${sandbox} allow="autoplay" width="420" height="240"></iframe>
  </body>
</html>`
    }

    case '/archetypes/cors-and-claimed.html': {
      const mode = params.get('mode') ?? 'cors-allowed'
      const remoteOrigin = params.get('remoteOrigin') ?? ''
      const isCross = mode === 'cors-tainted' || mode === 'cors-allowed'
      const corsFlag = mode === 'cors-allowed' ? '1' : '0'
      const base = isCross && remoteOrigin ? remoteOrigin : ''
      const src = escapeHtml(`${base}/audio.wav?signal=pink&lufs=-24&cors=${corsFlag}&dur=8`)
      const crossAttr = mode === 'cors-allowed' ? 'crossorigin="anonymous"' : ''
      return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>CORS & Claimed (${escapeHtml(mode)})</title></head>
  <body>
    <h1>Mode: ${escapeHtml(mode)}</h1>
    <audio id="player" src="${src}" ${crossAttr} loop controls></audio>
    <script>
      window.__mode = '${escapeHtml(mode)}';
      window.__player = document.getElementById('player');
      if (window.__mode === 'claimed' && !window.__siteCtx) {
        const ctx = new AudioContext();
        const srcNode = ctx.createMediaElementSource(window.__player);
        srcNode.connect(ctx.destination);
        window.__siteCtx = ctx;
      }
      window.__startPlayback = async () => {
        if (window.__siteCtx && window.__siteCtx.state === 'suspended') {
          await window.__siteCtx.resume();
        }
        await window.__player.play();
      };
    </script>
  </body>
</html>`
    }

    case '/archetypes/autoplay-strict.html': {
      const src = escapeHtml(wavSrcFromParams(params, { lufs: '-28', dur: '8' }))
      return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Strict Autoplay</title></head>
  <body>
    <h1>Strict Autoplay Archetype</h1>
    <audio id="muted-auto" src="${src}" muted autoplay loop></audio>
    <audio id="player" src="${src}" loop controls></audio>
    <button id="user-play" type="button">User Gesture Play</button>
    <script>
      const p = document.getElementById('player');
      window.__player = p;
      window.__autoplayAttemptError = null;
      // Attempt unmuted autoplay intentionally; strict Chrome will reject with NotAllowedError.
      p.play().catch((err) => { window.__autoplayAttemptError = err?.name || String(err); });
      document.getElementById('user-play').addEventListener('click', () => p.play());
    </script>
  </body>
</html>`
    }

    case '/archetypes/spa-nav-bfcache.html': {
      const src = escapeHtml(wavSrcFromParams(params, { lufs: '-28', dur: '8', seed: '11' }))
      return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>SPA Nav</title></head>
  <body>
    <h1>SPA Navigation Archetype</h1>
    <audio id="player" src="${src}" loop autoplay controls></audio>
    <button id="nav-next" type="button">PushState Next Video</button>
    <a id="hard-link" href="/archetypes/blank.html">Go Blank</a>
    <script>
      const p = document.getElementById('player');
      window.__player = p;
      let step = 1;
      document.getElementById('nav-next').addEventListener('click', () => {
        step += 1;
        history.pushState({ step }, '', '/archetypes/spa-nav-bfcache.html?watch=' + step);
        p.src = '/audio.wav?signal=pink&lufs=-8&dur=8&seed=' + (10 + step);
        p.play();
      });
    </script>
  </body>
</html>`
    }

    case '/archetypes/heavy-non-media-spa.html': {
      return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Heavy Non-Media SPA</title></head>
  <body>
    <h1>Heavy Non-Media SPA</h1>
    <div id="grid"></div>
    <script>
      const grid = document.getElementById('grid');
      window.__churnDom = (count = 500) => {
        const frag = document.createDocumentFragment();
        for (let i = 0; i < count; i++) {
          const el = document.createElement('div');
          el.textContent = 'item-' + i;
          frag.appendChild(el);
        }
        grid.replaceChildren(frag);
      };
    </script>
  </body>
</html>`
    }

    case '/archetypes/blank.html':
      return '<!doctype html><html><head><meta charset="utf-8"><title>Blank</title></head><body><h1>Blank</h1></body></html>'

    default:
      return null
  }
}

export async function startScenarioServer(): Promise<ScenarioServer> {
  const wavCache = new Map<string, Buffer>()

  function handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const rawUrl = req.url ?? '/'
    const parsed = new URL(rawUrl, 'http://127.0.0.1')

    if (parsed.pathname === '/audio.wav') {
      const cors = parsed.searchParams.get('cors') === '1'
      const cacheKey = parsed.search
      let wav = wavCache.get(cacheKey)
      if (!wav) {
        wav = buildWavBuffer(parsed.searchParams)
        wavCache.set(cacheKey, wav)
      }

      const headers: Record<string, string | number> = {
        'Content-Type': 'audio/wav',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      }
      if (cors) {
        headers['Access-Control-Allow-Origin'] = '*'
        headers['Cross-Origin-Resource-Policy'] = 'cross-origin'
      }

      const rangeHeader = req.headers.range
      if (rangeHeader) {
        const match = /bytes=(\d+)-(\d*)/.exec(rangeHeader)
        if (match) {
          const start = Number(match[1])
          const end = match[2] ? Math.min(Number(match[2]), wav.length - 1) : wav.length - 1
          if (start >= 0 && start <= end && start < wav.length) {
            const slice = wav.subarray(start, end + 1)
            res.writeHead(206, {
              ...headers,
              'Content-Range': `bytes ${start}-${end}/${wav.length}`,
              'Content-Length': slice.length,
            })
            res.end(slice)
            return
          }
        }
      }

      res.writeHead(200, { ...headers, 'Content-Length': wav.length })
      res.end(wav)
      return
    }

    const html = renderArchetype(parsed.pathname, parsed.searchParams)
    if (html !== null) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      res.end(html)
      return
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end(`Not found: ${parsed.pathname}`)
  }

  async function listenOnRandomPort(): Promise<{ server: Server; port: number }> {
    const server = createServer(handleRequest)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as AddressInfo
    return { server, port: addr.port }
  }

  const [a, b] = await Promise.all([listenOnRandomPort(), listenOnRandomPort()])

  return {
    portA: a.port,
    portB: b.port,
    originA: `http://127.0.0.1:${a.port}`,
    originB: `http://127.0.0.1:${b.port}`,
    localhostA: `http://localhost:${a.port}`,
    subLocalhostA: `http://sub.localhost:${a.port}`,
    wavUrl(base: string, params: WavParams = {}): string {
      const q = new URLSearchParams()
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined) q.set(k, String(v))
      }
      return `${base}/audio.wav?${q.toString()}`
    },
    async close(): Promise<void> {
      const closeOne = (srv: Server) =>
        new Promise<void>((resolve) => {
          srv.closeAllConnections()
          srv.close(() => resolve())
        })
      await Promise.all([closeOne(a.server), closeOne(b.server)])
    },
  }
}
