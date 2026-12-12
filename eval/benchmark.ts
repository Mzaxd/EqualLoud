/**
 * Perceptual Benchmark Runner (M2).
 *
 * Evaluates any `SimDecisionEngine` over the 10-class Perceptual Audio Corpus,
 * scores all 6 psychoacoustic dimensions, prints a human-readable Delta table
 * against `eval/baseline-v2.3.json`, and generates `eval/reports/report.html`.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { computeBalanceGains, DEFAULT_BALANCE_PARAMS } from '../src/audio/balance'
import { DEFAULT_MIN_GAIN_DB } from '../src/audio/config'
import { AdaptiveLoudnessController, DEFAULT_CONTROLLER_FLAGS } from '../src/audio/controller'
import { buildPerceptualCorpus, type CorpusClip } from './corpus'
import {
  scoreClipPerceptually,
  summarizeSuite,
  type ClipPerceptualMetrics,
  type SuitePerceptualSummary,
} from './perceptual-metrics'
import { writeDiagnosticHtmlReport, type ClipRenderBundle } from './report-html'
import { runBalanceSim, type RenderedAudio, type SimDecisionEngine, type SimTabResult } from './simulate'

export const BASELINE_PATH = resolve(process.cwd(), 'eval', 'baseline-v2.3.json')
export const REPORT_HTML_PATH = resolve(process.cwd(), 'eval', 'reports', 'report.html')

export function createV23Engine(): SimDecisionEngine {
  return {
    decide(tabs, ctx) {
      return computeBalanceGains(tabs, ctx.targetLufs, {
        ...DEFAULT_BALANCE_PARAMS,
        strength: ctx.strengthPct / 100,
      })
    },
  }
}

export function createV24Engine(): SimDecisionEngine {
  const controllers = new Map<number, AdaptiveLoudnessController>()
  return {
    resetTab(tabId) {
      controllers.get(tabId)?.reset()
    },
    decide(tabs, ctx) {
      return tabs
        .filter((t) => t.isCapturing)
        .map((t) => {
          let ctl = controllers.get(t.tabId)
          if (!ctl) {
            ctl = new AdaptiveLoudnessController(DEFAULT_CONTROLLER_FLAGS)
            controllers.set(t.tabId, ctl)
          }
          const gainDb = ctl.update({
            nowMs: ctx.nowMs,
            shortTerm: t.shortTerm,
            blockCount: t.blockCount,
            momentary: t.momentary,
            integrated: t.integrated,
            truePeakDb: t.truePeakDb,
            lra: t.lra,
            maxGainDb: t.maxGainDb,
            minGainDb: DEFAULT_MIN_GAIN_DB,
            strength: ctx.strengthPct / 100,
            targetLufs: ctx.targetLufs,
            limiterCeilingDb: ctx.limiterCeilingDb,
            responseSpeed: ctx.responseSpeed,
            nightMode: ctx.nightMode,
          })
          return { tabId: t.tabId, gainDb }
        })
    },
  }
}

export interface BenchmarkRunOutput {
  summary: SuitePerceptualSummary
  rawResults: Map<string, { clip: CorpusClip; results: SimTabResult[] }>
}

export function runCorpusWithEngine(
  configName: string,
  engineFactory: () => SimDecisionEngine,
  corpus: CorpusClip[] = buildPerceptualCorpus(),
  captureAudio = true,
  limiterMode: 'compressor' | 'lookahead' = 'compressor',
): BenchmarkRunOutput {
  const perClip: ClipPerceptualMetrics[] = []
  const rawResults = new Map<string, { clip: CorpusClip; results: SimTabResult[] }>()

  for (const clip of corpus) {
    const engine = engineFactory()
    const results = runBalanceSim(
      clip.tabs.map((t) => ({
        id: t.id,
        signal: t.signal,
        ...(t.resetAtSec ? { resetAtSec: t.resetAtSec } : {}),
      })),
      {
        targetLufs: clip.targetLufs,
        durationSec: clip.durationSec,
        nightMode: clip.mode === 'night',
        decisionEngine: engine,
        limiterMode,
        captureAudio,
        detailedMeters: true,
      },
    )

    for (let i = 0; i < clip.tabs.length; i++) {
      perClip.push(scoreClipPerceptually(clip, i, results[i]!))
    }
    rawResults.set(clip.id, { clip, results })
  }

  return {
    summary: summarizeSuite(configName, perClip),
    rawResults,
  }
}

export function loadSavedBaseline(): SuitePerceptualSummary | null {
  if (!existsSync(BASELINE_PATH)) return null
  try {
    return JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as SuitePerceptualSummary
  } catch {
    return null
  }
}

export function saveBaselineSummary(summary: SuitePerceptualSummary): void {
  writeFileSync(BASELINE_PATH, JSON.stringify(summary, null, 2) + '\n', 'utf8')
}

export function printComparisonTable(
  baseline: SuitePerceptualSummary,
  candidate: SuitePerceptualSummary,
): void {
  const b = baseline.aggregate
  const c = candidate.aggregate
  const rows = [
    { metric: 'Cross-Item Spread (LU)', base: b.crossItemSpreadLu, cand: c.crossItemSpreadLu, lower: true },
    { metric: 'Mean Integrated Error (LU)', base: b.meanIntegratedErrorLu, cand: c.meanIntegratedErrorLu, lower: true },
    { metric: 'Total Startle Exposure (LU·s)', base: b.totalStartleExposureLuSec, cand: c.totalStartleExposureLuSec, lower: true },
    { metric: 'Mean Startle Peak (LU)', base: b.meanStartlePeakLu, cand: c.meanStartlePeakLu, lower: true },
    { metric: 'LRA Retention (ratio)', base: b.meanLraRetention, cand: c.meanLraRetention, lower: false },
    { metric: 'Pause Noise-Floor Lift (dB)', base: b.meanNoiseFloorLiftDb, cand: c.meanNoiseFloorLiftDb, lower: true },
    { metric: 'Word-Onset Overshoot (LU)', base: b.meanWordOnsetOvershootLu, cand: c.meanWordOnsetOvershootLu, lower: true },
    { metric: 'Gain Chatter (dB/s)', base: b.meanGainChatterDbPerSec, cand: c.meanGainChatterDbPerSec, lower: true },
    { metric: 'Worst True Peak (dBTP)', base: b.worstTruePeakDbtp, cand: c.worstTruePeakDbtp, lower: true },
    { metric: 'Heavy Limiter Time (%)', base: b.meanLimiterHeavyPct, cand: c.meanLimiterHeavyPct, lower: true },
    { metric: 'Loud-Cut Acquire (s)', base: b.meanCutAcquireSec, cand: c.meanCutAcquireSec, lower: true },
  ]

  console.log('\n' + '═'.repeat(88))
  console.log(`  PERCEPTUAL BENCHMARK: ${baseline.configName} vs ${candidate.configName}`)
  console.log('═'.repeat(88))
  console.table(
    rows.map((r) => {
      const d = r.cand - r.base
      const tag = Math.abs(d) < 0.01 ? '=' : (r.lower ? d < 0 : d > 0) ? '✓ BETTER' : '✗ WORSE'
      return {
        Metric: r.metric,
        Baseline: Number(r.base.toFixed(3)),
        Candidate: Number(r.cand.toFixed(3)),
        Delta: `${d >= 0 ? '+' : ''}${d.toFixed(3)}`,
        Verdict: tag,
      }
    }),
  )
  if (candidate.redlineViolations.length > 0) {
    console.log('  REDLINE VIOLATIONS:', candidate.redlineViolations)
  } else {
    console.log('  REDLINES: ALL CLEAR')
  }
}

export function generateDiagnosticReport(
  baselineFactory: () => SimDecisionEngine,
  candidateFactory: () => SimDecisionEngine,
  baselineName = 'v2.3-baseline',
  candidateName = 'candidate',
  baselineLimiter: 'compressor' | 'lookahead' = 'compressor',
  candidateLimiter: 'compressor' | 'lookahead' = 'lookahead',
): { baseline: SuitePerceptualSummary; candidate: SuitePerceptualSummary } {
  const corpus = buildPerceptualCorpus()
  const baseRun = runCorpusWithEngine(baselineName, baselineFactory, corpus, true, baselineLimiter)
  const candRun = runCorpusWithEngine(
    candidateName,
    candidateFactory,
    corpus,
    true,
    candidateLimiter,
  )

  const bundles: ClipRenderBundle[] = []
  for (const clip of corpus) {
    if (clip.tabs.length > 1) continue // keep single-tab primary clips in A/B player & SVG charts
    const baseEntry = baseRun.rawResults.get(clip.id)!
    const candEntry = candRun.rawResults.get(clip.id)!
    const baseMetrics = baseRun.summary.perClip.find((m) => m.clipId === clip.id)!
    const candMetrics = candRun.summary.perClip.find((m) => m.clipId === clip.id)!
    const sig = clip.tabs[0]!.signal
    const rawAudio: RenderedAudio = {
      samples: sig.samples,
      sampleRate: sig.sampleRate,
      channels: sig.channels ?? 2,
    }
    bundles.push({
      clip,
      rawSignal: rawAudio,
      baselineTrace: baseEntry.results[0]!.trace,
      candidateTrace: candEntry.results[0]!.trace,
      baselineRendered: baseEntry.results[0]!.rendered,
      candidateRendered: candEntry.results[0]!.rendered,
      baselineMetrics: baseMetrics,
      candidateMetrics: candMetrics,
    })
  }

  writeDiagnosticHtmlReport({
    outPath: REPORT_HTML_PATH,
    baseline: baseRun.summary,
    candidate: candRun.summary,
    bundles,
  })

  return { baseline: baseRun.summary, candidate: candRun.summary }
}
