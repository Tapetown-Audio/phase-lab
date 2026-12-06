/**
 * @tapetown-audio/phase-lab
 * Zero-dependency ESM library for 2D multi-mic bleed & comb-filter modeling
 * and real-WAV band-limited GCC-PHAT phase alignment analysis.
 */

export { fft, ifft, hannWindow, isPowerOfTwo, nextPowerOfTwo, computeSpectrum } from "./fft.js";
export { parseWavHeader, decodeWavPcm, readWavFileWindow, encodeWav } from "./wav.js";
export {
  DEFAULT_TEMPERATURE_C,
  DEFAULT_SAMPLE_RATES,
  speedOfSound,
  distanceToDelay,
  delayMsToDistance,
  logFrequencyGrid,
  computeCombFilter,
  computeMultiMicResponse,
  analyzeMicPlacement,
} from "./comb.js";
export {
  ANALYSIS_PRESETS,
  bandpassZeroPhase,
  shiftSignal,
  evaluateAlignmentAtLag,
  analyzePhase,
} from "./correlate.js";

import { decodeWavPcm } from "./wav.js";
import { analyzePhase } from "./correlate.js";

/**
 * Convenience helper: decode two in-memory WAV files (ArrayBuffer or TypedArray),
 * verify matching sample rates, and run phase & polarity analysis.
 * @param {ArrayBuffer | ArrayBufferView} refWav
 * @param {ArrayBuffer | ArrayBufferView} targetWav
 * @param {{
 *   startSeconds?: number,
 *   maxSeconds?: number,
 *   preset?: 'full' | 'kick' | 'snare' | 'bass' | 'guitar' | 'room',
 *   lowHz?: number,
 *   highHz?: number,
 *   maxLagMs?: number,
 *   temperatureC?: number,
 *   phatRegularization?: number,
 *   curvePoints?: number,
 * }} [options]
 */
export function analyzeWavPair(refWav, targetWav, options = {}) {
  const refDecoded = decodeWavPcm(refWav, {
    startSeconds: options.startSeconds,
    maxSeconds: options.maxSeconds ?? 30,
    downmixToMono: true,
  });
  const tgtDecoded = decodeWavPcm(targetWav, {
    startSeconds: options.startSeconds,
    maxSeconds: options.maxSeconds ?? 30,
    downmixToMono: true,
  });

  if (refDecoded.sampleRate !== tgtDecoded.sampleRate) {
    throw new Error(
      `Sample rate mismatch: reference is ${refDecoded.sampleRate} Hz, target is ${tgtDecoded.sampleRate} Hz. Resample both tracks to the same rate first.`
    );
  }

  const analysis = analyzePhase(refDecoded.samples, tgtDecoded.samples, {
    ...options,
    sampleRate: refDecoded.sampleRate,
  });

  return {
    reference: {
      sampleRate: refDecoded.sampleRate,
      bitDepth: refDecoded.header.bitDepth,
      channels: refDecoded.sourceChannels,
      durationSeconds: refDecoded.header.durationSeconds,
      analyzedSeconds: refDecoded.durationSeconds,
    },
    target: {
      sampleRate: tgtDecoded.sampleRate,
      bitDepth: tgtDecoded.header.bitDepth,
      channels: tgtDecoded.sourceChannels,
      durationSeconds: tgtDecoded.header.durationSeconds,
      analyzedSeconds: tgtDecoded.durationSeconds,
    },
    analysis,
  };
}
