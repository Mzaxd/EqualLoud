/**
 * Evidence-Driven Ablation Study (M3).
 *
 * Tests each v2.4 mechanism independently and cumulatively against the
 * unmodified v2.3 baseline on the 10-class Perceptual Audio Corpus:
 *   0. v2.3-baseline        (legacy computeBalanceGains)
 *   1. +A dualTimescale     (slow program leveler + fast momentary guard)
 *   2. +A+B noiseFloorGate  (+ pause freeze)
 *   3. +A+B+C truePeak      (+ true-peak headroom cap)
 *   4. +A+B+C+D deadband    (+ steady-state hysteresis)
 *   5. +A+B+C+D+E full-v2.4 (+ mid-stream hard-cut detector)
 */

import { describe, expect, it } from 'vitest'

import {
  AdaptiveLoudnessController,
  type ControllerFlags,
  type ControllerTuning,
} from '../src/audio/controller'
import { DEFAULT_MIN_GAIN_DB } from '../src/audio/config'
import { createV23Engine, runCorpusWithEngine } from './benchmark'
import { buildPerceptualCorpus } from './corpus'
import { paretoFront, type SuitePerceptualSummary } from './perceptual-metrics'
import type { SimDecisionEngine } from './simulate'

export function createControllerEngine(
  flags: Partial<ControllerFlags>,
  tuning: Partial<ControllerTuning> = {},
): SimDecisionEngine {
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
            ctl = new AdaptiveLoudnessController(flags, tuning)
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

describe('v2.4 adaptive controller ablation study', () => {
  it('runs 6-stage ablation across 10-class corpus and verifies Pareto improvements', async () => {
    const corpus = buildPerceptualCorpus()
    const stages: Array<{
      name: string
      factory: () => SimDecisionEngine
      limiterMode?: 'compressor' | 'lookahead'
    }> = [
      { name: '0.v2.3-baseline', factory: createV23Engine },
      {
        name: '1.+A(dualTimescale)',
        factory: () =>
          createControllerEngine({
            dualTimescale: true,
            noiseFloorGate: false,
            truePeakHeadroom: false,
            deadband: false,
            hardCutDetector: false,
          }),
      },
      {
        name: '2.+AB(noiseGate)',
        factory: () =>
          createControllerEngine({
            dualTimescale: true,
            noiseFloorGate: true,
            truePeakHeadroom: false,
            deadband: false,
            hardCutDetector: false,
          }),
      },
      {
        name: '3.+ABD(noLRA)',
        factory: () =>
          createControllerEngine({
            dualTimescale: true,
            noiseFloorGate: true,
            truePeakHeadroom: false,
            deadband: true,
            hardCutDetector: false,
            lraAdaptive: false,
          }),
      },
      {
        name: '4.+ABDF(lraAdapt)',
        factory: () =>
          createControllerEngine({
            dualTimescale: true,
            noiseFloorGate: true,
            truePeakHeadroom: false,
            deadband: true,
            hardCutDetector: false,
            lraAdaptive: true,
          }),
      },
      {
        name: '5.+ABDFC(truePeak)',
        factory: () =>
          createControllerEngine({
            dualTimescale: true,
            noiseFloorGate: true,
            truePeakHeadroom: true,
            deadband: true,
            hardCutDetector: false,
            lraAdaptive: true,
          }),
      },
      {
        name: '6.+ALL(all-on)',
        factory: () =>
          createControllerEngine({
            dualTimescale: true,
            noiseFloorGate: true,
            truePeakHeadroom: true,
            deadband: true,
            hardCutDetector: true,
            lraAdaptive: true,
          }),
      },
      {
        name: '7.+ABDF+Lookahead(v2.5)',
        limiterMode: 'lookahead',
        factory: () =>
          createControllerEngine({
            dualTimescale: true,
            noiseFloorGate: true,
            truePeakHeadroom: false,
            deadband: true,
            hardCutDetector: false,
            lraAdaptive: true,
          }),
      },
    ]

    const summaries: SuitePerceptualSummary[] = []
    for (const s of stages) {
      summaries.push(
        runCorpusWithEngine(s.name, s.factory, corpus, true, s.limiterMode ?? 'compressor').summary,
      )
      // Yield between stages so Vitest worker RPC heartbeats stay responsive.
      await new Promise((r) => setTimeout(r, 0))
    }

    console.log('\n' + '═'.repeat(110))
    console.log('  ABLATION MATRIX (6 stages × 10-class corpus)')
    console.log('═'.repeat(110))
    console.table(
      summaries.map((s) => ({
        Stage: s.configName,
        SpreadLU: Number(s.aggregate.crossItemSpreadLu.toFixed(3)),
        IntErrLU: Number(s.aggregate.meanIntegratedErrorLu.toFixed(3)),
        StartleLUs: Number(s.aggregate.totalStartleExposureLuSec.toFixed(2)),
        StartlePk: Number(s.aggregate.meanStartlePeakLu.toFixed(2)),
        LRARet: Number(s.aggregate.meanLraRetention.toFixed(3)),
        WordBlast: Number(s.aggregate.meanWordOnsetOvershootLu.toFixed(2)),
        Chatter: Number(s.aggregate.meanGainChatterDbPerSec.toFixed(3)),
        WorstTP: Number(s.aggregate.worstTruePeakDbtp.toFixed(2)),
        LimHeavyPct: Number(s.aggregate.meanLimiterHeavyPct.toFixed(2)),
        CutAcqS: Number(s.aggregate.meanCutAcquireSec.toFixed(2)),
        Redlines: s.passedRedlines ? 'PASS' : `FAIL(${s.redlineViolations.length})`,
      })),
    )

    const front = paretoFront(summaries)
    console.log(
      '  Pareto front stages:',
      front.map((f) => f.configName),
    )

    const base = summaries[0]!
    const prevAbd = summaries.find((s) => s.configName === '3.+ABD(noLRA)')!
    const lraStage = summaries.find((s) => s.configName === '4.+ABDF(lraAdapt)')!
    const winner = summaries.find((s) => s.configName === '7.+ABDF+Lookahead(v2.5)')!
    expect(prevAbd).toBeDefined()
    expect(lraStage).toBeDefined()
    expect(winner).toBeDefined()

    if (!winner.passedRedlines) {
      console.log('  Winner redlines:', winner.redlineViolations)
    }

    // Core improvements required over v2.3, LRA stage >= no-LRA, and lookahead TP <= -0.5 dBTP:
    expect(winner.passedRedlines, 'winner v2.5 must pass all hard redlines').toBe(true)
    expect(lraStage.aggregate.meanLraRetention).toBeGreaterThanOrEqual(
      prevAbd.aggregate.meanLraRetention,
    )
    expect(winner.aggregate.worstTruePeakDbtp).toBeLessThanOrEqual(-0.5)
    expect(winner.aggregate.meanIntegratedErrorLu).toBeLessThanOrEqual(
      base.aggregate.meanIntegratedErrorLu * 0.7,
    )
    expect(winner.aggregate.totalStartleExposureLuSec).toBeLessThan(
      base.aggregate.totalStartleExposureLuSec * 0.65,
    )
    expect(winner.aggregate.meanWordOnsetOvershootLu).toBeLessThan(
      base.aggregate.meanWordOnsetOvershootLu * 0.5,
    )
    expect(winner.aggregate.meanGainChatterDbPerSec).toBeLessThan(
      base.aggregate.meanGainChatterDbPerSec * 0.6,
    )
  }, 120_000)
})
