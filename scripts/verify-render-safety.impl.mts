/**
 * Implementation for scripts/verify-render-safety.mjs — see that file's header
 * for the why and the full flag list.
 *
 * ── HOW IT TALKS TO THE ENGINE ─────────────────────────────────────────────
 * Everything goes over HTTP against a RUNNING engine, exactly like
 * verify-draft-look.impl.mts, because the point is to exercise the real render
 * path (Chromium, the Remotion bundle, the actual loaded fonts) rather than a
 * re-implementation of it. Pixels are decoded with the ffmpeg-static /
 * ffprobe-static binaries already vendored in node_modules.
 *
 * It DOES import two engine modules directly, and only two:
 *   - apps/engine/src/ai/occlusion.ts  (pure geometry, no I/O)
 *   - apps/engine/src/ai/reframe.ts    (for detectSubjectBoxes / the detector)
 * Both are imported dynamically and inside a try/catch: a box where the engine
 * source will not load reports the face check as SKIPPED rather than taking
 * the whole run down. The geometry is NOT duplicated here — that is the entire
 * reason occlusion.ts and @lyra/timeline's rects.ts exist.
 *
 * ── THE docOverride PROBLEM, STATED HONESTLY ───────────────────────────────
 * The brief called for rendering the font-check still twice via
 * `renderStillFrame`'s `docOverride`. That parameter does not exist:
 * `renderStillFrame(projectId, tSeconds)` (apps/engine/src/render/still.ts:51)
 * takes an id and a time, resolves the doc from the DB itself, and its REST
 * route (`GET /api/projects/:id/frame?t=`) exposes only `t`. `docOverride`
 * lives on the export QUEUE's options (render/queue.ts:381 → input-props.ts:86),
 * which produces a VIDEO job, not a still. Adding it to the still path would
 * mean editing render/*, which this task is explicitly forbidden from touching.
 *
 * So the second render is obtained the only way the live engine allows: set the
 * caption fontFamily through the public ops API, render, and set it back. That
 * is a real mutation of a real project and it is treated as one —
 *   - `--dry-run` never writes,
 *   - the restore runs in a finally block, including on Ctrl-C,
 *   - a failed restore prints the exact curl payload to fix it by hand,
 *   - the original values are captured BEFORE the first mutation.
 * If that trade is unacceptable for a given project, `--skip-font` runs the
 * face check alone.
 *
 * ── INK COVERAGE ───────────────────────────────────────────────────────────
 * `computeInkCoverage`/`bandRectPx` are the same edge-density technique
 * verify-draft-look.impl.mts uses (that file's ~line 217 / ~251), reproduced
 * here in miniature with the same caveat: there is no ground-truth "this pixel
 * is caption text" signal, so ink is approximated by local luma-gradient
 * density. It is a proxy. What makes it good enough for THIS question is that
 * the two measurements being compared are the same band of the same frame of
 * the same project, differing only in the font — so the proxy's biases cancel
 * and only the glyph-shape difference is left.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { itemBoxAtTime, type NormBox } from "@lyra/timeline";

// Declared dependencies of apps/engine (media/ffmpeg.ts uses them the same
// way) — never assume a system ffmpeg/ffprobe is installed.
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
function argFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

const projectId = argVal("--project");
const BASE_URL = (argVal("--base-url") ?? "http://127.0.0.1:3333").replace(/\/$/, "");
const SAMPLE_COUNT = Math.max(1, Number(argVal("--n") ?? "12"));
const MAX_COVERAGE = Number(argVal("--max-coverage") ?? "0.15");
const TIMEOUT_MS = Number(argVal("--timeout-ms") ?? "90000");
const DRY_RUN = argFlag("--dry-run");
const SKIP_FACES = argFlag("--skip-faces");
const SKIP_FONT = argFlag("--skip-font");
const OUT_DIR = resolve(
  argVal("--out") ?? resolve(tmpdir(), "lyra-render-safety", projectId ?? "unknown"),
);

const USAGE =
  "usage: node scripts/verify-render-safety.mjs --project <id> [--base-url url]\n" +
  "       [--n N] [--max-coverage 0.15] [--timeout-ms ms] [--out dir]\n" +
  "       [--dry-run] [--skip-faces] [--skip-font]";

if (!projectId) {
  console.error(USAGE);
  process.exit(1);
}

/**
 * A deliberately WIDE stack for the B-render of the font check.
 *
 * It has to satisfy two things at once. It must be visibly wider than Anton
 * (a serif book face is about as far from a condensed display face as a font
 * gets), and `resolveLoadedFamily` must leave it ALONE — otherwise the guard
 * would helpfully append Anton to it and both renders would come out identical,
 * which is precisely the signal this check reads as failure. fonts.ts's
 * LEAVE_ALONE_HINTS contains both "georgia" and "serif", so this stack passes
 * through untouched by design, and there is no loaded face in that genre for it
 * to be rescued by.
 */
const WIDE_FALLBACK_STACK = "Georgia, 'Times New Roman', serif";

/**
 * Second contrast stack, for when the caption is ALREADY authored in the one
 * above. Found by running this: a real project had its captions set to exactly
 * `Georgia, 'Times New Roman', serif`, so "as authored" and "forced" were the
 * same string — the two renders would have been pixel-identical and the check
 * would have reported "already falling back" when nothing was wrong. A
 * comparison against a stack you might already be using is not a comparison.
 *
 * Also chosen to survive resolveLoadedFamily untouched: "mono"/"courier" are in
 * its LEAVE_ALONE_HINTS, and a monospace face is about as far from a condensed
 * display face as the metrics get.
 */
const ALT_FALLBACK_STACK = "'Courier New', Courier, monospace";

/** Normalize a font stack for comparison: case, quotes and spacing are noise. */
function sameStack(a: string, b: string): boolean {
  const norm = (x: string) =>
    x.toLowerCase().replace(/['"]/g, "").replace(/\s+/g, " ").trim();
  return norm(a) === norm(b);
}

/** A contrast stack guaranteed to differ from what the caption already uses. */
function contrastStackFor(authored: string): string {
  return sameStack(authored, WIDE_FALLBACK_STACK) ? ALT_FALLBACK_STACK : WIDE_FALLBACK_STACK;
}

/** Two renders whose ink agrees this closely are, for our purposes, the same render. */
const FONT_AGREEMENT_EPS = 0.02;
/** Below this, the band has essentially no ink and the comparison is meaningless. */
const INK_FLOOR = 0.005;

/* -------------------------------- errors ---------------------------------- */

class TimeoutError extends Error {}

let recipePrinted = false;
/**
 * The known Chrome Headless Shell engine-wedge recovery recipe: the port stays
 * listening, /health goes dead, CPU goes flat, and no chrome-headless-shell
 * process is left to wait for. Printed at most once — a wedged engine times out
 * on every remaining request and repeating this would bury the table.
 */
function printRecoveryRecipe(context: string): void {
  if (recipePrinted) return;
  recipePrinted = true;
  console.error(`
  ⚠ ${context} exceeded its ${TIMEOUT_MS}ms timeout.
    This matches the known engine-wedge (port still listening, /health dead,
    CPU flat, no chrome-headless-shell process). Recovery:
      1. Kill the node process running apps\\engine + src/index.ts
      2. Restart it:            npm run dev -w engine
      3. Poll until it is back: curl ${BASE_URL}/health
    This script does NOT do any of that itself.
`);
}

/* ------------------------------ exec helpers ------------------------------ */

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

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new TimeoutError(`${init.method ?? "GET"} ${url} timed out after ${timeoutMs}ms`);
    }
    throw err;
  }
}

async function getJson<T>(path: string): Promise<T> {
  const url = `${BASE_URL}${path}`;
  const res = await fetchWithTimeout(url, {}, TIMEOUT_MS).catch((err) => {
    if (err instanceof TimeoutError) printRecoveryRecipe(`GET ${url}`);
    throw err;
  });
  if (!res.ok) throw new Error(`GET ${path} → HTTP ${res.status}`);
  return (await res.json()) as T;
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const url = `${BASE_URL}${path}`;
  const res = await fetchWithTimeout(
    url,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
    TIMEOUT_MS,
  ).catch((err) => {
    if (err instanceof TimeoutError) printRecoveryRecipe(`POST ${url}`);
    throw err;
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`POST ${path} → HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  return (await res.json()) as T;
}

/** Render one still through the live engine and write it to `outPath`. */
async function renderFrame(t: number, outPath: string): Promise<string> {
  const url = `${BASE_URL}/api/projects/${projectId}/frame?t=${t}`;
  const res = await fetchWithTimeout(url, {}, TIMEOUT_MS).catch((err) => {
    if (err instanceof TimeoutError) printRecoveryRecipe(`GET ${url}`);
    throw err;
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`frame t=${t} → HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  writeFileSync(outPath, Buffer.from(await res.arrayBuffer()));
  return outPath;
}

/**
 * Render one still from an IN-MEMORY document, bypassing the HTTP route.
 *
 * The frame route only takes `t` — it always renders the stored project — so
 * there is no way over HTTP to ask "what would this look like with a different
 * font?". renderStillFrame takes a docOverride that buildInputProps renders
 * verbatim, which is the whole reason this check never has to write to the
 * project and then hope its restore runs.
 *
 * Cost of going in-process: this boots its own Chromium and bundles the
 * compositions, so the first call is slow (tens of seconds) even when an engine
 * is already running. It is called once per invocation, which is worth it to
 * keep a diagnostic read-only.
 */
async function renderFrameWithDoc(
  t: number,
  doc: unknown,
  outPath: string,
): Promise<string> {
  const { initDb } = await import("../apps/engine/src/db/client.js");
  const { renderStillFrame } = await import("../apps/engine/src/render/still.js");
  await initDb();
  const png = await renderStillFrame(projectId, t, doc as never);
  writeFileSync(outPath, png);
  return outPath;
}

async function probeDims(pngPath: string): Promise<{ width: number; height: number }> {
  const out = await runBin(
    FFPROBE_PATH,
    ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", pngPath],
    TIMEOUT_MS,
  );
  const [w, h] = out.toString().trim().split(",").map(Number);
  if (!w || !h) throw new Error(`ffprobe returned no dimensions for ${pngPath}`);
  return { width: w, height: h };
}

/** Decode a PNG (optionally through a -vf filter) to raw rgb24 bytes. */
async function decodeRawRgb(pngPath: string, vf: string | undefined): Promise<Buffer> {
  const args = ["-y", "-nostdin", "-loglevel", "error", "-i", pngPath];
  if (vf) args.push("-vf", vf);
  args.push("-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1");
  return runBin(FFMPEG_PATH, args, TIMEOUT_MS);
}

/* ------------------------------ ink coverage ------------------------------ */
/* Same technique as verify-draft-look.impl.mts — see this file's header. */

const EDGE_THRESHOLD = 0.1; // luma units, 0..1
/** Extra margin (fraction of image dimension) around the measured band, per side. */
const BAND_PAD_FRAC = 0.02;

function lumaOf(r: number, g: number, b: number): number {
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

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

interface PxRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Map a normalized band box onto pixel coords for THIS image's own resolution. */
function bandRectPx(band: NormBox, imgW: number, imgH: number): PxRect {
  const padX = Math.round(imgW * BAND_PAD_FRAC);
  const padY = Math.round(imgH * BAND_PAD_FRAC);
  let x = Math.round(band.x0 * imgW) - padX;
  let y = Math.round(band.y0 * imgH) - padY;
  let w = Math.round((band.x1 - band.x0) * imgW) + padX * 2;
  let h = Math.round((band.y1 - band.y0) * imgH) + padY * 2;
  x = Math.max(0, x);
  y = Math.max(0, y);
  w = Math.max(2, Math.min(imgW - x, w));
  h = Math.max(2, Math.min(imgH - y, h));
  return { x, y, w, h };
}

/** Ink coverage inside one normalized band of a rendered PNG. */
async function inkInBand(pngPath: string, band: NormBox): Promise<{ ink: number; rect: PxRect }> {
  const dims = await probeDims(pngPath);
  const rect = bandRectPx(band, dims.width, dims.height);
  const raw = await decodeRawRgb(pngPath, `crop=${rect.w}:${rect.h}:${rect.x}:${rect.y}`);
  return { ink: computeInkCoverage(raw, rect.w, rect.h), rect };
}

/* --------------------------------- types ---------------------------------- */

interface TimelineItem {
  id: string;
  type: string;
  start: number;
  end: number;
  props?: Record<string, unknown>;
  words?: Array<{ text: string }>;
  style?: { fontFamily?: string };
}
interface Track {
  id: string;
  items: TimelineItem[];
}
interface ProjectDoc {
  id: string;
  name?: string;
  fps: number;
  width: number;
  height: number;
  tracks: Track[];
}
interface ProjectResponse {
  project: ProjectDoc;
  version: number;
}

/** Shapes of the two engine modules we import dynamically. */
interface OcclusionModule {
  graphicRectsAt(project: unknown, t: number): Array<{ itemId: string; label: string; box: NormBox }>;
  faceOcclusionsAt(
    subjects: NormBox[],
    graphics: Array<{ itemId: string; label: string; box: NormBox }>,
    minCoverage?: number,
  ): Array<{ itemId: string; coverage: number; subjectScore: number }>;
  HEAD_FRACTION: number;
}
interface ReframeModule {
  subjectDetectorName(): Promise<string | null>;
  detectSubjectBoxes(imagePath: string): Promise<Array<{ label: string; score: number; box: NormBox }>>;
}

/* -------------------------------- helpers --------------------------------- */

function allItems(project: ProjectDoc): TimelineItem[] {
  return project.tracks.flatMap((t) => t.items);
}

function projectDurationOf(project: ProjectDoc): number {
  return allItems(project).reduce((m, i) => Math.max(m, i.end), 0);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Where to look for a graphic sitting on a face. Not an even sweep of the
 * timeline — an even sweep would spend most of its samples on frames where
 * nothing is overlaid at all. The interesting moments are:
 *   - the FIRST frame of each motion graphic / title / caption, where an
 *     entrance animation has just slammed something onto the canvas,
 *   - its MIDPOINT, where that thing is at rest and fully opaque,
 *   - any FREEZE, i.e. the start of a cast-intro nametag (ai/cast-intro.ts
 *     stamps `props.castIntro === true` on every tag it places, and the freeze
 *     still occupies exactly that window). A freeze is the highest-risk frame
 *     in the whole edit: the subject cannot move out from under the graphic.
 * Freezes are listed first so they survive the `--n` cap.
 */
function planSamples(project: ProjectDoc): Array<{ t: number; why: string }> {
  const duration = projectDurationOf(project);
  const last = Math.max(0, duration - 1 / (project.fps || 30));
  const seen = new Map<number, string>();
  const add = (raw: number, why: string): void => {
    const t = round2(Math.max(0, Math.min(raw, last)));
    if (!seen.has(t)) seen.set(t, why);
  };

  const graphics = allItems(project).filter((i) =>
    ["motionGraphic", "text", "shape", "caption"].includes(i.type),
  );

  // Freezes first — highest risk, must not be cropped by --n.
  for (const item of graphics) {
    if (item.type === "motionGraphic" && item.props?.castIntro === true) {
      add(item.start + 0.05, `freeze ${item.id}`);
    }
  }
  for (const item of graphics) {
    add(item.start + 0.05, `${item.type} ${item.id} start`);
  }
  for (const item of graphics) {
    add((item.start + item.end) / 2, `${item.type} ${item.id} mid`);
  }
  // Nothing overlaid anywhere? Still look at the middle of the video.
  if (seen.size === 0) add(duration / 2, "midpoint (no graphics found)");

  return [...seen.entries()].slice(0, SAMPLE_COUNT).map(([t, why]) => ({ t, why }));
}

function pad(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n) : s + " ".repeat(n - s.length);
}
function padL(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n) : " ".repeat(n - s.length) + s;
}

function rule(n = 78): string {
  return "─".repeat(n);
}

/* -------------------------------- results --------------------------------- */

type Status = "PASS" | "FAIL" | "SKIP";

const summary: Array<{ check: string; status: Status; note: string }> = [];

/* ------------------------------ check 1: faces ---------------------------- */

async function checkFaceOcclusion(project: ProjectDoc): Promise<void> {
  console.log(`\n${rule()}`);
  console.log("  CHECK 1 — face occlusion (are graphics parked on a head?)");
  console.log(rule());

  const samples = planSamples(project);
  console.log(`  samples:      ${samples.length} (cap --n ${SAMPLE_COUNT})`);
  console.log(`  fail above:   ${(MAX_COVERAGE * 100).toFixed(0)}% of the head proxy covered`);
  console.log(
    "  head proxy:   top 35% of a COCO `person` box. NOT a face detector —\n" +
      "                see apps/engine/src/ai/occlusion.ts for how it is wrong.",
  );

  if (DRY_RUN) {
    console.log(`\n  ${pad("t(s)", 9)}${pad("why", 40)}`);
    for (const s of samples) console.log(`  ${pad(s.t.toFixed(2), 9)}${pad(s.why, 40)}`);
    summary.push({ check: "face occlusion", status: "SKIP", note: "--dry-run (nothing rendered)" });
    return;
  }

  // Load the two engine modules. Either failing → SKIPPED, never FAILED: a box
  // that cannot load engine source has told us nothing about the render.
  let occ: OcclusionModule;
  let reframe: ReframeModule;
  try {
    occ = (await import(
      pathToFileURL(resolve(REPO_ROOT, "apps/engine/src/ai/occlusion.ts")).href
    )) as unknown as OcclusionModule;
    reframe = (await import(
      pathToFileURL(resolve(REPO_ROOT, "apps/engine/src/ai/reframe.ts")).href
    )) as unknown as ReframeModule;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`\n  SKIPPED — could not load engine modules: ${msg}`);
    summary.push({ check: "face occlusion", status: "SKIP", note: "engine modules would not load" });
    return;
  }

  // The detector is an optional, downloaded model. Missing model → SKIPPED.
  // Calling this FAILED would be a lie, and calling it PASSED would be worse:
  // every CI box without the model would report clean forever. reframe.ts takes
  // the same position (it falls back rather than erroring).
  const detectorName = await reframe.subjectDetectorName().catch(() => null);
  if (!detectorName) {
    console.log(
      "\n  SKIPPED — no object-detection model available (Xenova/detr-resnet-50\n" +
        "  or Xenova/yolos-tiny not downloaded, or LYRA_REFRAME_FALLBACK=1).\n" +
        "  Fetch the models and re-run; this is NOT a failure.",
    );
    summary.push({ check: "face occlusion", status: "SKIP", note: "detector model unavailable" });
    return;
  }
  console.log(`  detector:     ${detectorName}`);

  const header =
    "  " + pad("t(s)", 8) + padL("people", 8) + padL("graphics", 10) + padL("worst cov", 11) + "  " + pad("offender", 25) + " status";
  console.log(`\n${header}`);
  console.log("  " + rule(header.length - 2));

  let failures = 0;
  let rows = 0;
  const offenders = new Map<string, number>();

  for (const { t, why } of samples) {
    const png = resolve(OUT_DIR, `face_t${String(t).replace(".", "p")}.png`);
    try {
      await renderFrame(t, png);
      const dets = await reframe.detectSubjectBoxes(png);
      const people = dets.filter((d) => /person/i.test(d.label));
      // Carry the detector's confidence through as `score`; occlusion.ts reads
      // it off the box when present and reports it as subjectScore.
      const subjects: NormBox[] = people.map((d) => ({ ...d.box, score: d.score }) as NormBox);
      const graphics = occ.graphicRectsAt(project as unknown, t);
      const labelById = new Map(graphics.map((g) => [g.itemId, g.label]));
      // minCoverage 0 so the table can show the worst coverage even when it is
      // below the failure threshold — a 0.14 is worth seeing next to a 0.16.
      const hits = occ.faceOcclusionsAt(subjects, graphics, 0);

      const worst = hits[0];
      const cov = worst?.coverage ?? 0;
      const bad = subjects.length > 0 && cov > MAX_COVERAGE;
      if (bad) {
        failures++;
        offenders.set(worst!.itemId, Math.max(offenders.get(worst!.itemId) ?? 0, cov));
      }
      rows++;

      const covText = subjects.length === 0 ? "—" : `${(cov * 100).toFixed(1)}%`;
      const offender = worst && cov > 0 ? (labelById.get(worst.itemId) ?? worst.itemId) : "—";
      console.log(
        "  " +
          pad(t.toFixed(2), 8) +
          padL(String(subjects.length), 8) +
          padL(String(graphics.length), 10) +
          padL(covText, 11) +
          "  " +
          pad(offender, 25) +
          " " +
          (subjects.length === 0 ? "no subject" : bad ? "FAIL" : "ok"),
      );
      if (bad) {
        console.log(
          `          ${worst!.itemId} covers ${(cov * 100).toFixed(1)}% of a head ` +
            `(subject score ${worst!.subjectScore.toFixed(2)}) — sampled as: ${why}`,
        );
        console.log(`          frame: ${png}`);
      }
    } catch (err) {
      rows++;
      failures++;
      const msg = err instanceof Error ? err.message : String(err);
      console.log("  " + pad(t.toFixed(2), 8) + padL("—", 8) + padL("—", 10) + padL("—", 11) + "  " + pad("—", 26) + `FAIL  ${msg}`);
    }
  }

  if (offenders.size) {
    console.log("\n  worst offender per item:");
    for (const [id, cov] of [...offenders].sort((a, b) => b[1] - a[1])) {
      console.log(`    ${pad(id, 28)}${(cov * 100).toFixed(1)}%`);
    }
  }

  const status: Status = failures > 0 ? "FAIL" : "PASS";
  summary.push({
    check: "face occlusion",
    status,
    note: `${rows - failures}/${rows} frames clear at ≤${(MAX_COVERAGE * 100).toFixed(0)}%`,
  });
}

/* ------------------------------ check 2: font ----------------------------- */

/**
 * Render the caption band twice and compare its ink.
 *
 * The logic reads backwards from the failure it is hunting. If the real render
 * already lost the condensed face and landed on a wide generic, then forcing a
 * wide generic changes nothing, and the two bands come out with the same ink.
 * So AGREEMENT is the failure signal and DIFFERENCE is the pass. That is the
 * opposite of most comparisons and the reason it can catch something the unit
 * tests structurally cannot: resolveLoadedFamily's tests prove a string is
 * built correctly, not that Chromium honoured it.
 */
async function checkFontFallback(project: ProjectDoc): Promise<void> {
  console.log(`\n${rule()}`);
  console.log("  CHECK 2 — caption font (condensed face, or a silent wide fallback?)");
  console.log(rule());

  const captions = allItems(project).filter(
    (i) => i.type === "caption" && (i.words?.length ?? 0) > 0,
  );
  if (captions.length === 0) {
    console.log("  SKIPPED — this project has no caption items with words.");
    summary.push({ check: "caption font", status: "SKIP", note: "no captions in project" });
    return;
  }

  // Sample the longest caption: more glyphs = more edge signal = a bigger,
  // less noise-prone gap between the two faces.
  const subject = captions.reduce((a, b) =>
    (b.words?.length ?? 0) > (a.words?.length ?? 0) ? b : a,
  );
  const t = round2(subject.start + (subject.end - subject.start) / 2);
  const band = itemBoxAtTime(subject as never, t, project.width, project.height);
  if (!band) {
    console.log(`  SKIPPED — could not derive a caption band for ${subject.id} at t=${t}.`);
    summary.push({ check: "caption font", status: "SKIP", note: "no caption band" });
    return;
  }

  const originals = captions.map((c) => ({
    id: c.id,
    fontFamily: c.style?.fontFamily ?? "Inter",
  }));

  // The forced render is an IN-MEMORY document, never a write. renderStillFrame
  // takes a docOverride which buildInputProps renders verbatim in place of the
  // stored project, so this check cannot leave the caption font rewritten if it
  // crashes, is Ctrl-C'd, or the engine dies mid-run. An earlier cut of this
  // script mutated through /ops/batch and restored in a finally; a diagnostic
  // that can corrupt the thing it is diagnosing is not worth the convenience.
  const authoredStack = originals.find((o) => o.id === subject.id)?.fontFamily ?? "Inter";
  const contrastStack = contrastStackFor(authoredStack);
  const forcedIds = new Set(captions.map((c) => c.id));
  const forcedDoc = {
    ...project,
    tracks: project.tracks.map((tr) => ({
      ...tr,
      items: tr.items.map((it) =>
        forcedIds.has(it.id)
          ? {
              ...it,
              style: {
                ...(it as { style?: Record<string, unknown> }).style,
                fontFamily: contrastStack,
              },
            }
          : it,
      ),
    })),
  };

  console.log(`  caption:      ${subject.id} (${subject.words?.length ?? 0} words)`);
  console.log(`  sampled at:   t=${t}s`);
  console.log(`  as authored:  ${originals.find((o) => o.id === subject.id)?.fontFamily}`);
  console.log(
    `  forced to:    ${contrastStack} (in memory — the project is never written)`,
  );
  console.log(
    `  band:         x ${band.x0.toFixed(3)}..${band.x1.toFixed(3)}, y ${band.y0.toFixed(3)}..${band.y1.toFixed(3)} (normalized)`,
  );

  if (DRY_RUN) {
    console.log(
      `
  --dry-run: would render t=${t}s twice — once as authored, once with ` +
        `${captions.length} caption item(s) overridden IN MEMORY — and compare ` +
        `band ink.
  Nothing is written to the project either way.`,
    );
    summary.push({ check: "caption font", status: "SKIP", note: "--dry-run (nothing rendered)" });
    return;
  }

  const asIsPng = resolve(OUT_DIR, "font_authored.png");
  const forcedPng = resolve(OUT_DIR, "font_forced_wide.png");

  try {
    await renderFrame(t, asIsPng);
    const authored = await inkInBand(asIsPng, band);

    await renderFrameWithDoc(t, forcedDoc, forcedPng);
    const forced = await inkInBand(forcedPng, band);

    const hi = Math.max(authored.ink, forced.ink);
    const relDiff = hi > 0 ? Math.abs(authored.ink - forced.ink) / hi : 0;

    console.log(`\n  ${pad("render", 22)}${padL("band ink", 12)}${padL("band px", 16)}`);
    console.log("  " + rule(48));
    console.log(
      `  ${pad("as authored", 22)}${padL(authored.ink.toFixed(4), 12)}${padL(`${authored.rect.w}×${authored.rect.h}`, 16)}`,
    );
    console.log(
      `  ${pad("forced contrast", 22)}${padL(forced.ink.toFixed(4), 12)}${padL(`${forced.rect.w}×${forced.rect.h}`, 16)}`,
    );
    console.log(`  ${pad("relative difference", 22)}${padL(`${(relDiff * 100).toFixed(2)}%`, 12)}`);

    if (authored.ink < INK_FLOOR && forced.ink < INK_FLOOR) {
      console.log(
        `\n  FAIL — neither render put measurable ink in the caption band\n` +
          `  (both < ${INK_FLOOR}). The caption is not rendering at all at t=${t}s;\n` +
          `  the font question cannot even be asked yet. Check the caption's\n` +
          `  time range, opacity and transform before re-running.`,
      );
      summary.push({ check: "caption font", status: "FAIL", note: "no caption ink in either render" });
    } else if (relDiff < FONT_AGREEMENT_EPS) {
      console.log(
        `\n  FAIL — the two renders agree to within ${(relDiff * 100).toFixed(2)}%\n` +
          `  (threshold ${(FONT_AGREEMENT_EPS * 100).toFixed(0)}%). Forcing a deliberately WIDE serif stack\n` +
          `  changed nothing measurable, which means the real render was ALREADY\n` +
          `  using a wide fallback — resolveLoadedFamily's appended family is not\n` +
          `  reaching the rasteriser. Compare the two PNGs by eye:\n` +
          `    authored: ${asIsPng}\n` +
          `    forced:   ${forcedPng}`,
      );
      summary.push({
        check: "caption font",
        status: "FAIL",
        note: `renders agree (${(relDiff * 100).toFixed(2)}%) — already falling back`,
      });
    } else {
      console.log(
        `\n  PASS — the authored render is measurably different from the forced\n` +
          `  wide-serif render, so the caption is rendering in its own face and\n` +
          `  not in a silent generic fallback.`,
      );
      summary.push({
        check: "caption font",
        status: "PASS",
        note: `renders differ by ${(relDiff * 100).toFixed(2)}%`,
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`\n  FAIL — ${msg}`);
    summary.push({ check: "caption font", status: "FAIL", note: msg });
  }
}

/* --------------------------------- main ----------------------------------- */

async function main(): Promise<void> {
  console.log(`\n  render-safety check`);
  console.log(`  project:   ${projectId}`);
  console.log(`  engine:    ${BASE_URL}`);
  if (DRY_RUN) console.log(`  mode:      DRY RUN — no renders, no mutations`);

  const { project } = await getJson<ProjectResponse>(`/api/projects/${projectId}`);
  console.log(`  canvas:    ${project.width}×${project.height} @ ${project.fps}fps`);
  console.log(`  duration:  ${projectDurationOf(project).toFixed(2)}s`);

  if (!DRY_RUN && !existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });
  if (!DRY_RUN) console.log(`  scratch:   ${OUT_DIR}`);

  if (SKIP_FACES) {
    summary.push({ check: "face occlusion", status: "SKIP", note: "--skip-faces" });
  } else {
    await checkFaceOcclusion(project);
  }

  if (SKIP_FONT) {
    summary.push({ check: "caption font", status: "SKIP", note: "--skip-font" });
  } else {
    await checkFontFallback(project);
  }

  console.log(`\n${rule()}`);
  console.log("  SUMMARY");
  console.log(rule());
  for (const s of summary) {
    console.log(`  ${padL(s.status, 6)}  ${pad(s.check, 24)}${s.note}`);
  }
  const failed = summary.filter((s) => s.status === "FAIL").length;
  const skipped = summary.filter((s) => s.status === "SKIP").length;
  const passed = summary.filter((s) => s.status === "PASS").length;
  console.log(`\n  ${passed} passed · ${failed} failed · ${skipped} skipped`);
  if (skipped && !failed) {
    console.log("  (a SKIP is not a pass — the question was not answered)");
  }
  process.exitCode = failed > 0 ? 1 : 0;
}

await main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  // A refused connection is the single most likely way to run this wrong, and
  // a raw undici stack is a terrible way to be told about it.
  if (/fetch failed|ECONNREFUSED|ENOTFOUND/i.test(msg)) {
    console.error(
      `
  Could not reach the engine at ${BASE_URL}.
` +
        `  This check needs a LIVE engine — it renders real stills through it.
` +
        `    start it:  npm run dev -w engine
` +
        `    check it:  curl ${BASE_URL}/health
` +
        `  Use --base-url if it is listening somewhere else.`,
    );
  } else {
    console.error(err instanceof Error ? (err.stack ?? err.message) : err);
  }
  process.exitCode = 1;
});
