import { emptyProject } from "@lyra/timeline";
import type { NewBrandKit } from "./store.js";
import type { BrandColors, BrandFonts, BrandVoice } from "@lyra/timeline";
import { createProject as dbCreateProject, getProject } from "../db/repo.js";
import { ingestAssetBytes } from "../media/assets.js";
import { toAssetJson } from "../media/asset-json.js";
import { currentUserId } from "../auth/context.js";
import { decodeToRgb, dominantColors, parseHex, luma, chroma } from "./colors.js";
import { resolveModel } from "../chat/config.js";

/**
 * M1 — the "Brand Kit Agent": ingest a brand's identity from a URL into a DRAFT
 * BrandKit the user can edit before saving.
 *
 * Robustness is the point: colors/fonts/logo are the CORE; the LLM voice step is
 * a bonus that NEVER blocks ingestion (keyless-graceful via resolveModel). And a
 * JS-heavy page that yields no colors (e.g. Instagram) falls back to sensible
 * defaults + an `autoExtractFailed` flag so the manual edit path takes over —
 * that manual path is the guaranteed-working core.
 *
 * The extracted logo is ingested via ingestAssetBytes into a per-owner
 * "Brand assets" holding project so it gets a real /media URL usable as a
 * watermark; the kit stores that URL.
 */

/* ------------------------------ fetch injection --------------------------- */

export type BrandFetch = typeof fetch;
let _fetch: BrandFetch = ((...a: Parameters<typeof fetch>) => fetch(...a)) as BrandFetch;
/** Test hook: inject a mock fetch for deterministic ingestion. */
export function setBrandFetch(f: BrandFetch | null): void {
  _fetch = f ?? (((...a: Parameters<typeof fetch>) => fetch(...a)) as BrandFetch);
}

/* -------------------------------- types ----------------------------------- */

export interface IngestResult {
  /** A DRAFT brand kit (NOT saved) the caller returns for editing. */
  draft: NewBrandKit;
  /** The ingested logo asset JSON, if a logo was found + downloaded. */
  logoAsset?: unknown;
  /** True when auto-extraction failed and defaults were substituted. */
  autoExtractFailed: boolean;
  /** Human notes about what was/wasn't extracted (surfaced to the UI). */
  notes: string[];
}

/* --------------------------- per-owner asset home ------------------------- */

const BRAND_PROJECT_PREFIX = "brand_assets_";

/** Ensure a per-owner holding project for brand logo assets exists. */
async function ensureBrandAssetsProject(): Promise<string> {
  const id = `${BRAND_PROJECT_PREFIX}${currentUserId()}`;
  const existing = await getProject(id);
  if (existing) return id;
  const proj = emptyProject(id, "Brand assets");
  await dbCreateProject(proj);
  return id;
}

/* --------------------------------- HTML ----------------------------------- */

function absoluteUrl(href: string, base: string): string | null {
  try {
    return new URL(href, base).toString();
  } catch {
    return null;
  }
}

/** Extract candidate hex colors from CSS text + theme-color meta. */
function extractHtmlColors(html: string): string[] {
  const found: string[] = [];
  // theme-color / meta color hints first (highest signal).
  const theme = /<meta[^>]+name=["']theme-color["'][^>]*content=["']([^"']+)["']/i.exec(html);
  if (theme?.[1] && parseHex(theme[1])) found.push(theme[1]);
  // CSS custom props that look brand-ish (--brand, --primary, --accent, --color).
  const varRe = /--(?:brand|primary|secondary|accent|color)[a-z0-9-]*\s*:\s*(#[0-9a-f]{3,6})/gi;
  let m: RegExpExecArray | null;
  while ((m = varRe.exec(html))) found.push(m[1]!);
  // All hex colors in the document (inline styles + <style>).
  const hexRe = /#([0-9a-f]{6}|[0-9a-f]{3})\b/gi;
  while ((m = hexRe.exec(html))) found.push("#" + m[1]!);
  return found;
}

/** Extract font-family names from CSS + Google-Fonts links → web-safe stacks. */
function extractFonts(html: string): { heading?: string; body?: string; names: string[] } {
  const names: string[] = [];
  // Google Fonts: <link href="...family=Poppins:wght...&family=Lora">
  const linkRe = /fonts\.googleapis\.com\/css2?\?([^"']+)/gi;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html))) {
    const famRe = /family=([^&:"']+)/gi;
    let f: RegExpExecArray | null;
    while ((f = famRe.exec(m[1]!))) {
      names.push(decodeURIComponent(f[1]!.replace(/\+/g, " ")));
    }
  }
  // font-family declarations in CSS.
  const ffRe = /font-family\s*:\s*([^;}"']+)/gi;
  while ((m = ffRe.exec(html))) {
    const first = m[1]!.split(",")[0]!.replace(/["']/g, "").trim();
    if (first && !/^(inherit|initial|unset|var\()/i.test(first)) names.push(first);
  }
  const uniq = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  return {
    heading: uniq[0] ? webSafeStack(uniq[0]) : undefined,
    body: uniq[1] ? webSafeStack(uniq[1]) : uniq[0] ? webSafeStack(uniq[0]) : undefined,
    names: uniq,
  };
}

/** Map an arbitrary font name to a web-safe CSS stack (no font-file loading). */
function webSafeStack(name: string): string {
  const serif = /(georgia|times|garamond|lora|merriweather|playfair|serif|slab|roboto slab|dm serif)/i;
  const mono = /(mono|courier|consolas|menlo)/i;
  if (mono.test(name)) return `"${name}", ui-monospace, "Courier New", monospace`;
  if (serif.test(name)) return `"${name}", Georgia, "Times New Roman", serif`;
  return `"${name}", Inter, system-ui, -apple-system, sans-serif`;
}

/** Find a logo/OG-image URL: og:image, apple-touch-icon, link rel=icon, logo img. */
function findLogoUrl(html: string, base: string): string | null {
  const patterns: RegExp[] = [
    /<meta[^>]+property=["']og:image["'][^>]*content=["']([^"']+)["']/i,
    /<meta[^>]+name=["']og:image["'][^>]*content=["']([^"']+)["']/i,
    /<link[^>]+rel=["']apple-touch-icon[^"']*["'][^>]*href=["']([^"']+)["']/i,
    /<link[^>]+rel=["'](?:shortcut )?icon["'][^>]*href=["']([^"']+)["']/i,
    /<img[^>]+(?:class|id|alt)=["'][^"']*logo[^"']*["'][^>]*src=["']([^"']+)["']/i,
    /<img[^>]+src=["']([^"']*logo[^"']*)["']/i,
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m?.[1]) {
      const abs = absoluteUrl(m[1], base);
      if (abs) return abs;
    }
  }
  return null;
}

/** Extract title + meta description + first heading for voice/tagline. */
function extractCopy(html: string): { title?: string; description?: string; heading?: string } {
  const title = /<title[^>]*>([^<]+)<\/title>/i.exec(html)?.[1]?.trim();
  const desc =
    /<meta[^>]+name=["']description["'][^>]*content=["']([^"']+)["']/i.exec(html)?.[1]?.trim() ||
    /<meta[^>]+property=["']og:description["'][^>]*content=["']([^"']+)["']/i.exec(html)?.[1]?.trim();
  const heading = /<h1[^>]*>([\s\S]*?)<\/h1>/i
    .exec(html)?.[1]
    ?.replace(/<[^>]+>/g, "")
    .trim();
  return { title, description: desc, heading };
}

function extractHashtags(html: string): string[] {
  const set = new Set<string>();
  const re = /#([A-Za-z][A-Za-z0-9_]{2,30})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && set.size < 8) set.add("#" + m[1]!);
  return [...set];
}

/* ----------------------------- color ranking ------------------------------ */

/**
 * Rank a pool of candidate hexes into the 5 named brand roles + extras. The
 * accent is the most chromatic (saturated) color; background the lightest; text
 * the darkest; primary/secondary the next most-frequent chromatic colors.
 */
function rankColors(candidates: string[]): BrandColors {
  const uniq: string[] = [];
  for (const c of candidates) {
    const p = parseHex(c);
    if (!p) continue;
    const h = "#" + [p.r, p.g, p.b].map((n) => n.toString(16).padStart(2, "0")).join("");
    if (!uniq.includes(h)) uniq.push(h);
  }
  if (uniq.length === 0) {
    return {
      primary: "#111111",
      secondary: "#444444",
      accent: "#ff5a1f",
      background: "#ffffff",
      text: "#111111",
      extra: [],
    };
  }
  const withMeta = uniq.map((h) => {
    const p = parseHex(h)!;
    return { h, l: luma(p), c: chroma(p) };
  });
  const lightest = [...withMeta].sort((a, b) => b.l - a.l)[0]!;
  const darkest = [...withMeta].sort((a, b) => a.l - b.l)[0]!;
  const chromatic = [...withMeta]
    .filter((x) => x.c > 20 && x.h !== lightest.h && x.h !== darkest.h)
    .sort((a, b) => b.c - a.c);
  const accent = chromatic[0]?.h ?? withMeta.sort((a, b) => b.c - a.c)[0]!.h;
  const primary = chromatic[1]?.h ?? darkest.h;
  const secondary = chromatic[2]?.h ?? primary;
  const used = new Set([lightest.h, darkest.h, accent, primary, secondary]);
  const extra = uniq.filter((h) => !used.has(h)).slice(0, 4);
  return {
    primary,
    secondary,
    accent,
    background: lightest.h,
    text: darkest.h,
    extra,
  };
}

/* -------------------------------- LLM voice ------------------------------- */

/**
 * Summarize brand voice into a tonePrompt + do/dont words + emoji policy via ONE
 * LLM call. NEVER blocks ingestion — any failure (no key, network) returns a
 * basic voice derived from the meta text.
 */
async function deriveVoice(copy: {
  title?: string;
  description?: string;
  heading?: string;
}): Promise<Partial<BrandVoice>> {
  const basic: Partial<BrandVoice> = {
    tonePrompt: [copy.heading, copy.description, copy.title]
      .filter(Boolean)
      .join(" — ")
      .slice(0, 240),
    emojiPolicy: "sparing",
  };
  const text = [copy.title, copy.heading, copy.description].filter(Boolean).join("\n");
  if (!text.trim()) return basic;
  try {
    const { client, model } = await resolveModel();
    const system =
      "You are a brand strategist. From the scraped copy, output a compact JSON object " +
      'with keys: tonePrompt (one sentence directive for a content editor), doWords ' +
      "(array of 3-6 on-brand words/phrases), dontWords (array of 2-4 off-brand words), " +
      'emojiPolicy (one of "none","sparing","expressive","food"). Output ONLY the JSON.';
    let out = "";
    const turn = await client.run(
      { system, messages: [{ role: "user", content: text }], tools: [], model },
      (ev) => {
        if (ev.type === "text_delta") out += ev.text;
      },
    );
    const blockText = turn.blocks
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("");
    const raw = (blockText || out).trim().replace(/^```json\s*|```$/g, "");
    const parsed = JSON.parse(raw) as Partial<BrandVoice>;
    return {
      tonePrompt: parsed.tonePrompt || basic.tonePrompt,
      doWords: Array.isArray(parsed.doWords) ? parsed.doWords.slice(0, 6) : [],
      dontWords: Array.isArray(parsed.dontWords) ? parsed.dontWords.slice(0, 4) : [],
      emojiPolicy:
        parsed.emojiPolicy && ["none", "sparing", "expressive", "food"].includes(parsed.emojiPolicy)
          ? parsed.emojiPolicy
          : "sparing",
    };
  } catch {
    return basic;
  }
}

/* -------------------------------- main ------------------------------------ */

export async function ingestBrandKit(url: string): Promise<IngestResult> {
  const notes: string[] = [];
  let html = "";
  try {
    const res = await _fetch(url, {
      headers: { "user-agent": "Mozilla/5.0 (compatible; LyraBrandKit/1.0)" },
      redirect: "follow",
    });
    if (res.ok) html = await res.text();
    else notes.push(`Page fetch returned ${res.status}.`);
  } catch (err) {
    notes.push(`Page fetch failed: ${err instanceof Error ? err.message : String(err)}.`);
  }

  const copy = extractCopy(html);
  const fonts = extractFonts(html);
  const htmlColors = extractHtmlColors(html);

  // Logo: download + ingest + pull dominant colors from it.
  let logoUrl: string | undefined;
  let logoAssetJson: unknown;
  const logoSrc = findLogoUrl(html, url);
  let logoColors: string[] = [];
  if (logoSrc) {
    try {
      const r = await _fetch(logoSrc);
      if (r.ok) {
        const buf = Buffer.from(await r.arrayBuffer());
        const decoded = await decodeToRgb(buf);
        if (decoded) logoColors = dominantColors(decoded.pixels, decoded.count);
        const projectId = await ensureBrandAssetsProject();
        const name = logoSrc.split("/").pop()?.split("?")[0] || "logo.png";
        const asset = await ingestAssetBytes(projectId, name, buf, guessMime(name, r));
        logoUrl = asset.originalUrl;
        logoAssetJson = toAssetJson(asset);
        notes.push(`Logo ingested from ${logoSrc}.`);
      }
    } catch (err) {
      notes.push(`Logo download failed: ${err instanceof Error ? err.message : String(err)}.`);
    }
  } else {
    notes.push("No logo/OG image found in the page HTML.");
  }

  // Rank colors: HTML hints + logo dominants (logo colors weighted by appending).
  const colorPool = [...htmlColors, ...logoColors, ...logoColors];
  const autoExtractFailed = colorPool.length === 0;
  const colors = rankColors(colorPool);
  if (autoExtractFailed) {
    notes.push(
      "Couldn't auto-extract colors from this URL (likely a JS-heavy page such as Instagram). Substituted sensible defaults — edit them manually.",
    );
  } else {
    notes.push(`Extracted ${new Set(colorPool.map((c) => c.toLowerCase())).size} candidate color(s).`);
  }

  if (fonts.names.length) notes.push(`Fonts: ${fonts.names.slice(0, 4).join(", ")}.`);
  else notes.push("No fonts detected — using web-safe defaults.");

  const voice = await deriveVoice(copy);

  const name =
    (copy.title || new URL(url).hostname.replace(/^www\./, "")).slice(0, 60) || "Brand";

  const draft: NewBrandKit = {
    name,
    sourceUrl: url,
    logoUrl,
    colors,
    fonts: {
      heading: fonts.heading ?? "Georgia, 'Times New Roman', serif",
      body: fonts.body ?? "Inter, system-ui, sans-serif",
    } as BrandFonts,
    voice,
    hashtags: extractHashtags(html),
    tagline: copy.heading || copy.description?.slice(0, 80),
    autoExtractFailed: autoExtractFailed || undefined,
  };

  return { draft, logoAsset: logoAssetJson, autoExtractFailed, notes };
}

function guessMime(name: string, res: Response): string {
  const ct = res.headers.get("content-type");
  if (ct) return ct.split(";")[0]!.trim();
  const ext = name.split(".").pop()?.toLowerCase();
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "webp") return "image/webp";
  if (ext === "svg") return "image/svg+xml";
  return "image/png";
}
