import { getClient } from "../db/client.js";
import { ingestAssetBytes } from "./assets.js";
import { updateAsset, getAsset, type AssetMeta } from "../db/repo.js";
import { broadcast } from "../ws.js";
import { toAssetJson } from "./asset-json.js";
import { isCloud } from "../auth/context.js";
import { resolveUserStockKeys } from "../auth/user-settings.js";

/**
 * 15-P2 Stock media. Two providers:
 *   - Pexels    (video + photo)   — key: PEXELS_API_KEY / settings.pexelsKey
 *   - Freesound (audio / SFX)     — key: FREESOUND_API_KEY / settings.freesoundKey
 *
 * In LOCAL mode keys live in the generic `settings` table under the `stock` key
 * (same table chat settings use). In CLOUD mode (Wave H2) keys are PER-USER,
 * encrypted at rest on the user row (`settings_json.stock.*Enc`) — resolved via
 * resolveUserStockKeys(). Missing key → NOT_CONFIGURED, so the UI/agent can show
 * a clean empty-state without exploding.
 *
 * Provider HTTP goes through the module-level `stockFetch` indirection so tests
 * can inject a mock without real keys / network (see setStockFetch).
 */

/* --------------------------------- settings ------------------------------- */

export interface StockSettings {
  pexelsKey?: string;
  freesoundKey?: string;
}

const SETTINGS_KEY = "stock";

export async function getStockSettings(): Promise<StockSettings> {
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT value FROM settings WHERE key = ?`,
    args: [SETTINGS_KEY],
  });
  const row = res.rows[0];
  if (!row) return {};
  try {
    return JSON.parse(String(row.value)) as StockSettings;
  } catch {
    return {};
  }
}

/** Merge a partial patch onto the stored stock settings (empty string clears). */
export async function updateStockSettings(
  patch: StockSettings,
): Promise<StockSettings> {
  const current = await getStockSettings();
  const next: StockSettings = { ...current };
  for (const k of ["pexelsKey", "freesoundKey"] as const) {
    if (k in patch) {
      const v = patch[k];
      if (v === undefined || v === "") delete next[k];
      else next[k] = v;
    }
  }
  const db = getClient();
  await db.execute({
    sql: `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    args: [SETTINGS_KEY, JSON.stringify(next), Date.now()],
  });
  return next;
}

/**
 * Resolve the effective provider keys for the current request.
 *   - Cloud ON: the current user's per-user keys (per-user → shared env if
 *     LYRA_SHARED_AI=1); the global `settings` table is NOT consulted.
 *   - Cloud OFF: global stock settings → env.
 */
async function resolveKeys(): Promise<{ pexels?: string; freesound?: string }> {
  if (isCloud()) return resolveUserStockKeys();
  const s = await getStockSettings();
  return {
    pexels: s.pexelsKey || process.env.PEXELS_API_KEY || undefined,
    freesound: s.freesoundKey || process.env.FREESOUND_API_KEY || undefined,
  };
}

/* ------------------------------ fetch injection --------------------------- */

export type StockFetch = typeof fetch;
let _stockFetch: StockFetch = ((...args: Parameters<typeof fetch>) =>
  fetch(...args)) as StockFetch;

/** Test hook: inject a mock fetch (verify search→import without real keys). */
export function setStockFetch(f: StockFetch | null): void {
  _stockFetch = f ?? (((...args: Parameters<typeof fetch>) => fetch(...args)) as StockFetch);
}

export class NotConfiguredError extends Error {
  code = "NOT_CONFIGURED";
  constructor(provider: string) {
    super(
      `NOT_CONFIGURED: No API key for ${provider}. Add one in Chat settings → Integrations (or set the env var).`,
    );
    this.name = "NotConfiguredError";
  }
}

/* --------------------------------- types ---------------------------------- */

export type StockProvider = "pexels" | "freesound";
export type StockMediaType = "video" | "photo" | "audio";

export interface StockResult {
  provider: StockProvider;
  /** Provider-native id (string form). */
  id: string;
  type: StockMediaType;
  /** Display title / description. */
  title: string;
  /** Preview thumbnail URL (image; audio uses a waveform/spectrogram if any). */
  thumbUrl?: string;
  /** Preview media URL for in-panel audition (small video / mp3 preview). */
  previewUrl?: string;
  /** Best download URL for import (highest reasonable quality). */
  downloadUrl: string;
  /** Suggested filename incl. extension. */
  filename: string;
  duration?: number;
  width?: number;
  height?: number;
  author?: string;
  authorUrl?: string;
  /** Human-readable attribution string, stored on the imported asset's meta. */
  attribution: string;
  /** Source page URL. */
  sourceUrl?: string;
}

export interface StockSearchResponse {
  provider: StockProvider;
  query: string;
  configured: boolean;
  results: StockResult[];
}

/* --------------------------------- Pexels --------------------------------- */

interface PexelsVideoFile {
  id: number;
  quality: string;
  width: number | null;
  height: number | null;
  link: string;
  file_type?: string;
}
interface PexelsVideo {
  id: number;
  width: number;
  height: number;
  duration: number;
  url: string;
  user?: { name: string; url: string };
  image?: string;
  video_files: PexelsVideoFile[];
}
interface PexelsPhotoSrc {
  original: string;
  large2x?: string;
  large?: string;
  medium?: string;
  tiny?: string;
}
interface PexelsPhoto {
  id: number;
  width: number;
  height: number;
  url: string;
  alt?: string;
  photographer?: string;
  photographer_url?: string;
  src: PexelsPhotoSrc;
}

/** Pick the best-quality mp4 ≤ 1920 wide (fallback: highest available). */
function bestPexelsVideoFile(files: PexelsVideoFile[]): PexelsVideoFile | null {
  const mp4 = files.filter(
    (f) => (f.file_type ?? "").includes("mp4") || f.link.includes(".mp4"),
  );
  const pool = mp4.length ? mp4 : files;
  if (pool.length === 0) return null;
  const withArea = pool.map((f) => ({
    f,
    w: f.width ?? 0,
    area: (f.width ?? 0) * (f.height ?? 0),
  }));
  // Prefer the largest file ≤ 1920w; else the smallest of the too-large ones.
  const under = withArea.filter((x) => x.w <= 1920).sort((a, b) => b.area - a.area);
  if (under.length) return under[0]!.f;
  return withArea.sort((a, b) => a.area - b.area)[0]!.f;
}

async function searchPexels(
  query: string,
  type: "video" | "photo",
  key: string,
  perPage: number,
): Promise<StockResult[]> {
  const endpoint =
    type === "video"
      ? `https://api.pexels.com/videos/search?query=${encodeURIComponent(query)}&per_page=${perPage}`
      : `https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=${perPage}`;
  const res = await _stockFetch(endpoint, { headers: { Authorization: key } });
  if (!res.ok) {
    throw new Error(`Pexels ${type} search failed: ${res.status} ${res.statusText}`);
  }
  const data = (await res.json()) as { videos?: PexelsVideo[]; photos?: PexelsPhoto[] };

  if (type === "video") {
    const vids = data.videos ?? [];
    const out: StockResult[] = [];
    for (const v of vids) {
      const file = bestPexelsVideoFile(v.video_files ?? []);
      if (!file) continue;
      const author = v.user?.name;
      out.push({
        provider: "pexels",
        id: String(v.id),
        type: "video",
        title: v.url.split("/").filter(Boolean).pop()?.replace(/-/g, " ") ?? `Pexels ${v.id}`,
        thumbUrl: v.image,
        previewUrl: file.link,
        downloadUrl: file.link,
        filename: `pexels-${v.id}.mp4`,
        duration: v.duration,
        width: file.width ?? v.width,
        height: file.height ?? v.height,
        author,
        authorUrl: v.user?.url,
        attribution: `Video by ${author ?? "Pexels"} on Pexels (${v.url})`,
        sourceUrl: v.url,
      });
    }
    return out;
  }

  const photos = data.photos ?? [];
  return photos.map((p) => {
    const dl = p.src.large2x ?? p.src.original ?? p.src.large ?? p.src.medium ?? "";
    return {
      provider: "pexels" as const,
      id: String(p.id),
      type: "photo" as const,
      title: p.alt || `Pexels photo ${p.id}`,
      thumbUrl: p.src.tiny ?? p.src.medium,
      previewUrl: p.src.medium ?? dl,
      downloadUrl: dl,
      filename: `pexels-${p.id}.jpg`,
      width: p.width,
      height: p.height,
      author: p.photographer,
      authorUrl: p.photographer_url,
      attribution: `Photo by ${p.photographer ?? "Pexels"} on Pexels (${p.url})`,
      sourceUrl: p.url,
    };
  });
}

/* -------------------------------- Freesound ------------------------------- */

interface FreesoundSound {
  id: number;
  name: string;
  username: string;
  duration: number;
  url: string;
  license?: string;
  previews?: { "preview-hq-mp3"?: string; "preview-lq-mp3"?: string };
  images?: { waveform_m?: string; spectral_m?: string };
}

async function searchFreesound(
  query: string,
  key: string,
  perPage: number,
): Promise<StockResult[]> {
  const fields = "id,name,username,duration,url,license,previews,images";
  const endpoint =
    `https://freesound.org/apiv2/search/text/?query=${encodeURIComponent(query)}` +
    `&page_size=${perPage}&fields=${encodeURIComponent(fields)}&token=${encodeURIComponent(key)}`;
  const res = await _stockFetch(endpoint);
  if (!res.ok) {
    throw new Error(`Freesound search failed: ${res.status} ${res.statusText}`);
  }
  const data = (await res.json()) as { results?: FreesoundSound[] };
  const sounds = data.results ?? [];
  const out: StockResult[] = [];
  for (const s of sounds) {
    // The full-quality download needs OAuth; the HQ mp3 preview is
    // token-authenticated and CC-licensed — use it as the import source.
    const dl = s.previews?.["preview-hq-mp3"] ?? s.previews?.["preview-lq-mp3"];
    if (!dl) continue;
    const attribution =
      `"${s.name}" by ${s.username} on Freesound` +
      (s.license ? ` (${s.license})` : "") +
      ` (${s.url})`;
    out.push({
      provider: "freesound",
      id: String(s.id),
      type: "audio",
      title: s.name,
      thumbUrl: s.images?.waveform_m,
      previewUrl: dl,
      downloadUrl: dl,
      filename: `freesound-${s.id}.mp3`,
      duration: s.duration,
      author: s.username,
      attribution,
      sourceUrl: s.url,
    });
  }
  return out;
}

/* --------------------------------- search --------------------------------- */

/** Which providers are configured (for empty-state / UI enablement). */
export async function stockStatus(): Promise<{
  pexels: boolean;
  freesound: boolean;
}> {
  const keys = await resolveKeys();
  return { pexels: Boolean(keys.pexels), freesound: Boolean(keys.freesound) };
}

export interface StockSearchParams {
  provider: StockProvider;
  query: string;
  /** For pexels: which media type. Defaults to "video". */
  type?: StockMediaType;
  perPage?: number;
}

/**
 * Search a provider. Throws NotConfiguredError when the key is missing so the
 * caller can render a clean "add a key" empty state.
 */
export async function searchStock(
  params: StockSearchParams,
): Promise<StockSearchResponse> {
  const keys = await resolveKeys();
  const perPage = Math.min(Math.max(params.perPage ?? 15, 1), 40);
  const query = params.query.trim();

  if (params.provider === "pexels") {
    const key = keys.pexels;
    if (!key) throw new NotConfiguredError("Pexels");
    if (!query) return { provider: "pexels", query, configured: true, results: [] };
    const type = params.type === "photo" ? "photo" : "video";
    const results = await searchPexels(query, type, key, perPage);
    return { provider: "pexels", query, configured: true, results };
  }

  // Freesound (audio only).
  const key = keys.freesound;
  if (!key) throw new NotConfiguredError("Freesound");
  if (!query) return { provider: "freesound", query, configured: true, results: [] };
  const results = await searchFreesound(query, key, perPage);
  return { provider: "freesound", query, configured: true, results };
}

/* --------------------------------- import --------------------------------- */

export interface StockImportParams {
  provider: StockProvider;
  /** The provider-native id to import. */
  id: string;
  type: StockMediaType;
  /** The direct download URL (as returned by search). */
  downloadUrl: string;
  filename: string;
  attribution: string;
  sourceUrl?: string;
  author?: string;
}

/**
 * Download a stock item and ingest it as a project asset. The provider key is
 * appended to Freesound preview URLs when required. Stores the attribution +
 * source on the created asset's `meta.stock` and broadcasts asset:update.
 */
export async function importStock(
  projectId: string,
  params: StockImportParams,
): Promise<AssetMeta> {
  let url = params.downloadUrl;

  // Freesound previews are public CDN URLs (no token needed); Pexels files are
  // public too. If a token is required in future, append it here.
  const res = await _stockFetch(url);
  if (!res.ok) {
    throw new Error(`Download failed: ${res.status} ${res.statusText} (${url})`);
  }
  const arrayBuf = await res.arrayBuffer();
  const buf = Buffer.from(arrayBuf);

  // Derive a mime hint so ingestAssetBytes classifies audio/photo correctly.
  const mime =
    params.type === "audio"
      ? "audio/mpeg"
      : params.type === "photo"
        ? "image/jpeg"
        : "video/mp4";

  const asset = await ingestAssetBytes(projectId, params.filename, buf, mime);

  // Attach attribution metadata (best-effort; re-read to avoid clobbering the
  // processing pipeline's concurrent writes is unnecessary here — ingest just
  // inserted the row and enqueued processing, which only patches later).
  const fresh = (await getAsset(projectId, asset.id)) ?? asset;
  fresh.tags = Array.from(new Set([...(fresh.tags ?? []), "stock", params.provider]));
  fresh.stock = {
    provider: params.provider,
    id: params.id,
    attribution: params.attribution,
    sourceUrl: params.sourceUrl,
    author: params.author,
  };
  await updateAsset(fresh);
  broadcast(projectId, {
    type: "asset:update",
    projectId,
    asset: toAssetJson(fresh),
  });
  return fresh;
}
