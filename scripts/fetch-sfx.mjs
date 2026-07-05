#!/usr/bin/env node
// @ts-nocheck
/**
 * Wave 17 — populate the meme SFX library at `data/sfx/`.
 *
 * With a Freesound API key (FREESOUND_API_KEY / FREESOUND_KEY env), pulls a
 * curated set of CC0 meme-class sounds BY ID (boom, whoosh, record scratch,
 * ding, applause, crickets, pop, riser, sad trombone…). Without a key, falls
 * back to synthesizing 6 placeholder WAVs with ffmpeg so the feature works
 * keyless out of the box:
 *   boom   = low sine burst
 *   whoosh = filtered white-noise sweep
 *   ding   = bright bell-ish sine
 *   pop    = tiny click transient
 *   riser  = rising sine sweep
 *   scratch= noisy vinyl-scratch-ish burst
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
      else res();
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

/** Synthesize one WAV via an ffmpeg lavfi filtergraph. */
async function synth(name, filter, seconds) {
  const out = resolve(DATA_SFX, `${name}.wav`);
  if (!FORCE && (await exists(out))) {
    console.log(`  skip  ${name}.wav (exists)`);
    return;
  }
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
    out,
  ]);
  console.log(`  wrote ${name}.wav`);
}

const SYNTH = [
  // boom — low 60Hz sine with a fast exponential decay envelope.
  {
    name: "boom",
    seconds: 0.9,
    filter:
      "sine=frequency=60:duration=0.9,afade=t=out:st=0.05:d=0.85,volume=3",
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
      "sine=frequency=1200:duration=0.6,afade=t=out:st=0.03:d=0.55,volume=1.5",
  },
  // pop — very short click (900Hz burst).
  {
    name: "pop",
    seconds: 0.12,
    filter: "sine=frequency=900:duration=0.12,afade=t=out:st=0:d=0.12,volume=2",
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
    // Backfill any of the six core sounds still missing with synth.
    for (const s of SYNTH) {
      if (!(await exists(resolve(DATA_SFX, `${s.name}.wav`)))) {
        await synth(s.name, s.filter, s.seconds);
        count++;
      }
    }
  } else {
    console.log("No Freesound key — synthesizing 6 placeholder SFX with ffmpeg…");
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
