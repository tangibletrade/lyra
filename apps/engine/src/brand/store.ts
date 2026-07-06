import { nanoid } from "nanoid";
import type { BrandKit, BrandColors, BrandFonts, BrandVoice } from "@lyra/timeline";
import { getClient } from "../db/client.js";
import { currentUserId, LOCAL_USER_ID } from "../auth/context.js";

/**
 * M1 — Brand Kit persistence (owner-scoped per H1).
 *
 * A brand kit is a project's IDENTITY: exact brand colors, fonts, logo, voice,
 * hashtags, CTA and tagline. It mirrors the personas store pattern exactly —
 * lazy idempotent table create, owner_id column, JSON blobs for the nested
 * shapes — so the diff stays additive and conflict-free with concurrent schema
 * work in db/client.ts.
 *
 * Unlike personas there are NO built-in seeds: brand kits are always
 * user-created (from a URL ingest or by hand), so every row is owner-scoped and
 * private to its creator. In local mode currentUserId() is "local" so this reads
 * exactly like a single-user store.
 */

/* --------------------------------- defaults ------------------------------- */

const DEFAULT_COLORS: BrandColors = {
  primary: "#111111",
  secondary: "#444444",
  accent: "#ff5a1f",
  background: "#ffffff",
  text: "#111111",
  extra: [],
};

const DEFAULT_FONTS: BrandFonts = {
  heading: "Georgia, 'Times New Roman', serif",
  body: "Inter, system-ui, sans-serif",
};

const DEFAULT_VOICE: BrandVoice = {
  tonePrompt: "",
  doWords: [],
  dontWords: [],
  emojiPolicy: "sparing",
};

/** Fields accepted when creating a brand kit (id/timestamps/owner derived). */
export interface NewBrandKit {
  name: string;
  sourceUrl?: string;
  logoUrl?: string;
  logoMarkUrl?: string;
  colors?: Partial<BrandColors>;
  fonts?: Partial<BrandFonts>;
  voice?: Partial<BrandVoice>;
  hashtags?: string[];
  cta?: string;
  tagline?: string;
  captionStyle?: BrandKit["captionStyle"];
  autoExtractFailed?: boolean;
}

/** Partial update; any present field replaces the stored value. */
export type BrandKitPatch = Partial<NewBrandKit>;

/* ------------------------------ table create ------------------------------ */

let tableReady: Promise<void> | null = null;

function ensureTable(): Promise<void> {
  if (tableReady) return tableReady;
  tableReady = (async () => {
    const db = getClient();
    await db.execute(
      `CREATE TABLE IF NOT EXISTS brand_kits (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source_url TEXT NOT NULL DEFAULT '',
        logo_url TEXT NOT NULL DEFAULT '',
        logo_mark_url TEXT NOT NULL DEFAULT '',
        colors TEXT NOT NULL DEFAULT '{}',
        fonts TEXT NOT NULL DEFAULT '{}',
        voice TEXT NOT NULL DEFAULT '{}',
        hashtags TEXT NOT NULL DEFAULT '[]',
        cta TEXT NOT NULL DEFAULT '',
        tagline TEXT NOT NULL DEFAULT '',
        caption_style TEXT NOT NULL DEFAULT '',
        auto_extract_failed INTEGER NOT NULL DEFAULT 0,
        owner_id TEXT NOT NULL DEFAULT '${LOCAL_USER_ID}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
  })();
  tableReady.catch(() => {
    tableReady = null;
  });
  return tableReady;
}

/* --------------------------------- row map -------------------------------- */

function parseObj<T>(v: unknown, fallback: T): T {
  try {
    const parsed = JSON.parse(String(v));
    return parsed && typeof parsed === "object" ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}

function parseArr(v: unknown): string[] {
  try {
    const parsed = JSON.parse(String(v));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function rowToKit(row: Record<string, unknown>): BrandKit {
  const colors = { ...DEFAULT_COLORS, ...parseObj<Partial<BrandColors>>(row.colors, {}) };
  const fonts = { ...DEFAULT_FONTS, ...parseObj<Partial<BrandFonts>>(row.fonts, {}) };
  const voice = { ...DEFAULT_VOICE, ...parseObj<Partial<BrandVoice>>(row.voice, {}) };
  const captionStyleRaw = String(row.caption_style ?? "");
  let captionStyle: BrandKit["captionStyle"];
  if (captionStyleRaw) {
    try {
      captionStyle = JSON.parse(captionStyleRaw);
    } catch {
      captionStyle = undefined;
    }
  }
  return {
    id: String(row.id),
    ownerId: String(row.owner_id ?? LOCAL_USER_ID),
    name: String(row.name),
    sourceUrl: String(row.source_url ?? "") || undefined,
    logoUrl: String(row.logo_url ?? "") || undefined,
    logoMarkUrl: String(row.logo_mark_url ?? "") || undefined,
    colors: colors as BrandColors,
    fonts: fonts as BrandFonts,
    voice: voice as BrandVoice,
    hashtags: parseArr(row.hashtags),
    cta: String(row.cta ?? "") || undefined,
    tagline: String(row.tagline ?? "") || undefined,
    captionStyle,
    autoExtractFailed: Number(row.auto_extract_failed) === 1 ? true : undefined,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

/* ---------------------------------- CRUD ---------------------------------- */

function slugId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 20);
  void slug;
  return `bk_${nanoid(12)}`;
}

export async function listBrandKits(): Promise<BrandKit[]> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM brand_kits WHERE owner_id = ? ORDER BY updated_at DESC, name ASC`,
    args: [currentUserId()],
  });
  return res.rows.map((r) => rowToKit(r as Record<string, unknown>));
}

export async function getBrandKit(id: string): Promise<BrandKit | null> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM brand_kits WHERE id = ? AND owner_id = ?`,
    args: [id, currentUserId()],
  });
  const row = res.rows[0];
  return row ? rowToKit(row as Record<string, unknown>) : null;
}

export async function createBrandKit(input: NewBrandKit): Promise<BrandKit> {
  await ensureTable();
  const db = getClient();
  const now = Date.now();
  const kit: BrandKit = {
    id: slugId(input.name),
    ownerId: currentUserId(),
    name: input.name,
    sourceUrl: input.sourceUrl,
    logoUrl: input.logoUrl,
    logoMarkUrl: input.logoMarkUrl,
    colors: { ...DEFAULT_COLORS, ...(input.colors ?? {}) },
    fonts: { ...DEFAULT_FONTS, ...(input.fonts ?? {}) },
    voice: { ...DEFAULT_VOICE, ...(input.voice ?? {}) },
    hashtags: input.hashtags ?? [],
    cta: input.cta,
    tagline: input.tagline,
    captionStyle: input.captionStyle,
    autoExtractFailed: input.autoExtractFailed,
    createdAt: now,
    updatedAt: now,
  };
  await insertKit(kit);
  return kit;
}

async function insertKit(kit: BrandKit): Promise<void> {
  const db = getClient();
  await db.execute({
    sql: `INSERT INTO brand_kits
      (id, name, source_url, logo_url, logo_mark_url, colors, fonts, voice,
       hashtags, cta, tagline, caption_style, auto_extract_failed, owner_id,
       created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      kit.id,
      kit.name,
      kit.sourceUrl ?? "",
      kit.logoUrl ?? "",
      kit.logoMarkUrl ?? "",
      JSON.stringify(kit.colors),
      JSON.stringify(kit.fonts),
      JSON.stringify(kit.voice),
      JSON.stringify(kit.hashtags),
      kit.cta ?? "",
      kit.tagline ?? "",
      kit.captionStyle ? JSON.stringify(kit.captionStyle) : "",
      kit.autoExtractFailed ? 1 : 0,
      kit.ownerId,
      kit.createdAt,
      kit.updatedAt,
    ],
  });
}

export async function updateBrandKit(
  id: string,
  patch: BrandKitPatch,
): Promise<BrandKit | null> {
  await ensureTable();
  const current = await getBrandKit(id);
  if (!current) return null;
  const next: BrandKit = {
    ...current,
    name: patch.name ?? current.name,
    sourceUrl: patch.sourceUrl !== undefined ? patch.sourceUrl : current.sourceUrl,
    logoUrl: patch.logoUrl !== undefined ? patch.logoUrl : current.logoUrl,
    logoMarkUrl: patch.logoMarkUrl !== undefined ? patch.logoMarkUrl : current.logoMarkUrl,
    colors: patch.colors ? { ...current.colors, ...patch.colors } : current.colors,
    fonts: patch.fonts ? { ...current.fonts, ...patch.fonts } : current.fonts,
    voice: patch.voice ? { ...current.voice, ...patch.voice } : current.voice,
    hashtags: patch.hashtags ?? current.hashtags,
    cta: patch.cta !== undefined ? patch.cta : current.cta,
    tagline: patch.tagline !== undefined ? patch.tagline : current.tagline,
    captionStyle:
      patch.captionStyle !== undefined ? patch.captionStyle : current.captionStyle,
    autoExtractFailed:
      patch.autoExtractFailed !== undefined
        ? patch.autoExtractFailed
        : current.autoExtractFailed,
    updatedAt: Date.now(),
  };
  const db = getClient();
  await db.execute({
    sql: `UPDATE brand_kits SET
      name = ?, source_url = ?, logo_url = ?, logo_mark_url = ?, colors = ?,
      fonts = ?, voice = ?, hashtags = ?, cta = ?, tagline = ?, caption_style = ?,
      auto_extract_failed = ?, updated_at = ?
      WHERE id = ? AND owner_id = ?`,
    args: [
      next.name,
      next.sourceUrl ?? "",
      next.logoUrl ?? "",
      next.logoMarkUrl ?? "",
      JSON.stringify(next.colors),
      JSON.stringify(next.fonts),
      JSON.stringify(next.voice),
      JSON.stringify(next.hashtags),
      next.cta ?? "",
      next.tagline ?? "",
      next.captionStyle ? JSON.stringify(next.captionStyle) : "",
      next.autoExtractFailed ? 1 : 0,
      next.updatedAt,
      id,
      currentUserId(),
    ],
  });
  return next;
}

export async function deleteBrandKit(
  id: string,
): Promise<"deleted" | "not_found"> {
  await ensureTable();
  const current = await getBrandKit(id);
  if (!current) return "not_found";
  const db = getClient();
  await db.execute({
    sql: `DELETE FROM brand_kits WHERE id = ? AND owner_id = ?`,
    args: [id, currentUserId()],
  });
  return "deleted";
}
