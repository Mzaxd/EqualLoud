import type { CDPSession, Page } from '@playwright/test'

/**
 * Non-invasive Web Audio output tap injected into both MAIN and extension
 * ISOLATED worlds via CDP Runtime instrumentation.
 *
 * Wraps AudioContext creation and AudioNode.prototype.connect -> destination
 * in parallel with an AnalyserNode so E2E tests verify REAL post-EqualLoud
 * audio reaching the speakers without altering extension behavior.
 */
export const AUDIO_TAP_INIT_SCRIPT = /* js */ `(() => {
  if (typeof globalThis === 'undefined' || globalThis.__audioTap) return;
  const NativeAudioContext = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!NativeAudioContext) return;

  const contexts = [];
  const contextTaps = new Map();
  const silentWorklets = new WeakSet();

  if (globalThis.AudioWorkletNode) {
    const OrigWorkletNode = globalThis.AudioWorkletNode;
    function PatchedAudioWorkletNode(ctx, name, options) {
      const node = new OrigWorkletNode(ctx, name, options);
      if (name === 'lufs-processor') silentWorklets.add(node);
      return node;
    }
    PatchedAudioWorkletNode.prototype = OrigWorkletNode.prototype;
    Object.setPrototypeOf(PatchedAudioWorkletNode, OrigWorkletNode);
    globalThis.AudioWorkletNode = PatchedAudioWorkletNode;
  }

  function getOrCreateTap(ctx) {
    let tap = contextTaps.get(ctx);
    if (!tap) {
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.channelCount = 1;
      analyser.channelCountMode = 'explicit';
      analyser.channelInterpretation = 'speakers';
      tap = { ctx, analyser, sources: new WeakSet(), connectCount: 0 };
      contextTaps.set(ctx, tap);
    }
    return tap;
  }

  const origConnect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function patchedConnect(...args) {
    const res = origConnect.apply(this, args);
    const dest = args[0];
    try {
      const ctx = this.context;
      if (ctx && dest === ctx.destination && !(this instanceof AnalyserNode) && !silentWorklets.has(this)) {
        const tap = getOrCreateTap(ctx);
        if (!tap.sources.has(this)) {
          tap.sources.add(this);
          tap.connectCount += 1;
          origConnect.call(this, tap.analyser);
        }
      }
    } catch {
      // Never disrupt normal audio graph routing
    }
    return res;
  };

  function wrapCtor(Original) {
    function PatchedAudioContext(...args) {
      const ctx = new Original(...args);
      contexts.push(ctx);
      return ctx;
    }
    PatchedAudioContext.prototype = Original.prototype;
    Object.setPrototypeOf(PatchedAudioContext, Original);
    return PatchedAudioContext;
  }

  const Wrapped = wrapCtor(NativeAudioContext);
  if (globalThis.AudioContext) globalThis.AudioContext = Wrapped;
  if (globalThis.webkitAudioContext) globalThis.webkitAudioContext = Wrapped;

  globalThis.__audioTap = {
    getSummary() {
      let destinationTapCount = 0;
      for (const tap of contextTaps.values()) destinationTapCount += tap.connectCount;
      return {
        contextCount: contexts.length,
        states: contexts.map((c) => c.state),
        destinationTapCount,
      };
    },
    measureOutput(durationMs = 800) {
      return new Promise((resolve) => {
        const buf = new Float32Array(2048);
        let sumSq = 0;
        let sampleCount = 0;
        let peak = 0;

        const sampleOnce = () => {
          for (const tap of contextTaps.values()) {
            if (tap.ctx.state !== 'running' || tap.connectCount === 0) continue;
            tap.analyser.getFloatTimeDomainData(buf);
            for (let i = 0; i < buf.length; i++) {
              const v = buf[i];
              sumSq += v * v;
              const abs = v < 0 ? -v : v;
              if (abs > peak) peak = abs;
            }
            sampleCount += buf.length;
          }
        };

        const timer = setInterval(sampleOnce, 25);
        setTimeout(() => {
          clearInterval(timer);
          sampleOnce();
          const meanSq = sampleCount > 0 ? sumSq / sampleCount : 0;
          const activeContexts = contexts.filter((c) => c.state === 'running').length;
          resolve({
            rmsDbfs: meanSq > 1e-12 ? 10 * Math.log10(meanSq) : -120,
            peakDbfs: peak > 1e-6 ? 20 * Math.log10(peak) : -120,
            sampleCount,
            activeContexts,
          });
        }, durationMs);
      });
    },
  };
})();`

export interface TapSummary {
  contextCount: number
  states: string[]
  destinationTapCount: number
}

export interface TapMetrics {
  rmsDbfs: number
  peakDbfs: number
  sampleCount: number
  activeContexts: number
}

export interface PageAudioTap {
  getSummary: () => Promise<TapSummary>
  measureOutput: (durationMs?: number) => Promise<TapMetrics>
  detach: () => Promise<void>
}

interface RawWorldSummary {
  contextCount: number
  states: string[]
  destinationTapCount: number
}

export async function attachAudioTapToPage(page: Page, extensionId: string): Promise<PageAudioTap> {
  const cdp: CDPSession = await page.context().newCDPSession(page)
  const trackedContexts = new Set<number>()
  const extOrigin = `chrome-extension://${extensionId}`
  let closed = false

  cdp.on('Runtime.executionContextCreated', (evt) => {
    const ctx = evt.context
    const isExtWorld = ctx.origin === extOrigin
    const isMainWorld = Boolean((ctx.auxData as { isDefault?: boolean } | undefined)?.isDefault)
    if (!isExtWorld && !isMainWorld) return
    trackedContexts.add(ctx.id)
    void cdp
      .send('Runtime.evaluate', {
        contextId: ctx.id,
        expression: AUDIO_TAP_INIT_SCRIPT,
        silent: true,
      })
      .catch(() => {})
  })

  cdp.on('Runtime.executionContextDestroyed', (evt) => {
    trackedContexts.delete(evt.executionContextId)
  })

  cdp.on('Runtime.executionContextsCleared', () => {
    trackedContexts.clear()
  })

  cdp.on('Debugger.paused', async (evt) => {
    try {
      const frameId = evt.callFrames[0]?.callFrameId
      if (frameId && !closed) {
        await cdp
          .send('Debugger.evaluateOnCallFrame', {
            callFrameId: frameId,
            expression: AUDIO_TAP_INIT_SCRIPT,
            silent: true,
          })
          .catch(() => {})
      }
    } finally {
      await cdp.send('Debugger.resume').catch(() => {})
    }
  })

  await cdp.send('Runtime.enable').catch(() => {})
  await cdp.send('Debugger.enable').catch(() => {})
  await cdp
    .send('Debugger.setBreakpointByUrl', {
      lineNumber: 0,
      urlRegex: `^chrome-extension://${extensionId}/assets/index\\.ts-loader-.*\\.js$`,
    })
    .catch(() => {})

  async function evalInTracked<T>(expression: string, awaitPromise = false): Promise<T[]> {
    if (closed) return []
    const ids = [...trackedContexts]
    const results = await Promise.all(
      ids.map(async (contextId) => {
        try {
          const res = await cdp.send('Runtime.evaluate', {
            contextId,
            expression,
            returnByValue: true,
            awaitPromise,
          })
          return (res.result?.value ?? null) as T | null
        } catch {
          return null
        }
      }),
    )
    return results.filter((v): v is T => v !== null)
  }

  return {
    async getSummary(): Promise<TapSummary> {
      const parts = await evalInTracked<RawWorldSummary>(
        `globalThis.__audioTap ? globalThis.__audioTap.getSummary() : null`,
      )
      return {
        contextCount: parts.reduce((acc, p) => acc + p.contextCount, 0),
        states: parts.flatMap((p) => p.states),
        destinationTapCount: parts.reduce((acc, p) => acc + p.destinationTapCount, 0),
      }
    },

    async measureOutput(durationMs = 800): Promise<TapMetrics> {
      const parts = await evalInTracked<TapMetrics>(
        `globalThis.__audioTap ? globalThis.__audioTap.measureOutput(${Math.max(100, Math.round(durationMs))}) : null`,
        true,
      )
      if (parts.length === 0) {
        return { rmsDbfs: -120, peakDbfs: -120, sampleCount: 0, activeContexts: 0 }
      }
      const withSamples = parts.filter((p) => p.sampleCount > 0)
      if (withSamples.length === 0) {
        return {
          rmsDbfs: -120,
          peakDbfs: -120,
          sampleCount: 0,
          activeContexts: parts.reduce((acc, p) => acc + p.activeContexts, 0),
        }
      }
      return {
        rmsDbfs: Math.max(...withSamples.map((p) => p.rmsDbfs)),
        peakDbfs: Math.max(...withSamples.map((p) => p.peakDbfs)),
        sampleCount: withSamples.reduce((acc, p) => acc + p.sampleCount, 0),
        activeContexts: parts.reduce((acc, p) => acc + p.activeContexts, 0),
      }
    },

    async detach(): Promise<void> {
      if (closed) return
      closed = true
      trackedContexts.clear()
      await cdp.detach().catch(() => {})
    },
  }
}
