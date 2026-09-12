/**
 * Wave H3 — cloud-mode flag for the web app (mirror of the engine's
 * `LYRA_CLOUD`). When `NEXT_PUBLIC_LYRA_CLOUD === "1"` the app runs the hosted
 * multi-user experience: login/signup pages, route guarding, a user menu, and
 * per-user settings. When unset (the self-host / OSS default) NONE of that
 * chrome renders — the app is byte-for-byte the single-user editor it always
 * was.
 *
 * This is read at build time via `process.env.NEXT_PUBLIC_*` (inlined by
 * Next.js into the client bundle), so it is a static constant on the client.
 */
import { ENGINE_URL } from "@/lib/config";

export const IS_CLOUD = process.env.NEXT_PUBLIC_LYRA_CLOUD === "1";

let inflight: Promise<boolean> | null = null;

/**
 * Resolved at runtime from the engine's `GET /health` (`{ cloud: boolean }`),
 * which is itself derived from the engine's own `LYRA_CLOUD` env var. The
 * build-time `IS_CLOUD` flag is only a first-paint guess: if the web bundle
 * was built without `NEXT_PUBLIC_LYRA_CLOUD=1` but is served in front of an
 * engine running in cloud mode (or vice versa), trusting the build flag alone
 * would render the wrong auth chrome — e.g. skipping the login gate against a
 * cloud engine that requires a session. Falls back to `IS_CLOUD` on any
 * failure (engine unreachable, timeout, bad response) so local dev/self-host
 * still works with no engine running yet. Memoized so concurrent callers
 * (auth context, any other future prober) share one in-flight request.
 */
export function probeCloud(): Promise<boolean> {
  if (inflight) return inflight;
  inflight = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const res = await fetch(`${ENGINE_URL}/health`, { signal: controller.signal });
      if (!res.ok) return IS_CLOUD;
      const json = (await res.json()) as { cloud?: unknown };
      return Boolean(json.cloud);
    } catch {
      return IS_CLOUD;
    } finally {
      clearTimeout(timer);
    }
  })();
  return inflight;
}
