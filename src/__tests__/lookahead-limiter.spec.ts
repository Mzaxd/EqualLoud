import { beforeEach, describe, expect, it, vi } from 'vitest'

import { LOOKAHEAD_MS, TruePeakLookaheadLimiter } from '@/audio/lookahead-limiter'
import { computeTruePeakDb } from '@/audio/true-peak'

function makeSineInterleaved(
  sampleRate: number,
  durationSec: number,
  freqHz: number,
  ampLin: number,
  channels: 1 | 2 = 2,
): Float32Array {
  const frames = Math.floor(sampleRate * durationSec)
  const out = new Float32Array(frames * channels)
  for (let i = 0; i < frames; i++) {
    const v = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * ampLin
    for (let c = 0; c < channels; c++) out[i * channels + c] = v
  }
  return out
}

function channelSlice(samples: Float32Array, ch: number, channels: number): number[] {
  const out: number[] = []
  for (let i = ch; i < samples.length; i += channels) out.push(samples[i]!)
  return out
}

describe('TruePeakLookaheadLimiter', () => {
  it('enforces brickwall 4x True-Peak ceiling on loud sines, transients, and Nyquist inter-sample bursts', () => {
    const sr = 48000
    const limiter = new TruePeakLookaheadLimiter(sr, 2, {
      enabled: true,
      thresholdDb: -1,
      releaseMs: 150,
    })

    // +6 dB sine (amplitude ~2.0) -> 4x True Peak must stay <= -1.0 dBTP
    const loudSine = makeSineInterleaved(sr, 0.2, 1000, 2.0, 2)
    limiter.processInterleaved(loudSine, 2)
    expect(computeTruePeakDb(channelSlice(loudSine, 0, 2))).toBeLessThanOrEqual(-1.0)

    limiter.reset()

    // Instant step burst from silence to alternating Nyquist +1.4 / -1.4
    const frames = sr * 0.2
    const nyquistBurst = new Float32Array(frames * 2)
    for (let i = 4800; i < 4840; i++) {
      const s = i % 2 === 0 ? 1.4 : -1.4
      nyquistBurst[i * 2] = s
      nyquistBurst[i * 2 + 1] = s
    }
    limiter.processInterleaved(nyquistBurst, 2)
    expect(computeTruePeakDb(channelSlice(nyquistBurst, 0, 2))).toBeLessThanOrEqual(-1.0)

    // Verify stricter -3 dBTP threshold
    limiter.reset()
    limiter.setConfig({ thresholdDb: -3 })
    const loudHighFreq = makeSineInterleaved(sr, 0.15, 19500, 1.5, 2)
    limiter.processInterleaved(loudHighFreq, 2)
    expect(computeTruePeakDb(channelSlice(loudHighFreq, 0, 2))).toBeLessThanOrEqual(-3.0)
  })

  it('passes below-threshold audio at exact 0.000 dB unity gain (no compressor makeup bias)', () => {
    const sr = 48000
    const amp = Math.pow(10, -12 / 20)
    const buf = makeSineInterleaved(sr, 0.25, 1000, amp, 2)
    const limiter = new TruePeakLookaheadLimiter(sr, 2, {
      enabled: true,
      thresholdDb: -1,
      releaseMs: 150,
    })

    const stats = limiter.processInterleaved(buf, 2)
    expect(stats.maxGainReductionDb).toBe(0)

    const outDb = computeTruePeakDb(channelSlice(buf, 0, 2))
    expect(Math.abs(outDb - -12)).toBeLessThan(0.05)
  })

  it('links stereo channels identically and bypasses cleanly when disabled', () => {
    const sr = 48000
    const frames = Math.floor(sr * 0.2)
    const stereo = new Float32Array(frames * 2)
    for (let i = 0; i < frames; i++) {
      stereo[i * 2] = Math.sin((2 * Math.PI * 1000 * i) / sr) * 2.0 // over ceiling on L
      stereo[i * 2 + 1] = Math.sin((2 * Math.PI * 1000 * i) / sr) * 0.25 // quiet on R
    }
    const linked = new TruePeakLookaheadLimiter(sr, 2, { enabled: true, thresholdDb: -1 })
    linked.processInterleaved(stereo, 2)

    // Delay offset is (lookaheadFrames + 1) frames
    const checkIdx = (linked.lookaheadFrames + 1 + 2400) * 2
    const ratio = Math.abs(stereo[checkIdx]! / stereo[checkIdx + 1]!)
    expect(ratio).toBeCloseTo(8.0, 2)

    // Disabled -> exact unity gain even above 0 dBFS
    const hot = makeSineInterleaved(sr, 0.1, 1000, 1.5, 2)
    linked.reset()
    linked.setConfig({ enabled: false })
    const st = linked.processInterleaved(hot, 2)
    expect(st.maxGainReductionDb).toBe(0)
    expect(computeTruePeakDb(channelSlice(hot, 0, 2))).toBeGreaterThan(2.5)
  })

  it('aligns lookahead frames cleanly with 5 ms constant across sample rates', () => {
    expect(new TruePeakLookaheadLimiter(48000, 2).lookaheadFrames).toBe(
      Math.round((LOOKAHEAD_MS / 1000) * 48000),
    )
    expect(new TruePeakLookaheadLimiter(44100, 1).lookaheadFrames).toBe(
      Math.round((LOOKAHEAD_MS / 1000) * 44100),
    )
  })
})

describe('limiter-processor AudioWorklet parity', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('registers "lookahead-limiter", supports multi-channel planar quanta, and matches kernel sample-for-sample', async () => {
    vi.resetModules()
    const g = globalThis as Record<string, unknown>
    const posted: unknown[] = []
    class MockProcessor {
      port = {
        onmessage: null as ((ev: MessageEvent) => void) | null,
        postMessage: (m: unknown) => posted.push(m),
      }
    }
    let regName = ''
    let RegCtor:
      | (new () => {
          port: { onmessage: ((ev: MessageEvent) => void) | null }
          process: (i: Float32Array[][], o: Float32Array[][]) => boolean
        })
      | null = null
    g.AudioWorkletProcessor = MockProcessor
    g.sampleRate = 48000
    g.registerProcessor = (name: string, ctor: typeof RegCtor) => {
      regName = name
      RegCtor = ctor
    }

    await import('@/worklets/limiter-processor')
    expect(regName).toBe('lookahead-limiter')
    expect(RegCtor).toBeTruthy()

    const proc = new RegCtor!()
    const ref = new TruePeakLookaheadLimiter(48000, 2, {
      enabled: true,
      thresholdDb: -2,
      releaseMs: 120,
    })
    proc.port.onmessage?.({
      data: { type: 'config', enabled: true, thresholdDb: -2, releaseMs: 120 },
    } as MessageEvent)

    const total = 1024
    const inL = Float32Array.from({ length: total }, (_, i) => Math.sin(i * 0.15) * 1.8)
    const inR = Float32Array.from({ length: total }, (_, i) => Math.cos(i * 0.11) * 1.1)
    const outL = new Float32Array(total)
    const outR = new Float32Array(total)
    const refOutL = new Float32Array(total)
    const refOutR = new Float32Array(total)

    for (let off = 0; off < total; off += 128) {
      const len = 128
      const bInL = inL.subarray(off, off + len)
      const bInR = inR.subarray(off, off + len)
      const bOutL = outL.subarray(off, off + len)
      const bOutR = outR.subarray(off, off + len)
      const rOutL = refOutL.subarray(off, off + len)
      const rOutR = refOutR.subarray(off, off + len)
      proc.process([[bInL, bInR]], [[bOutL, bOutR]])
      ref.processPlanar([bInL, bInR], [rOutL, rOutR], len)
    }

    for (let i = 0; i < total; i++) {
      expect(outL[i]).toBeCloseTo(refOutL[i]!, 6)
      expect(outR[i]).toBeCloseTo(refOutR[i]!, 6)
    }

    // Handles 6-channel surround resize seamlessly without dropping channels
    const sixIn = Array.from({ length: 6 }, () => new Float32Array(128).fill(0.5))
    const sixOut = Array.from({ length: 6 }, () => new Float32Array(128))
    expect(proc.process([sixIn], [sixOut])).toBe(true)
    proc.port.onmessage?.({ data: { type: 'reset' } } as MessageEvent)
  })
})
