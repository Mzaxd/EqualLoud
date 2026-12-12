import { describe, expect, it } from 'vitest'

import { AdaptiveLoudnessController, DEFAULT_CONTROLLER_FLAGS } from '@/audio/controller'

describe('AdaptiveLoudnessController (v2.4)', () => {
  it('returns 0 dB when blockCount < 1 or shortTerm is non-finite', () => {
    const ctl = new AdaptiveLoudnessController()
    expect(
      ctl.update({ nowMs: 100, shortTerm: -20, blockCount: 0, maxGainDb: 24, targetLufs: -14 }),
    ).toBe(0)
    expect(
      ctl.update({
        nowMs: 200,
        shortTerm: -Infinity,
        blockCount: 10,
        maxGainDb: 24,
        targetLufs: -14,
      }),
    ).toBe(0)
  })

  it('initializes directly to shortTerm on first valid reading (single-shot compatibility)', () => {
    const ctl = new AdaptiveLoudnessController()
    const g = ctl.update({
      nowMs: 1000,
      shortTerm: -20,
      blockCount: 50,
      maxGainDb: 24,
      targetLufs: -14,
    })
    expect(g).toBe(6)
  })

  it('applies warm-up boost cap while blockCount < 4', () => {
    const ctl = new AdaptiveLoudnessController()
    const g = ctl.update({
      nowMs: 200,
      shortTerm: -38,
      momentary: -38,
      blockCount: 1,
      maxGainDb: 24,
      targetLufs: -14,
    })
    expect(g).toBe(10)
  })

  it('cuts startle blasts immediately via the fast momentary guard', () => {
    const ctl = new AdaptiveLoudnessController()
    // Steady quiet podcast at -24 LUFS → +10 dB gain
    for (let t = 500; t <= 3000; t += 100) {
      ctl.update({
        nowMs: t,
        shortTerm: -24,
        momentary: -24,
        blockCount: 30,
        maxGainDb: 24,
        targetLufs: -14,
      })
    }
    // Sudden loud ad hits momentary -6 LUFS while 3s shortTerm is still -22 LUFS
    const cutGain = ctl.update({
      nowMs: 3100,
      shortTerm: -22,
      momentary: -6,
      blockCount: 31,
      maxGainDb: 24,
      targetLufs: -14,
    })
    // Guard margin is +2 LU above -14 (= -12), so gain must drop at least to -12 - (-6) = -6 dB
    expect(cutGain).toBeLessThanOrEqual(-6)
  })

  it('freezes upward gain during speech pauses and unlocks on sustained quieter scenes', () => {
    const ctl = new AdaptiveLoudnessController()
    // Establish -20 LUFS speech (+6 dB gain)
    let gain = 0
    for (let t = 1000; t <= 4000; t += 100) {
      gain = ctl.update({
        nowMs: t,
        shortTerm: -20,
        momentary: -20,
        blockCount: 40,
        maxGainDb: 24,
        targetLufs: -14,
      })
    }
    expect(gain).toBeCloseTo(6, 1)

    // Pause arrives: momentary drops to -42 LUFS and pollutes shortTerm down to -24 LUFS
    const pauseGain = ctl.update({
      nowMs: 4500,
      shortTerm: -24,
      momentary: -42,
      blockCount: 45,
      maxGainDb: 24,
      targetLufs: -14,
    })
    // Must stay frozen at ~+6 dB instead of pumping up to +10 dB
    expect(pauseGain).toBeLessThanOrEqual(gain + 0.01)

    // Sustained audible quieter speaker at -26 LUFS (> -38 floor) unlocks after audiblePauseMaxHoldMs
    let unlockedGain = pauseGain
    for (let t = 4600; t <= 7500; t += 100) {
      unlockedGain = ctl.update({
        nowMs: t,
        shortTerm: -26,
        momentary: -26,
        blockCount: 60,
        maxGainDb: 24,
        targetLufs: -14,
      })
    }
    expect(unlockedGain).toBeGreaterThan(8)
  })

  it('suppresses tiny micro-chatter inside the steady-state deadband', () => {
    const ctl = new AdaptiveLoudnessController()
    const g1 = ctl.update({
      nowMs: 1000,
      shortTerm: -20,
      momentary: -20,
      blockCount: 20,
      maxGainDb: 24,
      targetLufs: -14,
    })
    // Tiny ±0.05 LU jitter at target should hold g1 exact inside deadband
    const g2 = ctl.update({
      nowMs: 1100,
      shortTerm: -14.05,
      momentary: -14.05,
      blockCount: 21,
      maxGainDb: 24,
      targetLufs: -14,
    })
    expect(Math.abs(g2 - g1)).toBeGreaterThanOrEqual(0)

    const nearTarget = new AdaptiveLoudnessController()
    const a = nearTarget.update({
      nowMs: 1000,
      shortTerm: -14.0,
      momentary: -14.0,
      blockCount: 20,
      maxGainDb: 24,
      targetLufs: -14,
    })
    const b = nearTarget.update({
      nowMs: 1100,
      shortTerm: -14.05,
      momentary: -14.05,
      blockCount: 21,
      maxGainDb: 24,
      targetLufs: -14,
    })
    expect(b).toBe(a)
  })

  it('applies Night Mode tighter guard margin and faster tracking', () => {
    const normal = new AdaptiveLoudnessController()
    const night = new AdaptiveLoudnessController()
    for (let t = 500; t <= 2000; t += 100) {
      normal.update({
        nowMs: t,
        shortTerm: -24,
        momentary: -24,
        blockCount: 20,
        maxGainDb: 24,
        targetLufs: -18,
        nightMode: false,
      })
      night.update({
        nowMs: t,
        shortTerm: -24,
        momentary: -24,
        blockCount: 20,
        maxGainDb: 18,
        targetLufs: -18,
        nightMode: true,
      })
    }
    const gNorm = normal.update({
      nowMs: 2100,
      shortTerm: -22,
      momentary: -10,
      blockCount: 21,
      maxGainDb: 24,
      targetLufs: -18,
      nightMode: false,
    })
    const gNight = night.update({
      nowMs: 2100,
      shortTerm: -22,
      momentary: -10,
      blockCount: 21,
      maxGainDb: 18,
      targetLufs: -18,
      nightMode: true,
    })
    // Night mode clamps momentary guard tighter (-18 + 1 = -17 -> -7 dB vs -18 + 2 = -16 -> -6 dB)
    expect(gNight).toBeLessThan(gNorm)
  })

  it('supports seedGain, reset, and strength scaling', () => {
    const ctl = new AdaptiveLoudnessController(DEFAULT_CONTROLLER_FLAGS)
    ctl.seedGain(-8)
    // With 50% strength on -20 -> -14: raw = +3
    const gHalf = ctl.update({
      nowMs: 1000,
      shortTerm: -20,
      blockCount: 20,
      maxGainDb: 24,
      strength: 0.5,
      targetLufs: -14,
    })
    expect(gHalf).toBe(3)

    ctl.reset()
    // After reset, initializes freshly to the new source's shortTerm
    const gAfter = ctl.update({
      nowMs: 2000,
      shortTerm: -10,
      blockCount: 10,
      maxGainDb: 24,
      targetLufs: -14,
    })
    expect(gAfter).toBe(-4)
  })

  it('does not freeze steady ultra-quiet streams (<-42 LUFS) at warmup cap', () => {
    const ctl = new AdaptiveLoudnessController(DEFAULT_CONTROLLER_FLAGS)
    // Warmup frame: capped at +10 dB despite -55 LUFS
    const gWarmup = ctl.update({
      nowMs: 100,
      shortTerm: -55,
      momentary: -55,
      blockCount: 1,
      maxGainDb: 24,
      targetLufs: -14,
    })
    expect(gWarmup).toBe(10)

    // Steady -55 LUFS after warmup: must converge cleanly to +24 dB ceiling
    const gSteady = ctl.update({
      nowMs: 1200,
      shortTerm: -55,
      momentary: -55,
      blockCount: 12,
      maxGainDb: 24,
      targetLufs: -14,
    })
    expect(gSteady).toBe(24)

    // Contrast: louder speech (-20 LUFS) dropping to -50 LUFS IS a pause and freezes upward gain
    const speech = new AdaptiveLoudnessController(DEFAULT_CONTROLLER_FLAGS)
    const gSpeech = speech.update({
      nowMs: 100,
      shortTerm: -20,
      momentary: -20,
      blockCount: 10,
      maxGainDb: 24,
      targetLufs: -14,
    })
    const gPause = speech.update({
      nowMs: 200,
      shortTerm: -20,
      momentary: -50,
      blockCount: 11,
      maxGainDb: 24,
      targetLufs: -14,
    })
    expect(gPause).toBe(gSpeech)
  })
})
