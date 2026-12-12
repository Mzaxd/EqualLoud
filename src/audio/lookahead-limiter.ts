/**
 * 5 ms 4× Oversampled True-Peak Lookahead Brickwall Limiter.
 *
 * Designed as a transparent replacement/upgrade over Web Audio's built-in
 * `DynamicsCompressorNode` (which adds ~+0.56 dB internal makeup gain bias and
 * misses fast inter-sample true peaks on steep transients).
 *
 * Architecture:
 *   1. True-Peak detector (4× polyphase BS.1770 FIR) over channel-linked max |tp|.
 *      Group delay of the 5-tap center sample x[n-2] is 2 samples.
 *   2. Dual-stage release envelope (`fastReleaseMs = 25`, `slowReleaseMs = releaseMs`):
 *      isolated transients release rapidly (zero pumping), while sustained over-
 *      ceiling passages track smoothly without low-frequency intermodulation.
 *   3. Exact O(1) monotonic deque sliding-window minimum of width L (5 ms)
 *      followed by an L-sample boxcar moving average — produces a click-free
 *      5 ms linear gain ramp down to <= targetGain aligned to the exact sample
 *      exiting the (L + 1)-sample audio delay line.
 *   4. True unity pass-through (0.000 dB gain) when below threshold or disabled.
 */

import { DEFAULT_LIMITER_SETTINGS } from './config'

export const LOOKAHEAD_MS = 5
export const DEFAULT_CEILING_SAFETY_DB = 0.15

export interface LookaheadLimiterConfig {
  enabled: boolean
  thresholdDb: number
  releaseMs: number
}

export interface LimiterStats {
  outputPeakDb: number
  maxGainReductionDb: number
}

export class TruePeakLookaheadLimiter {
  readonly sampleRate: number
  readonly channels: number
  readonly lookaheadFrames: number

  private enabled: boolean
  private thresholdDb: number
  private releaseMs: number
  private ceilingLin = 1
  private relFastCoef = 0.99
  private slowAtkCoef = 0.001
  private relSlowCoef = 0.999

  // Audio delay line: (lookaheadFrames + 1) frames delay -> ring capacity (L + 2)
  private readonly audioDelayLen: number
  private readonly audioRing: Float32Array
  private audioWriteIdx = 0

  // 4x True-Peak 5-tap history per channel (flat [ch * 5 + 0..4])
  private readonly tpHist: Float64Array

  // Dual-stage envelope state
  private gFast = 1
  private gSlow = 1

  // Monotonic deque over last L frames of gTarget (ring arrays of capacity L + 1)
  private readonly dqIdx: Int32Array
  private readonly dqVal: Float64Array
  private dqHead = 0
  private dqTail = 0
  private frameIndex = 0

  // Boxcar moving average over last L values of gMin
  private readonly boxRing: Float64Array
  private boxIdx = 0
  private boxSum = 0

  constructor(sampleRate = 48000, channels = 2, config: Partial<LookaheadLimiterConfig> = {}) {
    this.sampleRate = Math.max(8000, sampleRate)
    this.channels = Math.max(1, Math.floor(channels))
    this.lookaheadFrames = Math.max(1, Math.round((LOOKAHEAD_MS / 1000) * this.sampleRate))
    this.audioDelayLen = this.lookaheadFrames + 2

    this.audioRing = new Float32Array(this.audioDelayLen * this.channels)
    this.tpHist = new Float64Array(this.channels * 5)

    const dqCap = this.lookaheadFrames + 2
    this.dqIdx = new Int32Array(dqCap)
    this.dqVal = new Float64Array(dqCap)

    this.boxRing = new Float64Array(this.lookaheadFrames)
    this.boxRing.fill(1)
    this.boxSum = this.lookaheadFrames

    this.enabled = config.enabled ?? DEFAULT_LIMITER_SETTINGS.enabled
    this.thresholdDb = config.thresholdDb ?? DEFAULT_LIMITER_SETTINGS.thresholdDb
    this.releaseMs = config.releaseMs ?? DEFAULT_LIMITER_SETTINGS.releaseMs
    this.recomputeParams()
  }

  private recomputeParams(): void {
    const safeThresh = Number.isFinite(this.thresholdDb) ? this.thresholdDb : -1
    // Keep 0.15 dB safety margin so inter-sample 4x peaks stay <= thresholdDb.
    this.ceilingLin = Math.pow(10, (safeThresh - DEFAULT_CEILING_SAFETY_DB) / 20)
    const fastSec = 0.025
    const slowSec = Math.max(0.03, (Number.isFinite(this.releaseMs) ? this.releaseMs : 150) / 1000)
    const slowAtkSec = 0.02
    this.relFastCoef = Math.exp(-1 / (fastSec * this.sampleRate))
    this.relSlowCoef = Math.exp(-1 / (slowSec * this.sampleRate))
    this.slowAtkCoef = 1 - Math.exp(-1 / (slowAtkSec * this.sampleRate))
  }

  setConfig(config: Partial<LookaheadLimiterConfig>): void {
    if (typeof config.enabled === 'boolean') this.enabled = config.enabled
    if (typeof config.thresholdDb === 'number' && Number.isFinite(config.thresholdDb)) {
      this.thresholdDb = Math.max(-24, Math.min(0, config.thresholdDb))
    }
    if (typeof config.releaseMs === 'number' && Number.isFinite(config.releaseMs)) {
      this.releaseMs = Math.max(10, Math.min(2000, config.releaseMs))
    }
    this.recomputeParams()
  }

  reset(): void {
    this.audioRing.fill(0)
    this.audioWriteIdx = 0
    this.tpHist.fill(0)
    this.gFast = 1
    this.gSlow = 1
    this.dqHead = 0
    this.dqTail = 0
    this.frameIndex = 0
    this.boxRing.fill(1)
    this.boxIdx = 0
    this.boxSum = this.lookaheadFrames
  }

  /**
   * Process one frame of linked channels, pushing `gTarget` through the exact
   * O(1) lookahead sliding min + boxcar smoother and returning the aligned gain.
   */
  private stepGain(tpMax: number): number {
    const gInst = this.enabled && tpMax > this.ceilingLin ? this.ceilingLin / tpMax : 1

    if (!this.enabled) {
      this.gFast = 1 - (1 - this.gFast) * this.relFastCoef
      this.gSlow = 1 - (1 - this.gSlow) * this.relSlowCoef
    } else {
      if (gInst < this.gFast) {
        this.gFast = gInst
      } else {
        this.gFast = 1 - (1 - this.gFast) * this.relFastCoef
      }
      if (gInst < this.gSlow) {
        this.gSlow += (gInst - this.gSlow) * this.slowAtkCoef
      } else {
        this.gSlow = 1 - (1 - this.gSlow) * this.relSlowCoef
      }
    }

    const gTarget = this.enabled ? Math.min(this.gFast, this.gSlow) : 1

    // Push gTarget into fixed circular monotonic deque (window length = lookaheadFrames)
    const cap = this.dqIdx.length
    const n = this.frameIndex++
    while (this.dqTail !== this.dqHead) {
      const last = (this.dqTail - 1 + cap) % cap
      if (this.dqVal[last]! >= gTarget) {
        this.dqTail = last
      } else {
        break
      }
    }
    this.dqIdx[this.dqTail] = n
    this.dqVal[this.dqTail] = gTarget
    this.dqTail = (this.dqTail + 1) % cap

    const minAllowedIdx = n - this.lookaheadFrames + 1
    while (this.dqHead !== this.dqTail && this.dqIdx[this.dqHead]! < minAllowedIdx) {
      this.dqHead = (this.dqHead + 1) % cap
    }
    const gMin = this.dqVal[this.dqHead]!

    // Periodic exact re-sum every 4096 frames avoids floating-point drift in boxSum
    if ((n & 4095) === 0) {
      let sum = 0
      for (let i = 0; i < this.lookaheadFrames; i++) {
        sum += i === this.boxIdx ? gMin : this.boxRing[i]!
      }
      this.boxRing[this.boxIdx] = gMin
      this.boxSum = sum
    } else {
      const old = this.boxRing[this.boxIdx]!
      this.boxRing[this.boxIdx] = gMin
      this.boxSum += gMin - old
    }
    this.boxIdx = (this.boxIdx + 1) % this.lookaheadFrames

    const gSmooth = Math.min(1, Math.max(0, this.boxSum / this.lookaheadFrames))
    return gSmooth
  }

  /** Update 5-tap 4x polyphase True-Peak detector for one channel and return max |phase|. */
  private detectChannelTp(ch: number, x: number): number {
    const off = ch * 5
    const h = this.tpHist
    const x0 = h[off + 1]!
    const x1 = h[off + 2]!
    const x2 = h[off + 3]!
    const x3 = h[off + 4]!
    h[off] = x0
    h[off + 1] = x1
    h[off + 2] = x2
    h[off + 3] = x3
    h[off + 4] = x

    // Exact coefficients from src/audio/true-peak.ts TP_PHASES[0..3]
    const p0 = 0.003197 * x0 - 0.050684 * x1 + 1.094975 * x2 - 0.050684 * x3 + 0.003197 * x
    const p1 = -0.008176 * x0 + 0.321975 * x1 + 0.628367 * x2 + 0.057833 * x3
    const p2 = 0.006065 * x0 + 0.493935 * x1 + 0.493935 * x2 + 0.006065 * x3
    const p3 = 0.057833 * x0 + 0.628367 * x1 + 0.321975 * x2 - 0.008176 * x3

    const a0 = p0 < 0 ? -p0 : p0
    const a1 = p1 < 0 ? -p1 : p1
    const a2 = p2 < 0 ? -p2 : p2
    const a3 = p3 < 0 ? -p3 : p3
    let max = a0 > a1 ? a0 : a1
    if (a2 > max) max = a2
    if (a3 > max) max = a3
    return max
  }

  /**
   * Process interleaved audio in-place (used by `eval/simulate.ts` and tests).
   */
  processInterleaved(samples: Float32Array, channels = this.channels): LimiterStats {
    const chCount = Math.min(channels, this.channels)
    const frames = Math.floor(samples.length / channels)
    const delayLen = this.audioDelayLen
    let peakLin = 0
    let minGain = 1

    for (let f = 0; f < frames; f++) {
      const frameBase = f * channels
      const writeIdx = this.audioWriteIdx
      const readIdx = writeIdx + 1 >= delayLen ? 0 : writeIdx + 1
      const wOff = writeIdx * this.channels
      const rOff = readIdx * this.channels

      let tpMax = 0
      for (let c = 0; c < chCount; c++) {
        const x = samples[frameBase + c] ?? 0
        this.audioRing[wOff + c] = x
        const tp = this.detectChannelTp(c, x)
        if (tp > tpMax) tpMax = tp
      }

      const g = this.stepGain(tpMax)
      if (g < minGain) minGain = g

      for (let c = 0; c < chCount; c++) {
        const y = (this.audioRing[rOff + c] ?? 0) * g
        samples[frameBase + c] = y
        const ay = y < 0 ? -y : y
        if (ay > peakLin) peakLin = ay
      }

      this.audioWriteIdx = readIdx
    }

    return {
      outputPeakDb: peakLin > 1e-12 ? 20 * Math.log10(peakLin) : -Infinity,
      maxGainReductionDb: minGain < 1 ? -20 * Math.log10(Math.max(1e-6, minGain)) : 0,
    }
  }

  /**
   * Process planar Web Audio render quantum (`inputs[ch][i]` -> `outputs[ch][i]`).
   */
  processPlanar(
    inputs: ReadonlyArray<Float32Array>,
    outputs: ReadonlyArray<Float32Array>,
    frames: number,
  ): void {
    const chCount = Math.min(inputs.length, outputs.length, this.channels)
    if (chCount === 0) return
    const delayLen = this.audioDelayLen

    for (let f = 0; f < frames; f++) {
      const writeIdx = this.audioWriteIdx
      const readIdx = writeIdx + 1 >= delayLen ? 0 : writeIdx + 1
      const wOff = writeIdx * this.channels
      const rOff = readIdx * this.channels

      let tpMax = 0
      for (let c = 0; c < chCount; c++) {
        const x = inputs[c]![f] ?? 0
        this.audioRing[wOff + c] = x
        const tp = this.detectChannelTp(c, x)
        if (tp > tpMax) tpMax = tp
      }

      const g = this.stepGain(tpMax)

      for (let c = 0; c < chCount; c++) {
        outputs[c]![f] = (this.audioRing[rOff + c] ?? 0) * g
      }

      this.audioWriteIdx = readIdx
    }
  }
}
