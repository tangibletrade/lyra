/**
 * Engine base URL (REST + static media).
 *
 * - Dev (two origins): `http://localhost:3333` (the default) → the browser hits
 *   the engine directly and the CORS-credentials config lets the cookie through.
 * - Cloud / single-origin (behind Caddy): set `NEXT_PUBLIC_ENGINE_URL=""` at
 *   build time. Every request becomes same-origin relative (`${""}${"/api/x"}`
 *   → `/api/x`), so Caddy routes `/api`+`/ws`+`/mcp`+`/media` to the engine and
 *   `/` to the web app under ONE hostname. SameSite=Lax cookies just work.
 *
 * - Dev, reached via something other than `localhost` (LAN IP, a Tailscale
 *   MagicDNS name, ...): same "" same-origin behavior as cloud, on the
 *   assumption a proxy in front (`tailscale serve`, Caddy) is already doing
 *   the /api+/ws+/mcp+/media split — see Caddyfile. This is a *runtime* check
 *   (the page's own hostname), not baked in at build time, so the exact same
 *   dev server serves both `http://localhost:3000` (talks to :3333 directly)
 *   and `https://<tailscale-name>` (same-origin) correctly without restarting.
 *
 * Note the `??` (not `||`) against the env var: an explicit empty string set
 * at build time is preserved as "always same origin" (the cloud case), only
 * a completely *unset* var falls through to the runtime hostname check.
 */
function computeEngineUrl(): string {
  const envVal = process.env.NEXT_PUBLIC_ENGINE_URL;
  if (envVal !== undefined) return envVal;
  if (typeof window !== "undefined") {
    const { hostname } = window.location;
    if (hostname !== "localhost" && hostname !== "127.0.0.1") return "";
  }
  return "http://localhost:3333";
}
export const ENGINE_URL = computeEngineUrl();

/**
 * WebSocket URL for a project room.
 *
 * `new WebSocket()` REQUIRES an absolute `ws(s)://` URL — a relative `/ws` (what
 * an empty same-origin ENGINE_URL would produce) is rejected by browsers. So
 * when ENGINE_URL is empty/relative we resolve against the current page origin
 * (which, single-origin behind Caddy, is exactly where `/ws` is proxied to the
 * engine). When ENGINE_URL is an absolute http(s) URL (dev), we swap the scheme.
 */
export function engineWsUrl(projectId: string): string {
  const q = `/ws?projectId=${encodeURIComponent(projectId)}`;
  if (/^https?:\/\//.test(ENGINE_URL)) {
    return `${ENGINE_URL.replace(/^http/, "ws")}${q}`;
  }
  // Same-origin (cloud) or any relative base: derive ws(s) from the page origin.
  if (typeof window !== "undefined") {
    const wsScheme = window.location.protocol === "https:" ? "wss" : "ws";
    return `${wsScheme}://${window.location.host}${ENGINE_URL}${q}`;
  }
  // SSR fallback (never actually opened server-side).
  return `${ENGINE_URL}${q}`;
}

/** Resolve a possibly-relative media URL from the engine into an absolute URL. */
export function absoluteUrl(url: string | undefined | null): string | undefined {
  if (!url) return undefined;
  if (/^https?:\/\//.test(url) || url.startsWith("blob:") || url.startsWith("data:")) {
    return url;
  }
  return `${ENGINE_URL}${url.startsWith("/") ? "" : "/"}${url}`;
}
