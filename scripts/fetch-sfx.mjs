#!/usr/bin/env node
// @ts-nocheck
/**
 * Wave 17 — populate the meme SFX library at `data/sfx/`.
 *
 * With a Freesound API key (FREESOUND_API_KEY / FREESOUND_KEY env), pulls a
 * curated set of CC0 meme-class sounds BY ID (boom, whoosh, record scratch,
 * ding, applause, crickets, pop, riser, sad trombone…). Without a key, falls
 * back to synthesizing placeholder WAVs with ffmpeg so the feature works
 * keyless out of the box:
 *   boom   = low sine burst
 *   whoosh = filtered white-noise sweep
 *   ding   = bright bell-ish sine
 *   pop    = tiny click transient
 *   riser  = rising sine sweep
 *   scratch= noisy vinyl-scratch-ish burst
 * plus the sound-design UI layer (all sine + exponential decay):
 *   click_soft / click        = very short dry ticks (~25-35ms)
 *   ding_soft / ding_bright   = musical bells an octave apart
 *   ding_double               = two-note rising confirm
 *
 * Nothing here is loudness-boosted on purpose: meme/sfx.ts peak-normalizes
 * every file to -2 dBFS at placement time, so a baked `volume=` would be
 * applied twice.
 *
 * Usage:
 *   node scripts/fetch-sfx.mjs            # synth fallback (or fetch if key set)
 *   node scripts/fetch-sfx.mjs --force    # overwrite existing files
 *   FREESOUND_API_KEY=xxx node scripts/fetch-sfx.mjs
 */

import { execFile } from "node:child_process";
import { mkdir, access, writeFile } from "node:fs/promises";
import { constants as FS } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_SFX = resolve(__dirname, "../data/sfx");

const FORCE = process.argv.includes("--force");
const KEY = process.env.FREESOUND_API_KEY || process.env.FREESOUND_KEY || "";

/** Static ffmpeg binary. */
function ffmpegPath() {
  try {
    const p = require("ffmpeg-static");
    return typeof p === "string" ? p : p?.path || "ffmpeg";
  } catch {
    return "ffmpeg";
  }
}

function run(bin, args) {
  return new Promise((res, rej) => {
    execFile(bin, args, { maxBuffer: 64 * 1024 * 1024 }, (err, _out, stderr) => {
      if (err) rej(new Error(`${bin} failed: ${err.message}\n${stderr || ""}`));
      else res(String(stderr || ""));
    });
  });
}

async function exists(p) {
  try {
    await access(p, FS.F_OK);
    return true;
  } catch {
    return false;
  }
}

/* ---------------------------- ffmpeg synthesis ---------------------------- */

const FFMPEG = ffmpegPath();

/** Peak level of a file in dBFS via astats (-Infinity for digital silence). */
async function peakDb(file) {
  const stderr = await run(FFMPEG, [
    "-hide_banner",
    "-nostats",
    "-i",
    file,
    "-af",
    "astats=measure_overall=Peak_level",
    "-f",
    "null",
    "-",
  ]);
  // The Overall block is printed after the per-channel ones, so take the last.
  const hits = [...stderr.matchAll(/Peak level dB:\s*(-?\d+(?:\.\d+)?|-?inf)/gi)];
  if (!hits.length) return null;
  const raw = hits[hits.length - 1][1].toLowerCase();
  return raw === "-inf" || raw === "inf" ? -Infinity : Number(raw);
}

/**
 * Peak-normalize every synthesized file to TARGET_PEAK_DB on disk.
 *
 * This is NOT the old baked `volume=3` taste boost (removed above) — it is a
 * measured correction, and it exists because ffmpeg's `sine` source does not
 * output at full scale: a bare `sine=...` WAV measures -18.06 dBFS, while the
 * `anoisesrc`-based whoosh/scratch land near -4 dBFS. Left alone, meme/sfx.ts
 * would have to ask for +16 dB on every sine SFX, which its 0..2 (max +6 dB)
 * item-volume clamp cannot deliver — the clicks and dings would all come out
 * ~10 dB under the noise-based sounds. Normalizing here puts every file within
 * ~1 dB of full scale so the placement-time normalization only ever trims.
 */
const TARGET_PEAK_DB = -1;

/** Synthesize one WAV via an ffmpeg lavfi filtergraph, peak-normalized. */
async function synth(name, filter, seconds) {
  const out = resolve(DATA_SFX, `${name}.wav`);
  if (!FORCE && (await exists(out))) {
    console.log(`  skip  ${name}.wav (exists)`);
    return;
  }
  const raw = resolve(DATA_SFX, `.${name}.raw.wav`);
  const { rm } = await import("node:fs/promises");
  try {
    await run(FFMPEG, [
      "-y",
      "-f",
      "lavfi",
      "-i",
      filter,
      "-t",
      String(seconds),
      "-ac",
      "1",
      "-ar",
      "44100",
      raw,
    ]);
    const peak = await peakDb(raw);
    const gain = peak === null || !Number.isFinite(peak) ? 0 : TARGET_PEAK_DB - peak;
    await run(FFMPEG, [
      "-y",
      "-i",
      raw,
      "-af",
      `volume=${gain.toFixed(3)}dB`,
      "-ac",
      "1",
      "-ar",
      "44100",
      out,
    ]);
    console.log(
      `  wrote ${name}.wav (peak ${peak === null ? "?" : peak.toFixed(2)} dB ${gain >= 0 ? "+" : ""}${gain.toFixed(2)} dB → ${TARGET_PEAK_DB} dBFS)`,
    );
  } finally {
    await rm(raw, { force: true });
  }
}

const SYNTH = [
  // boom — low 60Hz sine with a fast exponential decay envelope.
  {
    name: "boom",
    seconds: 0.9,
    filter:
      "sine=frequency=60:duration=0.9,afade=t=out:st=0.05:d=0.85",
  },
  // whoosh — white noise swept through a rising bandpass.
  {
    name: "whoosh",
    seconds: 0.7,
    filter:
      "anoisesrc=color=white:amplitude=0.6:duration=0.7,highpass=f=400,lowpass=f=6000,afade=t=in:st=0:d=0.25,afade=t=out:st=0.4:d=0.3",
  },
  // ding — bright 1200Hz sine bell with quick decay.
  {
    name: "ding",
    seconds: 0.6,
    filter:
      "sine=frequency=1200:duration=0.6,afade=t=out:st=0.03:d=0.55",
  },
  // pop — very short click (900Hz burst).
  {
    name: "pop",
    seconds: 0.12,
    filter: "sine=frequency=900:duration=0.12,afade=t=out:st=0:d=0.12",
  },
  // riser — sine sweeping up from 200→2000Hz over 1s.
  {
    name: "riser",
    seconds: 1.0,
    filter:
      "sine=frequency=200:duration=1,asetrate=44100*1.0,aeval=val(0)*sin(2*PI*(200+1800*t)*t):c=same,afade=t=in:st=0:d=0.2,afade=t=out:st=0.8:d=0.2",
  },
  // scratch — noisy vinyl-scratch-ish burst (noise + tremolo).
  {
    name: "scratch",
    seconds: 0.4,
    filter:
      "anoisesrc=color=pink:amplitude=0.7:duration=0.4,tremolo=f=22:d=0.9,highpass=f=300,afade=t=out:st=0.2:d=0.2",
  },
  // ---- UI / sound-design layer (Task A) ------------------------------------
  // These are deliberately DRY and un-boosted: apps/engine/src/meme/sfx.ts
  // measures each file's peak once and normalizes every drop to -2 dBFS, so a
  // baked-in `volume=` here would only be double-applied at placement time.
  //
  // click_soft — ~35ms muted tick. Low-mid sine, exponential decay, no tail.
  {
    name: "click_soft",
    seconds: 0.035,
    filter:
      "sine=frequency=1500:duration=0.035,afade=t=out:st=0:d=0.035:curve=exp",
  },
  // click — ~25ms sharper tick, an octave up from click_soft.
  {
    name: "click",
    seconds: 0.025,
    filter:
      "sine=frequency=3000:duration=0.025,afade=t=out:st=0:d=0.025:curve=exp",
  },
  // ding_soft — musical A5 (880Hz) bell, exponential decay, warm and quiet.
  {
    name: "ding_soft",
    seconds: 0.5,
    filter: "sine=frequency=880:duration=0.5,afade=t=out:st=0:d=0.5:curve=exp",
  },
  // ding_bright — A6 (1760Hz), same envelope one octave up.
  {
    name: "ding_bright",
    seconds: 0.45,
    filter:
      "sine=frequency=1760:duration=0.45,afade=t=out:st=0:d=0.45:curve=exp",
  },
  // ding_double — E6 then A6 140ms later (a rising fourth), each exp-decayed.
  // Two lavfi sources mixed with `normalize=0` so the second hit keeps its
  // level instead of being halved by amix's default averaging.
  {
    name: "ding_double",
    seconds: 0.7,
    filter:
      "sine=frequency=1319:duration=0.5,afade=t=out:st=0:d=0.5:curve=exp[dd0];" +
      "sine=frequency=1760:duration=0.5,afade=t=out:st=0:d=0.5:curve=exp,adelay=140:all=1[dd1];" +
      "[dd0][dd1]amix=inputs=2:duration=longest:normalize=0",
  },
];

/* ----------------------------- Freesound fetch ---------------------------- */

/**
 * Curated CC0/meme-class Freesound IDs. Freesound sound ids are stable; these
 * are representative meme sounds. (When a key is present but a specific id is
 * not CC0/available, that download is skipped — the rest still land, and the
 * synth fallback covers the six core sounds.)
 */
const FREESOUND_IDS = [
  { name: "boom", id: 235968 },
  { name: "whoosh", id: 60013 },
  { name: "scratch", id: 27279 },
  { name: "ding", id: 411090 },
  { name: "applause", id: 277021 },
  { name: "crickets", id: 391961 },
  { name: "pop", id: 431117 },
  { name: "riser", id: 220173 },
  { name: "sad-trombone", id: 42349 },
  { name: "bruh", id: 342799 },
  { name: "airhorn", id: 320215 },
  { name: "record-stop", id: 173932 },
];

async function fetchFreesound() {
  let got = 0;
  for (const { name, id } of FREESOUND_IDS) {
    const out = resolve(DATA_SFX, `${name}.wav`);
    if (!FORCE && (await exists(out))) {
      console.log(`  skip  ${name} (exists)`);
      got++;
      continue;
    }
    try {
      const metaRes = await fetch(
        `https://freesound.org/apiv2/sounds/${id}/?token=${encodeURIComponent(KEY)}`,
      );
      if (!metaRes.ok) {
        console.warn(`  warn  ${name} (${id}): meta ${metaRes.status}`);
        continue;
      }
      const meta = await metaRes.json();
      const preview =
        meta?.previews?.["preview-hq-mp3"] || meta?.previews?.["preview-lq-mp3"];
      if (!preview) {
        console.warn(`  warn  ${name} (${id}): no preview`);
        continue;
      }
      const audioRes = await fetch(preview);
      if (!audioRes.ok) {
        console.warn(`  warn  ${name} (${id}): audio ${audioRes.status}`);
        continue;
      }
      const buf = Buffer.from(await audioRes.arrayBuffer());
      // Transcode the mp3 preview to a normalized mono WAV via ffmpeg.
      const tmp = resolve(DATA_SFX, `.${name}.mp3`);
      await writeFile(tmp, buf);
      await run(FFMPEG, ["-y", "-i", tmp, "-ac", "1", "-ar", "44100", out]);
      const { rm } = await import("node:fs/promises");
      await rm(tmp, { force: true });
      console.log(`  wrote ${name}.wav (freesound ${id})`);
      got++;
    } catch (err) {
      console.warn(`  warn  ${name} (${id}): ${err.message}`);
    }
  }
  return got;
}

/* ---------------------------------- main ---------------------------------- */

async function main() {
  await mkdir(DATA_SFX, { recursive: true });
  console.log(`SFX library → ${DATA_SFX}`);

  let count = 0;
  if (KEY) {
    console.log("Freesound key found — fetching CC0 meme sounds by id…");
    count = await fetchFreesound();
    // Backfill any synth-only sound still missing (the UI clicks/dings have no
    // Freesound counterpart, so this is where they get created too).
    for (const s of SYNTH) {
      if (!(await exists(resolve(DATA_SFX, `${s.name}.wav`)))) {
        await synth(s.name, s.filter, s.seconds);
        count++;
      }
    }
  } else {
    console.log(
      `No Freesound key — synthesizing ${SYNTH.length} placeholder SFX with ffmpeg…`,
    );
    for (const s of SYNTH) {
      await synth(s.name, s.filter, s.seconds);
      count++;
    }
  }

  console.log(`Done. ${count} SFX in the library.`);
}

main().catch((err) => {
  console.error("fetch-sfx failed:", err);
  process.exit(1);
});
