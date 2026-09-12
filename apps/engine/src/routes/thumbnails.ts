import { Hono } from "hono";
import { getProject } from "../db/repo.js";
import { toAssetJson } from "../media/asset-json.js";
import { renderDocStill } from "../render/index.js";
import { Project } from "@lyra/timeline";
import {
  listThumbnails,
  getThumbnail,
  createThumbnail,
  updateThumbnail,
  deleteThumbnail,
  extractFrame,
  buildBackgroundAsset,
  assetMapFor,
  type BackgroundMode,
} from "../services/thumbnails.js";
import { composeThumbnail } from "../services/thumbnail-compose.js";
import { pickBestFrame } from "../services/best-frame.js";
import {
  CANVAS_SIZES,
  THUMBNAIL_PRESETS,
  buildThumbnailDoc,
  canvasSize,
} from "../services/thumbnail-presets.js";

/**
 * Thumbnail studio routes (Wave 8H), mounted at `/api`. All additive.
 *
 *   GET    /api/projects/:id/thumbnails            list saved thumbnails
 *   POST   /api/projects/:id/thumbnails            create (from doc or preset)
 *   GET    /api/projects/:id/thumbnails/:tid       get one (with doc)
 *   PATCH  /api/projects/:id/thumbnails/:tid       rename / replace doc
 *   DELETE /api/projects/:id/thumbnails/:tid       delete
 *   POST   /api/projects/:id/extract-frame         ffmpeg frame grab → image asset
 *   POST   /api/projects/:id/thumbnail-background   bake solid/gradient/blur bg
 *   POST   /api/thumbnails/render                  render an arbitrary doc → PNG
 *   POST   /api/thumbnails/:tid/render             render a saved thumbnail → PNG
 *   POST   /api/projects/:id/thumbnails/compose    one-shot preset compose → PNG
 *   GET    /api/thumbnail-presets                  preset + canvas-size catalog
 */

export const thumbnailsRoute = new Hono();

function err(code: string, message: string) {
  return { error: { code, message } };
}

/* ------------------------------- catalog --------------------------------- */

thumbnailsRoute.get("/thumbnail-presets", (c) =>
  c.json({
    canvasSizes: CANVAS_SIZES,
    presets: THUMBNAIL_PRESETS.map((p) => ({
      name: p.name,
      label: p.label,
      description: p.description,
      usesSubject: p.usesSubject,
    })),
  }),
);

/* --------------------------------- CRUD ---------------------------------- */

thumbnailsRoute.get("/projects/:id/thumbnails", async (c) => {
  const id = c.req.param("id");
  if (!(await getProject(id))) return c.json(err("NOT_FOUND", "Project not found"), 404);
  return c.json({ thumbnails: await listThumbnails(id) });
});

thumbnailsRoute.post("/projects/:id/thumbnails", async (c) => {
  const id = c.req.param("id");
  const project = await getProject(id);
  if (!project) return c.json(err("NOT_FOUND", "Project not found"), 404);
  let body: {
    name?: string;
    doc?: unknown;
    preset?: string;
    sizeKey?: string;
    title?: string;
    subtitle?: string;
    emoji?: string;
  } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }

  let doc = body.doc;
  // If no doc supplied, seed from a preset (empty background — studio fills it).
  if (!doc && body.preset) {
    const size = canvasSize(body.sizeKey ?? "yt");
    doc = buildThumbnailDoc({
      projectId: id,
      presetName: body.preset,
      input: {
        title: body.title ?? "YOUR TITLE",
        subtitle: body.subtitle,
        emoji: body.emoji,
      },
      width: size.width,
      height: size.height,
      fps: project.project.fps,
      style: project.project.style,
    });
  }
  if (!doc) doc = { id, name: "thumbnail", tracks: [], assets: [], version: 0 };

  const meta = await createThumbnail(id, body.name ?? "Thumbnail", doc);
  return c.json({ thumbnail: { ...meta, doc } }, 201);
});

thumbnailsRoute.get("/projects/:id/thumbnails/:tid", async (c) => {
  const id = c.req.param("id");
  const tid = c.req.param("tid");
  const t = await getThumbnail(id, tid);
  if (!t) return c.json(err("NOT_FOUND", "Thumbnail not found"), 404);
  return c.json({ thumbnail: t });
});

thumbnailsRoute.patch("/projects/:id/thumbnails/:tid", async (c) => {
  const id = c.req.param("id");
  const tid = c.req.param("tid");
  let body: { name?: string; doc?: unknown } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  const meta = await updateThumbnail(id, tid, body);
  if (!meta) return c.json(err("NOT_FOUND", "Thumbnail not found"), 404);
  return c.json({ thumbnail: meta });
});

thumbnailsRoute.delete("/projects/:id/thumbnails/:tid", async (c) => {
  const id = c.req.param("id");
  const tid = c.req.param("tid");
  const ok = await deleteThumbnail(id, tid);
  if (!ok) return c.json(err("NOT_FOUND", "Thumbnail not found"), 404);
  return c.json({ ok: true });
});

/* ----------------------------- extract-frame ----------------------------- */

thumbnailsRoute.post("/projects/:id/extract-frame", async (c) => {
  const id = c.req.param("id");
  if (!(await getProject(id))) return c.json(err("NOT_FOUND", "Project not found"), 404);
  let body: { assetId?: string; tSeconds?: number } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  if (!body.assetId) return c.json(err("INVALID_ARGS", "assetId required"), 400);
  try {
    const asset = await extractFrame(id, body.assetId, body.tSeconds ?? 0);
    return c.json({ asset: toAssetJson(asset) }, 201);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return c.json(err("EXTRACT_FAILED", message), 500);
  }
});

/* --------------------------- background baking --------------------------- */

thumbnailsRoute.post("/projects/:id/thumbnail-background", async (c) => {
  const id = c.req.param("id");
  if (!(await getProject(id))) return c.json(err("NOT_FOUND", "Project not found"), 404);
  let body: {
    mode?: BackgroundMode;
    width?: number;
    height?: number;
    color?: string;
    color2?: string;
    angle?: number;
    frameAssetId?: string;
    blur?: number;
    sizeKey?: string;
  } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  const size = canvasSize(body.sizeKey ?? "yt");
  try {
    const asset = await buildBackgroundAsset(id, {
      mode: body.mode ?? "gradient",
      width: body.width ?? size.width,
      height: body.height ?? size.height,
      color: body.color,
      color2: body.color2,
      angle: body.angle,
      frameAssetId: body.frameAssetId,
      blur: body.blur,
    });
    return c.json({ asset: toAssetJson(asset) }, 201);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return c.json(err("BACKGROUND_FAILED", message), 500);
  }
});

/* -------------------------------- render --------------------------------- */

/** Render an arbitrary doc posted in the body. Used by the live studio export. */
thumbnailsRoute.post("/thumbnails/render", async (c) => {
  let body: { projectId?: string; doc?: unknown; scale?: number; saveAsAsset?: boolean; saveName?: string } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  if (!body.projectId || !body.doc) {
    return c.json(err("INVALID_ARGS", "projectId and doc required"), 400);
  }
  return renderDocResponse(c, body.projectId, body.doc, body.scale, body.saveAsAsset, body.saveName);
});

/** Render a saved thumbnail by id. */
thumbnailsRoute.post("/thumbnails/:tid/render", async (c) => {
  const tid = c.req.param("tid");
  const projectId = c.req.query("projectId");
  const scale = Number(c.req.query("scale") ?? "1") || 1;
  if (!projectId) return c.json(err("INVALID_ARGS", "projectId query required"), 400);
  const t = await getThumbnail(projectId, tid);
  if (!t) return c.json(err("NOT_FOUND", "Thumbnail not found"), 404);
  let saveAsAsset = false;
  try {
    const b = (await c.req.json()) as { saveAsAsset?: boolean } | null;
    saveAsAsset = b?.saveAsAsset ?? false;
  } catch {
    /* no body */
  }
  return renderDocResponse(c, projectId, t.doc, scale, saveAsAsset);
});

/** Shared: render a doc → PNG response (or JSON with savedAssetId). */
async function renderDocResponse(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  c: any,
  projectId: string,
  rawDoc: unknown,
  scale = 1,
  saveAsAsset = false,
  saveName?: string,
) {
  if (!(await getProject(projectId))) {
    return c.json(err("NOT_FOUND", "Project not found"), 404);
  }
  let doc: Project;
  try {
    doc = Project.parse(rawDoc);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return c.json(err("INVALID_DOC", message), 400);
  }
  try {
    const assets = await assetMapFor(projectId);
    const png = await renderDocStill(doc, assets, 0, scale);
    if (saveAsAsset || saveName) {
      const { ingestAssetBytes } = await import("../media/assets.js");
      const asset = await ingestAssetBytes(
        projectId,
        `${saveName?.trim() || "thumbnail"}.png`,
        png,
        "image/png",
      );
      return c.json({ asset: toAssetJson(asset) }, 201);
    }
    return new Response(new Uint8Array(png), {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Content-Length": String(png.length),
        "Cache-Control": "no-store",
      },
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return c.json(err("RENDER_FAILED", message), 500);
  }
}

/* ------------------------------ best frame ------------------------------- */

/**
 * The editor's one-click thumbnail. Picks the best frame in the cut (see
 * services/best-frame.ts), and — unless `compose:false` — composes a preset
 * thumbnail on it with a title and saves it as a project asset + a studio doc,
 * so "Thumbnail" in the editor produces something, not a page to go and work
 * in. Returns the pick either way, so the studio can also use it as a
 * starting point.
 */
thumbnailsRoute.post("/projects/:id/thumbnails/best-frame", async (c) => {
  const id = c.req.param("id");
  const project = await getProject(id);
  if (!project) return c.json(err("NOT_FOUND", "Project not found"), 404);
  let body: Record<string, unknown> = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  try {
    const pick = await pickBestFrame(id, {
      assetId: body.assetId ? String(body.assetId) : undefined,
    });
    if (body.compose === false) return c.json({ pick });

    const title = body.title ? String(body.title) : project.project.name.toUpperCase();
    const result = await composeThumbnail(
      {
        projectId: id,
        presetName: String(body.preset ?? "big-bold"),
        title,
        subtitle: body.subtitle ? String(body.subtitle) : undefined,
        sizeKey: body.sizeKey ? String(body.sizeKey) : undefined,
        assetId: pick.assetId,
        tSeconds: pick.tSeconds,
        cutout: body.cutout !== false,
        saveName: body.saveName ? String(body.saveName) : `Thumbnail — ${project.project.name}`,
      },
      body.saveAsAsset !== false,
    );
    return c.json({
      pick,
      doc: result.doc,
      thumbnailId: result.thumbnailId,
      savedAssetId: result.savedAssetId,
      frameAssetId: result.frameAssetId,
      pngBase64: result.png.toString("base64"),
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const code = message.split(":")[0] ?? "BEST_FRAME_FAILED";
    return c.json(err(/^[A-Z_]+$/.test(code) ? code : "BEST_FRAME_FAILED", message), 422);
  }
});

/* ------------------------------- compose --------------------------------- */

/** One-shot: preset + optional frame/cutout/background → rendered PNG. */
thumbnailsRoute.post("/projects/:id/thumbnails/compose", async (c) => {
  const id = c.req.param("id");
  if (!(await getProject(id))) return c.json(err("NOT_FOUND", "Project not found"), 404);
  let body: Record<string, unknown> = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  const asJson = body.responseType === "json" || body.saveAsAsset === true;
  try {
    const result = await composeThumbnail(
      {
        projectId: id,
        presetName: String(body.preset ?? "big-bold"),
        title: String(body.title ?? "YOUR TITLE"),
        subtitle: body.subtitle ? String(body.subtitle) : undefined,
        emoji: body.emoji ? String(body.emoji) : undefined,
        sizeKey: body.sizeKey ? String(body.sizeKey) : undefined,
        assetId: body.assetId ? String(body.assetId) : undefined,
        tSeconds: typeof body.tSeconds === "number" ? body.tSeconds : undefined,
        cutout: body.cutout === true,
        background: body.background ? (String(body.background) as BackgroundMode) : undefined,
        bgColor: body.bgColor ? String(body.bgColor) : undefined,
        bgColor2: body.bgColor2 ? String(body.bgColor2) : undefined,
        saveName: body.saveName ? String(body.saveName) : undefined,
        scale: typeof body.scale === "number" ? body.scale : undefined,
      },
      body.saveAsAsset === true,
    );
    if (asJson) {
      return c.json({
        doc: result.doc,
        savedAssetId: result.savedAssetId,
        thumbnailId: result.thumbnailId,
        frameAssetId: result.frameAssetId,
        subjectAssetId: result.subjectAssetId,
        pngBase64: result.png.toString("base64"),
      });
    }
    return new Response(new Uint8Array(result.png), {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Content-Length": String(result.png.length),
        "Cache-Control": "no-store",
      },
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return c.json(err("COMPOSE_FAILED", message), 500);
  }
});
