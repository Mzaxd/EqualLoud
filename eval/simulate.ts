/**
 * Offline closed-loop balance simulator — the heart of the eval suite.
 *
 * Reproduces EqualLoud's real runtime topology in pure TypeScript:
 *
 *   ┌───────────────────────────────────────────────────────────────────────┐
 *   │  base audio (raw source)                                              │
 *   │     ├──► sourceMeter (WorkletMirrorMeter: pre-gain, pre-limiter)      │
 *   │     │        └─► momentary, shortTerm, integrated, truePeakDb, lra    │
 *   │     │                 │                                               │
 *   │     │                 ▼                                               │
 *   │     │        DecisionEngine / computeBalanceGains(target)             │
 *   │     │                 │  (decidedGainDb → GainSlew → setTargetAtTime) │
 *   │     ▼                 ▼                                               │
 *   │  × effectiveLinearGain ──► LimiterModel ──► listenerOutput            │
 *   │                                                └─► outputMeter        │
 *   └───────────────────────────────────────────────────────────────────────┘
 *
 * Key fidelity guarantees vs production:
 *   1. Feedforward topology: sourceMeter measures raw `chunk` (pre-gain),
 *      matching `source.connect(worklet)` in `src/content/audio-graph.ts`.
 *   2. Independent listener-output meter: `outputLufs`, `outputMomentary`,
 *      and `outputTruePeakDb` are measured on the actual post-gain, post-limiter
 *      waveform, never inferred by adding gain back to `measuredLufs`.
 *   3. Quantum-level (128-sample) linear-domain `setTargetAtTime` smoothing +
 *      `GainSlew` upward rate limiting + 200 ms early-block warm-up + 25 Hz
 *      first-second heartbeat boost.
 */

import {
  BOOST_REPORT_HZ,
  BOOST_REPORT_MS,
  DEFAULT_LIMITER_SETTINGS,
  DEFAULT_MAX_GAIN_DB,
  GAIN_ATTACK_TC,
  GAIN_RISE_RATE_DB_PER_S,
  GAIN_SMOOTH_TC,
  LUFS_REPORT_HZ,
  RESPONSE_TIERS,
  type ResponseSpeed,
} from '../src/audio/config'
import { GainSlew } from '../src/audio/gain-slew'
import { designKWeighting } from '../src/audio/k-weighting'
import { TruePeakLookaheadLimiter } from '../src/audio/lookahead-limiter'
import { LraTracker } from '../src/audio/lra'
import { dbToGain, gainToDb } from '../src/audio/lufs'
import { TruePeakTracker } from '../src/audio/true-peak'
import type { LimiterSettings } from '../src/messages/protocol'
import {
  computeBalanceGains,
  type BalanceableTab,
  type BalanceParams,
  DEFAULT_BALANCE_PARAMS,
  type GainDecision,
} from '../src/audio/balance'
import type { MonoSignal, StereoSignal } from './signals'

// ---------------------------------------------------------------------------
// Signal & meter types
// ---------------------------------------------------------------------------

export interface SimSignal {
  /** Interleaved samples: [L, R, L, R, ...] for stereo, or [S, S, ...] for mono. */
  samples: Float32Array
  sampleRate: number
  channels?: 1 | 2
}

const QUANTUM_FRAMES = 128
const TRACE_INTERVAL_SEC = 0.1
const ABSOLUTE_THRESHOLD = -70.0
const RELATIVE_THRESHOLD_OFFSET = -10.0
const MAX_INTEGRATED_BLOCKS = 600

export interface WorkletSnapshot {
  momentary: number
  shortTerm: number
  integrated: number
  truePeakDb: number
  lra: number
  blockCount: number
}

/**
 * Pure-TS mirror of `src/worklets/lufs-processor.ts`.
 * Supports arbitrary sampleRate (44.1k / 48k), mono (1ch) or stereo (2ch)
 * without L/R crosstalk, 200 ms early blocks, True Peak, LRA, and `reset()`.
 */
export class WorkletMirrorMeter {
  readonly sampleRate: number
  readonly channels: 1 | 2
  readonly blockSizeSamples: number
  readonly hopSizeSamples: number
  readonly shortTermBlockCount: number
  readonly updateIntervalSamples: number
  readonly earlyBlockThreshold: number

  private readonly hsB: readonly [number, number, number]
  private readonly hsA: readonly [number, number, number]
  private readonly hpB: readonly [number, number, number]
  private readonly hpA: readonly [number, number, number]

  private readonly hs_x1: Float64Array
  private readonly hs_x2: Float64Array
  private readonly hs_y1: Float64Array
  private readonly hs_y2: Float64Array
  private readonly hp_x1: Float64Array
  private readonly hp_x2: Float64Array
  private readonly hp_y1: Float64Array
  private readonly hp_y2: Float64Array

  private ringIndex = 0
  private readonly ringSquares: Float32Array[]
  private readonly sumSquares: Float64Array
  private samplesSinceLastBlock = 0
  private samplesSinceLastUpdate = 0
  private samplesAccumulated = 0

  private blockLoudnesses: number[] = []
  private blockPowers: number[] = []
  private shortTermBlocks: number[] = []
  private shortTermPowers: number[] = []
  private blockCount = 0

  private readonly tpTrackers: TruePeakTracker[]
  private readonly lraTracker: LraTracker | null
  private readonly trackTruePeak: boolean
  private readonly trackLra: boolean
  private readonly autoSnapshot: boolean

  private lastSnapshot: WorkletSnapshot = {
    momentary: -Infinity,
    shortTerm: -Infinity,
    integrated: -Infinity,
    truePeakDb: -Infinity,
    lra: 0,
    blockCount: 0,
  }

  constructor(opts: {
    sampleRate: number
    channels?: 1 | 2
    trackTruePeak?: boolean
    trackLra?: boolean
    autoSnapshot?: boolean
  }) {
    this.sampleRate = opts.sampleRate
    this.channels = opts.channels ?? 2
    this.trackTruePeak = opts.trackTruePeak ?? true
    this.trackLra = opts.trackLra ?? true
    this.autoSnapshot = opts.autoSnapshot ?? true
    const blockMs = 400
    const overlap = 0.75
    this.blockSizeSamples = Math.max(128, Math.floor((blockMs / 1000) * this.sampleRate))
    this.hopSizeSamples = Math.max(1, Math.floor(this.blockSizeSamples * (1 - overlap)))
    this.shortTermBlockCount = Math.ceil(3000 / (blockMs * (1 - overlap)))
    this.updateIntervalSamples = Math.max(128, Math.floor(0.1 * this.sampleRate))
    this.earlyBlockThreshold = Math.max(
      this.hopSizeSamples,
      Math.floor(this.blockSizeSamples * 0.5),
    )

    const kw = designKWeighting(this.sampleRate)
    this.hsB = kw.highShelf.b
    this.hsA = kw.highShelf.a
    this.hpB = kw.highPass.b
    this.hpA = kw.highPass.a

    this.hs_x1 = new Float64Array(this.channels)
    this.hs_x2 = new Float64Array(this.channels)
    this.hs_y1 = new Float64Array(this.channels)
    this.hs_y2 = new Float64Array(this.channels)
    this.hp_x1 = new Float64Array(this.channels)
    this.hp_x2 = new Float64Array(this.channels)
    this.hp_y1 = new Float64Array(this.channels)
    this.hp_y2 = new Float64Array(this.channels)

    this.ringSquares = Array.from(
      { length: this.channels },
      () => new Float32Array(this.blockSizeSamples),
    )
    this.sumSquares = new Float64Array(this.channels)
    this.tpTrackers = this.trackTruePeak
      ? Array.from({ length: this.channels }, () => new TruePeakTracker(this.sampleRate))
      : []
    this.lraTracker = this.trackLra ? new LraTracker(300) : null
  }

  processInterleaved(samples: Float32Array): void {
    const chCount = this.channels
    const frameCount = Math.floor(samples.length / chCount)
    const [hsB0, hsB1, hsB2] = this.hsB
    const [, hsA1, hsA2] = this.hsA
    const [hpB0, hpB1, hpB2] = this.hpB
    const [, hpA1, hpA2] = this.hpA
    const trackTp = this.trackTruePeak
    const blockSize = this.blockSizeSamples
    const hopSize = this.hopSizeSamples
    const earlyThresh = this.earlyBlockThreshold
    const updateInt = this.updateIntervalSamples
    const autoSnap = this.autoSnapshot

    // Hoist per-channel biquad state and rings into locals for hot-loop speed.
    let hsx1_0 = this.hs_x1[0]!,
      hsx2_0 = this.hs_x2[0]!,
      hsy1_0 = this.hs_y1[0]!,
      hsy2_0 = this.hs_y2[0]!
    let hpx1_0 = this.hp_x1[0]!,
      hpx2_0 = this.hp_x2[0]!,
      hpy1_0 = this.hp_y1[0]!,
      hpy2_0 = this.hp_y2[0]!
    let sum0 = this.sumSquares[0]!
    const ring0 = this.ringSquares[0]!
    const tp0 = trackTp ? this.tpTrackers[0]! : null

    let hsx1_1 = chCount === 2 ? this.hs_x1[1]! : 0,
      hsx2_1 = chCount === 2 ? this.hs_x2[1]! : 0,
      hsy1_1 = chCount === 2 ? this.hs_y1[1]! : 0,
      hsy2_1 = chCount === 2 ? this.hs_y2[1]! : 0
    let hpx1_1 = chCount === 2 ? this.hp_x1[1]! : 0,
      hpx2_1 = chCount === 2 ? this.hp_x2[1]! : 0,
      hpy1_1 = chCount === 2 ? this.hp_y1[1]! : 0,
      hpy2_1 = chCount === 2 ? this.hp_y2[1]! : 0
    let sum1 = chCount === 2 ? this.sumSquares[1]! : 0
    const ring1 = chCount === 2 ? this.ringSquares[1]! : null
    const tp1 = trackTp && chCount === 2 ? this.tpTrackers[1]! : null

    let ringIdx = this.ringIndex
    let sinceBlock = this.samplesSinceLastBlock
    let sinceUpdate = this.samplesSinceLastUpdate
    let accumulated = this.samplesAccumulated

    for (let f = 0; f < frameCount; f++) {
      const base = f * chCount
      // Channel 0
      {
        const x = samples[base] ?? 0
        if (tp0) tp0.processSample(x)
        const yHs = hsB0 * x + hsB1 * hsx1_0 + hsB2 * hsx2_0 - hsA1 * hsy1_0 - hsA2 * hsy2_0
        hsx2_0 = hsx1_0
        hsx1_0 = x
        hsy2_0 = hsy1_0
        hsy1_0 = yHs
        const yHp = hpB0 * yHs + hpB1 * hpx1_0 + hpB2 * hpx2_0 - hpA1 * hpy1_0 - hpA2 * hpy2_0
        hpx2_0 = hpx1_0
        hpx1_0 = yHs
        hpy2_0 = hpy1_0
        hpy1_0 = yHp
        const y2 = yHp * yHp
        const old = ring0[ringIdx] || 0
        const nextSum = sum0 + (y2 - old)
        sum0 = nextSum > 0 ? nextSum : 0
        ring0[ringIdx] = y2
      }
      // Channel 1
      if (ring1) {
        const x = samples[base + 1] ?? 0
        if (tp1) tp1.processSample(x)
        const yHs = hsB0 * x + hsB1 * hsx1_1 + hsB2 * hsx2_1 - hsA1 * hsy1_1 - hsA2 * hsy2_1
        hsx2_1 = hsx1_1
        hsx1_1 = x
        hsy2_1 = hsy1_1
        hsy1_1 = yHs
        const yHp = hpB0 * yHs + hpB1 * hpx1_1 + hpB2 * hpx2_1 - hpA1 * hpy1_1 - hpA2 * hpy2_1
        hpx2_1 = hpx1_1
        hpx1_1 = yHs
        hpy2_1 = hpy1_1
        hpy1_1 = yHp
        const y2 = yHp * yHp
        const old = ring1[ringIdx] || 0
        const nextSum = sum1 + (y2 - old)
        sum1 = nextSum > 0 ? nextSum : 0
        ring1[ringIdx] = y2
      }

      ringIdx++
      if (ringIdx >= blockSize) ringIdx = 0
      sinceBlock++
      sinceUpdate++
      if (accumulated < blockSize) accumulated++

      const warmedUp = accumulated >= blockSize
      if (warmedUp && sinceBlock >= hopSize) {
        sinceBlock -= hopSize
        const sumW = chCount === 2 ? (sum0 + sum1) / blockSize : sum0 / blockSize
        this.emitBlock(sumW > 0 ? -0.691 + 10 * Math.log10(sumW) : -Infinity)
      } else if (!warmedUp && accumulated >= earlyThresh && sinceBlock >= hopSize) {
        sinceBlock -= hopSize
        const denom = Math.max(1, accumulated)
        const sumW = chCount === 2 ? (sum0 + sum1) / denom : sum0 / denom
        this.emitBlock(sumW > 0 ? -0.691 + 10 * Math.log10(sumW) : -Infinity)
      }

      if (sinceUpdate >= updateInt) {
        sinceUpdate -= updateInt
        if (autoSnap) {
          this.refreshSnapshot()
        } else if (this.lraTracker) {
          this.lraTracker.push(this.getShortTerm())
        }
      }
    }

    this.hs_x1[0] = hsx1_0
    this.hs_x2[0] = hsx2_0
    this.hs_y1[0] = hsy1_0
    this.hs_y2[0] = hsy2_0
    this.hp_x1[0] = hpx1_0
    this.hp_x2[0] = hpx2_0
    this.hp_y1[0] = hpy1_0
    this.hp_y2[0] = hpy2_0
    this.sumSquares[0] = sum0
    if (chCount === 2) {
      this.hs_x1[1] = hsx1_1
      this.hs_x2[1] = hsx2_1
      this.hs_y1[1] = hsy1_1
      this.hs_y2[1] = hsy2_1
      this.hp_x1[1] = hpx1_1
      this.hp_x2[1] = hpx2_1
      this.hp_y1[1] = hpy1_1
      this.hp_y2[1] = hpy2_1
      this.sumSquares[1] = sum1
    }
    this.ringIndex = ringIdx
    this.samplesSinceLastBlock = sinceBlock
    this.samplesSinceLastUpdate = sinceUpdate
    this.samplesAccumulated = accumulated
  }

  private emitBlock(blockLufs: number): void {
    const power = blockLufs > ABSOLUTE_THRESHOLD ? Math.pow(10, blockLufs / 10) : 0
    if (blockLufs > ABSOLUTE_THRESHOLD) {
      this.blockLoudnesses.push(blockLufs)
      this.blockPowers.push(power)
      if (this.blockLoudnesses.length > MAX_INTEGRATED_BLOCKS) {
        this.blockLoudnesses.shift()
        this.blockPowers.shift()
      }
    }
    this.shortTermBlocks.push(blockLufs)
    this.shortTermPowers.push(power)
    if (this.shortTermBlocks.length > this.shortTermBlockCount) {
      this.shortTermBlocks.shift()
      this.shortTermPowers.shift()
    }
    this.blockCount++
  }

  private getMomentary(): number {
    if (this.shortTermBlocks.length === 0) return -Infinity
    return this.shortTermBlocks[this.shortTermBlocks.length - 1] ?? -Infinity
  }

  private getShortTerm(): number {
    if (this.shortTermPowers.length === 0) return -Infinity
    let sumPower = 0
    let validCount = 0
    for (let i = 0; i < this.shortTermPowers.length; i++) {
      const p = this.shortTermPowers[i]!
      if (p > 0) {
        sumPower += p
        validCount++
      }
    }
    if (validCount === 0) return -Infinity
    return 10 * Math.log10(sumPower / validCount)
  }

  private getIntegrated(): number {
    const n = this.blockLoudnesses.length
    if (n === 0) return -Infinity
    let sumPower1 = 0
    for (let i = 0; i < n; i++) sumPower1 += this.blockPowers[i]!
    const rel = 10 * Math.log10(sumPower1 / n) + RELATIVE_THRESHOLD_OFFSET
    let sumPower2 = 0
    let count2 = 0
    for (let i = 0; i < n; i++) {
      if (this.blockLoudnesses[i]! > rel) {
        sumPower2 += this.blockPowers[i]!
        count2++
      }
    }
    if (count2 === 0) return -Infinity
    return 10 * Math.log10(sumPower2 / count2)
  }

  private getTruePeakDb(): number {
    if (!this.trackTruePeak) return -Infinity
    let maxDb = -Infinity
    for (const tp of this.tpTrackers) {
      const db = tp.getDbtp()
      if (db > maxDb) maxDb = db
    }
    return maxDb
  }

  private refreshSnapshot(): void {
    const momentary = this.getMomentary()
    const shortTerm = this.getShortTerm()
    const integrated = this.getIntegrated()
    if (this.lraTracker) this.lraTracker.push(shortTerm)
    this.lastSnapshot = {
      momentary,
      shortTerm,
      integrated,
      truePeakDb: this.getTruePeakDb(),
      lra: this.lraTracker ? this.lraTracker.getLra() : 0,
      blockCount: this.blockCount,
    }
  }

  /** Latest worklet-posted snapshot (~10 Hz, matching `worklet.port.postMessage`). */
  getPostedSnapshot(): WorkletSnapshot {
    return this.lastSnapshot
  }

  /** Instantaneous readings right now (for output-side fine measurement). */
  getInstantSnapshot(): WorkletSnapshot {
    return {
      momentary: this.getMomentary(),
      shortTerm: this.getShortTerm(),
      integrated: this.getIntegrated(),
      truePeakDb: this.getTruePeakDb(),
      lra: this.lraTracker ? this.lraTracker.getLra() : 0,
      blockCount: this.blockCount,
    }
  }

  reset(): void {
    this.hs_x1.fill(0)
    this.hs_x2.fill(0)
    this.hs_y1.fill(0)
    this.hs_y2.fill(0)
    this.hp_x1.fill(0)
    this.hp_x2.fill(0)
    this.hp_y1.fill(0)
    this.hp_y2.fill(0)
    for (let ch = 0; ch < this.channels; ch++) {
      this.ringSquares[ch]!.fill(0)
      this.sumSquares[ch] = 0
      if (this.trackTruePeak) this.tpTrackers[ch]!.reset()
    }
    this.ringIndex = 0
    this.samplesSinceLastBlock = 0
    this.samplesSinceLastUpdate = 0
    this.samplesAccumulated = 0
    this.blockLoudnesses = []
    this.blockPowers = []
    this.shortTermBlocks = []
    this.shortTermPowers = []
    this.blockCount = 0
    this.lraTracker?.reset()
    this.lastSnapshot = {
      momentary: -Infinity,
      shortTerm: -Infinity,
      integrated: -Infinity,
      truePeakDb: -Infinity,
      lra: 0,
      blockCount: 0,
    }
  }
}

// ---------------------------------------------------------------------------
// Smoother & Limiter models
// ---------------------------------------------------------------------------

export interface GainSmootherParams {
  /** Time constant (s) for gain *decreases* (attenuating loud content). Mirrors GAIN_ATTACK_TC. */
  attackTc: number
  /** Time constant (s) for gain *increases* (boosting quiet content). Mirrors GAIN_SMOOTH_TC. */
  releaseTc: number
  /** Decision-path slew rate cap (dB/s upward). Omit to disable slew limiting. */
  maxRiseDbPerSec?: number
}

export const DEFAULT_GAIN_SMOOTHER: GainSmootherParams = {
  attackTc: GAIN_ATTACK_TC,
  releaseTc: GAIN_SMOOTH_TC,
  maxRiseDbPerSec: GAIN_RISE_RATE_DB_PER_S,
}

export interface LimiterParams {
  thresholdDb: number
  ratio: number
  attackMs: number
  releaseMs: number
  kneeDb: number
}

export const DEFAULT_LIMITER: LimiterParams = {
  thresholdDb: DEFAULT_LIMITER_SETTINGS.thresholdDb,
  ratio: DEFAULT_LIMITER_SETTINGS.ratio,
  attackMs: DEFAULT_LIMITER_SETTINGS.attackMs,
  releaseMs: DEFAULT_LIMITER_SETTINGS.releaseMs,
  kneeDb: DEFAULT_LIMITER_SETTINGS.kneeDb,
}

export interface LimiterTickStats {
  outputPeakDb: number
  maxGainReductionDb: number
}

export function limiterSettingsToParams(s: LimiterSettings): LimiterParams {
  return {
    thresholdDb: s.thresholdDb,
    ratio: s.ratio,
    attackMs: s.attackMs,
    releaseMs: s.releaseMs,
    kneeDb: s.kneeDb,
  }
}

/**
 * Sample-level feed-forward compressor model mirroring Web Audio
 * `DynamicsCompressorNode`.
 */
export class LimiterModel {
  private threshold: number
  private ratio: number
  private kneeDb: number
  private attackCoef: number
  private releaseCoef: number
  private smoothedReduction = 0
  private readonly preDelaySamples: number
  private readonly delayRing: Float32Array
  private delayIdx = 0

  constructor(params: LimiterParams, sampleRate: number, channels: 1 | 2 = 2, lookaheadMs = 6) {
    this.threshold = params.thresholdDb
    this.ratio = params.ratio
    this.kneeDb = params.kneeDb
    const attackTau = params.attackMs / 1000
    const releaseTau = params.releaseMs / 1000
    this.attackCoef = attackTau > 0 ? 1 - Math.exp(-1 / (attackTau * sampleRate)) : 1
    this.releaseCoef = releaseTau > 0 ? 1 - Math.exp(-1 / (releaseTau * sampleRate)) : 1
    this.preDelaySamples = Math.max(0, Math.round((lookaheadMs / 1000) * sampleRate)) * channels
    this.delayRing = new Float32Array(Math.max(1, this.preDelaySamples))
  }

  private targetReduction(levelDb: number): number {
    const t = this.threshold
    const r = this.ratio
    const knee = this.kneeDb
    const halfKnee = knee / 2
    const upper = t + halfKnee

    if (levelDb <= t - halfKnee) return 0
    if (levelDb >= upper) return (levelDb - t) * (1 - 1 / r)
    const x = levelDb - t + halfKnee
    return ((x * x) / (2 * knee)) * (1 - 1 / r)
  }

  process(samples: Float32Array): LimiterTickStats {
    let peakOut = 0
    let maxReduction = 0
    const delayLen = this.preDelaySamples
    const ring = this.delayRing
    let dIdx = this.delayIdx

    for (let i = 0; i < samples.length; i++) {
      const x = samples[i]!
      const absX = Math.abs(x)

      let delayed: number
      if (delayLen > 0) {
        delayed = ring[dIdx]!
        ring[dIdx] = x
        dIdx++
        if (dIdx >= delayLen) dIdx = 0
      } else {
        delayed = x
      }

      if (absX < 1e-12) {
        this.smoothedReduction += (0 - this.smoothedReduction) * this.releaseCoef
      } else {
        const levelDb = 20 * Math.log10(absX)
        const target = this.targetReduction(levelDb)
        if (target > this.smoothedReduction) {
          this.smoothedReduction += (target - this.smoothedReduction) * this.attackCoef
        } else {
          this.smoothedReduction += (target - this.smoothedReduction) * this.releaseCoef
        }
      }

      if (this.smoothedReduction > maxReduction) maxReduction = this.smoothedReduction

      const outSample = delayed * Math.pow(10, -this.smoothedReduction / 20)
      samples[i] = outSample
      const absOut = Math.abs(outSample)
      if (absOut > peakOut) peakOut = absOut
    }
    this.delayIdx = dIdx

    return {
      outputPeakDb: peakOut > 1e-12 ? 20 * Math.log10(peakOut) : -Infinity,
      maxGainReductionDb: maxReduction,
    }
  }
}

// ---------------------------------------------------------------------------
// Decision engine pluggability (allows ablation between v2.3 & v2.4)
// ---------------------------------------------------------------------------

export interface SimTabSnapshot extends BalanceableTab {
  momentary: number
  integrated: number
  truePeakDb: number
  lra: number
}

export interface SimDecisionContext {
  nowMs: number
  targetLufs: number
  limiterCeilingDb: number
  responseSpeed: ResponseSpeed
  nightMode: boolean
  strengthPct: number
}

export interface SimDecisionEngine {
  decide(tabs: SimTabSnapshot[], ctx: SimDecisionContext): GainDecision[]
  resetTab?(tabId: number): void
}

// ---------------------------------------------------------------------------
// Simulator inputs / outputs
// ---------------------------------------------------------------------------

export interface SimTabInput {
  id: number
  signal: SimSignal | StereoSignal | MonoSignal
  maxGainDb?: number
  /** Timestamps (s) where the page switches clips via `loadstart` (resets worklet). */
  resetAtSec?: number[]
}

export interface SimTraceRow {
  tSec: number
  /** Actual smoothed gain applied at the end of this trace interval (dB). */
  appliedGainDb: number
  /** Decision setpoint after GainSlew (dB). */
  decidedGainDb: number
  /** Raw source short-term LUFS measured pre-gain (worklet). */
  measuredLufs: number
  /** Listener output short-term LUFS measured post-gain + post-limiter. */
  outputLufs: number
  /** Peak sample level after the limiter during this interval (dBFS). */
  limitedPeakDb: number
  /** Max limiter gain reduction during this interval (dB). */
  limiterReductionDb: number
  // Extended diagnostic fields
  sourceMomentary?: number
  sourceIntegrated?: number
  sourceTruePeakDb?: number
  sourceLra?: number
  outputMomentary?: number
  outputTruePeakDb?: number
  blockCount?: number
}

export interface RenderedAudio {
  samples: Float32Array
  sampleRate: number
  channels: 1 | 2
}

export interface SimTabResult {
  id: number
  trace: SimTraceRow[]
  finalGainDb: number
  rendered?: RenderedAudio
}

export interface SimOptions {
  targetLufs: number
  durationSec: number
  balanceParams?: BalanceParams
  gainSmoother?: GainSmootherParams
  limiter?: LimiterParams
  /** Optional limiter implementation ('compressor' mirrors legacy DynamicsCompressorNode; 'lookahead' uses v2.5 TruePeakLookaheadLimiter). */
  limiterMode?: 'compressor' | 'lookahead'
  /** Optional custom decision engine (defaults to v2.3 computeBalanceGains). */
  decisionEngine?: SimDecisionEngine
  /** Enable 25 Hz heartbeat during first 1s after attach/reset (matches production). */
  useBoostedWarmup?: boolean
  /** Response speed tier (affects SW throttle and smoothing scale). */
  responseSpeed?: ResponseSpeed
  /** Night Mode flag passed to decision engine. */
  nightMode?: boolean
  /** Normalisation strength percentage (10..100). */
  strengthPct?: number
  /** Capture full rendered listener audio buffer for perceptual scoring & HTML A/B. */
  captureAudio?: boolean
  /** Compute expensive streaming True-Peak / LRA trackers per sample (default: true when captureAudio or custom engine is set, else false for fast grid sweeps). */
  detailedMeters?: boolean
}

export type BalanceSimParams = BalanceParams & GainSmootherParams & LimiterParams

interface TabState {
  input: SimTabInput
  maxGainDb: number
  channels: 1 | 2
  sampleRate: number
  sourceMeter: WorkletMirrorMeter
  outputMeter: WorkletMirrorMeter
  limiter: LimiterModel
  lookaheadLimiter: TruePeakLookaheadLimiter | null
  slew: GainSlew
  cursor: number
  decidedGainDb: number
  targetLinearGain: number
  effectiveLinearGain: number
  lastBalanceMs: number
  lastReportMs: number
  attachedAtMs: number
  nextResetIdx: number
  resetAtSec: number[]
  intervalPeakDb: number
  intervalMaxReductionDb: number
  renderedChunks: Float32Array[]
  trace: SimTraceRow[]
}

/**
 * Run the closed-loop feedforward balance simulation over one or more tabs.
 */
export function runBalanceSim(tabs: SimTabInput[], opts: SimOptions): SimTabResult[] {
  const target = opts.targetLufs
  const balanceParams = opts.balanceParams ?? DEFAULT_BALANCE_PARAMS
  const smoother = opts.gainSmoother ?? DEFAULT_GAIN_SMOOTHER
  const limiterParams = opts.limiter ?? DEFAULT_LIMITER
  const responseSpeed: ResponseSpeed = opts.responseSpeed ?? 'normal'
  const responseScale = RESPONSE_TIERS[responseSpeed].scale
  const throttleMs = RESPONSE_TIERS[responseSpeed].throttleMs
  const useBoostedWarmup = opts.useBoostedWarmup ?? true
  const nightMode = opts.nightMode ?? false
  const strengthPct = opts.strengthPct ?? Math.round((balanceParams.strength ?? 1) * 100)
  const detailedMeters =
    opts.detailedMeters ?? Boolean(opts.captureAudio || opts.decisionEngine)

  const engine: SimDecisionEngine = opts.decisionEngine ?? {
    decide(snapTabs, ctx) {
      return computeBalanceGains(snapTabs, ctx.targetLufs, {
        ...balanceParams,
        strength: ctx.strengthPct / 100,
      })
    },
  }

  const states: TabState[] = tabs.map((t) => {
    const sr = t.signal.sampleRate || 48000
    const ch: 1 | 2 = 'channels' in t.signal && t.signal.channels === 1 ? 1 : 2
    const maxGainDb = t.maxGainDb ?? DEFAULT_MAX_GAIN_DB
    const riseRate =
      smoother.maxRiseDbPerSec !== undefined ? smoother.maxRiseDbPerSec / responseScale : Infinity
    return {
      input: t,
      maxGainDb,
      channels: ch,
      sampleRate: sr,
      sourceMeter: new WorkletMirrorMeter({
        sampleRate: sr,
        channels: ch,
        trackTruePeak: detailedMeters,
        trackLra: detailedMeters,
      }),
      outputMeter: new WorkletMirrorMeter({
        sampleRate: sr,
        channels: ch,
        trackTruePeak: detailedMeters,
        trackLra: false,
        autoSnapshot: false,
      }),
      limiter: new LimiterModel(limiterParams, sr, ch),
      lookaheadLimiter:
        opts.limiterMode === 'lookahead'
          ? new TruePeakLookaheadLimiter(sr, ch, {
              enabled: true,
              thresholdDb: limiterParams.thresholdDb,
              releaseMs: limiterParams.releaseMs,
            })
          : null,
      slew: new GainSlew({ maxRiseDbPerSec: riseRate }),
      cursor: 0,
      decidedGainDb: 0,
      targetLinearGain: 1,
      effectiveLinearGain: 1,
      lastBalanceMs: -Infinity,
      lastReportMs: -Infinity,
      attachedAtMs: 0,
      nextResetIdx: 0,
      resetAtSec: [...(t.resetAtSec ?? [])].sort((a, b) => a - b),
      intervalPeakDb: -Infinity,
      intervalMaxReductionDb: 0,
      renderedChunks: [],
      trace: [],
    }
  })

  // Step simulation in 10 ms sub-frames (480 samples @ 48k, 441 @ 44.1k),
  // executing 128-sample Web Audio quantums inside each sub-frame for exact
  // exponential GainNode smoothing and accurate 40 ms / 100 ms heartbeats.
  const STEP_SEC = 0.01
  const totalSteps = Math.round(opts.durationSec / STEP_SEC)
  const STEPS_PER_TRACE = Math.round(TRACE_INTERVAL_SEC / STEP_SEC) // 10

  for (let step = 0; step < totalSteps; step++) {
    const stepEndSec = (step + 1) * STEP_SEC
    const nowMs = stepEndSec * 1000

    // 1. Handle scheduled clip resets (`loadstart`), process raw source &
    //    render listener audio for this 10 ms sub-step.
    for (const s of states) {
      while (
        s.nextResetIdx < s.resetAtSec.length &&
        stepEndSec - 1e-9 >= s.resetAtSec[s.nextResetIdx]!
      ) {
        s.sourceMeter.reset()
        engine.resetTab?.(s.input.id)
        s.attachedAtMs = nowMs
        s.nextResetIdx++
      }

      const stepFrames = Math.max(1, Math.round(STEP_SEC * s.sampleRate))
      const rawChunk = sliceWrapFrames(s.input.signal.samples, s.cursor, stepFrames, s.channels)
      s.cursor = (s.cursor + stepFrames * s.channels) % Math.max(1, s.input.signal.samples.length)

      // Feedforward: worklet measures RAW pre-gain signal!
      s.sourceMeter.processInterleaved(rawChunk)

      // Playback: apply quantum-smoothed linear gain → limiter
      const played = new Float32Array(rawChunk.length)
      let framePos = 0
      while (framePos < stepFrames) {
        const qFrames = Math.min(QUANTUM_FRAMES, stepFrames - framePos)
        const dtSec = qFrames / s.sampleRate
        const tau =
          (s.targetLinearGain < s.effectiveLinearGain ? smoother.attackTc : smoother.releaseTc) *
          responseScale
        const factor = tau > 0 ? Math.exp(-dtSec / tau) : 0
        s.effectiveLinearGain =
          s.targetLinearGain + (s.effectiveLinearGain - s.targetLinearGain) * factor

        const startSample = framePos * s.channels
        const endSample = (framePos + qFrames) * s.channels
        for (let i = startSample; i < endSample; i++) {
          played[i] = (rawChunk[i] ?? 0) * s.effectiveLinearGain
        }
        framePos += qFrames
      }

      const ls = s.lookaheadLimiter
        ? s.lookaheadLimiter.processInterleaved(played, s.channels)
        : s.limiter.process(played)
      if (ls.outputPeakDb > s.intervalPeakDb) s.intervalPeakDb = ls.outputPeakDb
      if (ls.maxGainReductionDb > s.intervalMaxReductionDb) {
        s.intervalMaxReductionDb = ls.maxGainReductionDb
      }

      s.outputMeter.processInterleaved(played)
      if (opts.captureAudio) {
        s.renderedChunks.push(played)
      }
    }

    // 2. Heartbeat & SW decision pass (25 Hz during first 1s, 10 Hz steady;
    //    gated by SW throttleMs).
    const tabsNeedingBalance = states.filter((s) => {
      const sinceAttach = nowMs - s.attachedAtMs
      const reportPeriodMs =
        useBoostedWarmup && sinceAttach < BOOST_REPORT_MS
          ? 1000 / BOOST_REPORT_HZ
          : 1000 / LUFS_REPORT_HZ
      if (nowMs - s.lastReportMs + 1e-6 < reportPeriodMs) return false
      s.lastReportMs = nowMs
      return nowMs - s.lastBalanceMs + 1e-6 >= throttleMs
    })

    if (tabsNeedingBalance.length > 0) {
      const snapInputs: SimTabSnapshot[] = states.map((s) => {
        const snap = s.sourceMeter.getPostedSnapshot()
        return {
          tabId: s.input.id,
          isCapturing: true,
          shortTerm: snap.shortTerm,
          blockCount: snap.blockCount,
          maxGainDb: s.maxGainDb,
          momentary: snap.momentary,
          integrated: snap.integrated,
          truePeakDb: snap.truePeakDb,
          lra: snap.lra,
        }
      })

      const decisions = engine.decide(snapInputs, {
        nowMs,
        targetLufs: target,
        limiterCeilingDb: limiterParams.thresholdDb,
        responseSpeed,
        nightMode,
        strengthPct,
      })
      const decisionMap = new Map<number, number>()
      for (const d of decisions) decisionMap.set(d.tabId, d.gainDb)

      for (const s of states) {
        s.lastBalanceMs = nowMs
        const newDecided = decisionMap.get(s.input.id)
        if (newDecided !== undefined) {
          const slewed = Number.isFinite(smoother.maxRiseDbPerSec ?? Infinity)
            ? s.slew.next(newDecided, nowMs)
            : newDecided
          s.decidedGainDb = slewed
          s.targetLinearGain = dbToGain(slewed)
        }
      }
    }

    // 3. Emit 10 Hz trace snapshot (compatible with eval/metrics.ts).
    if ((step + 1) % STEPS_PER_TRACE === 0) {
      const tSec = Number(stepEndSec.toFixed(2))
      for (const s of states) {
        const srcSnap = s.sourceMeter.getInstantSnapshot()
        const outSnap = s.outputMeter.getInstantSnapshot()
        const outputLufs = outSnap.shortTerm
        const appliedGainDb =
          s.effectiveLinearGain > 1e-12 ? gainToDb(s.effectiveLinearGain) : -120

        s.trace.push({
          tSec,
          appliedGainDb,
          decidedGainDb: s.decidedGainDb,
          measuredLufs: srcSnap.shortTerm,
          outputLufs,
          limitedPeakDb: s.intervalPeakDb,
          limiterReductionDb: s.intervalMaxReductionDb,
          sourceMomentary: srcSnap.momentary,
          sourceIntegrated: srcSnap.integrated,
          sourceTruePeakDb: srcSnap.truePeakDb,
          sourceLra: srcSnap.lra,
          outputMomentary: outSnap.momentary,
          outputTruePeakDb: outSnap.truePeakDb,
          blockCount: srcSnap.blockCount,
        })
        s.intervalPeakDb = -Infinity
        s.intervalMaxReductionDb = 0
      }
    }
  }

  return states.map((s) => {
    const finalGainDb = s.effectiveLinearGain > 1e-12 ? gainToDb(s.effectiveLinearGain) : -120
    let rendered: RenderedAudio | undefined
    if (opts.captureAudio) {
      const totalLen = s.renderedChunks.reduce((acc, c) => acc + c.length, 0)
      const joined = new Float32Array(totalLen)
      let off = 0
      for (const c of s.renderedChunks) {
        joined.set(c, off)
        off += c.length
      }
      rendered = { samples: joined, sampleRate: s.sampleRate, channels: s.channels }
    }
    return {
      id: s.input.id,
      trace: s.trace,
      finalGainDb,
      ...(rendered ? { rendered } : {}),
    }
  })
}

function sliceWrapFrames(
  buffer: Float32Array,
  startSample: number,
  frameCount: number,
  channels: number,
): Float32Array {
  const sampleCount = frameCount * channels
  const out = new Float32Array(sampleCount)
  const n = buffer.length
  if (n === 0) return out
  for (let i = 0; i < sampleCount; i++) {
    out[i] = buffer[(startSample + i) % n] ?? 0
  }
  return out
}
