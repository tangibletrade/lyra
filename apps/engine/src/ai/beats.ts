import { runFfmpeg } from "../media/ffmpeg.js";
import { beatBackendPreference, runBeatThis, tempoFromBeats } from "./beat-this.js";

/**
 * Beat/onset detection. Two backends behind `analyzeBeatsFile` — the optional
 * `beat_this` learned tracker (ai/beat-this.ts) and, when it is unavailable,
 * the pure-Node DSP below.
 *
 * Wave 12B — the DSP path: beat/onset detection in pure Node (no deps).
 *
 * Pipeline (all hand-rolled DSP):
 *   1. ffmpeg → mono 22.05kHz f32 PCM.
 *   2. Spectral-flux onset envelope: 1024-sample Hann frames, hop 512, radix-2
 *      FFT magnitude, positive-difference flux summed across bins.
 *   3. Adaptive-threshold peak-pick on the envelope → onset times (seconds).
 *   4. Tempo via autocorrelation of the (mean-removed) envelope over the
 *      60–200 BPM lag range, with octave-error guarding.
 *   5. Beat grid: phase (offset) chosen to maximise envelope energy landing on
 *      grid ticks; grid spans the whole track at the detected period.
 *
 * Result stored on asset meta as `beats: {bpm, offset, beats[], onsets[]}`.
 */

export interface BeatAnalysis {
  /** Detected tempo in beats-per-minute. */
  bpm: number;
  /** Phase offset (seconds) of the first grid beat. */
  offset: number;
  /** Beat grid times (seconds), phase-aligned, spanning the track. */
  beats: number[];
  /** Raw detected onset times (seconds). */
  onsets: number[];
  /**
   * Bar starts (seconds), a subset of `beats`. Cutting on downbeats reads as
   * musical where cutting on beats reads as busy, so this is the more useful
   * grid for montage — see `downbeatsEstimated` before trusting it.
   */
  downbeats?: number[];
  /**
   * True when `downbeats` is "every 4th beat" rather than a real detection
   * (the DSP backend has no bar model). Consumers that care about musical
   * correctness should say so in the UI rather than presenting it as detected.
   */
  downbeatsEstimated?: boolean;
  /** Which backend produced this analysis. */
  source?: "beat_this" | "dsp";
}

/* ------------------------------ constants -------------------------------- */

const SAMPLE_RATE = 22050;
const FRAME = 1024;
const HOP = 512;
/** Envelope frames per second (SAMPLE_RATE / HOP). */
const ENV_FPS = SAMPLE_RATE / HOP; // ~43.07 Hz
const MIN_BPM = 60;
const MAX_BPM = 200;
/**
 * Onset-time latency compensation (seconds). The spectral-flux peak lags the
 * true transient by roughly one hop. A small correction keeps detected beats
 * on the real transient. Tuned against click tracks (env override:
 * `LYRA_BEAT_LATENCY_MS`); 0 already lands within a few ms per beat here.
 */
const LATENCY_COMP_SEC =
  Number(process.env.LYRA_BEAT_LATENCY_MS ?? "0") / 1000;

/* --------------------------- PCM decode (ffmpeg) -------------------------- */

/** Decode a media file → mono 22.05kHz Float32Array via ffmpeg (f32le PCM). */
export async function decodeAudio22k(inputPath: string): Promise<Float32Array> {
  const { stdout } = await runFfmpeg([
    "-i",
    inputPath,
    "-ac",
    "1",
    "-ar",
    String(SAMPLE_RATE),
    "-f",
    "f32le",
    "-acodec",
    "pcm_f32le",
    "pipe:1",
  ]);
  const bytes = stdout.byteLength - (stdout.byteLength % 4);
  const f32 = new Float32Array(bytes / 4);
  for (let i = 0; i < f32.length; i++) f32[i] = stdout.readFloatLE(i * 4);
  return f32;
}

/* ------------------------------ FFT (radix-2) ---------------------------- */

/**
 * In-place iterative radix-2 Cooley–Tukey FFT. `re`/`im` are length-N (N a
 * power of two). Overwrites both arrays with the transform. Hand-rolled — no
 * external FFT dependency (12B constraint: pure-Node DSP).
 */
function fftRadix2(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  if (n <= 1) return;
  // Bit-reversal permutation.
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]!; re[i] = re[j]!; re[j] = tr;
      const ti = im[i]!; im[i] = im[j]!; im[j] = ti;
    }
  }
  // Danielson–Lanczos butterflies.
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wReal = Math.cos(ang);
    const wImag = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curReal = 1;
      let curImag = 0;
      const half = len >> 1;
      for (let k = 0; k < half; k++) {
        const aRe = re[i + k]!;
        const aIm = im[i + k]!;
        const bRe = re[i + k + half]!;
        const bIm = im[i + k + half]!;
        const tRe = bRe * curReal - bIm * curImag;
        const tIm = bRe * curImag + bIm * curReal;
        re[i + k] = aRe + tRe;
        im[i + k] = aIm + tIm;
        re[i + k + half] = aRe - tRe;
        im[i + k + half] = aIm - tIm;
        const nextReal = curReal * wReal - curImag * wImag;
        curImag = curReal * wImag + curImag * wReal;
        curReal = nextReal;
      }
    }
  }
}

/* --------------------------- onset envelope ------------------------------ */

/** Precomputed Hann window (length FRAME). */
const HANN = (() => {
  const w = new Float64Array(FRAME);
  for (let i = 0; i < FRAME; i++) {
    w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FRAME - 1)));
  }
  return w;
})();

/**
 * Spectral-flux onset envelope. For each frame: windowed FFT magnitude, sum of
 * positive bin-to-bin differences vs the previous frame (half-wave rectified).
 * Returns the envelope (one value per hop) plus its sample rate (ENV_FPS).
 */
export function onsetEnvelope(pcm: Float32Array): {
  env: Float64Array;
  fps: number;
} {
  const half = FRAME >> 1;
  const numFrames =
    pcm.length >= FRAME ? 1 + Math.floor((pcm.length - FRAME) / HOP) : 0;
  const env = new Float64Array(Math.max(0, numFrames));
  if (numFrames === 0) return { env, fps: ENV_FPS };

  const re = new Float64Array(FRAME);
  const im = new Float64Array(FRAME);
  let prevMag = new Float64Array(half);
  let curMag = new Float64Array(half);

  for (let f = 0; f < numFrames; f++) {
    const base = f * HOP;
    for (let i = 0; i < FRAME; i++) re[i] = (pcm[base + i] ?? 0) * HANN[i]!;
    im.fill(0);
    fftRadix2(re, im);
    let flux = 0;
    for (let k = 0; k < half; k++) {
      const mag = Math.hypot(re[k]!, im[k]!);
      curMag[k] = mag;
      const diff = mag - prevMag[k]!;
      if (diff > 0) flux += diff;
    }
    env[f] = flux;
    const swap = prevMag;
    prevMag = curMag;
    curMag = swap;
  }
  return { env, fps: ENV_FPS };
}

/* --------------------------- peak picking -------------------------------- */

/**
 * Adaptive-threshold peak picking. A frame is an onset if it is a local max and
 * exceeds a moving-average threshold (mean over a window + delta·std). Enforces
 * a minimum inter-onset gap. Returns onset times in seconds.
 */
export function pickOnsets(env: Float64Array, fps: number): number[] {
  const n = env.length;
  if (n === 0) return [];
  // Smooth the envelope lightly (3-tap) to reduce jitter before thresholding.
  const sm = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = env[i - 1] ?? env[i]!;
    const b = env[i]!;
    const c = env[i + 1] ?? env[i]!;
    sm[i] = (a + 2 * b + c) / 4;
  }
  // Moving mean/std over a ~0.35s window for the adaptive threshold.
  const win = Math.max(3, Math.round(fps * 0.35));
  const delta = 0.6; // std multiplier
  const floorFrac = 1.15; // must also exceed 1.15× the local mean
  const minGap = Math.max(1, Math.round(fps * 0.08)); // ≥80ms between onsets

  const onsets: number[] = [];
  let lastIdx = -minGap - 1;
  for (let i = 1; i < n - 1; i++) {
    const v = sm[i]!;
    if (v <= sm[i - 1]! || v < sm[i + 1]!) continue; // not a local max
    // Local statistics.
    const lo = Math.max(0, i - win);
    const hi = Math.min(n, i + win + 1);
    let mean = 0;
    for (let j = lo; j < hi; j++) mean += sm[j]!;
    mean /= hi - lo;
    let varSum = 0;
    for (let j = lo; j < hi; j++) {
      const d = sm[j]! - mean;
      varSum += d * d;
    }
    const std = Math.sqrt(varSum / (hi - lo));
    const thresh = Math.max(mean * floorFrac, mean + delta * std);
    if (v < thresh) continue;
    if (i - lastIdx < minGap) {
      // Keep the stronger of two too-close peaks.
      if (onsets.length > 0 && v > sm[lastIdx]!) {
        onsets[onsets.length - 1] = i / fps;
        lastIdx = i;
      }
      continue;
    }
    onsets.push(i / fps);
    lastIdx = i;
  }
  return onsets;
}

/* ------------------------------ tempo ------------------------------------ */

/**
 * Estimate tempo (BPM) by autocorrelating the mean-removed onset envelope over
 * the lag range corresponding to 60–200 BPM. Guards octave errors: if a
 * half-tempo lag has comparable correlation and lands the BPM back in range,
 * prefer the interpretation whose grid better matches onsets is left to
 * `buildGrid`; here we return the raw best plus a couple of candidates.
 */
export function estimateTempo(env: Float64Array, fps: number): {
  bpm: number;
  periodFrames: number;
  candidates: number[];
} {
  const n = env.length;
  if (n < fps) return { bpm: 0, periodFrames: 0, candidates: [] };
  // Mean-remove.
  let mean = 0;
  for (let i = 0; i < n; i++) mean += env[i]!;
  mean /= n;
  const e = new Float64Array(n);
  for (let i = 0; i < n; i++) e[i] = env[i]! - mean;

  const minLag = Math.max(1, Math.round((60 / MAX_BPM) * fps));
  const maxLag = Math.min(n - 1, Math.round((60 / MIN_BPM) * fps));

  const scores: Array<{ lag: number; score: number }> = [];
  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += e[i]! * e[i + lag]!;
    // Normalise by overlap count so long lags aren't penalised.
    s /= n - lag;
    scores.push({ lag, score: s });
  }
  if (scores.length === 0) return { bpm: 0, periodFrames: 0, candidates: [] };
  scores.sort((a, b) => b.score - a.score);

  const best = scores[0]!;
  // Collect a few top candidate lags (well-separated) for grid selection to
  // resolve octave ambiguity (e.g. 120 vs 60 vs 240→clamped).
  const candLags: number[] = [];
  for (const s of scores) {
    if (candLags.length >= 6) break;
    if (candLags.every((l) => Math.abs(l - s.lag) > minLag * 0.5)) {
      candLags.push(s.lag);
    }
  }
  // Also add octave multiples/divisors of the best lag that fall in range.
  for (const mult of [0.5, 2]) {
    const l = Math.round(best.lag * mult);
    if (l >= minLag && l <= maxLag && candLags.every((x) => Math.abs(x - l) > 1)) {
      candLags.push(l);
    }
  }
  const candidates = candLags.map((l) => (60 * fps) / l);
  const bpm = (60 * fps) / best.lag;
  return { bpm, periodFrames: best.lag, candidates: candLags.slice() };
}

/* --------------------------- beat grid ----------------------------------- */

/**
 * For a fixed period (seconds), find the phase in [0, period) whose grid best
 * fits the ONSET times, and return that phase plus a fit score. The score is
 * the mean over onsets of a triangular kernel of the residual (distance to the
 * nearest grid line), so a perfectly on-grid onset set scores ~1 and a random
 * one scores ~0. Robust to missing/extra onsets, unlike energy-at-tick.
 */
function fitPhaseToOnsets(
  onsets: number[],
  periodSec: number,
): { phase: number; score: number } {
  if (onsets.length === 0 || periodSec <= 0) return { phase: 0, score: 0 };
  // Circular-mean phase estimate: map each onset to a phase angle, average.
  let sx = 0;
  let sy = 0;
  for (const o of onsets) {
    const ang = (2 * Math.PI * (o % periodSec)) / periodSec;
    sx += Math.cos(ang);
    sy += Math.sin(ang);
  }
  let phase = (Math.atan2(sy, sx) / (2 * Math.PI)) * periodSec;
  if (phase < 0) phase += periodSec;

  // Score = mean triangular kernel of residuals (tolerance = 15% of period,
  // capped at 60ms so tight grids aren't over-rewarded).
  const tol = Math.min(periodSec * 0.15, 0.06);
  const scoreAt = (ph: number): number => {
    let s = 0;
    for (const o of onsets) {
      let r = (o - ph) % periodSec;
      if (r < 0) r += periodSec;
      if (r > periodSec / 2) r = periodSec - r; // distance to nearest line
      s += Math.max(0, 1 - r / tol);
    }
    return s / onsets.length;
  };
  // Refine phase with a small local search around the circular-mean estimate.
  let best = { phase, score: scoreAt(phase) };
  const stepc = periodSec / 60;
  for (let d = -3; d <= 3; d++) {
    let ph = phase + d * stepc;
    ph = ((ph % periodSec) + periodSec) % periodSec;
    const sc = scoreAt(ph);
    if (sc > best.score) best = { phase: ph, score: sc };
  }
  return best;
}

/**
 * Choose the beat period + phase from candidate periods by fitting each to the
 * onsets. Prefers the candidate with the best onset fit; on a near-tie (fit
 * within 3%), prefers the FASTER tempo (shorter period) to avoid the classic
 * half-tempo octave error (e.g. reporting 60 for a 120 BPM track). Returns
 * {periodSec, phaseSec, score}.
 */
function chooseGrid(
  onsets: number[],
  candidatePeriodsSec: number[],
): { periodSec: number; phaseSec: number; score: number } {
  let best = { periodSec: candidatePeriodsSec[0] ?? 0, phaseSec: 0, score: -1 };
  for (const periodSec of candidatePeriodsSec) {
    if (periodSec <= 0) continue;
    const fit = fitPhaseToOnsets(onsets, periodSec);
    const better =
      fit.score > best.score * 1.03 ||
      (fit.score > best.score * 0.97 && periodSec < best.periodSec);
    if (best.score < 0 || better) {
      best = { periodSec, phaseSec: fit.phase, score: fit.score };
    }
  }
  return best;
}

/**
 * Refine period + phase by least-squares regression of the onsets against their
 * nearest integer beat index: t_onset ≈ phase + period·index. This removes the
 * sub-percent tempo drift that a coarse autocorrelation/IOI lag leaves behind.
 * Only onsets that fall within `tol` of a grid line contribute (inliers), so
 * spurious onsets don't skew the fit. Returns null if too few inliers.
 */
function refineGrid(
  onsets: number[],
  periodSec: number,
  phaseSec: number,
): { periodSec: number; phaseSec: number } | null {
  if (onsets.length < 3 || periodSec <= 0) return null;
  const tol = Math.min(periodSec * 0.25, 0.08);
  // Assign each onset a beat index relative to the current grid.
  const xs: number[] = [];
  const ys: number[] = [];
  for (const o of onsets) {
    const idx = Math.round((o - phaseSec) / periodSec);
    const gridT = phaseSec + idx * periodSec;
    if (Math.abs(o - gridT) <= tol) {
      xs.push(idx);
      ys.push(o);
    }
  }
  if (xs.length < 3) return null;
  // Linear regression y = a + b·x  → phase=a, period=b.
  const n = xs.length;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i]!;
    sy += ys[i]!;
    sxx += xs[i]! * xs[i]!;
    sxy += xs[i]! * ys[i]!;
  }
  const denom = n * sxx - sx * sx;
  if (Math.abs(denom) < 1e-9) return null;
  const b = (n * sxy - sx * sy) / denom; // period
  const a = (sy - b * sx) / n; // phase at index 0
  if (b <= 0) return null;
  return { periodSec: b, phaseSec: a };
}

/**
 * Materialise a beat grid over [0, durationSec] from a period + phase (seconds).
 * The grid is extended BACKWARD toward 0 so an early beat (e.g. a downbeat at
 * t≈0 the onset detector's first-frame flux may miss) is still represented.
 */
function materializeGrid(
  periodSec: number,
  phaseSec: number,
  durationSec: number,
): { bpm: number; offset: number; beats: number[] } {
  const beats: number[] = [];
  if (periodSec <= 0) return { bpm: 0, offset: 0, beats };
  // Earliest beat: step phase back to the smallest value >= 0 (or the first
  // beat that keeps the grid covering from near the origin).
  let offset = phaseSec;
  while (offset - periodSec >= -1e-6) offset -= periodSec;
  if (offset < -1e-6) offset += periodSec; // guard tiny negatives
  offset = Math.max(0, Math.round(offset * 1000) / 1000);
  for (let t = offset; t <= durationSec + 1e-6; t += periodSec) {
    beats.push(Math.round(t * 1000) / 1000);
  }
  const bpm = 60 / periodSec;
  return {
    bpm: Math.round(bpm * 100) / 100,
    offset,
    beats,
  };
}

/* ----------------------------- orchestrator ------------------------------ */

/**
 * Full beat analysis for a media file. Returns null if the audio is effectively
 * silent / too short. Never throws for empty input; ffmpeg/decode errors
 * propagate for the caller to catch.
 *
 * Strategy: onset detection (excellent for percussive content) drives BOTH
 * tempo refinement and phase; envelope autocorrelation seeds the candidate
 * periods (and their octave relatives) so we search the right neighbourhood.
 */
export async function analyzeBeatsDsp(
  inputPath: string,
  durationSec?: number,
): Promise<BeatAnalysis | null> {
  const pcm = await decodeAudio22k(inputPath);
  if (pcm.length < SAMPLE_RATE * 0.5) return null; // <0.5s of audio
  const dur = durationSec && durationSec > 0 ? durationSec : pcm.length / SAMPLE_RATE;

  const { env, fps } = onsetEnvelope(pcm);
  if (env.length === 0) return null;
  // Analysis latency: the spectral-flux peak lands ~half an FFT window after
  // the true transient (flux measures the energy RISE, which completes a frame
  // later). Compensate by shifting onset times earlier by FRAME/2 samples so
  // detected beats sit on the real transient rather than ~20ms behind it.
  const LATENCY = LATENCY_COMP_SEC;
  const onsetsRaw = pickOnsets(env, fps);
  const onsets = onsetsRaw
    .map((t) => Math.max(0, Math.round((t - LATENCY) * 1000) / 1000))
    .filter((t) => t >= 0);
  const { periodFrames } = estimateTempo(env, fps);
  if (periodFrames === 0) {
    return { bpm: 0, offset: 0, beats: [], onsets };
  }

  // Candidate periods (seconds): the autocorrelation best plus its octave
  // relatives (halved/doubled/tripled) clamped to the 60–200 BPM range, PLUS
  // the median onset inter-onset interval and its relatives (onset IOIs are the
  // most direct tempo evidence for click-like content).
  const acorrPeriod = periodFrames / fps;
  const candSet = new Set<number>();
  const addIfInRange = (p: number) => {
    const bpm = 60 / p;
    if (bpm >= MIN_BPM - 0.5 && bpm <= MAX_BPM + 0.5) {
      candSet.add(Math.round(p * 10000) / 10000);
    }
  };
  for (const mult of [0.25, 1 / 3, 0.5, 1, 2, 3, 4]) addIfInRange(acorrPeriod * mult);

  // Onset IOI evidence.
  if (onsets.length >= 3) {
    const iois: number[] = [];
    for (let i = 1; i < onsets.length; i++) iois.push(onsets[i]! - onsets[i - 1]!);
    iois.sort((a, b) => a - b);
    const medIoi = iois[Math.floor(iois.length / 2)]!;
    for (const mult of [0.5, 1, 2]) addIfInRange(medIoi * mult);
  }

  const chosen = chooseGrid(onsets, [...candSet]);
  // Least-squares refine period+phase against inlier onsets to kill drift.
  const refined =
    refineGrid(onsets, chosen.periodSec, chosen.phaseSec) ?? {
      periodSec: chosen.periodSec,
      phaseSec: chosen.phaseSec,
    };
  const grid = materializeGrid(refined.periodSec, refined.phaseSec, dur);
  return {
    bpm: grid.bpm,
    offset: grid.offset,
    beats: grid.beats,
    onsets,
    // The DSP path has no bar-level model; assume 4/4 from the first beat. It
    // is a usable cutting guide, but it is an assumption, not a detection —
    // hence `downbeatsEstimated`.
    downbeats: grid.beats.filter((_, i) => i % 4 === 0),
    downbeatsEstimated: true,
    source: "dsp",
  };
}

/* --------------------------- backend dispatch ----------------------------- */

/**
 * Full beat analysis for a media file, via the best available backend.
 *
 *   - `beat_this` (CPJKU) when the optional Python sidecar is installed. A
 *     learned tracker: holds tempo through rubato, sparse percussion, and live
 *     drift, and detects real DOWNBEATS rather than assuming 4/4.
 *   - the in-process spectral-flux DSP otherwise — no dependencies, strong on
 *     steady percussive material, which is most music people cut to.
 *
 * `LYRA_BEAT_BACKEND=dsp` pins the old behaviour; `=beat_this` makes the
 * sidecar mandatory-if-present (still falls back rather than failing the job,
 * but logs loudly). Default `auto` prefers beat_this and is silent when absent.
 *
 * Returns null if the audio is effectively silent / too short.
 */
export async function analyzeBeatsFile(
  inputPath: string,
  durationSec?: number,
): Promise<BeatAnalysis | null> {
  const pref = beatBackendPreference();
  if (pref !== "dsp") {
    const bt = await runBeatThis(inputPath);
    if (bt) {
      const { bpm, offset } = tempoFromBeats(bt.beats);
      return {
        bpm,
        offset,
        beats: bt.beats,
        // beat_this reports beats, not raw transients. Onsets feed snapping and
        // the waveform ticks, and beats are the useful subset for both, so we
        // publish them there too rather than leaving the field empty.
        onsets: bt.beats,
        downbeats: bt.downbeats,
        downbeatsEstimated: false,
        source: "beat_this",
      };
    }
  }
  return analyzeBeatsDsp(inputPath, durationSec);
}
