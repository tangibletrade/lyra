import { Hono } from "hono";
import { getProject } from "../db/repo.js";
import { toAssetJson } from "../media/asset-json.js";
import {
  searchStock,
  importStock,
  stockStatus,
  getStockSettings,
  updateStockSettings,
  NotConfiguredError,
  type StockProvider,
  type StockMediaType,
} from "../media/stock.js";
import { isCloud } from "../auth/context.js";
import {
  getUserSettingsBlob,
  setUserStockKeys,
  resolveUserStockKeys,
} from "../auth/user-settings.js";

/**
 * Wave 15-P2 Stock media routes, mounted at /api.
 *
 *   GET  /api/settings/stock                 → {hasPexelsKey, hasFreesoundKey, …}
 *   POST /api/settings/stock                 → {pexelsKey?, freesoundKey?}
 *   GET  /api/stock/status                   → {pexels, freesound}
 *   GET  /api/stock/search?provider&q&type   → {provider, results[]}  (400 NOT_CONFIGURED)
 *   POST /api/projects/:id/stock/import      → {asset}
 */
export const stockRoute = new Hono();

/* -------------------------------- settings -------------------------------- */

function maskKey(key?: string): string | undefined {
  if (!key) return undefined;
  if (key.length <= 8) return "••••";
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

stockRoute.get("/settings/stock", async (c) => {
  const status = await stockStatus();
  if (isCloud()) {
    // Per-user, encrypted keys. Decrypt only to MASK — never return raw.
    const keys = await resolveUserStockKeys();
    const blob = await getUserSettingsBlob();
    return c.json({
      cloud: true,
      hasPexelsKey: Boolean(blob.stock?.pexelsKeyEnc),
      pexelsKeyMasked: maskKey(keys.pexels),
      hasFreesoundKey: Boolean(blob.stock?.freesoundKeyEnc),
      freesoundKeyMasked: maskKey(keys.freesound),
      pexels: status.pexels,
      freesound: status.freesound,
    });
  }
  const s = await getStockSettings();
  return c.json({
    hasPexelsKey: Boolean(s.pexelsKey),
    pexelsKeyMasked: maskKey(s.pexelsKey),
    hasFreesoundKey: Boolean(s.freesoundKey),
    freesoundKeyMasked: maskKey(s.freesoundKey),
    hasEnvPexels: Boolean(process.env.PEXELS_API_KEY),
    hasEnvFreesound: Boolean(process.env.FREESOUND_API_KEY),
    // Effective availability (settings OR env).
    pexels: status.pexels,
    freesound: status.freesound,
  });
});

stockRoute.post("/settings/stock", async (c) => {
  let body: { pexelsKey?: string; freesoundKey?: string } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  if (isCloud()) {
    await setUserStockKeys(body);
    const keys = await resolveUserStockKeys();
    const status = await stockStatus();
    return c.json({
      ok: true,
      hasPexelsKey: Boolean(keys.pexels),
      pexelsKeyMasked: maskKey(keys.pexels),
      hasFreesoundKey: Boolean(keys.freesound),
      freesoundKeyMasked: maskKey(keys.freesound),
      pexels: status.pexels,
      freesound: status.freesound,
    });
  }
  const next = await updateStockSettings(body);
  const status = await stockStatus();
  return c.json({
    ok: true,
    hasPexelsKey: Boolean(next.pexelsKey),
    pexelsKeyMasked: maskKey(next.pexelsKey),
    hasFreesoundKey: Boolean(next.freesoundKey),
    freesoundKeyMasked: maskKey(next.freesoundKey),
    pexels: status.pexels,
    freesound: status.freesound,
  });
});

stockRoute.get("/stock/status", async (c) => {
  return c.json(await stockStatus());
});

/* --------------------------------- search --------------------------------- */

stockRoute.get("/stock/search", async (c) => {
  const provider = c.req.query("provider") as StockProvider | undefined;
  const q = c.req.query("q") ?? "";
  const type = c.req.query("type") as StockMediaType | undefined;
  const perPage = Number(c.req.query("perPage"));
  if (provider !== "pexels" && provider !== "freesound") {
    return c.json(
      { error: { code: "BAD_REQUEST", message: "provider must be 'pexels' or 'freesound'" } },
      400,
    );
  }
  try {
    const res = await searchStock({
      provider,
      query: q,
      type,
      perPage: Number.isFinite(perPage) ? perPage : undefined,
    });
    return c.json(res);
  } catch (err) {
    if (err instanceof NotConfiguredError) {
      return c.json({ error: { code: err.code, message: err.message } }, 400);
    }
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: { code: "STOCK_SEARCH_FAILED", message } }, 502);
  }
});

/* --------------------------------- import --------------------------------- */

stockRoute.post("/projects/:id/stock/import", async (c) => {
  const projectId = c.req.param("id");
  if (!(await getProject(projectId))) {
    return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  }
  let body: {
    provider?: StockProvider;
    id?: string;
    type?: StockMediaType;
    downloadUrl?: string;
    filename?: string;
    attribution?: string;
    sourceUrl?: string;
    author?: string;
  } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: { code: "INVALID_ARGS", message: "Body must be JSON" } }, 400);
  }
  if (
    (body.provider !== "pexels" && body.provider !== "freesound") ||
    !body.id ||
    !body.type ||
    !body.downloadUrl ||
    !body.filename
  ) {
    return c.json(
      {
        error: {
          code: "INVALID_ARGS",
          message: "provider, id, type, downloadUrl and filename are required",
        },
      },
      400,
    );
  }
  try {
    const asset = await importStock(projectId, {
      provider: body.provider,
      id: body.id,
      type: body.type,
      downloadUrl: body.downloadUrl,
      filename: body.filename,
      attribution: body.attribution ?? "",
      sourceUrl: body.sourceUrl,
      author: body.author,
    });
    return c.json({ asset: toAssetJson(asset) });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: { code: "STOCK_IMPORT_FAILED", message } }, 500);
  }
});
