import { Hono } from "hono";
import type { Context } from "hono";
import {
  emptyProject,
  Project,
  getStylePreset,
  getTemplatePreset,
} from "@lyra/timeline";
import {
  createProject,
  getProject,
  deleteProject,
  listProjects,
  listAssets,
  saveProject,
} from "../db/repo.js";
import { semanticSearch } from "../ai/search.js";
import { buildReferenceReport } from "../ai/reference.js";
import { referenceMoves } from "../ai/reference-moves.js";
import { asTranscript } from "../ai/reference-draft.js";
import { alignPostedToRaw, type RawSource } from "../ai/edit-alignment.js";
import { detectFillers } from "../ai/fillers.js";
import { suggestBroll } from "../ai/broll.js";
import { reframeProject } from "../ai/reframe.js";
import { duckProject } from "../ai/ducking.js";
import { applyOps, ApplyOpsError, type OpSpec } from "../services/apply-ops.js";
import { diagnoseProject, autoFixes, type Diagnosis } from "@lyra/timeline";
import { renderStatus } from "../render/status.js";
import { anchorOf, resyncAnchored } from "@lyra/timeline";
import {
  isPrerenderEnabled,
  setPrerenderEnabled,
  maybePrerender,
} from "../render/prerender.js";
import {
  pushUndoSnapshot,
  clearHistory,
  undoProject,
  redoProject,
} from "../services/history.js";
import {
  listCheckpoints,
  createCheckpoint,
  restoreCheckpoint,
  deleteCheckpoint,
  deleteProjectCheckpoints,
  getHistory,
  CheckpointError,
} from "../services/checkpoints.js";
import { deleteProjectThumbnails } from "../services/thumbnails.js";
import { deleteProjectReviews } from "../services/reviews.js";
import {
  saveProjectAsTemplate,
  listUserTemplates,
  getUserTemplate,
  deleteUserTemplate,
  projectFromSkeleton,
} from "../services/templates.js";
import { broadcast } from "../ws.js";
import { toAssetJson } from "../media/asset-json.js";
import { nanoid } from "nanoid";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { MEDIA_DIR } from "../paths.js";

/**
 * Project CRUD + the single mutation entry point (`/ops`, `/ops/batch`).
 */

export const projectsRoute = new Hono();

/* ------------------------------ list / create ----------------------------- */

projectsRoute.get("/", async (c) => {
  const summaries = await listProjects();
  return c.json(summaries);
});

projectsRoute.post("/", async (c) => {
  let body: {
    name?: string;
    width?: number;
    height?: number;
    fps?: number;
    /** Optional template preset name → seeds canvas (width/height/fps). */
    template?: string;
    /** Optional style preset name → seeds project.style. */
    styleName?: string;
    /**
     * Wave 16-Q2: create from a saved USER template — rebuilds the stored
     * skeleton (structure/style/canvas) with empty media slots. Takes
     * precedence over template/styleName when present.
     */
    userTemplateId?: string;
  } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  const id = `proj_${nanoid(10)}`;

  // Wave 16-Q2: create-from-user-template. Rebuild the skeleton into a valid
  // doc with empty placeholder slots; explicit width/height/fps still override.
  if (body.userTemplateId) {
    const tpl = await getUserTemplate(body.userTemplateId);
    if (!tpl) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Template not found" } },
        404,
      );
    }
    const built = projectFromSkeleton(
      tpl.skeleton,
      id,
      body.name ?? tpl.name,
    );
    const project = Project.parse({
      ...built.project,
      width: body.width ?? built.project.width,
      height: body.height ?? built.project.height,
      fps: body.fps ?? built.project.fps,
    });
    await createProject(project);
    return c.json(
      { project, fromTemplate: tpl.id, slotCount: built.slotCount },
      201,
    );
  }

  const base = emptyProject(id, body.name ?? "Untitled");

  // A named template seeds the canvas; explicit width/height/fps override it.
  const tmpl = body.template ? getTemplatePreset(body.template) : undefined;
  const canvas = tmpl?.canvas;

  // A named style preset seeds project.style (minus the description field).
  let style: Project["style"];
  if (body.styleName) {
    const s = getStylePreset(body.styleName);
    if (s) {
      const { description: _d, ...rest } = s;
      void _d;
      style = rest;
    }
  }

  const project = Project.parse({
    ...base,
    width: body.width ?? canvas?.width ?? base.width,
    height: body.height ?? canvas?.height ?? base.height,
    fps: body.fps ?? canvas?.fps ?? base.fps,
    ...(tmpl ? { template: tmpl.name } : {}),
    ...(style ? { style } : {}),
  });
  await createProject(project);
  return c.json({ project }, 201);
});

/* ------------------------------ get / delete ------------------------------ */

projectsRoute.get("/:id", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const assets = (await listAssets(id)).map(toAssetJson);
  return c.json({ project: row.project, version: row.version, assets });
});

/* ------------------------------ search ------------------------------------ */

/**
 * Semantic footage search (same path the `searchProjectAssets` MCP tool uses).
 * Powers the AssetPanel search box. `q` is the query; optional `limit`.
 */
projectsRoute.get("/:id/search", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const q = (c.req.query("q") ?? "").trim();
  if (!q) return c.json({ query: "", mode: "semantic", results: [], count: 0 });
  const limitRaw = Number(c.req.query("limit"));
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 50) : 12;
  const assets = await listAssets(id);
  const { results, mode } = await semanticSearch(q, assets, limit);
  return c.json({ query: q, mode, results, count: results.length });
});

/* ------------------------ reference style report -------------------------- */

/**
 * Reference-video style report passthrough for the Reference tab. Reports on
 * the project's reference asset (or the `assetId` query param if given).
 */
projectsRoute.get("/:id/reference-report", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const targetId =
    c.req.query("assetId") ??
    (row.project as { referenceAssetId?: string }).referenceAssetId;
  if (!targetId) {
    return c.json({ error: { code: "NO_REFERENCE", message: "No reference set" } }, 404);
  }
  const assets = await listAssets(id);
  const asset = assets.find((a) => a.id === targetId);
  if (!asset) return c.json({ error: { code: "NOT_FOUND", message: "Asset not found" } }, 404);
  return c.json(buildReferenceReport(asset));
});

/**
 * Reference edit's tricks — jump-cut cadence, beat-synced cuts, freeze
 * frames, and the punch-in settings that match it (ai/reference-moves.ts).
 * Same asset resolution / 404s as /reference-report.
 */
projectsRoute.get("/:id/reference-moves", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const targetId =
    c.req.query("assetId") ??
    (row.project as { referenceAssetId?: string }).referenceAssetId;
  if (!targetId) {
    return c.json({ error: { code: "NO_REFERENCE", message: "No reference set" } }, 404);
  }
  const assets = await listAssets(id);
  const asset = assets.find((a) => a.id === targetId);
  if (!asset) return c.json({ error: { code: "NOT_FOUND", message: "Asset not found" } }, 404);
  const profile = await referenceMoves(asset);
  return c.json({ assetId: asset.id, profile });
});

/**
 * "Learn from my editing" — aligns the project's posted reference transcript
 * back onto its raw (non-reference) footage transcripts. 404s when the
 * project has no reference asset, or when neither the reference nor at least
 * one raw video clip has been transcribed yet.
 */
projectsRoute.get("/:id/edit-alignment", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);

  const referenceAssetId = (row.project as { referenceAssetId?: string }).referenceAssetId;
  if (!referenceAssetId) {
    return c.json({ error: { code: "NO_REFERENCE", message: "No reference set" } }, 404);
  }
  const assets = await listAssets(id);
  const referenceAsset = assets.find((a) => a.id === referenceAssetId);
  const postedTranscript = referenceAsset ? asTranscript(referenceAsset.transcript) : undefined;

  const rawAssets = assets.filter(
    (a) => a.id !== referenceAssetId && a.kind === "video" && asTranscript(a.transcript),
  );
  if (!postedTranscript || !rawAssets.length) {
    return c.json({ error: { code: "NO_TRANSCRIPT", message: "Reference or raw footage not transcribed yet" } }, 404);
  }

  const ordered = [...rawAssets].sort((a, b) => {
    if (a.recordedAt && b.recordedAt) return a.recordedAt < b.recordedAt ? -1 : a.recordedAt > b.recordedAt ? 1 : 0;
    if (a.recordedAt) return -1;
    if (b.recordedAt) return 1;
    return 0;
  });
  const rawSources: RawSource[] = ordered.map((a, i) => ({
    assetId: a.id,
    filename: a.filename,
    order: i,
    transcript: asTranscript(a.transcript)!,
  }));
  const alignment = alignPostedToRaw(rawSources, postedTranscript);
  return c.json({ alignment, referenceAssetId, rawAssetIds: ordered.map((a) => a.id) });
});

projectsRoute.delete("/:id", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  await deleteProject(id);
  clearHistory(id);
  await deleteProjectCheckpoints(id).catch(() => {});
  await deleteProjectThumbnails(id).catch(() => {});
  await deleteProjectReviews(id).catch(() => {});
  // Also remove the project's on-disk media (originals/proxies/thumbs/etc.)
  // so deleting a project doesn't leak files under data/media/<projectId>/.
  await rm(resolve(MEDIA_DIR, id), { recursive: true, force: true }).catch(
    () => {},
  );
  return c.json({ ok: true });
});

/* --------------------------- rename / duplicate --------------------------- */

/** Minimal additive rename: PATCH {name} → updated doc, version bump, WS. */
projectsRoute.patch("/:id", async (c) => {
  const id = c.req.param("id");
  let body: { name?: unknown } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) {
    return c.json({ error: { code: "INVALID_ARGS", message: "Missing name" } }, 400);
  }
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);

  pushUndoSnapshot(id, row.project);
  const version = row.version + 1;
  const project = { ...row.project, name, version };
  await saveProject(project);
  broadcast(id, {
    type: "project:update",
    projectId: id,
    version,
    project,
    source: { kind: "ui" },
    ops: [{ op: "renameProject", itemIds: [] }],
  });
  return c.json({ project, version });
});

/** Duplicate the timeline doc into a new project. Assets are NOT copied. */
projectsRoute.post("/:id/duplicate", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);

  const newId = `proj_${nanoid(10)}`;
  const project = Project.parse({
    ...row.project,
    id: newId,
    name: `${row.project.name} copy`,
    version: 0,
  });
  await createProject(project);
  return c.json({ project }, 201);
});

/* ------------------------------ user templates ---------------------------- */

/**
 * Wave 16-Q2: save this project as a reusable USER template. Body {name,
 * description?}. Stores a doc skeleton — items stripped of assetIds → empty
 * placeholder slots keeping kind/duration/position/style; project style,
 * template (format) and canvas dims are kept. Assets never travel.
 */
projectsRoute.post("/:id/save-as-template", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  let body: { name?: unknown; description?: unknown } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) {
    return c.json({ error: { code: "INVALID_ARGS", message: "Missing name" } }, 400);
  }
  const description = typeof body.description === "string" ? body.description : "";
  const template = await saveProjectAsTemplate(row.project, name, description);
  return c.json({ template }, 201);
});

/** List saved user templates (summaries — no skeleton payload). */
projectsRoute.get("/templates/mine", async (c) => {
  const templates = await listUserTemplates();
  return c.json({ templates });
});

/** Delete a saved user template. */
projectsRoute.delete("/templates/:templateId", async (c) => {
  const templateId = c.req.param("templateId");
  const ok = await deleteUserTemplate(templateId);
  if (!ok) {
    return c.json(
      { error: { code: "NOT_FOUND", message: "Template not found" } },
      404,
    );
  }
  return c.json({ ok: true });
});

/* ------------------------------ undo / redo ------------------------------- */

projectsRoute.post("/:id/undo", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const res = await undoProject(id, { kind: "ui" });
  if (!res) {
    return c.json({ error: { code: "NOTHING_TO_UNDO", message: "Nothing to undo" } }, 409);
  }
  return c.json({ project: res.project, version: res.version });
});

projectsRoute.post("/:id/redo", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const res = await redoProject(id, { kind: "ui" });
  if (!res) {
    return c.json({ error: { code: "NOTHING_TO_REDO", message: "Nothing to redo" } }, 409);
  }
  return c.json({ project: res.project, version: res.version });
});

/* --------------------------- checkpoints / history ------------------------- */

/** List checkpoints (metadata only — docs never leave the engine here). */
projectsRoute.get("/:id/checkpoints", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const checkpoints = await listCheckpoints(id);
  return c.json({ checkpoints });
});

/** Manual save: POST {name?} → new checkpoint of the current doc. */
projectsRoute.post("/:id/checkpoints", async (c) => {
  const id = c.req.param("id");
  let body: { name?: unknown } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  const name = typeof body.name === "string" ? body.name : undefined;
  const checkpoint = await createCheckpoint(id, name);
  if (!checkpoint) {
    return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  }
  return c.json({ checkpoint }, 201);
});

/**
 * Restore a checkpoint. The current state is auto-checkpointed first ("Before
 * restore"), then the doc is replaced, version bumped, and WS fires.
 */
projectsRoute.post("/:id/checkpoints/:chkId/restore", async (c) => {
  const id = c.req.param("id");
  const chkId = c.req.param("chkId");
  try {
    const res = await restoreCheckpoint(id, chkId, { kind: "ui" });
    return c.json({
      project: res.project,
      version: res.version,
      preRestoreCheckpoint: res.preRestoreCheckpoint,
    });
  } catch (err) {
    if (err instanceof CheckpointError) {
      return c.json(
        { error: { code: err.code, message: err.message } },
        err.httpStatus as 404,
      );
    }
    throw err;
  }
});

projectsRoute.delete("/:id/checkpoints/:chkId", async (c) => {
  const id = c.req.param("id");
  const chkId = c.req.param("chkId");
  const ok = await deleteCheckpoint(id, chkId);
  if (!ok) {
    return c.json(
      { error: { code: "CHECKPOINT_NOT_FOUND", message: `Checkpoint not found: ${chkId}` } },
      404,
    );
  }
  return c.json({ ok: true });
});

/** Recent op_log entries merged with checkpoint markers, newest first (≤100). */
projectsRoute.get("/:id/history", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const entries = await getHistory(id);
  return c.json({ entries });
});

/* --------------------------------- ops ------------------------------------ */

/**
 * Apply a list of ops atomically via the shared `applyOps` service (the same
 * path MCP tools use), mapping `ApplyOpsError` to the HTTP status it carries.
 */
async function runOps(c: Context, id: string, specs: OpSpec[]) {
  try {
    const { project, version } = await applyOps(id, specs, {
      source: { kind: "ui" },
    });
    return c.json({ project, version });
  } catch (err) {
    if (err instanceof ApplyOpsError) {
      return c.json(
        { error: { code: err.code, message: err.message } },
        err.httpStatus as 400 | 404 | 422,
      );
    }
    throw err;
  }
}

projectsRoute.post("/:id/ops", async (c) => {
  const id = c.req.param("id");
  let body: OpSpec | null = null;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  if (!body || typeof body.op !== "string") {
    return c.json({ error: { code: "INVALID_ARGS", message: "Missing op" } }, 400);
  }
  return runOps(c, id, [{ op: body.op, args: body.args }]);
});

projectsRoute.post("/:id/ops/batch", async (c) => {
  const id = c.req.param("id");
  let body: { ops?: OpSpec[] } | null = null;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  if (!body || !Array.isArray(body.ops)) {
    return c.json({ error: { code: "INVALID_ARGS", message: "Missing ops array" } }, 400);
  }
  return runOps(c, id, body.ops);
});

/* ------------------------------ text-based cut ----------------------------- */

/**
 * Cut a span of TIME out of the edit and close the hole, everywhere.
 *
 * This is the primitive behind transcript editing: the client knows which words
 * a user selected and the timeline seconds they occupy, and this removes that
 * span from every track at once — picture, captions and cutaways together.
 *
 * Deleting on one track alone is what makes an edit drift: the footage moves
 * and the captions written for it do not. `rippleGap` handles the awkward
 * cases (items straddling the cut, captions whose words carry absolute
 * timeline seconds) that were each discovered the hard way.
 *
 * Body: `{ ranges: [{ start, end }, ...] }`, in timeline seconds.
 *
 * Ranges are applied LAST-FIRST so earlier ones keep the coordinates the caller
 * measured; applying front-to-back would shift every later range by the length
 * of the ones already removed.
 */
projectsRoute.post("/:id/cut-range", async (c) => {
  const id = c.req.param("id");
  if (!(await getProject(id))) {
    return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  }
  let body: { ranges?: Array<{ start?: unknown; end?: unknown }> } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  const ranges = (body.ranges ?? [])
    .map((r) => ({ start: Number(r.start), end: Number(r.end) }))
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
    .sort((a, b) => a.start - b.start);
  if (ranges.length === 0) {
    return c.json({ error: { code: "INVALID_ARGS", message: "ranges must contain at least one {start,end}" } }, 400);
  }
  // Merge overlaps first: two ranges that touch would otherwise have the second
  // one's coordinates invalidated by the first removal.
  const merged: Array<{ start: number; end: number }> = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end + 1e-6) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }
  const ops: OpSpec[] = merged
    .slice()
    .reverse()
    .map((r) => ({ op: "rippleGap", args: { start: r.start, end: r.end } }));
  return runOps(c, id, ops);
});

/* --------------------------------- anchors --------------------------------- */

/**
 * Pin overlays to the footage they annotate.
 *
 * An overlay knows only a timeline second, so every move or retime of the
 * picture underneath silently desynchronises it — a price card drifts onto a
 * different dish, a caption onto different words. Anchoring records what each
 * overlay is ABOUT, in source time, so it can be put back automatically.
 */
projectsRoute.post("/:id/anchors/pin", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const body = (await c.req.json().catch(() => ({}))) as { itemIds?: string[] };
  const wanted = new Set(body.itemIds ?? []);
  const ops: OpSpec[] = [];
  for (const track of row.project.tracks) {
    if (track.kind === "video") continue;
    for (const item of track.items) {
      if (wanted.size > 0 && !wanted.has(item.id)) continue;
      const a = anchorOf(row.project, item);
      if (a) ops.push({ op: "editItemProperties", args: { itemId: item.id, patch: { anchor: a } } });
    }
  }
  if (ops.length === 0) return c.json({ pinned: 0 });
  const res = await applyOps(id, ops, { source: { kind: "ui", label: "anchors/pin" } });
  return c.json({ pinned: ops.length, version: res.version });
});

/** Where anchored overlays SHOULD sit, given the current cut. Read-only. */
projectsRoute.get("/:id/anchors/drift", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  return c.json(resyncAnchored(row.project));
});

/** Put every anchored overlay back onto the footage it belongs to. */
projectsRoute.post("/:id/anchors/resync", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const { moves, orphaned } = resyncAnchored(row.project);
  if (moves.length === 0) return c.json({ moved: 0, orphaned });
  const ops: OpSpec[] = moves.map((m) => ({ op: "moveItem", args: { itemId: m.itemId, start: m.to } }));
  const res = await applyOps(id, ops, { source: { kind: "ui", label: "anchors/resync" } });
  return c.json({ moved: moves.length, moves, orphaned, version: res.version });
});

/* ------------------------------- render state ------------------------------ */

/**
 * Which frames the last render still covers, and which the next one owes.
 *
 * Drives the strip above the timeline. Cheap enough to call on every edit: it
 * is a hash-compare of two in-memory documents, no I/O beyond reading the
 * cache record.
 */
projectsRoute.get("/:id/render-status", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const kind = c.req.query("kind") ?? "overlay";
  return c.json({
    ...renderStatus(id, row.project, { kind }),
    prerenderEnabled: isPrerenderEnabled(id),
  });
});

/** Turn idle pre-rendering on or off for this project. */
projectsRoute.post("/:id/prerender", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const body = (await c.req.json().catch(() => ({}))) as { enabled?: boolean };
  setPrerenderEnabled(id, body.enabled === true);
  return c.json({ enabled: isPrerenderEnabled(id) });
});

/** Run a pre-render now rather than waiting for the idle window. */
projectsRoute.post("/:id/prerender/run", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  return c.json(await maybePrerender(id, { force: true }));
});

/* --------------------------------- diagnose -------------------------------- */

/**
 * Report document states that render plausibly and are wrong.
 *
 * Every check behind this shipped a broken file at least once and was invisible
 * in the editor: captions whose words drifted out of their own window and
 * rendered blank, clips on screen for a third of their timeline length because
 * a later one covered them, holes in the picture track. They are cheap to
 * detect and expensive to notice by eye, which is exactly the trade a check
 * should take.
 *
 * Read-only. `?fix=1` applies the findings marked safe — those whose repair is
 * provably invisible, like re-syncing caption words to the box they already
 * occupy. Anything requiring judgement (closing a gap moves the rest of the
 * video; deleting a 5-frame clip is a taste call) is reported with its fix
 * attached but never applied unattended.
 */
projectsRoute.get("/:id/diagnose", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const findings = diagnoseProject(row.project, { fps: row.project.fps });
  return c.json({
    findings,
    errors: findings.filter((f: Diagnosis) => f.severity === "error").length,
    warnings: findings.filter((f: Diagnosis) => f.severity === "warn").length,
    autoFixable: findings.filter((f: Diagnosis) => f.autoFixable).length,
  });
});

projectsRoute.post("/:id/diagnose/fix", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const findings = diagnoseProject(row.project, { fps: row.project.fps });
  const ops = autoFixes(findings);
  if (ops.length === 0) {
    return c.json({ applied: 0, findings, message: "Nothing safe to fix automatically." });
  }
  return runOps(c, id, ops as OpSpec[]);
});

/* ------------------------------ detect fillers ---------------------------- */

/**
 * Filler-word + dead-air detection over the placed timeline transcripts (Wave
 * 12T). Thin REST wrapper around the same `detectFillers` service the MCP
 * `detectFillers` tool uses, so the "Clean up speech" UI does not depend on
 * MCP. Read-only: it computes ranges (timeline seconds) but applies nothing —
 * the client composes `removeRanges`/`moveItem` batches from the returned hits.
 */
projectsRoute.post("/:id/detect-fillers", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) {
    return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  }
  let body: { startSeconds?: number; endSeconds?: number } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  const assets = await listAssets(id);
  const hits = detectFillers(row.project, assets, {
    start: typeof body.startSeconds === "number" ? body.startSeconds : undefined,
    end: typeof body.endSeconds === "number" ? body.endSeconds : undefined,
  });
  const fillers = hits.filter((h) => h.kind === "filler").length;
  const silences = hits.filter((h) => h.kind === "silence").length;
  return c.json({ count: hits.length, fillers, silences, hits });
});

/* ------------------------------ b-roll (16-Q1) ---------------------------- */

/**
 * AI b-roll suggestions (Wave 16-Q1): for a chosen video item's transcript
 * utterances, rank library assets to overlay as b-roll. Body: {itemId,
 * perUtterance?}. Read-only (no mutation) — the UI/agent places the picks via
 * addMedia. Same service the MCP `suggestBroll` tool uses.
 */
projectsRoute.post("/:id/suggest-broll", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) {
    return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  }
  let body: { itemId?: string; perUtterance?: number } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  if (!body.itemId || typeof body.itemId !== "string") {
    return c.json(
      { error: { code: "INVALID_ARGS", message: "itemId is required" } },
      400,
    );
  }
  const perUtterance =
    typeof body.perUtterance === "number" && body.perUtterance > 0
      ? Math.min(Math.floor(body.perUtterance), 12)
      : 4;
  try {
    const assets = await listAssets(id);
    const result = await suggestBroll(row.project, assets, body.itemId, perUtterance);
    return c.json(result);
  } catch (err) {
    return c.json(
      {
        error: {
          code: "BROLL_FAILED",
          message: err instanceof Error ? err.message : "b-roll suggestion failed",
        },
      },
      500,
    );
  }
});

/* -------------------------------- reframe --------------------------------- */

/**
 * Auto-reframe (Wave 13R): retarget the placed video items onto the target
 * canvas (typically after a resizeCanvas to a new aspect), keeping the subject
 * in frame via per-item transform keyframes. Non-destructive: a "Before
 * auto-reframe" checkpoint is created before the ops land. Same service the
 * MCP `autoReframe` tool uses. Body: {targetWidth, targetHeight, itemIds?}.
 */
projectsRoute.post("/:id/reframe", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) {
    return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  }
  let body: {
    targetWidth?: number;
    targetHeight?: number;
    itemIds?: string[];
    forceFallback?: boolean;
  } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  const targetWidth = Number(body.targetWidth ?? row.project.width);
  const targetHeight = Number(body.targetHeight ?? row.project.height);
  if (
    !Number.isFinite(targetWidth) ||
    !Number.isFinite(targetHeight) ||
    targetWidth <= 0 ||
    targetHeight <= 0
  ) {
    return c.json(
      { error: { code: "INVALID_ARGS", message: "targetWidth/targetHeight must be positive" } },
      400,
    );
  }
  try {
    const result = await reframeProject(id, {
      targetWidth,
      targetHeight,
      itemIds: Array.isArray(body.itemIds) ? body.itemIds : undefined,
      forceFallback: body.forceFallback === true,
      source: { kind: "ui", label: "auto-reframe" },
    });
    return c.json(result);
  } catch (err) {
    if (err instanceof ApplyOpsError) {
      return c.json({ error: { code: err.code, message: err.message } }, err.httpStatus as 400);
    }
    return c.json(
      {
        error: {
          code: "REFRAME_FAILED",
          message: err instanceof Error ? err.message : "reframe failed",
        },
      },
      500,
    );
  }
});

/* --------------------------------- ducking -------------------------------- */

/**
 * Auto-ducking (Wave 15-P1): lower music/audio-bed items under speech. Finds
 * speech spans from transcript word times (padded + merged), then writes
 * `volume` keyframes on overlapping audio items dipping them to `duckTo` with
 * 80ms ramps, restoring in gaps > 600ms. Non-destructive: a "Before
 * auto-ducking" checkpoint is created before the ops land. Same service the MCP
 * `duckMusic` tool uses. Body: {targetItemIds?, duckTo?, padding?}.
 */
projectsRoute.post("/:id/duck", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) {
    return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  }
  let body: {
    targetItemIds?: string[];
    duckTo?: number;
    padding?: number;
    restoreGap?: number;
  } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  try {
    const result = await duckProject(id, {
      targetItemIds: Array.isArray(body.targetItemIds) ? body.targetItemIds : undefined,
      duckTo: typeof body.duckTo === "number" ? body.duckTo : undefined,
      padding: typeof body.padding === "number" ? body.padding : undefined,
      restoreGap: typeof body.restoreGap === "number" ? body.restoreGap : undefined,
      source: { kind: "ui", label: "auto-duck" },
    });
    return c.json(result);
  } catch (err) {
    if (err instanceof ApplyOpsError) {
      return c.json({ error: { code: err.code, message: err.message } }, err.httpStatus as 400);
    }
    return c.json(
      {
        error: {
          code: "DUCK_FAILED",
          message: err instanceof Error ? err.message : "ducking failed",
        },
      },
      500,
    );
  }
});
