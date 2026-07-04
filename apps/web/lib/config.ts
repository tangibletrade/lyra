/** Engine base URL (REST + static media). Defaults to localhost:3333. */
export const ENGINE_URL =
  process.env.NEXT_PUBLIC_ENGINE_URL ?? "http://localhost:3333";

/** WebSocket base derived from the engine URL. */
export function engineWsUrl(projectId: string): string {
  const base = ENGINE_URL.replace(/^http/, "ws");
  return `${base}/ws?projectId=${encodeURIComponent(projectId)}`;
}

/** Resolve a possibly-relative media URL from the engine into an absolute URL. */
export function absoluteUrl(url: string | undefined | null): string | undefined {
  if (!url) return undefined;
  if (/^https?:\/\//.test(url) || url.startsWith("blob:") || url.startsWith("data:")) {
    return url;
  }
  return `${ENGINE_URL}${url.startsWith("/") ? "" : "/"}${url}`;
}
