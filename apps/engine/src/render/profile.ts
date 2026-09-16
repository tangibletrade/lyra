/**
 * The settings the last real export used, remembered per project.
 *
 * Speculative work is only worth doing if it produces something the next
 * export can actually reuse. The incremental cache is keyed on the output's
 * exact shape — fps, width, height, frame count — so a pre-render at 1080p is
 * of no use whatsoever to a 4K export: it does not splice, it is silently
 * discarded, and the machine ran hot for nothing.
 *
 * So the pre-renderer does not guess. It replays what the user last asked for,
 * and if they have never exported this project it stays out of the way.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { RENDERS_DIR } from "../paths.js";

/** The subset of export options worth replaying. Deliberately narrow. */
export interface ExportProfile {
  overlayOnly?: boolean;
  renderScale?: number;
  excludeItemIds?: string[];
  crf?: number;
  codec?: string;
  concurrency?: number;
  savedAt: number;
}

const FILE = resolve(RENDERS_DIR, ".cache", "export-profiles.json");

function readAll(): Record<string, ExportProfile> {
  try {
    if (!existsSync(FILE)) return {};
    return JSON.parse(readFileSync(FILE, "utf8")) as Record<string, ExportProfile>;
  } catch {
    return {};
  }
}

function writeAll(all: Record<string, ExportProfile>): void {
  try {
    mkdirSync(resolve(RENDERS_DIR, ".cache"), { recursive: true });
    writeFileSync(FILE, JSON.stringify(all, null, 2));
  } catch {
    /* losing a profile only costs a pre-render opportunity */
  }
}

/**
 * Record what a user export used.
 *
 * Only overlay passes are recorded, because only they can be spliced — the
 * incremental path is limited to the all-intra ProRes output and replaying an
 * h264 profile would set up a pre-render that can never be reused.
 */
export function saveExportProfile(
  projectId: string,
  opts: Record<string, unknown>,
): void {
  if (!opts.overlayOnly) return;
  // A partial render is not representative of a full one, and a matrix job
  // renders a substituted document — neither describes "the next export".
  if (opts.frameRange || opts.docOverride) return;
  const all = readAll();
  all[projectId] = {
    overlayOnly: true,
    renderScale: typeof opts.renderScale === "number" ? opts.renderScale : undefined,
    excludeItemIds: Array.isArray(opts.excludeItemIds)
      ? (opts.excludeItemIds as string[])
      : undefined,
    crf: typeof opts.crf === "number" ? opts.crf : undefined,
    codec: typeof opts.codec === "string" ? opts.codec : undefined,
    concurrency: typeof opts.concurrency === "number" ? opts.concurrency : undefined,
    savedAt: Date.now(),
  };
  writeAll(all);
}

export function loadExportProfile(projectId: string): ExportProfile | null {
  return readAll()[projectId] ?? null;
}
