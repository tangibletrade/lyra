import { nanoid } from "nanoid";
import { getClient } from "../db/client.js";
import { currentUserId, LOCAL_USER_ID } from "../auth/context.js";

/**
 * Wave 17 — Personas ("modes") persistence.
 *
 * A persona is an editorial voice/format profile the whole project is tuned to:
 * tone prompt, target platforms/aspects, caption template, meme intensity, an
 * SFX palette, hashtags, CTA and an emoji policy. When a project's `personaId`
 * points at one of these rows, the engine injects its guidance into the chat
 * system prompt + getAgentOverview, and the meme/caption tools default to it.
 *
 * The `personas` table is created lazily by THIS module (idempotent, mirroring
 * trends/store.ts + services/checkpoints.ts) so the diff stays additive and
 * conflict-free with concurrent schema work in db/client.ts. Four defaults are
 * seeded on first access (upsert-by-id; user edits are never clobbered because
 * we only insert rows whose id is absent).
 */

/* --------------------------------- types ---------------------------------- */

export type EmojiPolicy = "none" | "sparing" | "expressive" | "food";

export interface PersonaPlatform {
  /** e.g. "instagram", "linkedin", "tiktok", "youtube". */
  platform: string;
  /** Aspect ratio label: "16:9" | "9:16" | "1:1". */
  aspect: string;
  /** Target duration in seconds for clips on this platform. */
  durationTargetSec: number;
}

export interface Persona {
  id: string;
  name: string;
  description: string;
  /** The core voice/tone directive injected into the agent prompt. */
  tonePrompt: string;
  platforms: PersonaPlatform[];
  /** Caption template name (see caption-templates) or "" for default. */
  captionTemplate: string;
  /** Project style preset name applied on activation, or "". */
  stylePreset: string;
  /** 0 = none/clean, 3 = maximum chaos. Drives meme-move density. */
  memeIntensity: number;
  /** Tag list the SFX library is filtered by (e.g. ["boom","whoosh"]). */
  sfxPalette: string[];
  /** Hashtag list appended to captions/descriptions. */
  hashtags: string[];
  /** Call-to-action line. */
  cta: string;
  emojiPolicy: EmojiPolicy;
  /**
   * M1 (Brand Kit): optional brand kit this persona points at. When set, the
   * kit's colors/fonts/voice OVERRIDE the persona's generic style defaults
   * (Persona = tone+format+meme-intensity; BrandKit = identity). Resolved
   * against the engine `brand_kits` table.
   */
  brandKitId?: string;
  /**
   * Learned house style from `alignPostedToRaw` over this creator's own
   * finished vlogs vs. their raw footage — how much talking they keep, how
   * they pace beats, past openers/closers. Set by `learnPersonaStyle` when
   * an export's project has both raw clips and a reference posted video with
   * transcripts; fed to the story judge alongside tonePrompt/description.
   */
  editNotes: string;
  /** True for the 4 shipped defaults (still editable, never auto-deleted). */
  builtin: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Fields accepted when creating a persona (id/timestamps derived). */
export interface NewPersona {
  name: string;
  description?: string;
  tonePrompt: string;
  platforms?: PersonaPlatform[];
  captionTemplate?: string;
  stylePreset?: string;
  memeIntensity?: number;
  sfxPalette?: string[];
  hashtags?: string[];
  cta?: string;
  emojiPolicy?: EmojiPolicy;
  brandKitId?: string | null;
  editNotes?: string;
}

/** Partial update; any present field replaces the stored value. */
export type PersonaPatch = Partial<NewPersona>;

/* ------------------------------ table create ------------------------------ */

let tableReady: Promise<void> | null = null;

function ensureTable(): Promise<void> {
  if (tableReady) return tableReady;
  tableReady = (async () => {
    const db = getClient();
    await db.execute(
      `CREATE TABLE IF NOT EXISTS personas (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        tone_prompt TEXT NOT NULL DEFAULT '',
        platforms TEXT NOT NULL DEFAULT '[]',
        caption_template TEXT NOT NULL DEFAULT '',
        style_preset TEXT NOT NULL DEFAULT '',
        meme_intensity INTEGER NOT NULL DEFAULT 0,
        sfx_palette TEXT NOT NULL DEFAULT '[]',
        hashtags TEXT NOT NULL DEFAULT '[]',
        cta TEXT NOT NULL DEFAULT '',
        emoji_policy TEXT NOT NULL DEFAULT 'sparing',
        builtin INTEGER NOT NULL DEFAULT 0,
        owner_id TEXT NOT NULL DEFAULT '${LOCAL_USER_ID}',
        brand_kit_id TEXT NOT NULL DEFAULT '',
        edit_notes TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    // Additive columns for personas created before these fields shipped.
    for (const col of ["brand_kit_id", "edit_notes"]) {
      try {
        const info = await db.execute(`PRAGMA table_info(personas)`);
        const hasCol = info.rows.some(
          (r) => String((r as Record<string, unknown>).name) === col,
        );
        if (!hasCol) {
          await db.execute(`ALTER TABLE personas ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`);
        }
      } catch {
        // best-effort; a fresh table already has the column
      }
    }
    await seedDefaults();
  })();
  tableReady.catch(() => {
    tableReady = null;
  });
  return tableReady;
}

/* --------------------------------- row map -------------------------------- */

function parseJsonArray(v: unknown): unknown[] {
  try {
    const parsed = JSON.parse(String(v));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function rowToPersona(row: Record<string, unknown>): Persona {
  const emoji = String(row.emoji_policy ?? "sparing");
  const emojiPolicy: EmojiPolicy =
    emoji === "none" || emoji === "expressive" || emoji === "food"
      ? emoji
      : "sparing";
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description ?? ""),
    tonePrompt: String(row.tone_prompt ?? ""),
    platforms: parseJsonArray(row.platforms) as PersonaPlatform[],
    captionTemplate: String(row.caption_template ?? ""),
    stylePreset: String(row.style_preset ?? ""),
    memeIntensity: Math.max(0, Math.min(3, Math.round(Number(row.meme_intensity) || 0))),
    sfxPalette: parseJsonArray(row.sfx_palette) as string[],
    hashtags: parseJsonArray(row.hashtags) as string[],
    cta: String(row.cta ?? ""),
    emojiPolicy,
    brandKitId: String(row.brand_kit_id ?? "") || undefined,
    editNotes: String(row.edit_notes ?? ""),
    builtin: Number(row.builtin) === 1,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function normalizeIntensity(n: unknown): number {
  return Math.max(0, Math.min(3, Math.round(Number(n) || 0)));
}

/* ------------------------------ default seeds ----------------------------- */

/** The 4 personas shipped with Lyra. Ids are stable + human-readable. */
export const DEFAULT_PERSONAS: Array<Omit<Persona, "createdAt" | "updatedAt">> = [
  {
    id: "linkedin-pro",
    name: "LinkedIn Pro",
    description:
      "Lightly fun but professional. Clean, credible, insight-first — for a business audience.",
    tonePrompt:
      "Speak like a sharp, likeable professional. Keep it credible and insight-first with a light, tasteful sense of humor — never cringe. Lead with the hook/takeaway, favor clarity over chaos, and keep edits clean: minimal meme treatment, subtle emphasis, tidy bottom captions.",
    platforms: [
      { platform: "linkedin", aspect: "16:9", durationTargetSec: 60 },
      { platform: "linkedin", aspect: "9:16", durationTargetSec: 45 },
    ],
    captionTemplate: "clean-bottom",
    stylePreset: "",
    memeIntensity: 1,
    sfxPalette: ["ding", "pop"],
    hashtags: ["#leadership", "#buildinpublic"],
    cta: "Follow for more.",
    emojiPolicy: "sparing",
    editNotes: "",
    builtin: true,
  },
  {
    id: "ig-unhinged",
    name: "IG Unhinged",
    description:
      "Ultra fun, chaotic, maximalist. Big words, hard zooms, loud SFX — the Reels/TikTok hype look.",
    tonePrompt:
      "Go FULL chaos-gremlin energy. Punchy, fast, funny, a little unhinged. Front-load the most shocking/hooky moment. Lean HARD into meme treatment: crash zooms on emphasis words, loud SFX on every punchline, freeze-frame reactions, big bold center-word captions. More is more.",
    platforms: [{ platform: "instagram", aspect: "9:16", durationTargetSec: 30 }],
    captionTemplate: "bold-center-word",
    stylePreset: "Bold Impact",
    memeIntensity: 3,
    sfxPalette: ["boom", "whoosh", "scratch", "riser", "ding", "pop"],
    hashtags: ["#fyp", "#reels", "#viral"],
    cta: "Follow for daily chaos.",
    emojiPolicy: "expressive",
    editNotes: "",
    builtin: true,
  },
  {
    id: "got2eat",
    name: "Got2Eat",
    description:
      "Food brand: appetizing, punchy, warm. Vertical/square, tasteful emojis, brand hashtags.",
    tonePrompt:
      "Make it mouth-watering. Warm, appetizing, punchy food-content energy — describe texture, sizzle, and the payoff bite. Snappy pacing with satisfying reveals. Meme treatment is medium: a couple of tasty zooms and a ding/pop on the money shot, big readable captions, food emojis welcome.",
    platforms: [
      { platform: "instagram", aspect: "9:16", durationTargetSec: 30 },
      { platform: "instagram", aspect: "1:1", durationTargetSec: 30 },
    ],
    captionTemplate: "bold-center-word",
    stylePreset: "",
    memeIntensity: 2,
    sfxPalette: ["ding", "pop", "whoosh"],
    hashtags: ["#Got2Eat", "#foodie", "#foodreels"],
    cta: "Tag someone who needs this.",
    emojiPolicy: "food",
    editNotes: "",
    builtin: true,
  },
  {
    id: "clean",
    name: "Clean",
    description:
      "No meme treatment. Straight, unembellished edits — captions optional, zero SFX/zooms.",
    tonePrompt:
      "Keep it clean and straight. No meme treatment at all — no crash zooms, no SFX, no shake. Just clear, well-paced cuts and optional understated captions. Let the content speak for itself.",
    platforms: [
      { platform: "youtube", aspect: "16:9", durationTargetSec: 60 },
      { platform: "youtube", aspect: "9:16", durationTargetSec: 45 },
    ],
    captionTemplate: "subtle-lower",
    stylePreset: "",
    memeIntensity: 0,
    sfxPalette: [],
    hashtags: [],
    cta: "",
    emojiPolicy: "none",
    editNotes: "",
    builtin: true,
  },
];

/**
 * Insert any default persona whose id is not already present. Never overwrites
 * an existing row (so user edits to a default survive restarts).
 */
async function seedDefaults(): Promise<void> {
  const db = getClient();
  const now = Date.now();
  for (const p of DEFAULT_PERSONAS) {
    await db.execute({
      sql: `INSERT OR IGNORE INTO personas
        (id, name, description, tone_prompt, platforms, caption_template,
         style_preset, meme_intensity, sfx_palette, hashtags, cta,
         emoji_policy, builtin, owner_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '${LOCAL_USER_ID}', ?, ?)`,
      args: [
        p.id,
        p.name,
        p.description,
        p.tonePrompt,
        JSON.stringify(p.platforms),
        p.captionTemplate,
        p.stylePreset,
        p.memeIntensity,
        JSON.stringify(p.sfxPalette),
        JSON.stringify(p.hashtags),
        p.cta,
        p.emojiPolicy,
        now,
        now,
      ],
    });
  }
}

/* ---------------------------------- CRUD ---------------------------------- */

// Ownership (H1): built-in personas are shared by everyone; user-created ones
// are visible only to their owner. In local mode currentUserId() is "local"
// (which also owns the builtins), so this reads exactly as before.
export async function listPersonas(): Promise<Persona[]> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM personas WHERE builtin = 1 OR owner_id = ?
          ORDER BY builtin DESC, name ASC, id ASC`,
    args: [currentUserId()],
  });
  return res.rows.map((r) => rowToPersona(r as Record<string, unknown>));
}

export async function getPersona(id: string): Promise<Persona | null> {
  await ensureTable();
  const db = getClient();
  const res = await db.execute({
    sql: `SELECT * FROM personas WHERE id = ? AND (builtin = 1 OR owner_id = ?)`,
    args: [id, currentUserId()],
  });
  const row = res.rows[0];
  return row ? rowToPersona(row as Record<string, unknown>) : null;
}

function slugId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return `${slug || "persona"}-${nanoid(6)}`;
}

export async function createPersona(input: NewPersona): Promise<Persona> {
  await ensureTable();
  const db = getClient();
  const now = Date.now();
  const persona: Persona = {
    id: slugId(input.name),
    name: input.name,
    description: input.description ?? "",
    tonePrompt: input.tonePrompt,
    platforms: input.platforms ?? [],
    captionTemplate: input.captionTemplate ?? "",
    stylePreset: input.stylePreset ?? "",
    memeIntensity: normalizeIntensity(input.memeIntensity),
    sfxPalette: input.sfxPalette ?? [],
    hashtags: input.hashtags ?? [],
    cta: input.cta ?? "",
    emojiPolicy: input.emojiPolicy ?? "sparing",
    brandKitId: input.brandKitId || undefined,
    editNotes: input.editNotes ?? "",
    builtin: false,
    createdAt: now,
    updatedAt: now,
  };
  await db.execute({
    sql: `INSERT INTO personas
      (id, name, description, tone_prompt, platforms, caption_template,
       style_preset, meme_intensity, sfx_palette, hashtags, cta,
       emoji_policy, builtin, owner_id, brand_kit_id, edit_notes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
    args: [
      persona.id,
      persona.name,
      persona.description,
      persona.tonePrompt,
      JSON.stringify(persona.platforms),
      persona.captionTemplate,
      persona.stylePreset,
      persona.memeIntensity,
      JSON.stringify(persona.sfxPalette),
      JSON.stringify(persona.hashtags),
      persona.cta,
      persona.emojiPolicy,
      currentUserId(),
      persona.brandKitId ?? "",
      persona.editNotes,
      now,
      now,
    ],
  });
  return persona;
}

export async function updatePersona(
  id: string,
  patch: PersonaPatch,
): Promise<Persona | null> {
  await ensureTable();
  const current = await getPersona(id);
  if (!current) return null;
  const next: Persona = {
    ...current,
    name: patch.name ?? current.name,
    description: patch.description ?? current.description,
    tonePrompt: patch.tonePrompt ?? current.tonePrompt,
    platforms: patch.platforms ?? current.platforms,
    captionTemplate: patch.captionTemplate ?? current.captionTemplate,
    stylePreset: patch.stylePreset ?? current.stylePreset,
    memeIntensity:
      patch.memeIntensity !== undefined
        ? normalizeIntensity(patch.memeIntensity)
        : current.memeIntensity,
    sfxPalette: patch.sfxPalette ?? current.sfxPalette,
    hashtags: patch.hashtags ?? current.hashtags,
    cta: patch.cta ?? current.cta,
    emojiPolicy: patch.emojiPolicy ?? current.emojiPolicy,
    brandKitId:
      patch.brandKitId !== undefined
        ? patch.brandKitId || undefined
        : current.brandKitId,
    editNotes: patch.editNotes ?? current.editNotes,
    updatedAt: Date.now(),
  };
  const db = getClient();
  await db.execute({
    sql: `UPDATE personas SET
      name = ?, description = ?, tone_prompt = ?, platforms = ?,
      caption_template = ?, style_preset = ?, meme_intensity = ?,
      sfx_palette = ?, hashtags = ?, cta = ?, emoji_policy = ?,
      brand_kit_id = ?, edit_notes = ?, updated_at = ?
      WHERE id = ?`,
    args: [
      next.name,
      next.description,
      next.tonePrompt,
      JSON.stringify(next.platforms),
      next.captionTemplate,
      next.stylePreset,
      next.memeIntensity,
      JSON.stringify(next.sfxPalette),
      JSON.stringify(next.hashtags),
      next.cta,
      next.emojiPolicy,
      next.brandKitId ?? "",
      next.editNotes,
      next.updatedAt,
      id,
    ],
  });
  return next;
}

/** Duplicate a persona into a fresh, editable (non-builtin) copy. */
export async function duplicatePersona(id: string): Promise<Persona | null> {
  const src = await getPersona(id);
  if (!src) return null;
  return createPersona({
    name: `${src.name} copy`,
    description: src.description,
    tonePrompt: src.tonePrompt,
    platforms: src.platforms,
    captionTemplate: src.captionTemplate,
    stylePreset: src.stylePreset,
    memeIntensity: src.memeIntensity,
    sfxPalette: src.sfxPalette,
    hashtags: src.hashtags,
    cta: src.cta,
    emojiPolicy: src.emojiPolicy,
    editNotes: src.editNotes,
  });
}

/** Delete a persona. Built-ins are protected (returns "builtin"). */
export async function deletePersona(
  id: string,
): Promise<"deleted" | "not_found" | "builtin"> {
  await ensureTable();
  const current = await getPersona(id);
  if (!current) return "not_found";
  if (current.builtin) return "builtin";
  const db = getClient();
  await db.execute({ sql: `DELETE FROM personas WHERE id = ?`, args: [id] });
  return "deleted";
}

/* --------------------------- prompt injection ----------------------------- */

const EMOJI_POLICY_TEXT: Record<EmojiPolicy, string> = {
  none: "Use NO emojis.",
  sparing: "Use emojis sparingly, only when they add clarity.",
  expressive: "Emojis are welcome and encouraged for energy.",
  food: "Food emojis are welcome (🍕🔥🤤); keep other emojis tasteful.",
};

/**
 * Render the persona guidance block injected into the chat system prompt and
 * getAgentOverview when a project has this persona active. Deterministic text
 * so verification can assert on it.
 */
export function personaPromptBlock(p: Persona): string {
  const lines: string[] = [];
  lines.push(`## Active persona: "${p.name}" mode`);
  lines.push(
    `This project is in **${p.name}** mode. Follow it for EVERY creative decision.`,
  );
  lines.push(`- Tone: ${p.tonePrompt}`);
  if (p.captionTemplate) {
    lines.push(
      `- Captions: default to the "${p.captionTemplate}" caption template unless the user overrides it.`,
    );
  }
  lines.push(
    `- Meme intensity: ${p.memeIntensity}/3 — ${memeIntensityHint(p.memeIntensity)}`,
  );
  if (p.sfxPalette.length) {
    lines.push(`- SFX palette: prefer ${p.sfxPalette.join(", ")}.`);
  }
  if (p.platforms.length) {
    lines.push(
      `- Platforms: ${p.platforms
        .map((pl) => `${pl.platform} ${pl.aspect} (~${pl.durationTargetSec}s)`)
        .join("; ")}.`,
    );
  }
  if (p.hashtags.length) {
    lines.push(`- Hashtags: ${p.hashtags.join(" ")}.`);
  }
  if (p.cta) lines.push(`- Call to action: "${p.cta}".`);
  lines.push(`- Emoji policy: ${EMOJI_POLICY_TEXT[p.emojiPolicy]}`);
  return lines.join("\n");
}

function memeIntensityHint(n: number): string {
  switch (n) {
    case 0:
      return "no meme treatment at all (no zooms/SFX/shake).";
    case 1:
      return "light touch — occasional subtle emphasis only.";
    case 2:
      return "medium — a few crash zooms and SFX on key moments.";
    default:
      return "maximum — crash zooms on emphasis words, SFX on every punchline, freeze reactions.";
  }
}
