import { spawn } from "node:child_process";

/**
 * `beat_this` backend for beat tracking (CPJKU/beat_this, ISMIR 2024).
 *
 * Why a sidecar and not ONNX-in-Node like the rest of our models: beat_this
 * ships as a PyTorch package whose pre/post-processing (log-mel framing, the
 * peak-picking that turns activations into beats) lives in Python. Guessing at
 * a reimplementation is how you get a tracker that looks like it works and is
 * quietly a few frames off, so we call the package's own documented API —
 * `beat_this.inference.File2Beats` — and parse JSON back.
 *
 * This is OPTIONAL. Nothing installs Python for you; if the interpreter or the
 * package is absent, `runBeatThis` returns null and ai/beats.ts falls back to
 * the in-process spectral-flux DSP. The engine's Docker image does not include
 * it, so hosted installs stay on the DSP path unless an operator opts in.
 *
 * Enable:  pip install https://github.com/CPJKU/beat_this/archive/main.zip
 *          LYRA_BEAT_BACKEND=auto (default) | beat_this
 *          LYRA_BEATTHIS_PYTHON=python      (interpreter to use)
 */

export interface BeatThisResult {
  /** Beat times in seconds. */
  beats: number[];
  /** Downbeat times in seconds (bar starts) — a subset of `beats`. */
  downbeats: number[];
}

/**
 * Driver script. Kept inline (not a .py file on disk) so it survives the
 * TypeScript build without a copy-assets step and can never drift from the
 * parsing below. Prints one line of JSON on stdout; anything else is an error.
 */
const DRIVER = `
import json, sys
try:
    from beat_this.inference import File2Beats
except Exception as e:
    sys.stderr.write("BEATTHIS_IMPORT_FAILED: %s" % e)
    sys.exit(3)
try:
    f2b = File2Beats(checkpoint_path="final0", device="cpu", dbn=False)
    beats, downbeats = f2b(sys.argv[1])
    json.dump(
        {"beats": [float(b) for b in beats],
         "downbeats": [float(d) for d in downbeats]},
        sys.stdout,
    )
except Exception as e:
    sys.stderr.write("BEATTHIS_RUN_FAILED: %s" % e)
    sys.exit(4)
`;

/** Which backend the operator asked for. */
export function beatBackendPreference(): "auto" | "beat_this" | "dsp" {
  const v = (process.env.LYRA_BEAT_BACKEND ?? "auto").trim().toLowerCase();
  if (v === "beat_this" || v === "beatthis") return "beat_this";
  if (v === "dsp") return "dsp";
  return "auto";
}

function log(msg: string): void {
  // eslint-disable-next-line no-console
  console.log(`[lyra-ai] beat_this: ${msg}`);
}

/**
 * Run beat_this on a media file.
 *
 * Returns null (never throws) when the backend is unavailable or fails — the
 * caller treats that as "use the DSP path". A hard failure here must not fail
 * the whole analysis job, because beat tracking is one optional stage among
 * several and the DSP result is a usable answer.
 */
export async function runBeatThis(
  inputPath: string,
  timeoutMs = Number(process.env.LYRA_BEATTHIS_TIMEOUT_MS ?? 180_000),
): Promise<BeatThisResult | null> {
  const python = process.env.LYRA_BEATTHIS_PYTHON ?? "python";
  const forced = beatBackendPreference() === "beat_this";

  return new Promise<BeatThisResult | null>((resolvePromise) => {
    let child;
    try {
      child = spawn(python, ["-c", DRIVER, inputPath], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      // Interpreter not on PATH at all.
      if (forced) log(`spawn failed: ${String(err)}`);
      resolvePromise(null);
      return;
    }

    let out = "";
    let err = "";
    let settled = false;
    const finish = (value: BeatThisResult | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(value);
    };

    const timer = setTimeout(() => {
      log(`timed out after ${timeoutMs}ms — falling back to DSP`);
      child.kill("SIGKILL");
      finish(null);
    }, timeoutMs);

    child.stdout.on("data", (d) => {
      out += String(d);
    });
    child.stderr.on("data", (d) => {
      err += String(d);
    });

    child.on("error", () => {
      // ENOENT etc. Only noisy when explicitly requested — on "auto" the DSP
      // fallback is the expected path for anyone without Python.
      if (forced) log(`could not run "${python}" — is it on PATH?`);
      finish(null);
    });

    child.on("close", (code) => {
      if (code !== 0) {
        const reason = err.trim().split("\n").pop() ?? `exit ${code}`;
        if (forced || !/IMPORT_FAILED/.test(err)) log(`unavailable (${reason})`);
        finish(null);
        return;
      }
      try {
        const parsed = JSON.parse(out.trim()) as BeatThisResult;
        const beats = (parsed.beats ?? [])
          .filter((n) => Number.isFinite(n))
          .map(round3);
        const downbeats = (parsed.downbeats ?? [])
          .filter((n) => Number.isFinite(n))
          .map(round3);
        if (beats.length === 0) {
          finish(null);
          return;
        }
        finish({ beats, downbeats });
      } catch {
        log("could not parse driver output — falling back to DSP");
        finish(null);
      }
    });
  });
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/**
 * Tempo + phase implied by a beat list: the MEDIAN inter-beat interval, not the
 * mean, so a couple of missed or doubled beats don't drag the reported BPM.
 */
export function tempoFromBeats(beats: number[]): { bpm: number; offset: number } {
  if (beats.length < 2) return { bpm: 0, offset: beats[0] ?? 0 };
  const iois: number[] = [];
  for (let i = 1; i < beats.length; i++) {
    const d = beats[i]! - beats[i - 1]!;
    if (d > 0) iois.push(d);
  }
  if (iois.length === 0) return { bpm: 0, offset: beats[0]! };
  iois.sort((a, b) => a - b);
  const median = iois[Math.floor(iois.length / 2)]!;
  return {
    bpm: Math.round((60 / median) * 100) / 100,
    offset: Math.max(0, beats[0]!),
  };
}
