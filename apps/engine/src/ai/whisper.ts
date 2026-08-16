import { runFfmpeg } from "../media/ffmpeg.js";
import { getWhisper } from "./pipelines.js";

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

/** Decode a media file to a mono 16kHz Float32Array via ffmpeg (f32le PCM). */
export async function decodeAudioF32(inputPath: string): Promise<Float32Array> {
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
  // stdout is a Buffer of little-endian float32 samples. Reinterpret the bytes
  // instead of reading them one at a time — a 10-minute clip is ~10M samples,
  // and `readFloatLE` per sample costs seconds before Whisper even starts.
  // Float32Array requires a 4-byte-aligned offset; Buffers from a pipe usually
  // are, but copy when they aren't rather than throwing.
  const bytes = stdout.byteLength - (stdout.byteLength % 4);
  const aligned =
    stdout.byteOffset % 4 === 0
      ? stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + bytes)
      : Uint8Array.prototype.slice.call(stdout, 0, bytes).buffer;
  return new Float32Array(aligned);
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
 */
export async function transcribeFile(inputPath: string): Promise<Transcript> {
  const audio = await decodeAudioF32(inputPath);
  if (audio.length < SAMPLE_RATE * 0.1) {
    // Effectively silent / no audio — return an empty transcript gracefully.
    return { text: "", words: [], utterances: [] };
  }
  const { text, chunks } = await runAsr(audio);
  const words: TranscriptWord[] = chunks.map((c) => ({
    text: c.text,
    start: round(c.timestamp[0]),
    // Some word chunks report a null/equal end; clamp to a small positive span.
    end: round(
      Number.isFinite(c.timestamp[1]) && c.timestamp[1] > c.timestamp[0]
        ? c.timestamp[1]
        : c.timestamp[0] + 0.2,
    ),
  }));
  const utterances = groupUtterances(words);
  return { text, words, utterances };
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
