import { ensureBrowser } from "@remotion/renderer";

/**
 * Shared Chromium options for @remotion/renderer (selectComposition /
 * renderMedia / renderStill).
 *
 * On this Windows host the hardware/ANGLE GL backend crashes the GPU process
 * ("Exiting GPU process due to errors during initialization" -> "Target
 * closed"), which aborts the whole render. Forcing the `swiftshader` software
 * GL backend keeps Chromium alive and renders deterministically. This is also
 * Remotion's recommended backend for headless/CI/server rendering.
 */
export type GlBackend =
  | "swiftshader"
  | "angle"
  | "angle-egl"
  | "egl"
  | "vulkan";

/** Software rasteriser: correct everywhere, and the fallback when the GPU fails. */
export const SOFTWARE_GL: GlBackend = "swiftshader";

/**
 * GPU rasterisation, with `swiftshader` kept as an automatic fallback.
 *
 * This used to force `swiftshader` unconditionally because the hardware backend
 * crashed the GPU process on this host ("Exiting GPU process due to errors
 * during initialization" -> "Target closed"). That is no longer reproducible:
 * probing both backends here, `angle` boots in ~1.7s and reports a real device
 * (`ANGLE (Intel, Intel(R) UHD Graphics, D3D11)`), while `swiftshader` takes
 * ~8.3s and reports `SwiftShader driver`. The crash was real when it was
 * written; the 2025-11 driver appears to have fixed it.
 *
 * That matters because with swiftshader EVERY pixel of every frame is painted on
 * the CPU — a 1080x1920 frame is 2 megapixels, 30 times per second of output —
 * which is most of what makes an export slow while the discrete GPU sits idle.
 *
 * Caveat worth keeping in mind: ANGLE selects the INTEGRATED GPU here, not the
 * discrete RTX 3080. Remotion exposes only `gl`, not arbitrary Chromium flags,
 * so choosing the discrete device is an OS-level decision — point Windows
 * Settings > System > Display > Graphics at
 *   node_modules/.remotion/chrome-headless-shell/win64/chrome-headless-shell-win64/chrome-headless-shell.exe
 * and set it to High performance.
 *
 * LYRA_CHROMIUM_GL overrides the backend (set it to `swiftshader` to go back to
 * software everywhere). Renders additionally fall back on their own — see
 * isGpuInitFailure/withSoftwareGlFallback below — so a GPU that breaks on a
 * particular driver or machine costs a retry, never the render.
 */
export const CHROMIUM_OPTIONS = {
  gl: (process.env.LYRA_CHROMIUM_GL ?? "angle") as GlBackend,
} as const;

/** Software-GL variant of CHROMIUM_OPTIONS, for the fallback retry. */
export const SOFTWARE_CHROMIUM_OPTIONS = { gl: SOFTWARE_GL } as const;

/**
 * True when an error looks like Chromium's GPU stack failing to come up, rather
 * than a genuine problem with the composition.
 *
 * Deliberately broad: the observed signature was a GPU-process init error that
 * surfaced only as "Target closed" from Puppeteer, so matching narrowly would
 * miss the very case this exists for. A false positive costs one software retry.
 */
export function isGpuInitFailure(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("target closed") ||
    msg.includes("gpu process") ||
    msg.includes("gl context") ||
    msg.includes("angle") ||
    msg.includes("swiftshader") ||
    msg.includes("session closed") ||
    msg.includes("browser has disconnected")
  );
}

/**
 * Run `attempt` on the configured backend; if it fails in a way that looks like
 * the GPU, run it once more on software GL.
 *
 * Skips the retry when already on software (nothing to fall back to) or when the
 * backend was pinned via LYRA_CHROMIUM_GL — an explicit choice should not be
 * silently overridden.
 */
export async function withSoftwareGlFallback<T>(
  attempt: (options: { gl: GlBackend }) => Promise<T>,
  label: string,
): Promise<T> {
  const pinned = process.env.LYRA_CHROMIUM_GL != null;
  try {
    return await attempt(CHROMIUM_OPTIONS);
  } catch (err) {
    if (CHROMIUM_OPTIONS.gl === SOFTWARE_GL || pinned || !isGpuInitFailure(err)) {
      throw err;
    }
    console.log(
      `[lyra-engine] ${label}: GPU backend "${CHROMIUM_OPTIONS.gl}" failed ` +
        `(${err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)}) ` +
        `— retrying on ${SOFTWARE_GL}`,
    );
    return await attempt(SOFTWARE_CHROMIUM_OPTIONS);
  }
}

/*
 * ensureBrowser() lazily downloads and boots a headless Chrome the FIRST time
 * anything calls it. On this host that first boot can wedge Node's single
 * event loop hard enough that even /health stops answering -- see
 * MEMORY.md's project_engine_hang_chrome_headless_shell.md: the port stays
 * LISTENING, CPU stays flat, and no chrome/chrome-headless-shell process ever
 * spawns. Because still-render requests used to `await ensureBrowser()`
 * directly on the request path, one bad frame request could take the whole
 * shared engine process down with it.
 *
 * Fix, in two parts:
 *  1. Kick the boot off once at module load (see bottom of file), off any
 *     request path, so normal traffic never pays for -- or gets wedged by --
 *     Chrome's initial download/launch.
 *  2. Every caller waits on that boot through `ensureBrowserBounded`, which
 *     races it against a hard timeout. A stuck boot then fails just that one
 *     call with a typed, descriptive error instead of hanging forever; the
 *     dangling boot promise keeps running in the background and later calls
 *     pick up its result (ready or failed) the moment it settles.
 */

export type BrowserBootState = "idle" | "warming" | "ready" | "failed";

let bootState: BrowserBootState = "idle";
let bootError: string | null = null;
let inFlight: Promise<void> | null = null;

/** Current Chromium boot state, for surfacing in error messages/diagnostics. */
export function getBrowserBootStatus(): { state: BrowserBootState; error: string | null } {
  return { state: bootState, error: bootError };
}

/** Thrown when Chromium fails to become ready inside the bounded wait. Named
 * so callers (and route error handlers) can tell "browser never came up in
 * time" apart from an ordinary render failure. */
export class BrowserBootTimeoutError extends Error {
  constructor(ms: number) {
    super(
      `Chromium did not become ready within ${ms}ms (boot state: ${bootState}` +
        (bootError ? `, last error: ${bootError}` : "") +
        "). This request failed instead of blocking the engine process.",
    );
    this.name = "BrowserBootTimeoutError";
  }
}

/** Thrown when a single render step (selectComposition/renderStill) exceeds
 * its bounded timeout. */
export class RenderStepTimeoutError extends Error {
  constructor(step: string, ms: number) {
    super(`Render step "${step}" did not finish within ${ms}ms.`);
    this.name = "RenderStepTimeoutError";
  }
}

function bootBrowser(): Promise<void> {
  if (inFlight) return inFlight;
  bootState = "warming";
  inFlight = ensureBrowser()
    .then(() => {
      bootState = "ready";
      bootError = null;
    })
    .catch((err: unknown) => {
      bootState = "failed";
      bootError = err instanceof Error ? err.message : String(err);
      throw err;
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/** Race any promise against a hard timeout. Does not cancel `promise` --
 * on timeout it keeps running in the background and its result (if any) is
 * simply discarded -- but the caller (and anything downstream of it, like
 * the HTTP request) is released immediately instead of hanging. */
export async function withTimeout<T>(promise: Promise<T>, ms: number, step: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RenderStepTimeoutError(step, ms)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

/**
 * Wait for Chromium to be ready, bounded by `timeoutMs`. Safe to call from
 * every render path (still frames, media exports, thumbnail studio) -- if a
 * boot is already in flight (e.g. the module-load pre-warm below), this
 * shares it rather than starting a second one.
 */
export async function ensureBrowserBounded(timeoutMs = 20_000): Promise<void> {
  if (bootState === "ready") return;
  await withTimeout(bootBrowser(), timeoutMs, "ensureBrowser").catch((err) => {
    // Re-throw the timeout as the more descriptive BrowserBootTimeoutError;
    // let a genuine ensureBrowser() rejection (e.g. failed=true, unwritable
    // cache) pass through as-is since its message is already specific.
    if (err instanceof RenderStepTimeoutError) throw new BrowserBootTimeoutError(timeoutMs);
    throw err;
  });
}

// Pre-warm off the request path: the module that owns rendering is only
// imported once per process, so this fires exactly once at boot. Failures
// are swallowed here -- they're recorded in bootState/bootError and surface
// through ensureBrowserBounded()'s typed error on the next real call.
bootBrowser().catch(() => {});
