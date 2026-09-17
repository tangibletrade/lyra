import { Project, type Asset, projectDuration } from "@lyra/timeline";
import { getClient } from "./client.js";
import { currentUserId, LOCAL_USER_ID } from "../auth/context.js";
import type { Shot } from "../ai/shots.js";
import type { RenderReport } from "../render/inspect.js";

/**
 * Ownership choke point (Wave H1).
 *
 * The multi-tenancy safety property lives HERE: every project read/write is
 * scoped to `currentUserId()` (the ambient per-request identity — see
 * auth/context.ts). In local mode `currentUserId()` is always `"local"`, so
 * these queries behave exactly as before. In cloud mode a request bound to
 * user B simply cannot see, load, save, or delete user A's project — the
 * `owner_id = ?` clause returns nothing, so `getProject` yields null and every
 * existing 404 path in the routes fires with no per-route changes.
 */

/**
 * Thin repository functions over the 4 tables. Project docs are stored as JSON
 * text; the timeline `version` lives both in the doc and the `version` column
 * (kept in sync on save).
 */

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export interface ProjectRow {
  project: Project;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectSummary {
  id: string;
  name: string;
  width: number;
  height: number;
  fps: number;
  duration: number;
  updatedAt: number;
}

/** Persisted asset metadata (superset of @lyra/timeline Asset with URLs). */
export interface AssetMeta {
  id: string;
  projectId: string;
  kind: Asset["kind"];
  filename: string;
  status: Asset["status"] | "error";
  duration?: number;
  width?: number;
  height?: number;
  fps?: number;
  hasAudio?: boolean;
  originalUrl: string;
  proxyUrl?: string;
  /**
   * Full-resolution constant-frame-rate copy with a keyframe every second,
   * built at ingest ONLY for sources that probe sparse (media/keyframes.ts).
   * The renderer prefers it over the original because it seeks accurately;
   * it is not a proxy and not a resolution downgrade.
   */
  mezzanineUrl?: string;
  /** Keyframe spacing measured at ingest; presence means "already probed". */
  keyframeStats?: {
    count: number;
    meanGap: number;
    maxGap: number;
    probedSeconds: number;
  };
  /**
   * Set when this asset IS a library sound effect (meme/sfx.ts), naming which
   * one. The sound-design pass ingests each SFX once per project and reuses the
   * asset; without this marker every placed click would create a duplicate row.
   */
  sfxName?: string;
  /**
   * What this audio is FOR, when it is known rather than inferred.
   *
   * Music selection used to accept any ready audio over five seconds that was
   * not tagged as SFX, so a voice-over with a plausible measured tempo could be
   * chosen as the background bed and mixed under the dialogue it duplicated.
   * Inferring intent from duration and BPM cannot distinguish a song from a
   * person talking over one.
   *
   * `music` is the only value that makes an asset eligible as a bed. Absent
   * means unknown, and unknown falls back to the speech heuristic in ai/music.ts
   * — a guard, not a classifier. Set this at ingest (or by hand) and the guess
   * stops mattering.
   */
  audioRole?: "music" | "voice" | "sfx" | "ambience";
  thumbUrl?: string;
  stripUrl?: string;
  waveformUrl?: string;
  transcript?: unknown;
  tags?: string[];
  /** Wave 3b: ffmpeg scene-cut timestamps (seconds). */
  sceneCuts?: number[];
  /**
   * Wave 12B: beat/onset analysis for audio & music assets.
   * `bpm` tempo, `offset` phase (s) of the first grid beat, `beats` the
   * phase-aligned grid, `onsets` the raw detected transients (all seconds).
   */
  beats?: {
    bpm: number;
    offset: number;
    beats: number[];
    onsets: number[];
    /** Bar starts (subset of `beats`) — real when source is beat_this. */
    downbeats?: number[];
    /** True when downbeats are assumed 4/4 rather than detected. */
    downbeatsEstimated?: boolean;
    source?: "beat_this" | "dsp";
  };
  /**
   * Wave 3b: per-frame vision-language image embeddings [{t, embedding}].
   * Dimensionality follows `visionModel` (512-d CLIP, 768-d SigLIP2), so these
   * are only comparable to a query embedded by that same model.
   */
  clipFrames?: Array<{ t: number; embedding: number[]; tags?: string[] }>;
  /**
   * Per-shot analysis records (ai/shots.ts): one entry per scene span
   * (sceneCuts.length + 1), each carrying its own motion figure (not the
   * whole-file average) and a shot-size tag drawn from the frame nearest its
   * midpoint — the unit reference-matching actually needs ("find MY shot most
   * like reference shot 4"), not just a single whole-clip summary.
   */
  shots?: Shot[];
  /**
   * Id of the encoder that produced `clipFrames` (see VISION_MODELS in
   * ai/pipelines.ts). Absent on assets analyzed before the encoder became
   * pluggable — those are CLIP ViT-B/32, hence LEGACY_VISION_MODEL_ID.
   */
  visionModel?: string;
  /**
   * Dominant colours sampled from the asset's frames, with the three roles a
   * CaptionStyle needs. On a reference asset this is what lets the reference
   * drive how captions look (see ai/palette.ts, ai/reference.ts).
   */
  palette?: {
    colors: string[];
    background: string;
    text: string;
    accent: string;
  };
  /**
   * Mean per-frame scene score (0–1) — how much the picture moves. Paired with
   * `sceneCuts` this describes the edit's rhythm (see ai/rhythm.ts); on a
   * reference asset it is what "match this reference's pacing" works from.
   */
  motion?: number;
  /**
   * Caption geometry measured from burned-in text (ai/text-regions.ts, PP-OCR
   * detection). On a reference asset this is what makes its caption SIZE,
   * POSITION and behaviour matchable — the properties the palette cannot carry.
   */
  textLayout?: {
    box: { x: number; y: number; w: number; h: number };
    zone: string;
    heightFraction: number;
    presenceRate: number;
    stability: number;
    movement: string;
    suggestedMaxWords: number;
    align: string;
    confidence: number;
    framesAnalyzed: number;
    framesWithText: number;
  };
  /** Wave 3b: per-utterance MiniLM text embeddings for semantic search. */
  textEmbeddings?: Array<{
    start: number;
    end: number;
    text: string;
    embedding: number[];
  }>;
  /** Detected transcript language (whisper). */
  language?: string;
  /**
   * Wave 14D: user-facing display names for diarized speaker labels, e.g.
   * `{ SPEAKER_1: "Host", SPEAKER_2: "Guest" }`. The transcript keeps the stable
   * SPEAKER_N ids; this maps them to friendly names shown across the UI.
   */
  speakerNames?: Record<string, string>;
  /** Wave 5: marks a style/inspiration reference (excluded from Footage tab). */
  isReference?: boolean;
  /** Wave 5: derived transparent PNG URL after background removal. */
  backgroundRemoved?: { url: string };
  /**
   * Wave 15-P1 (audio cleanup): URL of the cleaned-up ("Fix audio") variant
   * (`/media/{p}/{a}/fixed.m4a`) produced by the highpass+afftdn+loudnorm chain.
   * Items with `useFixedAudio` play this instead of the original in preview and
   * export. Additive — absent until "Fix audio" runs on the asset.
   */
  audioFixedUrl?: string;
  /**
   * Wave 15-P1: measured loudness/noise stats of the fixed variant, surfaced to
   * the UI and verification (integrated LUFS + pre/post noise floor in dB).
   */
  audioFixStats?: {
    integratedLufs?: number;
    noiseFloorDbBefore?: number;
    noiseFloorDbAfter?: number;
  };
  /**
   * Per-stage AI analysis status, surfaced to the UI/agents. Each stage is one
   * of "pending" | "done" | "failed" | "skipped".
   */
  analysis?: Record<string, string>;
  /**
   * Wave 15-P2: provenance for assets imported from a stock provider
   * (Pexels/Freesound). `attribution` is the human-readable credit string.
   */
  stock?: {
    provider: string;
    id: string;
    attribution: string;
    sourceUrl?: string;
    author?: string;
  };
  /**
   * G1 (Wave 19): the generation RECIPE — present on any asset produced by a
   * generative provider. "Every clip remembers how it was made": enough to
   * regenerate (new seed), spin variations, or edit-the-prompt-and-rerun.
   */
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
  /**
   * Capture time read from the source file's `format_tags.creation_time`
   * (ffprobe), normalized to UTC ISO-8601. Optional — absent when the source
   * lacks the tag (WhatsApp-reprocessed clips, screen recordings, stock
   * media, etc.); that is normal, not an error.
   */
  recordedAt?: string;
  /**
   * GPS position parsed from the QuickTime `com.apple.quicktime.location.*`
   * tags (ISO 6709 compact format), when the source carries them — chiefly
   * iPhone-originated clips. Optional.
   */
  location?: { lat: number; lon: number; altitude?: number; accuracy?: number };
  /** Capture device, from `com.apple.quicktime.make`/`model`. Optional. */
  device?: { make?: string; model?: string };
  error?: string;
  createdAt: number;
}

export interface ExportRow {
  jobId: string;
  projectId: string;
  status: "queued" | "rendering" | "done" | "error";
  progress: number;
  outputPath?: string;
  error?: string;
  createdAt: number;
  /** Post-render inspection of the finished file (see render/inspect.ts). */
  report?: RenderReport;
}

/** Best-effort JSON parse of a stored report; a corrupt/old row loses it, not the export. */
function parseReport(raw: unknown): RenderReport | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(String(raw)) as RenderReport;
  } catch {
    return undefined;
  }
}

/* -------------------------------------------------------------------------- */
/* Projects                                                                   */
/* -------------------------------------------------------------------------- */

export async function createProject(project: Project): Promise<ProjectRow> {
  const db = getClient();
  const now = Date.now();
  await db.execute({
    sql: `INSERT INTO projects (id, name, doc, version, created_at, updated_at, owner_id)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [
      project.id,
      project.name,
      JSON.stringify(project),
      project.version,
      now,
      now,
      currentUserId(),
    ],
  });
  return { project, version: project.version, createdAt: now, updatedAt: now };
}

export async function getProject(id: string): Promise<ProjectRow | null> {
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT doc, version, created_at, updated_at FROM projects
          WHERE id = ? AND owner_id = ?`,
    args: [id, currentUserId()],
  });
  const row = res.rows[0];
  if (!row) return null;
  const project = Project.parse(JSON.parse(row.doc as string));
  return {
    project,
    version: Number(row.version),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Ownership-BYPASSING project fetch. Use ONLY for paths that are intentionally
 * cross-user by design — currently the public review-link route, where an
 * anonymous viewer (no session → the "local" user) must still read the shared
 * project's name/dimensions. The share token is the capability that authorizes
 * this. Never call this from a user-facing REST/MCP route.
 */
export async function getProjectUnscoped(id: string): Promise<ProjectRow | null> {
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT doc, version, created_at, updated_at FROM projects WHERE id = ?`,
    args: [id],
  });
  const row = res.rows[0];
  if (!row) return null;
  const project = Project.parse(JSON.parse(row.doc as string));
  return {
    project,
    version: Number(row.version),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/** Persist a project doc; bumps updated_at and syncs the version column. */
export async function saveProject(project: Project): Promise<void> {
  const db = getClient();
  await db.execute({
    sql: `UPDATE projects SET name = ?, doc = ?, version = ?, updated_at = ?
          WHERE id = ? AND owner_id = ?`,
    args: [
      project.name,
      JSON.stringify(project),
      project.version,
      Date.now(),
      project.id,
      currentUserId(),
    ],
  });
}

export async function deleteProject(id: string): Promise<void> {
  const db = getClient();
  // Ownership guard: only delete child rows if the caller owns the project.
  // (Routes already call getProject first, but this keeps the repo self-safe.)
  const owned = await getProject(id);
  if (!owned) return;
  await db.batch(
    [
      { sql: `DELETE FROM projects WHERE id = ? AND owner_id = ?`, args: [id, currentUserId()] },
      { sql: `DELETE FROM assets WHERE project_id = ?`, args: [id] },
      { sql: `DELETE FROM op_log WHERE project_id = ?`, args: [id] },
      { sql: `DELETE FROM exports WHERE project_id = ?`, args: [id] },
    ],
    "write",
  );
}

export async function listProjects(): Promise<ProjectSummary[]> {
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT id, name, doc, updated_at FROM projects
          WHERE owner_id = ? AND id NOT LIKE 'brand_assets_%'
          ORDER BY updated_at DESC`,
    args: [currentUserId()],
  });
  return res.rows.map((row) => {
    const project = Project.parse(JSON.parse(row.doc as string));
    return {
      id: project.id,
      name: project.name,
      width: project.width,
      height: project.height,
      fps: project.fps,
      duration: projectDuration(project),
      updatedAt: Number(row.updated_at),
    };
  });
}

/** Next asset id for a project, per kind: video_1, audio_2, image_1... */
export async function nextAssetId(
  projectId: string,
  kind: Asset["kind"],
): Promise<string> {
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT id FROM assets WHERE project_id = ? AND kind = ?`,
    args: [projectId, kind],
  });
  const nums = res.rows
    .map((r) => {
      const m = /_(\d+)$/.exec(String(r.id));
      return m ? Number(m[1]) : 0;
    })
    .filter((n) => n > 0);
  const next = (nums.length ? Math.max(...nums) : 0) + 1;
  return `${kind}_${next}`;
}

/* -------------------------------------------------------------------------- */
/* Assets                                                                     */
/* -------------------------------------------------------------------------- */

function assetToRowMeta(a: AssetMeta): string {
  // Everything except id/project/kind/filename/status (stored in columns).
  const { id, projectId, kind, filename, status, createdAt, ...meta } = a;
  void id;
  void projectId;
  void kind;
  void filename;
  void status;
  void createdAt;
  return JSON.stringify(meta);
}

function rowToAsset(row: Record<string, unknown>): AssetMeta {
  const meta = JSON.parse(String(row.meta ?? "{}"));
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    kind: String(row.kind) as Asset["kind"],
    filename: String(row.filename),
    status: String(row.status) as AssetMeta["status"],
    createdAt: Number(row.created_at),
    ...meta,
  };
}

export async function insertAsset(a: AssetMeta): Promise<void> {
  const db = getClient();
  await db.execute({
    sql: `INSERT INTO assets (id, project_id, kind, filename, status, meta, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [
      a.id,
      a.projectId,
      a.kind,
      a.filename,
      a.status,
      assetToRowMeta(a),
      a.createdAt,
    ],
  });
}

export async function updateAsset(a: AssetMeta): Promise<void> {
  const db = getClient();
  await db.execute({
    sql: `UPDATE assets SET kind = ?, filename = ?, status = ?, meta = ?
          WHERE project_id = ? AND id = ?`,
    args: [a.kind, a.filename, a.status, assetToRowMeta(a), a.projectId, a.id],
  });
}

/**
 * Ownership guard for asset queries: the parent project must be owned by the
 * current user. Scoping the READ side (getAsset/listAssets) is enough — every
 * asset write is reachable only after one of these reads — and it closes the
 * few asset routes that don't call getProject first (e.g. PATCH asset,
 * fix-audio) against cross-user access.
 */
const OWNED_PROJECT_EXISTS = `EXISTS (SELECT 1 FROM projects p WHERE p.id = assets.project_id AND p.owner_id = ?)`;

export async function getAsset(
  projectId: string,
  assetId: string,
): Promise<AssetMeta | null> {
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM assets WHERE project_id = ? AND id = ? AND ${OWNED_PROJECT_EXISTS}`,
    args: [projectId, assetId, currentUserId()],
  });
  const row = res.rows[0];
  return row ? rowToAsset(row as Record<string, unknown>) : null;
}

export async function listAssets(projectId: string): Promise<AssetMeta[]> {
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM assets WHERE project_id = ? AND ${OWNED_PROJECT_EXISTS} ORDER BY created_at ASC`,
    args: [projectId, currentUserId()],
  });
  return res.rows.map((r) => rowToAsset(r as Record<string, unknown>));
}

/**
 * Ownership-BYPASSING asset list. Use ONLY for internal background pipelines
 * (render/export, review) that run OUTSIDE a request's ALS scope on a project
 * whose ownership was already verified when the job was enqueued. Never call
 * from a user-facing REST/MCP route — use `listAssets` there.
 */
export async function listAssetsUnscoped(projectId: string): Promise<AssetMeta[]> {
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM assets WHERE project_id = ? ORDER BY created_at ASC`,
    args: [projectId],
  });
  return res.rows.map((r) => rowToAsset(r as Record<string, unknown>));
}

/**
 * Every asset still marked "processing", with its project's owner — across
 * ALL users, so this is for boot-time recovery only (media/process.ts's
 * `resumeProcessingJobs`). The upload pipeline's queue is in-memory: a
 * restart between insert and completion left the row "processing" forever,
 * with a spinner and no process behind it.
 */
export async function listProcessingAssetsUnscoped(): Promise<
  Array<{ asset: AssetMeta; ownerId: string }>
> {
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT assets.*, projects.owner_id AS owner_id FROM assets
          JOIN projects ON projects.id = assets.project_id
          WHERE assets.status = 'processing'
          ORDER BY assets.created_at ASC`,
    args: [],
  });
  return res.rows.map((r) => {
    const row = r as Record<string, unknown>;
    return {
      asset: rowToAsset(row),
      ownerId: row.owner_id == null ? LOCAL_USER_ID : String(row.owner_id),
    };
  });
}

export async function deleteAsset(
  projectId: string,
  assetId: string,
): Promise<void> {
  const db = getClient();
  await db.execute({
    sql: `DELETE FROM assets WHERE project_id = ? AND id = ?`,
    args: [projectId, assetId],
  });
}

/* -------------------------------------------------------------------------- */
/* Op log                                                                     */
/* -------------------------------------------------------------------------- */

export async function appendOpLog(
  projectId: string,
  version: number,
  op: string,
  args: unknown,
): Promise<void> {
  const db = getClient();
  await db.execute({
    sql: `INSERT INTO op_log (project_id, version, op, args, created_at)
          VALUES (?, ?, ?, ?, ?)`,
    args: [projectId, version, op, JSON.stringify(args ?? null), Date.now()],
  });
}

/* -------------------------------------------------------------------------- */
/* Exports                                                                    */
/* -------------------------------------------------------------------------- */

export async function createExport(row: ExportRow): Promise<void> {
  const db = getClient();
  await db.execute({
    sql: `INSERT INTO exports (job_id, project_id, status, progress, output_path, error, created_at, report)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      row.jobId,
      row.projectId,
      row.status,
      row.progress,
      row.outputPath ?? null,
      row.error ?? null,
      row.createdAt,
      row.report ? JSON.stringify(row.report) : null,
    ],
  });
}

export async function updateExport(row: ExportRow): Promise<void> {
  const db = getClient();
  await db.execute({
    sql: `UPDATE exports SET status = ?, progress = ?, output_path = ?, error = ?, report = ?
          WHERE job_id = ?`,
    args: [
      row.status,
      row.progress,
      row.outputPath ?? null,
      row.error ?? null,
      row.report ? JSON.stringify(row.report) : null,
      row.jobId,
    ],
  });
}

/**
 * Add `report` to `exports` for a database created before this wave.
 * Idempotent; call at boot right after `ensureOwnerColumns`.
 */
export async function ensureExportReportColumn(): Promise<void> {
  const db = getClient();
  const info = await db.execute(`PRAGMA table_info(exports)`);
  const hasReport = info.rows.some(
    (r) => String((r as Record<string, unknown>).name) === "report",
  );
  if (hasReport) return;
  try {
    await db.execute(`ALTER TABLE exports ADD COLUMN report TEXT`);
  } catch {
    // Added concurrently by another boot — fine as long as it's there now.
  }
}

/**
 * Recent export jobs, newest first. Backs the activity view: a job stuck at
 * "queued" is only diagnosable if you can see it exists at all — previously an
 * export could only be looked up by a jobId the caller already held.
 */
export async function listRecentExports(limit = 12): Promise<ExportRow[]> {
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM exports ORDER BY created_at DESC LIMIT ?`,
    args: [limit],
  });
  return res.rows.map((row) => ({
    jobId: String(row.job_id),
    projectId: String(row.project_id),
    status: String(row.status) as ExportRow["status"],
    progress: Number(row.progress),
    outputPath: row.output_path ? String(row.output_path) : undefined,
    error: row.error ? String(row.error) : undefined,
    createdAt: Number(row.created_at),
    report: parseReport(row.report),
  }));
}

/**
 * Distinct project ids with at least one successful export, owned by the
 * current user, newest export first. Backs the style-learner's default
 * sample: "the vlogs I already finished" means the ones actually rendered,
 * not just edited.
 */
export async function listExportedProjectIds(limit = 10): Promise<string[]> {
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT exports.project_id AS project_id, MAX(exports.created_at) AS latest
          FROM exports
          JOIN projects ON projects.id = exports.project_id
          WHERE exports.status = 'done' AND projects.owner_id = ?
          GROUP BY exports.project_id
          ORDER BY latest DESC
          LIMIT ?`,
    args: [currentUserId(), limit],
  });
  return res.rows.map((row) => String((row as Record<string, unknown>).project_id));
}

export async function getExport(jobId: string): Promise<ExportRow | null> {
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM exports WHERE job_id = ?`,
    args: [jobId],
  });
  const row = res.rows[0];
  if (!row) return null;
  return {
    jobId: String(row.job_id),
    projectId: String(row.project_id),
    status: String(row.status) as ExportRow["status"],
    progress: Number(row.progress),
    outputPath: row.output_path ? String(row.output_path) : undefined,
    error: row.error ? String(row.error) : undefined,
    createdAt: Number(row.created_at),
    report: parseReport(row.report),
  };
}
