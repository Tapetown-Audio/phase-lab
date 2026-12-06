/**
 * Band-limited, energy-weighted Welch GCC-PHAT and normalized cross-correlation
 * engine for real multi-mic studio WAV phase and delay alignment.
 * Zero external dependencies.
 *
 * Sign convention:
 *   lagSamples > 0  =>  target arrives LATER than reference (target[n + lag] aligns with ref[n]).
 *                       To align in a DAW, nudge target EARLIER by lagSamples (-lagSamples),
 *                       or delay reference by +lagSamples.
 *   lagSamples < 0  =>  target arrives EARLIER than reference.
 *   recommendedPolarity:
 *     +1 ("0°")   => keep normal polarity
 *     -1 ("180°") => invert polarity on target
 */

import { fft, ifft, hannWindow, nextPowerOfTwo } from "./fft.js";
import { DEFAULT_TEMPERATURE_C, speedOfSound } from "./comb.js";

/**
 * Studio instrument band-limiting presets designed to reject out-of-band bleed
 * (such as cymbals/hi-hat bleed on snare or kick mics, or sub rumble).
 */
export const ANALYSIS_PRESETS = Object.freeze({
  full: Object.freeze({
    id: "full",
    label: "Full Range (General)",
    lowHz: 40,
    highHz: 16000,
    maxLagMs: 50,
    description: "Broadband analysis for clean acoustic pairs or stereo room checks.",
  }),
  kick: Object.freeze({
    id: "kick",
    label: "Kick In / Kick Out",
    lowHz: 35,
    highHz: 400,
    maxLagMs: 30,
    description: "Focuses on kick fundamental and punch while rejecting cymbal and snare bleed.",
  }),
  snare: Object.freeze({
    id: "snare",
    label: "Snare Top / Snare Bottom",
    lowHz: 120,
    highHz: 1000,
    maxLagMs: 25,
    description: "Targets snare shell fundamental and crack while rejecting hi-hat/cymbal bleed and kick sub.",
  }),
  bass: Object.freeze({
    id: "bass",
    label: "Bass DI / Bass Amp",
    lowHz: 40,
    highHz: 750,
    maxLagMs: 35,
    description: "Targets coherent low-end fundamental and lower harmonics across DI and distorted cabinet.",
  }),
  guitar: Object.freeze({
    id: "guitar",
    label: "Guitar Amp + Room / Dual Mic",
    lowHz: 80,
    highHz: 4000,
    maxLagMs: 50,
    description: "Matches guitar speaker passband while rejecting sub rumble and high-frequency hiss.",
  }),
  room: Object.freeze({
    id: "room",
    label: "Close Mic / Distant Room",
    lowHz: 80,
    highHz: 5000,
    maxLagMs: 60,
    description: "Extended search window for room mics up to ~20 m away.",
  }),
});

/**
 * Compute 2nd-order Butterworth high-pass or low-pass biquad coefficients (RBJ cookbook).
 * @param {'highpass' | 'lowpass'} type
 * @param {number} cutoffHz
 * @param {number} sampleRate
 */
function designButterworthBiquad(type, cutoffHz, sampleRate) {
  const fc = Math.max(5, Math.min(sampleRate * 0.45, cutoffHz));
  const w0 = (2 * Math.PI * fc) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * Math.SQRT1_2); // Q = 1 / sqrt(2)

  let b0, b1, b2;
  if (type === "highpass") {
    b0 = (1 + cosW0) / 2;
    b1 = -(1 + cosW0);
    b2 = (1 + cosW0) / 2;
  } else {
    b0 = (1 - cosW0) / 2;
    b1 = 1 - cosW0;
    b2 = (1 - cosW0) / 2;
  }
  const a0 = 1 + alpha;
  const a1 = -2 * cosW0;
  const a2 = 1 - alpha;

  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
  };
}

/**
 * Apply biquad filter forward then backward (zero-phase filtfilt) in-place on Float64Array.
 * Forward-backward filtering introduces 0.000 samples of group delay and preserves exact polarity.
 * @param {Float64Array} buf
 * @param {{ b0: number, b1: number, b2: number, a1: number, a2: number }} c
 */
function applyZeroPhaseBiquadInPlace(buf, c) {
  const n = buf.length;
  if (n < 4) return;
  const { b0, b1, b2, a1, a2 } = c;

  // Forward pass
  let x1 = buf[0];
  let x2 = buf[0];
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < n; i++) {
    const x0 = buf[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    buf[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }

  // Backward pass
  x1 = buf[n - 1];
  x2 = buf[n - 1];
  y1 = 0;
  y2 = 0;
  for (let i = n - 1; i >= 0; i--) {
    const x0 = buf[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    buf[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
}

/**
 * DC-remove and zero-phase bandpass filter a mono signal (4th-order effective slope).
 * @param {ArrayLike<number>} samples
 * @param {number} sampleRate
 * @param {number} lowHz
 * @param {number} highHz
 * @returns {Float64Array}
 */
export function bandpassZeroPhase(samples, sampleRate, lowHz, highHz) {
  const n = samples.length;
  const out = new Float64Array(n);
  if (n === 0) return out;

  let mean = 0;
  for (let i = 0; i < n; i++) mean += samples[i];
  mean /= n;
  for (let i = 0; i < n; i++) out[i] = samples[i] - mean;

  if (lowHz > 0 && lowHz < sampleRate * 0.45) {
    applyZeroPhaseBiquadInPlace(out, designButterworthBiquad("highpass", lowHz, sampleRate));
  }
  if (highHz > 0 && highHz < sampleRate * 0.45) {
    applyZeroPhaseBiquadInPlace(out, designButterworthBiquad("lowpass", highHz, sampleRate));
  }
  return out;
}

/**
 * Read a sample from a buffer with cubic Catmull-Rom interpolation for fractional positions.
 * @param {ArrayLike<number>} buf
 * @param {number} pos
 * @returns {number}
 */
function sampleAtFractional(buf, pos) {
  const i = Math.floor(pos);
  const t = pos - i;
  if (t === 0) return buf[i] ?? 0;
  const n = buf.length;
  const y0 = buf[Math.max(0, Math.min(n - 1, i - 1))];
  const y1 = buf[Math.max(0, Math.min(n - 1, i))];
  const y2 = buf[Math.max(0, Math.min(n - 1, i + 1))];
  const y3 = buf[Math.max(0, Math.min(n - 1, i + 2))];
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * y1 +
      (-y0 + y2) * t +
      (2 * y0 - 5 * y1 + 4 * y2 - y3) * t2 +
      (-y0 + 3 * y1 - 3 * y2 + y3) * t3)
  );
}

/**
 * Shift a signal by a fractional sample offset so that output[n] = input[n + shiftSamples].
 * Passing shiftSamples = +lagSamples aligns a delayed target track back to reference.
 * @param {ArrayLike<number>} samples
 * @param {number} shiftSamples
 * @param {1 | -1} [polarity=1]
 * @returns {Float32Array}
 */
export function shiftSignal(samples, shiftSamples, polarity = 1) {
  const n = samples.length;
  const out = new Float32Array(n);
  const pol = polarity === -1 ? -1 : 1;
  for (let i = 0; i < n; i++) {
    const srcPos = i + shiftSamples;
    if (srcPos >= 0 && srcPos <= n - 1) {
      out[i] = pol * sampleAtFractional(samples, srcPos);
    }
  }
  return out;
}

/**
 * Direct time-domain normalized cross-correlation and sum-gain check at a given fractional lag.
 * Computes correlation between ref[i] and target[i + lagSamplesExact].
 * @param {ArrayLike<number>} ref
 * @param {ArrayLike<number>} target
 * @param {number} lagSamplesExact
 */
export function evaluateAlignmentAtLag(ref, target, lagSamplesExact) {
  const n = Math.min(ref.length, target.length);
  const margin = Math.ceil(Math.abs(lagSamplesExact)) + 2;
  const start = Math.max(0, margin);
  const end = Math.min(n, n - margin);
  if (end <= start) {
    return {
      correlation: 0,
      sumRms0: 0,
      sumRms180: 0,
      polarityMarginDb: 0,
    };
  }

  let dot = 0;
  let eRef = 0;
  let eTgt = 0;
  let sum0Sq = 0;
  let sum180Sq = 0;
  const count = end - start;

  for (let i = start; i < end; i++) {
    const a = ref[i];
    const b = sampleAtFractional(target, i + lagSamplesExact);
    dot += a * b;
    eRef += a * a;
    eTgt += b * b;
    const s0 = a + b;
    const s180 = a - b;
    sum0Sq += s0 * s0;
    sum180Sq += s180 * s180;
  }

  const denom = Math.sqrt(eRef * eTgt);
  const correlation = denom > 1e-18 ? Math.max(-1, Math.min(1, dot / denom)) : 0;
  const sumRms0 = Math.sqrt(sum0Sq / count);
  const sumRms180 = Math.sqrt(sum180Sq / count);
  const best = Math.max(sumRms0, sumRms180, 1e-12);
  const alt = Math.max(Math.min(sumRms0, sumRms180), 1e-12);
  const polarityMarginDb = 20 * Math.log10(best / alt);

  return {
    correlation,
    sumRms0,
    sumRms180,
    polarityMarginDb,
  };
}

/**
 * Smooth cosine-tapered frequency mask over [lowHz, highHz] for FFT bin k.
 * @param {number} freqHz
 * @param {number} lowHz
 * @param {number} highHz
 * @returns {number}
 */
function bandpassMaskWeight(freqHz, lowHz, highHz) {
  if (freqHz <= 0) return 0;
  const lowEdge = lowHz * 0.8;
  const highEdge = highHz * 1.2;
  if (freqHz <= lowEdge || freqHz >= highEdge) return 0;

  let w = 1;
  if (freqHz < lowHz) {
    const t = (freqHz - lowEdge) / Math.max(1e-6, lowHz - lowEdge);
    w *= 0.5 * (1 - Math.cos(Math.PI * t));
  }
  if (freqHz > highHz) {
    const t = (highEdge - freqHz) / Math.max(1e-6, highEdge - highHz);
    w *= 0.5 * (1 - Math.cos(Math.PI * t));
  }
  return w;
}

/**
 * Tukey window (tapered cosine at edges, flat 1.0 in center).
 * @param {number} length
 * @param {number} alpha
 * @returns {Float64Array}
 */
function tukeyWindow(length, alpha = 0.1) {
  const win = new Float64Array(length);
  const edge = Math.floor((alpha * (length - 1)) / 2);
  for (let i = 0; i < length; i++) {
    if (edge > 0 && i < edge) {
      win[i] = 0.5 * (1 - Math.cos((Math.PI * i) / edge));
    } else if (edge > 0 && i > length - 1 - edge) {
      win[i] = 0.5 * (1 - Math.cos((Math.PI * (length - 1 - i)) / edge));
    } else {
      win[i] = 1;
    }
  }
  return win;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function rms(arr) {
  if (!arr.length) return 0;
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i] * arr[i];
  return Math.sqrt(sum / arr.length);
}

/**
 * Analyze phase alignment, sample/ms delay, physical distance offset, polarity (0 deg vs 180 deg),
 * and statistical confidence between two mono studio audio signals.
 *
 * @param {ArrayLike<number>} refSamples - Reference track (e.g., Kick In, Snare Top, Bass DI, Close Mic)
 * @param {ArrayLike<number>} targetSamples - Target track (e.g., Kick Out, Snare Bottom, Amp Mic, Room Mic)
 * @param {{
 *   sampleRate?: number,
 *   preset?: keyof typeof ANALYSIS_PRESETS,
 *   lowHz?: number,
 *   highHz?: number,
 *   maxLagMs?: number,
 *   temperatureC?: number,
 *   phatRegularization?: number,
 *   curvePoints?: number,
 * }} [options]
 */
export function analyzePhase(refSamples, targetSamples, options = {}) {
  const sampleRate = options.sampleRate ?? 48000;
  const presetKey = options.preset && ANALYSIS_PRESETS[options.preset] ? options.preset : "full";
  const preset = ANALYSIS_PRESETS[presetKey];

  const lowHz = options.lowHz ?? preset.lowHz;
  const highHz = Math.min(sampleRate * 0.45, options.highHz ?? preset.highHz);
  const maxLagMs = options.maxLagMs ?? preset.maxLagMs;
  const temperatureC = options.temperatureC ?? DEFAULT_TEMPERATURE_C;
  const phatReg = options.phatRegularization ?? 0.08;
  const curvePoints = options.curvePoints ?? 241;
  const c = speedOfSound(temperatureC);

  const len = Math.min(refSamples.length, targetSamples.length);
  if (len < 64) {
    throw new Error(`Audio signals too short for phase analysis (need >= 64 samples, got ${len})`);
  }

  const refRawRms = rms(refSamples);
  const tgtRawRms = rms(targetSamples);

  // Guard against silent tracks
  if (refRawRms < 1e-6 || tgtRawRms < 1e-6) {
    return buildLowConfidenceEmptyResult({
      sampleRate,
      presetKey,
      lowHz,
      highHz,
      maxLagMs,
      temperatureC,
      warning: "Low confidence: one or both tracks are silent or near-silent. Check your audio files and use your ears.",
    });
  }

  // 1. Zero-phase bandpass pre-filtering to isolate target instrument band and strip bleed
  const refFilt = bandpassZeroPhase(refSamples, sampleRate, lowHz, highHz);
  const tgtFilt = bandpassZeroPhase(targetSamples, sampleRate, lowHz, highHz);

  const refFiltRms = rms(refFilt);
  const tgtFiltRms = rms(tgtFilt);
  if (refFiltRms < 1e-7 || tgtFiltRms < 1e-7) {
    return buildLowConfidenceEmptyResult({
      sampleRate,
      presetKey,
      lowHz,
      highHz,
      maxLagMs,
      temperatureC,
      warning: "Low confidence: almost no signal energy remains in the selected frequency band. Try a wider preset and use your ears.",
    });
  }

  // 2. Search lag bounds
  const requestedMaxLag = Math.max(1, Math.round((maxLagMs / 1000) * sampleRate));
  const maxLagSamples = Math.max(1, Math.min(requestedMaxLag, Math.floor(len * 0.4)));

  // 3. Choose single-frame vs overlapping energy-weighted Welch frames
  const singleFrameMode = len <= 16384;
  let frameSize;
  let hopSize;
  let fftSize;
  let win;

  if (singleFrameMode) {
    frameSize = len;
    hopSize = len;
    fftSize = nextPowerOfTwo(len + maxLagSamples + 1);
    win = tukeyWindow(frameSize, 0.06);
  } else {
    frameSize = Math.min(32768, Math.max(8192, nextPowerOfTwo(maxLagSamples * 4)));
    if (frameSize > len) {
      frameSize = len;
      hopSize = len;
      fftSize = nextPowerOfTwo(len + maxLagSamples + 1);
      win = tukeyWindow(frameSize, 0.06);
    } else {
      hopSize = frameSize >> 1;
      fftSize = frameSize * 2;
      win = hannWindow(frameSize);
    }
  }

  // Scan frame energies so active hits/transients dominate over quiet bleed-only bars
  /** @type {Array<{ start: number, energy: number }>} */
  const frames = [];
  let maxFrameEnergy = 0;
  for (let start = 0; start + frameSize <= len; start += hopSize) {
    let eA = 0;
    let eB = 0;
    for (let i = 0; i < frameSize; i++) {
      const a = refFilt[start + i];
      const b = tgtFilt[start + i];
      eA += a * a;
      eB += b * b;
    }
    const geo = Math.sqrt(eA * eB);
    frames.push({ start, energy: geo });
    if (geo > maxFrameEnergy) maxFrameEnergy = geo;
  }

  // Ensure tail is covered if single frame wasn't used and last chunk was missed
  if (frames.length === 0) {
    frames.push({ start: 0, energy: 1 });
    maxFrameEnergy = 1;
  }

  // 4. Accumulate weighted cross-spectrum Sxy = sum(w * conj(X) * Y) and auto-spectra Sxx, Syy
  const sxyRe = new Float64Array(fftSize);
  const sxyIm = new Float64Array(fftSize);
  const sxx = new Float64Array(fftSize);
  const syy = new Float64Array(fftSize);

  const reA = new Float64Array(fftSize);
  const imA = new Float64Array(fftSize);
  const reB = new Float64Array(fftSize);
  const imB = new Float64Array(fftSize);

  let activeFrameCount = 0;
  const energyFloor = maxFrameEnergy * 0.03;

  for (let f = 0; f < frames.length; f++) {
    const { start, energy } = frames[f];
    if (frames.length > 1 && energy < energyFloor) continue;
    const weight = maxFrameEnergy > 0 ? energy / maxFrameEnergy : 1;
    activeFrameCount++;

    reA.fill(0);
    imA.fill(0);
    reB.fill(0);
    imB.fill(0);

    for (let i = 0; i < frameSize; i++) {
      const w = win[i];
      reA[i] = refFilt[start + i] * w;
      reB[i] = tgtFilt[start + i] * w;
    }

    fft(reA, imA);
    fft(reB, imB);

    for (let k = 0; k < fftSize; k++) {
      const ax = reA[k];
      const ay = imA[k];
      const bx = reB[k];
      const by = imB[k];
      // conj(A) * B = (ax - j*ay)(bx + j*by) = (ax*bx + ay*by) + j(ax*by - ay*bx)
      sxyRe[k] += weight * (ax * bx + ay * by);
      sxyIm[k] += weight * (ax * by - ay * bx);
      sxx[k] += weight * (ax * ax + ay * ay);
      syy[k] += weight * (bx * bx + by * by);
    }
  }

  // 5. Build smooth frequency bandpass mask and compute passband stats & coherence
  const half = fftSize >> 1;
  const binHz = sampleRate / fftSize;
  const mask = new Float64Array(half + 1);

  let passbandMagSum = 0;
  let passbandBins = 0;
  let coherenceSum = 0;
  let coherenceWeightSum = 0;
  let normEnergyA = 0;
  let normEnergyB = 0;

  for (let k = 1; k < half; k++) {
    const freq = k * binHz;
    const m = bandpassMaskWeight(freq, lowHz, highHz);
    mask[k] = m;
    if (m > 0) {
      const mag = Math.hypot(sxyRe[k], sxyIm[k]);
      normEnergyA += m * sxx[k];
      normEnergyB += m * syy[k];
      if (m > 0.5) {
        passbandMagSum += mag;
        passbandBins++;
        const denom = sxx[k] * syy[k];
        if (denom > 1e-24) {
          const msc = (mag * mag) / denom;
          const cw = Math.sqrt(denom);
          coherenceSum += msc * cw;
          coherenceWeightSum += cw;
        }
      }
    }
  }

  const meanPassbandMag = passbandBins > 0 ? passbandMagSum / passbandBins : 0;
  const regFloor = Math.max(meanPassbandMag * phatReg, 1e-18);
  const passbandCoherence =
    activeFrameCount >= 3 && coherenceWeightSum > 0
      ? clamp(coherenceSum / coherenceWeightSum, 0, 1)
      : null;

  // 6. Compute Regularized GCC-PHAT and Band-Limited NCC curves via IFFT
  const phatRe = new Float64Array(fftSize);
  const phatIm = new Float64Array(fftSize);
  const nccRe = new Float64Array(fftSize);
  const nccIm = new Float64Array(fftSize);

  const nccDenom = Math.sqrt(Math.max(1e-24, normEnergyA * normEnergyB)) * 2; // *2 for conjugate symmetry

  for (let k = 1; k < half; k++) {
    const m = mask[k];
    if (m <= 0) continue;
    const xr = sxyRe[k];
    const xi = sxyIm[k];
    const mag = Math.hypot(xr, xi);
    const scalePhat = m / (mag + regFloor);

    const pr = xr * scalePhat;
    const pi = xi * scalePhat;
    phatRe[k] = pr;
    phatIm[k] = pi;
    phatRe[fftSize - k] = pr;
    phatIm[fftSize - k] = -pi;

    const nr = (xr * m) / nccDenom;
    const ni = (xi * m) / nccDenom;
    nccRe[k] = nr;
    nccIm[k] = ni;
    nccRe[fftSize - k] = nr;
    nccIm[fftSize - k] = -ni;
  }

  ifft(phatRe, phatIm);
  ifft(nccRe, nccIm);

  // Extract contiguous lag arrays for lag in [-maxLagSamples, +maxLagSamples]
  const numLags = maxLagSamples * 2 + 1;
  const phatByLag = new Float64Array(numLags);
  const nccByLag = new Float64Array(numLags);

  for (let idx = 0; idx < numLags; idx++) {
    const lag = idx - maxLagSamples;
    const fftIdx = lag >= 0 ? lag : fftSize + lag;
    phatByLag[idx] = phatRe[fftIdx];
    // Multiply nccRe by fftSize because Parseval normalization was in frequency domain
    nccByLag[idx] = clamp(nccRe[fftIdx] * fftSize, -1, 1);
  }

  // 7. Find peak on GCC-PHAT curve and compute Peak-to-Sidelobe Z-score (PSR)
  let peakIdx = maxLagSamples;
  let peakAbs = -1;
  for (let i = 0; i < numLags; i++) {
    const a = Math.abs(phatByLag[i]);
    if (a > peakAbs) {
      peakAbs = a;
      peakIdx = i;
    }
  }

  const peakSigned = phatByLag[peakIdx];
  const guardRadius = Math.max(8, Math.round(sampleRate * 0.002)); // +/- 2 ms guard zone around main lobe

  let bgSum = 0;
  let bgSqSum = 0;
  let bgCount = 0;
  let secondPeakAbs = 0;

  for (let i = 0; i < numLags; i++) {
    if (Math.abs(i - peakIdx) <= guardRadius) continue;
    const a = Math.abs(phatByLag[i]);
    bgSum += a;
    bgSqSum += a * a;
    bgCount++;
    if (a > secondPeakAbs) secondPeakAbs = a;
  }

  const bgMean = bgCount > 0 ? bgSum / bgCount : 0;
  const bgVar = bgCount > 0 ? Math.max(0, bgSqSum / bgCount - bgMean * bgMean) : 0;
  const bgStd = Math.sqrt(bgVar);
  const psr = bgStd > 1e-18 ? (peakAbs - bgMean) / bgStd : 0;
  const peakToSecondRatio = secondPeakAbs > 1e-18 ? peakAbs / secondPeakAbs : 1;

  // Parabolic sub-sample interpolation around peakIdx
  let delta = 0;
  if (peakIdx > 0 && peakIdx < numLags - 1) {
    const yL = phatByLag[peakIdx - 1];
    const y0 = phatByLag[peakIdx];
    const yR = phatByLag[peakIdx + 1];
    const denom = yL - 2 * y0 + yR;
    // Only interpolate if peakIdx is a strict local extremum in signed space
    const isLocalMax = y0 >= yL && y0 >= yR;
    const isLocalMin = y0 <= yL && y0 <= yR;
    if ((isLocalMax || isLocalMin) && Math.abs(denom) > 1e-18) {
      delta = clamp((0.5 * (yL - yR)) / denom, -0.5, 0.5);
    }
  }

  const lagSamplesInt = peakIdx - maxLagSamples;
  const lagSamplesExact = lagSamplesInt + delta;
  const lagSamples = Math.round(lagSamplesExact);
  const delaySeconds = lagSamplesExact / sampleRate;
  const delayMs = delaySeconds * 1000;
  const distanceMeters = delaySeconds * c;
  const distanceCm = distanceMeters * 100;
  const distanceInches = distanceCm / 2.54;

  // 8. Exact time-domain NCC and in-band sum metrics at lag 0 and at detected lag
  const rawEval = evaluateAlignmentAtLag(refFilt, tgtFilt, 0);
  const alignedEval = evaluateAlignmentAtLag(refFilt, tgtFilt, lagSamplesExact);

  const phatPolarity = peakSigned >= 0 ? 1 : -1;
  const nccPolarity = alignedEval.correlation >= 0 ? 1 : -1;

  // Decide polarity: prefer exact band-limited sum energy (nccPolarity) when NCC has clear magnitude,
  // falling back to PHAT impulse sign when reverberant diffuse tail weakens raw time-domain correlation.
  const absNccAtLag = Math.abs(alignedEval.correlation);
  const recommendedPolarity = absNccAtLag >= 0.12 ? nccPolarity : phatPolarity;
  const polarityAmbiguous =
    absNccAtLag >= 0.08 && phatPolarity !== nccPolarity && alignedEval.polarityMarginDb < 1.5;

  const alignedBestRms = recommendedPolarity === 1 ? alignedEval.sumRms0 : alignedEval.sumRms180;
  const rawSumRms = Math.max(rawEval.sumRms0, 1e-12);
  const inBandSumGainDb = 20 * Math.log10(Math.max(alignedBestRms, 1e-12) / rawSumRms);

  // Also check standard NCC peak separately for diagnostics
  let nccPeakIdx = maxLagSamples;
  let nccPeakAbs = -1;
  for (let i = 0; i < numLags; i++) {
    const a = Math.abs(nccByLag[i]);
    if (a > nccPeakAbs) {
      nccPeakAbs = a;
      nccPeakIdx = i;
    }
  }
  const nccPeakLagSamples = nccPeakIdx - maxLagSamples;

  // 9. Calibrated confidence score (0..1) and honest low-confidence warning
  // Random Gaussian noise over ~2400-4800 lags yields PSR ~3.5-4.8 and peakToSecondRatio ~1.03-1.22.
  const psrScore = clamp((psr - 4.8) / 10.0, 0, 1);
  const uniquenessScore = clamp((peakToSecondRatio - 1.18) / 1.32, 0, 1);
  const nccScore = clamp((absNccAtLag - 0.10) / 0.55, 0, 1);

  let confidence = 0.45 * psrScore + 0.25 * uniquenessScore + 0.30 * nccScore;

  // Strict noise & faint-bleed gates so uncorrelated or faint-spill pairs never produce fake confidence
  if (psr < 5.0 || peakToSecondRatio < 1.12 || absNccAtLag < 0.08) {
    confidence = Math.min(confidence, 0.32);
  } else if (absNccAtLag < 0.14 && psr < 8.5) {
    confidence = Math.min(confidence, 0.36);
  }
  confidence = Number(clamp(confidence, 0, 1).toFixed(3));

  let confidenceLevel = "low";
  if (confidence >= 0.65) confidenceLevel = "high";
  else if (confidence >= 0.38) confidenceLevel = "medium";

  const lowConfidence = confidenceLevel === "low";
  let warning = null;
  if (lowConfidence) {
    warning =
      "Low confidence - use your ears. Tracks may have heavy uncorrelated bleed, nonlinear distortion, timing drift, or little shared direct sound.";
  } else if (polarityAmbiguous) {
    warning =
      "Polarity is close between 0 deg and 180 deg (likely phase rotation around 90 deg from mic/amp filtering). Audition both polarities by ear.";
  }

  // 10. Downsample correlation curves for clean UI/SVG plotting (preserve exact peak value!)
  const plotCount = Math.min(numLags, Math.max(41, curvePoints));
  const phatScale = peakAbs > 1e-18 ? 1 / peakAbs : 1;
  const curve = [];
  for (let p = 0; p < plotCount; p++) {
    const binStart = Math.floor((p * numLags) / plotCount);
    const binEnd = Math.max(binStart + 1, Math.floor(((p + 1) * numLags) / plotCount));
    let bestIdx = binStart;
    let bestMag = -1;
    for (let i = binStart; i < binEnd && i < numLags; i++) {
      const m = Math.abs(phatByLag[i]);
      if (m > bestMag) {
        bestMag = m;
        bestIdx = i;
      }
    }
    const lag = bestIdx - maxLagSamples;
    curve.push({
      lagSamples: lag,
      lagMs: Number(((lag / sampleRate) * 1000).toFixed(3)),
      gccPhat: Number((phatByLag[bestIdx] * phatScale).toFixed(4)),
      ncc: Number(nccByLag[bestIdx].toFixed(4)),
    });
  }

  return {
    sampleRate,
    preset: presetKey,
    bandHz: { lowHz, highHz },
    maxLagMs,
    maxLagSamples,
    temperatureC,
    speedOfSoundMps: c,
    lagSamples,
    lagSamplesExact: Number(lagSamplesExact.toFixed(3)),
    nudgeTargetSamples: -lagSamples,
    delayReferenceSamples: lagSamples,
    delayMs: Number(delayMs.toFixed(3)),
    distanceMeters: Number(distanceMeters.toFixed(4)),
    distanceCm: Number(distanceCm.toFixed(2)),
    distanceInches: Number(distanceInches.toFixed(2)),
    recommendedPolarity,
    polarityLabel: recommendedPolarity === 1 ? "0°" : "180°",
    invertTarget: recommendedPolarity === -1,
    polarityAmbiguous,
    rawCorrelation: Number(rawEval.correlation.toFixed(4)),
    correlationAtLag: Number(alignedEval.correlation.toFixed(4)),
    alignedCorrelation: Number((alignedEval.correlation * recommendedPolarity).toFixed(4)),
    inBandSumGainDb: Number(inBandSumGainDb.toFixed(2)),
    polarityMarginDb: Number(alignedEval.polarityMarginDb.toFixed(2)),
    confidence,
    confidenceLevel,
    lowConfidence,
    warning,
    diagnostics: {
      psr: Number(psr.toFixed(2)),
      peakToSecondRatio: Number(peakToSecondRatio.toFixed(2)),
      passbandCoherence: passbandCoherence !== null ? Number(passbandCoherence.toFixed(3)) : null,
      phatPolarity,
      nccPolarity,
      nccPeakLagSamples,
      nccPeakAbs: Number(nccPeakAbs.toFixed(4)),
      activeFrames: activeFrameCount,
      totalFrames: frames.length,
      fftSize,
    },
    curve,
  };
}

function buildLowConfidenceEmptyResult({
  sampleRate,
  presetKey,
  lowHz,
  highHz,
  maxLagMs,
  temperatureC,
  warning,
}) {
  return {
    sampleRate,
    preset: presetKey,
    bandHz: { lowHz, highHz },
    maxLagMs,
    maxLagSamples: Math.round((maxLagMs / 1000) * sampleRate),
    temperatureC,
    speedOfSoundMps: speedOfSound(temperatureC),
    lagSamples: 0,
    lagSamplesExact: 0,
    nudgeTargetSamples: 0,
    delayReferenceSamples: 0,
    delayMs: 0,
    distanceMeters: 0,
    distanceCm: 0,
    distanceInches: 0,
    recommendedPolarity: 1,
    polarityLabel: "0°",
    invertTarget: false,
    polarityAmbiguous: true,
    rawCorrelation: 0,
    correlationAtLag: 0,
    alignedCorrelation: 0,
    inBandSumGainDb: 0,
    polarityMarginDb: 0,
    confidence: 0,
    confidenceLevel: "low",
    lowConfidence: true,
    warning,
    diagnostics: {
      psr: 0,
      peakToSecondRatio: 1,
      passbandCoherence: null,
      phatPolarity: 1,
      nccPolarity: 1,
      nccPeakLagSamples: 0,
      nccPeakAbs: 0,
      activeFrames: 0,
      totalFrames: 0,
      fftSize: 0,
    },
    curve: [],
  };
}
