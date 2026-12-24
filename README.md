# phase-lab (`@tapetown-audio/phase-lab`)

Phase Lab measures the delay and polarity between two recordings of the same source, such as snare top and bottom, kick in and out, or bass DI and amp. Use it at [phase.tapetownstudio.com](https://phase.tapetownstudio.com/).

Zero-dependency JavaScript (ESM + TypeScript definitions) DSP and acoustics library for multi-mic studio phase alignment, 2D mic-placement bleed geometry, and comb-filter modeling.

Built at [Tapetown Studio](https://www.tapetownstudio.com/) in Aarhus, Denmark (Rasmus Bredvig, producer and mixing engineer; Gustav Scheel, mixing and mastering engineer). Released under the MIT License.

**Browser Web App:** `https://phase.tapetownstudio.com/` (zero uploads, zero accounts, zero tracking; all WAV analysis and audio playback run locally in the browser).

## What It Does

1. **Real-WAV Delay & Polarity Analysis (`analyzePhase`, `analyzeWavPair`)**
   - Band-limited zero-phase pre-filtering presets (`kick`, `snare`, `bass`, `guitar`, `room`, `full`) so out-of-band cymbal/hi-hat bleed and sub rumble do not fool delay detection.
   - Overlapping, energy-weighted Welch regularized **GCC-PHAT** paired with direct time-domain **normalized cross-correlation (NCC)** and parabolic sub-sample interpolation.
   - Reports exact fractional lag (`lagSamplesExact`), integer DAW nudge (`nudgeTargetSamples`), millisecond delay (`delayMs`), physical distance offset (`distanceCm`, `distanceInches`), recommended polarity (`0°` or `180°`), in-band sum gain (`inBandSumGainDb`), and statistical confidence (`confidence`, `confidenceLevel`, `lowConfidence`, `warning`).
   - Built-in zero-dependency WAV reader/encoder supporting 8/16/24/32-bit PCM, 32/64-bit IEEE float, `WAVE_FORMAT_EXTENSIBLE`, BWF, and RF64, plus browser `Blob.slice()` windowed reading (`readWavFileWindow`).

2. **2D Mic-Placement Bleed & Comb-Filter Modeling (`analyzeMicPlacement`, `computeCombFilter`, `computeMultiMicResponse`)**
   - Models 1 source + 2 to 4 microphones in 2D space with temperature-adjusted speed of sound (`speedOfSound`).
   - Computes path-length delta, arrival delay in ms and samples across `44.1 / 48 / 88.2 / 96 kHz`, inverse-square natural bleed attenuation, and **3:1 rule** ratios.
   - Calculates exact comb-filter cancellation notches, constructive peaks, peak-to-notch ripple severity, and `20 Hz - 20 kHz` logarithmic magnitude responses for both `0°` and `180°` polarity.

## Quick Usage

```js
import { analyzeWavPair, analyzeMicPlacement, computeCombFilter } from "@tapetown-audio/phase-lab";
import { readFileSync } from "node:fs";

// 1. Measure sample lag & polarity on two studio WAVs
const snareTop = readFileSync("Snare_Top_48k24.wav");
const snareBot = readFileSync("Snare_Bot_48k24.wav");

const { analysis } = analyzeWavPair(snareTop, snareBot, { preset: "snare" });
console.log({
  lagSamples: analysis.lagSamples,
  delayMs: analysis.delayMs,
  polarity: analysis.polarityLabel,
  nudgeTargetSamples: analysis.nudgeTargetSamples,
  confidence: analysis.confidenceLevel,
  warning: analysis.warning,
});

// 2. Model 2D mic geometry & 3:1 rule bleed
const stage = analyzeMicPlacement({
  source: { x: 0, y: 0, label: "Snare" },
  mics: [
    { id: "close", label: "Close Mic", x: 0, y: 0.3 },
    { id: "room", label: "Room Mic", x: 1.2, y: 0.3 },
  ],
  sampleRate: 48000,
  temperatureC: 20,
});
console.log(stage.mics[1].threeToOneRatio, stage.mics[1].passesThreeToOne);

// 3. Exact 0 deg vs 180 deg comb-filter curve for a 1.0 ms delay
const comb = computeCombFilter({ delayMs: 1.0, bleedGain: 1.0 });
console.log(comb.firstNotch0Hz, comb.notches0Hz.slice(0, 4));
```

## Running Tests & Realistic Studio Benchmark

Requires Node.js 18+ (zero external npm packages):

```bash
node --test packages/core/test/phase-lab.test.js
node packages/core/test/benchmark.mjs
```

### Verified Realistic Fixture Accuracy (`48 kHz`)

| Realistic Studio Fixture | Preset | True Lag / Polarity | Measured Result | Confidence |
| :--- | :--- | :--- | :--- | :--- |
| Snare Top + Inverted Bottom (heavy hi-hat bleed at +195 samp) | `snare` (`120-1000 Hz`) | `+14.4` samp / `180°` | `+14.42` samp / `180°` (+12.5 dB gain) | High (`1.00`, PSR `16.6`) |
| Kick In + Kick Out (56 Hz resonant front head + cymbal bleed) | `kick` (`35-400 Hz`) | `+56.0` samp / `0°` | `+56.22` samp / `0°` | High (`0.66`, PSR `8.9`) |
| Bass DI + Overdriven Bass Amp (tanh saturation + cab LPF) | `bass` (`40-750 Hz`) | `+118.0` samp / `0°` | `+119.20` samp / `0°` (includes cab LPF lag) | High (`0.96`, PSR `13.9`) |
| Guitar Close Mic + Darker Ribbon Mic (amp breakup) | `guitar` (`80-4000 Hz`) | `+30.7` samp / `0°` | `+32.71` samp / `0°` (includes mic LPF/HPF delta) | High |
| Close Mic + Distant Room Mic (65-tap dense reverb tail) | `room` (`80-5000 Hz`) | `+412.0` samp / `0°` | `+413.11` samp / `0°` | High (`0.98`, PSR `53.3`) |
| Uncorrelated tracks / `-24 dB` faint bleed / silent track | `full` | None | Flags `lowConfidence: true` + warns to use ears | Low (`0.00 - 0.32`) |

## Honest Limits

- **Static delay only:** Measures a single time offset and polarity flip (`0°` / `180°`). Does not apply frequency-dependent all-pass phase rotation (speaker crossovers, resonant drum heads, and analog filters can shift phase unevenly by frequency).
- **Full-kit trade-offs:** Time-aligning one close mic to overheads shifts its timing against every other mic in the room. Always audition raw vs aligned in context.
- **Moving sources:** Cannot track changing mic distance when a player sways during a take.
- **Low-confidence warning:** When tracks have heavy uncorrelated bleed, extreme distortion, or weak shared direct sound, the engine deliberately flags low confidence instead of reporting false precision.

## Local Development

```bash
npm run build
npm test
npm run dev   # serves site/public on http://127.0.0.1:8790
```

## License

MIT. See [LICENSE](./LICENSE) and [CITATION.cff](./CITATION.cff).
