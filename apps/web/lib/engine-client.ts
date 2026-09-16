import type { Project } from "@lyra/timeline";
import { ENGINE_URL } from "./config";

/**
 * REST client for the Lyra engine. All mutations flow through `postOp` /
 * `postOpsBatch` (the single mutation entry points per CONTRACT.md). Errors
 * surface as `EngineError` so callers can toast/degrade.
 */

export interface ProjectSummary {
  id: string;
  name: string;
  width: number;
  height: number;
  fps: number;
  duration: number;
  updatedAt: string | number;
}

/** Asset JSON as returned by the engine (extends timeline Asset). */
/** Per-stage report + one-glance verdict returned by every auto-edit route. */
export interface AutoEditStage {
  stage: string;
  status: "applied" | "skipped";
  message: string;
  code?: string;
}

export interface AutoEditSummary {
  complete: boolean;
  durationSeconds: number;
  targetSeconds?: number;
  applied: string[];
  skipped: string[];
  problems: Array<{ stage: string; code: string; message: string }>;
  /** Non-blocking issues the final check found (missing footage, a loud mix,
   *  a silent cut) — never affects `complete`. Always present on this engine,
   *  but code reading it should still optional-chain: an older engine build
   *  won't send the field at all. */
  warnings: Array<{ stage: string; code: string; message: string }>;
}

export interface AutoEditPlanResult {
  ops?: Array<{ op: string; args: Record<string, unknown> }>;
  stages: AutoEditStage[];
  referenceFilename?: string;
  summary: AutoEditSummary;
  /** Findings from the final pass over the assembled timeline. */
  checks?: Array<{ code: string; severity: "fixed" | "warn"; message: string; itemIds: string[] }>;
  beats?: Array<{
    role: "hook" | "body" | "broll" | "payoff";
    assetId: string;
    filename: string;
    trimStart: number;
    trimEnd: number;
    length: number;
    text?: string;
    speaker?: string;
  }>;
  /** How the story was chosen: the judge's provider and notes, or "heuristic". */
  story?: { by: string; notes: string };
  /** Music brief plus a library pick or stock suggestions. */
  music?: {
    brief: {
      mood: string;
      energy: number;
      bpm: { target: number; min: number; max: number };
      durationSeconds: number;
      query: string;
      rationale: string;
    };
    pick?: { assetId: string; filename: string; bpm?: number; score: number; reason: string };
    stock?: Array<{
      provider: string;
      id: string;
      title: string;
      previewUrl?: string;
      downloadUrl: string;
      filename: string;
      duration?: number;
      attribution: string;
      sourceUrl?: string;
    }>;
    note?: string;
  };
  /** Subject-aware reframe of freshly-placed clips whose aspect doesn't match the canvas. */
  framing?: {
    reframed: number;
    skipped: Array<{ itemId: string; reason: string }>;
    detector?: string;
    itemIds: string[];
  };
}

export interface EngineAsset {
  id: string;
  projectId?: string;
  kind: "video" | "audio" | "image";
  filename: string;
  /**
   * `"error"` is terminal: probe/derivative generation failed hard and nothing
   * will retry it on its own (see `media/process.ts`). Test for it explicitly —
   * a bare `status !== "ready"` reads as "still working" and strands the asset
   * behind a spinner forever. `error` carries the reason.
   */
  status: "processing" | "ready" | "error";
  duration?: number;
  width?: number;
  height?: number;
  fps?: number;
  hasAudio?: boolean;
  originalUrl?: string;
  proxyUrl?: string;
  thumbUrl?: string;
  /** 10 frames tiled horizontally (videos). */
  stripUrl?: string;
  waveformUrl?: string;
  transcript?: unknown;
  transcriptSummary?: string;
  tags?: string[];
  /**
   * Dominant colours sampled from the asset's frames. On a reference asset these
   * drive the caption style, so the UI can show the user what is being applied.
   */
  palette?: {
    colors: string[];
    background: string;
    text: string;
    accent: string;
  };
  analysis?: Record<string, string>;
  /** Wave 14D: friendly display names for diarized speaker labels. */
  speakerNames?: Record<string, string>;
  /** Wave 12B: beat grid + onsets for audio/music assets (source-time seconds). */
  beats?: { bpm: number; offset: number; beats: number[]; onsets: number[] };
  /** Wave 5: marks a style/inspiration reference (hidden from Footage tab). */
  isReference?: boolean;
  /** Scene-cut timestamps (source-time seconds) — required for pacing/draft planning. */
  sceneCuts?: number[];
  /** Per-shot analysis records, when the shots-stage backfill has run on this asset. */
  shots?: unknown[];
  /** Wave 5: derived transparent PNG URL after background removal. */
  backgroundRemoved?: { url: string };
  /** Wave 15-P1: cleaned-up ("Fix audio") variant URL, when present. */
  audioFixedUrl?: string;
  /** Wave 15-P1: measured loudness/noise stats of the fixed variant. */
  audioFixStats?: {
    integratedLufs?: number;
    noiseFloorDbBefore?: number;
    noiseFloorDbAfter?: number;
  };
  /** G1 (Wave 19): generation recipe — present on generated assets. */
  generation?: GenerationRecipe;
  /** Why processing failed, when `status === "error"`. */
  error?: string;
  createdAt?: string | number;
}

/* -------------------------------- gen (G1) -------------------------------- */

export type GenKind = "image" | "video";

/** The recipe stamped on a generated asset: "how this clip was made". */
export interface GenerationRecipe {
  provider: string;
  model?: string;
  prompt: string;
  negativePrompt?: string;
  seed?: number;
  firstFrameAssetId?: string;
  lastFrameAssetId?: string;
  refImageAssetIds?: string[];
  params?: Record<string, unknown>;
  kind: GenKind;
  createdAt: number;
}

export type GenJobStatus = "queued" | "running" | "done" | "error";

export interface GenJob {
  id: string;
  projectId: string;
  status: GenJobStatus;
  recipe: GenerationRecipe;
  resultAssetId: string | null;
  addToTimeline: number | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface GenProviderInfo {
  id: string;
  label: string;
  kinds: GenKind[];
  requiresKey: boolean;
  note: string;
  configured: boolean;
}

export interface GenerateBody {
  kind?: GenKind;
  prompt: string;
  provider?: string;
  model?: string;
  seed?: number;
  negativePrompt?: string;
  firstFrameAssetId?: string;
  lastFrameAssetId?: string;
  refImageAssetIds?: string[];
  params?: Record<string, unknown>;
  addToTimeline?: number | null;
}

/** A footage-search result (semantic or substring). */
export interface SearchResult {
  assetId: string;
  filename: string;
  kind: string;
  score: number;
  matchType: "visual" | "transcript" | "substring";
  timestamp?: number;
  snippet?: string;
  thumbUrl?: string;
}

/** Wave 16-Q1: one ranked b-roll suggestion for an utterance. */
export interface BrollSuggestion {
  assetId: string;
  filename: string;
  kind: string;
  frameT: number;
  score: number;
  via: "visual" | "text" | "tag";
  thumbUrl?: string;
}

/** Wave 16-Q1: b-roll suggestions grouped per utterance. */
export interface BrollUtteranceResult {
  itemId: string;
  assetId: string;
  utterance: string;
  timelineTime: number;
  timelineEnd: number;
  suggestions: BrollSuggestion[];
}

export interface SuggestBrollResponse {
  itemId: string;
  results: BrollUtteranceResult[];
  semantic: boolean;
}

/** Built-in template/style presets from browseTemplatesAndStyles. */
export interface TemplatePreset {
  name: string;
  description: string;
  canvas: { width: number; height: number; fps: number };
}
export interface StylePreset {
  name: string;
  description: string;
  headingFont: string;
  bodyFont: string;
  colors: {
    background: string;
    text: string;
    accent: string;
    captionHighlight: string;
  };
  captionTemplate?: string;
}

export interface ProjectResponse {
  project: Project;
  version: number;
  assets: EngineAsset[];
}

/** Wave 16-Q2: a saved user-template summary (no skeleton payload). */
export interface UserTemplateSummary {
  id: string;
  name: string;
  description: string;
  width: number;
  height: number;
  fps: number;
  /** Number of empty media slots the user must fill after creating. */
  slotCount: number;
  createdAt: number;
}

/** Checkpoint metadata (Wave 7F) — the doc itself never leaves the engine. */
export interface CheckpointMeta {
  id: string;
  projectId: string;
  version: number;
  name: string;
  auto: boolean;
  createdAt: number;
}

/** One row of the merged history feed (op_log + checkpoint markers). */
export type HistoryEntry =
  | { type: "op"; op: string; version: number; at: number }
  | {
      type: "checkpoint";
      id: string;
      name: string;
      auto: boolean;
      version: number;
      at: number;
    };

export interface OpResponse {
  project: Project;
  version: number;
}

/** One filler/silence hit from POST /:id/detect-fillers (timeline seconds). */
export interface FillerHit {
  itemId: string;
  kind: "filler" | "silence";
  text?: string;
  start: number;
  end: number;
}

export interface DetectFillersResponse {
  count: number;
  fillers: number;
  silences: number;
  hits: FillerHit[];
}

/** One reframed video item's result from POST /:id/reframe. */
export interface ReframeItemResult {
  itemId: string;
  assetId: string;
  scale: number;
  detector: string;
  frameCount: number;
  detectedCount: number;
  xKeyframeCount: number;
  yKeyframeCount: number;
  panY: boolean;
  xTrend: { first: number; last: number };
}

export interface ReframeResponse {
  version: number;
  checkpointId: string | null;
  targetWidth: number;
  targetHeight: number;
  results: ReframeItemResult[];
  skipped: Array<{ itemId: string; reason: string }>;
}

/* ------------------------------- audio (15-P1) ---------------------------- */

/** Result of POST /:id/duck (auto-ducking music under speech). */
export interface DuckResponse {
  version: number;
  checkpointId: string | null;
  duckTo: number;
  padding: number;
  speechSpans: Array<{ start: number; end: number }>;
  results: Array<{
    itemId: string;
    trackId: string;
    assetId?: string;
    baseVolume: number;
    keyframeCount: number;
    duckedSpans: number;
  }>;
  skipped: Array<{ itemId: string; reason: string }>;
}

/** Result of POST /:id/assets/:aid/fix-audio (audio cleanup). */
export interface FixAudioResponse {
  asset: EngineAsset;
  audioFixedUrl: string;
  stats: {
    integratedLufs?: number;
    noiseFloorDbBefore?: number;
    noiseFloorDbAfter?: number;
  };
}

/* ----------------------------- export matrix (15-P2) ---------------------- */

export type ExportAspect = "16:9" | "9:16" | "1:1";

export interface ExportMatrixJob {
  aspect: ExportAspect;
  label: string;
  width: number;
  height: number;
  reframed: boolean;
  jobId: string;
  reframe?: {
    itemCount: number;
    detector?: string;
    skipped: Array<{ itemId: string; reason: string }>;
  };
}

export interface ExportMatrixResponse {
  projectId: string;
  jobs: ExportMatrixJob[];
}

/** Post-render inspection of the finished file (engine's render/inspect.ts). */
export interface RenderReport {
  durationSeconds?: number;
  width?: number;
  height?: number;
  lufs?: number;
  truePeakDb?: number;
  blackSpans: Array<{ start: number; end: number }>;
  silentSpans: Array<{ start: number; end: number }>;
  findings: Array<{ code: string; severity: "warn" | "error"; message: string }>;
  inspectedMs: number;
}

/** One row from GET /api/projects/:id/exports (persistent per-project list). */
export interface ExportListItem {
  jobId: string;
  status: "queued" | "rendering" | "done" | "error";
  progress: number;
  outputUrl?: string;
  error?: string;
  createdAt: number;
  report?: RenderReport;
}

/* -------------------------------- stock (15-P2) --------------------------- */

export type StockProvider = "pexels" | "freesound";
export type StockMediaType = "video" | "photo" | "audio";

export interface StockResult {
  provider: StockProvider;
  id: string;
  type: StockMediaType;
  title: string;
  thumbUrl?: string;
  previewUrl?: string;
  downloadUrl: string;
  filename: string;
  duration?: number;
  width?: number;
  height?: number;
  author?: string;
  attribution: string;
  sourceUrl?: string;
}

export interface StockSearchResponse {
  provider: StockProvider;
  query: string;
  configured: boolean;
  results: StockResult[];
}

export interface StockImportBody {
  provider: StockProvider;
  id: string;
  type: StockMediaType;
  downloadUrl: string;
  filename: string;
  attribution?: string;
  sourceUrl?: string;
  author?: string;
}

export interface StockSettingsResponse {
  hasPexelsKey: boolean;
  pexelsKeyMasked?: string;
  hasFreesoundKey: boolean;
  freesoundKeyMasked?: string;
  hasEnvPexels?: boolean;
  hasEnvFreesound?: boolean;
  pexels: boolean;
  freesound: boolean;
}

/* ----------------------------- review links (13V) ------------------------- */

export interface ReviewShare {
  token: string;
  projectId: string;
  version: number;
  allowComments: boolean;
  status: "active" | "revoked";
  createdAt: number;
  expiresAt: number | null;
  live: boolean;
  /** Present on list responses. */
  commentCount?: number;
  unresolvedCount?: number;
}

export interface ReviewComment {
  id: string;
  projectId: string;
  shareToken: string;
  author: string;
  /** Timestamp in seconds. */
  t: number;
  body: string;
  resolved: boolean;
  createdAt: number;
}

export interface ReviewExportStatus {
  status: "queued" | "rendering" | "done" | "error" | "none";
  progress: number;
  outputUrl?: string;
  error?: string;
}

export interface ReviewMeta {
  token: string;
  projectName: string;
  width?: number;
  height?: number;
  fps: number;
  allowComments: boolean;
  createdAt: number;
  expiresAt: number | null;
  export: ReviewExportStatus;
  comments: ReviewComment[];
}

/* ------------------------------ personas (17) ----------------------------- */

export interface PersonaPlatform {
  platform: string;
  aspect: string;
  durationTargetSec: number;
}

export type PersonaEmojiPolicy = "none" | "sparing" | "expressive" | "food";

export interface Persona {
  id: string;
  name: string;
  description: string;
  tonePrompt: string;
  platforms: PersonaPlatform[];
  captionTemplate: string;
  stylePreset: string;
  memeIntensity: number;
  sfxPalette: string[];
  hashtags: string[];
  cta: string;
  emojiPolicy: PersonaEmojiPolicy;
  /** Learned house style from aligning this creator's posted vlogs to their raw footage. */
  editNotes?: string;
  builtin: boolean;
  createdAt: number;
  updatedAt: number;
}

export type PersonaInput = Partial<Omit<Persona, "id" | "builtin" | "createdAt" | "updatedAt">> & {
  name: string;
  tonePrompt: string;
};

/** Mirrors apps/engine/src/ai/style-learn.ts LearnedStyle. */
export interface LearnedStyle {
  sampleSize: number;
  captionTemplate?: string;
  captionStyle?: Record<string, unknown>;
  platforms: Array<{ aspect: string; durationTargetSec: number; samples: number }>;
  memeIntensity?: number;
  sfxPalette: string[];
  brollShare?: number;
  musicVolume?: number;
  medianBeatSeconds?: number;
  evidence: string[];
}

/* ------------------------------ brand kits (M1) --------------------------- */

export interface BrandColors {
  primary: string;
  secondary: string;
  accent: string;
  background: string;
  text: string;
  extra: string[];
}

export interface BrandFonts {
  heading: string;
  body: string;
}

export interface BrandVoice {
  tonePrompt: string;
  doWords: string[];
  dontWords: string[];
  emojiPolicy: PersonaEmojiPolicy;
}

export interface BrandKit {
  id: string;
  ownerId: string;
  name: string;
  sourceUrl?: string;
  logoUrl?: string;
  logoMarkUrl?: string;
  colors: BrandColors;
  fonts: BrandFonts;
  voice: BrandVoice;
  hashtags: string[];
  cta?: string;
  tagline?: string;
  autoExtractFailed?: boolean;
  createdAt: number;
  updatedAt: number;
}

export type BrandKitInput = {
  name: string;
  sourceUrl?: string;
  logoUrl?: string;
  logoMarkUrl?: string;
  colors?: Partial<BrandColors>;
  fonts?: Partial<BrandFonts>;
  voice?: Partial<BrandVoice>;
  hashtags?: string[];
  cta?: string;
  tagline?: string;
  autoExtractFailed?: boolean;
};

export interface BrandIngestResult {
  draft: BrandKitInput;
  logoAsset?: unknown;
  autoExtractFailed: boolean;
  notes: string[];
}

/* -------------------------------- SFX (17) -------------------------------- */

export interface SfxEntry {
  name: string;
  filename: string;
  url: string;
  duration: number;
}

/* -------------------------------- clip farm (18) -------------------------- */

export type FarmRunStatus =
  | "queued"
  | "mining"
  | "assembling"
  | "done"
  | "error"
  | "deleted";

export type FarmClipStatus =
  | "assembling"
  | "exporting"
  | "ready"
  | "error"
  | "flagged";

export interface FarmRun {
  id: string;
  sourceProjectId: string;
  sourceAssetIds: string[];
  personas: string[];
  params: { clipsPerPersona: number; variation?: number };
  status: FarmRunStatus;
  note: string;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  /** Present on list responses. */
  clipCount?: number;
  readyCount?: number;
  approvedCount?: number;
}

export interface FarmClipExportStatus {
  aspect: string;
  jobId: string;
  status: string;
  progress: number;
  outputUrl?: string;
}

export interface FarmClip {
  id: string;
  runId: string;
  projectId: string;
  persona: string;
  personaName: string;
  score: number;
  hook: string;
  caption: string;
  segmentStart: number;
  segmentEnd: number;
  durationSec: number;
  mainItemId: string | null;
  exports: Array<{ aspect: string; jobId: string }>;
  status: FarmClipStatus;
  approved: boolean;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  /** Attached by GET run / PATCH clip. */
  exportStatuses?: FarmClipExportStatus[];
}

export class EngineError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "EngineError";
    this.status = status;
    this.code = code;
  }
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${ENGINE_URL}${path}`, {
      ...init,
      // Send the session cookie so the engine can resolve the user (cloud mode).
      // In local mode the engine ignores it. Harmless either way.
      credentials: "include",
      headers: {
        ...(init?.body && !(init.body instanceof FormData)
          ? { "content-type": "application/json" }
          : {}),
        ...init?.headers,
      },
    });
  } catch (e) {
    throw new EngineError(0, `Cannot reach engine at ${ENGINE_URL}`);
  }
  if (!res.ok) {
    let code: string | undefined;
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (body?.error) {
        code = body.error.code;
        message = body.error.message ?? message;
      }
    } catch {
      /* non-json error body */
    }
    throw new EngineError(res.status, message, code);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

const UPLOAD_CHUNK = 8 * 1024 * 1024;
const UPLOAD_RETRIES = 6;

function uploadKey(projectId: string, f: File): string {
  return `lyra.upload.${projectId}.${f.name}.${f.size}.${f.lastModified}`;
}

/** One file, resumable. See `engine.uploadAssets`. */
async function uploadOneResumable(
  projectId: string,
  f: File,
  onSent?: (bytes: number) => void,
): Promise<EngineAsset> {
  const base = `/api/projects/${encodeURIComponent(projectId)}/uploads`;
  const key = uploadKey(projectId, f);

  // Reuse an open upload for this exact file when one exists and the engine
  // still knows it; otherwise open a fresh one.
  let uploadId: string | null = null;
  let received = 0;
  try {
    uploadId = window.localStorage.getItem(key);
  } catch {
    /* storage may be unavailable */
  }
  if (uploadId) {
    try {
      const st = await req<{ received: number; size: number }>(`${base}/${encodeURIComponent(uploadId)}`);
      received = st.size === f.size ? st.received : 0;
      if (st.size !== f.size) uploadId = null;
    } catch {
      uploadId = null;
    }
  }
  if (!uploadId) {
    const opened = await req<{ uploadId: string; received: number }>(base, {
      method: "POST",
      body: JSON.stringify({ filename: f.name, size: f.size, mime: f.type }),
    });
    uploadId = opened.uploadId;
    received = opened.received;
    try {
      window.localStorage.setItem(key, uploadId);
    } catch {
      /* ignore */
    }
  }

  while (received < f.size) {
    const chunk = f.slice(received, Math.min(f.size, received + UPLOAD_CHUNK));
    let attempt = 0;
    for (;;) {
      try {
        const res = await fetch(`${ENGINE_URL}${base}/${encodeURIComponent(uploadId)}?offset=${received}`, {
          method: "PUT",
          body: chunk,
          credentials: "include",
          headers: { "content-type": "application/octet-stream" },
        });
        if (res.status === 409) {
          // The engine is at a different byte than we think — trust it.
          const body = (await res.json().catch(() => ({}))) as { received?: number };
          if (typeof body.received === "number") received = body.received;
          break;
        }
        if (!res.ok) throw new EngineError(res.status, `chunk upload failed (${res.status})`);
        const body = (await res.json()) as { received: number };
        received = body.received;
        onSent?.(received);
        break;
      } catch (err) {
        attempt++;
        if (attempt > UPLOAD_RETRIES) throw err;
        await new Promise((r) => setTimeout(r, Math.min(15_000, 500 * 2 ** attempt)));
      }
    }
  }

  const asset = await req<EngineAsset>(`${base}/${encodeURIComponent(uploadId)}/complete`, {
    method: "POST",
    body: JSON.stringify({}),
  });
  try {
    window.localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
  return asset;
}

/** Mirrors apps/engine/src/ai/reference-moves.ts MovesProfile. */
export interface MovesProfile {
  durationSeconds?: number;
  shotCount: number;
  medianShotSeconds?: number;
  cutsPerMinute?: number;
  jumpCuts: number;
  jumpCutsPerMinute: number;
  cutsOnBeatFraction?: number;
  beatSynced: boolean;
  freezes: Array<{ start: number; end: number }>;
  freezesPerMinute: number;
  energy: "static" | "gentle" | "energetic" | "unknown";
  lines: string[];
  suggest: {
    punchIns?: { cadence: number; intensity: 0 | 1 | 2 | 3; maxPerMinute: number };
    freezes: number;
  };
}

export const engine = {
  health: () => req<{ ok: boolean }>("/health"),

  listProjects: () => req<ProjectSummary[]>("/api/projects"),

  createProject: (body: {
    name?: string;
    width?: number;
    height?: number;
    fps?: number;
    template?: string;
    styleName?: string;
    /** Wave 16-Q2: create from a saved user template (empty media slots). */
    userTemplateId?: string;
  }) =>
    req<{ project: Project; fromTemplate?: string; slotCount?: number }>(
      "/api/projects",
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),

  /* --------------------------- user templates (16-Q2) -------------------- */

  /** Save a project as a reusable user template (structure + style + canvas). */
  saveAsTemplate: (id: string, body: { name: string; description?: string }) =>
    req<{ template: UserTemplateSummary }>(
      `/api/projects/${encodeURIComponent(id)}/save-as-template`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  /** List the user's saved templates (summaries). */
  listMyTemplates: () =>
    req<{ templates: UserTemplateSummary[] }>("/api/projects/templates/mine"),

  /** Delete a saved user template. */
  deleteTemplate: (templateId: string) =>
    req<{ ok: boolean }>(
      `/api/projects/templates/${encodeURIComponent(templateId)}`,
      { method: "DELETE" },
    ),

  getProject: (id: string) =>
    req<ProjectResponse>(`/api/projects/${encodeURIComponent(id)}`),

  deleteProject: (id: string) =>
    req<{ ok: boolean }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  renameProject: (id: string, name: string) =>
    req<OpResponse>(`/api/projects/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ name }),
    }),

  duplicateProject: (id: string) =>
    req<{ project: Project }>(
      `/api/projects/${encodeURIComponent(id)}/duplicate`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  undo: (id: string) =>
    req<OpResponse>(`/api/projects/${encodeURIComponent(id)}/undo`, {
      method: "POST",
      body: JSON.stringify({}),
    }),

  redo: (id: string) =>
    req<OpResponse>(`/api/projects/${encodeURIComponent(id)}/redo`, {
      method: "POST",
      body: JSON.stringify({}),
    }),

  /* ------------------------- checkpoints / history ------------------------ */

  listCheckpoints: (id: string) =>
    req<{ checkpoints: CheckpointMeta[] }>(
      `/api/projects/${encodeURIComponent(id)}/checkpoints`,
    ),

  saveCheckpoint: (id: string, name?: string) =>
    req<{ checkpoint: CheckpointMeta }>(
      `/api/projects/${encodeURIComponent(id)}/checkpoints`,
      { method: "POST", body: JSON.stringify(name ? { name } : {}) },
    ),

  restoreCheckpoint: (id: string, checkpointId: string) =>
    req<OpResponse & { preRestoreCheckpoint: CheckpointMeta }>(
      `/api/projects/${encodeURIComponent(id)}/checkpoints/${encodeURIComponent(checkpointId)}/restore`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  deleteCheckpoint: (id: string, checkpointId: string) =>
    req<{ ok: boolean }>(
      `/api/projects/${encodeURIComponent(id)}/checkpoints/${encodeURIComponent(checkpointId)}`,
      { method: "DELETE" },
    ),

  getHistory: (id: string) =>
    req<{ entries: HistoryEntry[] }>(
      `/api/projects/${encodeURIComponent(id)}/history`,
    ),

  postOp: (id: string, op: string, args: Record<string, unknown>) =>
    req<OpResponse>(`/api/projects/${encodeURIComponent(id)}/ops`, {
      method: "POST",
      body: JSON.stringify({ op, args }),
    }),

  postOpsBatch: (id: string, ops: Array<{ op: string; args: Record<string, unknown> }>) =>
    req<OpResponse>(`/api/projects/${encodeURIComponent(id)}/ops/batch`, {
      method: "POST",
      body: JSON.stringify({ ops }),
    }),

  getAssets: (id: string) =>
    req<EngineAsset[]>(`/api/projects/${encodeURIComponent(id)}/assets`),

  /** Detect filler words + dead-air silences across the placed transcripts. */
  detectFillers: (
    id: string,
    body: { startSeconds?: number; endSeconds?: number } = {},
  ) =>
    req<DetectFillersResponse>(
      `/api/projects/${encodeURIComponent(id)}/detect-fillers`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  /**
   * Wave 13R: auto-reframe video items onto a target canvas with subject
   * tracking. Non-destructive (checkpoints "Before auto-reframe"). Pass the
   * target dims (usually right after a resizeCanvas) and optional itemIds.
   */
  reframe: (
    id: string,
    body: {
      targetWidth?: number;
      targetHeight?: number;
      itemIds?: string[];
      forceFallback?: boolean;
    } = {},
  ) =>
    req<ReframeResponse>(`/api/projects/${encodeURIComponent(id)}/reframe`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  /**
   * Wave 15-P1: auto-duck music/audio-bed items under speech. Writes `volume`
   * keyframes on overlapping audio items. Non-destructive (checkpoint first).
   */
  duck: (
    id: string,
    body: {
      targetItemIds?: string[];
      duckTo?: number;
      padding?: number;
      restoreGap?: number;
    } = {},
  ) =>
    req<DuckResponse>(`/api/projects/${encodeURIComponent(id)}/duck`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  /**
   * Wave 15-P1: clean up an asset's audio (highpass + denoise + loudnorm) into a
   * `fixed.m4a` variant. Set an item's `useFixedAudio` to play it.
   */
  fixAudio: (id: string, assetId: string) =>
    req<FixAudioResponse>(
      `/api/projects/${encodeURIComponent(id)}/assets/${encodeURIComponent(assetId)}/fix-audio`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  /**
   * Upload files resumably: each file is opened on the engine, sent in 8 MiB
   * chunks at explicit offsets, and completed when the last byte lands. A
   * dropped connection (a phone walking between cells) retries the chunk with
   * backoff and, after a reload, resumes from the byte the engine reports —
   * the upload id is remembered per file in localStorage. Files go up
   * sequentially so a slow link never has ten multi-GB bodies in flight.
   *
   * `onProgress(done, total, current, fraction)` fires per chunk; `fraction`
   * is bytes sent across the whole batch, 0–1.
   */
  uploadAssets: async (
    id: string,
    files: File[],
    onProgress?: (done: number, total: number, current: File, fraction: number) => void,
  ) => {
    const created: EngineAsset[] = [];
    const totalBytes = files.reduce((n, f) => n + f.size, 0) || 1;
    let sentBytes = 0;
    for (const f of files) {
      const before = sentBytes;
      const asset = await uploadOneResumable(id, f, (sent) => {
        onProgress?.(created.length, files.length, f, (before + sent) / totalBytes);
      });
      sentBytes = before + f.size;
      created.push(asset);
    }
    onProgress?.(created.length, files.length, files[files.length - 1]!, 1);
    return created;
  },

  deleteAsset: (id: string, assetId: string) =>
    req<{ ok: boolean }>(
      `/api/projects/${encodeURIComponent(id)}/assets/${encodeURIComponent(assetId)}`,
      { method: "DELETE" },
    ),

  /** Semantic footage search (GET /search?q=). */
  search: (id: string, q: string, limit = 12) =>
    req<{
      query: string;
      mode: "semantic" | "substring";
      results: SearchResult[];
      count: number;
    }>(
      `/api/projects/${encodeURIComponent(id)}/search?q=${encodeURIComponent(q)}&limit=${limit}`,
    ),

  /**
   * Wave 16-Q1: suggest b-roll for a video item's transcript utterances. Ranks
   * the project's other image/video assets (cross-modal CLIP + text + tags).
   * Read-only — place a pick via addMedia on an overlay track.
   */
  suggestBroll: (id: string, itemId: string, perUtterance = 4) =>
    req<SuggestBrollResponse>(
      `/api/projects/${encodeURIComponent(id)}/suggest-broll`,
      {
        method: "POST",
        body: JSON.stringify({ itemId, perUtterance }),
      },
    ),

  /** Toggle an asset's isReference flag. */
  setAssetReference: (id: string, assetId: string, isReference: boolean) =>
    req<{ asset: EngineAsset }>(
      `/api/projects/${encodeURIComponent(id)}/assets/${encodeURIComponent(assetId)}`,
      { method: "PATCH", body: JSON.stringify({ isReference }) },
    ),

  /**
   * Wave 14D: rename diarized speakers. Pass a partial map (label → display
   * name); an empty string clears an override. Returns the updated asset.
   */
  setSpeakerNames: (
    id: string,
    assetId: string,
    speakerNames: Record<string, string>,
  ) =>
    req<{ asset: EngineAsset }>(
      `/api/projects/${encodeURIComponent(id)}/assets/${encodeURIComponent(assetId)}`,
      { method: "PATCH", body: JSON.stringify({ speakerNames }) },
    ),

  /** Wave 14D: (re)run speaker diarization on an asset that has a transcript. */
  diarizeAsset: (id: string, assetId: string) =>
    req<{
      status: "done" | "skipped";
      speakers: number;
      labels: string[];
      model?: string;
      reason?: string;
      asset: EngineAsset;
    }>(
      `/api/projects/${encodeURIComponent(id)}/assets/${encodeURIComponent(assetId)}/diarize`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  /** Remove the background from an image asset → new transparent-PNG asset. */
  removeBackground: (id: string, assetId: string) =>
    req<{ asset: EngineAsset }>(
      `/api/projects/${encodeURIComponent(id)}/assets/${encodeURIComponent(assetId)}/remove-background`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  /** Wave 12B: (re)run beat/onset detection on an audio/video asset. */
  analyzeBeats: (id: string, assetId: string) =>
    req<{
      asset: EngineAsset;
      beats: { bpm: number; offset: number; beats: number[]; onsets: number[] } | null;
    }>(
      `/api/projects/${encodeURIComponent(id)}/assets/${encodeURIComponent(assetId)}/analyze-beats`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  /** Re-run AI analysis (transcription + scenes + tagging) for a single asset. */
  analyzeAsset: (id: string, assetId: string) =>
    req<{ queued: boolean; assetId: string; pending: number }>(
      `/api/projects/${encodeURIComponent(id)}/assets/${encodeURIComponent(assetId)}/analyze`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  /**
   * Apply the project's brand kit over the existing edit: brand colours + brand
   * typeface on captions/titles, leaving reference-derived size, position,
   * timing and stroke width alone. Post the ops via runOps for one undo.
   */
  planBrandApply: (id: string, opts?: { includeText?: boolean }) =>
    req<{
      ops: Array<{ op: string; args: Record<string, unknown> }>;
      captionsRestyled: number;
      textRestyled: number;
      mapping: { fill: string; activeFill: string; stroke: string; font: string };
      brandName: string;
    }>(`/api/projects/${encodeURIComponent(id)}/brand/apply/plan`, {
      method: "POST",
      body: JSON.stringify(opts ?? {}),
    }),

  /**
   * Build caption items from the placed transcripts and return them as ops
   * (same builder as the `addCaptions` MCP tool). Post them via
   * `postOpsBatch`/`runOps` so captions land in the normal undo history.
   */
  planCaptions: (
    id: string,
    opts?: {
      style?: string;
      trackId?: string;
      maxWordsPerCaption?: number;
      /** Clear existing caption items in the same batch (avoids stacking duplicates). */
      replace?: boolean;
      /**
       * "reference" forces the reference video's palette even when a brand kit
       * is attached (a kit otherwise wins and the reference has no visible
       * effect). Omit for the normal brand → reference → persona chain.
       */
      styleFrom?: "auto" | "reference" | "brand";
    },
  ) =>
    req<{
      ops: Array<{ op: string; args: Record<string, unknown> }>;
      count: number;
      speakers: string[];
      /** "brand" | "reference:<file>" | "persona" | "default" | "explicit". */
      styleSource: string;
      /** Caption items already on the timeline before this call. */
      existingCaptions: number;
      replaced: number;
    }>(`/api/projects/${encodeURIComponent(id)}/captions/plan`, {
      method: "POST",
      body: JSON.stringify(opts ?? {}),
    }),

  /**
   * Plan a retime of the timeline toward the reference video's cutting rhythm
   * (median shot length). Returns ops (not applied) — post them via
   * `postOpsBatch`/`runOps` so the whole retime lands as a single undo, same
   * contract as `planCaptions`/`planBrandApply`. Throws EngineError with code
   * NO_REFERENCE (no analyzed reference set), NO_REFERENCE_RHYTHM (reference
   * has no scene-cut data), or NOTHING_TO_TIGHTEN (every clip already at/under
   * the target) — surface each as its own toast rather than a generic failure.
   */
  planPacing: (
    id: string,
    opts?: { assetId?: string; tolerance?: number; minClipSeconds?: number },
  ) =>
    req<{
      ops: Array<{ op: string; args: Record<string, unknown> }>;
      reference: { shotCount: number; medianShotLength: number; p25: number; p75: number; cutsPerMinute: number };
      current: { clipCount: number; medianClipLength: number; pace: string };
      targetShotLength: number;
      changes: Array<{ itemId: string; filename: string; before: number; after: number }>;
      secondsRemoved: number;
      referenceFilename: string;
    }>(`/api/projects/${encodeURIComponent(id)}/pacing/plan`, {
      method: "POST",
      body: JSON.stringify(opts ?? {}),
    }),

  /**
   * Plan a shot-matched rough draft from the user's own footage: pick spans
   * that reproduce the reference's shot count, order, and per-shot durations,
   * and return them as `addItem` ops (not applied) — same contract as
   * `planCaptions`/`planPacing`, so the editor posts them through a single
   * `postOpsBatch`/`runOps` call for one undo step.
   *
   * Calls `/draft/plan` — placement only, and it requires a reference. For the
   * full staged edit use `planAutoEdit` below, which returns the whole batch
   * unapplied and does not require a reference. (Both satisfy the single-undo
   * contract this wrapper shares with its neighbours; so does the server-side
   * `/draft/build` now, but planning client-side keeps the undo entry local.)
   *
   * Throws EngineError with code NO_REFERENCE (no analyzed reference set),
   * NO_REFERENCE_RHYTHM (reference has no scene-cut data), or
   * NOTHING_TO_PLACE (no footage span could be assigned to any reference
   * shot) — surface each as its own message rather than a generic failure.
   */
  planDraft: (id: string, opts?: { assetId?: string; trackId?: string }) =>
    req<{
      ops: Array<{ op: string; args: Record<string, unknown> }>;
      referenceRhythm: { medianShotLength: number; p25: number; p75: number; cutsPerMinute: number };
      shotCount: number;
      assignments: Array<{
        shotIndex: number;
        targetLength: number;
        assetId: string;
        filename: string;
        trimStart: number;
        trimEnd: number;
        score: number;
      }>;
      referenceFilename: string;
    }>(`/api/projects/${encodeURIComponent(id)}/draft/plan`, {
      method: "POST",
      body: JSON.stringify(opts ?? {}),
    }),

  /**
   * Plan the full auto-edit and return the ops UNAPPLIED, so the editor lands
   * the whole thing as one undo via `runOps` — same contract as `planCaptions`
   * / `planPacing` / `planDraft`.
   *
   * Unlike `planDraft`, a reference video is optional: the stages that need one
   * (place, pacing, grade) come back `status: "skipped"` with code
   * NO_REFERENCE, and captions + audio still run off the footage's own
   * transcript. `stages` is the per-stage report to surface in the UI — a
   * skipped stage is normal, not an error.
   */
  planAutoEdit: (
    id: string,
    opts?: {
      assetId?: string;
      trackId?: string;
      replace?: boolean;
      masterLoudness?: boolean;
      /** Cut the footage to this length with no reference (story assembly). */
      targetSeconds?: number;
    },
  ) =>
    req<AutoEditPlanResult>(`/api/projects/${encodeURIComponent(id)}/draft/auto/plan`, {
      method: "POST",
      body: JSON.stringify(opts ?? {}),
    }),

  /**
   * "Make a 30s / 60s vlog": the one-button cut from an empty timeline.
   * Server-side it waits for analysis, assembles story beats to the target,
   * runs every finishing stage and APPLIES the result (one undo on the
   * server's history). Read `summary.complete` / `summary.problems` before
   * telling the user it is done — a build can return normally with stages
   * skipped, and `problems` is the list of the ones that actually broke.
   */
  makeVlog: (
    id: string,
    opts?: { targetSeconds?: number; trackId?: string; replace?: boolean; waitForAnalysis?: boolean },
  ) =>
    req<AutoEditPlanResult & { projectId: string; version: number }>(
      `/api/projects/${encodeURIComponent(id)}/draft/vlog`,
      { method: "POST", body: JSON.stringify(opts ?? {}) },
    ),

  /**
   * Retry media processing for an asset stuck in `status: "error"`. Re-probes
   * and rebuilds derivatives, then re-runs analysis — the only recovery short
   * of re-uploading the file.
   */
  reprocessAsset: (id: string, assetId: string) =>
    req<{ queued: boolean; asset: EngineAsset }>(
      `/api/projects/${encodeURIComponent(id)}/assets/${encodeURIComponent(assetId)}/reprocess`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  /**
   * Re-run AI analysis for every placed clip in a project that has no
   * transcript yet. Analysis normally runs once on upload, so this is the only
   * way to recover assets whose first pass failed (e.g. a model download that
   * could not complete). Queued server-side; watch `asset:update` for progress.
   */
  /**
   * Document states that render plausibly and are wrong — caption words that
   * drifted out of their own window, clips covered by later ones, holes in the
   * picture. Read-only; `fixProject` applies the repairs marked safe.
   */
  diagnoseProject: (id: string) =>
    req<{
      findings: Array<{
        code: string;
        severity: "error" | "warn";
        message: string;
        itemId?: string;
        trackId?: string;
        autoFixable: boolean;
      }>;
      errors: number;
      warnings: number;
      autoFixable: number;
    }>(`/api/projects/${encodeURIComponent(id)}/diagnose`),

  fixProject: (id: string) =>
    req<{ version?: number; applied?: number; message?: string }>(
      `/api/projects/${encodeURIComponent(id)}/diagnose/fix`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  /**
   * Which frames the last render still covers and which the next one owes.
   *
   * Feeds the strip above the timeline. Safe to poll on edits — the server
   * side is a hash-compare of two in-memory documents.
   */
  renderStatus: (id: string, kind = "overlay") =>
    req<{
      kind: string;
      reusable: boolean;
      fps: number;
      totalFrames: number;
      durationSeconds: number;
      clean: Array<{ from: number; to: number }>;
      dirty: Array<{ from: number; to: number }>;
      dirtyFraction: number;
      cleanTrackIds: string[];
      dirtyTrackIds: string[];
      invalidatedBy: string[];
      cachedAt: number | null;
      prerenderEnabled: boolean;
    }>(
      `/api/projects/${encodeURIComponent(id)}/render-status?kind=${encodeURIComponent(kind)}`,
    ),

  /** Turn idle pre-rendering on or off for this project. */
  setPrerender: (id: string, enabled: boolean) =>
    req<{ enabled: boolean }>(
      `/api/projects/${encodeURIComponent(id)}/prerender`,
      { method: "POST", body: JSON.stringify({ enabled }) },
    ),

  /** Render the stale part now instead of waiting for the idle window. */
  runPrerender: (id: string) =>
    req<{ action: string; jobId?: string; dirtyFraction?: number }>(
      `/api/projects/${encodeURIComponent(id)}/prerender/run`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  analyzeMissing: (id: string, force = false) =>
    req<{
      queued: string[];
      /** Assets this call actually started (already-queued ones are skipped). */
      count: number;
      alreadyQueued: number;
      pending: number;
    }>(
      `/api/projects/${encodeURIComponent(id)}/assets/analyze-missing${force ? "?force=1" : ""}`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  /** Reference-video style report. */
  referenceReport: (id: string, assetId?: string) =>
    req<{
      assetId: string;
      filename: string;
      duration?: number;
      shotCount: number;
      avgShotLength?: number;
      pace: string;
      tags: string[];
      transcriptGist?: string;
      report: string;
    }>(
      `/api/projects/${encodeURIComponent(id)}/reference-report${assetId ? `?assetId=${encodeURIComponent(assetId)}` : ""}`,
    ),

  /** Reference edit's tricks — jump cuts, beat-synced cuts, freezes, punch-in match. */
  referenceMoves: (id: string, assetId?: string) =>
    req<{ assetId: string; profile: MovesProfile }>(
      `/api/projects/${encodeURIComponent(id)}/reference-moves${assetId ? `?assetId=${encodeURIComponent(assetId)}` : ""}`,
    ),

  exportProject: (
    id: string,
    body: {
      width?: number;
      height?: number;
      fps?: number;
      codec?: string;
      crf?: number;
      /** Source video from the proxy: far faster, softer picture. For reviewing a look. */
      draft?: boolean;
      /** Overlays only, on alpha (ProRes 4444 .mov) — for compositing over HDR footage. */
      overlayOnly?: boolean;
      /**
       * Render at N× the composition size. Prefer this over width/height for a
       * plain resolution bump: width/height replace the canvas and leave
       * absolute-px transforms and font sizes where they were, so the layout
       * silently reflows. renderScale keeps the layout and renders more pixels.
       */
      renderScale?: number;
      /** Render only [from, to] frames — for splicing into a previous pass. */
      frameRange?: [number, number];
      /** Items to omit from this render. */
      excludeItemIds?: string[];
    },
  ) =>
    req<{ jobId: string }>(`/api/projects/${encodeURIComponent(id)}/export`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  /** Stop a queued or rendering export. */
  cancelExport: (jobId: string) =>
    req<{ cancelled: boolean; was: string }>(
      `/api/exports/${encodeURIComponent(jobId)}/cancel`,
      { method: "POST" },
    ),

  /** Queue an MP4 export of the project as it stands; poll `getExport` for progress. */
  startExportJob: (id: string, body: { width?: number; height?: number; fps?: number } = {}) =>
    req<{ jobId: string }>(`/api/projects/${encodeURIComponent(id)}/export`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  getExport: (jobId: string) =>
    req<{
      jobId: string;
      status: "queued" | "rendering" | "done" | "error";
      progress: number;
      outputUrl?: string;
      error?: string;
      report?: RenderReport;
    }>(`/api/exports/${encodeURIComponent(jobId)}`),

  /**
   * Persistent per-project exports list — in-flight and recent jobs
   * regardless of which browser session/dialog started them. Backs the
   * Export dialog's "reopen and it's still there" view.
   */
  listProjectExports: (id: string, limit = 20) =>
    req<{ exports: ExportListItem[] }>(
      `/api/projects/${encodeURIComponent(id)}/exports?limit=${limit}`,
    ),

  /** Re-run a failed/interrupted export (plain project export, default settings). */
  retryExport: (jobId: string) =>
    req<{ jobId: string }>(`/api/exports/${encodeURIComponent(jobId)}/retry`, {
      method: "POST",
      body: JSON.stringify({}),
    }),

  /**
   * Wave 15-P2: social export matrix. Queues one export job per requested
   * aspect; 9:16/1:1 auto-reframe an in-memory copy of the doc (the stored
   * project is never mutated). Returns the queued jobs to poll via getExport.
   */
  exportMatrix: (id: string, body: { aspects: ExportAspect[]; crf?: number }) =>
    req<ExportMatrixResponse>(
      `/api/projects/${encodeURIComponent(id)}/export-matrix`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  /* -------------------------------- stock (15-P2) ------------------------- */

  stockStatus: () => req<{ pexels: boolean; freesound: boolean }>("/api/stock/status"),

  stockSearch: (params: {
    provider: StockProvider;
    q: string;
    type?: StockMediaType;
    perPage?: number;
  }) => {
    const qs = new URLSearchParams({ provider: params.provider, q: params.q });
    if (params.type) qs.set("type", params.type);
    if (params.perPage) qs.set("perPage", String(params.perPage));
    return req<StockSearchResponse>(`/api/stock/search?${qs.toString()}`);
  },

  stockImport: (id: string, body: StockImportBody) =>
    req<{ asset: EngineAsset }>(
      `/api/projects/${encodeURIComponent(id)}/stock/import`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  getStockSettings: () => req<StockSettingsResponse>("/api/settings/stock"),

  saveStockSettings: (body: { pexelsKey?: string; freesoundKey?: string }) =>
    req<StockSettingsResponse & { ok: boolean }>("/api/settings/stock", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  /* -------------------------- review links (13V) ------------------------- */

  /** Create a share link (reuses a fresh export or triggers one). */
  createShare: (
    id: string,
    body: { allowComments?: boolean; expiresInMs?: number | null } = {},
  ) =>
    req<{ share: ReviewShare; triggeredExport: boolean }>(
      `/api/projects/${encodeURIComponent(id)}/shares`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  /** List a project's share links with comment counts. */
  listShares: (id: string) =>
    req<{ shares: ReviewShare[] }>(
      `/api/projects/${encodeURIComponent(id)}/shares`,
    ),

  /** Revoke a share link (public GET then 404s). */
  revokeShare: (id: string, token: string) =>
    req<{ ok: boolean }>(
      `/api/projects/${encodeURIComponent(id)}/shares/${encodeURIComponent(token)}`,
      { method: "DELETE" },
    ),

  /** Every review comment across the project's shares (editor drawer/markers). */
  reviewComments: (id: string) =>
    req<{ comments: ReviewComment[] }>(
      `/api/projects/${encodeURIComponent(id)}/review-comments`,
    ),

  /** Public review-link payload (video + comments + export status). */
  getReview: (token: string) =>
    req<ReviewMeta>(`/api/review/${encodeURIComponent(token)}`),

  /** Public: add a comment at a timestamp. */
  postReviewComment: (
    token: string,
    body: { author: string; t: number; body: string },
  ) =>
    req<{ comment: ReviewComment }>(
      `/api/review/${encodeURIComponent(token)}/comments`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  /** Public: resolve/unresolve a comment. */
  resolveReviewComment: (token: string, cid: string, resolved: boolean) =>
    req<{ comment: ReviewComment }>(
      `/api/review/${encodeURIComponent(token)}/comments/${encodeURIComponent(cid)}`,
      { method: "PATCH", body: JSON.stringify({ resolved }) },
    ),

  /* ------------------------------ thumbnails ----------------------------- */

  thumbnailPresets: () =>
    req<{
      canvasSizes: ThumbnailCanvasSize[];
      presets: ThumbnailPresetInfo[];
    }>("/api/thumbnail-presets"),

  listThumbnails: (id: string) =>
    req<{ thumbnails: ThumbnailMeta[] }>(
      `/api/projects/${encodeURIComponent(id)}/thumbnails`,
    ),

  getThumbnail: (id: string, tid: string) =>
    req<{ thumbnail: ThumbnailMeta & { doc: unknown } }>(
      `/api/projects/${encodeURIComponent(id)}/thumbnails/${encodeURIComponent(tid)}`,
    ),

  createThumbnail: (
    id: string,
    body: { name?: string; doc?: unknown; preset?: string; sizeKey?: string; title?: string },
  ) =>
    req<{ thumbnail: ThumbnailMeta & { doc: unknown } }>(
      `/api/projects/${encodeURIComponent(id)}/thumbnails`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  updateThumbnail: (id: string, tid: string, body: { name?: string; doc?: unknown }) =>
    req<{ thumbnail: ThumbnailMeta }>(
      `/api/projects/${encodeURIComponent(id)}/thumbnails/${encodeURIComponent(tid)}`,
      { method: "PATCH", body: JSON.stringify(body) },
    ),

  deleteThumbnail: (id: string, tid: string) =>
    req<{ ok: boolean }>(
      `/api/projects/${encodeURIComponent(id)}/thumbnails/${encodeURIComponent(tid)}`,
      { method: "DELETE" },
    ),

  /**
   * Absolute URL for the engine-composited still at `tSeconds`
   * (GET /api/projects/:id/frame?t=…, returns image/png). Used by the color
   * scopes as the "composited truth" fallback when DOM sampling of the preview
   * video isn't representative (multiple stacked layers, image/text-only, etc).
   */
  frameUrl: (id: string, tSeconds: number) =>
    `${ENGINE_URL}/api/projects/${encodeURIComponent(id)}/frame?t=${encodeURIComponent(
      String(Math.max(0, tSeconds)),
    )}`,

  /**
   * G2 — absolute download URLs for the NLE interchange exports. These are
   * plain GET file downloads (attachment) served with the correct content-type;
   * the Export dialog points an <a download> at them.
   */
  nleFcpxmlUrl: (id: string) =>
    `${ENGINE_URL}/api/projects/${encodeURIComponent(id)}/export/fcpxml`,
  nleEdlUrl: (id: string) =>
    `${ENGINE_URL}/api/projects/${encodeURIComponent(id)}/export/edl`,

  /** ffmpeg full-res frame grab → new image asset. */
  extractFrame: (id: string, assetId: string, tSeconds: number) =>
    req<{ asset: EngineAsset }>(
      `/api/projects/${encodeURIComponent(id)}/extract-frame`,
      { method: "POST", body: JSON.stringify({ assetId, tSeconds }) },
    ),

  /** Bake a solid/gradient/blurred-frame/frame background → new image asset. */
  thumbnailBackground: (
    id: string,
    body: {
      mode: "solid" | "gradient" | "blurred-frame" | "frame";
      width?: number;
      height?: number;
      sizeKey?: string;
      color?: string;
      color2?: string;
      angle?: number;
      frameAssetId?: string;
      blur?: number;
    },
  ) =>
    req<{ asset: EngineAsset }>(
      `/api/projects/${encodeURIComponent(id)}/thumbnail-background`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  /** Render an arbitrary thumbnail doc → PNG blob (studio export). */
  renderThumbnailDoc: async (
    id: string,
    doc: unknown,
    opts: { scale?: number } = {},
  ): Promise<Blob> => {
    const res = await fetch(`${ENGINE_URL}/api/thumbnails/render`, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: id, doc, scale: opts.scale ?? 1 }),
    });
    if (!res.ok) throw new EngineError(res.status, "render failed");
    return res.blob();
  },

  /** Render a doc and save the PNG as a project image asset. */
  saveThumbnailAsset: (id: string, doc: unknown, saveName?: string) =>
    req<{ asset: EngineAsset }>(`/api/thumbnails/render`, {
      method: "POST",
      body: JSON.stringify({ projectId: id, doc, saveAsAsset: true, saveName }),
    }),

  /* -------------------------------- personas (17) ------------------------ */

  listPersonas: () => req<{ personas: Persona[] }>("/api/personas"),

  getPersona: (id: string) =>
    req<{ persona: Persona }>(`/api/personas/${encodeURIComponent(id)}`),

  createPersona: (body: PersonaInput) =>
    req<{ persona: Persona }>("/api/personas", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  updatePersona: (id: string, body: Partial<PersonaInput>) =>
    req<{ persona: Persona }>(`/api/personas/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  duplicatePersona: (id: string) =>
    req<{ persona: Persona }>(
      `/api/personas/${encodeURIComponent(id)}/duplicate`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  deletePersona: (id: string) =>
    req<{ ok: boolean }>(`/api/personas/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  learnPersona: (id: string, body: { projectIds?: string[]; apply?: boolean } = {}) =>
    req<{
      learned: LearnedStyle;
      patch: Partial<Persona>;
      persona?: Persona;
      sampledProjectIds: string[];
      alignments: Array<{ projectId: string; keptFraction: number; reorderedFraction: number; spans: number }>;
    }>(`/api/personas/${encodeURIComponent(id)}/learn`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  /* ------------------------------ brand kits (M1) ------------------------ */

  listBrandKits: () => req<{ brandKits: BrandKit[] }>("/api/brand-kits"),

  getBrandKit: (id: string) =>
    req<{ brandKit: BrandKit }>(`/api/brand-kits/${encodeURIComponent(id)}`),

  ingestBrandKit: (url: string) =>
    req<BrandIngestResult>("/api/brand-kits/ingest", {
      method: "POST",
      body: JSON.stringify({ url }),
    }),

  createBrandKit: (body: BrandKitInput) =>
    req<{ brandKit: BrandKit }>("/api/brand-kits", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  updateBrandKit: (id: string, body: Partial<BrandKitInput>) =>
    req<{ brandKit: BrandKit }>(`/api/brand-kits/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  deleteBrandKit: (id: string) =>
    req<{ ok: boolean }>(`/api/brand-kits/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  /** Attach (brandKitId) or detach (null) a brand kit on a project. */
  attachBrandKit: (projectId: string, brandKitId: string | null) =>
    req<{ ok: boolean; brandKitId: string | null; version: number }>(
      `/api/projects/${encodeURIComponent(projectId)}/brand-kit`,
      { method: "POST", body: JSON.stringify({ brandKitId }) },
    ),

  /* ---------------------------------- SFX (17) --------------------------- */

  listSfx: (refresh = false) =>
    req<{ sfx: SfxEntry[]; count: number }>(
      `/api/sfx${refresh ? "?refresh=1" : ""}`,
    ),

  /** Drop an SFX audio item at a timeline time. */
  addSfx: (
    id: string,
    body: { name: string; atSeconds: number; volume?: number },
  ) =>
    req<OpResponse & { assetId: string; sfx: SfxEntry }>(
      `/api/projects/${encodeURIComponent(id)}/sfx`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  /** Run a compound meme move (crashZoom | freezeScratch | impactCaption | shake | emphasisZooms). */
  memeMove: (
    id: string,
    move: "crashZoom" | "freezeScratch" | "impactCaption" | "shake" | "emphasisZooms",
    body: Record<string, unknown>,
  ) =>
    req<{
      applied: boolean;
      project?: Project;
      version?: number;
      summary: string;
      detail?: Record<string, unknown>;
    }>(`/api/projects/${encodeURIComponent(id)}/meme/${move}`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  /**
   * One-click thumbnail: the engine picks the best frame in the cut (scored
   * frame embeddings, hook-aware), composes a preset on it with the title and
   * saves it as an asset + a studio doc. `compose:false` returns the pick only.
   */
  bestThumbnail: (
    id: string,
    body: {
      assetId?: string;
      title?: string;
      subtitle?: string;
      preset?: string;
      sizeKey?: string;
      cutout?: boolean;
      compose?: boolean;
      saveAsAsset?: boolean;
    } = {},
  ) =>
    req<{
      pick: {
        assetId: string;
        filename: string;
        tSeconds: number;
        score: number;
        reason: string;
        candidates: number;
      };
      doc?: unknown;
      thumbnailId?: string;
      savedAssetId?: string;
      frameAssetId?: string;
      pngBase64?: string;
    }>(`/api/projects/${encodeURIComponent(id)}/thumbnails/best-frame`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  /** One-shot preset compose (frame/cutout/background) → JSON with doc + PNG. */
  composeThumbnail: (
    id: string,
    body: {
      preset: string;
      title: string;
      subtitle?: string;
      emoji?: string;
      sizeKey?: string;
      assetId?: string;
      tSeconds?: number;
      cutout?: boolean;
      background?: string;
      bgColor?: string;
      bgColor2?: string;
    },
  ) =>
    req<{
      doc: unknown;
      savedAssetId?: string;
      frameAssetId?: string;
      subjectAssetId?: string;
      pngBase64: string;
    }>(`/api/projects/${encodeURIComponent(id)}/thumbnails/compose`, {
      method: "POST",
      body: JSON.stringify({ ...body, responseType: "json" }),
    }),

  /* -------------------------------- clip farm (18) ----------------------- */

  /** Create a dedicated "farm inbox" project to drop raw footage into. */
  createFarmInbox: (name?: string) =>
    req<{ project: ProjectSummary }>("/api/farm/inbox", {
      method: "POST",
      body: JSON.stringify(name ? { name } : {}),
    }),

  /** Start a farm run: mine + assemble clips per persona from the source project. */
  startFarmRun: (body: {
    sourceProjectId: string;
    personas: string[];
    clipsPerPersona?: number;
    assetIds?: string[];
  }) =>
    req<{ run: FarmRun }>("/api/farm/runs", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  listFarmRuns: () => req<{ runs: FarmRun[] }>("/api/farm/runs"),

  getFarmRun: (id: string) =>
    req<{ run: FarmRun; clips: FarmClip[] }>(
      `/api/farm/runs/${encodeURIComponent(id)}`,
    ),

  deleteFarmRun: (id: string) =>
    req<{ ok: boolean; note: string }>(
      `/api/farm/runs/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),

  /** Edit a clip's caption/hook or approve/reject it. */
  updateFarmClip: (
    id: string,
    body: { caption?: string; hook?: string; approved?: boolean },
  ) =>
    req<{ clip: FarmClip }>(`/api/farm/clips/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  /** Regenerate a clip (re-assemble with variation) — yields a fresh project. */
  regenerateFarmClip: (id: string) =>
    req<{ clip: FarmClip }>(
      `/api/farm/clips/${encodeURIComponent(id)}/regenerate`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  /* --------------------------- generative timeline (G1) ------------------ */

  /** List generative providers + which are configured (pollinations is free). */
  genProviders: () =>
    req<{ providers: GenProviderInfo[] }>("/api/gen/providers"),

  /** Generate media from a prompt into the project → a gen job. */
  generate: (projectId: string, body: GenerateBody) =>
    req<{ job: GenJob }>(
      `/api/projects/${encodeURIComponent(projectId)}/generate`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  /** Regenerate a generated asset (new seed unless fixed; original kept). */
  regenerateAsset: (
    projectId: string,
    body: { assetId: string; fixSeed?: boolean; overrides?: Partial<GenerateBody> },
  ) =>
    req<{ job: GenJob }>(
      `/api/projects/${encodeURIComponent(projectId)}/regenerate`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  /** Spin N variations of a generated asset's recipe → N gen jobs. */
  generateVariations: (projectId: string, assetId: string, n = 3) =>
    req<{ jobs: GenJob[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/variations`,
      { method: "POST", body: JSON.stringify({ assetId, n }) },
    ),

  /** Poll a generation job. */
  getGenJob: (jobId: string) =>
    req<{ job: GenJob }>(`/api/gen-jobs/${encodeURIComponent(jobId)}`),

  /** Gen provider settings (Replicate token BYOK). */
  getGenSettings: () =>
    req<{
      cloud: boolean;
      hasReplicateToken: boolean;
      replicateTokenMasked?: string;
      hasOpenaiKey: boolean;
    }>("/api/settings/gen"),

  saveGenSettings: (body: { replicateToken?: string }) =>
    req<{ ok: boolean; hasReplicateToken: boolean; replicateTokenMasked?: string }>(
      "/api/settings/gen",
      { method: "POST", body: JSON.stringify(body) },
    ),

  /* -------------------------------- auth (H1/H2/H3) ---------------------- */

  /** Current session identity. In local mode `cloud:false` + a synthetic user. */
  me: () => req<MeResponse>("/api/auth/me"),

  /** Cloud: create an account with an invite code. Sets the session cookie. */
  signup: (body: {
    email: string;
    password: string;
    inviteCode: string;
    name?: string;
  }) =>
    req<{ user: PublicUser }>("/api/auth/signup", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  /** Cloud: log in with email + password. Sets the session cookie. */
  login: (body: { email: string; password: string }) =>
    req<{ user: PublicUser }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  /** Clear the session (both modes tolerate it). */
  logout: () =>
    req<{ ok: boolean }>("/api/auth/logout", {
      method: "POST",
      body: JSON.stringify({}),
    }),

  /** The caller's personal MCP connection (url + Bearer token). Cloud only. */
  getMcpToken: () => req<McpTokenResponse>("/api/auth/mcp-token"),

  /** Rotate the caller's MCP token (old token stops resolving). Cloud only. */
  rotateMcpToken: () =>
    req<McpTokenResponse & { ok: boolean }>("/api/auth/mcp-token/rotate", {
      method: "POST",
      body: JSON.stringify({}),
    }),

  /** GET the caller's Anthropic key status (masked; raw never returned). */
  getAnthropicKey: () => req<AnthropicKeyStatus>("/api/auth/anthropic-key"),

  /** Set (or clear, with "") the caller's per-user Anthropic key. Cloud only. */
  setAnthropicKey: (key: string) =>
    req<{ ok: boolean; hasAnthropicKey: boolean; apiKeyMasked?: string }>(
      "/api/auth/anthropic-key",
      { method: "POST", body: JSON.stringify({ key }) },
    ),

  /**
   * Publish ephemeral editor UI state (selection/playhead/zoom) so the MCP
   * `context`/`viewEditorState` tools can resolve "this clip" / "here".
   * Deliberately NOT an op: this never enters undo history and never rides
   * the WS `project:update` stream — see routes/ui-state.ts on the engine.
   * Fire-and-forget from the caller's perspective; failures are swallowed by
   * the caller (scrubbing must never surface a toast for this).
   */
  postUiState: (
    id: string,
    body: {
      selection: string[];
      playhead: number;
      zoom?: number;
      range?: { start: number; end: number } | null;
      clientId: string;
    },
  ) =>
    req<{ ok: boolean }>(`/api/projects/${encodeURIComponent(id)}/ui-state`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
};

/* -------------------------------- auth types ------------------------------ */

export interface PublicUser {
  id: string;
  email: string;
  displayName: string;
  createdAt: number;
  hasAnthropicKey: boolean;
}

export interface MeResponse {
  cloud: boolean;
  user: PublicUser;
}

export interface McpTokenResponse {
  cloud: boolean;
  token: string | null;
  mcpUrl?: string;
  connection?: { url: string; authorization: string };
  note?: string;
}

export interface AnthropicKeyStatus {
  cloud: boolean;
  hasAnthropicKey: boolean;
  apiKeyMasked?: string;
}

export interface ThumbnailCanvasSize {
  key: string;
  label: string;
  width: number;
  height: number;
}
export interface ThumbnailPresetInfo {
  name: string;
  label: string;
  description: string;
  usesSubject: boolean;
}
export interface ThumbnailMeta {
  id: string;
  projectId: string;
  name: string;
  updatedAt: number;
}
