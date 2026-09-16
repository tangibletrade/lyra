import { probe, runFfmpeg } from "../media/ffmpeg.js";
import { measureLoudness } from "./master-bus.js";
import { parseSilences, type TimeRange } from "../ai/speech-regions.js";

/**
 * Post-render inspection: after the master bus limiter runs, actually look at
 * the finished MP4 instead of trusting that renderMedia + the limiter did the
 * right thing. Three cheap ffmpeg passes (loudness, blackdetect, silencedetect)
 * plus an ffprobe, run in parallel and bounded by a timeout, turn into a
 * compact report + a short list of findings.
 *
 * Never fails an export and never meaningfully slows one down: every pass
 * swallows its own errors, and the whole inspection races a timeout — on
 * timeout or any error, whatever was measured so far is returned with an
 * extra INSPECT_INCOMPLETE finding.
 */

export interface RenderFinding {
  code: string;
  severity: "warn" | "error";
  message: string;
}

export interface RenderReport {
  durationSeconds?: number;
  width?: number;
  height?: number;
  lufs?: number;
  truePeakDb?: number;
  blackSpans: Array<{ start: number; end: number }>;
  silentSpans: Array<{ start: number; end: number }>;
  findings: RenderFinding[];
  inspectedMs: number;
}

export interface InspectExpectations {
  durationSeconds?: number;
  width?: number;
  height?: number;
  expectAudio?: boolean;
  /**
   * The output carries an alpha channel (the HDR path's overlay pass).
   *
   * Transparency reads as black to a detector that ignores alpha, so an overlay
   * is reported as mostly-black video — 80.9s of "black" on a 138s pass, which
   * is just the share of the timeline with no caption or cutaway on screen.
   * The audio checks are equally meaningless: the pass excludes the base video
   * track, so it has no voiceover by design and is silent between SFX.
   */
  hasAlpha?: boolean;
}

interface JudgeOpts {
  minBlackSeconds?: number;
  minSilenceSeconds?: number;
}

const DEFAULT_MIN_BLACK = 0.5;
const DEFAULT_MIN_SILENCE = 3;
const DEFAULT_TIMEOUT_MS = 60_000;

/** Parse ffmpeg's blackdetect log into black spans. Pure, so it is testable. */
function parseBlackSpans(stderr: string): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  const re = /black_start:\s*(-?[\d.]+)\s+black_end:\s*(-?[\d.]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stderr))) {
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      out.push({ start, end });
    }
  }
  return out;
}

/**
 * Pure judgement over a measured report against what was expected. No I/O, so
 * every rule is unit-testable without ffmpeg.
 */
export function judgeRender(
  measured: Omit<RenderReport, "findings" | "inspectedMs">,
  expected: InspectExpectations,
  opts: JudgeOpts = {},
): RenderFinding[] {
  const minSilence = opts.minSilenceSeconds ?? DEFAULT_MIN_SILENCE;
  const findings: RenderFinding[] = [];

  if (expected.durationSeconds !== undefined && measured.durationSeconds !== undefined) {
    const diff = Math.abs(measured.durationSeconds - expected.durationSeconds);
    if (diff > 0.5) {
      findings.push({
        code: "DURATION_MISMATCH",
        severity: "error",
        message: `Duration is ${measured.durationSeconds.toFixed(1)}s, expected ${expected.durationSeconds.toFixed(1)}s.`,
      });
    }
  }

  if (
    expected.width !== undefined &&
    expected.height !== undefined &&
    measured.width !== undefined &&
    measured.height !== undefined &&
    (measured.width !== expected.width || measured.height !== expected.height)
  ) {
    findings.push({
      code: "SIZE_MISMATCH",
      severity: "error",
      message: `Output is ${measured.width}x${measured.height}, expected ${expected.width}x${expected.height}.`,
    });
  }

  // Transparency reads as black to a detector that ignores alpha, so an
  // overlay pass reports as mostly-black video. Skip the check rather than
  // report a defect that is the format working correctly.
  if (!expected.hasAlpha && measured.blackSpans.length > 0) {
    const totalBlack = measured.blackSpans.reduce((sum, s) => sum + (s.end - s.start), 0);
    const first = measured.blackSpans[0]!;
    findings.push({
      code: "BLACK_FRAMES",
      severity: "warn",
      message: `Black video starting at ${first.start.toFixed(1)}s, ${totalBlack.toFixed(1)}s of black in total.`,
    });
  }

  const noAudioMeasured = measured.lufs === undefined && measured.truePeakDb === undefined;
  if (expected.expectAudio && noAudioMeasured) {
    findings.push({
      code: "NO_AUDIO",
      severity: "error",
      message: "No audio was detected in the export.",
    });
  }

  if (expected.expectAudio && !noAudioMeasured) {
    const long = measured.silentSpans.filter((s) => s.end - s.start >= minSilence);
    if (long.length > 0) {
      const longest = long.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a));
      findings.push({
        code: "SILENT_STRETCH",
        severity: "warn",
        message: `A silent stretch of ${(longest.end - longest.start).toFixed(1)}s starting at ${longest.start.toFixed(1)}s.`,
      });
    }
  }

  if (measured.lufs !== undefined && measured.lufs < -20) {
    findings.push({
      code: "TOO_QUIET",
      severity: "warn",
      message: `Loudness is ${measured.lufs.toFixed(1)} LUFS, quieter than the -20 LUFS target.`,
    });
  }
  if (measured.lufs !== undefined && measured.lufs > -9) {
    findings.push({
      code: "TOO_LOUD",
      severity: "warn",
      message: `Loudness is ${measured.lufs.toFixed(1)} LUFS, louder than the -9 LUFS target.`,
    });
  }
  if (measured.truePeakDb !== undefined && measured.truePeakDb > -0.5) {
    findings.push({
      code: "PEAK_HOT",
      severity: "warn",
      message: `True peak is ${measured.truePeakDb.toFixed(1)} dB, hotter than -0.5 dB.`,
    });
  }

  return findings;
}

/**
 * Measure the finished file and judge it against what the render was supposed
 * to produce. Never throws: every failure mode collapses to a partial (or
 * empty) report plus an INSPECT_INCOMPLETE finding.
 */
export async function inspectRender(
  path: string,
  expected: InspectExpectations,
  opts: JudgeOpts & { timeoutMs?: number } = {},
): Promise<RenderReport> {
  const startedAt = Date.now();
  const minBlack = opts.minBlackSeconds ?? DEFAULT_MIN_BLACK;
  const minSilence = opts.minSilenceSeconds ?? DEFAULT_MIN_SILENCE;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const measured: Omit<RenderReport, "findings" | "inspectedMs"> = {
    blackSpans: [],
    silentSpans: [],
  };
  const incomplete: RenderFinding[] = [];

  const work = (async () => {
    try {
      const p = await probe(path);
      measured.durationSeconds = p.duration;
      measured.width = p.width;
      measured.height = p.height;
    } catch {
      // Leave duration/width/height undefined — the ffmpeg passes below are
      // independent and still worth attempting.
    }

    const duration = measured.durationSeconds ?? 1e6;
    const tasks: Array<Promise<unknown>> = [];

    tasks.push(
      measureLoudness(path)
        .then((r) => {
          measured.lufs = r.lufs;
          measured.truePeakDb = r.truePeakDb;
        })
        .catch(() => {}),
    );

    tasks.push(
      runFfmpeg([
        "-i",
        path,
        "-vf",
        `scale=160:-2,blackdetect=d=${minBlack}:pic_th=0.98`,
        "-an",
        "-f",
        "null",
        "-",
      ])
        .then(({ stderr }) => {
          measured.blackSpans = parseBlackSpans(stderr);
        })
        .catch(() => {}),
    );

    if (expected.expectAudio !== false) {
      tasks.push(
        runFfmpeg([
          "-i",
          path,
          "-vn",
          "-af",
          `silencedetect=noise=-45dB:d=${minSilence}`,
          "-f",
          "null",
          "-",
        ])
          .then(({ stderr }) => {
            measured.silentSpans = parseSilences(stderr, duration) as TimeRange[];
          })
          .catch(() => {}),
      );
    }

    await Promise.all(tasks);
  })();

  const timeout = new Promise<"timeout">((resolveTimeout) => {
    setTimeout(() => resolveTimeout("timeout"), timeoutMs);
  });

  try {
    const outcome = await Promise.race([work.then(() => "done" as const), timeout]);
    if (outcome === "timeout") {
      incomplete.push({
        code: "INSPECT_INCOMPLETE",
        severity: "warn",
        message: `Inspection timed out after ${(timeoutMs / 1000).toFixed(1)}s, the report may be partial.`,
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    incomplete.push({
      code: "INSPECT_INCOMPLETE",
      severity: "warn",
      message: `Inspection failed: ${message}.`,
    });
  }

  const findings = [
    ...judgeRender(measured, expected, { minBlackSeconds: minBlack, minSilenceSeconds: minSilence }),
    ...incomplete,
  ];

  return { ...measured, findings, inspectedMs: Date.now() - startedAt };
}
