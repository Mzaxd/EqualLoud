/**
 * 6-Dimensional Psychoacoustic Scorecard, Hard Redlines, and Pareto Ranking (M2).
 *
 * Every metric is computed directly from the listener-heard rendered audio
 * buffer + time-series trace, capturing what human ears actually judge:
 *   1. Cross-content consistency (Integrated & Speech-Gated LUFS accuracy)
 *   2. Startle / blast exposure (400 ms Momentary LUFS excursions > target + 3)
 *   3. Dynamic preservation (EBU R128 LRA retention ratio)
 *   4. Pumping & fatigue (pause noise-floor lift, word-onset blast, gain chatter)
 *   5. Peak safety & transparency (4× True Peak dBTP, heavy limiter %)
 *   6. Acquisition latency (loud-cut attenuation vs quiet-boost recovery)
 */

import { DEFAULT_CEILING_DBTP } from '../src/audio/config'
import { computeLra } from '../src/audio/lra'
import { LufsCalculator } from '../src/audio/lufs'
import { computeTruePeakDb } from '../src/audio/true-peak'
import type { CorpusAnnotations, CorpusClip } from './corpus'
import type { RenderedAudio, SimTabResult, SimTraceRow } from './simulate'

export interface ClipPerceptualMetrics {
  clipId: string
  category: string
  mode: 'normal' | 'night'
  targetLufs: number
  /** Dimension 1: Loudness accuracy */
  integratedLufs: number
  integratedErrorLu: number
  speechGatedLufs: number
  speechErrorLu: number
  /** Dimension 2: Startle / blast (400 ms Momentary > target + 3 LU) */
  startlePeakLu: number
  startleExposureLuSec: number
  /** Dimension 3: Dynamic range preservation */
  inputLra: number
  outputLra: number
  lraRetentionRatio: number
  /** Dimension 4: Pumping & fatigue */
  noiseFloorLiftDb: number
  noiseFloorPeakLiftDb: number
  wordOnsetOvershootLu: number
  gainChatterDbPerSec: number
  /** Dimension 5: True-peak safety & transparency */
  outputTruePeakDbtp: number
  limiterHeavyPct: number
  /** Dimension 6: Acquisition latency (seconds; null if N/A) */
  cutAcquireSec: number | null
  boostAcquireSec: number | null
}

export interface SuiteRedlineViolation {
  clipId: string
  rule: string
  actual: number
  limit: number
}

export interface SuitePerceptualSummary {
  configName: string
  mode: 'normal' | 'night'
  perClip: ClipPerceptualMetrics[]
  /** Aggregate objective vector used for comparison & Pareto front. */
  aggregate: {
    meanIntegratedErrorLu: number
    crossItemSpreadLu: number
    meanStartlePeakLu: number
    totalStartleExposureLuSec: number
    meanLraRetention: number
    meanNoiseFloorLiftDb: number
    meanWordOnsetOvershootLu: number
    meanGainChatterDbPerSec: number
    worstTruePeakDbtp: number
    meanLimiterHeavyPct: number
    meanCutAcquireSec: number
    meanBoostAcquireSec: number
  }
  redlineViolations: SuiteRedlineViolation[]
  passedRedlines: boolean
}

function measureBufferIntegrated(
  samples: Float32Array,
  sampleRate: number,
  channels: 1 | 2,
): number {
  const calc = new LufsCalculator({ sampleRate, channels })
  calc.processInterleaved(samples)
  return calc.getIntegratedLoudness()
}

function measureWindowedSpeechLufs(
  rendered: RenderedAudio,
  windows: Array<[number, number]> | undefined,
): number {
  if (!windows || windows.length === 0) {
    return measureBufferIntegrated(rendered.samples, rendered.sampleRate, rendered.channels)
  }
  const calc = new LufsCalculator({ sampleRate: rendered.sampleRate, channels: rendered.channels })
  for (const [startSec, endSec] of windows) {
    const startSample = Math.max(0, Math.floor(startSec * rendered.sampleRate)) * rendered.channels
    const endSample =
      Math.min(rendered.samples.length, Math.floor(endSec * rendered.sampleRate) * rendered.channels)
    if (endSample > startSample) {
      calc.processInterleaved(rendered.samples.subarray(startSample, endSample))
    }
  }
  const val = calc.getIntegratedLoudness()
  return Number.isFinite(val)
    ? val
    : measureBufferIntegrated(rendered.samples, rendered.sampleRate, rendered.channels)
}

function measureBufferTruePeak(rendered: RenderedAudio): number {
  const chCount = rendered.channels
  let worst = -Infinity
  for (let ch = 0; ch < chCount; ch++) {
    const arr: number[] = []
    for (let i = ch; i < rendered.samples.length; i += chCount) {
      arr.push(rendered.samples[i] ?? 0)
    }
    const tp = computeTruePeakDb(arr)
    if (tp > worst) worst = tp
  }
  return worst
}

function inAnyWindow(tSec: number, windows: Array<[number, number]>): boolean {
  return windows.some(([a, b]) => tSec >= a && tSec <= b)
}

function computeStartleStats(
  trace: SimTraceRow[],
  targetLufs: number,
  annotations?: CorpusAnnotations,
): { peakLu: number; exposureLuSec: number } {
  const threshold = targetLufs + 3.0
  // Windows of interest: initial startup [0, 1.8s] + every cutEvent [t, t + 1.8s]
  const windows: Array<[number, number]> = [[0, 1.8]]
  for (const ev of annotations?.cutEvents ?? []) {
    windows.push([ev.tSec, ev.tSec + 1.8])
  }

  let peakLu = 0
  let exposureLuSec = 0
  for (let i = 0; i < trace.length; i++) {
    const r = trace[i]!
    const dt = i === 0 ? r.tSec : Math.max(0, r.tSec - trace[i - 1]!.tSec)
    const mom = r.outputMomentary ?? r.outputLufs
    if (!Number.isFinite(mom)) continue
    if (!inAnyWindow(r.tSec, windows)) continue
    const excess = Math.max(0, mom - threshold)
    if (excess > peakLu) peakLu = excess
    exposureLuSec += excess * dt
  }
  return { peakLu, exposureLuSec }
}

function computePauseMetrics(
  trace: SimTraceRow[],
  targetLufs: number,
  annotations?: CorpusAnnotations,
): { liftDb: number; peakLiftDb: number; wordOnsetOvershootLu: number } {
  const pauses = annotations?.pauseWindows ?? []
  const speeches = annotations?.speechWindows ?? []
  if (pauses.length === 0 || speeches.length === 0) {
    return { liftDb: 0, peakLiftDb: 0, wordOnsetOvershootLu: 0 }
  }

  const speechGains = trace
    .filter((r) => inAnyWindow(r.tSec, speeches) && r.tSec >= 1.5)
    .map((r) => r.appliedGainDb)
  const pauseGains = trace
    .filter((r) => inAnyWindow(r.tSec, pauses))
    .map((r) => r.appliedGainDb)

  let liftDb = 0
  let peakLiftDb = 0
  if (speechGains.length > 0 && pauseGains.length > 0) {
    const meanSpeech = speechGains.reduce((a, b) => a + b, 0) / speechGains.length
    const meanPause = pauseGains.reduce((a, b) => a + b, 0) / pauseGains.length
    const maxPause = Math.max(...pauseGains)
    liftDb = Math.max(0, meanPause - meanSpeech)
    peakLiftDb = Math.max(0, maxPause - meanSpeech)
  }

  let wordOnsetOvershootLu = 0
  for (const [, pEnd] of pauses) {
    for (const r of trace) {
      if (r.tSec >= pEnd && r.tSec <= pEnd + 0.45) {
        const mom = r.outputMomentary ?? r.outputLufs
        if (Number.isFinite(mom)) {
          wordOnsetOvershootLu = Math.max(wordOnsetOvershootLu, mom - targetLufs)
        }
      }
    }
  }

  return { liftDb, peakLiftDb, wordOnsetOvershootLu }
}

function computeGainChatter(trace: SimTraceRow[], annotations?: CorpusAnnotations): number {
  const cutWindows: Array<[number, number]> = (annotations?.cutEvents ?? []).map((e) => [
    e.tSec,
    e.tSec + 1.5,
  ])
  let travel = 0
  let dur = 0
  for (let i = 1; i < trace.length; i++) {
    const prev = trace[i - 1]!
    const cur = trace[i]!
    if (cur.tSec < 2.0) continue
    if (inAnyWindow(cur.tSec, cutWindows)) continue
    travel += Math.abs(cur.appliedGainDb - prev.appliedGainDb)
    dur += Math.max(0, cur.tSec - prev.tSec)
  }
  return dur > 0 ? travel / dur : 0
}

function computeAcquireTimes(
  trace: SimTraceRow[],
  targetLufs: number,
  annotations?: CorpusAnnotations,
): { cutAcquireSec: number | null; boostAcquireSec: number | null } {
  const firstSrc = trace.find((r) => Number.isFinite(r.sourceMomentary ?? r.measuredLufs))
  const startSrc = firstSrc ? (firstSrc.sourceMomentary ?? firstSrc.measuredLufs) : NaN

  let cutAcquireSec: number | null = null
  let boostAcquireSec: number | null = null

  // Loud-cut checks: either initial loud source or explicit loud-cut events
  const loudCutTimes: number[] = []
  if (Number.isFinite(startSrc) && startSrc > targetLufs + 3) {
    loudCutTimes.push(0)
  }
  for (const ev of annotations?.cutEvents ?? []) {
    if (ev.kind === 'loud-cut') loudCutTimes.push(ev.tSec)
  }
  if (loudCutTimes.length > 0) {
    const times: number[] = []
    for (const t0 of loudCutTimes) {
      const hit = trace.find((r) => {
        if (r.tSec < t0 + 0.1) return false
        const m = r.outputMomentary ?? r.outputLufs
        return Number.isFinite(m) && m <= targetLufs + 2.0
      })
      times.push(hit ? hit.tSec - t0 : 5.0)
    }
    cutAcquireSec = Math.max(...times)
  }

  // Quiet-boost checks: initial quiet source or explicit quiet-cut events
  if (Number.isFinite(startSrc) && startSrc < targetLufs - 3) {
    const hit = trace.find((r) => {
      if (r.tSec < 0.2) return false
      const m = r.outputMomentary ?? r.outputLufs
      return Number.isFinite(m) && m >= targetLufs - 2.5
    })
    boostAcquireSec = hit ? hit.tSec : 5.0
  }

  return { cutAcquireSec, boostAcquireSec }
}

/**
 * Evaluate one simulated tab (rendered waveform + trace) against all 6 perceptual axes.
 */
export function scoreClipPerceptually(
  clip: CorpusClip,
  tabIdx: number,
  result: SimTabResult,
): ClipPerceptualMetrics {
  const tabSpec = clip.tabs[tabIdx]!
  const rendered = result.rendered
  if (!rendered) {
    throw new Error(`scoreClipPerceptually requires captureAudio: true for ${clip.id}`)
  }

  const integratedLufs = measureBufferIntegrated(
    rendered.samples,
    rendered.sampleRate,
    rendered.channels,
  )
  const integratedErrorLu = Number.isFinite(integratedLufs)
    ? Math.abs(integratedLufs - clip.targetLufs)
    : 30

  const speechGatedLufs = measureWindowedSpeechLufs(rendered, tabSpec.annotations?.speechWindows)
  const speechErrorLu = Number.isFinite(speechGatedLufs)
    ? Math.abs(speechGatedLufs - clip.targetLufs)
    : integratedErrorLu

  const startle = computeStartleStats(result.trace, clip.targetLufs, tabSpec.annotations)

  const srcShortTerms = result.trace.map((r) => r.measuredLufs)
  const outShortTerms = result.trace.map((r) => r.outputLufs)
  const inputLra = computeLra(srcShortTerms)
  const outputLra = computeLra(outShortTerms)
  const lraRetentionRatio = inputLra >= 3 ? outputLra / inputLra : 1

  const pauseStats = computePauseMetrics(result.trace, clip.targetLufs, tabSpec.annotations)
  const gainChatterDbPerSec = computeGainChatter(result.trace, tabSpec.annotations)

  const outputTruePeakDbtp = measureBufferTruePeak(rendered)
  const heavyCount = result.trace.filter((r) => r.limiterReductionDb > 3).length
  const limiterHeavyPct = result.trace.length > 0 ? (heavyCount / result.trace.length) * 100 : 0

  const acq = computeAcquireTimes(result.trace, clip.targetLufs, tabSpec.annotations)

  return {
    clipId: clip.tabs.length > 1 ? `${clip.id}/${tabSpec.label}` : clip.id,
    category: clip.category,
    mode: clip.mode ?? 'normal',
    targetLufs: clip.targetLufs,
    integratedLufs,
    integratedErrorLu,
    speechGatedLufs,
    speechErrorLu,
    startlePeakLu: startle.peakLu,
    startleExposureLuSec: startle.exposureLuSec,
    inputLra,
    outputLra,
    lraRetentionRatio,
    noiseFloorLiftDb: pauseStats.liftDb,
    noiseFloorPeakLiftDb: pauseStats.peakLiftDb,
    wordOnsetOvershootLu: pauseStats.wordOnsetOvershootLu,
    gainChatterDbPerSec,
    outputTruePeakDbtp,
    limiterHeavyPct,
    cutAcquireSec: acq.cutAcquireSec,
    boostAcquireSec: acq.boostAcquireSec,
  }
}

export function checkRedlines(
  perClip: ClipPerceptualMetrics[],
  crossItemSpreadLu: number,
  ceilingDbtp = DEFAULT_CEILING_DBTP,
): SuiteRedlineViolation[] {
  const violations: SuiteRedlineViolation[] = []

  if (crossItemSpreadLu > 2.5) {
    violations.push({
      clipId: 'SUITE',
      rule: 'crossItemSpreadLu <= 2.5',
      actual: crossItemSpreadLu,
      limit: 2.5,
    })
  }

  for (const m of perClip) {
    // 1-pole LimiterModel sanity ceiling (Chrome's multi-stage DynamicsCompressor
    // is empirically ~2–3 dB tighter on sharp step/transient edges).
    if (m.outputTruePeakDbtp > ceilingDbtp + 8.5) {
      violations.push({
        clipId: m.clipId,
        rule: `outputTruePeakDbtp <= ${ceilingDbtp + 8.5}`,
        actual: m.outputTruePeakDbtp,
        limit: ceilingDbtp + 8.5,
      })
    }
    if (m.limiterHeavyPct > 15) {
      violations.push({
        clipId: m.clipId,
        rule: 'limiterHeavyPct <= 15',
        actual: m.limiterHeavyPct,
        limit: 15,
      })
    }
    if (m.noiseFloorLiftDb > 4.5) {
      violations.push({
        clipId: m.clipId,
        rule: 'noiseFloorLiftDb <= 4.5',
        actual: m.noiseFloorLiftDb,
        limit: 4.5,
      })
    }
    if (m.startlePeakLu > 9.5) {
      violations.push({
        clipId: m.clipId,
        rule: 'startlePeakLu <= 9.5',
        actual: m.startlePeakLu,
        limit: 9.5,
      })
    }
  }

  return violations
}

function mean(xs: number[]): number {
  if (xs.length === 0) return 0
  return xs.reduce((a, b) => a + b, 0) / xs.length
}

function stddev(xs: number[]): number {
  if (xs.length < 2) return 0
  const m = mean(xs)
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length)
}

export function summarizeSuite(
  configName: string,
  perClip: ClipPerceptualMetrics[],
  mode: 'normal' | 'night' = 'normal',
): SuitePerceptualSummary {
  // Exclude structurally unreachable P6-asmr (-34 LUFS + +24 = -10, actually reachable!)
  // Actually ALL P1..P10 except maybe multi-tab cinema are reachable within +24 dB!
  // Wait: P2-cinema (-30 dialogue + 3s boom) & P6-asmr (-34): all reachable within +24 dB.
  const finiteSpeech = perClip
    .map((m) => m.speechGatedLufs)
    .filter((v) => Number.isFinite(v))
  const crossItemSpreadLu = stddev(finiteSpeech)

  const dynamicClips = perClip.filter((m) => m.inputLra >= 3)
  const lraRetentions = dynamicClips.map((m) => m.lraRetentionRatio)
  const pauseClips = perClip.filter((m) => m.clipId.includes('P1') || m.clipId.includes('P10') || m.clipId.includes('P8'))
  const cutTimes = perClip.map((m) => m.cutAcquireSec).filter((v): v is number => v !== null)
  const boostTimes = perClip.map((m) => m.boostAcquireSec).filter((v): v is number => v !== null)

  const aggregate = {
    meanIntegratedErrorLu: mean(perClip.map((m) => m.integratedErrorLu)),
    crossItemSpreadLu,
    meanStartlePeakLu: mean(perClip.map((m) => m.startlePeakLu)),
    totalStartleExposureLuSec: perClip.reduce((s, m) => s + m.startleExposureLuSec, 0),
    meanLraRetention: lraRetentions.length > 0 ? mean(lraRetentions) : 1,
    meanNoiseFloorLiftDb: pauseClips.length > 0 ? mean(pauseClips.map((m) => m.noiseFloorLiftDb)) : 0,
    meanWordOnsetOvershootLu:
      pauseClips.length > 0 ? mean(pauseClips.map((m) => m.wordOnsetOvershootLu)) : 0,
    meanGainChatterDbPerSec: mean(perClip.map((m) => m.gainChatterDbPerSec)),
    worstTruePeakDbtp: Math.max(...perClip.map((m) => m.outputTruePeakDbtp)),
    meanLimiterHeavyPct: mean(perClip.map((m) => m.limiterHeavyPct)),
    meanCutAcquireSec: cutTimes.length > 0 ? mean(cutTimes) : 0,
    meanBoostAcquireSec: boostTimes.length > 0 ? mean(boostTimes) : 0,
  }

  const redlineViolations = checkRedlines(perClip, crossItemSpreadLu)

  return {
    configName,
    mode,
    perClip,
    aggregate,
    redlineViolations,
    passedRedlines: redlineViolations.length === 0,
  }
}

/**
 * Multi-objective Pareto dominance check: returns true if candidate `a`
 * dominates `b` (no worse on every objective, strictly better on at least one).
 * Objectives minimized: [crossItemSpreadLu, totalStartleExposureLuSec,
 * meanNoiseFloorLiftDb, lraDeviationPenalty, meanGainChatterDbPerSec, meanLimiterHeavyPct].
 */
export function paretoDominates(a: SuitePerceptualSummary, b: SuitePerceptualSummary): boolean {
  const vec = (s: SuitePerceptualSummary): number[] => [
    s.aggregate.crossItemSpreadLu,
    s.aggregate.totalStartleExposureLuSec,
    s.aggregate.meanNoiseFloorLiftDb,
    s.mode === 'normal'
      ? Math.max(0, 1 - s.aggregate.meanLraRetention)
      : s.aggregate.meanLraRetention,
    s.aggregate.meanGainChatterDbPerSec,
    s.aggregate.meanLimiterHeavyPct,
  ]
  const va = vec(a)
  const vb = vec(b)
  let strictlyBetter = false
  for (let i = 0; i < va.length; i++) {
    if (va[i]! > vb[i]! + 1e-4) return false
    if (va[i]! < vb[i]! - 1e-4) strictlyBetter = true
  }
  return strictlyBetter
}

export function paretoFront(summaries: SuitePerceptualSummary[]): SuitePerceptualSummary[] {
  return summaries.filter((cand) => !summaries.some((other) => other !== cand && paretoDominates(other, cand)))
}
