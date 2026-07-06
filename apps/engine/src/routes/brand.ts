import { Hono } from "hono";
import {
  listBrandKits,
  getBrandKit,
  createBrandKit,
  updateBrandKit,
  deleteBrandKit,
  type NewBrandKit,
  type BrandKitPatch,
} from "../brand/store.js";
import { ingestBrandKit } from "../brand/ingest.js";
import { brandProjectStyle } from "../brand/apply.js";
import { getProject } from "../db/repo.js";
import { applyOps } from "../services/apply-ops.js";

/**
 * M1 — Brand Kit CRUD + ingestion REST. Mounted at /api.
 * Mirrors the engine error convention: { error: { code, message } }.
 * Owner-scoped per H1 (the store scopes every query to currentUserId()).
 */

export const brandRoute = new Hono();

/* --------------------------------- list ----------------------------------- */

brandRoute.get("/brand-kits", async (c) => {
  const kits = await listBrandKits();
  return c.json({ brandKits: kits });
});

brandRoute.get("/brand-kits/:id", async (c) => {
  const kit = await getBrandKit(c.req.param("id"));
  if (!kit) {
    return c.json({ error: { code: "NOT_FOUND", message: "Brand kit not found" } }, 404);
  }
  return c.json({ brandKit: kit });
});

/* -------------------------------- ingest ---------------------------------- */

brandRoute.post("/brand-kits/ingest", async (c) => {
  let body: { url?: string } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  if (typeof body.url !== "string" || !/^https?:\/\//i.test(body.url)) {
    return c.json({ error: { code: "INVALID_ARGS", message: "url (http/https) is required" } }, 400);
  }
  const result = await ingestBrandKit(body.url);
  return c.json(result);
});

/* -------------------------------- create ---------------------------------- */

brandRoute.post("/brand-kits", async (c) => {
  let body: Partial<NewBrandKit> = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  if (typeof body.name !== "string" || !body.name.trim()) {
    return c.json({ error: { code: "INVALID_ARGS", message: "name is required" } }, 400);
  }
  const kit = await createBrandKit(body as NewBrandKit);
  return c.json({ brandKit: kit }, 201);
});

/* -------------------------------- update ---------------------------------- */

brandRoute.patch("/brand-kits/:id", async (c) => {
  const id = c.req.param("id");
  let body: BrandKitPatch = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  const kit = await updateBrandKit(id, body);
  if (!kit) {
    return c.json({ error: { code: "NOT_FOUND", message: "Brand kit not found" } }, 404);
  }
  return c.json({ brandKit: kit });
});

/* --------------------------- attach to project ---------------------------- */

/**
 * Attach (or detach with brandKitId=null) a brand kit to a project. Derives the
 * brand ProjectStyle server-side and applies the setProjectBrandKit op through
 * the shared applyOps service (same path as MCP applyBrandKit), so the browser
 * updates live and the whole project renders on-brand.
 */
brandRoute.post("/projects/:id/brand-kit", async (c) => {
  const projectId = c.req.param("id");
  const row = await getProject(projectId);
  if (!row) {
    return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  }
  let body: { brandKitId?: string | null } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  const brandKitId = body.brandKitId ?? null;
  let style: unknown | null = null;
  if (brandKitId) {
    const kit = await getBrandKit(brandKitId);
    if (!kit) {
      return c.json({ error: { code: "NOT_FOUND", message: "Brand kit not found" } }, 404);
    }
    style = brandProjectStyle(kit);
  }
  try {
    const { version } = await applyOps(
      projectId,
      [{ op: "setProjectBrandKit", args: { brandKitId, style } }],
      { source: { kind: "mcp", label: "attachBrandKit" } },
    );
    return c.json({ ok: true, brandKitId, version });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: { code: "OP_FAILED", message } }, 500);
  }
});

/* -------------------------------- delete ---------------------------------- */

brandRoute.delete("/brand-kits/:id", async (c) => {
  const result = await deleteBrandKit(c.req.param("id"));
  if (result === "not_found") {
    return c.json({ error: { code: "NOT_FOUND", message: "Brand kit not found" } }, 404);
  }
  return c.json({ ok: true });
});
