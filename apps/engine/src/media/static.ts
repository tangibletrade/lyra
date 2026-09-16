import { Hono } from "hono";
import { stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { resolve, extname, sep } from "node:path";
import { Readable } from "node:stream";
import { MEDIA_DIR, RENDERS_DIR, SFX_DIR } from "../paths.js";
import { getProject } from "../db/repo.js";
import { isCloud } from "../auth/context.js";

/**
 * Static media serving from `data/media/` with full HTTP Range support
 * (required for browser video scrubbing). Directory-traversal safe.
 *
 * The `/media/renders/*` prefix is remapped to `data/renders/` (Wave 2b export
 * outputs) so exported MP4s are served with the same Range support.
 */

export const mediaRoute = new Hono();

const MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".json": "application/json",
};

function mimeFor(path: string): string {
  return MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
}

/**
 * Video scrubbing constantly cancels in-flight Range requests (the browser
 * fires a new one at the seek target). When that happens, `Readable.toWeb()`'s
 * internal close handling can race with the client-driven cancellation and
 * throw `ERR_INVALID_STATE: Controller is already closed` — synchronously,
 * outside any request-scoped try/catch, which crashes the whole process.
 *
 * Destroying the fs stream ourselves as soon as the request is aborted (rather
 * than waiting for the web-stream adapter to notice) closes that race window,
 * and swallowing the stream's own "error" event stops an unhandled emission
 * from being a second way to crash on the same abort.
 */
function attachAbortHandling(signal: AbortSignal, stream: NodeJS.ReadableStream & { destroy(): void }): void {
  stream.on("error", () => {});
  if (signal.aborted) {
    stream.destroy();
    return;
  }
  signal.addEventListener("abort", () => stream.destroy(), { once: true });
}

/** Resolve a request path under `root`, or null if it escapes the root. */
function safeResolveUnder(root: string, relPath: string): string | null {
  const decoded = decodeURIComponent(relPath);
  const full = resolve(root, "." + (decoded.startsWith("/") ? decoded : "/" + decoded));
  const rootAbs = resolve(root);
  if (full !== rootAbs && !full.startsWith(rootAbs + sep)) return null;
  return full;
}

mediaRoute.get("/*", async (c) => {
  // Strip the leading "/media" mount prefix from the pathname.
  const url = new URL(c.req.url);
  const rel = url.pathname.replace(/^\/media/, "");

  // `/media/renders/*` -> data/renders/ ; `/media/sfx/*` -> data/sfx/ (Wave 17
  // meme SFX library); everything else -> data/media/.
  let filePath: string | null;
  const renderPrefix = "/renders/";
  const sfxPrefix = "/sfx/";
  if (rel.startsWith(renderPrefix)) {
    // Rendered exports are keyed by an unguessable jobId and are the payload of
    // public review links — served without a per-project ownership check.
    filePath = safeResolveUnder(RENDERS_DIR, rel.slice(renderPrefix.length - 1));
  } else if (rel.startsWith(sfxPrefix)) {
    filePath = safeResolveUnder(SFX_DIR, rel.slice(sfxPrefix.length - 1));
  } else {
    // Per-project media: `/media/{projectId}/{assetId}/...`. In cloud mode the
    // first path segment is a projectId; the requester must own that project.
    // `getProject` is owner-scoped (ALS user), so a cross-user or guessed path
    // resolves to null → 404 (never confirm another user's file exists).
    if (isCloud()) {
      const decoded = decodeURIComponent(rel).replace(/^\/+/, "");
      const projectId = decoded.split("/")[0] ?? "";
      if (!projectId || !(await getProject(projectId))) {
        return c.text("Not found", 404);
      }
    }
    filePath = safeResolveUnder(MEDIA_DIR, rel);
  }
  if (!filePath) return c.text("Forbidden", 403);

  let fileStat;
  try {
    fileStat = await stat(filePath);
  } catch {
    return c.text("Not found", 404);
  }
  if (!fileStat.isFile()) return c.text("Not found", 404);

  const size = fileStat.size;
  const mime = mimeFor(filePath);
  const rangeHeader = c.req.header("range");

  // Cache VALIDATORS, not just a lifetime. Media used to go out as
  // `max-age=3600` with no ETag and no Last-Modified, which is only safe if the
  // bytes behind a URL never change. They do: a proxy gets regenerated after a
  // settings change, and an asset id can be reused when assets are deleted and
  // re-imported. The browser then had no way to notice, and because video is
  // fetched with Range requests it would happily splice cached bytes from the
  // OLD file onto fresh bytes from the new one — which decodes as garbage and
  // shows up as a clip that silently refuses to play (PIPELINE_ERROR_DECODE).
  //
  // size + mtime is enough to identify a build of a file here, and
  // must-revalidate keeps the cache useful (a 304 costs almost nothing) while
  // making staleness impossible.
  const etag = `"${size.toString(16)}-${Math.floor(fileStat.mtimeMs).toString(16)}"`;
  const lastModified = new Date(fileStat.mtimeMs).toUTCString();
  const cacheHeaders = {
    ETag: etag,
    "Last-Modified": lastModified,
    "Cache-Control": "public, max-age=0, must-revalidate",
  };
  // A matching validator means the client already holds these exact bytes.
  if (c.req.header("if-none-match") === etag) {
    return new Response(null, { status: 304, headers: { ...cacheHeaders, "Accept-Ranges": "bytes" } });
  }

  if (rangeHeader) {
    const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
    if (match) {
      let start = match[1] === "" ? NaN : Number(match[1]);
      let end = match[2] === "" ? NaN : Number(match[2]);

      // Suffix range: "bytes=-500" → last 500 bytes.
      if (Number.isNaN(start) && !Number.isNaN(end)) {
        start = Math.max(0, size - end);
        end = size - 1;
      } else {
        if (Number.isNaN(start)) start = 0;
        if (Number.isNaN(end) || end >= size) end = size - 1;
      }

      if (start > end || start >= size) {
        return new Response(null, {
          status: 416,
          headers: {
            "Content-Range": `bytes */${size}`,
            "Accept-Ranges": "bytes",
          },
        });
      }

      const chunkSize = end - start + 1;
      const nodeStream = createReadStream(filePath, { start, end });
      attachAbortHandling(c.req.raw.signal, nodeStream);
      const webStream = Readable.toWeb(nodeStream) as ReadableStream;
      return new Response(webStream, {
        status: 206,
        headers: {
          "Content-Type": mime,
          "Content-Range": `bytes ${start}-${end}/${size}`,
          "Accept-Ranges": "bytes",
          "Content-Length": String(chunkSize),
          ...cacheHeaders,
        },
      });
    }
  }

  // Full body.
  const nodeStream = createReadStream(filePath);
  attachAbortHandling(c.req.raw.signal, nodeStream);
  const webStream = Readable.toWeb(nodeStream) as ReadableStream;
  return new Response(webStream, {
    status: 200,
    headers: {
      "Content-Type": mime,
      "Content-Length": String(size),
      "Accept-Ranges": "bytes",
      ...cacheHeaders,
    },
  });
});
