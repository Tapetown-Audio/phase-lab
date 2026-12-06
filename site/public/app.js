import {
  ANALYSIS_PRESETS,
  analyzePhase,
  readWavFileWindow,
  shiftSignal,
  computeCombFilter,
  analyzeMicPlacement,
  speedOfSound,
} from "./core/index.js";

const SVG_NS = "http://www.w3.org/2000/svg";

const PRESET_SHORT_BAND = {
  snare: "120-1000 Hz / +/-25 ms",
  kick: "35-400 Hz / +/-30 ms",
  bass: "40-750 Hz / +/-35 ms",
  guitar: "80-4000 Hz / +/-50 ms",
  room: "80-5000 Hz / +/-60 ms",
  full: "40-16000 Hz / +/-50 ms",
};

const STAGE_PRESETS = {
  snare: {
    span: 1.0,
    source: { x: 0, y: 0, label: "Snare" },
    m1: { x: 0, y: -0.08, label: "M1" },
    m2: { x: 0, y: 0.18, label: "M2" },
    polarity: -1,
    invSq: false,
  },
  kick: {
    span: 1.0,
    source: { x: -0.25, y: 0, label: "Kick" },
    m1: { x: -0.1, y: 0, label: "M1" },
    m2: { x: 0.3, y: 0, label: "M2" },
    polarity: 1,
    invSq: false,
  },
  guitarRoom: {
    span: 2.5,
    source: { x: -0.65, y: 0.2, label: "Amp" },
    m1: { x: -0.53, y: 0.2, label: "M1" },
    m2: { x: 0.55, y: -0.55, label: "M2" },
    polarity: 1,
    invSq: true,
  },
  acoustic31: {
    span: 2.5,
    source: { x: -0.45, y: 0.25, label: "Gtr 1" },
    m1: { x: -0.45, y: -0.05, label: "M1" },
    m2: { x: 0.5, y: -0.05, label: "M2" },
    polarity: 1,
    invSq: true,
  },
};

const state = {
  mode: "wav",

  // Mode 1: Real WAV Check
  presetId: "snare",
  trackA: null,
  trackB: null,
  analysis: null,
  plotView: "corr",
  auditionMode: "raw",
  auditionPlaying: false,
  auditionBuffers: null,
  auditionCtx: null,
  auditionSource: null,
  auditionStartTime: 0,
  auditionOffset: 0,

  // Mode 2: 2D Mic & Comb Lab
  stagePreset: "acoustic31",
  stageSpan: 2.5,
  stageSource: { x: -0.45, y: 0.25, label: "Gtr 1" },
  stageM1: { x: -0.45, y: -0.05, label: "M1" },
  stageM2: { x: 0.5, y: -0.05, label: "M2" },
  stagePolarity: 1,
  stageSampleRate: 48000,
  stageTempC: 20,
  stageInvSq: true,
  stageResult: null,
  draggingNode: null,

  // Pink noise comb preview
  pinkPlaying: false,
  pinkMode: "sum",
  pinkCtx: null,
  pinkNodes: null,
};

// ---------------------------------------------------------------------------
// DOM Helpers
// ---------------------------------------------------------------------------
function $(id) {
  return document.getElementById(id);
}

function svgEl(tag, attrs = {}, textContent = null) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  if (textContent !== null) {
    el.textContent = textContent;
  }
  return el;
}

function fmtSigned(val, decimals = 2) {
  const n = Number(val);
  if (!Number.isFinite(n)) return "--";
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(decimals)}`;
}

function fmtFreq(hz) {
  if (!Number.isFinite(hz) || hz <= 0) return "--";
  if (hz >= 1000) return `${(hz / 1000).toFixed(hz >= 10000 ? 1 : 2)} kHz`;
  return `${Math.round(hz)} Hz`;
}

function fmtDistCm(meters) {
  const cm = meters * 100;
  if (Math.abs(cm) >= 100) return `${meters.toFixed(2)} m`;
  return `${cm.toFixed(1)} cm`;
}

function setPressedGroup(selector, attr, activeValue) {
  document.querySelectorAll(selector).forEach((btn) => {
    const match = btn.getAttribute(attr) === String(activeValue);
    btn.setAttribute("aria-pressed", match ? "true" : "false");
  });
}

// ---------------------------------------------------------------------------
// Synthetic Demo Fixture Generator (deterministic Snare Top / Bottom + Hi-Hat)
// ---------------------------------------------------------------------------
function createRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randn(rng) {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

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

function generateDemoSnarePair() {
  const sr = 48000;
  const seconds = 4;
  const n = sr * seconds;
  const rng = createRng(202601);

  const snareShell = new Float32Array(n);
  const snareWires = new Float32Array(n);
  const hihatSource = new Float32Array(n);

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

  for (let h = 0; h < 15; h++) {
    const onset = Math.floor((0.1 + h * 0.25) * sr);
    for (let i = 0; i < Math.floor(0.22 * sr) && onset + i < n; i++) {
      const t = i / sr;
      hihatSource[onset + i] += 1.4 * Math.exp(-t / 0.065) * randn(rng);
    }
  }

  const brightHat = onePoleHighpass(onePoleHighpass(hihatSource, 3800, sr), 3200, sr);
  const wireBuzz = onePoleHighpass(snareWires, 1800, sr);

  // True snare bottom lag: +14.4 samples (~0.300 ms, ~10.3 cm), inverted polarity (-1)
  // Hi-hat bleed arrives at +195 samples (~4.06 ms) on bottom mic
  const delayedShellBottom = shiftSignal(snareShell, -14.4, -1);
  const delayedHatBottom = shiftSignal(brightHat, -195, 1);

  const snareTop = new Float32Array(n);
  const snareBottom = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    snareTop[i] = 0.48 * (snareShell[i] + 1.25 * brightHat[i] + 0.015 * randn(rng));
    snareBottom[i] =
      0.48 * (0.82 * delayedShellBottom[i] + 0.55 * wireBuzz[i] + 0.95 * delayedHatBottom[i] + 0.015 * randn(rng));
  }

  return {
    trackA: {
      name: "Demo_Snare_Top_48k24.wav (synthetic)",
      sampleRate: sr,
      bitDepth: 24,
      sourceChannels: 1,
      durationSeconds: seconds,
      analyzedSeconds: seconds,
      samples: snareTop,
    },
    trackB: {
      name: "Demo_Snare_Bot_48k24.wav (synthetic)",
      sampleRate: sr,
      bitDepth: 24,
      sourceChannels: 1,
      durationSeconds: seconds,
      analyzedSeconds: seconds,
      samples: snareBottom,
    },
  };
}

// ---------------------------------------------------------------------------
// Mode 1: WAV Loading, Analysis, Readout & Audition
// ---------------------------------------------------------------------------
function updateTrackCard(slot, track) {
  const box = $(`drop-${slot}`);
  const stateEl = $(`state-${slot}`);
  const nameEl = $(`name-${slot}`);
  const metaEl = $(`meta-${slot}`);

  if (!track) {
    box.classList.remove("is-loaded");
    stateEl.textContent = "empty";
    nameEl.textContent = "Drop WAV or click to select";
    metaEl.textContent =
      slot === "a"
        ? "e.g. Snare Top, Kick In, Bass DI, Close Mic"
        : "e.g. Snare Bottom, Kick Out, Amp Mic, Room Mic";
    return;
  }

  box.classList.add("is-loaded");
  stateEl.textContent = "loaded";
  nameEl.textContent = track.name;
  const chLabel = track.sourceChannels === 1 ? "mono" : `${track.sourceChannels}ch -> mono`;
  const srKhz = (track.sampleRate / 1000).toFixed(track.sampleRate % 1000 === 0 ? 0 : 1);
  metaEl.textContent = `${srKhz} kHz / ${track.bitDepth}-bit / ${chLabel} / ${track.durationSeconds.toFixed(1)} s (${track.analyzedSeconds.toFixed(1)} s analyzed)`;
}

function showWavError(msg) {
  const errBox = $("wav-error");
  if (!msg) {
    errBox.hidden = true;
    $("wav-error-text").textContent = "";
    return;
  }
  errBox.hidden = false;
  $("wav-error-text").textContent = msg;
}

async function handleTrackFile(slot, file) {
  if (!file) return;
  showWavError(null);
  stopWavAudition();

  try {
    const decoded = await readWavFileWindow(file, {
      startSeconds: 0,
      maxSeconds: 30,
      downmixToMono: true,
    });
    const trackObj = {
      name: file.name,
      sampleRate: decoded.sampleRate,
      bitDepth: decoded.header.bitDepth,
      sourceChannels: decoded.sourceChannels,
      durationSeconds: decoded.header.durationSeconds,
      analyzedSeconds: decoded.durationSeconds,
      samples: decoded.samples,
    };
    if (slot === "a") state.trackA = trackObj;
    else state.trackB = trackObj;

    updateTrackCard(slot, trackObj);
    updateWavButtons();

    if (state.trackA && state.trackB) {
      runWavAnalysis();
    }
  } catch (err) {
    showWavError(`Track ${slot.toUpperCase()} (${file.name}): ${err.message || "Unsupported or invalid WAV file."}`);
  }
}

function updateWavButtons() {
  const hasAny = Boolean(state.trackA || state.trackB);
  const hasBoth = Boolean(state.trackA && state.trackB);
  $("swap-tracks-btn").disabled = !hasBoth;
  $("clear-wav-btn").disabled = !hasAny;
}

function buildDawNudgeText(nudgeTargetSamples) {
  if (nudgeTargetSamples === 0) {
    return "Already sample-aligned (0 samples)";
  }
  const abs = Math.abs(nudgeTargetSamples);
  const unit = abs === 1 ? "sample" : "samples";
  if (nudgeTargetSamples < 0) {
    return `Move Track B earlier by ${abs} ${unit} (or delay Track A by ${abs})`;
  }
  return `Move Track B later by ${abs} ${unit} (or move Track A earlier by ${abs})`;
}

function runWavAnalysis() {
  showWavError(null);
  stopWavAudition();

  if (!state.trackA || !state.trackB) {
    $("wav-results").hidden = true;
    return;
  }

  if (state.trackA.sampleRate !== state.trackB.sampleRate) {
    $("wav-results").hidden = true;
    showWavError(
      `Sample rate mismatch: Track A is ${state.trackA.sampleRate} Hz and Track B is ${state.trackB.sampleRate} Hz. Resample both tracks to the same rate first.`
    );
    return;
  }

  try {
    const res = analyzePhase(state.trackA.samples, state.trackB.samples, {
      sampleRate: state.trackA.sampleRate,
      preset: state.presetId,
      temperatureC: state.stageTempC,
      curvePoints: 261,
    });
    state.analysis = res;
    prepareAuditionBuffers();
    renderWavResults();
    $("wav-results").hidden = false;
  } catch (err) {
    $("wav-results").hidden = true;
    showWavError(err.message || "Phase analysis failed.");
  }
}

function renderWavResults() {
  const res = state.analysis;
  if (!res) return;

  // Confidence badge
  const badge = $("res-confidence-badge");
  badge.className = "badge";
  if (res.confidenceLevel === "high") {
    badge.classList.add("badge-pass");
    badge.textContent = `CONFIDENCE: HIGH (${res.confidence.toFixed(2)})`;
  } else if (res.confidenceLevel === "medium") {
    badge.classList.add("badge-warn");
    badge.textContent = `CONFIDENCE: MEDIUM (${res.confidence.toFixed(2)})`;
  } else {
    badge.classList.add("badge-fail");
    badge.textContent = `CONFIDENCE: LOW (${res.confidence.toFixed(2)})`;
  }

  // Honest warning box
  const warnBox = $("res-warning-box");
  if (res.warning) {
    warnBox.hidden = false;
    warnBox.className = `notice-box ${res.lowConfidence ? "sev-fail" : "sev-warn"}`;
    $("res-warning-title").textContent = res.lowConfidence
      ? "Low confidence - use your ears"
      : "Polarity close between 0 deg and 180 deg";
    $("res-warning-text").textContent = res.warning;
  } else {
    warnBox.hidden = true;
  }

  // Lag, Time, Distance
  $("res-lag").textContent = `${fmtSigned(res.lagSamplesExact, 1)} samples (int ${fmtSigned(res.lagSamples, 0)})`;
  $("res-time").textContent = `${fmtSigned(res.delayMs, 3)} ms`;
  $("res-dist").textContent = `${Math.abs(res.distanceCm).toFixed(1)} cm / ${Math.abs(res.distanceInches).toFixed(1)} in`;

  // DAW Nudge
  $("res-nudge").textContent = buildDawNudgeText(res.nudgeTargetSamples);

  // Polarity & Sum Gain
  const polEl = $("res-polarity");
  polEl.textContent = res.invertTarget ? "180° (invert Track B)" : "0° (keep normal)";
  polEl.className = `readout-primary ${res.invertTarget ? "val-warn" : "bright"}`;

  const gainEl = $("res-gain");
  gainEl.textContent = `In-band sum gain: ${fmtSigned(res.inBandSumGainDb, 1)} dB`;
  gainEl.className = `num ${res.inBandSumGainDb >= 1.0 ? "val-pass" : "muted"}`;

  // Correlation & PSR
  $("res-corr-raw").textContent = `Raw: ${fmtSigned(res.rawCorrelation, 2)}`;
  const alignedEl = $("res-corr-aligned");
  alignedEl.textContent = `Aligned (${res.polarityLabel}): ${fmtSigned(res.alignedCorrelation, 2)}`;
  alignedEl.className = `num ${res.alignedCorrelation >= 0.45 ? "val-pass" : res.alignedCorrelation >= 0.2 ? "val-warn" : "val-fail"}`;
  $("res-psr").textContent = `PSR: ${res.diagnostics.psr.toFixed(1)} / Peak-2nd: ${res.diagnostics.peakToSecondRatio.toFixed(2)}x`;

  renderWavChart();
}

function buildPhaseReportText() {
  const res = state.analysis;
  if (!res || !state.trackA || !state.trackB) return "";
  const preset = ANALYSIS_PRESETS[res.preset];
  const lines = [
    "phase-lab Report (https://phase.tapetownstudio.com/)",
    "----------------------------------------------------",
    `Track A (Ref): ${state.trackA.name}`,
    `Track B (Tgt): ${state.trackB.name}`,
    `Sample Rate:   ${res.sampleRate} Hz`,
    `Preset / Band: ${preset.label} (${res.bandHz.lowHz}-${Math.round(res.bandHz.highHz)} Hz)`,
    `Lag:           ${fmtSigned(res.lagSamplesExact, 2)} samples (${fmtSigned(res.delayMs, 3)} ms)`,
    `Distance Eq.:  ${Math.abs(res.distanceCm).toFixed(1)} cm / ${Math.abs(res.distanceInches).toFixed(1)} in (@ ${res.temperatureC} C)`,
    `DAW Nudge:     ${buildDawNudgeText(res.nudgeTargetSamples)}`,
    `Polarity:      ${res.polarityLabel} (${res.invertTarget ? "invert Track B" : "keep normal"})`,
    `In-Band Gain:  ${fmtSigned(res.inBandSumGainDb, 2)} dB`,
    `Correlation:   Raw ${fmtSigned(res.rawCorrelation, 3)} -> Aligned ${fmtSigned(res.alignedCorrelation, 3)}`,
    `Diagnostics:   PSR ${res.diagnostics.psr.toFixed(2)}, Peak/2nd ${res.diagnostics.peakToSecondRatio.toFixed(2)}x`,
    `Confidence:    ${res.confidenceLevel.toUpperCase()} (${res.confidence.toFixed(2)})`,
  ];
  if (res.warning) {
    lines.push(`Warning:       ${res.warning}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Mode 1: Web Audio API A/B Audition Engine
// ---------------------------------------------------------------------------
function prepareAuditionBuffers() {
  const res = state.analysis;
  if (!res || !state.trackA || !state.trackB) {
    state.auditionBuffers = null;
    return;
  }
  const sr = state.trackA.sampleRate;
  const maxSamples = Math.min(state.trackA.samples.length, state.trackB.samples.length, sr * 10);
  const a = state.trackA.samples.subarray(0, maxSamples);
  const b = state.trackB.samples.subarray(0, maxSamples);
  const bAligned = shiftSignal(b, res.lagSamplesExact, res.recommendedPolarity);

  const raw = new Float32Array(maxSamples);
  const flip = new Float32Array(maxSamples);
  const aligned = new Float32Array(maxSamples);
  const soloA = new Float32Array(maxSamples);
  const soloB = new Float32Array(maxSamples);

  let peak = 1e-6;
  for (let i = 0; i < maxSamples; i++) {
    const r = a[i] + b[i];
    const f = a[i] - b[i];
    const al = a[i] + bAligned[i];
    raw[i] = r;
    flip[i] = f;
    aligned[i] = al;
    soloA[i] = a[i];
    soloB[i] = b[i];
    const m = Math.max(Math.abs(r), Math.abs(f), Math.abs(al), Math.abs(a[i]), Math.abs(b[i]));
    if (m > peak) peak = m;
  }

  // Shared peak normalization to -1.5 dBFS (0.84) so switching never clips and true gain stays audible
  const scale = 0.84 / peak;
  const fadeLen = Math.min(Math.floor(sr * 0.015), Math.floor(maxSamples / 8));
  const lists = [raw, flip, aligned, soloA, soloB];

  for (const buf of lists) {
    for (let i = 0; i < maxSamples; i++) {
      let env = 1;
      if (i < fadeLen) env = 0.5 * (1 - Math.cos((Math.PI * i) / fadeLen));
      else if (i >= maxSamples - fadeLen) {
        env = 0.5 * (1 - Math.cos((Math.PI * (maxSamples - 1 - i)) / fadeLen));
      }
      buf[i] *= scale * env;
    }
  }

  state.auditionBuffers = {
    sampleRate: sr,
    duration: maxSamples / sr,
    raw,
    flip,
    aligned,
    soloA,
    soloB,
  };
  state.auditionOffset = 0;
}

function ensureAudioContext(ctxKey) {
  if (!state[ctxKey]) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error("Web Audio API is not supported in this browser.");
    }
    state[ctxKey] = new AudioCtx();
  }
  if (state[ctxKey].state === "suspended") {
    state[ctxKey].resume();
  }
  return state[ctxKey];
}

function startWavAuditionAt(offsetSeconds = 0) {
  if (!state.auditionBuffers) return;
  const ctx = ensureAudioContext("auditionCtx");

  if (state.auditionSource) {
    try {
      state.auditionSource.stop();
      state.auditionSource.disconnect();
    } catch {
      // ignore already stopped
    }
    state.auditionSource = null;
  }

  const samples = state.auditionBuffers[state.auditionMode];
  const audioBuf = ctx.createBuffer(1, samples.length, state.auditionBuffers.sampleRate);
  audioBuf.copyToChannel(samples, 0);

  const src = ctx.createBufferSource();
  src.buffer = audioBuf;
  src.loop = true;
  src.connect(ctx.destination);

  const safeOffset = ((offsetSeconds % state.auditionBuffers.duration) + state.auditionBuffers.duration) % state.auditionBuffers.duration;
  src.start(0, safeOffset);

  state.auditionSource = src;
  state.auditionStartTime = ctx.currentTime - safeOffset;
  state.auditionPlaying = true;
  updateAuditionUi();
}

function stopWavAudition() {
  if (state.auditionSource) {
    try {
      state.auditionSource.stop();
      state.auditionSource.disconnect();
    } catch {
      // ignore
    }
    state.auditionSource = null;
  }
  if (state.auditionPlaying && state.auditionCtx && state.auditionBuffers) {
    state.auditionOffset = (state.auditionCtx.currentTime - state.auditionStartTime) % state.auditionBuffers.duration;
  }
  state.auditionPlaying = false;
  updateAuditionUi();
}

function switchAuditionMode(newMode) {
  state.auditionMode = newMode;
  setPressedGroup("[data-audition]", "data-audition", newMode);
  if (state.auditionPlaying && state.auditionCtx && state.auditionBuffers) {
    const elapsed = (state.auditionCtx.currentTime - state.auditionStartTime) % state.auditionBuffers.duration;
    startWavAuditionAt(elapsed);
  } else {
    updateAuditionUi();
  }
}

function updateAuditionUi() {
  const btn = $("audition-play-btn");
  const status = $("audition-status");
  if (!btn || !status) return;

  const modeLabels = {
    raw: "Raw Sum (Track A + Track B, 0 deg, unshifted)",
    flip: "Polarity Flip Only (Track A - Track B, 180 deg, unshifted)",
    aligned: state.analysis
      ? `Sample-Aligned Sum (${fmtSigned(state.analysis.lagSamplesExact, 1)} samp, ${state.analysis.polarityLabel})`
      : "Sample-Aligned Sum",
    soloA: "Track A Solo (Reference)",
    soloB: "Track B Solo (Target)",
  };

  if (state.auditionPlaying) {
    btn.textContent = "Stop Loop";
    btn.classList.remove("btn-primary");
    btn.classList.add("btn-playing");
    status.textContent = `Playing loop: ${modeLabels[state.auditionMode]}. Switch modes live to A/B.`;
  } else {
    btn.textContent = "Play Loop";
    btn.classList.remove("btn-playing");
    btn.classList.add("btn-primary");
    status.textContent = `Stopped (${modeLabels[state.auditionMode]}). Shared peak normalization prevents clipping while preserving sum gain differences.`;
  }
}

// ---------------------------------------------------------------------------
// Monochrome SVG Plots (Correlation Curve & 20 Hz - 20 kHz Comb Response)
// ---------------------------------------------------------------------------
function renderWavChart() {
  const svg = $("wav-chart-svg");
  const legend = $("wav-chart-legend");
  const res = state.analysis;
  if (!svg || !res) return;

  if (state.plotView === "corr") {
    legend.innerHTML =
      '<span class="legend-item"><span class="swatch"></span> GCC-PHAT (normalized)</span>' +
      '<span class="legend-item"><span class="swatch swatch-dashed"></span> NCC (in-band)</span>';
    drawCorrelationSvg(svg, res);
  } else {
    legend.innerHTML =
      '<span class="legend-item"><span class="swatch"></span> 0&deg; normal polarity</span>' +
      '<span class="legend-item"><span class="swatch swatch-dashed"></span> 180&deg; inverted polarity</span>';
    const comb = computeCombFilter({
      delayMs: Math.abs(res.delayMs),
      bleedGain: 1.0,
      minHz: 20,
      maxHz: 20000,
      numPoints: 320,
    });
    drawCombSvg(svg, comb, 1);
  }
}

function drawCorrelationSvg(svg, res) {
  svg.replaceChildren();
  const W = 780;
  const H = 260;
  const pad = { l: 52, r: 22, t: 24, b: 36 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;

  const maxMs = Math.max(1, res.maxLagMs);
  const xForMs = (ms) => pad.l + ((ms + maxMs) / (2 * maxMs)) * plotW;
  const yForVal = (v) => pad.t + ((1 - v) / 2) * plotH;

  // Grid Y (-1, -0.5, 0, +0.5, +1)
  for (const yv of [-1, -0.5, 0, 0.5, 1]) {
    const y = yForVal(yv);
    svg.appendChild(
      svgEl("line", {
        x1: pad.l,
        y1: y,
        x2: W - pad.r,
        y2: y,
        stroke: yv === 0 ? "#4a4a4a" : "#262626",
        "stroke-width": yv === 0 ? 1.2 : 1,
      })
    );
    svg.appendChild(
      svgEl(
        "text",
        {
          x: pad.l - 8,
          y: y + 4,
          fill: "#8a8a8a",
          "font-size": 11,
          "text-anchor": "end",
          "font-family": "IBM Plex Mono, monospace",
        },
        yv > 0 ? `+${yv}` : `${yv}`
      )
    );
  }

  // Grid X (-maxMs, -maxMs/2, 0, +maxMs/2, +maxMs)
  for (const frac of [-1, -0.5, 0, 0.5, 1]) {
    const ms = frac * maxMs;
    const x = xForMs(ms);
    svg.appendChild(
      svgEl("line", {
        x1: x,
        y1: pad.t,
        x2: x,
        y2: H - pad.b,
        stroke: frac === 0 ? "#4a4a4a" : "#262626",
        "stroke-width": 1,
        "stroke-dasharray": frac === 0 ? "3 3" : "",
      })
    );
    const label = frac === 0 ? "0 ms" : `${ms > 0 ? "+" : ""}${ms.toFixed(0)} ms`;
    svg.appendChild(
      svgEl(
        "text",
        {
          x,
          y: H - 12,
          fill: "#8a8a8a",
          "font-size": 11,
          "text-anchor": "middle",
          "font-family": "IBM Plex Mono, monospace",
        },
        label
      )
    );
  }

  const curve = res.curve || [];
  if (curve.length > 1) {
    let dNcc = "";
    let dPhat = "";
    for (let i = 0; i < curve.length; i++) {
      const pt = curve[i];
      const x = xForMs(pt.lagMs).toFixed(2);
      const yNcc = yForVal(pt.ncc).toFixed(2);
      const yPhat = yForVal(pt.gccPhat).toFixed(2);
      const cmd = i === 0 ? "M" : "L";
      dNcc += `${cmd}${x} ${yNcc} `;
      dPhat += `${cmd}${x} ${yPhat} `;
    }

    // Secondary comparison trace: NCC dashed #a8c7fa
    svg.appendChild(
      svgEl("path", {
        d: dNcc,
        fill: "none",
        stroke: "#a8c7fa",
        "stroke-width": 1.25,
        "stroke-dasharray": "4 3",
        "stroke-opacity": 0.85,
      })
    );

    // Primary trace: GCC-PHAT crisp solid #ffffff
    svg.appendChild(
      svgEl("path", {
        d: dPhat,
        fill: "none",
        stroke: "#ffffff",
        "stroke-width": 1.75,
      })
    );
  }

  // Peak vertical hairline & callout
  const px = xForMs(res.delayMs);
  const peakColor = res.lowConfidence ? "#e05a4f" : "#7ad696";
  svg.appendChild(
    svgEl("line", {
      x1: px,
      y1: pad.t,
      x2: px,
      y2: H - pad.b,
      stroke: peakColor,
      "stroke-width": 1.25,
      "stroke-dasharray": "2 2",
    })
  );

  const alignRight = px > W - 210;
  const labelText = `${fmtSigned(res.lagSamplesExact, 1)} samp / ${res.polarityLabel}`;
  svg.appendChild(
    svgEl(
      "text",
      {
        x: alignRight ? px - 8 : px + 8,
        y: pad.t + 14,
        fill: peakColor,
        "font-size": 12,
        "font-weight": 600,
        "text-anchor": alignRight ? "end" : "start",
        "font-family": "IBM Plex Mono, monospace",
      },
      labelText
    )
  );
}

function drawCombSvg(svg, comb, activePolarity = 1) {
  svg.replaceChildren();
  const W = 780;
  const H = 260;
  const pad = { l: 52, r: 22, t: 24, b: 36 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;

  const minHz = 20;
  const maxHz = 20000;
  const logMin = Math.log10(minHz);
  const logMax = Math.log10(maxHz);
  const xForHz = (hz) => pad.l + ((Math.log10(Math.max(minHz, Math.min(maxHz, hz))) - logMin) / (logMax - logMin)) * plotW;

  const maxDb = 8;
  const minDb = -28;
  const yForDb = (db) => {
    const c = Math.max(minDb, Math.min(maxDb, db));
    return pad.t + ((maxDb - c) / (maxDb - minDb)) * plotH;
  };

  // Horizontal dB gridlines
  for (const db of [6, 0, -6, -12, -18, -24]) {
    const y = yForDb(db);
    svg.appendChild(
      svgEl("line", {
        x1: pad.l,
        y1: y,
        x2: W - pad.r,
        y2: y,
        stroke: db === 0 ? "#4a4a4a" : "#262626",
        "stroke-width": db === 0 ? 1.2 : 1,
      })
    );
    svg.appendChild(
      svgEl(
        "text",
        {
          x: pad.l - 8,
          y: y + 4,
          fill: "#8a8a8a",
          "font-size": 11,
          "text-anchor": "end",
          "font-family": "IBM Plex Mono, monospace",
        },
        `${db > 0 ? "+" : ""}${db} dB`
      )
    );
  }

  // Octave / decade frequency gridlines
  const freqTicks = [
    [20, "20"],
    [50, "50"],
    [100, "100"],
    [200, "200"],
    [500, "500"],
    [1000, "1k"],
    [2000, "2k"],
    [5000, "5k"],
    [10000, "10k"],
    [20000, "20k"],
  ];
  for (const [hz, label] of freqTicks) {
    const x = xForHz(hz);
    svg.appendChild(
      svgEl("line", {
        x1: x,
        y1: pad.t,
        x2: x,
        y2: H - pad.b,
        stroke: "#262626",
        "stroke-width": 1,
      })
    );
    svg.appendChild(
      svgEl(
        "text",
        {
          x,
          y: H - 12,
          fill: "#8a8a8a",
          "font-size": 11,
          "text-anchor": "middle",
          "font-family": "IBM Plex Mono, monospace",
        },
        label
      )
    );
  }

  if (!comb || !comb.response) return;

  const { frequencies, magnitudeDb0, magnitudeDb180 } = comb.response;
  const primaryArr = activePolarity === -1 ? magnitudeDb180 : magnitudeDb0;
  const compareArr = activePolarity === -1 ? magnitudeDb0 : magnitudeDb180;

  let dCompare = "";
  let dPrimary = "";
  for (let i = 0; i < frequencies.length; i++) {
    const x = xForHz(frequencies[i]).toFixed(2);
    const yC = yForDb(compareArr[i]).toFixed(2);
    const yP = yForDb(primaryArr[i]).toFixed(2);
    const cmd = i === 0 ? "M" : "L";
    dCompare += `${cmd}${x} ${yC} `;
    dPrimary += `${cmd}${x} ${yP} `;
  }

  // Secondary comparison curve (#a8c7fa dashed)
  svg.appendChild(
    svgEl("path", {
      d: dCompare,
      fill: "none",
      stroke: "#a8c7fa",
      "stroke-width": 1.25,
      "stroke-dasharray": "4 3",
      "stroke-opacity": 0.85,
    })
  );

  // Primary curve (#ffffff solid)
  svg.appendChild(
    svgEl("path", {
      d: dPrimary,
      fill: "none",
      stroke: "#ffffff",
      "stroke-width": 1.75,
    })
  );

  // First notch vertical marker
  const firstNotch =
    activePolarity === -1
      ? comb.notches180Hz[0] ?? null
      : comb.firstNotch0Hz;

  if (firstNotch && firstNotch >= minHz && firstNotch <= maxHz) {
    const nx = xForHz(firstNotch);
    svg.appendChild(
      svgEl("line", {
        x1: nx,
        y1: pad.t,
        x2: nx,
        y2: H - pad.b,
        stroke: "#f0c164",
        "stroke-width": 1.15,
        "stroke-dasharray": "2 2",
      })
    );
    const alignRight = nx > W - 180;
    svg.appendChild(
      svgEl(
        "text",
        {
          x: alignRight ? nx - 7 : nx + 7,
          y: pad.t + 14,
          fill: "#f0c164",
          "font-size": 11,
          "font-weight": 600,
          "text-anchor": alignRight ? "end" : "start",
          "font-family": "IBM Plex Mono, monospace",
        },
        `1st notch: ${fmtFreq(firstNotch)}`
      )
    );
  }
}

// ---------------------------------------------------------------------------
// Mode 2: 2D Mic Bleed & Comb-Filter Lab
// ---------------------------------------------------------------------------
const STAGE_W = 780;
const STAGE_H = 340;

function stagePxPerMeter() {
  return STAGE_H / state.stageSpan;
}

function worldToStage(pt) {
  const ppm = stagePxPerMeter();
  return {
    x: STAGE_W / 2 + pt.x * ppm,
    y: STAGE_H / 2 - pt.y * ppm,
  };
}

function stageToWorld(px, py) {
  const ppm = stagePxPerMeter();
  return {
    x: (px - STAGE_W / 2) / ppm,
    y: (STAGE_H / 2 - py) / ppm,
  };
}

function clampWorldPoint(pt) {
  const ppm = stagePxPerMeter();
  const maxX = (STAGE_W / 2 - 28) / ppm;
  const maxY = (STAGE_H / 2 - 28) / ppm;
  return {
    x: Math.max(-maxX, Math.min(maxX, pt.x)),
    y: Math.max(-maxY, Math.min(maxY, pt.y)),
  };
}

function applyStagePreset(key) {
  const p = STAGE_PRESETS[key];
  if (!p) return;
  state.stagePreset = key;
  state.stageSpan = p.span;
  state.stageSource = { ...p.source };
  state.stageM1 = { ...p.m1 };
  state.stageM2 = { ...p.m2 };
  state.stagePolarity = p.polarity;
  state.stageInvSq = p.invSq;

  setPressedGroup("[data-stage-preset]", "data-stage-preset", key);
  setPressedGroup("[data-stage-span]", "data-stage-span", p.span.toFixed(1));
  setPressedGroup("[data-stage-pol]", "data-stage-pol", p.polarity);
  setPressedGroup("[data-stage-invsq]", "data-stage-invsq", p.invSq);

  updateStage();
}

function updateStage() {
  const result = analyzeMicPlacement({
    source: state.stageSource,
    mics: [
      { id: "m1", label: "M1", x: state.stageM1.x, y: state.stageM1.y, gainDb: 0, polarity: 1 },
      { id: "m2", label: "M2", x: state.stageM2.x, y: state.stageM2.y, gainDb: 0, polarity: state.stagePolarity },
    ],
    referenceIndex: 0,
    temperatureC: state.stageTempC,
    sampleRate: state.stageSampleRate,
    modelInverseSquare: state.stageInvSq,
    numPoints: 320,
  });
  state.stageResult = result;

  renderStageSvg(result);
  renderStageReadout(result);
  if (result.primaryPairComb) {
    drawCombSvg($("stage-comb-svg"), result.primaryPairComb, state.stagePolarity);
  }
  updatePinkNoiseParams(result);
}

function renderStageSvg(result) {
  const svg = $("stage-svg");
  if (!svg) return;
  svg.replaceChildren();

  const ppm = stagePxPerMeter();
  const m1 = result.mics[0];
  const m2 = result.mics[1];
  const pS = worldToStage(state.stageSource);
  const pM1 = worldToStage(state.stageM1);
  const pM2 = worldToStage(state.stageM2);

  // Metric grid
  const stepM = state.stageSpan <= 1.2 ? 0.2 : state.stageSpan <= 3.0 ? 0.5 : 1.0;
  const halfWM = STAGE_W / 2 / ppm;
  const halfHM = STAGE_H / 2 / ppm;

  for (let gx = Math.ceil(-halfWM / stepM) * stepM; gx <= halfWM; gx += stepM) {
    const x = STAGE_W / 2 + gx * ppm;
    svg.appendChild(
      svgEl("line", {
        x1: x,
        y1: 0,
        x2: x,
        y2: STAGE_H,
        stroke: Math.abs(gx) < 1e-6 ? "#333333" : "#1f1f1f",
        "stroke-width": 1,
      })
    );
  }
  for (let gy = Math.ceil(-halfHM / stepM) * stepM; gy <= halfHM; gy += stepM) {
    const y = STAGE_H / 2 - gy * ppm;
    svg.appendChild(
      svgEl("line", {
        x1: 0,
        y1: y,
        x2: STAGE_W,
        y2: y,
        stroke: Math.abs(gy) < 1e-6 ? "#333333" : "#1f1f1f",
        "stroke-width": 1,
      })
    );
  }

  // Grid scale indicator
  svg.appendChild(
    svgEl(
      "text",
      {
        x: 12,
        y: STAGE_H - 12,
        fill: "#8a8a8a",
        "font-size": 11,
        "font-family": "IBM Plex Mono, monospace",
      },
      `grid: ${(stepM * 100).toFixed(0)} cm / div`
    )
  );

  // Dashed 3:1 radius circle centered on M1 (radius = 3 * dist(S, M1))
  const threeToOneRadiusPx = Math.max(4, m1.distanceMeters * 3 * ppm);
  const ringColor = m2.passesThreeToOne ? "#7ad696" : "#e05a4f";
  svg.appendChild(
    svgEl("circle", {
      cx: pM1.x,
      cy: pM1.y,
      r: threeToOneRadiusPx,
      fill: "none",
      stroke: ringColor,
      "stroke-width": 1.1,
      "stroke-dasharray": "5 4",
      "stroke-opacity": 0.65,
    })
  );

  // Label 3:1 circle if visible inside viewport
  const ringLabelY = pM1.y - threeToOneRadiusPx - 5;
  if (ringLabelY > 14 && ringLabelY < STAGE_H - 10) {
    svg.appendChild(
      svgEl(
        "text",
        {
          x: pM1.x,
          y: ringLabelY,
          fill: ringColor,
          "font-size": 10,
          "text-anchor": "middle",
          "font-family": "IBM Plex Mono, monospace",
        },
        `3:1 (${fmtDistCm(m1.distanceMeters * 3)})`
      )
    );
  }

  // Distance vectors S -> M1 and S -> M2
  svg.appendChild(
    svgEl("line", {
      x1: pS.x,
      y1: pS.y,
      x2: pM1.x,
      y2: pM1.y,
      stroke: "#8a8a8a",
      "stroke-width": 1.2,
      "stroke-dasharray": "4 3",
    })
  );
  svg.appendChild(
    svgEl("line", {
      x1: pS.x,
      y1: pS.y,
      x2: pM2.x,
      y2: pM2.y,
      stroke: "#a8c7fa",
      "stroke-width": 1.2,
      "stroke-dasharray": "4 3",
    })
  );

  // Inter-mic spacing vector M1 <-> M2
  svg.appendChild(
    svgEl("line", {
      x1: pM1.x,
      y1: pM1.y,
      x2: pM2.x,
      y2: pM2.y,
      stroke: ringColor,
      "stroke-width": 1,
      "stroke-dasharray": "2 4",
      "stroke-opacity": 0.75,
    })
  );

  // Vector midpoint labels
  const mid1 = { x: (pS.x + pM1.x) / 2, y: (pS.y + pM1.y) / 2 };
  const mid2 = { x: (pS.x + pM2.x) / 2, y: (pS.y + pM2.y) / 2 };
  const mid12 = { x: (pM1.x + pM2.x) / 2, y: (pM1.y + pM2.y) / 2 };

  svg.appendChild(
    svgEl(
      "text",
      {
        x: mid1.x,
        y: mid1.y - 8,
        fill: "#e0e0e0",
        "font-size": 11,
        "text-anchor": "middle",
        "font-family": "IBM Plex Mono, monospace",
      },
      fmtDistCm(m1.distanceMeters)
    )
  );
  svg.appendChild(
    svgEl(
      "text",
      {
        x: mid2.x,
        y: mid2.y - 8,
        fill: "#a8c7fa",
        "font-size": 11,
        "text-anchor": "middle",
        "font-family": "IBM Plex Mono, monospace",
      },
      `${fmtDistCm(m2.distanceMeters)} (${fmtSigned(m2.delayMs, 2)} ms)`
    )
  );
  svg.appendChild(
    svgEl(
      "text",
      {
        x: mid12.x,
        y: mid12.y + 15,
        fill: ringColor,
        "font-size": 10,
        "text-anchor": "middle",
        "font-family": "IBM Plex Mono, monospace",
      },
      `${m2.threeToOneRatio.toFixed(2)}:1`
    )
  );

  // Draggable Source node (white dot)
  const gS = svgEl("g", { class: "stage-node", "data-node": "source" });
  gS.appendChild(svgEl("circle", { cx: pS.x, cy: pS.y, r: 22, fill: "transparent" }));
  gS.appendChild(svgEl("circle", { cx: pS.x, cy: pS.y, r: 8, fill: "#ffffff", stroke: "#000000", "stroke-width": 1.5 }));
  gS.appendChild(
    svgEl(
      "text",
      {
        x: pS.x,
        y: pS.y - 14,
        fill: "#ffffff",
        "font-size": 12,
        "font-weight": 600,
        "text-anchor": "middle",
        "font-family": "IBM Plex Mono, monospace",
      },
      `S (${state.stageSource.label})`
    )
  );
  svg.appendChild(gS);

  // Draggable M1 node (square)
  const gM1 = svgEl("g", { class: "stage-node", "data-node": "m1" });
  gM1.appendChild(svgEl("rect", { x: pM1.x - 20, y: pM1.y - 20, width: 40, height: 40, fill: "transparent" }));
  gM1.appendChild(
    svgEl("rect", {
      x: pM1.x - 11,
      y: pM1.y - 11,
      width: 22,
      height: 22,
      fill: "#000000",
      stroke: "#ffffff",
      "stroke-width": 2,
    })
  );
  gM1.appendChild(
    svgEl(
      "text",
      {
        x: pM1.x,
        y: pM1.y + 4,
        fill: "#ffffff",
        "font-size": 10,
        "font-weight": 600,
        "text-anchor": "middle",
        "font-family": "IBM Plex Mono, monospace",
      },
      "M1"
    )
  );
  svg.appendChild(gM1);

  // Draggable M2 node (square)
  const gM2 = svgEl("g", { class: "stage-node", "data-node": "m2" });
  gM2.appendChild(svgEl("rect", { x: pM2.x - 20, y: pM2.y - 20, width: 40, height: 40, fill: "transparent" }));
  gM2.appendChild(
    svgEl("rect", {
      x: pM2.x - 11,
      y: pM2.y - 11,
      width: 22,
      height: 22,
      fill: "#000000",
      stroke: "#a8c7fa",
      "stroke-width": 2,
    })
  );
  gM2.appendChild(
    svgEl(
      "text",
      {
        x: pM2.x,
        y: pM2.y + 4,
        fill: "#a8c7fa",
        "font-size": 10,
        "font-weight": 600,
        "text-anchor": "middle",
        "font-family": "IBM Plex Mono, monospace",
      },
      "M2"
    )
  );
  svg.appendChild(gM2);
}

function renderStageReadout(result) {
  const m1 = result.mics[0];
  const m2 = result.mics[1];
  const comb = m2.comb;

  // 3:1 badge
  const badge = $("stage-3to1-badge");
  badge.className = `badge ${m2.passesThreeToOne ? "badge-pass" : "badge-fail"}`;
  badge.textContent = m2.passesThreeToOne
    ? `3:1 RULE: PASS (${m2.threeToOneRatio.toFixed(2)}:1)`
    : `3:1 RULE: FAIL (${m2.threeToOneRatio.toFixed(2)}:1)`;

  // Path delta
  $("stage-delta").textContent = `${fmtSigned(m2.deltaCm, 1)} cm (${fmtSigned(m2.deltaInches, 1)} in)`;
  $("stage-dists").textContent = `S->M1: ${fmtDistCm(m1.distanceMeters)} / S->M2: ${fmtDistCm(m2.distanceMeters)}`;

  // Arrival delay & samples
  $("stage-delay-ms").textContent = `${fmtSigned(m2.delayMs, 2)} ms`;
  const srK = (state.stageSampleRate / 1000).toFixed(state.stageSampleRate % 1000 === 0 ? 0 : 1);
  $("stage-delay-samp").textContent = `${fmtSigned(m2.delaySamples, 1)} samples @ ${srK} kHz`;
  const s = m2.samplesByRate;
  $("stage-rates-strip").textContent = `44.1k: ${s[44100]} / 48k: ${s[48000]} / 88.2k: ${s[88200]} / 96k: ${s[96000]} samp`;

  // 3:1 ratio
  const ratioEl = $("stage-ratio");
  ratioEl.textContent = `${m2.threeToOneRatio.toFixed(2)}:1`;
  ratioEl.className = `readout-primary num ${m2.passesThreeToOne ? "val-pass" : "val-fail"}`;
  $("stage-spacing").textContent = `M1-M2 spacing: ${fmtDistCm(m2.micSpacingMeters)} (need >= ${fmtDistCm(m1.distanceMeters * 3)})`;

  // First notch & ripple
  if (comb && comb.firstNotch0Hz) {
    const firstActive = state.stagePolarity === -1 ? comb.notches180Hz[0] : comb.firstNotch0Hz;
    const polText = state.stagePolarity === -1 ? "180° (low end rolls off)" : "0°";
    $("stage-first-notch").textContent = `${fmtFreq(firstActive)} @ ${polText}`;
    const rippleText = comb.rippleDb > 60 ? ">60 dB (deep null)" : `${comb.rippleDb.toFixed(1)} dB ripple`;
    $("stage-bleed-ripple").textContent = `Bleed: ${fmtSigned(m2.effectiveGainDb, 1)} dB / ${rippleText} (${comb.severity})`;
  } else {
    $("stage-first-notch").textContent = "0 ms delta (no comb notches)";
    $("stage-bleed-ripple").textContent = `Bleed: ${fmtSigned(m2.effectiveGainDb, 1)} dB`;
  }

  // Update comb legend active label
  const legend = $("stage-comb-legend");
  if (state.stagePolarity === -1) {
    legend.innerHTML =
      '<span class="legend-item"><span class="swatch"></span> 180&deg; active polarity</span>' +
      '<span class="legend-item"><span class="swatch swatch-dashed"></span> 0&deg; comparison</span>';
  } else {
    legend.innerHTML =
      '<span class="legend-item"><span class="swatch"></span> 0&deg; active polarity</span>' +
      '<span class="legend-item"><span class="swatch swatch-dashed"></span> 180&deg; comparison</span>';
  }
}

function setupStageDragging() {
  const svg = $("stage-svg");
  if (!svg) return;

  function clientToSvg(e) {
    const rect = svg.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * STAGE_W,
      y: ((e.clientY - rect.top) / rect.height) * STAGE_H,
    };
  }

  svg.addEventListener("pointerdown", (e) => {
    const target = e.target.closest("[data-node]");
    if (!target) return;
    e.preventDefault();
    state.draggingNode = target.getAttribute("data-node");
    svg.setPointerCapture(e.pointerId);
  });

  svg.addEventListener("pointermove", (e) => {
    if (!state.draggingNode) return;
    e.preventDefault();
    const pt = clientToSvg(e);
    const world = clampWorldPoint(stageToWorld(pt.x, pt.y));
    if (state.draggingNode === "source") {
      state.stageSource.x = world.x;
      state.stageSource.y = world.y;
    } else if (state.draggingNode === "m1") {
      state.stageM1.x = world.x;
      state.stageM1.y = world.y;
    } else if (state.draggingNode === "m2") {
      state.stageM2.x = world.x;
      state.stageM2.y = world.y;
    }
    updateStage();
  });

  const endDrag = (e) => {
    if (!state.draggingNode) return;
    state.draggingNode = null;
    try {
      svg.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };
  svg.addEventListener("pointerup", endDrag);
  svg.addEventListener("pointercancel", endDrag);
}

// ---------------------------------------------------------------------------
// Mode 2: Audible Pink-Noise Comb-Filter Preview (Muted by default)
// ---------------------------------------------------------------------------
function createPinkNoiseBuffer(ctx) {
  const sr = ctx.sampleRate;
  const len = sr * 3;
  const buf = ctx.createBuffer(1, len, sr);
  const out = buf.getChannelData(0);
  // Paul Kellet pink-noise filter
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < len; i++) {
    const white = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.96900 * b2 + white * 0.1538520;
    b3 = 0.86650 * b3 + white * 0.3104856;
    b4 = 0.55000 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.0168980;
    out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.06;
    b6 = white * 0.115926;
  }
  return buf;
}

function startPinkNoise() {
  const ctx = ensureAudioContext("pinkCtx");
  stopPinkNoise();

  const src = ctx.createBufferSource();
  src.buffer = createPinkNoiseBuffer(ctx);
  src.loop = true;

  const dryGain = ctx.createGain();
  dryGain.gain.value = 1.0;

  const delayNode = ctx.createDelay(0.15);
  const wetGain = ctx.createGain();

  const master = ctx.createGain();
  master.gain.value = 0.35;

  src.connect(dryGain);
  dryGain.connect(master);

  src.connect(delayNode);
  delayNode.connect(wetGain);
  wetGain.connect(master);

  master.connect(ctx.destination);
  src.start();

  state.pinkNodes = { src, dryGain, delayNode, wetGain, master };
  state.pinkPlaying = true;
  updatePinkNoiseParams(state.stageResult);
  updatePinkUi();
}

function stopPinkNoise() {
  if (state.pinkNodes) {
    try {
      state.pinkNodes.src.stop();
      state.pinkNodes.src.disconnect();
      state.pinkNodes.master.disconnect();
    } catch {
      // ignore
    }
    state.pinkNodes = null;
  }
  state.pinkPlaying = false;
  updatePinkUi();
}

function updatePinkNoiseParams(result) {
  if (!state.pinkPlaying || !state.pinkNodes || !state.pinkCtx || !result) return;
  const m2 = result.mics[1];
  const now = state.pinkCtx.currentTime;
  const delaySec = Math.max(0, Math.min(0.12, Math.abs(m2.delaySeconds)));
  const clampedBleed = Math.min(1.5, m2.effectiveGainLinear);
  const targetWet = state.pinkMode === "dry" ? 0 : state.stagePolarity * clampedBleed;

  state.pinkNodes.delayNode.delayTime.setTargetAtTime(delaySec, now, 0.015);
  state.pinkNodes.wetGain.gain.setTargetAtTime(targetWet, now, 0.015);
}

function updatePinkUi() {
  const btn = $("pink-play-btn");
  const status = $("pink-status");
  if (!btn || !status) return;
  if (state.pinkPlaying) {
    btn.textContent = "Stop Pink Noise";
    btn.classList.add("btn-playing");
    status.textContent =
      state.pinkMode === "dry"
        ? "Playing dry M1 reference only."
        : "Playing live M1 + M2 comb sum. Drag M2 or flip 0 deg / 180 deg to hear notches sweep.";
  } else {
    btn.textContent = "Play Pink Noise";
    btn.classList.remove("btn-playing");
    status.textContent = "Muted by default. Drag M2 or toggle 0 deg / 180 deg while playing to hear notches move.";
  }
}

// ---------------------------------------------------------------------------
// Wire Up Events & Initialization
// ---------------------------------------------------------------------------
function switchMode(newMode) {
  if (state.mode === newMode) return;
  stopWavAudition();
  stopPinkNoise();
  state.mode = newMode;

  setPressedGroup("[data-mode]", "data-mode", newMode);
  $("panel-wav").hidden = newMode !== "wav";
  $("panel-stage").hidden = newMode !== "stage";

  if (newMode === "stage") {
    updateStage();
  }
}

function wireDropZone(slot) {
  const box = $(`drop-${slot}`);
  const input = $(`input-${slot}`);

  box.addEventListener("click", (e) => {
    if (e.target === input) return;
    input.click();
  });
  box.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      input.click();
    }
  });
  input.addEventListener("change", () => {
    if (input.files && input.files[0]) {
      handleTrackFile(slot, input.files[0]);
      input.value = "";
    }
  });

  box.addEventListener("dragover", (e) => {
    e.preventDefault();
    box.classList.add("is-dragover");
  });
  box.addEventListener("dragleave", () => {
    box.classList.remove("is-dragover");
  });
  box.addEventListener("drop", (e) => {
    e.preventDefault();
    box.classList.remove("is-dragover");
    const files = e.dataTransfer?.files;
    if (!files || !files.length) return;
    if (files.length >= 2) {
      handleTrackFile("a", files[0]).then(() => handleTrackFile("b", files[1]));
    } else {
      handleTrackFile(slot, files[0]);
    }
  });
}

function init() {
  // Mode tabs
  document.querySelectorAll("[data-mode]").forEach((btn) => {
    btn.addEventListener("click", () => switchMode(btn.getAttribute("data-mode")));
  });

  // WAV Presets
  document.querySelectorAll("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-preset");
      state.presetId = id;
      setPressedGroup("[data-preset]", "data-preset", id);
      $("preset-band-label").textContent = PRESET_SHORT_BAND[id] || "";
      if (state.trackA && state.trackB) {
        runWavAnalysis();
      }
    });
  });

  wireDropZone("a");
  wireDropZone("b");

  // Load built-in synthetic Snare Top/Bottom demo
  $("load-demo-btn").addEventListener("click", () => {
    stopWavAudition();
    const demo = generateDemoSnarePair();
    state.trackA = demo.trackA;
    state.trackB = demo.trackB;
    state.presetId = "snare";
    setPressedGroup("[data-preset]", "data-preset", "snare");
    $("preset-band-label").textContent = PRESET_SHORT_BAND.snare;
    updateTrackCard("a", state.trackA);
    updateTrackCard("b", state.trackB);
    updateWavButtons();
    runWavAnalysis();
  });

  // Swap A / B
  $("swap-tracks-btn").addEventListener("click", () => {
    if (!state.trackA || !state.trackB) return;
    stopWavAudition();
    const tmp = state.trackA;
    state.trackA = state.trackB;
    state.trackB = tmp;
    updateTrackCard("a", state.trackA);
    updateTrackCard("b", state.trackB);
    runWavAnalysis();
  });

  // Clear WAVs
  $("clear-wav-btn").addEventListener("click", () => {
    stopWavAudition();
    state.trackA = null;
    state.trackB = null;
    state.analysis = null;
    state.auditionBuffers = null;
    updateTrackCard("a", null);
    updateTrackCard("b", null);
    updateWavButtons();
    showWavError(null);
    $("wav-results").hidden = true;
  });

  // Copy Report
  $("copy-report-btn").addEventListener("click", async () => {
    const text = buildPhaseReportText();
    if (!text) return;
    const btn = $("copy-report-btn");
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    const prev = btn.textContent;
    btn.textContent = "Copied";
    setTimeout(() => {
      btn.textContent = prev;
    }, 1500);
  });

  // WAV Audition controls
  $("audition-play-btn").addEventListener("click", () => {
    if (state.auditionPlaying) stopWavAudition();
    else startWavAuditionAt(state.auditionOffset);
  });
  document.querySelectorAll("[data-audition]").forEach((btn) => {
    btn.addEventListener("click", () => switchAuditionMode(btn.getAttribute("data-audition")));
  });

  // WAV Plot tabs
  document.querySelectorAll("[data-plot]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.plotView = btn.getAttribute("data-plot");
      setPressedGroup("[data-plot]", "data-plot", state.plotView);
      renderWavChart();
    });
  });

  // Mode 2: 2D Stage controls
  document.querySelectorAll("[data-stage-preset]").forEach((btn) => {
    btn.addEventListener("click", () => applyStagePreset(btn.getAttribute("data-stage-preset")));
  });

  document.querySelectorAll("[data-stage-pol]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.stagePolarity = Number(btn.getAttribute("data-stage-pol"));
      setPressedGroup("[data-stage-pol]", "data-stage-pol", state.stagePolarity);
      updateStage();
    });
  });

  document.querySelectorAll("[data-stage-sr]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.stageSampleRate = Number(btn.getAttribute("data-stage-sr"));
      setPressedGroup("[data-stage-sr]", "data-stage-sr", state.stageSampleRate);
      updateStage();
    });
  });

  document.querySelectorAll("[data-stage-span]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.stageSpan = Number(btn.getAttribute("data-stage-span"));
      setPressedGroup("[data-stage-span]", "data-stage-span", btn.getAttribute("data-stage-span"));
      state.stageSource = { ...state.stageSource, ...clampWorldPoint(state.stageSource) };
      state.stageM1 = { ...state.stageM1, ...clampWorldPoint(state.stageM1) };
      state.stageM2 = { ...state.stageM2, ...clampWorldPoint(state.stageM2) };
      updateStage();
    });
  });

  document.querySelectorAll("[data-stage-invsq]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.stageInvSq = btn.getAttribute("data-stage-invsq") === "true";
      setPressedGroup("[data-stage-invsq]", "data-stage-invsq", state.stageInvSq);
      updateStage();
    });
  });

  $("temp-slider").addEventListener("input", (e) => {
    state.stageTempC = Number(e.target.value);
    const c = speedOfSound(state.stageTempC);
    $("temp-readout").textContent = `${state.stageTempC}\u00B0C (${c.toFixed(1)} m/s)`;
    updateStage();
    if (state.trackA && state.trackB) {
      runWavAnalysis();
    }
  });

  // Pink noise comb preview controls
  $("pink-play-btn").addEventListener("click", () => {
    if (state.pinkPlaying) stopPinkNoise();
    else startPinkNoise();
  });
  document.querySelectorAll("[data-pink-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.pinkMode = btn.getAttribute("data-pink-mode");
      setPressedGroup("[data-pink-mode]", "data-pink-mode", state.pinkMode);
      updatePinkNoiseParams(state.stageResult);
      updatePinkUi();
    });
  });

  setupStageDragging();
  updateStage();
}

document.addEventListener("DOMContentLoaded", init);
