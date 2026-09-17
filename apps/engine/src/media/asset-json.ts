import type { AssetMeta } from "../db/repo.js";
import type { Shot } from "../ai/shots.js";

/**
 * Contract Asset JSON shape (CONTRACT.md "Asset JSON"):
 * `{id, projectId, kind, filename, status, duration?, width?, height?, fps?,
 *   originalUrl, proxyUrl?, thumbUrl?, waveformUrl?, transcript?, tags?, createdAt}`
 */
export interface AssetJson {
  id: string;
  projectId: string;
  kind: string;
  filename: string;
  status: string;
  duration?: number;
  width?: number;
  height?: number;
  fps?: number;
  hasAudio?: boolean;
  originalUrl: string;
  proxyUrl?: string;
  thumbUrl?: string;
  stripUrl?: string;
  waveformUrl?: string;
  transcript?: unknown;
  tags?: string[];
  sceneCuts?: number[];
  /** Per-shot analysis records — one per scene span (ai/shots.ts). */
  shots?: Shot[];
  /** Dominant colours + the caption roles derived from them (ai/palette.ts). */
  palette?: {
    colors: string[];
    background: string;
    text: string;
    accent: string;
  };
  /** Mean per-frame scene score (0–1) — how much the picture moves. */
  motion?: number;
  /** Measured caption geometry (reference assets only). */
  textLayout?: unknown;
  /** Wave 12B: beat grid + onsets for audio/music assets. */
  beats?: { bpm: number; offset: number; beats: number[]; onsets: number[] };
  language?: string;
  /** Wave 14D: friendly display names for diarized speaker labels. */
  speakerNames?: Record<string, string>;
  analysis?: Record<string, string>;
  /** Short summary of the transcript (first ~200 chars) for quick scanning. */
  transcriptSummary?: string;
  /** Render-safe CFR intermediate, present only for sparse-keyframe sources. */
  mezzanineUrl?: string;
  /** Keyframe spacing measured at ingest. */
  keyframeStats?: {
    count: number;
    meanGap: number;
    maxGap: number;
    probedSeconds: number;
  };
  /** Names the library sound effect this asset is a copy of, if any. */
  sfxName?: string;
  /** What this audio is for, when known. Drives music selection. */
  audioRole?: "music" | "voice" | "sfx" | "ambience";
  /** Wave 5: style/inspiration reference flag. */
  isReference?: boolean;
  /** Wave 5: derived transparent PNG URL after background removal. */
  backgroundRemoved?: { url: string };
  /** Wave 15-P1: cleaned-up ("Fix audio") variant URL. */
  audioFixedUrl?: string;
  /** Wave 15-P1: measured loudness/noise stats of the fixed variant. */
  audioFixStats?: {
    integratedLufs?: number;
    noiseFloorDbBefore?: number;
    noiseFloorDbAfter?: number;
  };
  /** Wave 15-P2: stock-provider provenance + attribution string. */
  stock?: {
    provider: string;
    id: string;
    attribution: string;
    sourceUrl?: string;
    author?: string;
  };
  /** G1 (Wave 19): generation recipe ("how this clip was made"). */
  generation?: {
    provider: string;
    model?: string;
    prompt: string;
    negativePrompt?: string;
    seed?: number;
    firstFrameAssetId?: string;
    lastFrameAssetId?: string;
    refImageAssetIds?: string[];
    params?: Record<string, unknown>;
    kind: "image" | "video";
    createdAt: number;
  };
  /** Capture time from format_tags.creation_time, normalized UTC ISO-8601. */
  recordedAt?: string;
  /** GPS position parsed from QuickTime location tags, when present. */
  location?: { lat: number; lon: number; altitude?: number; accuracy?: number };
  /** Capture device (make/model), when present. */
  device?: { make?: string; model?: string };
  error?: string;
  createdAt: number;
}

/** First ~200 chars of the transcript text, if any. */
function transcriptSummary(transcript: unknown): string | undefined {
  const text = (transcript as { text?: string } | undefined)?.text;
  if (typeof text !== "string" || text.length === 0) return undefined;
  return text.length > 200 ? text.slice(0, 199) + "…" : text;
}

export function toAssetJson(a: AssetMeta): AssetJson {
  return {
    id: a.id,
    projectId: a.projectId,
    kind: a.kind,
    filename: a.filename,
    status: a.status,
    duration: a.duration,
    width: a.width,
    height: a.height,
    fps: a.fps,
    hasAudio: a.hasAudio,
    originalUrl: a.originalUrl,
    proxyUrl: a.proxyUrl,
    thumbUrl: a.thumbUrl,
    stripUrl: a.stripUrl,
    waveformUrl: a.waveformUrl,
    transcript: a.transcript,
    tags: a.tags,
    sceneCuts: a.sceneCuts,
    shots: a.shots,
    palette: a.palette,
    motion: a.motion,
    textLayout: a.textLayout,
    beats: a.beats,
    language: a.language,
    speakerNames: a.speakerNames,
    analysis: a.analysis,
    transcriptSummary: transcriptSummary(a.transcript),
    mezzanineUrl: a.mezzanineUrl,
    keyframeStats: a.keyframeStats,
    sfxName: a.sfxName,
    audioRole: a.audioRole,
    isReference: a.isReference,
    backgroundRemoved: a.backgroundRemoved,
    audioFixedUrl: a.audioFixedUrl,
    audioFixStats: a.audioFixStats,
    stock: a.stock,
    generation: a.generation,
    recordedAt: a.recordedAt,
    location: a.location,
    device: a.device,
    error: a.error,
    createdAt: a.createdAt,
  };
}
