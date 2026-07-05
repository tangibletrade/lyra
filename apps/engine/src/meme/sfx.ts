import { readdir, mkdir, readFile } from "node:fs/promises";
import { resolve, extname, basename } from "node:path";
import { SFX_DIR } from "../paths.js";
import { probe } from "../media/ffmpeg.js";
import { ingestAssetBytes } from "../media/assets.js";

/**
 * Wave 17 — meme SFX library. `data/sfx/` is a first-class, project-agnostic
 * folder of short meme sounds (boom, whoosh, ding, pop, riser, scratch…). This
 * module scans it (at boot + on demand), ffprobes durations, and is served via
 * the `/media/sfx/*` static prefix. `scripts/fetch-sfx.mjs` populates it (from
 * Freesound with a key, else ffmpeg-synthesized placeholders).
 *
 * `addSfx` drops one of these onto a project's audio track: it reads the file
 * bytes, ingests them as a normal audio asset (reusing `ingestAssetBytes`), and
 * returns an `addItem` op spec so the caller (REST/MCP) applies it through the
 * shared mutation path.
 */

const AUDIO_EXT = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac", ".opus"]);

export interface SfxEntry {
  /** Stable name = filename without extension, e.g. "boom". */
  name: string;
  /** File name on disk, e.g. "boom.wav". */
  filename: string;
  /** Public URL under the media route. */
  url: string;
  /** Duration in seconds (ffprobed; 0 if unknown). */
  duration: number;
}

/** In-memory cache of the last scan (name → entry). Refreshed by `scanSfx`. */
let cache: Map<string, SfxEntry> | null = null;

/** Absolute path of an SFX file by filename. */
export function sfxFilePath(filename: string): string {
  return resolve(SFX_DIR, filename);
}

/**
 * Scan `data/sfx/` for audio files, ffprobing each for its duration. Idempotent
 * and cheap. Results are cached; pass `force` to re-probe. Missing dir → [].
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

  const next = new Map<string, SfxEntry>();
  for (const filename of files) {
    const name = basename(filename, extname(filename));
    let duration = 0;
    try {
      const p = await probe(sfxFilePath(filename));
      duration = p.duration ?? 0;
    } catch {
      duration = 0;
    }
    next.set(name, {
      name,
      filename,
      url: `/media/sfx/${encodeURIComponent(filename)}`,
      duration: Number.isFinite(duration) ? Math.round(duration * 1000) / 1000 : 0,
    });
  }
  cache = next;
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

export interface AddSfxResult {
  /** The ingested audio asset id. */
  assetId: string;
  /** The op spec the caller applies through applyOps. */
  op: { op: string; args: unknown };
  entry: SfxEntry;
  atSeconds: number;
  volume: number;
}

/**
 * Prepare an SFX drop for a project: ingest the SFX file's bytes as an audio
 * asset and build the `addItem` op that places it at `atSeconds`. The caller
 * applies the op via `applyOps` (so WS + version bump happen once).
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
  const entry = await getSfx(name);
  if (!entry) {
    throw new Error(
      `SFX_NOT_FOUND: "${name}". Run scripts/fetch-sfx.mjs to populate data/sfx/, or GET /api/sfx to list available names.`,
    );
  }
  const bytes = await readFile(sfxFilePath(entry.filename));
  const asset = await ingestAssetBytes(
    projectId,
    entry.filename,
    bytes,
    guessMime(entry.filename),
  );
  const start = Math.max(0, atSeconds);
  const dur = entry.duration > 0 ? entry.duration : 1;
  const vol = Math.max(0, Math.min(2, volume));
  const item: Record<string, unknown> = {
    type: "audio",
    assetId: asset.id,
    start,
    end: start + dur,
    trimStart: 0,
    trimEnd: dur,
    volume: vol,
  };
  return {
    assetId: asset.id,
    op: { op: "addItem", args: { item } },
    entry,
    atSeconds: start,
    volume: vol,
  };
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
