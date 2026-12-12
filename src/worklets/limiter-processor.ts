/* Global AudioWorklet types (provided by browser at runtime) */
declare class AudioWorkletProcessor {
  readonly port: MessagePort
  constructor()
}
declare function registerProcessor(name: string, processorCtor: new () => unknown): void
declare const sampleRate: number

/**
 * EqualLoud Lookahead Brickwall Limiter AudioWorkletProcessor (v2.5).
 *
 * Self-contained AudioWorklet counterpart of `src/audio/lookahead-limiter.ts`
 * (worklets cannot import from the app bundle). Performs 5 ms 4× oversampled
 * BS.1770 true-peak lookahead limiting with dual-stage release and exact unity
 * pass-through below threshold.
 */

const LOOKAHEAD_MS = 5
const CEILING_SAFETY_DB = 0.15

class WorkletLookaheadKernel {
  readonly sampleRate: number
  readonly channels: number
  readonly lookaheadFrames: number

  private enabled = true
  private thresholdDb = -1
  private releaseMs = 150
  private ceilingLin = 1
  private relFastCoef = 0.99
  private slowAtkCoef = 0.001
  private relSlowCoef = 0.999

  private readonly audioDelayLen: number
  private readonly audioRing: Float32Array
  private audioWriteIdx = 0
  private readonly tpHist: Float64Array

  private gFast = 1
  private gSlow = 1

  private readonly dqIdx: Int32Array
  private readonly dqVal: Float64Array
  private dqHead = 0
  private dqTail = 0
  private frameIndex = 0

  private readonly boxRing: Float64Array
  private boxIdx = 0
  private boxSum = 0

  constructor(fs: number, channels: number) {
    this.sampleRate = Math.max(8000, fs)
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

    this.recomputeParams()
  }

  private recomputeParams(): void {
    const safeThresh = Number.isFinite(this.thresholdDb) ? this.thresholdDb : -1
    this.ceilingLin = Math.pow(10, (safeThresh - CEILING_SAFETY_DB) / 20)
    const fastSec = 0.025
    const slowSec = Math.max(0.03, (Number.isFinite(this.releaseMs) ? this.releaseMs : 150) / 1000)
    const slowAtkSec = 0.02
    this.relFastCoef = Math.exp(-1 / (fastSec * this.sampleRate))
    this.relSlowCoef = Math.exp(-1 / (slowSec * this.sampleRate))
    this.slowAtkCoef = 1 - Math.exp(-1 / (slowAtkSec * this.sampleRate))
  }

  setConfig(enabled?: boolean, thresholdDb?: number, releaseMs?: number): void {
    if (typeof enabled === 'boolean') this.enabled = enabled
    if (typeof thresholdDb === 'number' && Number.isFinite(thresholdDb)) {
      this.thresholdDb = Math.max(-24, Math.min(0, thresholdDb))
    }
    if (typeof releaseMs === 'number' && Number.isFinite(releaseMs)) {
      this.releaseMs = Math.max(10, Math.min(2000, releaseMs))
    }
    this.recomputeParams()
  }

  getConfig(): { enabled: boolean; thresholdDb: number; releaseMs: number } {
    return {
      enabled: this.enabled,
      thresholdDb: this.thresholdDb,
      releaseMs: this.releaseMs,
    }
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

    return Math.min(1, Math.max(0, this.boxSum / this.lookaheadFrames))
  }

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

class LookaheadLimiterProcessor extends AudioWorkletProcessor {
  private kernel: WorkletLookaheadKernel

  constructor() {
    super()
    const fs = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 48000
    this.kernel = new WorkletLookaheadKernel(fs, 2)
    this.port.onmessage = (ev: MessageEvent) => {
      const data = ev.data as {
        type?: string
        enabled?: boolean
        thresholdDb?: number
        releaseMs?: number
      }
      if (!data) return
      if (data.type === 'reset') {
        this.kernel.reset()
      } else if (data.type === 'config') {
        this.kernel.setConfig(data.enabled, data.thresholdDb, data.releaseMs)
      }
    }
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const input = inputs[0]
    const output = outputs[0]
    if (!output || output.length === 0) return true
    if (!input || input.length === 0) {
      for (let c = 0; c < output.length; c++) output[c]!.fill(0)
      return true
    }

    const activeCh = Math.min(input.length, output.length)
    if (activeCh !== this.kernel.channels) {
      const prevCfg = this.kernel.getConfig()
      const fs = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 48000
      this.kernel = new WorkletLookaheadKernel(fs, activeCh)
      this.kernel.setConfig(prevCfg.enabled, prevCfg.thresholdDb, prevCfg.releaseMs)
    }

    const frames = output[0]!.length
    this.kernel.processPlanar(input, output, frames)
    for (let c = activeCh; c < output.length; c++) {
      output[c]!.fill(0)
    }
    return true
  }
}

registerProcessor('lookahead-limiter', LookaheadLimiterProcessor)
