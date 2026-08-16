/**
 * Implementation for scripts/verify-draft-look.mjs — see that file's header
 * for the why. This talks ONLY to a running engine (HTTP GETs) and to the
 * ffmpeg-static/ffprobe-static binaries; it never mutates the project (no
 * POST/PUT/DELETE, no writes under data/ — only reads and renders). It does
 * not import scripts/verify-reference-draft.* or anything from
 * apps/engine/src — every formula it needs (luma/contrast/saturation/warmth,
 * the caption box) is duplicated here in miniature, with a comment pointing
 * at its source of truth, so this script has zero coupling to those files.
 *
 * Metric formulas mirror apps/engine/src/ai/palette.ts's extractGradeProfile
 * exactly (same gamma-corrected luma, same chroma-based saturation, same
 * (r-b)/255 warmth, same 64px-wide downsample) so the numbers printed here
 * are literally comparable to what ai/grade-ops.ts measured when it decided
 * a clip was or wasn't already "within tolerance" of the reference. The
 * caption-band placement mirrors apps/engine/src/ai/reference.ts's
 * referenceCaptionTransform (the reference's own measured textLayout.box).
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Both are declared dependencies of apps/engine (media/ffmpeg.ts uses them
// the same way) — never assume a system ffmpeg/ffprobe is installed.
import ffmpegPathImport from "ffmpeg-static";
// @ts-expect-error -- ffprobe-static ships no types; default export is { path: string }.
import ffprobeStaticImport from "ffprobe-static";

const FFMPEG_PATH = ffmpegPathImport as unknown as string;
const FFPROBE_PATH = (ffprobeStaticImport as { path: string }).path;

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

/* ------------------------------- CLI args -------------------------------- */

function argVal(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

const projectId = argVal("--project");
const BASE_URL = (argVal("--base-url") ?? "http://127.0.0.1:3333").replace(/\/$/, "");
const SAMPLE_COUNT = Number(argVal("--n") ?? "6");
const TIMEOUT_MS = Number(argVal("--timeout-ms") ?? "45000");
const OUT_DIR = resolve(argVal("--out") ?? resolve(tmpdir(), "lyra-draft-look", projectId ?? "unknown"));

if (!projectId) {
  console.error(
    "usage: node scripts/verify-draft-look.mjs --project <id> [--base-url url] [--n N] [--timeout-ms ms] [--out dir]",
  );
  process.exit(1);
}

/* -------------------------------- errors ---------------------------------- */

class TimeoutError extends Error {}

let recipePrinted = false;
/**
 * The known Chrome Headless Shell engine-wedge recovery recipe (see
 * ISSUE.md / project memory): port stays listening, /health goes dead, CPU
 * goes flat, and there is no chrome-headless-shell process left to wait for.
 * Printed at most once per run — a wedged engine will time out on every
 * remaining request, and repeating this for each one just buries the table.
 */
function printRecoveryRecipe(context: string): void {
  if (recipePrinted) return;
  recipePrinted = true;
  console.error(`
  ⚠ ${context} exceeded its ${TIMEOUT_MS}ms timeout.
    This matches the known engine-wedge (port still listening, /health dead,
    CPU flat, no chrome-headless-shell process). Recovery:
      1. Find and kill the node process running apps\\engine + src/index.ts
         (Task Manager, or: wmic process where "commandline like '%apps%engine%index.ts%'" get processid)
      2. Restart it:            npm run dev -w engine
      3. Poll until it is back: curl http://127.0.0.1:3333/health
    This script does NOT do any of that itself — it only renders and GETs.
`);
}

/* ------------------------------- exec helpers ------------------------------ */

/** Run a static binary with a hard timeout; resolves stdout as a Buffer. */
function runBin(bin: string, args: string[], timeoutMs: number): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024, encoding: "buffer" },
      (err, stdout, stderr) => {
        if (err) {
          if ((err as NodeJS.ErrnoException & { killed?: boolean }).killed) {
            reject(new TimeoutError(`${bin} timed out after ${timeoutMs}ms`));
          } else {
            const stderrText = Buffer.isBuffer(stderr) ? stderr.toString() : String(stderr ?? "");
            reject(new Error(`${bin} failed: ${err.message}\n${stderrText}`));
          }
          return;
        }
        resolvePromise(stdout as unknown as Buffer);
      },
    );
  });
}

/** GET with a hard timeout; throws TimeoutError on abort. */
async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  try {
    return await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new TimeoutError(`GET ${url} timed out after ${timeoutMs}ms`);
    }
    throw err;
  }
}

async function probeDims(pngPath: string, timeoutMs: number): Promise<{ width: number; height: number }> {
  const out = await runBin(
    FFPROBE_PATH,
    ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", pngPath],
    timeoutMs,
  );
  const [w, h] = out.toString().trim().split(",").map(Number);
  if (!w || !h) throw new Error(`ffprobe returned no dimensions for ${pngPath}`);
  return { width: w, height: h };
}

/** Extract one frame of `srcPath` at `t` seconds to a PNG file on disk. */
async function extractFramePng(srcPath: string, t: number, outPath: string, timeoutMs: number): Promise<void> {
  await runBin(
    FFMPEG_PATH,
    ["-y", "-nostdin", "-loglevel", "error", "-ss", String(t), "-i", srcPath, "-frames:v", "1", outPath],
    timeoutMs,
  );
}

/** Decode a PNG (optionally through a -vf filter) to raw rgb24 bytes. */
async function decodeRawRgb(pngPath: string, vf: string | undefined, timeoutMs: number): Promise<Buffer> {
  const args = ["-y", "-nostdin", "-loglevel", "error", "-i", pngPath];
  if (vf) args.push("-vf", vf);
  args.push("-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1");
  return runBin(FFMPEG_PATH, args, timeoutMs);
}

/* --------------------------- grade-profile maths -------------------------- */
/* Duplicated from ai/palette.ts's extractGradeProfile/luma/chroma — see this
 * file's header for why. */

const GRADE_TOLERANCE = 0.05; // ai/grade-ops.ts DEFAULT_TOLERANCE
const WARMTH_TOLERANCE = 0.02; // ai/grade-ops.ts WARMTH_TOLERANCE
/** Frames are downsampled to this width before profiling — same as palette.ts. */
const PROFILE_SCALE_VF = "scale=64:-2";

interface GradeProfile {
  luma: number;
  contrast: number;
  saturation: number;
  warmth: number;
}

/** Relative luminance (sRGB, gamma-corrected) — 0 black, 1 white. rgb are 0..255 ints. */
function lumaOf(r: number, g: number, b: number): number {
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

/** Chroma (max-min channel)/255 — "how much colour is here". */
function chromaOf(r: number, g: number, b: number): number {
  return (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
}

function computeGradeProfile(rgb24: Buffer): GradeProfile {
  const n = Math.floor(rgb24.length / 3);
  let lumaSum = 0;
  let lumaSqSum = 0;
  let chromaSum = 0;
  let warmthSum = 0;
  for (let i = 0; i < n; i++) {
    const r = rgb24[i * 3]!;
    const g = rgb24[i * 3 + 1]!;
    const b = rgb24[i * 3 + 2]!;
    const l = lumaOf(r, g, b);
    lumaSum += l;
    lumaSqSum += l * l;
    chromaSum += chromaOf(r, g, b);
    warmthSum += (r - b) / 255;
  }
  const meanLuma = n ? lumaSum / n : 0;
  const variance = Math.max(0, (n ? lumaSqSum / n : 0) - meanLuma * meanLuma);
  return {
    luma: round4(meanLuma),
    contrast: round4(Math.sqrt(variance)),
    saturation: round4(n ? chromaSum / n : 0),
    warmth: round4(n ? warmthSum / n : 0),
  };
}

/*
 * Ink-coverage: there is no ground-truth "this pixel is caption text" signal
 * available here, so this approximates presence via local edge density — a
 * caption's stroke/fill boundary reliably produces a sharp luma jump between
 * adjacent pixels; a lower-third of ordinary video mostly doesn't. It is a
 * proxy, not a text detector, but it is a proxy that reads ~0 when there is
 * genuinely no caption ink in the band, which is exactly the failure mode
 * this script exists to catch (an invisible or off-canvas caption).
 */
const EDGE_THRESHOLD = 0.1; // luma units, 0..1

function computeInkCoverage(rgb24: Buffer, w: number, h: number): number {
  if (w < 3 || h < 3) return 0;
  const lumaAt = (x: number, y: number): number => {
    const i = (y * w + x) * 3;
    return lumaOf(rgb24[i]!, rgb24[i + 1]!, rgb24[i + 2]!);
  };
  let inkCount = 0;
  let total = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const gx = Math.abs(lumaAt(x + 1, y) - lumaAt(x - 1, y));
      const gy = Math.abs(lumaAt(x, y + 1) - lumaAt(x, y - 1));
      if (Math.max(gx, gy) > EDGE_THRESHOLD) inkCount++;
      total++;
    }
  }
  return total ? inkCount / total : 0;
}

/** A caption band cannot be judged unless the reference itself shows some ink at t. */
const INK_MIN_REFERENCE = 0.02;
/** Draft ink must reach at least this fraction of the reference's ink to pass. */
const INK_MIN_RATIO = 0.35;
/** Extra margin (fraction of image dimension) added around the measured box on each side. */
const BAND_PAD_FRAC = 0.05;

interface FracBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Map a fractional textLayout.box onto pixel coords for THIS image's own resolution. */
function bandRectPx(box: FracBox, imgW: number, imgH: number) {
  const padX = Math.round(imgW * BAND_PAD_FRAC);
  const padY = Math.round(imgH * BAND_PAD_FRAC);
  let x = Math.round(box.x * imgW) - padX;
  let y = Math.round(box.y * imgH) - padY;
  let w = Math.round(box.w * imgW) + padX * 2;
  let h = Math.round(box.h * imgH) + padY * 2;
  x = Math.max(0, x);
  y = Math.max(0, y);
  w = Math.max(2, Math.min(imgW - x, w));
  h = Math.max(2, Math.min(imgH - y, h));
  return { x, y, w, h };
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/* --------------------------------- types ----------------------------------- */

interface AssetJson {
  id: string;
  kind: string;
  filename: string;
  duration?: number;
  originalUrl: string;
  textLayout?: { box: FracBox; zone?: string };
}

interface TimelineItem {
  end: number;
}
interface Track {
  items: TimelineItem[];
}
interface ProjectDoc {
  id: string;
  width: number;
  height: number;
  referenceAssetId?: string;
  tracks: Track[];
}

/* ---------------------------------- main ------------------------------------ */

let passed = 0;
let failed = 0;

async function main(): Promise<void> {
  console.log(`\ndraft-vs-reference visual check → ${BASE_URL} · project ${projectId}`);

  const projRes = await fetchWithTimeout(`${BASE_URL}/api/projects/${projectId}`, TIMEOUT_MS).catch((err) => {
    if (err instanceof TimeoutError) printRecoveryRecipe(`GET /api/projects/${projectId}`);
    throw err;
  });
  if (!projRes.ok) {
    console.error(`FAIL  GET /api/projects/${projectId} → HTTP ${projRes.status}`);
    process.exitCode = 1;
    return;
  }
  const body = (await projRes.json()) as { project: ProjectDoc; assets: AssetJson[] };
  const project = body.project;
  const assets = body.assets ?? [];

  if (!project.referenceAssetId) {
    console.error("FAIL  project has no referenceAssetId — nothing to compare against.");
    process.exitCode = 1;
    return;
  }
  const reference = assets.find((a) => a.id === project.referenceAssetId);
  if (!reference) {
    console.error(`FAIL  referenceAssetId ${project.referenceAssetId} not found in project assets.`);
    process.exitCode = 1;
    return;
  }

  const dataDir = process.env.LYRA_DATA_DIR ? resolve(process.env.LYRA_DATA_DIR) : resolve(REPO_ROOT, "data");
  const mediaPrefix = "/media/";
  if (!reference.originalUrl.startsWith(mediaPrefix)) {
    console.error(`FAIL  reference originalUrl ${reference.originalUrl} is not under ${mediaPrefix}.`);
    process.exitCode = 1;
    return;
  }
  const refMediaPath = resolve(dataDir, "media", reference.originalUrl.slice(mediaPrefix.length));
  if (!existsSync(refMediaPath)) {
    console.error(
      `FAIL  reference source file not found on disk: ${refMediaPath}\n` +
        `      (checked LYRA_DATA_DIR=${process.env.LYRA_DATA_DIR ?? "(unset, used repo-root/data)"})`,
    );
    process.exitCode = 1;
    return;
  }

  const draftDuration = Math.max(0, ...project.tracks.flatMap((t) => t.items.map((i) => i.end)));
  const refDuration = reference.duration ?? 0;
  if (draftDuration <= 0 || refDuration <= 0) {
    console.error(`FAIL  could not establish a positive duration (draft ${draftDuration}s, reference ${refDuration}s).`);
    process.exitCode = 1;
    return;
  }
  const span = Math.min(draftDuration, refDuration);
  const n = Number.isFinite(SAMPLE_COUNT) && SAMPLE_COUNT > 0 ? Math.floor(SAMPLE_COUNT) : 6;
  const timestamps = Array.from({ length: n }, (_, i) => round2((span * (i + 1)) / (n + 1)));

  const hasLayout = !!reference.textLayout?.box;
  console.log(`reference: ${reference.filename}  (${refDuration.toFixed(2)}s, textLayout ${hasLayout ? "present" : "ABSENT — caption-band check skipped"})`);
  console.log(`draft:     ${draftDuration.toFixed(2)}s across ${project.tracks.reduce((s, t) => s + t.items.length, 0)} timeline items`);
  console.log(`canvas:    ${project.width}x${project.height}`);
  console.log(`samples:   ${timestamps.join(", ")}s`);

  mkdirSync(OUT_DIR, { recursive: true });
  console.log(`scratch:   ${OUT_DIR}\n`);

  const header =
    "  t(s)".padEnd(8) +
    "luma Δ".padStart(9) +
    "contrast Δ".padStart(12) +
    "sat Δ".padStart(9) +
    "warmth Δ".padStart(10) +
    "ink d/r".padStart(14) +
    "  status";
  console.log(header);
  console.log("  " + "─".repeat(header.length - 2));

  for (const t of timestamps) {
    const tag = String(t).replace(".", "p");
    const draftPng = resolve(OUT_DIR, `draft_t${tag}.png`);
    const refPng = resolve(OUT_DIR, `ref_t${tag}.png`);

    try {
      const frameUrl = `${BASE_URL}/api/projects/${projectId}/frame?t=${t}`;
      const frameRes = await fetchWithTimeout(frameUrl, TIMEOUT_MS).catch((err) => {
        if (err instanceof TimeoutError) printRecoveryRecipe(`GET ${frameUrl}`);
        throw err;
      });
      if (!frameRes.ok) throw new Error(`draft frame HTTP ${frameRes.status}`);
      const draftBuf = Buffer.from(await frameRes.arrayBuffer());
      writeFileSync(draftPng, draftBuf);

      const refT = Math.min(t, Math.max(0, refDuration - 0.05));
      try {
        await extractFramePng(refMediaPath, refT, refPng, TIMEOUT_MS);
      } catch (err) {
        if (err instanceof TimeoutError) printRecoveryRecipe(`ffmpeg extract reference frame @${refT}s`);
        throw err;
      }

      const draftRaw = await decodeRawRgb(draftPng, PROFILE_SCALE_VF, TIMEOUT_MS);
      const refRaw = await decodeRawRgb(refPng, PROFILE_SCALE_VF, TIMEOUT_MS);
      const draftProfile = computeGradeProfile(draftRaw);
      const refProfile = computeGradeProfile(refRaw);

      const dLuma = Math.abs(draftProfile.luma - refProfile.luma);
      const dContrast = Math.abs(draftProfile.contrast - refProfile.contrast);
      const dSat = Math.abs(draftProfile.saturation - refProfile.saturation);
      const dWarmth = Math.abs(draftProfile.warmth - refProfile.warmth);
      const gradeOk = dLuma <= GRADE_TOLERANCE && dContrast <= GRADE_TOLERANCE && dSat <= GRADE_TOLERANCE && dWarmth <= WARMTH_TOLERANCE;

      let inkLabel = "n/a";
      let inkOk = true;
      if (hasLayout) {
        const box = reference.textLayout!.box;
        const draftDims = await probeDims(draftPng, TIMEOUT_MS);
        const refDims = await probeDims(refPng, TIMEOUT_MS);
        const draftRect = bandRectPx(box, draftDims.width, draftDims.height);
        const refRect = bandRectPx(box, refDims.width, refDims.height);
        const draftBandRaw = await decodeRawRgb(
          draftPng,
          `crop=${draftRect.w}:${draftRect.h}:${draftRect.x}:${draftRect.y}`,
          TIMEOUT_MS,
        );
        const refBandRaw = await decodeRawRgb(
          refPng,
          `crop=${refRect.w}:${refRect.h}:${refRect.x}:${refRect.y}`,
          TIMEOUT_MS,
        );
        const draftInk = computeInkCoverage(draftBandRaw, draftRect.w, draftRect.h);
        const refInk = computeInkCoverage(refBandRaw, refRect.w, refRect.h);
        if (refInk < INK_MIN_REFERENCE) {
          inkLabel = `${draftInk.toFixed(3)}/${refInk.toFixed(3)} (ref quiet)`;
        } else {
          inkOk = draftInk >= refInk * INK_MIN_RATIO;
          inkLabel = `${draftInk.toFixed(3)}/${refInk.toFixed(3)}`;
        }
      }

      const rowOk = gradeOk && inkOk;
      if (rowOk) passed++;
      else failed++;

      const row =
        `  ${String(t).padEnd(6)}` +
        signed(dLuma).padStart(9) +
        signed(dContrast).padStart(12) +
        signed(dSat).padStart(9) +
        signed(dWarmth).padStart(10) +
        inkLabel.padStart(14) +
        `  ${rowOk ? "PASS" : "FAIL"}`;
      console.log(row);
      if (!rowOk) {
        const bad: string[] = [];
        if (dLuma > GRADE_TOLERANCE) bad.push(`luma ${draftProfile.luma}≠${refProfile.luma}`);
        if (dContrast > GRADE_TOLERANCE) bad.push(`contrast ${draftProfile.contrast}≠${refProfile.contrast}`);
        if (dSat > GRADE_TOLERANCE) bad.push(`saturation ${draftProfile.saturation}≠${refProfile.saturation}`);
        if (dWarmth > WARMTH_TOLERANCE) bad.push(`warmth ${draftProfile.warmth}≠${refProfile.warmth}`);
        if (!inkOk) bad.push(`caption ink too low in reference's caption band`);
        console.log(`        ${bad.join("; ")}`);
      }
    } catch (err) {
      failed++;
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`  ${String(t).padEnd(6)}${" ".repeat(header.length - 8 - String(t).length)}  FAIL  ${msg}`);
    }
  }

  finish();
}

function signed(n: number): string {
  return (n >= 0 ? "+" : "") + n.toFixed(3);
}

function finish(): void {
  console.log(`\n${"─".repeat(48)}`);
  console.log(`  ${passed} passed · ${failed} failed`);
  console.log(`  PNG pairs written to: ${OUT_DIR}`);
  process.exitCode = failed > 0 || passed === 0 ? 1 : 0;
}

await main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : err);
  process.exitCode = 1;
});
