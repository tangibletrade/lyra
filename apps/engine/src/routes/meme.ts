import { Hono } from "hono";
import type { Context } from "hono";
import { getProject, listAssets } from "../db/repo.js";
import { applyOps, ApplyOpsError, type OpSpec } from "../services/apply-ops.js";
import { listSfx, scanSfx, prepareAddSfx } from "../meme/sfx.js";
import {
  crashZoom,
  freezeScratch,
  impactCaption,
  shake,
  planEmphasisZooms,
} from "../meme/moves.js";
import { getPersona } from "../personas/store.js";

/**
 * Wave 17 — meme SFX library + meme-move REST. Mounted at /api.
 *
 *   GET  /api/sfx                       list the scanned data/sfx/ library
 *   POST /api/projects/:id/sfx          drop an SFX audio item at a time
 *   POST /api/projects/:id/meme/:move   run a compound meme move (crashZoom …)
 *
 * All mutations go through the shared `applyOps` service (source kind "ui") so
 * the WS broadcast + version bump happen exactly once, identical to the editor.
 */

export const memeRoute = new Hono();

/* ---------------------------------- SFX ----------------------------------- */

memeRoute.get("/sfx", async (c) => {
  // `refresh=1` forces a re-probe of the folder (e.g. after fetch-sfx.mjs).
  const force = c.req.query("refresh") === "1";
  const sfx = await scanSfx(force);
  return c.json({ sfx, count: sfx.length });
});

memeRoute.post("/projects/:id/sfx", async (c) => {
  const id = c.req.param("id");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  let body: { name?: string; atSeconds?: number; volume?: number } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  if (!body.name || typeof body.name !== "string") {
    return c.json({ error: { code: "INVALID_ARGS", message: "name is required" } }, 400);
  }
  try {
    const prepared = await prepareAddSfx(
      id,
      body.name,
      typeof body.atSeconds === "number" ? body.atSeconds : 0,
      typeof body.volume === "number" ? body.volume : 1,
    );
    const { project, version } = await applyOps(id, [prepared.op as OpSpec], {
      source: { kind: "ui", label: `addSfx:${body.name}` },
    });
    return c.json({
      project,
      version,
      assetId: prepared.assetId,
      sfx: prepared.entry,
      atSeconds: prepared.atSeconds,
    });
  } catch (err) {
    return mapError(c, err);
  }
});

/* ------------------------------- meme moves ------------------------------- */

memeRoute.post("/projects/:id/meme/:move", async (c) => {
  const id = c.req.param("id");
  const move = c.req.param("move");
  const row = await getProject(id);
  if (!row) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  let body: Record<string, unknown> = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    body = {};
  }
  try {
    const result = await runMemeMove(id, row.project, move, body);
    if (result.ops.length === 0) {
      // Nothing to apply (e.g. emphasisZooms with intensity 0) — no version bump.
      return c.json({ applied: false, summary: result.summary, detail: result.detail ?? {} });
    }
    const { project, version } = await applyOps(id, result.ops as OpSpec[], {
      source: { kind: "ui", label: `meme:${move}` },
    });
    return c.json({
      applied: true,
      project,
      version,
      summary: result.summary,
      detail: result.detail ?? {},
    });
  } catch (err) {
    return mapError(c, err);
  }
});

/* -------------------------------- dispatch -------------------------------- */

async function runMemeMove(
  projectId: string,
  project: Awaited<ReturnType<typeof getProject>> extends infer R
    ? R extends { project: infer P }
      ? P
      : never
    : never,
  move: string,
  body: Record<string, unknown>,
): Promise<{ ops: OpSpec[]; summary: string; detail?: Record<string, unknown> }> {
  const num = (v: unknown, d = 0) => (typeof v === "number" ? v : d);
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);

  switch (move) {
    case "crashZoom": {
      const r = await crashZoom(
        project as never,
        {
          itemId: String(body.itemId),
          atSeconds: num(body.atSeconds),
          intensity: body.intensity !== undefined ? num(body.intensity) : undefined,
          boom: typeof body.boom === "boolean" ? body.boom : undefined,
        },
        { projectId },
      );
      return { ops: r.ops as OpSpec[], summary: r.summary, detail: r.detail };
    }
    case "freezeScratch": {
      const r = await freezeScratch(
        project as never,
        {
          itemId: String(body.itemId),
          atSeconds: num(body.atSeconds),
          holdSeconds: body.holdSeconds !== undefined ? num(body.holdSeconds) : undefined,
        },
        { projectId },
      );
      return { ops: r.ops as OpSpec[], summary: r.summary, detail: r.detail };
    }
    case "impactCaption": {
      // Default the accent color from the project's persona style if any.
      let accent = str(body.accentColor);
      const personaId = (project as { personaId?: string }).personaId;
      if (!accent && personaId) {
        const persona = await getPersona(personaId);
        if (persona?.stylePreset) accent = undefined; // style preset applies globally
      }
      const r = impactCaption(project as never, {
        text: String(body.text ?? ""),
        atSeconds: num(body.atSeconds),
        durationSeconds: body.durationSeconds !== undefined ? num(body.durationSeconds) : undefined,
        accentColor: accent,
      });
      return { ops: r.ops as OpSpec[], summary: r.summary, detail: r.detail };
    }
    case "shake": {
      const r = shake(project as never, {
        itemId: String(body.itemId),
        atSeconds: num(body.atSeconds),
        duration: body.duration !== undefined ? num(body.duration) : undefined,
        amplitude: body.amplitude !== undefined ? num(body.amplitude) : undefined,
      });
      return { ops: r.ops as OpSpec[], summary: r.summary, detail: r.detail };
    }
    case "emphasisZooms": {
      const assets = await listAssets(projectId);
      // Cap by the project persona's meme intensity when set.
      let memeIntensity = body.memeIntensity !== undefined ? num(body.memeIntensity) : undefined;
      const personaId = (project as { personaId?: string }).personaId;
      if (memeIntensity === undefined && personaId) {
        const persona = await getPersona(personaId);
        if (persona) memeIntensity = persona.memeIntensity;
      }
      const r = await planEmphasisZooms(project as never, assets, {
        itemId: String(body.itemId),
        maxZooms: body.maxZooms !== undefined ? num(body.maxZooms) : undefined,
        memeIntensity,
      });
      return {
        ops: r.ops as OpSpec[],
        summary: r.summary,
        detail: { words: r.words },
      };
    }
    default:
      throw new ApplyOpsError("UNKNOWN_MOVE", `Unknown meme move: ${move}`, 400);
  }
}

function mapError(c: Context, err: unknown) {
  if (err instanceof ApplyOpsError) {
    return c.json({ error: { code: err.code, message: err.message } }, err.httpStatus as 400);
  }
  const message = err instanceof Error ? err.message : String(err);
  // Surface coded errors (ITEM_NOT_FOUND:, SFX_NOT_FOUND:, …) as 422.
  const code = /^([A-Z_]+):/.exec(message)?.[1] ?? "MEME_FAILED";
  return c.json({ error: { code, message } }, 422);
}
