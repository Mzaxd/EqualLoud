/**
 * Perceptual Benchmark Gate & CLI Driver (M2/M3).
 *
 * - Under `pnpm test:eval`: verifies the production v2.4 adaptive controller
 *   passes all redlines across the 10-class corpus and stays strictly ahead of
 *   the saved `eval/baseline-v2.3.json` across key perceptual dimensions.
 * - Under `SAVE_BASELINE=1` (`pnpm bench:algo:save-baseline`): writes
 *   `eval/baseline-v2.3.json` from the v2.3 engine.
 * - Under `BENCH_REPORT=1` (`pnpm bench:algo`): prints the full 6-dim delta
 *   table and emits `eval/reports/report.html` with Top-3 WAV A/B players.
 */

import { describe, expect, it } from 'vitest'

import {
  createV23Engine,
  createV24Engine,
  generateDiagnosticReport,
  loadSavedBaseline,
  printComparisonTable,
  REPORT_HTML_PATH,
  runCorpusWithEngine,
  saveBaselineSummary,
} from './benchmark'
import { buildPerceptualCorpus } from './corpus'

describe('perceptual corpus gate', () => {
  it('evaluates v2.4 adaptive controller across 10 classes and beats v2.3 baseline', () => {
    const corpus = buildPerceptualCorpus()
    expect(corpus.length).toBeGreaterThanOrEqual(10)

    const run = runCorpusWithEngine('v2.4-adaptive', createV24Engine, corpus, true)
    expect(run.summary.perClip.length).toBeGreaterThanOrEqual(15)
    expect(run.summary.passedRedlines, 'v2.4 must pass all hard redlines').toBe(true)

    for (const m of run.summary.perClip) {
      expect(Number.isFinite(m.integratedLufs), `${m.clipId} integratedLufs finite`).toBe(true)
      expect(Number.isFinite(m.outputTruePeakDbtp), `${m.clipId} truePeak finite`).toBe(true)
      expect(Number.isFinite(m.gainChatterDbPerSec), `${m.clipId} chatter finite`).toBe(true)
    }

    const saved = loadSavedBaseline()
    if (saved) {
      expect(run.summary.aggregate.totalStartleExposureLuSec).toBeLessThan(
        saved.aggregate.totalStartleExposureLuSec * 0.6,
      )
      expect(run.summary.aggregate.meanWordOnsetOvershootLu).toBeLessThan(
        saved.aggregate.meanWordOnsetOvershootLu * 0.5,
      )
      expect(run.summary.aggregate.meanGainChatterDbPerSec).toBeLessThan(
        saved.aggregate.meanGainChatterDbPerSec * 0.6,
      )
      expect(run.summary.aggregate.meanCutAcquireSec).toBeLessThan(
        saved.aggregate.meanCutAcquireSec,
      )
    }

    if (process.env.SAVE_BASELINE) {
      const v23 = runCorpusWithEngine('v2.3-baseline', createV23Engine, corpus, true)
      saveBaselineSummary(v23.summary)
      console.log(`Saved v2.3 perceptual baseline to eval/baseline-v2.3.json`)
    }

    if (process.env.BENCH_REPORT) {
      const { baseline, candidate } = generateDiagnosticReport(
        createV23Engine,
        createV24Engine,
        'v2.3-baseline',
        'v2.4-adaptive',
      )
      printComparisonTable(saved ?? baseline, candidate)
      console.log(`Diagnostic HTML report written to: ${REPORT_HTML_PATH}`)
    }
  }, 60_000)
})
