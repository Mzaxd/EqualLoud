/**
 * 10-class Perceptual Audio Corpus for EqualLoud algorithm evaluation (M2).
 *
 * Unlike flat stationary pink noise, these deterministic seeded signals model
 * the acoustic properties that actually break naive loudness controllers:
 * speech pauses with room noise floor, wide-LRA cinema bursts, music fade-ins
 * with drum transients, un-reset mid-stream ad hard cuts, rapid Reels/TikTok
 * switches, ASMR transients, dual-speaker imbalance, and mono 44.1 kHz.
 *
 * Also supports loading optional real-world `.wav` recordings dropped into
 * `eval/audio-samples/` (gitignored) for manual A/B validation.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, extname, resolve } from 'node:path'

import { LufsCalculator } from '../src/audio/lufs'
import {
  concatStereo,
  dbToGain,
  interleave,
  mulberry32,
  pinkAmpDbFor,
  pinkNoise,
  pinkNoiseScenario,
  transientBurst,
  voiceBandNoise,
  type StereoSignal,
} from './signals'
import type { SimSignal } from './simulate'

export interface CutEvent {
  tSec: number
  kind: 'loud-cut' | 'quiet-cut' | 'clip-switch'
}

export interface CorpusAnnotations {
  speechWindows?: Array<[number, number]>
  pauseWindows?: Array<[number, number]>
  cutEvents?: CutEvent[]
  /** Expected minimum LRA retention ratio (out/in) in normal mode when dynamic. */
  expectedLraMinRatio?: number
}

export interface CorpusTab {
  id: number
  label: string
  signal: SimSignal
  resetAtSec?: number[]
  annotations?: CorpusAnnotations
}

export interface CorpusClip {
  id: string
  category: string
  description: string
  targetLufs: number
  durationSec: number
  mode?: 'normal' | 'night'
  tabs: CorpusTab[]
}

const SR48 = 48000
const SR44 = 44100

/**
 * Calibrate a signal buffer so its BS.1770 integrated loudness (measured over
 * active windows) hits `targetLufs` precisely. Keeps seeded shapes physically
 * exact rather than guessing amplitude offsets.
 */
function calibrateToLufs(
  samples: Float32Array,
  sampleRate: number,
  channels: 1 | 2,
  targetLufs: number,
): Float32Array {
  const calc = new LufsCalculator({ sampleRate, channels })
  calc.processInterleaved(samples)
  const measured = calc.getIntegratedLoudness()
  if (!Number.isFinite(measured)) return samples
  const gain = dbToGain(targetLufs - measured)
  const out = new Float32Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    out[i] = samples[i]! * gain
  }
  return out
}

/**
 * Generate modulated speech-like signal (300 Hz–3 kHz band-limited noise with
 * 4 Hz syllabic envelope modulation) calibrated to exact `lufs`.
 */
function modulatedSpeech(args: {
  sampleRate: number
  durationSec: number
  lufs: number
  seed: number
  channels: 1 | 2
}): Float32Array {
  const { sampleRate, durationSec, lufs, seed, channels } = args
  const base = voiceBandNoise({
    sampleRate,
    durationSec,
    amplitudeDb: -12,
    seed,
  })
  const frames = Math.floor(durationSec * sampleRate)
  const raw = new Float32Array(frames * channels)
  const rand = mulberry32(seed + 999)
  const phase1 = rand() * Math.PI * 2
  const phase2 = rand() * Math.PI * 2

  for (let f = 0; f < frames; f++) {
    const t = f / sampleRate
    // Syllabic envelope ~3.5–5 Hz between 0.35 and 1.0
    const env =
      0.65 + 0.25 * Math.sin(2 * Math.PI * 3.7 * t + phase1) + 0.1 * Math.sin(2 * Math.PI * 6.1 * t + phase2)
    if (channels === 1) {
      raw[f] = (base.samples[f * 2] ?? 0) * env
    } else {
      raw[f * 2] = (base.samples[f * 2] ?? 0) * env
      raw[f * 2 + 1] = (base.samples[f * 2 + 1] ?? 0) * env
    }
  }
  return calibrateToLufs(raw, sampleRate, channels, lufs)
}

/**
 * Generate soft-mastered broadband audio (commercials / explosions / compressed
 * streams) whose crest factor is realistic (~6 dB) so high LUFS (-6..-7) does
 * not require unphysical > 0 dBFS floating-point sample peaks.
 */
function softMasteredNoise(args: {
  sampleRate: number
  durationSec: number
  lufs: number
  seed: number
  drive?: number
}): Float32Array {
  const raw = pinkNoise({
    sampleRate: args.sampleRate,
    durationSec: args.durationSec,
    amplitudeDb: -6,
    seed: args.seed,
    channels: 2,
  })
  const drive = args.drive ?? 2.4
  for (let i = 0; i < raw.samples.length; i++) {
    raw.samples[i] = Math.tanh((raw.samples[i] ?? 0) * drive)
  }
  const cal = calibrateToLufs(raw.samples, args.sampleRate, 2, args.lufs)
  // Hard safety ceiling at -0.3 dBFS so raw source never ships pre-clipped > 0 dBFS
  const maxLin = dbToGain(-0.3)
  for (let i = 0; i < cal.length; i++) {
    const v = cal[i]!
    if (v > maxLin) cal[i] = maxLin
    else if (v < -maxLin) cal[i] = -maxLin
  }
  return cal
}
/** Generate calibrated room-tone noise floor segment at `lufs`. */
function roomTone(args: {
  sampleRate: number
  durationSec: number
  lufs: number
  seed: number
  channels: 1 | 2
}): Float32Array {
  if (args.channels === 1) {
    const m = pinkNoise({
      sampleRate: args.sampleRate,
      durationSec: args.durationSec,
      amplitudeDb: pinkAmpDbFor(args.lufs),
      seed: args.seed,
      channels: 1,
    })
    return calibrateToLufs(m.samples, args.sampleRate, 1, args.lufs)
  }
  const s = pinkNoise({
    sampleRate: args.sampleRate,
    durationSec: args.durationSec,
    amplitudeDb: pinkAmpDbFor(args.lufs),
    seed: args.seed,
    channels: 2,
  })
  return calibrateToLufs(s.samples, args.sampleRate, 2, args.lufs)
}

function concatRaw(parts: Float32Array[]): Float32Array {
  const total = parts.reduce((acc, p) => acc + p.length, 0)
  const out = new Float32Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

function buildPodcastWithPauses(sr: number, ch: 1 | 2, seedBase: number, speechLufs: number): {
  signal: SimSignal
  durationSec: number
  speechWindows: Array<[number, number]>
  pauseWindows: Array<[number, number]>
} {
  // Speech / pause / speech / pause / speech / pause / speech (total ~15.5 s)
  const plan: Array<{ kind: 'speech' | 'pause'; dur: number }> = [
    { kind: 'speech', dur: 2.6 },
    { kind: 'pause', dur: 1.6 },
    { kind: 'speech', dur: 2.5 },
    { kind: 'pause', dur: 1.8 },
    { kind: 'speech', dur: 2.5 },
    { kind: 'pause', dur: 1.7 },
    { kind: 'speech', dur: 2.8 },
  ]
  const parts: Float32Array[] = []
  const speechWindows: Array<[number, number]> = []
  const pauseWindows: Array<[number, number]> = []
  let t = 0
  plan.forEach((seg, idx) => {
    if (seg.kind === 'speech') {
      parts.push(
        modulatedSpeech({
          sampleRate: sr,
          durationSec: seg.dur,
          lufs: speechLufs,
          seed: seedBase + idx * 17,
          channels: ch,
        }),
      )
      speechWindows.push([t, Number((t + seg.dur).toFixed(2))])
    } else {
      parts.push(
        roomTone({
          sampleRate: sr,
          durationSec: seg.dur,
          lufs: speechLufs - 22, // -42 LUFS room floor for -20 LUFS speech
          seed: seedBase + idx * 31,
          channels: ch,
        }),
      )
      pauseWindows.push([t, Number((t + seg.dur).toFixed(2))])
    }
    t += seg.dur
  })
  return {
    signal: { samples: concatRaw(parts), sampleRate: sr, channels: ch },
    durationSec: Number(t.toFixed(2)),
    speechWindows,
    pauseWindows,
  }
}

/**
 * Build the 10-class deterministic perceptual corpus.
 */
export function buildPerceptualCorpus(targetLufs = -14): CorpusClip[] {
  // P1: Podcast with pauses and room noise floor
  const p1 = buildPodcastWithPauses(SR48, 2, 100, -20)

  // P2: Wide-dynamic cinema (quiet dialogue → explosion → quiet dialogue)
  const p2Quiet1 = modulatedSpeech({
    sampleRate: SR48,
    durationSec: 6,
    lufs: -30,
    seed: 201,
    channels: 2,
  })
  const p2Boom = softMasteredNoise({
    sampleRate: SR48,
    durationSec: 3,
    lufs: -6,
    seed: 202,
    drive: 2.8,
  })
  const p2Quiet2 = modulatedSpeech({
    sampleRate: SR48,
    durationSec: 7,
    lufs: -30,
    seed: 203,
    channels: 2,
  })

  // P3: Music fade-in intro → high-crest chorus with drum transients
  const p3IntroRaw = pinkNoise({
    sampleRate: SR48,
    durationSec: 3,
    amplitudeDb: pinkAmpDbFor(-26),
    seed: 301,
    channels: 2,
  })
  const p3IntroFrames = Math.floor(3 * SR48)
  for (let f = 0; f < p3IntroFrames; f++) {
    const ramp = 0.4 + 0.6 * (f / p3IntroFrames)
    p3IntroRaw.samples[f * 2] = (p3IntroRaw.samples[f * 2] ?? 0) * ramp
    p3IntroRaw.samples[f * 2 + 1] = (p3IntroRaw.samples[f * 2 + 1] ?? 0) * ramp
  }
  const p3Chorus = transientBurst({
    sampleRate: SR48,
    durationSec: 9,
    bedAmplitudeDb: pinkAmpDbFor(-11),
    transientDb: -2.5,
    intervalMs: 400,
    transientMs: 6,
    seed: 302,
  })
  const p3Signal = concatStereo(p3IntroRaw, p3Chorus)

  // P4: Mid-stream ad hard cut (no resetAtSec!)
  const p4Prog1 = modulatedSpeech({
    sampleRate: SR48,
    durationSec: 5,
    lufs: -22,
    seed: 401,
    channels: 2,
  })
  const p4Ad = softMasteredNoise({
    sampleRate: SR48,
    durationSec: 5,
    lufs: -7,
    seed: 402,
    drive: 2.5,
  })
  const p4Prog2 = modulatedSpeech({
    sampleRate: SR48,
    durationSec: 6,
    lufs: -22,
    seed: 403,
    channels: 2,
  })

  // P5: Reels/TikTok rapid switch with loadstart resets
  const p5Sig = pinkNoiseScenario(
    SR48,
    [
      { amplitudeDb: pinkAmpDbFor(-28), durationSec: 4 },
      { amplitudeDb: pinkAmpDbFor(-8), durationSec: 4 },
      { amplitudeDb: pinkAmpDbFor(-24), durationSec: 4 },
      { amplitudeDb: pinkAmpDbFor(-10), durationSec: 4 },
    ],
    500,
  )

  // P6: ASMR very quiet bed with sudden sharp clap transients
  const p6Sig = transientBurst({
    sampleRate: SR48,
    durationSec: 14,
    bedAmplitudeDb: pinkAmpDbFor(-34),
    transientDb: -6,
    intervalMs: 2000,
    transientMs: 10,
    seed: 600,
  })

  // P7: Heavily compressed loud stream (-6 LUFS, soft-clipped high density)
  const p7Cal: StereoSignal = {
    samples: softMasteredNoise({
      sampleRate: SR48,
      durationSec: 12,
      lufs: -6,
      seed: 700,
      drive: 2.8,
    }),
    sampleRate: SR48,
    channels: 2,
  }

  // P8: Dual-speaker call with imbalanced mics (-14 vs -26)
  const p8A1 = modulatedSpeech({ sampleRate: SR48, durationSec: 3.6, lufs: -14, seed: 801, channels: 2 })
  const p8G1 = roomTone({ sampleRate: SR48, durationSec: 0.4, lufs: -44, seed: 802, channels: 2 })
  const p8B1 = modulatedSpeech({ sampleRate: SR48, durationSec: 3.6, lufs: -26, seed: 803, channels: 2 })
  const p8G2 = roomTone({ sampleRate: SR48, durationSec: 0.4, lufs: -44, seed: 804, channels: 2 })
  const p8A2 = modulatedSpeech({ sampleRate: SR48, durationSec: 3.6, lufs: -14, seed: 805, channels: 2 })
  const p8G3 = roomTone({ sampleRate: SR48, durationSec: 0.4, lufs: -44, seed: 806, channels: 2 })
  const p8B2 = modulatedSpeech({ sampleRate: SR48, durationSec: 4.0, lufs: -26, seed: 807, channels: 2 })

  // P10: Mono 44.1 kHz podcast with pauses
  const p10 = buildPodcastWithPauses(SR44, 1, 1000, -21)

  // P11: Vlog / meme jump (loud intro -> quiet commentary -> sudden meme blast -> quiet)
  const p11Intro = softMasteredNoise({
    sampleRate: SR48,
    durationSec: 2.5,
    lufs: -9,
    seed: 1101,
    drive: 2.2,
  })
  const p11Talk1 = modulatedSpeech({
    sampleRate: SR48,
    durationSec: 5.0,
    lufs: -26,
    seed: 1102,
    channels: 2,
  })
  const p11Meme = softMasteredNoise({
    sampleRate: SR48,
    durationSec: 1.5,
    lufs: -5,
    seed: 1103,
    drive: 3.0,
  })
  const p11Talk2 = modulatedSpeech({
    sampleRate: SR48,
    durationSec: 5.0,
    lufs: -26,
    seed: 1104,
    channels: 2,
  })

  // P12: Wide-dynamic orchestral / soundtrack crescendo (exercises LRA preservation)
  const p12Base = pinkNoise({
    sampleRate: SR48,
    durationSec: 16,
    amplitudeDb: pinkAmpDbFor(-18),
    seed: 1201,
    channels: 2,
  })
  const p12Frames = 16 * SR48
  const p12Shaped = new Float32Array(p12Frames * 2)
  for (let f = 0; f < p12Frames; f++) {
    const sec = f / SR48
    let envDb = -11 // -29 LUFS soft strings
    if (sec >= 4 && sec < 10) {
      const p = (sec - 4) / 6
      envDb = -11 + 19 * p // smooth crescendo to -10 LUFS
    } else if (sec >= 10 && sec < 12) {
      envDb = 8 // climax
    } else if (sec >= 12) {
      const p = (sec - 12) / 4
      envDb = 8 - 17 * p // tail down to -27 LUFS
    }
    const g = dbToGain(envDb)
    p12Shaped[f * 2] = (p12Base.samples[f * 2] ?? 0) * g
    p12Shaped[f * 2 + 1] = (p12Base.samples[f * 2 + 1] ?? 0) * g
  }
  const p12Sig = { samples: p12Shaped, sampleRate: SR48, channels: 2 as const }

  const clips: CorpusClip[] = [
    {
      id: 'P1-podcast-pauses',
      category: 'Speech / Pauses',
      description: 'Podcast speech (-20 LUFS) with 1.6-1.8s room-tone pauses (-42 LUFS)',
      targetLufs,
      durationSec: p1.durationSec,
      tabs: [
        {
          id: 1,
          label: 'podcast-pauses',
          signal: p1.signal,
          annotations: {
            speechWindows: p1.speechWindows,
            pauseWindows: p1.pauseWindows,
          },
        },
      ],
    },
    {
      id: 'P2-cinema-wide-lra',
      category: 'Cinema / Wide LRA',
      description: 'Wide-dynamic movie: -30 LUFS dialogue -> -6 LUFS 3s explosion -> -30 LUFS',
      targetLufs,
      durationSec: 16,
      tabs: [
        {
          id: 1,
          label: 'cinema-wide-lra',
          signal: { samples: concatRaw([p2Quiet1, p2Boom, p2Quiet2]), sampleRate: SR48, channels: 2 },
          annotations: {
            speechWindows: [
              [0, 6],
              [9, 16],
            ],
            cutEvents: [{ tSec: 6, kind: 'loud-cut' }],
            expectedLraMinRatio: 0.55,
          },
        },
      ],
    },
    {
      id: 'P3-music-intro-chorus',
      category: 'Music / Transients',
      description: '3s soft fade-in (-28..-24 LUFS) into high-crest -10 LUFS chorus with drum hits',
      targetLufs,
      durationSec: 12,
      tabs: [
        {
          id: 1,
          label: 'music-chorus',
          signal: p3Signal,
          annotations: {
            cutEvents: [{ tSec: 3, kind: 'loud-cut' }],
            expectedLraMinRatio: 0.65,
          },
        },
      ],
    },
    {
      id: 'P4-midstream-ad-cut',
      category: 'Ad Hard-Cut',
      description: '-22 LUFS speech hard-cut (no loadstart reset) to -7 LUFS ad for 5s and back',
      targetLufs,
      durationSec: 16,
      tabs: [
        {
          id: 1,
          label: 'midstream-ad',
          signal: { samples: concatRaw([p4Prog1, p4Ad, p4Prog2]), sampleRate: SR48, channels: 2 },
          annotations: {
            speechWindows: [
              [0, 5],
              [10, 16],
            ],
            cutEvents: [
              { tSec: 5, kind: 'loud-cut' },
              { tSec: 10, kind: 'quiet-cut' },
            ],
          },
        },
      ],
    },
    {
      id: 'P5-reels-rapid-switch',
      category: 'Short Video Feed',
      description: '4 rapid clip switches (-28 -> -8 -> -24 -> -10 LUFS) with loadstart resets',
      targetLufs,
      durationSec: 16,
      tabs: [
        {
          id: 1,
          label: 'reels-feed',
          signal: p5Sig,
          resetAtSec: [4, 8, 12],
          annotations: {
            cutEvents: [
              { tSec: 4, kind: 'clip-switch' },
              { tSec: 8, kind: 'clip-switch' },
              { tSec: 12, kind: 'clip-switch' },
            ],
          },
        },
      ],
    },
    {
      id: 'P6-asmr-quiet-transients',
      category: 'Quiet + Transients',
      description: 'Very quiet -34 LUFS voice bed with sharp -6 dBFS clap transients every 2s',
      targetLufs,
      durationSec: 14,
      tabs: [
        {
          id: 1,
          label: 'asmr-transients',
          signal: p6Sig,
        },
      ],
    },
    {
      id: 'P7-loud-compressed-stream',
      category: 'Loud Stream',
      description: 'Relentless -6 LUFS compressed live stream (immediate attenuation test)',
      targetLufs,
      durationSec: 12,
      tabs: [
        {
          id: 1,
          label: 'loud-stream',
          signal: p7Cal,
        },
      ],
    },
    {
      id: 'P8-dual-speaker-call',
      category: 'Imbalanced Meeting',
      description: 'Speaker A (-14 LUFS) alternating every 4s with quiet Speaker B (-26 LUFS)',
      targetLufs,
      durationSec: 16,
      tabs: [
        {
          id: 1,
          label: 'dual-speaker',
          signal: {
            samples: concatRaw([p8A1, p8G1, p8B1, p8G2, p8A2, p8G3, p8B2]),
            sampleRate: SR48,
            channels: 2,
          },
          annotations: {
            speechWindows: [
              [0, 3.6],
              [4, 7.6],
              [8, 11.6],
              [12, 16],
            ],
            pauseWindows: [
              [3.6, 4],
              [7.6, 8],
              [11.6, 12],
            ],
            cutEvents: [
              { tSec: 4, kind: 'quiet-cut' },
              { tSec: 8, kind: 'loud-cut' },
              { tSec: 12, kind: 'quiet-cut' },
            ],
          },
        },
      ],
    },
    {
      id: 'P9-cross-tab-matrix',
      category: 'Multi-Tab Parity',
      description: '6 diverse tabs balanced simultaneously toward target',
      targetLufs,
      durationSec: 12,
      tabs: [
        { id: 1, label: 'music(-10)', signal: p3Chorus },
        { id: 2, label: 'podcast(-20)', signal: p1.signal, annotations: { speechWindows: p1.speechWindows } },
        { id: 3, label: 'ad(-7)', signal: { samples: p4Ad, sampleRate: SR48, channels: 2 } },
        {
          id: 4,
          label: 'cinema(-30)',
          signal: { samples: p2Quiet1, sampleRate: SR48, channels: 2 },
        },
        { id: 5, label: 'loud(-6)', signal: p7Cal },
        {
          id: 6,
          label: 'speech(-22)',
          signal: { samples: p4Prog1, sampleRate: SR48, channels: 2 },
        },
      ],
    },
    {
      id: 'P10-mono-44k-podcast',
      category: 'Mono 44.1 kHz',
      description: 'Single-channel 44.1 kHz podcast with speech pauses (-21 LUFS)',
      targetLufs,
      durationSec: p10.durationSec,
      tabs: [
        {
          id: 1,
          label: 'mono-44k',
          signal: p10.signal,
          annotations: {
            speechWindows: p10.speechWindows,
            pauseWindows: p10.pauseWindows,
          },
        },
      ],
    },
    {
      id: 'P11-vlog-meme-jump',
      category: 'Vlog / Meme Jump',
      description: 'Loud -9 LUFS intro -> -26 LUFS voice -> -5 LUFS meme scream -> -26 LUFS commentary',
      targetLufs,
      durationSec: 14,
      tabs: [
        {
          id: 1,
          label: 'vlog-meme',
          signal: {
            samples: concatRaw([p11Intro, p11Talk1, p11Meme, p11Talk2]),
            sampleRate: SR48,
            channels: 2,
          },
          annotations: {
            speechWindows: [
              [2.5, 7.5],
              [9.0, 14.0],
            ],
            cutEvents: [
              { tSec: 2.5, kind: 'quiet-cut' },
              { tSec: 7.5, kind: 'loud-cut' },
              { tSec: 9.0, kind: 'quiet-cut' },
            ],
          },
        },
      ],
    },
    {
      id: 'P12-orchestral-crescendo',
      category: 'Orchestral / Wide LRA',
      description: '-29 LUFS soft strings crescendo to -10 LUFS climax and back to -27 LUFS',
      targetLufs,
      durationSec: 16,
      tabs: [
        {
          id: 1,
          label: 'orchestral-crescendo',
          signal: p12Sig,
          annotations: {
            expectedLraMinRatio: 0.7,
          },
        },
      ],
    },
  ]

  // Include optional user-provided real WAV files from eval/audio-samples/
  const external = loadExternalWavCorpus(undefined, targetLufs)
  return [...clips, ...external]
}

/**
 * Parse uncompressed PCM (16/24/32-bit int or 32-bit float) WAV files from
 * `eval/audio-samples/` so real recordings can run through the exact same bench.
 */
export function loadExternalWavCorpus(
  dir = resolve(process.cwd(), 'eval', 'audio-samples'),
  targetLufs = -14,
): CorpusClip[] {
  if (!existsSync(dir)) return []
  const files = readdirSync(dir).filter((f) => extname(f).toLowerCase() === '.wav')
  const clips: CorpusClip[] = []
  for (const file of files) {
    try {
      const buf = readFileSync(resolve(dir, file))
      const parsed = decodeWavPcm(buf)
      if (!parsed) continue
      const durationSec = Math.min(30, parsed.samples.length / parsed.channels / parsed.sampleRate)
      const maxSamples = Math.floor(durationSec * parsed.sampleRate) * parsed.channels
      const trimmed =
        parsed.samples.length > maxSamples ? parsed.samples.subarray(0, maxSamples) : parsed.samples
      const stem = basename(file, extname(file))
      const sidecarPath = resolve(dir, `${stem}.json`)
      let sidecar: {
        category?: string
        description?: string
        targetLufs?: number
        speechWindows?: Array<[number, number]>
        pauseWindows?: Array<[number, number]>
        cutEvents?: CutEvent[]
        expectedLraMinRatio?: number
      } = {}
      if (existsSync(sidecarPath)) {
        try {
          sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8')) as typeof sidecar
        } catch {
          sidecar = {}
        }
      }
      const annotations: CorpusAnnotations | undefined =
        sidecar.speechWindows ||
        sidecar.pauseWindows ||
        sidecar.cutEvents ||
        sidecar.expectedLraMinRatio !== undefined
          ? {
              speechWindows: sidecar.speechWindows,
              pauseWindows: sidecar.pauseWindows,
              cutEvents: sidecar.cutEvents,
              expectedLraMinRatio: sidecar.expectedLraMinRatio,
            }
          : undefined
      clips.push({
        id: `EXT-${stem}`,
        category: sidecar.category ?? 'External WAV',
        description:
          sidecar.description ??
          `User recording ${file} (${parsed.channels}ch, ${parsed.sampleRate} Hz)`,
        targetLufs: typeof sidecar.targetLufs === 'number' ? sidecar.targetLufs : targetLufs,
        durationSec,
        tabs: [
          {
            id: 1,
            label: stem,
            signal: {
              samples: trimmed,
              sampleRate: parsed.sampleRate,
              channels: parsed.channels,
            },
            annotations,
          },
        ],
      })
    } catch {
      // Ignore malformed optional sample files
    }
  }
  return clips
}

function decodeWavPcm(buf: Buffer): {
  samples: Float32Array
  sampleRate: number
  channels: 1 | 2
} | null {
  if (buf.length < 44) return null
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return null
  }
  let offset = 12
  let audioFormat = 0
  let numChannels = 0
  let sampleRate = 48000
  let bitsPerSample = 16
  let dataStart = 0
  let dataSize = 0

  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    if (id === 'fmt ') {
      audioFormat = buf.readUInt16LE(offset + 8)
      numChannels = buf.readUInt16LE(offset + 10)
      sampleRate = buf.readUInt32LE(offset + 12)
      bitsPerSample = buf.readUInt16LE(offset + 22)
    } else if (id === 'data') {
      dataStart = offset + 8
      dataSize = Math.min(size, buf.length - dataStart)
      break
    }
    offset += 8 + size + (size % 2)
  }

  if (!dataStart || (audioFormat !== 1 && audioFormat !== 3) || numChannels < 1) return null
  const bytesPerSample = bitsPerSample / 8
  const totalFrames = Math.floor(dataSize / (numChannels * bytesPerSample))
  const outCh: 1 | 2 = numChannels === 1 ? 1 : 2
  const samples = new Float32Array(totalFrames * outCh)

  for (let f = 0; f < totalFrames; f++) {
    for (let c = 0; c < outCh; c++) {
      const pos = dataStart + (f * numChannels + c) * bytesPerSample
      let v = 0
      if (audioFormat === 3 && bitsPerSample === 32) {
        v = buf.readFloatLE(pos)
      } else if (bitsPerSample === 16) {
        v = buf.readInt16LE(pos) / 32768
      } else if (bitsPerSample === 24) {
        const b0 = buf[pos]!
        const b1 = buf[pos + 1]!
        const b2 = buf[pos + 2]!
        let raw = (b2 << 16) | (b1 << 8) | b0
        if (raw & 0x800000) raw |= ~0xffffff
        v = raw / 8388608
      } else if (bitsPerSample === 32) {
        v = buf.readInt32LE(pos) / 2147483648
      }
      samples[f * outCh + c] = v
    }
  }
  return { samples, sampleRate, channels: outCh }
}

/** Encode Mono/Stereo Float32 interleaved audio into a 16-bit PCM WAV Buffer (for HTML A/B player). */
export function encodeWav16(
  samples: Float32Array,
  sampleRate: number,
  channels: 1 | 2,
): Uint8Array {
  const bytesPerSample = 2
  const dataSize = samples.length * bytesPerSample
  const ab = new ArrayBuffer(44 + dataSize)
  const view = new DataView(ab)
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i))
  }
  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * channels * bytesPerSample, true)
  view.setUint16(32, channels * bytesPerSample, true)
  view.setUint16(34, 16, true)
  writeStr(36, 'data')
  view.setUint32(40, dataSize, true)
  let off = 44
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0))
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true)
    off += 2
  }
  return new Uint8Array(ab)
}

// Keep unused import check clean in TypeScript
export { interleave }
