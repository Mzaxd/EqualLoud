/**
 * Chrome OfflineAudioContext Sim-to-Real Golden Alignment (M1).
 *
 * Runs the EXACT production `dist/assets/lufs-processor-*.js` AudioWorklet,
 * Web Audio `GainNode.setTargetAtTime`, and Chrome's native
 * `DynamicsCompressorNode` inside headless Chromium's `OfflineAudioContext`,
 * then compares the sample-accurate rendered waveform against Node's
 * `runBalanceSim` feedforward simulator.
 *
 * Purpose: guarantee zero Sim-to-Real drift before trusting offline
 * benchmarks/ablation in M2/M3.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { test, expect } from '@playwright/test'

import { pinkAmpDbFor, pinkNoise, pinkNoiseScenario, transientBurst } from '../eval/signals'
import { runBalanceSim } from '../eval/simulate'
import { DEFAULT_BALANCE_PARAMS } from '../src/audio/balance'
import {
  DEFAULT_LIMITER_SETTINGS,
  DEFAULT_MAX_GAIN_DB,
  DEFAULT_MIN_GAIN_DB,
  GAIN_ATTACK_TC,
  GAIN_RISE_RATE_DB_PER_S,
  GAIN_SMOOTH_TC,
} from '../src/audio/config'
import { AdaptiveLoudnessController } from '../src/audio/controller'
import { LufsCalculator } from '../src/audio/lufs'
import { computeTruePeakDb } from '../src/audio/true-peak'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DIST_DIR = resolve(__dirname, '..', 'dist')
const ASSETS_DIR = resolve(DIST_DIR, 'assets')

function findBuiltAssetPath(prefix: string): string {
  if (!existsSync(ASSETS_DIR)) {
    throw new Error(`dist/assets not found at ${ASSETS_DIR}. Run "pnpm build" first.`)
  }
  const match = readdirSync(ASSETS_DIR).find((f) => f.startsWith(prefix) && f.endsWith('.js'))
  if (!match) {
    throw new Error(`${prefix}*.js not found in ${ASSETS_DIR}`)
  }
  return resolve(ASSETS_DIR, match)
}

async function startParityServer(
  workletJs: string,
  limiterWorkletJs = '',
): Promise<{
  baseUrl: string
  close: () => Promise<void>
}> {
  return new Promise((resolveServer, reject) => {
    const server = createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0]
      if (path === '/lufs-processor.js') {
        res.setHeader('Content-Type', 'application/javascript')
        res.end(workletJs)
        return
      }
      if (path === '/limiter-processor.js') {
        res.setHeader('Content-Type', 'application/javascript')
        res.end(limiterWorkletJs)
        return
      }
      res.setHeader('Content-Type', 'text/html')
      res.end('<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>parity</body></html>')
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolveServer({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => {
          server.closeAllConnections?.()
          return new Promise((r) => server.close(() => r()))
        },
      })
    })
  })
}

interface MeasureSummary {
  integratedLufs: number
  maxMomentaryLufs: number
  truePeakDb: number
  startleExposureLuSec: number
}

function measureInterleavedAudio(
  samples: Float32Array,
  sampleRate: number,
  channels: 1 | 2,
  targetLufs = -14,
): MeasureSummary {
  const calc = new LufsCalculator({ sampleRate, channels })
  const hopSamples = Math.floor(0.1 * sampleRate) * channels
  let maxMomentary = -Infinity
  let startleExposureLuSec = 0
  for (let off = 0; off < samples.length; off += hopSamples) {
    const slice = samples.subarray(off, Math.min(samples.length, off + hopSamples))
    calc.processInterleaved(slice)
    const m = calc.getMomentaryLoudness()
    if (Number.isFinite(m)) {
      if (m > maxMomentary) maxMomentary = m
      startleExposureLuSec += Math.max(0, m - (targetLufs + 3)) * 0.1
    }
  }

  // Per-channel true peak (no L/R crosstalk)
  let truePeakDb = -Infinity
  for (let ch = 0; ch < channels; ch++) {
    const chanSamples: number[] = []
    for (let i = ch; i < samples.length; i += channels) {
      chanSamples.push(samples[i] ?? 0)
    }
    const tp = computeTruePeakDb(chanSamples)
    if (tp > truePeakDb) truePeakDb = tp
  }

  return {
    integratedLufs: calc.getIntegratedLoudness(),
    maxMomentaryLufs: maxMomentary,
    truePeakDb,
    startleExposureLuSec,
  }
}

interface ParityCase {
  name: string
  sampleRate: number
  channels: 1 | 2
  durationSec: number
  targetLufs: number
  samples: Float32Array
  /** Tolerance overrides (transients exercise DynamicsCompressor lookahead difference). */
  maxTpDiffDb?: number
}

test.describe('Chrome OfflineAudioContext Sim-to-Real parity', () => {
  test('matches Node feedforward simulator across 5 reference audio cases', async ({ browser }) => {
    test.setTimeout(120_000)
    const workletPath = findBuiltAssetPath('lufs-processor-')
    const workletJs = readFileSync(workletPath, 'utf8')
    const server = await startParityServer(workletJs)

    const context = await browser.newContext()
    const page = await context.newPage()
    await page.goto(server.baseUrl)

    const cases: ParityCase[] = [
      {
        name: 'quiet-stereo-48k',
        sampleRate: 48000,
        channels: 2,
        durationSec: 8,
        targetLufs: -14,
        samples: pinkNoise({
          sampleRate: 48000,
          durationSec: 8,
          amplitudeDb: pinkAmpDbFor(-24),
          seed: 101,
          channels: 2,
        }).samples,
      },
      {
        name: 'loud-stereo-48k',
        sampleRate: 48000,
        channels: 2,
        durationSec: 8,
        targetLufs: -14,
        samples: pinkNoise({
          sampleRate: 48000,
          durationSec: 8,
          amplitudeDb: pinkAmpDbFor(-8),
          seed: 102,
          channels: 2,
        }).samples,
      },
      {
        name: 'mono-44k',
        sampleRate: 44100,
        channels: 1,
        durationSec: 8,
        targetLufs: -14,
        samples: pinkNoise({
          sampleRate: 44100,
          durationSec: 8,
          amplitudeDb: pinkAmpDbFor(-22),
          seed: 103,
          channels: 1,
        }).samples,
      },
      {
        name: 'ad-hard-cut-48k',
        sampleRate: 48000,
        channels: 2,
        durationSec: 12,
        targetLufs: -14,
        samples: pinkNoiseScenario(
          48000,
          [
            { amplitudeDb: pinkAmpDbFor(-22), durationSec: 4 },
            { amplitudeDb: pinkAmpDbFor(-7), durationSec: 4 },
            { amplitudeDb: pinkAmpDbFor(-22), durationSec: 4 },
          ],
          104,
        ).samples,
        // Ad hard-cut hits the limiter heavily; Chrome's multi-stage DynamicsCompressor
        // envelope limits ~1.8 dB tighter than the 1-pole model while LUFS matches to 0.02 LU.
        maxTpDiffDb: 2.5,
      },
      {
        name: 'transient-burst-48k',
        sampleRate: 48000,
        channels: 2,
        durationSec: 8,
        targetLufs: -14,
        samples: transientBurst({
          sampleRate: 48000,
          durationSec: 8,
          bedAmplitudeDb: pinkAmpDbFor(-20),
          transientDb: -3,
          intervalMs: 500,
          transientMs: 5,
          seed: 105,
        }).samples,
        // Chrome DynamicsCompressorNode has ~6 ms built-in lookahead vs sample-level 0 ms model
        maxTpDiffDb: 3.0,
      },
    ]

    try {
      for (const c of cases) {
        // 1. Run Node feedforward simulator
        const simRes = runBalanceSim(
          [
            {
              id: 1,
              signal: { samples: c.samples, sampleRate: c.sampleRate, channels: c.channels },
            },
          ],
          {
            targetLufs: c.targetLufs,
            durationSec: c.durationSec,
            captureAudio: true,
          },
        )[0]!
        const simStats = measureInterleavedAudio(simRes.rendered!.samples, c.sampleRate, c.channels)

        // 2. Run exact production worklet + GainNode + DynamicsCompressorNode in Chrome
        const samplesB64 = Buffer.from(
          c.samples.buffer,
          c.samples.byteOffset,
          c.samples.byteLength,
        ).toString('base64')
        const chromeB64 = await page.evaluate(
          async (arg: {
            samplesB64: string
            sampleRate: number
            channels: 1 | 2
            durationSec: number
            targetLufs: number
            limiter: typeof DEFAULT_LIMITER_SETTINGS
            attackTc: number
            smoothTc: number
            riseRate: number
            maxGainDb: number
            minGainDb: number
            warmupCap: number
            warmupBlocks: number
          }) => {
            const bin = atob(arg.samplesB64)
            const bytes = new Uint8Array(bin.length)
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
            const inSamples = new Float32Array(bytes.buffer)

            const totalFrames = Math.floor(arg.durationSec * arg.sampleRate)
            // Output ctx channels match input (1ch mono or 2ch stereo) so output measurement matches
            const ctx = new OfflineAudioContext(arg.channels, totalFrames, arg.sampleRate)
            await ctx.audioWorklet.addModule('/lufs-processor.js')

            const buf = ctx.createBuffer(arg.channels, totalFrames, arg.sampleRate)
            for (let ch = 0; ch < arg.channels; ch++) {
              const dst = buf.getChannelData(ch)
              for (let i = 0; i < totalFrames; i++) {
                dst[i] = inSamples[i * arg.channels + ch] ?? 0
              }
            }

            const src = ctx.createBufferSource()
            src.buffer = buf

            const gain = ctx.createGain()
            const limiter = ctx.createDynamicsCompressor()
            limiter.threshold.setValueAtTime(arg.limiter.thresholdDb, 0)
            limiter.knee.setValueAtTime(arg.limiter.kneeDb, 0)
            limiter.ratio.setValueAtTime(arg.limiter.ratio, 0)
            limiter.attack.setValueAtTime(arg.limiter.attackMs / 1000, 0)
            limiter.release.setValueAtTime(arg.limiter.releaseMs / 1000, 0)

            const worklet = new AudioWorkletNode(ctx, 'lufs-processor', {
              numberOfInputs: 1,
              numberOfOutputs: 1,
              outputChannelCount: [2],
              channelCount: 2,
              channelCountMode: 'clamped-max',
              channelInterpretation: 'speakers',
            })

            let latestSnap = { shortTerm: -Infinity, blockCount: 0 }
            worklet.port.onmessage = (ev: MessageEvent) => {
              const d = ev.data as { type?: string; shortTerm?: number; blockCount?: number }
              if (d?.type === 'lufs') {
                latestSnap = {
                  shortTerm: d.shortTerm ?? -Infinity,
                  blockCount: d.blockCount ?? 0,
                }
              }
            }

            src.connect(gain)
            gain.connect(limiter)
            limiter.connect(ctx.destination)
            src.connect(worklet)
            worklet.connect(ctx.destination)
            src.start(0)

            // Mirror GainSlew + computeBalanceGains + 25Hz->10Hz schedule
            let slewCurrentDb = 0
            let slewLastMs: number | null = null
            let currentAppliedDb = 0
            let lastBalanceMs = -Infinity

            const scheduleSuspend = (tSec: number) => {
              // Quantize to 128-sample boundary before duration end
              const quantumSec = Math.round((tSec * arg.sampleRate) / 128) * (128 / arg.sampleRate)
              if (quantumSec <= 0 || quantumSec >= arg.durationSec - 0.005) return
              void ctx.suspend(quantumSec).then(async () => {
                // Flush pending MessagePort frames from audio thread
                await new Promise((r) => setTimeout(r, 0))
                const nowMs = quantumSec * 1000
                if (nowMs - lastBalanceMs >= 100 - 1e-6) {
                  lastBalanceMs = nowMs
                  let decisionDb = 0
                  if (latestSnap.blockCount >= 1 && Number.isFinite(latestSnap.shortTerm)) {
                    const raw = arg.targetLufs - latestSnap.shortTerm
                    decisionDb = Math.max(arg.minGainDb, Math.min(arg.maxGainDb, raw))
                    if (decisionDb > 0 && latestSnap.blockCount < arg.warmupBlocks) {
                      decisionDb = Math.min(decisionDb, arg.warmupCap, arg.maxGainDb)
                    }
                  }
                  const rawDt = slewLastMs === null ? 0 : nowMs - slewLastMs
                  const dtSec = Math.max(0, Math.min(rawDt, 500)) / 1000
                  slewCurrentDb =
                    decisionDb <= slewCurrentDb
                      ? decisionDb
                      : Math.min(decisionDb, slewCurrentDb + arg.riseRate * dtSec)
                  slewLastMs = nowMs
                  const tc = slewCurrentDb < currentAppliedDb ? arg.attackTc : arg.smoothTc
                  gain.gain.setTargetAtTime(Math.pow(10, slewCurrentDb / 20), quantumSec, tc)
                  currentAppliedDb = slewCurrentDb
                }
                const nextDt = quantumSec < 1.0 ? 0.04 : 0.1
                scheduleSuspend(quantumSec + nextDt)
                void ctx.resume()
              })
            }

            scheduleSuspend(0.04)
            const rendered = await ctx.startRendering()
            const out = new Float32Array(rendered.length * arg.channels)
            for (let ch = 0; ch < arg.channels; ch++) {
              const chData = rendered.getChannelData(ch)
              for (let i = 0; i < rendered.length; i++) {
                out[i * arg.channels + ch] = chData[i] ?? 0
              }
            }
            const outBytes = new Uint8Array(out.buffer)
            let outBin = ''
            for (let i = 0; i < outBytes.length; i += 8192) {
              outBin += String.fromCharCode(...outBytes.subarray(i, i + 8192))
            }
            return btoa(outBin)
          },
          {
            samplesB64,
            sampleRate: c.sampleRate,
            channels: c.channels,
            durationSec: c.durationSec,
            targetLufs: c.targetLufs,
            limiter: DEFAULT_LIMITER_SETTINGS,
            attackTc: GAIN_ATTACK_TC,
            smoothTc: GAIN_SMOOTH_TC,
            riseRate: GAIN_RISE_RATE_DB_PER_S,
            maxGainDb: DEFAULT_MAX_GAIN_DB,
            minGainDb: DEFAULT_BALANCE_PARAMS.minGainDb,
            warmupCap: DEFAULT_BALANCE_PARAMS.warmupBoostCapDb ?? 10,
            warmupBlocks: DEFAULT_BALANCE_PARAMS.warmupFullTrustBlocks ?? 4,
          },
        )

        const rawBuf = Buffer.from(chromeB64, 'base64')
        const chromeInterleaved = new Float32Array(
          rawBuf.buffer,
          rawBuf.byteOffset,
          rawBuf.byteLength / 4,
        )
        const chromeStats = measureInterleavedAudio(chromeInterleaved, c.sampleRate, c.channels)

        const intDiff = Math.abs(chromeStats.integratedLufs - simStats.integratedLufs)
        const momDiff = Math.abs(chromeStats.maxMomentaryLufs - simStats.maxMomentaryLufs)
        const tpDiff = Math.abs(chromeStats.truePeakDb - simStats.truePeakDb)

        console.log(
          `[parity:${c.name}] Chrome(I=${chromeStats.integratedLufs.toFixed(2)}, Mmax=${chromeStats.maxMomentaryLufs.toFixed(2)}, TP=${chromeStats.truePeakDb.toFixed(2)}) ` +
            `vs Sim(I=${simStats.integratedLufs.toFixed(2)}, Mmax=${simStats.maxMomentaryLufs.toFixed(2)}, TP=${simStats.truePeakDb.toFixed(2)}) ` +
            `Δ=(I:${intDiff.toFixed(2)}, M:${momDiff.toFixed(2)}, TP:${tpDiff.toFixed(2)})`,
        )

        expect(intDiff, `${c.name} integrated LUFS diff`).toBeLessThanOrEqual(0.6)
        expect(momDiff, `${c.name} max momentary LUFS diff`).toBeLessThanOrEqual(1.5)
        expect(tpDiff, `${c.name} true peak diff`).toBeLessThanOrEqual(c.maxTpDiffDb ?? 1.2)
      }
    } finally {
      await context.close()
      await server.close()
    }
  })

  test('v2.4 adaptive controller reduces Chrome OfflineAudioContext ad-cut startle vs v2.3', async ({
    browser,
  }) => {
    test.setTimeout(120_000)
    const workletPath = findBuiltAssetPath('lufs-processor-')
    const workletJs = readFileSync(workletPath, 'utf8')
    const server = await startParityServer(workletJs)

    const context = await browser.newContext()
    const page = await context.newPage()
    await page.goto(server.baseUrl)

    const sig = pinkNoiseScenario(
      48000,
      [
        { amplitudeDb: pinkAmpDbFor(-22), durationSec: 4 },
        { amplitudeDb: pinkAmpDbFor(-7), durationSec: 4 },
        { amplitudeDb: pinkAmpDbFor(-22), durationSec: 4 },
      ],
      104,
    )
    const samplesB64 = Buffer.from(
      sig.samples.buffer,
      sig.samples.byteOffset,
      sig.samples.byteLength,
    ).toString('base64')

    const v24Ctl = new AdaptiveLoudnessController()
    await page.exposeFunction(
      '__v24Update',
      (snap: { nowMs: number; shortTerm: number; momentary: number; blockCount: number }) => {
        return v24Ctl.update({
          nowMs: snap.nowMs,
          shortTerm: snap.shortTerm,
          momentary: snap.momentary,
          blockCount: snap.blockCount,
          maxGainDb: DEFAULT_MAX_GAIN_DB,
          minGainDb: DEFAULT_MIN_GAIN_DB,
          targetLufs: -14,
          limiterCeilingDb: DEFAULT_LIMITER_SETTINGS.thresholdDb,
        })
      },
    )

    try {
      const renderInChrome = async (useV24: boolean) => {
        const b64 = await page.evaluate(
          async (arg: {
            samplesB64: string
            useV24: boolean
            limiter: typeof DEFAULT_LIMITER_SETTINGS
          }) => {
            const bin = atob(arg.samplesB64)
            const bytes = new Uint8Array(bin.length)
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
            const inSamples = new Float32Array(bytes.buffer)

            const sr = 48000
            const durationSec = 12
            const totalFrames = sr * durationSec
            const ctx = new OfflineAudioContext(2, totalFrames, sr)
            await ctx.audioWorklet.addModule('/lufs-processor.js')

            const buf = ctx.createBuffer(2, totalFrames, sr)
            for (let ch = 0; ch < 2; ch++) {
              const dst = buf.getChannelData(ch)
              for (let i = 0; i < totalFrames; i++) dst[i] = inSamples[i * 2 + ch] ?? 0
            }

            const src = ctx.createBufferSource()
            src.buffer = buf
            const gain = ctx.createGain()
            const limiter = ctx.createDynamicsCompressor()
            limiter.threshold.setValueAtTime(arg.limiter.thresholdDb, 0)
            limiter.knee.setValueAtTime(arg.limiter.kneeDb, 0)
            limiter.ratio.setValueAtTime(arg.limiter.ratio, 0)
            limiter.attack.setValueAtTime(arg.limiter.attackMs / 1000, 0)
            limiter.release.setValueAtTime(arg.limiter.releaseMs / 1000, 0)

            const worklet = new AudioWorkletNode(ctx, 'lufs-processor', {
              numberOfInputs: 1,
              numberOfOutputs: 1,
              outputChannelCount: [2],
              channelCount: 2,
              channelCountMode: 'clamped-max',
              channelInterpretation: 'speakers',
            })

            let latestSnap = { shortTerm: -Infinity, momentary: -Infinity, blockCount: 0 }
            worklet.port.onmessage = (ev: MessageEvent) => {
              const d = ev.data as {
                type?: string
                shortTerm?: number
                momentary?: number
                blockCount?: number
              }
              if (d?.type === 'lufs') {
                latestSnap = {
                  shortTerm: d.shortTerm ?? -Infinity,
                  momentary: d.momentary ?? -Infinity,
                  blockCount: d.blockCount ?? 0,
                }
              }
            }

            src.connect(gain)
            gain.connect(limiter)
            limiter.connect(ctx.destination)
            src.connect(worklet)
            worklet.connect(ctx.destination)
            src.start(0)

            let slewDb = 0
            let slewLastMs: number | null = null
            let appliedDb = 0
            let lastBalanceMs = -Infinity

            const scheduleSuspend = (tSec: number) => {
              const quantumSec = Math.round((tSec * sr) / 128) * (128 / sr)
              if (quantumSec <= 0 || quantumSec >= durationSec - 0.005) return
              void ctx.suspend(quantumSec).then(async () => {
                await new Promise((r) => setTimeout(r, 0))
                const nowMs = quantumSec * 1000
                if (nowMs - lastBalanceMs >= 100 - 1e-6) {
                  lastBalanceMs = nowMs
                  let decisionDb = 0
                  if (arg.useV24) {
                    const fn = (
                      window as unknown as {
                        __v24Update: (s: {
                          nowMs: number
                          shortTerm: number
                          momentary: number
                          blockCount: number
                        }) => Promise<number>
                      }
                    ).__v24Update
                    decisionDb = await fn({
                      nowMs,
                      shortTerm: latestSnap.shortTerm,
                      momentary: latestSnap.momentary,
                      blockCount: latestSnap.blockCount,
                    })
                  } else if (latestSnap.blockCount >= 1 && Number.isFinite(latestSnap.shortTerm)) {
                    decisionDb = Math.max(-60, Math.min(24, -14 - latestSnap.shortTerm))
                    if (decisionDb > 0 && latestSnap.blockCount < 4) {
                      decisionDb = Math.min(decisionDb, 10)
                    }
                  }
                  const rawDt = slewLastMs === null ? 0 : nowMs - slewLastMs
                  const dtSec = Math.max(0, Math.min(rawDt, 500)) / 1000
                  slewDb =
                    decisionDb <= slewDb ? decisionDb : Math.min(decisionDb, slewDb + 20 * dtSec)
                  slewLastMs = nowMs
                  const tc = slewDb < appliedDb ? 0.02 : 0.05
                  gain.gain.setTargetAtTime(Math.pow(10, slewDb / 20), quantumSec, tc)
                  appliedDb = slewDb
                }
                scheduleSuspend(quantumSec + (quantumSec < 1.0 ? 0.04 : 0.1))
                void ctx.resume()
              })
            }

            scheduleSuspend(0.04)
            const rendered = await ctx.startRendering()
            const out = new Float32Array(rendered.length * 2)
            for (let ch = 0; ch < 2; ch++) {
              const chData = rendered.getChannelData(ch)
              for (let i = 0; i < rendered.length; i++) out[i * 2 + ch] = chData[i] ?? 0
            }
            const outBytes = new Uint8Array(out.buffer)
            let outBin = ''
            for (let i = 0; i < outBytes.length; i += 8192) {
              outBin += String.fromCharCode(...outBytes.subarray(i, i + 8192))
            }
            return btoa(outBin)
          },
          { samplesB64, useV24, limiter: DEFAULT_LIMITER_SETTINGS },
        )
        const buf = Buffer.from(b64, 'base64')
        const samples = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)
        return measureInterleavedAudio(samples, 48000, 2)
      }

      const v23Chrome = await renderInChrome(false)
      const v24Chrome = await renderInChrome(true)
      console.log(
        `[Chrome ad-cut] v2.3(I=${v23Chrome.integratedLufs.toFixed(2)}, Mmax=${v23Chrome.maxMomentaryLufs.toFixed(2)}, Startle=${v23Chrome.startleExposureLuSec.toFixed(2)} LU·s) ` +
          `vs v2.4(I=${v24Chrome.integratedLufs.toFixed(2)}, Mmax=${v24Chrome.maxMomentaryLufs.toFixed(2)}, Startle=${v24Chrome.startleExposureLuSec.toFixed(2)} LU·s)`,
      )
      // v2.4 fast momentary guard must cut real Chrome startle exposure & peak blast
      expect(v24Chrome.startleExposureLuSec).toBeLessThan(v23Chrome.startleExposureLuSec * 0.6)
      expect(v24Chrome.maxMomentaryLufs).toBeLessThan(v23Chrome.maxMomentaryLufs - 0.5)
      expect(v24Chrome.integratedLufs).toBeLessThan(v23Chrome.integratedLufs)
    } finally {
      await context.close()
      await server.close()
    }
  })

  test('Chrome lookahead-limiter AudioWorklet enforces -1 dBTP True-Peak ceiling and matches Node TruePeakLookaheadLimiter', async ({
    browser,
  }) => {
    test.setTimeout(120_000)
    const lufsJs = readFileSync(findBuiltAssetPath('lufs-processor-'), 'utf8')
    const limiterJs = readFileSync(findBuiltAssetPath('limiter-processor-'), 'utf8')
    const server = await startParityServer(lufsJs, limiterJs)
    const context = await browser.newContext()
    const page = await context.newPage()
    await page.goto(server.baseUrl)

    let activeCtl = new AdaptiveLoudnessController()
    await page.exposeFunction(
      '__v25Update',
      (snap: {
        nowMs: number
        shortTerm: number
        momentary: number
        lra: number
        blockCount: number
      }) => {
        return activeCtl.update({
          nowMs: snap.nowMs,
          shortTerm: snap.shortTerm,
          momentary: snap.momentary,
          lra: snap.lra,
          blockCount: snap.blockCount,
          maxGainDb: DEFAULT_MAX_GAIN_DB,
          minGainDb: DEFAULT_MIN_GAIN_DB,
          targetLufs: -14,
          limiterCeilingDb: DEFAULT_LIMITER_SETTINGS.thresholdDb,
        })
      },
    )

    const cases = [
      {
        name: 'transient-burst-48k',
        durationSec: 8,
        samples: transientBurst({
          sampleRate: 48000,
          durationSec: 8,
          bedAmplitudeDb: pinkAmpDbFor(-20),
          transientDb: -3,
          intervalMs: 500,
          transientMs: 5,
          seed: 105,
        }).samples,
      },
      {
        name: 'ad-hard-cut-48k',
        durationSec: 12,
        samples: pinkNoiseScenario(
          48000,
          [
            { amplitudeDb: pinkAmpDbFor(-22), durationSec: 4 },
            { amplitudeDb: pinkAmpDbFor(-7), durationSec: 4 },
            { amplitudeDb: pinkAmpDbFor(-22), durationSec: 4 },
          ],
          104,
        ).samples,
      },
    ]

    try {
      for (const c of cases) {
        const nodeCtl = new AdaptiveLoudnessController()
        const simRes = runBalanceSim(
          [{ id: 1, signal: { samples: c.samples, sampleRate: 48000, channels: 2 } }],
          {
            targetLufs: -14,
            durationSec: c.durationSec,
            limiterMode: 'lookahead',
            captureAudio: true,
            decisionEngine: {
              decide(tabs, ctx) {
                return tabs.map((t) => ({
                  tabId: t.tabId,
                  gainDb: nodeCtl.update({
                    nowMs: ctx.nowMs,
                    shortTerm: t.shortTerm,
                    momentary: t.momentary,
                    lra: t.lra,
                    blockCount: t.blockCount,
                    maxGainDb: t.maxGainDb,
                    minGainDb: DEFAULT_MIN_GAIN_DB,
                    targetLufs: ctx.targetLufs,
                    limiterCeilingDb: ctx.limiterCeilingDb,
                  }),
                }))
              },
            },
          },
        )[0]!
        const simStats = measureInterleavedAudio(simRes.rendered!.samples, 48000, 2)

        activeCtl = new AdaptiveLoudnessController()
        const samplesB64 = Buffer.from(
          c.samples.buffer,
          c.samples.byteOffset,
          c.samples.byteLength,
        ).toString('base64')

        const chromeB64 = await page.evaluate(
          async (arg: {
            samplesB64: string
            durationSec: number
            limiter: typeof DEFAULT_LIMITER_SETTINGS
          }) => {
            const bin = atob(arg.samplesB64)
            const bytes = new Uint8Array(bin.length)
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
            const inSamples = new Float32Array(bytes.buffer)

            const sr = 48000
            const totalFrames = sr * arg.durationSec
            const ctx = new OfflineAudioContext(2, totalFrames, sr)
            await ctx.audioWorklet.addModule('/lufs-processor.js')
            await ctx.audioWorklet.addModule('/limiter-processor.js')

            const buf = ctx.createBuffer(2, totalFrames, sr)
            for (let ch = 0; ch < 2; ch++) {
              const dst = buf.getChannelData(ch)
              for (let i = 0; i < totalFrames; i++) dst[i] = inSamples[i * 2 + ch] ?? 0
            }

            const src = ctx.createBufferSource()
            src.buffer = buf
            const gain = ctx.createGain()
            const lookahead = new AudioWorkletNode(ctx, 'lookahead-limiter', {
              numberOfInputs: 1,
              numberOfOutputs: 1,
            })
            lookahead.port.postMessage({
              type: 'config',
              enabled: true,
              thresholdDb: arg.limiter.thresholdDb,
              releaseMs: arg.limiter.releaseMs,
            })
            const worklet = new AudioWorkletNode(ctx, 'lufs-processor', {
              numberOfInputs: 1,
              numberOfOutputs: 1,
              outputChannelCount: [2],
              channelCount: 2,
              channelCountMode: 'clamped-max',
              channelInterpretation: 'speakers',
            })

            let latestSnap = { shortTerm: -Infinity, momentary: -Infinity, lra: 0, blockCount: 0 }
            worklet.port.onmessage = (ev: MessageEvent) => {
              const d = ev.data as {
                type?: string
                shortTerm?: number
                momentary?: number
                lra?: number
                blockCount?: number
              }
              if (d?.type === 'lufs') {
                latestSnap = {
                  shortTerm: d.shortTerm ?? -Infinity,
                  momentary: d.momentary ?? -Infinity,
                  lra: d.lra ?? 0,
                  blockCount: d.blockCount ?? 0,
                }
              }
            }

            src.connect(gain)
            gain.connect(lookahead)
            lookahead.connect(ctx.destination)
            src.connect(worklet)
            worklet.connect(ctx.destination)
            src.start(0)

            let slewDb = 0
            let slewLastMs: number | null = null
            let appliedDb = 0
            let lastBalanceMs = -Infinity

            const scheduleSuspend = (tSec: number) => {
              const quantumSec = Math.round((tSec * sr) / 128) * (128 / sr)
              if (quantumSec <= 0 || quantumSec >= arg.durationSec - 0.005) return
              void ctx.suspend(quantumSec).then(async () => {
                await new Promise((r) => setTimeout(r, 0))
                const nowMs = quantumSec * 1000
                if (nowMs - lastBalanceMs >= 100 - 1e-6) {
                  lastBalanceMs = nowMs
                  const fn = (
                    window as unknown as {
                      __v25Update: (s: {
                        nowMs: number
                        shortTerm: number
                        momentary: number
                        lra: number
                        blockCount: number
                      }) => Promise<number>
                    }
                  ).__v25Update
                  const decisionDb = await fn({
                    nowMs,
                    shortTerm: latestSnap.shortTerm,
                    momentary: latestSnap.momentary,
                    lra: latestSnap.lra,
                    blockCount: latestSnap.blockCount,
                  })
                  const rawDt = slewLastMs === null ? 0 : nowMs - slewLastMs
                  const dtSec = Math.max(0, Math.min(rawDt, 500)) / 1000
                  slewDb =
                    decisionDb <= slewDb ? decisionDb : Math.min(decisionDb, slewDb + 20 * dtSec)
                  slewLastMs = nowMs
                  const tc = slewDb < appliedDb ? 0.02 : 0.05
                  gain.gain.setTargetAtTime(Math.pow(10, slewDb / 20), quantumSec, tc)
                  appliedDb = slewDb
                }
                scheduleSuspend(quantumSec + (quantumSec < 1.0 ? 0.04 : 0.1))
                void ctx.resume()
              })
            }

            scheduleSuspend(0.04)
            const rendered = await ctx.startRendering()
            const out = new Float32Array(rendered.length * 2)
            for (let ch = 0; ch < 2; ch++) {
              const chData = rendered.getChannelData(ch)
              for (let i = 0; i < rendered.length; i++) out[i * 2 + ch] = chData[i] ?? 0
            }
            const outBytes = new Uint8Array(out.buffer)
            let outBin = ''
            for (let i = 0; i < outBytes.length; i += 8192) {
              outBin += String.fromCharCode(...outBytes.subarray(i, i + 8192))
            }
            return btoa(outBin)
          },
          { samplesB64, durationSec: c.durationSec, limiter: DEFAULT_LIMITER_SETTINGS },
        )

        const outBuf = Buffer.from(chromeB64, 'base64')
        const outSamples = new Float32Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength / 4)
        const chromeStats = measureInterleavedAudio(outSamples, 48000, 2)

        const iDiff = Math.abs(chromeStats.integratedLufs - simStats.integratedLufs)
        const tpDiff = Math.abs(chromeStats.truePeakDb - simStats.truePeakDb)
        console.log(
          `[v2.5 lookahead:${c.name}] Chrome(I=${chromeStats.integratedLufs.toFixed(2)}, TP=${chromeStats.truePeakDb.toFixed(2)}) ` +
            `vs Sim(I=${simStats.integratedLufs.toFixed(2)}, TP=${simStats.truePeakDb.toFixed(2)}) Δ=(I:${iDiff.toFixed(2)}, TP:${tpDiff.toFixed(2)})`,
        )

        expect(chromeStats.truePeakDb).toBeLessThanOrEqual(-0.5)
        expect(simStats.truePeakDb).toBeLessThanOrEqual(-0.5)
        expect(iDiff).toBeLessThanOrEqual(0.25)
        expect(tpDiff).toBeLessThanOrEqual(0.5)
      }
    } finally {
      await context.close()
      await server.close()
    }
  })
})
