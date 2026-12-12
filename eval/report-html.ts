/**
 * Self-contained offline HTML diagnostic report generator (M2).
 *
 * Outputs `eval/reports/report.html` containing:
 *   1. Executive Scorecard (Baseline vs Candidate + Delta + Redlines)
 *   2. Per-Clip 6-Dimensional Breakdown Table
 *   3. Top-3 Challenging Clips with Synchronized Original / Baseline / Candidate
 *      WAV A/B Audio Players (base64-encoded 16-bit PCM WAV, zero server needed)
 *   4. Per-Clip Inline SVG Time-Series Plots (Input/Output LUFS & Gain)
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { encodeWav16, type CorpusClip } from './corpus'
import type { ClipPerceptualMetrics, SuitePerceptualSummary } from './perceptual-metrics'
import type { RenderedAudio, SimTraceRow } from './simulate'

export interface ClipRenderBundle {
  clip: CorpusClip
  rawSignal: RenderedAudio
  baselineTrace: SimTraceRow[]
  candidateTrace: SimTraceRow[]
  baselineRendered?: RenderedAudio
  candidateRendered?: RenderedAudio
  baselineMetrics: ClipPerceptualMetrics
  candidateMetrics: ClipPerceptualMetrics
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function toWavDataUrl(audio: RenderedAudio): string {
  const wav = encodeWav16(audio.samples, audio.sampleRate, audio.channels)
  const b64 = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength).toString('base64')
  return `data:audio/wav;base64,${b64}`
}

function renderSvgChart(
  title: string,
  targetLufs: number,
  baseTrace: SimTraceRow[],
  candTrace: SimTraceRow[],
): string {
  const W = 740
  const H = 200
  const padL = 44
  const padR = 16
  const padT = 18
  const padB = 24
  const plotW = W - padL - padR
  const plotH = H - padT - padB
  const maxT = Math.max(
    1,
    candTrace[candTrace.length - 1]?.tSec ?? 10,
    baseTrace[baseTrace.length - 1]?.tSec ?? 10,
  )

  const yMin = -42
  const yMax = 26
  const xFor = (t: number) => padL + (t / maxT) * plotW
  const yFor = (v: number) => {
    const clamped = Math.max(yMin, Math.min(yMax, v))
    return padT + ((yMax - clamped) / (yMax - yMin)) * plotH
  }

  const buildPath = (rows: SimTraceRow[], pick: (r: SimTraceRow) => number | undefined): string => {
    const parts: string[] = []
    let penDown = false
    for (const r of rows) {
      const v = pick(r)
      if (v === undefined || !Number.isFinite(v)) {
        penDown = false
        continue
      }
      parts.push(`${penDown ? 'L' : 'M'}${xFor(r.tSec).toFixed(1)},${yFor(v).toFixed(1)}`)
      penDown = true
    }
    return parts.join(' ')
  }

  const srcPath = buildPath(candTrace, (r) => r.sourceMomentary ?? r.measuredLufs)
  const baseOutPath = buildPath(baseTrace, (r) => r.outputMomentary ?? r.outputLufs)
  const candOutPath = buildPath(candTrace, (r) => r.outputMomentary ?? r.outputLufs)
  const candGainPath = buildPath(candTrace, (r) => r.appliedGainDb)
  const targetY = yFor(targetLufs)
  const zeroY = yFor(0)

  return `
  <div class="chart-card">
    <div class="chart-title">${escapeHtml(title)}</div>
    <svg viewBox="0 0 ${W} ${H}" class="chart-svg">
      <rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="#14110f" stroke="#2c2621"/>
      <line x1="${padL}" y1="${zeroY.toFixed(1)}" x2="${W - padR}" y2="${zeroY.toFixed(1)}" stroke="#2e2924" stroke-dasharray="3,3"/>
      <line x1="${padL}" y1="${targetY.toFixed(1)}" x2="${W - padR}" y2="${targetY.toFixed(1)}" stroke="#e3a048" stroke-dasharray="4,3" stroke-width="1.2"/>
      <text x="6" y="${targetY.toFixed(1)}" fill="#e3a048" font-size="10" dominant-baseline="middle">${targetLufs}</text>
      <text x="6" y="${zeroY.toFixed(1)}" fill="#887f76" font-size="10" dominant-baseline="middle">0</text>
      <text x="6" y="${yFor(-36).toFixed(1)}" fill="#887f76" font-size="10" dominant-baseline="middle">-36</text>
      <text x="6" y="${yFor(20).toFixed(1)}" fill="#887f76" font-size="10" dominant-baseline="middle">+20</text>
      <path d="${srcPath}" fill="none" stroke="#66605a" stroke-width="1.2" opacity="0.8"/>
      <path d="${baseOutPath}" fill="none" stroke="#5b9bd5" stroke-width="1.5" opacity="0.85"/>
      <path d="${candOutPath}" fill="none" stroke="#68d391" stroke-width="1.8"/>
      <path d="${candGainPath}" fill="none" stroke="#f6ad55" stroke-width="1.2" stroke-dasharray="2,2"/>
    </svg>
    <div class="legend">
      <span><i style="background:#66605a"></i>Raw Input (M)</span>
      <span><i style="background:#5b9bd5"></i>Baseline Out (M)</span>
      <span><i style="background:#68d391"></i>Candidate Out (M)</span>
      <span><i style="background:#f6ad55"></i>Candidate Gain (dB)</span>
      <span><i style="background:#e3a048"></i>Target (${targetLufs} LUFS)</span>
    </div>
  </div>`
}

function fmtDelta(cand: number, base: number, lowerIsBetter: boolean, unit = ''): string {
  const d = cand - base
  const sign = d > 0 ? '+' : ''
  const cls =
    Math.abs(d) < 0.02
      ? 'neutral'
      : (lowerIsBetter ? d < 0 : d > 0)
        ? 'good'
        : 'bad'
  return `<span class="delta ${cls}">${sign}${d.toFixed(2)}${unit}</span>`
}

export function writeDiagnosticHtmlReport(args: {
  outPath: string
  baseline: SuitePerceptualSummary
  candidate: SuitePerceptualSummary
  bundles: ClipRenderBundle[]
}): void {
  const { outPath, baseline, candidate, bundles } = args
  mkdirSync(dirname(outPath), { recursive: true })

  const bAgg = baseline.aggregate
  const cAgg = candidate.aggregate

  const summaryRows = [
    {
      label: 'Cross-Item Spread (LU)',
      base: bAgg.crossItemSpreadLu,
      cand: cAgg.crossItemSpreadLu,
      lowerIsBetter: true,
    },
    {
      label: 'Mean Integrated Error (LU)',
      base: bAgg.meanIntegratedErrorLu,
      cand: cAgg.meanIntegratedErrorLu,
      lowerIsBetter: true,
    },
    {
      label: 'Total Startle Exposure (LU·s)',
      base: bAgg.totalStartleExposureLuSec,
      cand: cAgg.totalStartleExposureLuSec,
      lowerIsBetter: true,
    },
    {
      label: 'Mean Startle Peak (LU)',
      base: bAgg.meanStartlePeakLu,
      cand: cAgg.meanStartlePeakLu,
      lowerIsBetter: true,
    },
    {
      label: 'Dynamic LRA Retention (ratio)',
      base: bAgg.meanLraRetention,
      cand: cAgg.meanLraRetention,
      lowerIsBetter: false,
    },
    {
      label: 'Pause Noise-Floor Lift (dB)',
      base: bAgg.meanNoiseFloorLiftDb,
      cand: cAgg.meanNoiseFloorLiftDb,
      lowerIsBetter: true,
    },
    {
      label: 'Word-Onset Overshoot (LU)',
      base: bAgg.meanWordOnsetOvershootLu,
      cand: cAgg.meanWordOnsetOvershootLu,
      lowerIsBetter: true,
    },
    {
      label: 'Gain Chatter (dB/s)',
      base: bAgg.meanGainChatterDbPerSec,
      cand: cAgg.meanGainChatterDbPerSec,
      lowerIsBetter: true,
    },
    {
      label: 'Worst True Peak (dBTP)',
      base: bAgg.worstTruePeakDbtp,
      cand: cAgg.worstTruePeakDbtp,
      lowerIsBetter: true,
    },
    {
      label: 'Heavy Limiter Time (%)',
      base: bAgg.meanLimiterHeavyPct,
      cand: cAgg.meanLimiterHeavyPct,
      lowerIsBetter: true,
    },
    {
      label: 'Loud-Cut Acquire Time (s)',
      base: bAgg.meanCutAcquireSec,
      cand: cAgg.meanCutAcquireSec,
      lowerIsBetter: true,
    },
  ]

  // Select top-3 hardest clips for A/B audio listening (sorted by difficulty: startle + noise lift + error)
  const rankedHard = [...bundles]
    .sort((a, b) => {
      const score = (m: ClipPerceptualMetrics) =>
        m.startleExposureLuSec + m.noiseFloorLiftDb * 2 + m.speechErrorLu + m.limiterHeavyPct * 0.2
      return score(b.baselineMetrics) - score(a.baselineMetrics)
    })
    .slice(0, 3)

  const abHtml = rankedHard
    .map((b) => {
      const rawUrl = toWavDataUrl(b.rawSignal)
      const baseUrl = b.baselineRendered ? toWavDataUrl(b.baselineRendered) : ''
      const candUrl = b.candidateRendered ? toWavDataUrl(b.candidateRendered) : ''
      return `
      <div class="ab-card">
        <h3>${escapeHtml(b.clip.id)} — ${escapeHtml(b.clip.description)}</h3>
        <div class="ab-grid">
          <div>
            <div class="ab-lbl">Original Source</div>
            <audio controls src="${rawUrl}"></audio>
          </div>
          ${
            baseUrl
              ? `<div>
            <div class="ab-lbl">Baseline (${escapeHtml(baseline.configName)}) · Startle ${b.baselineMetrics.startleExposureLuSec.toFixed(2)} LU·s · NoiseLift ${b.baselineMetrics.noiseFloorLiftDb.toFixed(2)} dB</div>
            <audio controls src="${baseUrl}"></audio>
          </div>`
              : ''
          }
          ${
            candUrl
              ? `<div>
            <div class="ab-lbl">Candidate (${escapeHtml(candidate.configName)}) · Startle ${b.candidateMetrics.startleExposureLuSec.toFixed(2)} LU·s · NoiseLift ${b.candidateMetrics.noiseFloorLiftDb.toFixed(2)} dB</div>
            <audio controls src="${candUrl}"></audio>
          </div>`
              : ''
          }
        </div>
      </div>`
    })
    .join('\n')

  const clipRowsHtml = bundles
    .map((b) => {
      const bm = b.baselineMetrics
      const cm = b.candidateMetrics
      return `<tr>
        <td><b>${escapeHtml(cm.clipId)}</b><br><span class="muted">${escapeHtml(cm.category)}</span></td>
        <td>${cm.speechGatedLufs.toFixed(2)} <span class="muted">(${bm.speechGatedLufs.toFixed(2)})</span></td>
        <td>${cm.startlePeakLu.toFixed(2)} ${fmtDelta(cm.startlePeakLu, bm.startlePeakLu, true)}</td>
        <td>${cm.startleExposureLuSec.toFixed(2)} ${fmtDelta(cm.startleExposureLuSec, bm.startleExposureLuSec, true)}</td>
        <td>${(cm.lraRetentionRatio * 100).toFixed(0)}% ${fmtDelta(cm.lraRetentionRatio * 100, bm.lraRetentionRatio * 100, false, '%')}</td>
        <td>${cm.noiseFloorLiftDb.toFixed(2)} ${fmtDelta(cm.noiseFloorLiftDb, bm.noiseFloorLiftDb, true)}</td>
        <td>${cm.gainChatterDbPerSec.toFixed(2)} ${fmtDelta(cm.gainChatterDbPerSec, bm.gainChatterDbPerSec, true)}</td>
        <td>${cm.outputTruePeakDbtp.toFixed(2)}</td>
        <td>${cm.limiterHeavyPct.toFixed(1)}%</td>
      </tr>`
    })
    .join('\n')

  const chartsHtml = bundles
    .map((b) =>
      renderSvgChart(
        `${b.clip.id} (${b.clip.category})`,
        b.clip.targetLufs,
        b.baselineTrace,
        b.candidateTrace,
      ),
    )
    .join('\n')

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>EqualLoud Perceptual Algorithm Report — ${escapeHtml(candidate.configName)}</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; background: #191512; color: #f2ece4; margin: 0; padding: 28px; line-height: 1.45; }
  h1, h2, h3 { font-weight: 600; color: #f2ece4; margin-top: 0; }
  h1 b { color: #e3a048; }
  .sub { color: #a79c91; margin-bottom: 24px; font-size: 13px; }
  .badge { display: inline-block; padding: 3px 8px; font-size: 12px; font-weight: 600; border-radius: 3px; }
  .badge.pass { background: #22543d; color: #9ae6b4; }
  .badge.fail { background: #742a2a; color: #feb2b2; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 28px; background: #211c18; border: 1px solid #352e28; font-size: 13px; }
  th, td { padding: 10px 12px; border-bottom: 1px solid #352e28; text-align: left; }
  th { color: #e3a048; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; background: #1d1815; }
  .muted { color: #968b80; font-size: 11.5px; }
  .delta { font-family: ui-monospace, monospace; font-size: 11.5px; margin-left: 6px; }
  .delta.good { color: #68d391; }
  .delta.bad { color: #fc8181; }
  .delta.neutral { color: #968b80; }
  .ab-card, .chart-card { background: #211c18; border: 1px solid #352e28; padding: 16px; margin-bottom: 16px; }
  .ab-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; }
  .ab-lbl { font-size: 12px; color: #c7bdb1; margin-bottom: 6px; }
  audio { width: 100%; height: 34px; }
  .chart-title { font-size: 13px; font-weight: 600; margin-bottom: 8px; color: #e8dfd5; }
  .chart-svg { width: 100%; height: auto; display: block; }
  .legend { display: flex; flex-wrap: wrap; gap: 14px; font-size: 11.5px; color: #b7ada2; margin-top: 6px; }
  .legend i { display: inline-block; width: 12px; height: 3px; vertical-align: middle; margin-right: 5px; }
</style>
</head>
<body>
  <h1>Equal<b>Loud</b> Perceptual Benchmark Report</h1>
  <div class="sub">
    Baseline: <b>${escapeHtml(baseline.configName)}</b> vs Candidate: <b>${escapeHtml(candidate.configName)}</b>
    · Redlines: <span class="badge ${candidate.passedRedlines ? 'pass' : 'fail'}">${candidate.passedRedlines ? 'ALL CLEAR' : `${candidate.redlineViolations.length} VIOLATIONS`}</span>
  </div>

  <h2>1. Executive 6-Dimensional Scorecard</h2>
  <table>
    <thead>
      <tr><th>Dimension / Metric</th><th>Baseline (${escapeHtml(baseline.configName)})</th><th>Candidate (${escapeHtml(candidate.configName)})</th><th>Delta</th></tr>
    </thead>
    <tbody>
      ${summaryRows
        .map(
          (r) => `<tr>
          <td>${escapeHtml(r.label)}</td>
          <td>${r.base.toFixed(3)}</td>
          <td><b>${r.cand.toFixed(3)}</b></td>
          <td>${fmtDelta(r.cand, r.base, r.lowerIsBetter)}</td>
        </tr>`,
        )
        .join('\n')}
    </tbody>
  </table>

  <h2>2. Top-3 Hardest Clips — A/B Listening</h2>
  ${abHtml}

  <h2>3. Per-Clip Breakdown (Candidate vs Baseline)</h2>
  <table>
    <thead>
      <tr>
        <th>Clip</th><th>Speech LUFS</th><th>Startle Peak</th><th>Startle LU·s</th>
        <th>LRA Ret</th><th>Noise Lift dB</th><th>Chatter dB/s</th><th>True Peak</th><th>Lim &gt;3dB</th>
      </tr>
    </thead>
    <tbody>${clipRowsHtml}</tbody>
  </table>

  <h2>4. Time-Series Traces</h2>
  ${chartsHtml}
</body>
</html>`

  writeFileSync(outPath, html, 'utf8')
}
