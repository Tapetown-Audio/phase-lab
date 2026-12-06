import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  fft,
  ifft,
  encodeWav,
  decodeWavPcm,
  speedOfSound,
  distanceToDelay,
  computeCombFilter,
  analyzeMicPlacement,
  analyzePhase,
  analyzeWavPair,
  shiftSignal,
} from "../src/index.js";

/**
 * Deterministic Mulberry32 PRNG for reproducible studio test fixtures.
 * @param {number} seed
 */
function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministic Gaussian noise sample via Box-Muller transform.
 */
function randn(rng) {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Simple 1-pole high-pass filter helper for generating bright hi-hat/cymbal bleed.
 */
function onePoleHighpass(input, cutoffHz, sampleRate) {
  const rc = 1 / (2 * Math.PI * cutoffHz);
  const dt = 1 / sampleRate;
  const alpha = rc / (rc + dt);
  const out = new Float32Array(input.length);
  let y = 0;
  let prevX = 0;
  for (let i = 0; i < input.length; i++) {
    y = alpha * (y + input[i] - prevX);
    prevX = input[i];
    out[i] = y;
  }
  return out;
}

/**
 * Simple 1-pole low-pass filter helper for room/cab coloring.
 */
function onePoleLowpass(input, cutoffHz, sampleRate) {
  const rc = 1 / (2 * Math.PI * cutoffHz);
  const dt = 1 / sampleRate;
  const alpha = dt / (rc + dt);
  const out = new Float32Array(input.length);
  let y = 0;
  for (let i = 0; i < input.length; i++) {
    y += alpha * (input[i] - y);
    out[i] = y;
  }
  return out;
}

/**
 * Fractional delay line helper: shifts input LATER by delaySamples (output[n] = input[n - delaySamples]).
 */
function delaySignal(input, delaySamples, gain = 1) {
  return shiftSignal(input, -delaySamples, gain >= 0 ? 1 : -1).map((v) => v * Math.abs(gain));
}

describe("FFT and WAV core utilities", () => {
  it("performs exact radix-2 FFT -> IFFT roundtrip", () => {
    const n = 1024;
    const rng = createRng(101);
    const orig = new Float64Array(n);
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      orig[i] = randn(rng);
      re[i] = orig[i];
    }
    fft(re, im);
    ifft(re, im);
    let maxErr = 0;
    for (let i = 0; i < n; i++) {
      maxErr = Math.max(maxErr, Math.abs(re[i] - orig[i]), Math.abs(im[i]));
    }
    assert.ok(maxErr < 1e-11, `Expected FFT roundtrip error < 1e-11, got ${maxErr}`);
  });

  it("encodes and decodes 16-bit, 24-bit PCM and 32-bit float WAVs accurately", () => {
    const sr = 48000;
    const samples = new Float32Array(4096);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = 0.65 * Math.sin((2 * Math.PI * 440 * i) / sr);
    }

    for (const cfg of [
      { bitDepth: 16, audioFormat: "pcm", tol: 1e-4 },
      { bitDepth: 24, audioFormat: "pcm", tol: 1e-6 },
      { bitDepth: 32, audioFormat: "float", tol: 1e-6 },
    ]) {
      const wav = encodeWav(samples, {
        sampleRate: sr,
        bitDepth: cfg.bitDepth,
        audioFormat: cfg.audioFormat,
        channels: 1,
      });
      const decoded = decodeWavPcm(wav);
      assert.equal(decoded.sampleRate, sr);
      assert.equal(decoded.header.bitDepth, cfg.bitDepth);
      assert.equal(decoded.samples.length, samples.length);
      let maxDiff = 0;
      for (let i = 0; i < samples.length; i++) {
        maxDiff = Math.max(maxDiff, Math.abs(decoded.samples[i] - samples[i]));
      }
      assert.ok(
        maxDiff < cfg.tol,
        `${cfg.bitDepth}-bit ${cfg.audioFormat} diff ${maxDiff} exceeded ${cfg.tol}`
      );
    }
  });
});

describe("Acoustic geometry, 3:1 rule, and comb-filter model", () => {
  it("computes temperature-adjusted speed of sound and delay conversions", () => {
    const c20 = speedOfSound(20);
    assert.ok(Math.abs(c20 - 343.42) < 0.01);
    const d = distanceToDelay(0.34342, { sampleRate: 48000, temperatureC: 20 });
    assert.ok(Math.abs(d.delayMs - 1.0) < 0.001);
    assert.ok(Math.abs(d.delaySamples - 48.0) < 0.05);
    assert.equal(d.samplesByRate[96000], 96);
  });

  it("models exact comb-filter notches, peaks, and 0 deg vs 180 deg polarity inversion", () => {
    // 1.0 ms delay at equal gain -> 0 deg notches at 500, 1500, 2500 Hz; peaks at 1000, 2000 Hz
    const comb = computeCombFilter({ delayMs: 1.0, bleedGain: 1.0, numPoints: 256 });
    assert.equal(comb.firstNotch0Hz, 500);
    assert.equal(comb.notchSpacingHz, 1000);
    assert.deepEqual(comb.notches0Hz.slice(0, 4), [500, 1500, 2500, 3500]);
    assert.deepEqual(comb.peaks0Hz.slice(0, 4), [1000, 2000, 3000, 4000]);
    // 180 deg swaps notches and peaks
    assert.deepEqual(comb.notches180Hz.slice(0, 4), [1000, 2000, 3000, 4000]);
    assert.deepEqual(comb.peaks180Hz.slice(0, 4), [500, 1500, 2500, 3500]);
    assert.ok(Math.abs(comb.peakBoostDb - 6.0206) < 0.01);
    assert.equal(comb.severity, "severe");
    assert.equal(comb.response.frequencies.length, 256);
    assert.equal(comb.response.magnitudeDb0.length, 256);
    assert.equal(comb.response.magnitudeDb180.length, 256);
  });

  it("evaluates 2D mic placement and 3:1 rule correctly", () => {
    const passing = analyzeMicPlacement({
      source: { x: 0, y: 0, label: "Snare" },
      mics: [
        { id: "close", label: "Close Mic", x: 0, y: 0.3 }, // 30 cm from source
        { id: "room", label: "Room Mic", x: 1.2, y: 0.3 }, // 1.2 m from close mic => 4:1 ratio
      ],
      sampleRate: 48000,
      temperatureC: 20,
    });
    assert.equal(passing.mics[1].passesThreeToOne, true);
    assert.ok(Math.abs(passing.mics[1].threeToOneRatio - 4.0) < 0.01);
    assert.ok(passing.mics[1].naturalBleedDb < -12);

    const failing = analyzeMicPlacement({
      source: { x: 0, y: 0 },
      mics: [
        { x: 0, y: 0.3 },
        { x: 0.45, y: 0.3 }, // 1.5:1 ratio => violates 3:1 rule
      ],
    });
    assert.equal(failing.mics[1].passesThreeToOne, false);
    assert.ok(Math.abs(failing.mics[1].threeToOneRatio - 1.5) < 0.01);
  });
});

describe("Phase alignment engine: clean impulses & sub-sample accuracy", () => {
  it("recovers exact positive, negative, and fractional sub-sample delays", () => {
    const sr = 48000;
    const n = 24000; // 0.5 s
    const rng = createRng(7);
    const ref = new Float32Array(n);
    for (let i = 1000; i < n - 1000; i++) {
      ref[i] = randn(rng) * 0.35;
    }

    // Positive fractional lag (+24.35 samples, normal polarity)
    const tgtPos = delaySignal(ref, 24.35, 1.0);
    const resPos = analyzePhase(ref, tgtPos, { sampleRate: sr, preset: "full" });
    assert.ok(
      Math.abs(resPos.lagSamplesExact - 24.35) < 0.15,
      `Expected ~24.35 samples, got ${resPos.lagSamplesExact}`
    );
    assert.equal(resPos.lagSamples, 24);
    assert.equal(resPos.recommendedPolarity, 1);
    assert.equal(resPos.polarityLabel, "0°");
    assert.equal(resPos.confidenceLevel, "high");

    // Negative lag (-42 samples, inverted polarity 180 deg)
    const tgtNeg = delaySignal(ref, -42, -1.0);
    const resNeg = analyzePhase(ref, tgtNeg, { sampleRate: sr, preset: "full" });
    assert.ok(
      Math.abs(resNeg.lagSamplesExact - -42) < 0.15,
      `Expected ~-42 samples, got ${resNeg.lagSamplesExact}`
    );
    assert.equal(resNeg.lagSamples, -42);
    assert.equal(resNeg.recommendedPolarity, -1);
    assert.equal(resNeg.polarityLabel, "180°");
    assert.equal(resNeg.confidenceLevel, "high");
  });
});

describe("Phase alignment engine: realistic noisy multi-mic studio fixtures", () => {
  it("(a) Snare Top + Inverted Snare Bottom with heavy hi-hat and cymbal bleed", () => {
    const sr = 48000;
    const seconds = 4;
    const n = sr * seconds;
    const rng = createRng(202601);

    const snareShell = new Float32Array(n);
    const snareWires = new Float32Array(n);
    const hihatSource = new Float32Array(n);

    // 7 snare hits across 4 seconds: damped 195 Hz shell + 340 Hz overtone + transient crack
    for (let h = 0; h < 7; h++) {
      const onset = Math.floor((0.35 + h * 0.5) * sr);
      for (let i = 0; i < Math.floor(0.28 * sr) && onset + i < n; i++) {
        const t = i / sr;
        const body =
          0.75 * Math.exp(-t / 0.045) * Math.sin(2 * Math.PI * 195 * t) +
          0.35 * Math.exp(-t / 0.028) * Math.sin(2 * Math.PI * 340 * t) +
          0.55 * Math.exp(-t / 0.004) * randn(rng);
        snareShell[onset + i] += body;
        snareWires[onset + i] += 0.45 * Math.exp(-t / 0.095) * randn(rng);
      }
    }

    // Continuous loud 8th-note hi-hat + bright cymbal wash (3.5 kHz - 14 kHz)
    for (let h = 0; h < 15; h++) {
      const onset = Math.floor((0.1 + h * 0.25) * sr);
      for (let i = 0; i < Math.floor(0.22 * sr) && onset + i < n; i++) {
        const t = i / sr;
        hihatSource[onset + i] += 1.4 * Math.exp(-t / 0.065) * randn(rng);
      }
    }
    const brightHat = onePoleHighpass(onePoleHighpass(hihatSource, 3800, sr), 3200, sr);
    const wireBuzz = onePoleHighpass(snareWires, 1800, sr);

    // True snare bottom lag: +14.4 samples (~0.30 ms, ~10.3 cm shell depth), inverted polarity (-1)
    // Hi-hat bleed arrives at a DIFFERENT delay (+195 samples / ~4.06 ms) on snare bottom!
    const trueSnareLag = 14.4;
    const delayedShellBottom = delaySignal(snareShell, trueSnareLag, -0.82);
    const delayedHatBottom = delaySignal(brightHat, 195, 0.95);

    const snareTop = new Float32Array(n);
    const snareBottom = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      // Heavy hi-hat bleed on BOTH mics + room noise + bright wire buzz unique to bottom
      snareTop[i] = snareShell[i] + 1.25 * brightHat[i] + 0.015 * randn(rng);
      snareBottom[i] = delayedShellBottom[i] + 0.55 * wireBuzz[i] + delayedHatBottom[i] + 0.015 * randn(rng);
    }

    const res = analyzePhase(snareTop, snareBottom, { sampleRate: sr, preset: "snare" });
    assert.ok(
      Math.abs(res.lagSamplesExact - trueSnareLag) <= 0.6,
      `Snare preset should recover ~${trueSnareLag} samples despite heavy hi-hat bleed, got ${res.lagSamplesExact} (PSR=${res.diagnostics.psr})`
    );
    assert.equal(res.recommendedPolarity, -1, "Snare bottom must recommend 180 deg polarity flip");
    assert.equal(res.polarityLabel, "180°");
    assert.equal(res.confidenceLevel, "high");
    assert.ok(res.inBandSumGainDb > 3.0, `Expected > +3 dB snare body gain, got ${res.inBandSumGainDb} dB`);

    // Prove why preset filtering matters: naive wideband analysis locks onto hi-hat bleed at +195 samples
    const naiveWideband = analyzePhase(snareTop, snareBottom, { sampleRate: sr, preset: "full" });
    assert.ok(
      Math.abs(naiveWideband.lagSamples - 195) <= 2,
      `Expected naive wideband to lock onto loud hi-hat bleed at +195, got ${naiveWideband.lagSamples}`
    );
  });

  it("(b) Kick In + Kick Out with resonant front-head sub resonance and room noise", () => {
    const sr = 48000;
    const seconds = 4;
    const n = sr * seconds;
    const rng = createRng(202602);

    const kickCore = new Float32Array(n);
    const beaterClick = new Float32Array(n);
    const frontHeadSub = new Float32Array(n);

    // 6 kick hits: pitch-dropping 133 -> 58 Hz drum body + beater transient + 56 Hz resonant front head
    for (let h = 0; h < 6; h++) {
      const onset = Math.floor((0.3 + h * 0.6) * sr);
      let phase = 0;
      for (let i = 0; i < Math.floor(0.35 * sr) && onset + i < n; i++) {
        const t = i / sr;
        const freq = 58 + 75 * Math.exp(-t / 0.022);
        phase += (2 * Math.PI * freq) / sr;
        kickCore[onset + i] += 0.85 * Math.exp(-t / 0.09) * Math.sin(phase);
        beaterClick[onset + i] += 0.7 * Math.exp(-t / 0.005) * randn(rng);
        frontHeadSub[onset + i] += 0.45 * Math.exp(-t / 0.22) * Math.sin(2 * Math.PI * 56 * t);
      }
    }

    const clickHigh = onePoleHighpass(beaterClick, 1200, sr);
    const cymbalBleed = onePoleHighpass(
      Float32Array.from({ length: n }, () => randn(rng) * 0.35),
      2500,
      sr
    );

    // Kick Out is ~40 cm behind Kick In: +56 samples (~1.17 ms), normal polarity (+1),
    // heavier resonant front-head sub boom, less beater click, plus overhead/room noise.
    const trueKickLag = 56;
    const kickOutDirect = delaySignal(kickCore, trueKickLag, 0.78);
    const kickOutRes = delaySignal(frontHeadSub, trueKickLag, 0.85);

    const kickIn = new Float32Array(n);
    const kickOut = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      kickIn[i] = kickCore[i] + 0.65 * clickHigh[i] + 0.12 * cymbalBleed[i] + 0.015 * randn(rng);
      kickOut[i] = kickOutDirect[i] + kickOutRes[i] + 0.35 * cymbalBleed[i] + 0.025 * randn(rng);
    }

    const res = analyzePhase(kickIn, kickOut, { sampleRate: sr, preset: "kick" });
    assert.ok(
      Math.abs(res.lagSamplesExact - trueKickLag) <= 1.0,
      `Kick preset should recover ~${trueKickLag} samples, got ${res.lagSamplesExact}`
    );
    assert.equal(res.recommendedPolarity, 1);
    assert.equal(res.lowConfidence, false);
    assert.ok(res.alignedCorrelation > 0.75, `Expected strong aligned correlation, got ${res.alignedCorrelation}`);

    // Also verify low-pass filter group-delay physics: when Kick Out passes through a heavy 95 Hz
    // 1-pole LPF (adding ~14 samples of low-end phase lag), the detected offset maximizes in-band sum!
    const lpfSub = onePoleLowpass(kickCore, 95, sr);
    const kickOutLpf = new Float32Array(n);
    const dCore = delaySignal(kickCore, trueKickLag, 0.75);
    const dSub = delaySignal(lpfSub, trueKickLag, 0.55);
    for (let i = 0; i < n; i++) kickOutLpf[i] = dCore[i] + dSub[i] + 0.02 * randn(rng);

    const lpfRes = analyzePhase(kickCore, kickOutLpf, { sampleRate: sr, preset: "kick" });
    assert.ok(lpfRes.lagSamplesExact > trueKickLag + 8 && lpfRes.lagSamplesExact < trueKickLag + 20);
    assert.ok(lpfRes.alignedCorrelation > 0.98, `Expected optimal low-end phase lock > 0.98, got ${lpfRes.alignedCorrelation}`);
  });

  it("(c) Bass DI + delayed Bass Amp with harmonic distortion", () => {
    const sr = 48000;
    const seconds = 4;
    const n = sr * seconds;
    const rng = createRng(202603);

    // Plucked electric bass groove (E1, G1, A1, B1, D2, E2)
    const notes = [41.2, 49.0, 55.0, 61.74, 73.42, 82.41, 55.0, 41.2];
    const bassDi = new Float32Array(n);

    for (let idx = 0; idx < notes.length; idx++) {
      const f0 = notes[idx];
      const onset = Math.floor((0.15 + idx * 0.45) * sr);
      const dur = Math.floor(0.42 * sr);
      for (let i = 0; i < dur && onset + i < n; i++) {
        const t = i / sr;
        const env = Math.min(1, t / 0.008) * Math.exp(-t / 0.28);
        const pluck =
          0.7 * Math.sin(2 * Math.PI * f0 * t) +
          0.35 * Math.sin(2 * Math.PI * 2 * f0 * t + 0.2) +
          0.2 * Math.sin(2 * Math.PI * 3 * f0 * t) +
          0.1 * Math.exp(-t / 0.012) * randn(rng);
        bassDi[onset + i] += env * pluck;
      }
    }

    // Bass amp: delayed by +118 samples (~2.46 ms), asymmetric tube overdrive generating
    // heavy 2nd/3rd/5th harmonics, cabinet LPF (~2.4 kHz), and room noise
    const trueAmpLag = 118;
    const delayedDi = delaySignal(bassDi, trueAmpLag, 1.0);
    const driven = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = delayedDi[i] * 3.4 + 0.12; // asymmetric bias + hard overdrive
      driven[i] = Math.tanh(x) - Math.tanh(0.12);
    }
    const cabFiltered = onePoleLowpass(driven, 2400, sr);
    const bassAmp = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      bassAmp[i] = cabFiltered[i] + 0.02 * randn(rng);
    }

    const res = analyzePhase(bassDi, bassAmp, { sampleRate: sr, preset: "bass" });
    assert.ok(
      Math.abs(res.lagSamplesExact - trueAmpLag) <= 2.5,
      `Bass preset should recover ~${trueAmpLag} samples through overdrive, got ${res.lagSamplesExact}`
    );
    assert.equal(res.recommendedPolarity, 1);
    assert.equal(res.lowConfidence, false);
    assert.ok(res.confidence >= 0.5, `Expected confidence >= 0.5, got ${res.confidence}`);
  });

  it("(d) Close Mic + Distant Room Mic with heavy decaying reverb tail", () => {
    const sr = 48000;
    const seconds = 4;
    const n = sr * seconds;
    const rng = createRng(202604);

    // Dry percussive guitar / live drum room hits
    const closeMic = new Float32Array(n);
    for (let h = 0; h < 6; h++) {
      const onset = Math.floor((0.25 + h * 0.58) * sr);
      for (let i = 0; i < Math.floor(0.18 * sr) && onset + i < n; i++) {
        const t = i / sr;
        const burst =
          0.6 * Math.exp(-t / 0.035) * Math.sin(2 * Math.PI * (220 + (h % 3) * 110) * t) +
          0.65 * Math.exp(-t / 0.015) * randn(rng);
        closeMic[onset + i] += burst;
      }
    }
    const dryBand = onePoleLowpass(onePoleHighpass(closeMic, 90, sr), 6000, sr);

    // Room mic: direct arrival at +412 samples (~8.58 ms, ~2.95 m away),
    // followed by 60 dense early + late reflections decaying over 0.7 s (reverb dominates RMS!)
    const trueRoomLag = 412;
    const roomMic = new Float32Array(n);
    const direct = delaySignal(dryBand, trueRoomLag, 0.55);
    for (let i = 0; i < n; i++) roomMic[i] = direct[i];

    // Add dense multi-tap room reverb tail after direct arrival
    for (let tap = 0; tap < 65; tap++) {
      const tapDelayMs = 11 + tap * 7.5 + rng() * 5.0; // starts after direct arrival
      const tapSamples = trueRoomLag + Math.round((tapDelayMs / 1000) * sr);
      const decay = Math.exp(-tapDelayMs / 180) * 0.22;
      const sign = rng() > 0.5 ? 1 : -1;
      for (let i = tapSamples; i < n; i++) {
        roomMic[i] += sign * decay * dryBand[i - tapSamples];
      }
    }
    // Slight high-frequency air damping + room floor noise
    const roomDamped = onePoleLowpass(roomMic, 5200, sr);
    for (let i = 0; i < n; i++) {
      roomDamped[i] += 0.015 * randn(rng);
    }

    const res = analyzePhase(dryBand, roomDamped, { sampleRate: sr, preset: "room" });
    assert.ok(
      Math.abs(res.lagSamplesExact - trueRoomLag) <= 2.0,
      `Room preset should recover direct arrival ~${trueRoomLag} samples through dense reverb, got ${res.lagSamplesExact} (PSR=${res.diagnostics.psr})`
    );
    assert.equal(res.recommendedPolarity, 1);
    assert.equal(res.lowConfidence, false);
    assert.ok(res.diagnostics.psr > 8, `Expected strong GCC-PHAT PSR > 8, got ${res.diagnostics.psr}`);
  });

  it("(e) Intentionally uncorrelated / low-confidence pair honestly warns 'low confidence - use your ears'", () => {
    const sr = 48000;
    const seconds = 3;
    const n = sr * seconds;
    const rngA = createRng(9001);
    const rngB = createRng(9002);

    // Two completely independent tracks: a kick pattern vs an unrelated snare/noise track
    const trackA = new Float32Array(n);
    const trackB = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      trackA[i] = randn(rngA) * 0.25;
      trackB[i] = randn(rngB) * 0.25;
    }
    // Add unrelated bursts at different timings so it resembles real uncorrelated stems
    for (let h = 0; h < 5; h++) {
      const oA = Math.floor((0.2 + h * 0.55) * sr);
      const oB = Math.floor((0.41 + h * 0.47) * sr);
      for (let i = 0; i < 4000; i++) {
        const t = i / sr;
        if (oA + i < n) trackA[oA + i] += 0.8 * Math.exp(-t / 0.03) * Math.sin(2 * Math.PI * 160 * t);
        if (oB + i < n) trackB[oB + i] += 0.8 * Math.exp(-t / 0.03) * Math.sin(2 * Math.PI * 285 * t);
      }
    }

    const res = analyzePhase(trackA, trackB, { sampleRate: sr, preset: "full" });
    assert.equal(res.lowConfidence, true, `Expected lowConfidence=true, got confidence=${res.confidence} (PSR=${res.diagnostics.psr})`);
    assert.equal(res.confidenceLevel, "low");
    assert.ok(res.confidence < 0.38, `Expected confidence < 0.38, got ${res.confidence}`);
    assert.ok(
      res.warning && /low confidence/i.test(res.warning) && /use your ears/i.test(res.warning),
      `Expected honest 'low confidence ... use your ears' warning, got: ${res.warning}`
    );

    // Also check silent track guard
    const silentRes = analyzePhase(trackA, new Float32Array(n), { sampleRate: sr });
    assert.equal(silentRes.lowConfidence, true);
    assert.ok(/use your ears/i.test(silentRes.warning));

    // Also check heavily buried low-SNR signal (-24 dB shared signal under uncorrelated room noise)
    const buriedB = new Float32Array(n);
    const quietShared = delaySignal(trackA, 65, 0.06); // ~ -24 dB below noise
    for (let i = 0; i < n; i++) buriedB[i] = trackB[i] + quietShared[i];
    const buriedRes = analyzePhase(trackA, buriedB, { sampleRate: sr, preset: "full" });
    assert.equal(
      buriedRes.lowConfidence,
      true,
      `Expected heavily buried -24 dB signal to warn low confidence, got conf=${buriedRes.confidence}`
    );
  });

  it("(g) Guitar Amp Close Mic + Ribbon / Off-Axis Mic with cabinet breakup (guitar preset)", () => {
    const sr = 48000;
    const n = sr * 3;
    const rng = createRng(202607);

    // Crunchy midrange guitar chord strums
    const dryStrum = new Float32Array(n);
    const freqs = [146.83, 220.0, 293.66, 369.99, 440.0]; // D major power/open chord
    for (let s = 0; s < 5; s++) {
      const onset = Math.floor((0.15 + s * 0.55) * sr);
      for (let i = 0; i < Math.floor(0.45 * sr) && onset + i < n; i++) {
        const t = i / sr;
        let v = 0;
        for (let k = 0; k < freqs.length; k++) {
          v += Math.sin(2 * Math.PI * freqs[k] * t + k * 0.4) * Math.exp(-t / 0.22);
        }
        dryStrum[onset + i] += 0.25 * v + 0.15 * Math.exp(-t / 0.01) * randn(rng);
      }
    }
    const driven = Float32Array.from(dryStrum, (x) => Math.tanh(x * 2.5));
    const close57 = onePoleLowpass(onePoleHighpass(driven, 110, sr), 4200, sr);
    // Ribbon mic placed 22 cm farther back (+30.7 samples) with darker voicing + room floor
    const trueLag = 30.7;
    const ribbonRaw = delaySignal(onePoleLowpass(driven, 2600, sr), trueLag, 0.85);
    const ribbon = new Float32Array(n);
    for (let i = 0; i < n; i++) ribbon[i] = ribbonRaw[i] + 0.02 * randn(rng);

    const res = analyzePhase(close57, ribbon, { sampleRate: sr, preset: "guitar" });
    assert.ok(
      Math.abs(res.lagSamplesExact - trueLag) <= 2.5,
      `Guitar preset should recover ~${trueLag} samples (within mic-voicing group delay), got ${res.lagSamplesExact}`
    );
    assert.equal(res.recommendedPolarity, 1);
    assert.equal(res.lowConfidence, false);
  });

  it("(f) End-to-end analyzeWavPair works on 24-bit WAV buffers and catches sample-rate mismatch", () => {
    const sr = 48000;
    const rng = createRng(555);
    const ref = new Float32Array(sr);
    for (let i = 1000; i < sr - 1000; i++) ref[i] = randn(rng) * 0.4;
    const tgt = delaySignal(ref, 73, -1);

    const wavRef = encodeWav(ref, { sampleRate: sr, bitDepth: 24 });
    const wavTgt = encodeWav(tgt, { sampleRate: sr, bitDepth: 24 });

    const out = analyzeWavPair(wavRef, wavTgt, { preset: "full" });
    assert.equal(out.reference.bitDepth, 24);
    assert.equal(out.target.bitDepth, 24);
    assert.equal(out.analysis.lagSamples, 73);
    assert.equal(out.analysis.recommendedPolarity, -1);
    assert.equal(out.analysis.confidenceLevel, "high");

    const wav441 = encodeWav(tgt, { sampleRate: 44100, bitDepth: 16 });
    assert.throws(() => analyzeWavPair(wavRef, wav441), /Sample rate mismatch/i);
  });
});
