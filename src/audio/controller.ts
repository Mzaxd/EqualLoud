/**
 * Adaptive Loudness Controller (v2.4).
 *
 * Pure, stateful per-tab decision engine that consumes the full measurement
 * stream already emitted by `lufs-processor.ts` (`momentary`, `shortTerm`,
 * `integrated`, `truePeakDb`, `lra`, `blockCount`) and outputs a target gain
 * (dB). Zero Chrome/DOM dependencies so the exact same implementation runs in:
 *   - `src/background.ts` (production SW coordinator)
 *   - `eval/simulate.ts` & `eval/ablation.spec.ts` (offline evaluation)
 *   - `src/__tests__/controller.spec.ts` (unit tests)
 *
 * Mechanisms (each individually toggleable via {@link ControllerFlags}):
 *   A. `dualTimescale`    — Slow program leveler (preserves LRA, resists
 *                           short dips) + fast 400 ms momentary guard (cuts
 *                           startup/ad blasts immediately).
 *   B. `noiseFloorGate`   — Freezes program estimate & upward gain during
 *                           speech pauses / room noise floor so silence never
 *                           pumps background noise or blasts the next word.
 *   C. `truePeakHeadroom` — Caps positive boost using reported 4× True Peak vs
 *                           limiter ceiling so high-crest transients don't clip
 *                           or squash into the compressor.
 *   D. `deadband`         — Steady-state hysteresis around target to eliminate
 *                           audible micro-chatter.
 *   E. `hardCutDetector`  — Detects abrupt mid-stream program changes (ad cuts
 *                           without `loadstart`) and rapidly re-locks.
 */

import {
  MIN_BLOCKS_FOR_RELIABLE_LUFS,
  WARMUP_BOOST_CAP_DB,
  WARMUP_FULL_TRUST_BLOCKS,
} from './balance'
import { DEFAULT_MAX_GAIN_DB, DEFAULT_MIN_GAIN_DB, type ResponseSpeed } from './config'

export interface ControllerFlags {
  dualTimescale: boolean
  noiseFloorGate: boolean
  truePeakHeadroom: boolean
  deadband: boolean
  hardCutDetector: boolean
  lraAdaptive: boolean
}

export const DEFAULT_CONTROLLER_FLAGS: ControllerFlags = {
  dualTimescale: true,
  noiseFloorGate: true,
  truePeakHeadroom: false,
  deadband: true,
  hardCutDetector: false,
  lraAdaptive: true,
}

export const ALL_CONTROLLER_FLAGS: ControllerFlags = {
  dualTimescale: true,
  noiseFloorGate: true,
  truePeakHeadroom: true,
  deadband: true,
  hardCutDetector: true,
  lraAdaptive: true,
}

export interface ControllerTuning {
  /** Slow upward adaptation time constant (s) in Normal mode. */
  tauUpSec: number
  /** Slow downward adaptation time constant (s) in Normal mode. */
  tauDownSec: number
  /** Fast initial acquisition window after attach/reset (ms). */
  acquireWindowMs: number
  /** Fast acquisition time constant (s). */
  tauAcquireSec: number
  /** Momentary guard margin above target (LU) in Normal mode. */
  guardMarginLu: number
  /** Relative drop below programLufs (LU) that triggers pause freeze. */
  noiseGateDropLu: number
  /** Absolute floor below which signal is treated as noise/pause regardless of programLufs. */
  pauseAbsFloorLufs: number
  /** Max time (ms) a quieter-but-audible (> pauseAbsFloor) level stays frozen before unlocking. */
  audiblePauseMaxHoldMs: number
  /** Faster unlock hold (ms) when releasing loud-ad attenuation onto quieter audible speech. */
  postLoudUnlockHoldMs: number
  /** True-peak headroom slack above limiter ceiling before capping boost (dB). */
  headroomSlackDb: number
  /** Steady-state deadband half-width (LU). */
  deadbandLu: number
  /** Minimum gain step (dB) to emit inside deadband (suppresses micro-chatter). */
  minGainStepDb: number
  /** Momentary-vs-program divergence threshold for hard-cut detection (LU). */
  cutJumpLu: number
  /** Sustained duration (ms) for loud-cut re-lock. */
  loudCutHoldMs: number
  /** Sustained duration (ms) for quiet-cut re-lock (only above pauseAbsFloorLufs). */
  quietCutHoldMs: number
  /** LRA (LU) below which material is treated as compressed (no relaxation). */
  lraLowLu: number
  /** LRA (LU) at/above which material gets full dynamic preservation relaxation. */
  lraHighLu: number
  /** Max additional guard headroom (LU) granted to wide-LRA content in Normal mode. */
  lraMaxMarginBoostLu: number
  /** Slow tracking time-constant multiplier at full wide LRA. */
  lraTauScale: number
}

export const DEFAULT_CONTROLLER_TUNING: ControllerTuning = {
  tauUpSec: 5.5,
  tauDownSec: 1.1,
  acquireWindowMs: 1400,
  tauAcquireSec: 0.45,
  guardMarginLu: 2.0,
  noiseGateDropLu: 10.5,
  pauseAbsFloorLufs: -42,
  audiblePauseMaxHoldMs: 1600,
  postLoudUnlockHoldMs: 400,
  headroomSlackDb: 3.5,
  deadbandLu: 0.8,
  minGainStepDb: 0.15,
  cutJumpLu: 10.0,
  loudCutHoldMs: 600,
  quietCutHoldMs: 1600,
  lraLowLu: 9.0,
  lraHighLu: 18.0,
  lraMaxMarginBoostLu: 0.6,
  lraTauScale: 1.6,
}

export interface ControllerReading {
  nowMs: number
  shortTerm: number
  blockCount: number
  momentary?: number
  integrated?: number
  truePeakDb?: number
  lra?: number
  maxGainDb: number
  minGainDb?: number
  /** Normalisation strength 0..1 (defaults to 1). */
  strength?: number
  targetLufs: number
  limiterCeilingDb?: number
  responseSpeed?: ResponseSpeed
  nightMode?: boolean
  /** Hold the established programme level during sustained quiet live breaks. */
  protectLivePauses?: boolean
}

// Require both a relative drop and a quiet absolute level. A loud ad ending
// and ordinary speech resuming must still release the post-ad attenuation.
const LIVE_BACKGROUND_MAX_LUFS = -28

export class AdaptiveLoudnessController {
  private readonly flags: ControllerFlags
  private readonly tuning: ControllerTuning

  private programLufs: number | null = null
  private lastGainDb = 0
  private lastUpdateMs: number | null = null
  private attachedAtMs: number | null = null
  private freezeStartedMs: number | null = null
  private loudCutSinceMs: number | null = null
  private quietCutSinceMs: number | null = null
  private guardHoldCeilingDb: number | null = null
  private lastGuardUpdateMs: number | null = null
  private lastHeadroomCapDb: number | null = null

  constructor(
    flags: Partial<ControllerFlags> = DEFAULT_CONTROLLER_FLAGS,
    tuning: Partial<ControllerTuning> = {},
  ) {
    this.flags = { ...DEFAULT_CONTROLLER_FLAGS, ...flags }
    this.tuning = { ...DEFAULT_CONTROLLER_TUNING, ...tuning }
  }

  /** Seed gain on SW cold recovery so the tab does not blip to 0 dB. */
  seedGain(gainDb: number): void {
    if (Number.isFinite(gainDb)) {
      this.lastGainDb = gainDb
    }
  }

  /** Reset internal estimator (call on `loadstart` / new clip on same tab). */
  /** Full reset on navigation / new media programme. */
  reset(): void {
    this.programLufs = null
    this.lastUpdateMs = null
    this.attachedAtMs = null
    this.freezeStartedMs = null
    this.loudCutSinceMs = null
    this.quietCutSinceMs = null
    this.guardHoldCeilingDb = null
    this.lastGuardUpdateMs = null
    this.lastHeadroomCapDb = null
  }

  /**
   * Soft reset on same-URL audio stream refresh (e.g. live-stream quality
   * switch or ABR reload that resets worklet `blockCount` without changing the
   * programme). Preserves `programLufs`, `attachedAtMs`, and `lastGainDb` so
   * the controller neither blips to 0 dB nor re-enters the fast acquisition
   * window on quiet BGM/pauses.
   */
  softReset(): void {
    this.lastUpdateMs = null
    this.freezeStartedMs = null
    this.loudCutSinceMs = null
    this.quietCutSinceMs = null
    this.guardHoldCeilingDb = null
    this.lastGuardUpdateMs = null
  }

  /** Compute the next gain decision (dB) from the latest tab readings. */
  update(r: ControllerReading): number {
    const nowMs = r.nowMs
    const minGainDb = r.minGainDb ?? DEFAULT_MIN_GAIN_DB
    const maxGainDb = r.maxGainDb ?? DEFAULT_MAX_GAIN_DB
    const strength = r.strength ?? 1

    if (r.blockCount < MIN_BLOCKS_FOR_RELIABLE_LUFS || !Number.isFinite(r.shortTerm)) {
      if (this.programLufs !== null) {
        // Hold the prior gain across a brief same-URL stream refresh instead
        // of blipping to 0 dB while the worklet refills its first block.
        const held = Math.max(minGainDb, Math.min(maxGainDb, this.lastGainDb))
        this.lastGainDb = held
        return held
      }
      this.lastGainDb = 0
      return 0
    }

    if (this.attachedAtMs === null) {
      this.attachedAtMs = nowMs
    }
    const dtSec =
      this.lastUpdateMs === null
        ? 0
        : Math.max(0, Math.min(1.0, (nowMs - this.lastUpdateMs) / 1000))
    this.lastUpdateMs = nowMs

    const hasMomentary = typeof r.momentary === 'number' && Number.isFinite(r.momentary)
    const momentary = hasMomentary ? r.momentary! : r.shortTerm

    // Night Mode overrides response feel to actively tame wide dynamic jumps.
    const night = Boolean(r.nightMode)
    const speedFactor =
      night || r.responseSpeed === 'fast' ? 0.55 : r.responseSpeed === 'slow' ? 1.8 : 1.0
    const lraSpan = Math.max(1, this.tuning.lraHighLu - this.tuning.lraLowLu)
    const lraFactor =
      this.flags.lraAdaptive &&
      !night &&
      r.blockCount >= 15 &&
      typeof r.lra === 'number' &&
      Number.isFinite(r.lra) &&
      r.lra > this.tuning.lraLowLu
        ? Math.min(1, (r.lra - this.tuning.lraLowLu) / lraSpan)
        : 0

    // -----------------------------------------------------------------------
    // 1. Legacy single-timescale fallback when dualTimescale is disabled
    // -----------------------------------------------------------------------
    let activeHoldLimitMs = this.tuning.audiblePauseMaxHoldMs
    if (!this.flags.dualTimescale) {
      this.programLufs = r.shortTerm
    } else {
      // First valid sample: initialize directly to shortTerm so single-shot
      // callers and steady cold starts lock without artificial lag.
      if (this.programLufs === null) {
        this.programLufs =
          hasMomentary && r.blockCount < WARMUP_FULL_TRUST_BLOCKS
            ? Math.max(r.shortTerm, momentary)
            : r.shortTerm
      } else {
        // Measure against momentary (400 ms) when available so pause silence does
        // not taint the 3s shortTerm window; fall back to shortTerm otherwise.
        const obs = hasMomentary ? momentary : r.shortTerm

        // B. Noise-floor gate: freeze slow program tracking during quiet pauses
        const isRelativeDrop = obs < this.programLufs - this.tuning.noiseGateDropLu
        const isAbsSilencePause =
          obs <= this.tuning.pauseAbsFloorLufs &&
          this.programLufs > this.tuning.pauseAbsFloorLufs + 2
        const isPauseDrop =
          this.flags.noiseFloorGate && hasMomentary && (isRelativeDrop || isAbsSilencePause)

        let freezeTracking = false
        let quietSceneUnlocked = false
        activeHoldLimitMs =
          this.programLufs > r.targetLufs
            ? this.tuning.postLoudUnlockHoldMs
            : this.tuning.audiblePauseMaxHoldMs
        if (r.protectLivePauses && isRelativeDrop && obs <= LIVE_BACKGROUND_MAX_LUFS) {
          // A host can leave for minutes. Resume on a level change, not a
          // timer. The momentary guard can still attenuate a loud return.
          activeHoldLimitMs = Infinity
        }
        if (isPauseDrop) {
          if (this.freezeStartedMs === null) this.freezeStartedMs = nowMs
          const frozenForMs = nowMs - this.freezeStartedMs
          // If it's above room-noise floor (real quieter scene/speaker) and held
          // past holdLimitMs, unlock so we don't starve post-ad/post-loud speech.
          if (obs > this.tuning.pauseAbsFloorLufs && frozenForMs >= activeHoldLimitMs) {
            freezeTracking = false
            quietSceneUnlocked = true
          } else {
            freezeTracking = true
          }
        } else {
          this.freezeStartedMs = null
        }

        // E. Hard-cut detector (mid-stream ad jump or post-ad drop without loadstart)
        let hardCutTriggered = false
        if (this.flags.hardCutDetector && hasMomentary) {
          const diff = obs - this.programLufs
          if (diff >= this.tuning.cutJumpLu) {
            this.quietCutSinceMs = null
            if (this.loudCutSinceMs === null) this.loudCutSinceMs = nowMs
            if (nowMs - this.loudCutSinceMs >= this.tuning.loudCutHoldMs) {
              // Fast re-lock upward to loud ad/explosion
              this.programLufs = obs
              this.loudCutSinceMs = null
              hardCutTriggered = true
            }
          } else if (diff <= -this.tuning.cutJumpLu && obs > this.tuning.pauseAbsFloorLufs) {
            this.loudCutSinceMs = null
            if (this.quietCutSinceMs === null) this.quietCutSinceMs = nowMs
            if (nowMs - this.quietCutSinceMs >= this.tuning.quietCutHoldMs) {
              // Sustained quieter program (e.g. post-ad speech / quieter speaker)
              this.programLufs = obs
              this.quietCutSinceMs = null
              this.freezeStartedMs = null
              freezeTracking = false
              hardCutTriggered = true
            }
          } else {
            this.loudCutSinceMs = null
            this.quietCutSinceMs = null
          }
        }

        if (!freezeTracking && !hardCutTriggered) {
          const inAcquire = nowMs - this.attachedAtMs < this.tuning.acquireWindowMs
          let tau = quietSceneUnlocked
            ? this.programLufs > r.targetLufs
              ? 0.65
              : 0.85
            : inAcquire
              ? this.tuning.tauAcquireSec
              : obs < this.programLufs
                ? this.tuning.tauUpSec
                : this.tuning.tauDownSec
          tau *= night ? 0.55 : speedFactor
          // Scope LRA preservation strictly to upward boosts (never slow attenuation or quiet-scene unlocks).
          if (lraFactor > 0 && !inAcquire && !quietSceneUnlocked && obs < this.programLufs) {
            tau *= 1 + lraFactor * (this.tuning.lraTauScale - 1)
          }

          // D. Deadband: slow adaptation when already settled near target
          if (
            this.flags.deadband &&
            !inAcquire &&
            Math.abs(r.targetLufs - this.programLufs) <= this.tuning.deadbandLu
          ) {
            tau *= 3.5
          }

          const alpha = dtSec > 0 ? 1 - Math.exp(-dtSec / Math.max(0.05, tau)) : 0
          this.programLufs += (obs - this.programLufs) * alpha
        }
      }
    }

    // -----------------------------------------------------------------------
    // 2. Base gain from program estimate
    // -----------------------------------------------------------------------
    const raw = (r.targetLufs - this.programLufs) * strength
    let gain = Math.max(minGainDb, Math.min(maxGainDb, raw))

    // Warm-up safety cap (preserves 2.0.1 startup overshoot safeguard).
    // Skip when we already have a warmed-up prior (e.g. after softReset on a
    // same-URL quality switch) so a boosted stream doesn't dip transiently.
    const inAcquireWindow =
      this.attachedAtMs !== null && nowMs - this.attachedAtMs < this.tuning.acquireWindowMs
    if (gain > 0 && r.blockCount < WARMUP_FULL_TRUST_BLOCKS && inAcquireWindow) {
      gain = Math.min(gain, WARMUP_BOOST_CAP_DB, maxGainDb)
    }

    // -----------------------------------------------------------------------
    // 3. Fast Momentary Guard (400 ms startle / blast limiter)
    // -----------------------------------------------------------------------
    if (this.flags.dualTimescale && hasMomentary) {
      const margin = night
        ? Math.min(1.0, this.tuning.guardMarginLu)
        : this.tuning.guardMarginLu + lraFactor * this.tuning.lraMaxMarginBoostLu
      const predictedMomentary = momentary + gain
      const guardDt =
        this.lastGuardUpdateMs === null
          ? 0.1
          : Math.max(0.01, Math.min(0.5, (nowMs - this.lastGuardUpdateMs) / 1000))
      this.lastGuardUpdateMs = nowMs

      if (predictedMomentary > r.targetLufs + margin) {
        const neededGuardGain = Math.max(
          minGainDb,
          Math.min(maxGainDb, (r.targetLufs + margin - momentary) * strength),
        )
        this.guardHoldCeilingDb =
          this.guardHoldCeilingDb === null
            ? neededGuardGain
            : Math.min(this.guardHoldCeilingDb, neededGuardGain)
      } else if (this.guardHoldCeilingDb !== null) {
        // Release guard ceiling smoothly (12 dB/s) so drums/claps recover quickly
        this.guardHoldCeilingDb += 12.0 * guardDt
        if (this.guardHoldCeilingDb >= gain) {
          this.guardHoldCeilingDb = null
        }
      }

      if (this.guardHoldCeilingDb !== null) {
        gain = Math.min(gain, this.guardHoldCeilingDb)
      }
    }

    // -----------------------------------------------------------------------
    // 4. Relative Noise-Floor Gate: freeze upward gain during pauses
    // -----------------------------------------------------------------------
    if (this.flags.noiseFloorGate && hasMomentary && this.freezeStartedMs !== null) {
      const freezeExpired =
        momentary > this.tuning.pauseAbsFloorLufs &&
        nowMs - this.freezeStartedMs >= activeHoldLimitMs
      if (!freezeExpired && gain > this.lastGainDb) {
        gain = this.lastGainDb
      }
    }

    // -----------------------------------------------------------------------
    // 5. True-Peak Headroom Cap (prevent high-crest transient clipping/squashing)
    // -----------------------------------------------------------------------
    if (
      this.flags.truePeakHeadroom &&
      typeof r.truePeakDb === 'number' &&
      Number.isFinite(r.truePeakDb) &&
      r.limiterCeilingDb !== undefined &&
      Number.isFinite(r.limiterCeilingDb)
    ) {
      const safeCap = Math.max(0, r.limiterCeilingDb + this.tuning.headroomSlackDb - r.truePeakDb)
      // Smooth headroom cap slightly downward fast, upward slowly so single
      // rare claps protect the limiter without wild gain swings
      if (this.lastHeadroomCapDb === null || safeCap < this.lastHeadroomCapDb) {
        this.lastHeadroomCapDb = safeCap
      } else {
        this.lastHeadroomCapDb += (safeCap - this.lastHeadroomCapDb) * Math.min(1, dtSec / 6.0)
      }
      if (gain > 0) {
        gain = Math.min(gain, this.lastHeadroomCapDb)
      }
    }

    // -----------------------------------------------------------------------
    // 6. Steady-State Deadband micro-chatter suppression
    // -----------------------------------------------------------------------
    if (
      this.flags.deadband &&
      r.blockCount >= WARMUP_FULL_TRUST_BLOCKS &&
      Math.abs(gain - this.lastGainDb) < this.tuning.minGainStepDb &&
      Math.abs(r.targetLufs - this.programLufs) <= this.tuning.deadbandLu
    ) {
      gain = this.lastGainDb
    }

    gain = Math.max(minGainDb, Math.min(maxGainDb, gain))
    this.lastGainDb = gain
    return gain
  }
}
