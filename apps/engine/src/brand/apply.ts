import type { BrandKit, ProjectStyle, CaptionStyle } from "@lyra/timeline";
import { getProject } from "../db/repo.js";
import { getBrandKit } from "./store.js";
import { getPersona } from "../personas/store.js";

/**
 * M1 — Brand Kit APPLICATION layer.
 *
 * The consistency payoff. This module resolves the brand kit that applies to a
 * project (direct attach OR via its persona), and derives the concrete artifacts
 * every downstream resolver already understands:
 *
 *   - `brandProjectStyle(kit)` → a ProjectStyle. Setting this as `project.style`
 *     is the single lever that threads brand colors + fonts into EVERY existing
 *     render resolver (captions via resolveCaptionStyle, text via resolveTextStyle,
 *     motion-graphic presets via resolvePresetAccent/Font) — no compositions
 *     changes needed. The kit wins over any generic style.
 *   - `brandCaptionStyle(kit)` → a CaptionStyle for addCaptions / the farm.
 *   - `brandPromptBlock(kit)` → the deterministic markdown block injected into the
 *     chat system prompt + getAgentOverview (mirrors personaPromptBlock).
 */

const EMOJI_POLICY_TEXT: Record<BrandKit["voice"]["emojiPolicy"], string> = {
  none: "Use NO emojis.",
  sparing: "Use emojis sparingly, only when they add clarity.",
  expressive: "Emojis are welcome and encouraged for energy.",
  food: "Food emojis are welcome (🍕🔥🤤); keep other emojis tasteful.",
};

/* ----------------------------- style derivation --------------------------- */

/**
 * Derive a ProjectStyle from a brand kit. Compositions' style-apply resolvers
 * fall back to project.style for unstyled items, so this makes the whole project
 * render on-brand at once. `captionHighlight` uses the accent, `text` the text
 * color, `background` the bg, `accent` the accent.
 */
export function brandProjectStyle(kit: BrandKit): ProjectStyle {
  return {
    name: `brand:${kit.name}`,
    headingFont: kit.fonts.heading,
    bodyFont: kit.fonts.body,
    colors: {
      background: kit.colors.background,
      text: kit.colors.text,
      accent: kit.colors.accent,
      captionHighlight: kit.colors.accent,
    },
  };
}

/**
 * Derive a CaptionStyle carrying the brand colors + heading font. The bold-center
 * social look but recolored to the brand: brand text fill, brand accent highlight,
 * heading font. addCaptions and the farm apply this when a kit is active.
 */
export function brandCaptionStyle(kit: BrandKit): CaptionStyle {
  const stored = kit.captionStyle;
  if (stored) return stored;
  return {
    fontFamily: kit.fonts.heading,
    fontSize: 72,
    fill: kit.colors.text,
    activeFill: kit.colors.accent,
    stroke: { color: kit.colors.background, width: 4 },
    align: "center",
    maxWords: 3,
    uppercase: true,
    renderMode: "default",
  };
}

/* --------------------------- project resolution --------------------------- */

/**
 * Resolve the brand kit that applies to a project. Precedence:
 *   1. `project.brandKitId` (direct attach) — kit wins.
 *   2. else the active persona's `brandKitId`.
 * Returns null when neither resolves (never throws — a missing kit just yields
 * null so callers behave exactly as before).
 */
export async function brandKitForProject(
  projectId: string | null | undefined,
): Promise<BrandKit | null> {
  if (!projectId) return null;
  try {
    const row = await getProject(projectId);
    if (!row) return null;
    const project = row.project as { brandKitId?: string; personaId?: string };
    let kitId = project.brandKitId;
    if (!kitId && project.personaId) {
      const persona = await getPersona(project.personaId);
      kitId = persona?.brandKitId;
    }
    if (!kitId) return null;
    return await getBrandKit(kitId);
  } catch {
    return null;
  }
}

/* ------------------------------ prompt block ------------------------------ */

/**
 * Render the brand guidance block injected into the chat system prompt and
 * getAgentOverview when a project has a brand kit active. Deterministic text so
 * verification can assert on it.
 */
export function brandPromptBlock(kit: BrandKit): string {
  const c = kit.colors;
  const lines: string[] = [];
  lines.push(`## Active brand kit: "${kit.name}"`);
  lines.push(
    `This project uses the **${kit.name}** brand kit. Apply it to EVERY creative decision so output is genuinely on-brand.`,
  );
  lines.push(
    `- Colors: primary ${c.primary}, secondary ${c.secondary}, accent ${c.accent}, background ${c.background}, text ${c.text}.`,
  );
  lines.push(
    `- Fonts: heading ${kit.fonts.heading}; body ${kit.fonts.body}. Use these for titles/captions/text.`,
  );
  if (kit.voice.tonePrompt) lines.push(`- Voice: ${kit.voice.tonePrompt}`);
  if (kit.voice.doWords.length) lines.push(`- Lean into: ${kit.voice.doWords.join(", ")}.`);
  if (kit.voice.dontWords.length) lines.push(`- Avoid: ${kit.voice.dontWords.join(", ")}.`);
  lines.push(`- Emoji policy: ${EMOJI_POLICY_TEXT[kit.voice.emojiPolicy]}`);
  if (kit.tagline) lines.push(`- Tagline: "${kit.tagline}".`);
  if (kit.hashtags.length) lines.push(`- Hashtags: ${kit.hashtags.join(" ")}.`);
  if (kit.cta) lines.push(`- Always end with the call to action: "${kit.cta}".`);
  if (kit.logoUrl) lines.push(`- Logo available for watermarking (${kit.logoUrl}).`);
  return lines.join("\n");
}

/**
 * The brand block for a project (or "" when no kit is attached). Shared by the
 * chat system prompt (config.ts) and getAgentOverview (tools.ts), mirroring
 * personaBlockForProject. Never throws.
 */
export async function brandBlockForProject(
  projectId: string | null | undefined,
): Promise<string> {
  const kit = await brandKitForProject(projectId);
  return kit ? brandPromptBlock(kit) : "";
}
