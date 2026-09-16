#!/usr/bin/env node
// Verify a finished render.
//
//   node scripts/verify-render.mjs <file> [--frames=N] [--hdr]
//
// Exists because a container can happily describe a file that is broken. A
// master that froze at 1:45 reported a healthy `format=duration` while its
// video stream ran 104s against 143.8s of audio; a later one carried 2s more
// audio than picture. Both looked fine until the streams were compared and the
// frames were actually COUNTED rather than read from metadata.
//
// Exits non-zero if any check fails, so it can gate a delivery.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const FP = (() => {
  try {
    return require("ffprobe-static").path;
  } catch {
    return "ffprobe"; // fall back to whatever is on PATH
  }
})();

const argv = process.argv.slice(2);
const file = argv.find((a) => !a.startsWith("--"));
const wantFrames = Number(argv.find((a) => a.startsWith("--frames="))?.split("=")[1] ?? 0);
const wantHdr = argv.includes("--hdr");

if (!file || !existsSync(file)) {
  console.error("usage: verify-render.mjs <file> [--frames=N] [--hdr]");
  process.exit(2);
}

const probe = (args) => execFileSync(FP, ["-v", "error", ...args], { encoding: "utf8" }).trim();
const asMap = (text) =>
  Object.fromEntries(
    text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const i = line.indexOf("=");
        return [line.slice(0, i), line.slice(i + 1)];
      }),
  );

// -count_frames is the point of this script: decode and count, do not trust
// the container's own duration.
const video = asMap(
  probe([
    "-select_streams", "v:0", "-count_frames",
    "-show_entries",
    "stream=width,height,r_frame_rate,pix_fmt,color_transfer,color_primaries,color_space,nb_read_frames,duration",
    "-of", "default=nw=1", file,
  ]),
);

let audio = {};
try {
  audio = asMap(
    probe([
      "-select_streams", "a:0",
      "-show_entries", "stream=codec_name,sample_rate,channels,duration",
      "-of", "default=nw=1", file,
    ]),
  );
} catch {
  /* a file with no audio track is legitimate; the checks below account for it */
}

const checks = [];
const check = (name, pass, got) => checks.push({ name, pass, got });

check("has a video stream", Boolean(video.width), `${video.width}x${video.height}`);
check("frames are countable", Number(video.nb_read_frames) > 0, video.nb_read_frames ?? "?");

if (wantFrames) {
  check(`frames = ${wantFrames}`, Number(video.nb_read_frames) === wantFrames, video.nb_read_frames ?? "?");
}

if (video.duration && audio.duration) {
  const drift = Math.abs(Number(video.duration) - Number(audio.duration));
  check(
    "video/audio same length",
    drift < 0.1,
    `v ${Number(video.duration).toFixed(2)}s  a ${Number(audio.duration).toFixed(2)}s  (diff ${drift.toFixed(3)}s)`,
  );
} else if (audio.codec_name) {
  check("audio stream readable", false, "stream durations missing");
}

if (wantHdr) {
  check("10-bit", /p010|yuv420p10|yuv444p10/.test(video.pix_fmt ?? ""), video.pix_fmt ?? "?");
  check("HLG or PQ transfer", /arib-std-b67|smpte2084/.test(video.color_transfer ?? ""), video.color_transfer ?? "?");
  check("BT.2020 primaries", video.color_primaries === "bt2020", video.color_primaries ?? "?");
  check("BT.2020 matrix", /bt2020/.test(video.color_space ?? ""), video.color_space ?? "?");
}

let ok = true;
for (const c of checks) {
  ok = ok && c.pass;
  console.log(`${c.pass ? "PASS" : "FAIL"}  ${c.name.padEnd(26)} ${c.got}`);
}
console.log(ok ? "\nALL CHECKS PASSED" : "\nSOME CHECKS FAILED");
process.exit(ok ? 0 : 1);
