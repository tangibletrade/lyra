import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { FFMPEG_PATH } from "../media/ffmpeg.js";
import { getWhisper } from "./pipelines.js";
import { detectSpeechRegions, packRegions, unpackTime, type TimeRange } from "./speech-regions.js";

/**
 * Whisper transcription (Wave 3). Given a media file with audio:
 *   1. ffmpeg → 16kHz mono f32 PCM (Float32Array) — Whisper's expected input.
 *   2. pipeline("automatic-speech-recognition") with word timestamps, chunked.
 *   3. group words into utterances (punctuation or >0.8s gap) → transcript meta.
 *
 * Shape stored on asset meta:
 *   transcript: {
 *     text: string,
 *     language?: string,
 *     words: [{text, start, end}],           // flat word list (timeline math)
 *     utterances: [{start, end, text, words:[{text,start,end}]}],
 *   }
 */

export interface TranscriptWord {
  text: string;
  start: number;
  end: number;
  /** Wave 14D: diarized speaker label ("SPEAKER_1"), added post-transcription. */
  speaker?: string;
}

export interface TranscriptUtterance {
  start: number;
  end: number;
  text: string;
  words: TranscriptWord[];
  /** Wave 14D: diarized speaker label ("SPEAKER_1"), added post-transcription. */
  speaker?: string;
}

export interface Transcript {
  text: string;
  language?: string;
  words: TranscriptWord[];
  utterances: TranscriptUtterance[];
}

const SAMPLE_RATE = 16000;
/** Gap (seconds) between words that forces a new utterance. */
const UTTERANCE_GAP = 0.8;
/** Sentence-ending punctuation that closes an utterance. */
const SENTENCE_END = /[.!?。！？]$/;

/**
 * Decode a media file (or a [start, start+duration) range of it) to a mono
 * 16kHz Float32Array via ffmpeg (f32le PCM).
 *
 * Decodes to a temp file, not to stdout. The stdout path went through
 * execFile's 64 MB buffer, which at 16 kHz float mono is about 17 minutes of
 * audio — every longer clip threw "maxBuffer exceeded", transcription was
 * marked failed, and the longest, talkiest clips on a project silently became
 * silent b-roll to the planners. A file has no such cap.
 */
export async function decodeAudioF32(
  inputPath: string,
  range?: { start: number; duration: number },
): Promise<Float32Array> {
  const dir = await mkdtemp(resolve(tmpdir(), "lyra-pcm-"));
  const out = resolve(dir, "audio.f32");
  try {
    const args = ["-hide_banner", "-nostats", "-y"];
    if (range) args.push("-ss", String(Math.max(0, range.start)), "-t", String(Math.max(0, range.duration)));
    args.push("-i", inputPath, "-vn", "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "f32le", "-acodec", "pcm_f32le", out);
    await new Promise<void>((resolvePromise, reject) => {
      execFile(FFMPEG_PATH, args, { maxBuffer: 4 * 1024 * 1024 }, (err, _stdout, stderr) => {
        if (err) reject(new Error(`ffmpeg failed: ${err.message}\n${stderr?.toString?.() ?? ""}`));
        else resolvePromise();
      });
    });
    const buf = await readFile(out);
    const bytes = buf.byteLength - (buf.byteLength % 4);
    const aligned =
      buf.byteOffset % 4 === 0
        ? buf.buffer.slice(buf.byteOffset, buf.byteOffset + bytes)
        : Uint8Array.prototype.slice.call(buf, 0, bytes).buffer;
    return new Float32Array(aligned);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Silence inserted between packed speech regions so sentences stay apart. */
const PACK_GAP_SECONDS = 0.5;

/**
 * Concatenate only the speech regions of `audio` (whole-file PCM) with short
 * silences between them. Returns the packed buffer and the offsets needed to
 * map the model's timestamps back to source time.
 */
export function packSpeech(
  audio: Float32Array,
  regions: TimeRange[],
): { packed: Float32Array; map: ReturnType<typeof packRegions>["packed"] } {
  const { packed: map, totalSeconds } = packRegions(regions, PACK_GAP_SECONDS);
  const out = new Float32Array(Math.ceil(totalSeconds * SAMPLE_RATE));
  for (const r of map) {
    const from = Math.floor(r.start * SAMPLE_RATE);
    const to = Math.min(audio.length, Math.floor(r.end * SAMPLE_RATE));
    const at = Math.floor(r.packedStart * SAMPLE_RATE);
    if (to > from && at < out.length) out.set(audio.subarray(from, Math.min(to, from + (out.length - at))), at);
  }
  return { packed: out, map };
}

/**
 * Run Whisper on a decoded PCM buffer and return chunk-level results with word
 * timestamps. Returns the raw pipeline output normalized to {text, chunks}.
 */
async function runAsr(
  audio: Float32Array,
): Promise<{ text: string; chunks: Array<{ text: string; timestamp: [number, number] }> }> {
  const asr = await getWhisper();
  const out = await asr(audio, {
    return_timestamps: "word",
    chunk_length_s: 30,
    stride_length_s: 5,
  });
  const text: string = typeof out?.text === "string" ? out.text : "";
  const rawChunks: Array<{ text?: string; timestamp?: [number, number] }> =
    Array.isArray(out?.chunks) ? out.chunks : [];
  const chunks = rawChunks
    .filter((c) => Array.isArray(c.timestamp))
    .map((c) => ({
      text: (c.text ?? "").trim(),
      timestamp: [Number(c.timestamp![0]), Number(c.timestamp![1])] as [
        number,
        number,
      ],
    }))
    .filter((c) => c.text.length > 0 && Number.isFinite(c.timestamp[0]));
  return { text: text.trim(), chunks };
}

/** Group word chunks into utterances by punctuation or a >0.8s gap. */
export function groupUtterances(words: TranscriptWord[]): TranscriptUtterance[] {
  const utterances: TranscriptUtterance[] = [];
  let current: TranscriptWord[] = [];

  const flush = () => {
    if (current.length === 0) return;
    const start = current[0]!.start;
    const end = current[current.length - 1]!.end;
    const text = current.map((w) => w.text.trim()).join(" ").replace(/\s+/g, " ").trim();
    utterances.push({ start, end, text, words: current });
    current = [];
  };

  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const prev = current[current.length - 1];
    if (prev && w.start - prev.end > UTTERANCE_GAP) {
      flush();
    }
    current.push(w);
    // Close on sentence-ending punctuation, or when the line gets long.
    if (SENTENCE_END.test(w.text.trim()) || current.length >= 24) {
      flush();
    }
  }
  flush();
  return utterances;
}

/**
 * Transcribe a media file's audio. On any failure (model load, decode) throws;
 * callers should catch and mark analysis skipped/failed without blocking.
 *
 * Speech-first: `detectSpeechRegions` finds where anyone is talking (seconds
 * per hour of footage), only those regions are packed into the buffer the
 * model sees, and every timestamp is mapped back to source time. On vlog
 * footage that is most of an hour of file for a few minutes of model time.
 * When triage finds nothing to skip the whole file goes through exactly as
 * before, so the worst case is the old behaviour, minus the 17-minute cap.
 */
export async function transcribeFile(
  inputPath: string,
  opts: { durationHint?: number; onTriage?: (info: { speechSeconds: number; duration: number; regions: number }) => void } = {},
): Promise<Transcript> {
  const triage = await detectSpeechRegions(inputPath, opts.durationHint);
  if (triage == null) return { text: "", words: [], utterances: [] }; // no audio stream
  opts.onTriage?.({ speechSeconds: triage.speechSeconds, duration: triage.duration, regions: triage.regions.length });
  if (triage.regions.length === 0 || triage.speechSeconds < 0.1) {
    return { text: "", words: [], utterances: [] };
  }

  const wholeFile =
    triage.regions.length === 1 &&
    triage.regions[0]!.start <= 0.01 &&
    triage.regions[0]!.end >= triage.duration - 0.01;

  let audio: Float32Array;
  let map: ReturnType<typeof packRegions>["packed"] | null = null;
  if (wholeFile) {
    audio = await decodeAudioF32(inputPath);
  } else {
    // Decode once, then pack. The whole-file PCM is 3.8 MB per minute — an
    // hour is 230 MB, which is fine in memory and far cheaper than seeking
    // ffmpeg into the file once per region.
    const all = await decodeAudioF32(inputPath);
    const packed = packSpeech(all, triage.regions);
    audio = packed.packed;
    map = packed.map;
  }
  if (audio.length < SAMPLE_RATE * 0.1) {
    return { text: "", words: [], utterances: [] };
  }

  const { text, chunks } = await runAsr(audio);
  const back = (t: number): number => (map ? unpackTime(t, map) : t);
  const words: TranscriptWord[] = chunks.map((c) => {
    const start = back(c.timestamp[0]);
    const rawEnd =
      Number.isFinite(c.timestamp[1]) && c.timestamp[1] > c.timestamp[0]
        ? back(c.timestamp[1])
        : start + 0.2;
    return {
      text: c.text,
      start: round(start),
      // Some word chunks report a null/equal end; clamp to a small positive span.
      end: round(rawEnd > start ? rawEnd : start + 0.2),
    };
  });
  words.sort((a, b) => a.start - b.start);
  const utterances = groupUtterances(words);
  return { text, words, utterances };
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
