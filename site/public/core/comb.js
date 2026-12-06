/**
 * Acoustic geometry, 3:1 rule bleed analysis, and comb-filter transfer function modeling.
 * Zero external dependencies. All physical distances internally in meters unless noted.
 */

export const DEFAULT_TEMPERATURE_C = 20;
export const DEFAULT_SAMPLE_RATES = [44100, 48000, 88200, 96000];
const MIN_MAGNITUDE = 1e-4; // -80 dB plot floor for exact cancellation nulls

/**
 * Dry-air speed of sound in meters per second as a function of room temperature (Celsius).
 * Standard linear studio approximation: c = 331.3 + 0.606 * T_c (~343.42 m/s at 20 C).
 * @param {number} [temperatureC=20]
 * @returns {number}
 */
export function speedOfSound(temperatureC = DEFAULT_TEMPERATURE_C) {
  const t = Number.isFinite(temperatureC) ? temperatureC : DEFAULT_TEMPERATURE_C;
  return 331.3 + 0.606 * t;
}

/**
 * Convert distance in meters to acoustic propagation delay in milliseconds and samples.
 * @param {number} distanceMeters
 * @param {{ sampleRate?: number, temperatureC?: number, referenceSampleRates?: number[] }} [options]
 */
export function distanceToDelay(distanceMeters, options = {}) {
  const sampleRate = options.sampleRate ?? 48000;
  const temperatureC = options.temperatureC ?? DEFAULT_TEMPERATURE_C;
  const rates = options.referenceSampleRates ?? DEFAULT_SAMPLE_RATES;
  const c = speedOfSound(temperatureC);
  const delaySeconds = distanceMeters / c;
  const delayMs = delaySeconds * 1000;
  const delaySamples = delaySeconds * sampleRate;

  /** @type {Record<number, number>} */
  const samplesByRate = {};
  for (const r of rates) {
    samplesByRate[r] = Number((delaySeconds * r).toFixed(2));
  }

  return {
    distanceMeters,
    distanceCm: distanceMeters * 100,
    distanceInches: (distanceMeters * 100) / 2.54,
    speedOfSoundMps: c,
    temperatureC,
    delaySeconds,
    delayMs,
    sampleRate,
    delaySamples,
    samplesByRate,
  };
}

/**
 * Convert a delay in milliseconds into distance (m, cm, in) and samples.
 * @param {number} delayMs
 * @param {{ sampleRate?: number, temperatureC?: number }} [options]
 */
export function delayMsToDistance(delayMs, options = {}) {
  const sampleRate = options.sampleRate ?? 48000;
  const temperatureC = options.temperatureC ?? DEFAULT_TEMPERATURE_C;
  const c = speedOfSound(temperatureC);
  const delaySeconds = delayMs / 1000;
  const distanceMeters = delaySeconds * c;
  return {
    delayMs,
    delaySeconds,
    sampleRate,
    delaySamples: delaySeconds * sampleRate,
    speedOfSoundMps: c,
    temperatureC,
    distanceMeters,
    distanceCm: distanceMeters * 100,
    distanceInches: (distanceMeters * 100) / 2.54,
  };
}

/**
 * Generate logarithmically spaced frequencies between minHz and maxHz (inclusive).
 * @param {number} [minHz=20]
 * @param {number} [maxHz=20000]
 * @param {number} [numPoints=256]
 * @returns {Float64Array}
 */
export function logFrequencyGrid(minHz = 20, maxHz = 20000, numPoints = 256) {
  const count = Math.max(2, Math.floor(numPoints));
  const lo = Math.max(1, minHz);
  const hi = Math.max(lo * 1.01, maxHz);
  const out = new Float64Array(count);
  const logLo = Math.log10(lo);
  const logHi = Math.log10(hi);
  const step = (logHi - logLo) / (count - 1);
  for (let i = 0; i < count; i++) {
    out[i] = Math.pow(10, logLo + i * step);
  }
  return out;
}

/**
 * Compute exact comb-filter notches, peaks, ripple severity, and 20 Hz - 20 kHz
 * magnitude response for both 0 deg (normal) and 180 deg (inverted) polarity.
 *
 * Transfer function relative to direct signal:
 *   H(f) = 1 + p * g * exp(-j * 2 * pi * f * dt)
 * where p is +1 (0 deg) or -1 (180 deg), g >= 0 is delayed signal amplitude ratio,
 * and dt = |delayMs| / 1000 seconds.
 *
 * @param {{
 *   delayMs: number,
 *   bleedGain?: number,
 *   bleedGainDb?: number,
 *   minHz?: number,
 *   maxHz?: number,
 *   numPoints?: number,
 *   maxNotchesListed?: number,
 * }} params
 */
export function computeCombFilter(params) {
  const delayMs = Number.isFinite(params.delayMs) ? params.delayMs : 0;
  const dt = Math.abs(delayMs) / 1000;
  const g =
    params.bleedGain !== undefined
      ? Math.max(0, params.bleedGain)
      : params.bleedGainDb !== undefined
        ? Math.pow(10, params.bleedGainDb / 20)
        : 1.0;

  const minHz = params.minHz ?? 20;
  const maxHz = params.maxHz ?? 20000;
  const numPoints = params.numPoints ?? 256;
  const maxListed = params.maxNotchesListed ?? 24;

  const frequencies = logFrequencyGrid(minHz, maxHz, numPoints);
  const magnitudeDb0 = new Float64Array(frequencies.length);
  const magnitudeDb180 = new Float64Array(frequencies.length);

  for (let i = 0; i < frequencies.length; i++) {
    const f = frequencies[i];
    const cosTerm = Math.cos(2 * Math.PI * f * dt);
    const mag0 = Math.sqrt(Math.max(0, 1 + g * g + 2 * g * cosTerm));
    const mag180 = Math.sqrt(Math.max(0, 1 + g * g - 2 * g * cosTerm));
    magnitudeDb0[i] = 20 * Math.log10(Math.max(mag0, MIN_MAGNITUDE));
    magnitudeDb180[i] = 20 * Math.log10(Math.max(mag180, MIN_MAGNITUDE));
  }

  /** @type {number[]} */
  const notches0Hz = [];
  /** @type {number[]} */
  const peaks0Hz = [];
  /** @type {number[]} */
  const notches180Hz = [];
  /** @type {number[]} */
  const peaks180Hz = [];

  if (dt > 1e-7) {
    const fundamentalNotchHz = 1 / (2 * dt);
    const notchSpacingHz = 1 / dt;

    // 0 deg: notches at (2n - 1) / (2 * dt), peaks at m / dt (m >= 1)
    for (let n = 1; notches0Hz.length < maxListed; n++) {
      const f = (2 * n - 1) * fundamentalNotchHz;
      if (f > maxHz) break;
      if (f >= minHz) notches0Hz.push(Number(f.toFixed(2)));
    }
    for (let m = 1; peaks0Hz.length < maxListed; m++) {
      const f = m * notchSpacingHz;
      if (f > maxHz) break;
      if (f >= minHz) peaks0Hz.push(Number(f.toFixed(2)));
    }

    // 180 deg: notches at m / dt (plus low-end rolloff toward DC), peaks at (2n - 1) / (2 * dt)
    for (let m = 1; notches180Hz.length < maxListed; m++) {
      const f = m * notchSpacingHz;
      if (f > maxHz) break;
      if (f >= minHz) notches180Hz.push(Number(f.toFixed(2)));
    }
    for (let n = 1; peaks180Hz.length < maxListed; n++) {
      const f = (2 * n - 1) * fundamentalNotchHz;
      if (f > maxHz) break;
      if (f >= minHz) peaks180Hz.push(Number(f.toFixed(2)));
    }
  }

  const peakBoostDb = 20 * Math.log10(1 + g);
  const notchDepthDb = Math.abs(1 - g) <= MIN_MAGNITUDE ? -80 : 20 * Math.log10(Math.abs(1 - g));
  const rippleDb = peakBoostDb - notchDepthDb;

  let severity = "negligible";
  if (dt > 1e-7) {
    if (rippleDb >= 12) severity = "severe";
    else if (rippleDb >= 6) severity = "moderate";
    else if (rippleDb >= 2) severity = "mild";
  }

  return {
    delayMs,
    delaySeconds: dt,
    bleedGain: g,
    bleedGainDb: g > 0 ? 20 * Math.log10(g) : -Infinity,
    firstNotch0Hz: dt > 1e-7 ? 1 / (2 * dt) : null,
    notchSpacingHz: dt > 1e-7 ? 1 / dt : null,
    notches0Hz,
    peaks0Hz,
    notches180Hz,
    peaks180Hz,
    peakBoostDb,
    notchDepthDb,
    rippleDb,
    severity,
    response: {
      frequencies: Array.from(frequencies),
      magnitudeDb0: Array.from(magnitudeDb0),
      magnitudeDb180: Array.from(magnitudeDb180),
    },
  };
}

/**
 * Compute combined 20 Hz - 20 kHz magnitude response for 2 or more microphones summing one source.
 * @param {Array<{ delaySeconds: number, gain: number, polarity?: 1 | -1 }>} paths
 * @param {{ minHz?: number, maxHz?: number, numPoints?: number }} [options]
 */
export function computeMultiMicResponse(paths, options = {}) {
  const minHz = options.minHz ?? 20;
  const maxHz = options.maxHz ?? 20000;
  const numPoints = options.numPoints ?? 256;
  const frequencies = logFrequencyGrid(minHz, maxHz, numPoints);
  const magnitudeDb = new Float64Array(frequencies.length);

  if (!paths.length) {
    return { frequencies: Array.from(frequencies), magnitudeDb: Array.from(magnitudeDb) };
  }

  const refDelay = paths[0].delaySeconds;
  const refGain = Math.max(1e-9, Math.abs(paths[0].gain || 1));

  for (let i = 0; i < frequencies.length; i++) {
    const f = frequencies[i];
    let re = 0;
    let im = 0;
    for (let m = 0; m < paths.length; m++) {
      const p = paths[m].polarity === -1 ? -1 : 1;
      const g = (paths[m].gain ?? 1) / refGain;
      const dt = paths[m].delaySeconds - refDelay;
      const angle = -2 * Math.PI * f * dt;
      re += p * g * Math.cos(angle);
      im += p * g * Math.sin(angle);
    }
    const mag = Math.hypot(re, im);
    magnitudeDb[i] = 20 * Math.log10(Math.max(mag, MIN_MAGNITUDE));
  }

  return {
    frequencies: Array.from(frequencies),
    magnitudeDb: Array.from(magnitudeDb),
  };
}

/**
 * Analyze a 2D studio mic placement with one primary acoustic source and 2 to 4 microphones.
 * Calculates distances, path-length deltas, sample/ms delays, 3:1 rule bleed ratios,
 * individual pair comb filters (0 deg and 180 deg), and combined multi-mic response.
 *
 * @param {{
 *   source: { x: number, y: number, label?: string },
 *   mics: Array<{ id?: string, label?: string, x: number, y: number, gainDb?: number, polarity?: 1 | -1 }>,
 *   referenceIndex?: number,
 *   temperatureC?: number,
 *   sampleRate?: number,
 *   modelInverseSquare?: boolean,
 *   numPoints?: number,
 * }} config
 */
export function analyzeMicPlacement(config) {
  const { source, mics } = config;
  if (!source || !Number.isFinite(source.x) || !Number.isFinite(source.y)) {
    throw new Error("analyzeMicPlacement requires a source with finite x and y coordinates (meters)");
  }
  if (!Array.isArray(mics) || mics.length < 2) {
    throw new Error("analyzeMicPlacement requires at least 2 microphones");
  }

  const refIdx = Math.max(0, Math.min(mics.length - 1, config.referenceIndex ?? 0));
  const temperatureC = config.temperatureC ?? DEFAULT_TEMPERATURE_C;
  const sampleRate = config.sampleRate ?? 48000;
  const modelInverseSquare = config.modelInverseSquare !== false;
  const numPoints = config.numPoints ?? 256;
  const c = speedOfSound(temperatureC);

  const refMic = mics[refIdx];
  const refDist = Math.hypot(refMic.x - source.x, refMic.y - source.y);
  const safeRefDist = Math.max(refDist, 0.01);

  const micMetrics = mics.map((mic, index) => {
    const distanceMeters = Math.hypot(mic.x - source.x, mic.y - source.y);
    const safeDist = Math.max(distanceMeters, 0.01);
    const deltaMeters = distanceMeters - refDist;
    const micSpacingMeters = Math.hypot(mic.x - refMic.x, mic.y - refMic.y);
    const delayInfo = distanceToDelay(deltaMeters, { sampleRate, temperatureC });

    // Natural inverse-square attenuation relative to reference mic (dB)
    const naturalBleedDb = 20 * Math.log10(safeRefDist / safeDist);
    const userGainDb = Number.isFinite(mic.gainDb) ? mic.gainDb : 0;
    const effectiveGainDb = modelInverseSquare ? naturalBleedDb + userGainDb : userGainDb;
    const effectiveGainLinear = Math.pow(10, effectiveGainDb / 20);
    const polarity = mic.polarity === -1 ? -1 : 1;

    // 3:1 rule: inter-mic spacing compared to reference close-mic distance
    const threeToOneRatio = index === refIdx ? null : micSpacingMeters / safeRefDist;
    const sourceDistanceRatio = index === refIdx ? 1 : safeDist / safeRefDist;
    const passesThreeToOne = index === refIdx ? null : threeToOneRatio >= 3;

    const pairComb =
      index === refIdx
        ? null
        : computeCombFilter({
            delayMs: delayInfo.delayMs,
            bleedGain: effectiveGainLinear,
            numPoints,
          });

    return {
      index,
      id: mic.id ?? `mic-${index + 1}`,
      label: mic.label ?? `Mic ${index + 1}`,
      x: mic.x,
      y: mic.y,
      isReference: index === refIdx,
      polarity,
      distanceMeters,
      distanceCm: distanceMeters * 100,
      distanceInches: (distanceMeters * 100) / 2.54,
      deltaMeters,
      deltaCm: deltaMeters * 100,
      deltaInches: (deltaMeters * 100) / 2.54,
      micSpacingMeters,
      micSpacingCm: micSpacingMeters * 100,
      delayMs: delayInfo.delayMs,
      delaySeconds: delayInfo.delaySeconds,
      delaySamples: delayInfo.delaySamples,
      samplesByRate: delayInfo.samplesByRate,
      naturalBleedDb,
      userGainDb,
      effectiveGainDb,
      effectiveGainLinear,
      threeToOneRatio,
      sourceDistanceRatio,
      passesThreeToOne,
      comb: pairComb,
    };
  });

  // Combined frequency response of all mics (with their current polarities)
  const combinedPaths = micMetrics.map((m) => ({
    delaySeconds: m.distanceMeters / c,
    gain: m.effectiveGainLinear,
    polarity: m.polarity,
  }));
  // Re-order so reference mic is index 0 in computeMultiMicResponse
  const orderedPaths = [
    combinedPaths[refIdx],
    ...combinedPaths.filter((_, idx) => idx !== refIdx),
  ];
  const combinedResponse = computeMultiMicResponse(orderedPaths, { numPoints });

  // Also compute primary pair (reference vs first non-reference mic) 0 deg vs 180 deg comparison
  const primarySecondary = micMetrics.find((m) => !m.isReference) ?? null;

  return {
    temperatureC,
    speedOfSoundMps: c,
    sampleRate,
    modelInverseSquare,
    source: {
      x: source.x,
      y: source.y,
      label: source.label ?? "Source",
    },
    referenceIndex: refIdx,
    mics: micMetrics,
    primaryPairComb: primarySecondary ? primarySecondary.comb : null,
    combinedResponse,
  };
}
