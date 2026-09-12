import { execFile } from "node:child_process";
import { FFMPEG_PATH, probe } from "../media/ffmpeg.js";

/**
 * Speech triage: find where anyone is talking BEFORE running Whisper.
 *
 * Whisper on CPU runs at roughly real time. A day of vlog footage is an hour
 * or more of file, of which a few minutes is speech and the rest is walking,
 * wind, and the camera pointed at things. Transcribing the whole file spends
 * the hour on silence. ffmpeg's `silencedetect` reads the audio track in a
 * few seconds per hour, so the complement of its silences — the speech
 * regions — is what gets decoded and sent to the model. On typical footage
 * that is a five-to-tenfold cut in model time for the same transcript.
 *
 * The threshold is deliberately loose (quiet talking must survive; wind and
 * traffic are fine to include). Missing a region costs a sentence; a false
 * region costs a few seconds of model time. Err toward inclusion.
 */

export interface TimeRange {
  start: number;
  end: number;
}

/** Silence below this is "nobody talking". Loose on purpose (see above). */
const SILENCE_DB = -38;
/** A gap has to last this long to count as silence at all. */
const MIN_SILENCE = 0.5;
/** Picture kept either side of a region so the first/last word is whole. */
const PAD = 0.3;
/** Regions closer than this are one stretch of talking. */
const MERGE_GAP = 0.6;
/** Anything shorter is a cough, a door, a single syllable. */
const MIN_REGION = 0.35;

/**
 * Parse ffmpeg's silencedetect log into silence ranges. Pure, so it is
 * testable without ffmpeg: lines look like
 *   [silencedetect @ 0x...] silence_start: 12.34
 *   [silencedetect @ 0x...] silence_end: 15.6 | silence_duration: 3.26
 */
export function parseSilences(stderr: string, duration: number): TimeRange[] {
  const out: TimeRange[] = [];
  let open: number | null = null;
  for (const line of stderr.split("\n")) {
    const s = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (s) {
      open = Math.max(0, Number(s[1]));
      continue;
    }
    const e = /silence_end:\s*(-?[\d.]+)/.exec(line);
    if (e && open != null) {
      const end = Number(e[1]);
      if (Number.isFinite(end) && end > open) out.push({ start: open, end });
      open = null;
    }
  }
  // A silence still open at EOF runs to the end of the file.
  if (open != null && duration > open) out.push({ start: open, end: duration });
  return out;
}

/**
 * The complement of `silences` inside [0, duration), padded, merged and
 * filtered. Pure. Returns the whole file as one region when nothing was
 * detected as silent (a music bed, constant noise) so the caller still
 * transcribes; returns [] when the whole file is silent.
 */
export function speechFromSilences(silences: TimeRange[], duration: number): TimeRange[] {
  if (!(duration > 0)) return [];
  const sorted = [...silences].sort((a, b) => a.start - b.start);
  const raw: TimeRange[] = [];
  let cursor = 0;
  for (const s of sorted) {
    if (s.start > cursor) raw.push({ start: cursor, end: s.start });
    cursor = Math.max(cursor, s.end);
  }
  if (cursor < duration) raw.push({ start: cursor, end: duration });

  // Pad, then merge anything that now touches or nearly touches.
  const merged: TimeRange[] = [];
  for (const r of raw) {
    const start = Math.max(0, r.start - PAD);
    const end = Math.min(duration, r.end + PAD);
    const prev = merged[merged.length - 1];
    if (prev && start - prev.end < MERGE_GAP) prev.end = Math.max(prev.end, end);
    else merged.push({ start, end });
  }
  return merged
    .filter((r) => r.end - r.start >= MIN_REGION)
    .map((r) => ({ start: round3(r.start), end: round3(r.end) }));
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/**
 * Detect speech regions in a media file. Resolves null when the file has no
 * audio stream. Never throws for a decode problem — a triage failure falls
 * back to "transcribe everything", which is only slower, never wrong.
 */
export async function detectSpeechRegions(
  inputPath: string,
  durationHint?: number,
): Promise<{ regions: TimeRange[]; duration: number; speechSeconds: number } | null> {
  let duration = durationHint ?? 0;
  let hasAudio = true;
  if (!(duration > 0)) {
    try {
      const info = await probe(inputPath);
      duration = info.duration ?? 0;
      hasAudio = info.hasAudio;
    } catch {
      /* fall through: ffmpeg below reports its own failure */
    }
  }
  if (!hasAudio) return null;

  let stderr: string;
  try {
    stderr = await new Promise<string>((resolvePromise, reject) => {
      execFile(
        FFMPEG_PATH,
        [
          "-hide_banner",
          "-nostats",
          "-i",
          inputPath,
          "-vn",
          "-af",
          `silencedetect=noise=${SILENCE_DB}dB:d=${MIN_SILENCE}`,
          "-f",
          "null",
          "-",
        ],
        { maxBuffer: 16 * 1024 * 1024 },
        (err, _out, errText) => {
          if (err) {
            reject(new Error(`silencedetect failed: ${err.message}`));
            return;
          }
          resolvePromise(errText.toString());
        },
      );
    });
  } catch {
    // Triage failed: treat the whole file as speech (slow path, still correct).
    if (!(duration > 0)) return null;
    return { regions: [{ start: 0, end: duration }], duration, speechSeconds: duration };
  }
  if (!(duration > 0)) {
    const m = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(stderr);
    if (m) duration = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }
  const regions = speechFromSilences(parseSilences(stderr, duration), duration);
  const speechSeconds = regions.reduce((s, r) => s + (r.end - r.start), 0);
  return { regions, duration, speechSeconds };
}

/* -------------------------------------------------------------------------- */
/* Region packing: many regions → one model call, times mapped back           */
/* -------------------------------------------------------------------------- */

/**
 * Where each region landed in the packed buffer. Regions are laid end to end
 * with `gapSeconds` of silence between them so the model does not run one
 * sentence into the next; `packedStart` is the region's offset in that buffer.
 */
export interface PackedRegion extends TimeRange {
  packedStart: number;
}

/** Plan the packing (pure): returns each region's offset and the total length. */
export function packRegions(
  regions: TimeRange[],
  gapSeconds: number,
): { packed: PackedRegion[]; totalSeconds: number } {
  const packed: PackedRegion[] = [];
  let cursor = 0;
  for (const r of regions) {
    packed.push({ ...r, packedStart: cursor });
    cursor += r.end - r.start + gapSeconds;
  }
  return { packed, totalSeconds: Math.max(0, cursor - gapSeconds) };
}

/**
 * Map a time in the packed buffer back to source time. A time that falls in
 * a gap between regions belongs to whichever region it is closest to, clamped
 * to that region's edge — a word cannot have been spoken in a gap we
 * inserted. Pure.
 */
export function unpackTime(t: number, packed: PackedRegion[]): number {
  if (packed.length === 0) return t;
  let best = packed[0]!;
  let bestDist = Infinity;
  for (const p of packed) {
    const len = p.end - p.start;
    const dist = t < p.packedStart ? p.packedStart - t : t > p.packedStart + len ? t - (p.packedStart + len) : 0;
    if (dist < bestDist) {
      bestDist = dist;
      best = p;
      if (dist === 0) break;
    }
  }
  const len = best.end - best.start;
  const local = Math.min(Math.max(t - best.packedStart, 0), len);
  return best.start + local;
}
