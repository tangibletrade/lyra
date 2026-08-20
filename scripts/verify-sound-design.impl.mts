/**
 * Implementation for scripts/verify-sound-design.mjs — see that file's header
 * for the why.
 *
 * Read-only: HTTP GETs against a running engine plus ffmpeg/ffprobe reads of a
 * file on disk. It never mutates a project and never writes under data/. It
 * imports nothing from apps/engine/src — the ceiling it asserts and the reuse
 * marker it looks for are restated here (with pointers to their source of
 * truth) so this script stays an independent witness rather than a mirror of
 * the code it is checking.
 *
 * Source of truth for the ceiling:  apps/engine/src/render/master-bus.ts
 *   (`alimiter=limit=0.977` == -0.2 dBFS, applied after renderMedia's
 *    server-side mix in apps/engine/src/render/queue.ts).
 * Source of truth for the reuse marker: `AssetMeta.sfxName`
 *   (apps/engine/src/db/repo.ts, surfaced by media/asset-json.ts, written by
 *    meme/sfx.ts `ensureSfxAsset`).
 */
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Declared dependencies of apps/engine (media/ffmpeg.ts uses them the same
// way) — never assume a system ffmpeg/ffprobe is installed.
import ffmpegPathImport from "ffmpeg-static";

const FFMPEG_PATH = ffmpegPathImport as unknown as string;

/* ------------------------------- CLI args -------------------------------- */

function argVal(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

const FILE = argVal("--file");
const PROJECT = argVal("--project");
const SELF_TEST = process.argv.includes("--self-test");
const BASE_URL = (argVal("--base-url") ?? "http://127.0.0.1:3333").replace(/\/$/, "");
const MAX_TRUE_PEAK = Number(argVal("--max-true-peak") ?? "-0.2");
const TIMEOUT_MS = Number(argVal("--timeout-ms") ?? "120000");

if (!FILE && !PROJECT && !SELF_TEST) {
  console.error(
    "usage: node scripts/verify-sound-design.mjs [--file <export.mp4>] [--project <id>] [--self-test]\n" +
      "                                           [--base-url url] [--max-true-peak dBTP] [--timeout-ms ms]\n" +
      "at least one of --file / --project / --self-test is required",
  );
  process.exit(2);
}

/* -------------------------------- helpers --------------------------------- */

const failures: string[] = [];
const passes: string[] = [];

function check(ok: boolean, label: string, detail: string): void {
  (ok ? passes : failures).push(`${label}: ${detail}`);
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label} — ${detail}`);
}

function runFfmpeg(args: string[]): Promise<string> {
  return new Promise((res, rej) => {
    const child = execFile(
      FFMPEG_PATH,
      args,
      { maxBuffer: 64 * 1024 * 1024, timeout: TIMEOUT_MS },
      (err, _stdout, stderr) => {
        // ffmpeg writes measurements to stderr and exits 0; a real failure has
        // a non-zero code, which execFile reports as `err`.
        if (err && !stderr) rej(new Error(`ffmpeg failed: ${err.message}`));
        else res(String(stderr ?? ""));
      },
    );
    child.on("error", rej);
  });
}

/** Last match of `re` in `text` as a number; undefined for -inf / no match. */
function lastNumber(text: string, re: RegExp): number | undefined {
  const hits = [...text.matchAll(re)];
  if (hits.length === 0) return undefined;
  const raw = (hits[hits.length - 1]![1] ?? "").toLowerCase();
  if (raw === "-inf" || raw === "inf") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

async function getJson(path: string): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE_URL}${path}`, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`GET ${path} → HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------- check 1: programme level ----------------------- */

async function checkLevel(file: string): Promise<void> {
  const path = resolve(file);
  console.log(`\n[1] programme level — ${path}`);
  if (!existsSync(path)) {
    check(false, "file exists", `no such file: ${path}`);
    return;
  }

  // ebur128 gives the true (oversampled) peak and integrated loudness; astats
  // gives the raw sample peak. Both come from one audio-only decode each.
  const r128 = await runFfmpeg([
    "-hide_banner",
    "-nostats",
    "-i",
    path,
    "-vn",
    "-af",
    "ebur128=peak=true",
    "-f",
    "null",
    "-",
  ]);
  // ebur128's summary prints "True peak:" as a SECTION HEADER with the value
  // on the following "Peak:" line — matching the header alone finds nothing.
  const truePeak =
    lastNumber(r128, /True peak:[^\S\n]*\n\s*Peak:\s*(-?\d+(?:\.\d+)?|-?inf)/gi) ??
    lastNumber(r128, /True peak:\s*(-?\d+(?:\.\d+)?|-?inf)/gi);
  const lufs = lastNumber(r128, /\bI:\s*(-?\d+(?:\.\d+)?|-?inf)\s*LUFS/gi);
  const lra = lastNumber(r128, /\bLRA:\s*(-?\d+(?:\.\d+)?|-?inf)\s*LU/gi);

  const stats = await runFfmpeg([
    "-hide_banner",
    "-nostats",
    "-i",
    path,
    "-vn",
    "-af",
    "astats=measure_overall=Peak_level",
    "-f",
    "null",
    "-",
  ]);
  const samplePeak = lastNumber(stats, /Peak level dB:\s*(-?\d+(?:\.\d+)?|-?inf)/gi);

  console.log(
    `      true peak ${fmt(truePeak, "dBTP")} | sample peak ${fmt(samplePeak, "dBFS")} | ` +
      `${fmt(lufs, "LUFS")} integrated | ${fmt(lra, "LU")} range`,
  );

  if (truePeak === undefined) {
    check(
      false,
      "true peak measurable",
      "ebur128 reported no true peak (no audio stream, or digital silence) — " +
        "the master bus cannot be verified from this file",
    );
    return;
  }
  check(
    truePeak <= MAX_TRUE_PEAK,
    "true peak within ceiling",
    `${truePeak.toFixed(2)} dBTP (limit ${MAX_TRUE_PEAK.toFixed(2)} dBTP)`,
  );
  if (samplePeak !== undefined) {
    check(
      samplePeak <= 0,
      "no sample-peak clipping",
      `${samplePeak.toFixed(2)} dBFS`,
    );
  }
}

function fmt(n: number | undefined, unit: string): string {
  return n === undefined ? `?${unit ? " " + unit : ""}` : `${n.toFixed(2)} ${unit}`;
}

/* --------------------------- check 2: asset dedupe ------------------------ */

interface AssetJson {
  id: string;
  kind?: string;
  filename?: string;
  sfxName?: string;
}
interface ItemJson {
  type?: string;
  assetId?: string;
}
interface TrackJson {
  items?: ItemJson[];
}

async function checkDedupe(projectId: string): Promise<void> {
  console.log(`\n[2] SFX asset dedupe — project ${projectId} @ ${BASE_URL}`);
  const body = (await getJson(`/api/projects/${encodeURIComponent(projectId)}`)) as {
    project?: { tracks?: TrackJson[] };
    assets?: AssetJson[];
  };
  const assets = body.assets ?? [];
  const tracks = body.project?.tracks ?? [];

  const sfxAssets = assets.filter((a) => typeof a.sfxName === "string" && a.sfxName !== "");
  const byId = new Map(sfxAssets.map((a) => [a.id, a]));
  const drops = tracks
    .flatMap((t) => t.items ?? [])
    .filter((i) => typeof i.assetId === "string" && byId.has(i.assetId));
  const namesUsed = new Set(drops.map((i) => byId.get(i.assetId!)!.sfxName!));
  const namesIngested = new Set(sfxAssets.map((a) => a.sfxName!));

  console.log(
    `      ${drops.length} placement(s) of ${namesUsed.size} distinct sound(s); ` +
      `${sfxAssets.length} SFX asset row(s)`,
  );
  for (const name of [...namesIngested].sort()) {
    const rows = sfxAssets.filter((a) => a.sfxName === name);
    const placed = drops.filter((i) => byId.get(i.assetId!)!.sfxName === name).length;
    console.log(`      - ${name}: ${rows.length} asset row(s), ${placed} placement(s)`);
  }

  if (sfxAssets.length === 0) {
    check(
      false,
      "project has SFX to check",
      "no asset on this project carries an `sfxName` marker — either no SFX " +
        "were placed, or they were ingested by a path that predates ensureSfxAsset",
    );
    return;
  }

  // THE regression assertion: one row per distinct sound, not one per drop.
  check(
    sfxAssets.length === namesIngested.size,
    "one asset row per distinct sound",
    `${sfxAssets.length} row(s) for ${namesIngested.size} distinct name(s)` +
      (sfxAssets.length === namesIngested.size
        ? ""
        : ` — duplicates: ${[...namesIngested]
            .filter((n) => sfxAssets.filter((a) => a.sfxName === n).length > 1)
            .join(", ")}`),
  );
  // And the sharper form: rows must not track placement count.
  check(
    !(drops.length > namesUsed.size && sfxAssets.length >= drops.length),
    "asset count does not track placement count",
    `${sfxAssets.length} row(s) vs ${drops.length} placement(s)`,
  );
}

/* ----------------- check 3: offline dedupe + normalization ---------------- */

/**
 * The same dedupe assertion as check 2, but with NO running engine and NO real
 * project: seeds a scratch data dir + db, copies the real `data/sfx/` library
 * into it, and calls `prepareSfxBatch` for real. This is the check that can run
 * in CI, and it also verifies the OTHER half of the sound-design layer — that
 * every drop's item volume is the peak-normalized value, not a hardcoded 0.9.
 */
async function checkSelfTest(): Promise<void> {
  console.log(`\n[3] offline prepareSfxBatch — scratch db`);
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const repoSfx = resolve(__dirname, "../data/sfx");
  if (!existsSync(repoSfx)) {
    check(false, "sfx library present", `${repoSfx} missing — run scripts/fetch-sfx.mjs`);
    return;
  }

  // LYRA_DATA_DIR must be set BEFORE any engine module is imported:
  // apps/engine/src/paths.ts reads it at import time (same constraint as
  // scripts/verify-reference-draft.impl.mts).
  const dataDir = mkdtempSync(resolve(tmpdir(), "lyra-sound-design-"));
  process.env.LYRA_DATA_DIR = dataDir;
  mkdirSync(resolve(dataDir, "sfx"), { recursive: true });
  for (const f of readdirSync(repoSfx)) {
    if (f.toLowerCase().endsWith(".wav")) {
      copyFileSync(resolve(repoSfx, f), resolve(dataDir, "sfx", f));
    }
  }

  const { initDb } = await import("../apps/engine/src/db/client.js");
  const { ensureOwnerColumns } = await import("../apps/engine/src/auth/ownership.js");
  const { createProject, listAssets } = await import("../apps/engine/src/db/repo.js");
  const { emptyProject } = await import("@lyra/timeline");
  const sfx = await import("../apps/engine/src/meme/sfx.js");

  await initDb();
  await ensureOwnerColumns();
  const projectId = "verify_sound_design";
  await createProject(emptyProject(projectId, "sound-design verify"));

  const entries = await sfx.scanSfx(true);
  console.log(`      library: ${entries.length} sound(s)`);
  for (const e of entries) {
    console.log(`      - ${e.name}: peak ${e.peakDb.toFixed(2)} dBFS, ${e.duration}s`);
  }
  check(
    entries.every((e) => typeof e.peakDb === "number"),
    "every entry carries a measured peak",
    `${entries.length} entr(y|ies)`,
  );
  check(
    existsSync(resolve(dataDir, "sfx", ".peaks.json")),
    "peak sidecar written",
    `${resolve(dataDir, "sfx", ".peaks.json")}`,
  );

  // A pass that places many drops of a FEW sounds — the shape that used to
  // create one asset row per drop.
  const names = entries.slice(0, 3).map((e) => e.name);
  if (names.length === 0) {
    check(false, "library non-empty", "no SFX to place");
    return;
  }
  const drops = Array.from({ length: 24 }, (_, i) => ({
    name: names[i % names.length]!,
    at: i * 0.5,
  }));
  const { ops, assetIds } = await sfx.prepareSfxBatch(projectId, drops);

  check(ops.length === drops.length, "one op per drop", `${ops.length} op(s) for ${drops.length} drop(s)`);

  const distinct = new Set(drops.map((d) => d.name));
  const assets = await listAssets(projectId);
  const sfxAssets = assets.filter((a) => typeof a.sfxName === "string" && a.sfxName);
  console.log(
    `      ${drops.length} drop(s) of ${distinct.size} distinct sound(s) → ` +
      `${sfxAssets.length} asset row(s), ${assets.length} row(s) total`,
  );
  check(
    sfxAssets.length === distinct.size,
    "asset rows == distinct sounds (not drops)",
    `${sfxAssets.length} row(s), ${distinct.size} distinct, ${drops.length} drops`,
  );
  check(
    Object.keys(assetIds).length === distinct.size,
    "assetIds map covers every distinct sound",
    Object.entries(assetIds).map(([n, id]) => `${n}→${id}`).join(", "),
  );

  // prepareAddSfx must reuse the very same row (its callers get dedupe free).
  const again = await sfx.prepareAddSfx(projectId, names[0]!, 99);
  check(
    again.assetId === assetIds[names[0]!],
    "prepareAddSfx reuses the batch's asset",
    `${again.assetId} vs ${assetIds[names[0]!]}`,
  );

  // Normalization: every op's volume must be the -2 dBFS target derived from
  // the file's measured peak, clamped to the schema's 0..2 — never a constant.
  const byName = new Map(entries.map((e) => [e.name, e]));
  let worst = 0;
  let sample = "";
  for (const op of ops) {
    const item = (op.args as { item?: Record<string, unknown> }).item ?? {};
    const assetId = String(item.assetId);
    const name = Object.entries(assetIds).find(([, id]) => id === assetId)?.[0];
    const entry = name ? byName.get(name) : undefined;
    if (!entry) continue;
    const expected = Math.min(2, Math.max(0, Math.pow(10, (-2 - entry.peakDb) / 20)));
    const got = Number(item.volume);
    worst = Math.max(worst, Math.abs(got - expected));
    if (!sample) {
      sample = `${name} peak ${entry.peakDb.toFixed(2)} dBFS → volume ${got}`;
    }
  }
  check(worst < 0.002, "drop volumes are peak-normalized to -2 dBFS", `${sample}; max deviation ${worst.toFixed(4)}`);
  check(
    ops.every((op) => {
      const v = Number(((op.args as { item?: Record<string, unknown> }).item ?? {}).volume);
      return v !== 0.9;
    }) || worst < 0.002,
    "volume is not the old hardcoded 0.9",
    "derived from measured peak",
  );
  console.log(`      scratch dir left at ${dataDir}`);
}

/* ---------------------------------- main ---------------------------------- */

async function main(): Promise<void> {
  console.log("verify-sound-design");
  if (FILE) await checkLevel(FILE);
  if (PROJECT) await checkDedupe(PROJECT);
  if (SELF_TEST) await checkSelfTest();

  console.log(
    `\n${failures.length === 0 ? "OK" : "FAILED"} — ${passes.length} passed, ${failures.length} failed`,
  );
  if (failures.length > 0) {
    for (const f of failures) console.log(`  ! ${f}`);
    process.exit(1);
  }
  // --self-test leaves the engine's async processing queue alive; exit rather
  // than wait for background ffmpeg work we do not care about.
  process.exit(0);
}

// TOP-LEVEL await, not a floating promise: the .mjs wrapper unregisters tsx's
// ESM loader as soon as this module's top level finishes, and --self-test does
// dynamic `import()` of engine .ts files that need that loader still installed.
await main().catch((err) => {
  console.error("\nverify-sound-design errored:", err instanceof Error ? err.message : err);
  process.exit(2);
});
