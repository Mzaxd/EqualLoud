import { describe, it, expect } from 'vitest'

import { computeBalanceGains, shouldThrottleBalance, type BalanceableTab } from '@/audio/balance'

function makeTab(overrides: Partial<BalanceableTab> = {}): BalanceableTab {
  return {
    tabId: 1,
    isCapturing: true,
    shortTerm: -14,
    blockCount: 50,
    maxGainDb: 12,
    ...overrides,
  }
}

describe('computeBalanceGains', () => {
  it('returns 0 dB when tab LUFS already matches target', () => {
    const tabs = [makeTab({ tabId: 1, shortTerm: -14 })]
    expect(computeBalanceGains(tabs, -14)).toEqual([{ tabId: 1, gainDb: 0 }])
  })

  it('boosts a quiet tab toward the target', () => {
    const tabs = [makeTab({ tabId: 1, shortTerm: -20, maxGainDb: 24 })]
    expect(computeBalanceGains(tabs, -14)).toEqual([{ tabId: 1, gainDb: 6 }])
  })

  it('attenuates a loud tab toward the target', () => {
    const tabs = [makeTab({ tabId: 1, shortTerm: -10 })]
    expect(computeBalanceGains(tabs, -14)).toEqual([{ tabId: 1, gainDb: -4 }])
  })

  it('holds unity gain for tabs without enough samples (no stale-gain freeze)', () => {
    // Previously these were skipped (returning []), which left whatever gain
    // the GainNode last held frozen in place — on jittery feed sites a tab
    // never reached MIN_BLOCKS and got stuck at its last (possibly loud) gain.
    // Now we drive it to 0 dB every pass so it self-corrects.
    const tabs = [makeTab({ tabId: 1, shortTerm: -20, blockCount: 0 })]
    expect(computeBalanceGains(tabs, -14)).toEqual([{ tabId: 1, gainDb: 0 }])
  })

  it('balances tabs once they reach the minimum sample count (≥1 block)', () => {
    const tabs = [makeTab({ tabId: 1, shortTerm: -20, maxGainDb: 24, blockCount: 1 })]
    expect(computeBalanceGains(tabs, -14)).toEqual([{ tabId: 1, gainDb: 6 }])
  })

  it('holds unity gain for tabs whose LUFS is -Infinity (not yet measured)', () => {
    // Same rationale as the too-few-samples case: don't inherit a stale gain.
    const tabs = [makeTab({ tabId: 1, shortTerm: -Infinity })]
    expect(computeBalanceGains(tabs, -14)).toEqual([{ tabId: 1, gainDb: 0 }])
  })

  it('skips tabs that are not capturing', () => {
    const tabs = [makeTab({ tabId: 1, isCapturing: false })]
    expect(computeBalanceGains(tabs, -14)).toEqual([])
  })

  it('clamps gain to the tab maxGainDb', () => {
    const tabs = [makeTab({ tabId: 1, shortTerm: -30, maxGainDb: 12 })]
    // raw = -14 - (-30) = +16, clamped down to maxGainDb 12
    expect(computeBalanceGains(tabs, -14)).toEqual([{ tabId: 1, gainDb: 12 }])
  })

  it('clamps gain to the minimum (-60 dB)', () => {
    const tabs = [makeTab({ tabId: 1, shortTerm: -10 })]
    // raw = -80 - (-10) = -70, clamped up to -60
    expect(computeBalanceGains(tabs, -80)).toEqual([{ tabId: 1, gainDb: -60 }])
  })
})

describe('shouldThrottleBalance', () => {
  it('returns true when called within the throttle window', () => {
    expect(shouldThrottleBalance(1000, 1050)).toBe(true)
  })

  it('returns false once the throttle window has elapsed', () => {
    expect(shouldThrottleBalance(1000, 1101)).toBe(false)
  })

  it('honours a tier-provided period (reaction speed)', () => {
    // fast tier = 50 ms: 60 ms after the last run is no longer throttled…
    expect(shouldThrottleBalance(1000, 1060, 50)).toBe(false)
    // …but 40 ms still is.
    expect(shouldThrottleBalance(1000, 1040, 50)).toBe(true)
  })
})

describe('computeBalanceGains warm-up boost cap', () => {
  it('caps positive gain while blockCount < trust threshold', () => {
    // 早窗口读数偏低：raw = -14 - (-38) = +24，暖机期压到 +10
    const tabs = [makeTab({ shortTerm: -38, blockCount: 1, maxGainDb: 24 })]
    expect(computeBalanceGains(tabs, -14)).toEqual([{ tabId: 1, gainDb: 10 }])
  })

  it('never caps above the tab ceiling', () => {
    const tabs = [makeTab({ shortTerm: -30, blockCount: 1, maxGainDb: 8 })]
    expect(computeBalanceGains(tabs, -14)).toEqual([{ tabId: 1, gainDb: 8 }])
  })

  it('lifts the cap once blockCount reaches the trust threshold', () => {
    const tabs = [makeTab({ shortTerm: -38, blockCount: 4, maxGainDb: 24 })]
    expect(computeBalanceGains(tabs, -14)).toEqual([{ tabId: 1, gainDb: 24 }])
  })

  it('does not affect negative gains', () => {
    const tabs = [makeTab({ shortTerm: -5, blockCount: 1 })]
    expect(computeBalanceGains(tabs, -14)).toEqual([{ tabId: 1, gainDb: -9 }])
  })

  it('stays bit-compatible with legacy behaviour when warm-up params are omitted', () => {
    // 显式传旧形状的 params → cap 关闭；raw = -14 - (-38) = +24，仅受 maxGainDb 钳制
    const tabs = [makeTab({ shortTerm: -38, blockCount: 1, maxGainDb: 24 })]
    expect(computeBalanceGains(tabs, -14, { minBlocks: 1, minGainDb: -60 })).toEqual([
      { tabId: 1, gainDb: 24 },
    ])
  })

  it('respects raw values below the cap untouched', () => {
    // raw = +6 < cap 10：正常通过（现有用例语义不变）
    const tabs = [makeTab({ shortTerm: -20, maxGainDb: 24, blockCount: 1 })]
    expect(computeBalanceGains(tabs, -14)).toEqual([{ tabId: 1, gainDb: 6 }])
  })
})

describe('computeBalanceGains strength (normalisation %)', () => {
  it('defaults to full correction when strength is omitted', () => {
    const tabs = [makeTab({ shortTerm: -20, maxGainDb: 24 })]
    expect(computeBalanceGains(tabs, -14)).toEqual([{ tabId: 1, gainDb: 6 }])
  })

  it('applies a fraction of the needed correction', () => {
    // raw = -14 - (-30) = +16 → 50% = +8
    const tabs = [makeTab({ shortTerm: -30, maxGainDb: 24 })]
    expect(computeBalanceGains(tabs, -14, { minBlocks: 1, minGainDb: -60, strength: 0.5 })).toEqual(
      [{ tabId: 1, gainDb: 8 }],
    )
  })

  it('softens attenuations symmetrically', () => {
    // raw = -14 - (-2) = -12 → 25% = -3
    const tabs = [makeTab({ shortTerm: -2 })]
    expect(
      computeBalanceGains(tabs, -14, { minBlocks: 1, minGainDb: -60, strength: 0.25 }),
    ).toEqual([{ tabId: 1, gainDb: -3 }])
  })

  it('applies strength BEFORE the caps so ceilings still bound the result', () => {
    // raw = +36 → 50% = +18 < ceiling 24 → 18 …
    const within = [makeTab({ shortTerm: -50, maxGainDb: 24 })]
    expect(
      computeBalanceGains(within, -14, { minBlocks: 1, minGainDb: -60, strength: 0.5 }),
    ).toEqual([{ tabId: 1, gainDb: 18 }])
    // …but a soft floor at maxGainDb 10 still wins over 18.
    const capped = [makeTab({ shortTerm: -50, maxGainDb: 10 })]
    expect(
      computeBalanceGains(capped, -14, { minBlocks: 1, minGainDb: -60, strength: 0.5 }),
    ).toEqual([{ tabId: 1, gainDb: 10 }])
  })

  it('keeps the warm-up cap protecting after strength softening', () => {
    // raw = +24 → 50% = +12, warm-up cap 10 during blockCount 1 → 10.
    const tabs = [makeTab({ shortTerm: -38, maxGainDb: 24, blockCount: 1 })]
    expect(
      computeBalanceGains(tabs, -14, {
        minBlocks: 1,
        minGainDb: -60,
        strength: 0.5,
        warmupBoostCapDb: 10,
        warmupFullTrustBlocks: 4,
      }),
    ).toEqual([{ tabId: 1, gainDb: 10 }])
  })
})
