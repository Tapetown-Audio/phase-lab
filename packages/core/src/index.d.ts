export type PresetId = "full" | "kick" | "snare" | "bass" | "guitar" | "room";

export interface AnalysisPreset {
  readonly id: PresetId;
  readonly label: string;
  readonly lowHz: number;
  readonly highHz: number;
  readonly maxLagMs: number;
  readonly description: string;
}

export declare const ANALYSIS_PRESETS: Readonly<Record<PresetId, AnalysisPreset>>;
export declare const DEFAULT_TEMPERATURE_C: number;
export declare const DEFAULT_SAMPLE_RATES: number[];

// FFT utilities
export declare function isPowerOfTwo(n: number): boolean;
export declare function nextPowerOfTwo(n: number): number;
export declare function fft(real: Float64Array, imag: Float64Array): void;
export declare function ifft(real: Float64Array, imag: Float64Array): void;
export declare function hannWindow(length: number): Float64Array;
export declare function computeSpectrum(
  signal: ArrayLike<number>,
  fftSize?: number
): { real: Float64Array; imag: Float64Array; fftSize: number };

// WAV utilities
export interface WavHeader {
  container: string;
  formatTag: number;
  audioFormat: "pcm" | "float";
  channels: number;
  sampleRate: number;
  byteRate: number;
  blockAlign: number;
  bitDepth: number;
  bytesPerSample: number;
  dataOffset: number;
  dataSize: number;
  totalFrames: number;
  durationSeconds: number;
}

export interface DecodedWav {
  header: WavHeader;
  samples: Float32Array;
  sampleRate: number;
  channels: number;
  sourceChannels: number;
  startFrame: number;
  frameCount: number;
  durationSeconds: number;
}

export declare function parseWavHeader(input: ArrayBuffer | ArrayBufferView): WavHeader;

export declare function decodeWavPcm(
  input: ArrayBuffer | ArrayBufferView,
  options?: {
    startSeconds?: number;
    maxSeconds?: number;
    startFrame?: number;
    maxFrames?: number;
    downmixToMono?: boolean;
  }
): DecodedWav;

export declare function readWavFileWindow(
  file: Blob,
  options?: {
    startSeconds?: number;
    maxSeconds?: number;
    downmixToMono?: boolean;
    headerScanBytes?: number;
  }
): Promise<DecodedWav>;

export declare function encodeWav(
  samples: ArrayLike<number>,
  options?: {
    sampleRate?: number;
    bitDepth?: 16 | 24 | 32;
    audioFormat?: "pcm" | "float";
    channels?: number;
  }
): Uint8Array;

// Acoustic geometry & comb-filter modeling
export declare function speedOfSound(temperatureC?: number): number;

export interface DistanceDelayResult {
  distanceMeters: number;
  distanceCm: number;
  distanceInches: number;
  speedOfSoundMps: number;
  temperatureC: number;
  delaySeconds: number;
  delayMs: number;
  sampleRate: number;
  delaySamples: number;
  samplesByRate: Record<number, number>;
}

export declare function distanceToDelay(
  distanceMeters: number,
  options?: {
    sampleRate?: number;
    temperatureC?: number;
    referenceSampleRates?: number[];
  }
): DistanceDelayResult;

export declare function delayMsToDistance(
  delayMs: number,
  options?: {
    sampleRate?: number;
    temperatureC?: number;
  }
): {
  delayMs: number;
  delaySeconds: number;
  sampleRate: number;
  delaySamples: number;
  speedOfSoundMps: number;
  temperatureC: number;
  distanceMeters: number;
  distanceCm: number;
  distanceInches: number;
};

export declare function logFrequencyGrid(
  minHz?: number,
  maxHz?: number,
  numPoints?: number
): Float64Array;

export interface CombFilterResult {
  delayMs: number;
  delaySeconds: number;
  bleedGain: number;
  bleedGainDb: number;
  firstNotch0Hz: number | null;
  notchSpacingHz: number | null;
  notches0Hz: number[];
  peaks0Hz: number[];
  notches180Hz: number[];
  peaks180Hz: number[];
  peakBoostDb: number;
  notchDepthDb: number;
  rippleDb: number;
  severity: "negligible" | "mild" | "moderate" | "severe";
  response: {
    frequencies: number[];
    magnitudeDb0: number[];
    magnitudeDb180: number[];
  };
}

export declare function computeCombFilter(params: {
  delayMs: number;
  bleedGain?: number;
  bleedGainDb?: number;
  minHz?: number;
  maxHz?: number;
  numPoints?: number;
  maxNotchesListed?: number;
}): CombFilterResult;

export declare function computeMultiMicResponse(
  paths: Array<{ delaySeconds: number; gain: number; polarity?: 1 | -1 }>,
  options?: { minHz?: number; maxHz?: number; numPoints?: number }
): { frequencies: number[]; magnitudeDb: number[] };

export interface MicPlacementInput {
  source: { x: number; y: number; label?: string };
  mics: Array<{
    id?: string;
    label?: string;
    x: number;
    y: number;
    gainDb?: number;
    polarity?: 1 | -1;
  }>;
  referenceIndex?: number;
  temperatureC?: number;
  sampleRate?: number;
  modelInverseSquare?: boolean;
  numPoints?: number;
}

export interface MicPlacementMetrics {
  index: number;
  id: string;
  label: string;
  x: number;
  y: number;
  isReference: boolean;
  polarity: 1 | -1;
  distanceMeters: number;
  distanceCm: number;
  distanceInches: number;
  deltaMeters: number;
  deltaCm: number;
  deltaInches: number;
  micSpacingMeters: number;
  micSpacingCm: number;
  delayMs: number;
  delaySeconds: number;
  delaySamples: number;
  samplesByRate: Record<number, number>;
  naturalBleedDb: number;
  userGainDb: number;
  effectiveGainDb: number;
  effectiveGainLinear: number;
  threeToOneRatio: number | null;
  sourceDistanceRatio: number;
  passesThreeToOne: boolean | null;
  comb: CombFilterResult | null;
}

export interface MicPlacementResult {
  temperatureC: number;
  speedOfSoundMps: number;
  sampleRate: number;
  modelInverseSquare: boolean;
  source: { x: number; y: number; label: string };
  referenceIndex: number;
  mics: MicPlacementMetrics[];
  primaryPairComb: CombFilterResult | null;
  combinedResponse: { frequencies: number[]; magnitudeDb: number[] };
}

export declare function analyzeMicPlacement(config: MicPlacementInput): MicPlacementResult;

// Cross-correlation & phase alignment
export declare function bandpassZeroPhase(
  samples: ArrayLike<number>,
  sampleRate: number,
  lowHz: number,
  highHz: number
): Float64Array;

export declare function shiftSignal(
  samples: ArrayLike<number>,
  shiftSamples: number,
  polarity?: 1 | -1
): Float32Array;

export declare function evaluateAlignmentAtLag(
  ref: ArrayLike<number>,
  target: ArrayLike<number>,
  lagSamplesExact: number
): {
  correlation: number;
  sumRms0: number;
  sumRms180: number;
  polarityMarginDb: number;
};

export interface AnalyzePhaseOptions {
  sampleRate?: number;
  preset?: PresetId;
  lowHz?: number;
  highHz?: number;
  maxLagMs?: number;
  temperatureC?: number;
  phatRegularization?: number;
  curvePoints?: number;
}

export interface CorrelationCurvePoint {
  lagSamples: number;
  lagMs: number;
  gccPhat: number;
  ncc: number;
}

export interface PhaseAnalysisResult {
  sampleRate: number;
  preset: PresetId;
  bandHz: { lowHz: number; highHz: number };
  maxLagMs: number;
  maxLagSamples: number;
  temperatureC: number;
  speedOfSoundMps: number;
  lagSamples: number;
  lagSamplesExact: number;
  nudgeTargetSamples: number;
  delayReferenceSamples: number;
  delayMs: number;
  distanceMeters: number;
  distanceCm: number;
  distanceInches: number;
  recommendedPolarity: 1 | -1;
  polarityLabel: "0°" | "180°";
  invertTarget: boolean;
  polarityAmbiguous: boolean;
  rawCorrelation: number;
  correlationAtLag: number;
  alignedCorrelation: number;
  inBandSumGainDb: number;
  polarityMarginDb: number;
  confidence: number;
  confidenceLevel: "high" | "medium" | "low";
  lowConfidence: boolean;
  warning: string | null;
  diagnostics: {
    psr: number;
    peakToSecondRatio: number;
    passbandCoherence: number | null;
    phatPolarity: 1 | -1;
    nccPolarity: 1 | -1;
    nccPeakLagSamples: number;
    nccPeakAbs: number;
    activeFrames: number;
    totalFrames: number;
    fftSize: number;
  };
  curve: CorrelationCurvePoint[];
}

export declare function analyzePhase(
  refSamples: ArrayLike<number>,
  targetSamples: ArrayLike<number>,
  options?: AnalyzePhaseOptions
): PhaseAnalysisResult;

export declare function analyzeWavPair(
  refWav: ArrayBuffer | ArrayBufferView,
  targetWav: ArrayBuffer | ArrayBufferView,
  options?: AnalyzePhaseOptions & { startSeconds?: number; maxSeconds?: number }
): {
  reference: {
    sampleRate: number;
    bitDepth: number;
    channels: number;
    durationSeconds: number;
    analyzedSeconds: number;
  };
  target: {
    sampleRate: number;
    bitDepth: number;
    channels: number;
    durationSeconds: number;
    analyzedSeconds: number;
  };
  analysis: PhaseAnalysisResult;
};
