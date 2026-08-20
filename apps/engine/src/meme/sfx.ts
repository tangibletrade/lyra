import { readdir, mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { resolve, extname, basename } from "node:path";
import { SFX_DIR } from "../paths.js";
import { probe, runFfmpeg } from "../media/ffmpeg.js";
import { ingestAssetBytes } from "../media/assets.js";
import { listAssets, type AssetMeta } from "../db/repo.js";
import type { OpSpec } from "../services/apply-ops.js";

/**
 * Wave 17 — meme SFX library. `data/sfx/` is a first-class, project-agnostic
 * folder of short meme sounds (boom, whoosh, ding, pop, riser, scratch, plus
 * the UI layer: click/click_soft/ding_soft/ding_bright/ding_double). This
 * module scans it (at boot + on demand), ffprobes durations, MEASURES each
 * file's peak level, and is served via the `/media/sfx/*` static prefix.
 * `scripts/fetch-sfx.mjs` populates it (from Freesound with a key, else
 * ffmpeg-synthesized placeholders).
 *
 * `addSfx` drops one of these onto a project's audio track: it ensures the SFX
 * exists as an asset on the project (ingesting it at most ONCE — see
 * `ensureSfxAsset`) and returns an `addItem` op spec so the caller (REST/MCP)
 * applies it through the shared mutation path.
 *
 * Two invariants this module owns:
 *  1. LEVEL. Files arrive at wildly different levels (a Freesound preview vs a
 *     synthesized sine can differ by tens of dB). Every drop is peak-normalized
 *     to `TARGET_PEAK_DB` via the item's `volume`, so "a crisp UI click" means
 *     the same thing whatever the source file is.
 *  2. ONE ASSET PER SOUND PER PROJECT. A sound-design pass places dozens of
 *     clicks; ingesting bytes per drop would create dozens of duplicate asset
 *     rows (and dozens of processing jobs). `AssetMeta.sfxName` marks an asset
 *     as "this IS library sound X" and is the reuse key.
 */

const AUDIO_EXT = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac", ".opus"]);

/** Where every placed SFX lands, in dBFS peak. */
const TARGET_PEAK_DB = -2;

/**
 * Item `volume` is schema-bounded to 0..2 (+6.02 dB). A file quieter than
 * TARGET_PEAK_DB - 6.02 dB cannot be brought up to target by volume alone;
 * we clamp and say so rather than silently placing something inaudible.
 */
const MAX_VOLUME = 2;
const MAX_GAIN_DB = 20 * Math.log10(MAX_VOLUME); // ≈ +6.02 dB

/** Sidecar caching measured peaks so `scanSfx` (boot path) stays cheap. */
const PEAKS_FILE = ".peaks.json";

export interface SfxEntry {
  /** Stable name = filename without extension, e.g. "boom". */
  name: string;
  /** File name on disk, e.g. "boom.wav". */
  filename: string;
  /** Public URL under the media route. */
  url: string;
  /** Duration in seconds (ffprobed; 0 if unknown). */
  duration: number;
  /**
   * Measured peak level in dBFS (astats). 0 means "at full scale", negative is
   * quieter, -Infinity is digital silence. Used to normalize placement volume.
   */
  peakDb: number;
}

/** In-memory cache of the last scan (name → entry). Refreshed by `scanSfx`. */
let cache: Map<string, SfxEntry> | null = null;

/** Absolute path of an SFX file by filename. */
export function sfxFilePath(filename: string): string {
  return resolve(SFX_DIR, filename);
}

/** Linear amplitude for a dB gain. */
function dbToLin(db: number): number {
  return Math.pow(10, db / 20);
}

/* ------------------------------ peak measuring ---------------------------- */

/** Cache key: any content change moves mtime or size. */
function peakKey(filename: string, mtimeMs: number, size: number): string {
  return `${filename}:${Math.round(mtimeMs)}:${size}`;
}

async function readPeakCache(): Promise<Record<string, number>> {
  try {
    const raw = await readFile(resolve(SFX_DIR, PEAKS_FILE), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number" || v === null) out[k] = v === null ? -Infinity : v;
    }
    return out;
  } catch {
    return {};
  }
}

async function writePeakCache(map: Record<string, number>): Promise<void> {
  try {
    // JSON has no -Infinity; persist it as null and rehydrate on read.
    const safe: Record<string, number | null> = {};
    for (const [k, v] of Object.entries(map)) safe[k] = Number.isFinite(v) ? v : null;
    await writeFile(
      resolve(SFX_DIR, PEAKS_FILE),
      JSON.stringify(safe, null, 2),
      "utf8",
    );
  } catch (err) {
    // A read-only data dir must not break the scan — peaks just get remeasured.
    // eslint-disable-next-line no-console
    console.warn(`[sfx] could not write ${PEAKS_FILE}:`, err);
  }
}

/**
 * Measure a file's overall peak level in dBFS.
 *
 * `astats` prints one "Peak level dB" line per channel and then one for the
 * Overall block, so the LAST match is the one we want.
 */
export async function measurePeakDb(filePath: string): Promise<number> {
  const { stderr } = await runFfmpeg([
    "-hide_banner",
    "-nostats",
    "-i",
    filePath,
    "-af",
    "astats=measure_overall=Peak_level",
    "-f",
    "null",
    "-",
  ]);
  const hits = [...stderr.matchAll(/Peak level dB:\s*(-?\d+(?:\.\d+)?|-?inf)/gi)];
  if (hits.length === 0) throw new Error("astats produced no Peak level");
  const raw = (hits[hits.length - 1]![1] ?? "").toLowerCase();
  if (raw === "-inf" || raw === "inf") return -Infinity;
  const n = Number(raw);
  return Number.isFinite(n) ? n : -Infinity;
}

/**
 * Scan `data/sfx/` for audio files, ffprobing each for its duration and
 * measuring its peak level. Idempotent and cheap: peaks come from the
 * `.peaks.json` sidecar keyed by filename+mtime+size, so a boot scan of an
 * unchanged library runs zero astats passes. Pass `force` to re-probe (the
 * peak cache still applies — delete the sidecar to force remeasurement).
 * Missing dir → [].
 */
export async function scanSfx(force = false): Promise<SfxEntry[]> {
  if (cache && !force) return [...cache.values()];
  await mkdir(SFX_DIR, { recursive: true });
  let files: string[] = [];
  try {
    const entries = await readdir(SFX_DIR, { withFileTypes: true });
    files = entries
      .filter((e) => e.isFile() && AUDIO_EXT.has(extname(e.name).toLowerCase()))
      .map((e) => e.name)
      .sort();
  } catch {
    files = [];
  }

  const peaks = await readPeakCache();
  const nextPeaks: Record<string, number> = {};
  let measured = 0;

  const next = new Map<string, SfxEntry>();
  for (const filename of files) {
    const name = basename(filename, extname(filename));
    const path = sfxFilePath(filename);
    let duration = 0;
    try {
      const p = await probe(path);
      duration = p.duration ?? 0;
    } catch {
      duration = 0;
    }

    let key: string | null = null;
    try {
      const st = await stat(path);
      key = peakKey(filename, st.mtimeMs, st.size);
    } catch {
      key = null;
    }

    let peakDb: number;
    if (key !== null && key in peaks) {
      peakDb = peaks[key]!;
    } else {
      try {
        peakDb = await measurePeakDb(path);
        measured++;
      } catch (err) {
        // Unmeasurable → treat as already at target so we neither boost nor cut.
        // eslint-disable-next-line no-console
        console.warn(`[sfx] peak measurement failed for ${filename}:`, err);
        peakDb = TARGET_PEAK_DB;
        key = null; // don't cache a guess
      }
    }
    if (key !== null) nextPeaks[key] = peakDb;

    next.set(name, {
      name,
      filename,
      url: `/media/sfx/${encodeURIComponent(filename)}`,
      duration: Number.isFinite(duration) ? Math.round(duration * 1000) / 1000 : 0,
      peakDb: Number.isFinite(peakDb) ? Math.round(peakDb * 100) / 100 : peakDb,
    });
  }
  cache = next;

  // Rewrite the sidecar only when something changed (new measurements, or a
  // stale key dropped because a file changed or was deleted).
  const changed =
    measured > 0 || Object.keys(nextPeaks).length !== Object.keys(peaks).length;
  if (changed) await writePeakCache(nextPeaks);

  return [...next.values()];
}

/** List cached SFX entries (scans on first call). */
export async function listSfx(): Promise<SfxEntry[]> {
  return scanSfx(false);
}

/** Look up a single SFX by its name (scans if needed). */
export async function getSfx(name: string): Promise<SfxEntry | null> {
  const all = await scanSfx(false);
  return all.find((s) => s.name === name) ?? null;
}

/* --------------------------- per-project asset reuse ---------------------- */

/**
 * In-flight ingests, keyed by projectId + name. Without this, a batch that places
 * ten clicks fires ten `listAssets` reads before any insert lands and ingests
 * ten copies — the exact duplication `sfxName` exists to prevent.
 */
const inflight = new Map<string, Promise<AssetMeta>>();

/** Find an already-ingested asset for this library sound on this project. */
async function findSfxAsset(projectId: string, name: string): Promise<AssetMeta | null> {
  const assets = await listAssets(projectId);
  return (
    assets.find((a) => a.sfxName === name && a.kind === "audio" && a.status !== "error") ??
    null
  );
}

/**
 * Ensure library sound `name` exists as an audio asset on `projectId`, and
 * return it. Ingests the file's bytes at most once per project: subsequent
 * calls find the existing row by its `AssetMeta.sfxName` marker and reuse it.
 *
 * Throws `SFX_NOT_FOUND` if the name is not in the library.
 */
export async function ensureSfxAsset(projectId: string, name: string): Promise<AssetMeta> {
  const entry = await requireSfx(name);
  const existing = await findSfxAsset(projectId, name);
  if (existing) return existing;

  const key = `${projectId}\u0000${name}`;
  const pending = inflight.get(key);
  if (pending) return pending;

  const task = (async () => {
    // Re-check inside the critical section: another caller may have finished
    // between our listAssets above and our claim of the key.
    const raced = await findSfxAsset(projectId, name);
    if (raced) return raced;
    const bytes = await readFile(sfxFilePath(entry.filename));
    return ingestAssetBytes(projectId, entry.filename, bytes, guessMime(entry.filename), {
      sfxName: name,
    });
  })();
  inflight.set(key, task);
  try {
    return await task;
  } finally {
    inflight.delete(key);
  }
}

async function requireSfx(name: string): Promise<SfxEntry> {
  const entry = await getSfx(name);
  if (!entry) {
    throw new Error(
      `SFX_NOT_FOUND: "${name}". Run scripts/fetch-sfx.mjs to populate data/sfx/, or GET /api/sfx to list available names.`,
    );
  }
  return entry;
}

/* ------------------------------- placement -------------------------------- */

/**
 * Peak-normalized item volume for one drop: bring the file's measured peak to
 * TARGET_PEAK_DB, then apply the caller's relative `volume` on top. Clamped to
 * the timeline schema's 0..2.
 */
function normalizedVolume(entry: SfxEntry, callerVolume: number): number {
  const caller = Number.isFinite(callerVolume) ? Math.max(0, callerVolume) : 1;
  if (!Number.isFinite(entry.peakDb)) {
    // Digital silence — no gain can help; don't pretend otherwise.
    return Math.max(0, Math.min(MAX_VOLUME, caller));
  }
  const gainDb = TARGET_PEAK_DB - entry.peakDb;
  const raw = dbToLin(gainDb) * caller;
  const vol = Math.max(0, Math.min(MAX_VOLUME, raw));
  if (gainDb > MAX_GAIN_DB && raw > MAX_VOLUME) {
    // eslint-disable-next-line no-console
    console.warn(
      `[sfx] "${entry.name}" peaks at ${entry.peakDb.toFixed(2)} dBFS and needs ` +
        `${gainDb.toFixed(2)} dB to reach ${TARGET_PEAK_DB} dBFS, but item volume caps at ` +
        `${MAX_VOLUME} (+${MAX_GAIN_DB.toFixed(2)} dB) — placing it ` +
        `${(gainDb - MAX_GAIN_DB).toFixed(2)} dB under target. ` +
        `Re-run scripts/fetch-sfx.mjs --force, or normalize ${entry.filename} on disk.`,
    );
  }
  return Math.round(vol * 1000) / 1000;
}

/** Build the `addItem` op for one placed SFX. */
function buildDropOp(
  entry: SfxEntry,
  assetId: string,
  atSeconds: number,
  volume: number,
  trackId?: string,
): { op: OpSpec; start: number; volume: number } {
  const start = Math.max(0, Number.isFinite(atSeconds) ? atSeconds : 0);
  const dur = entry.duration > 0 ? entry.duration : 1;
  const vol = normalizedVolume(entry, volume);
  const item: Record<string, unknown> = {
    type: "audio",
    assetId,
    start,
    end: start + dur,
    trimStart: 0,
    trimEnd: dur,
    volume: vol,
  };
  const args: Record<string, unknown> = { item };
  if (trackId) args.trackId = trackId;
  return { op: { op: "addItem", args }, start, volume: vol };
}

export interface AddSfxResult {
  /** The ingested (or reused) audio asset id. */
  assetId: string;
  /** The op spec the caller applies through applyOps. */
  op: { op: string; args: unknown };
  entry: SfxEntry;
  atSeconds: number;
  volume: number;
}

/**
 * Prepare an SFX drop for a project: ensure the SFX exists as an audio asset
 * (ingested once per project, reused thereafter) and build the `addItem` op
 * that places it at `atSeconds`. The caller applies the op via `applyOps` (so
 * WS + version bump happen once).
 *
 * `volume` is RELATIVE: 1 means "at the library's target level" (-2 dBFS peak),
 * not "unity gain on the raw file". The absolute item volume is derived from
 * the file's measured peak, so a quiet Freesound clip and a synthesized click
 * land at the same loudness.
 *
 * We use the pre-scanned duration for the item's `end` (ingest processing is
 * async, so the asset row's own duration may not be ready yet).
 */
export async function prepareAddSfx(
  projectId: string,
  name: string,
  atSeconds: number,
  volume = 1,
): Promise<AddSfxResult> {
  const entry = await requireSfx(name);
  const asset = await ensureSfxAsset(projectId, name);
  const built = buildDropOp(entry, asset.id, atSeconds, volume);
  return {
    assetId: asset.id,
    op: built.op as { op: string; args: unknown },
    entry,
    atSeconds: built.start,
    volume: built.volume,
  };
}

/**
 * Prepare MANY drops at once — the sound-design pass entry point.
 *
 * Each distinct sound is ingested exactly once for the project no matter how
 * many times it is placed, so N clicks cost one asset row and one processing
 * job. Returns the ops in input order plus the `name → assetId` map used.
 */
export async function prepareSfxBatch(
  projectId: string,
  drops: Array<{ name: string; at: number; volume?: number }>,
  trackId?: string,
): Promise<{ ops: OpSpec[]; assetIds: Record<string, string> }> {
  const assetIds: Record<string, string> = {};
  const entries = new Map<string, SfxEntry>();

  // Resolve every distinct name first (sequentially, so the one-ingest-per-name
  // guarantee holds even before the in-flight map would kick in).
  for (const name of new Set(drops.map((d) => d.name))) {
    entries.set(name, await requireSfx(name));
    assetIds[name] = (await ensureSfxAsset(projectId, name)).id;
  }

  const ops: OpSpec[] = drops.map(
    (d) => buildDropOp(entries.get(d.name)!, assetIds[d.name]!, d.at, d.volume ?? 1, trackId).op,
  );
  return { ops, assetIds };
}

function guessMime(filename: string): string {
  const ext = extname(filename).toLowerCase();
  if (ext === ".wav") return "audio/wav";
  if (ext === ".mp3") return "audio/mpeg";
  if (ext === ".m4a" || ext === ".aac") return "audio/mp4";
  if (ext === ".ogg" || ext === ".opus") return "audio/ogg";
  if (ext === ".flac") return "audio/flac";
  return "audio/wav";
}
