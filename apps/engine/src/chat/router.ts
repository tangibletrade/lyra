import type { ToolDef } from "../mcp/tools.js";

/**
 * Lightweight agent router (M2, light multi-agent). Per chat request it picks a
 * "mode" and gives the SAME chat loop a specialized system-prompt addon + a
 * focused tool subset. Cheap + reversible: NO extra LLM call — routing is either
 * an explicit `mode` param or a fast keyword scorer over the user's message.
 *
 * `edit` is the default and is EXACTLY today's behavior (full toolset, no addon).
 */

export type ChatMode = "edit" | "research" | "brand" | "design";

export const CHAT_MODES: readonly ChatMode[] = [
  "edit",
  "research",
  "brand",
  "design",
];

export interface ModeSpec {
  mode: ChatMode;
  /** Injected after the persona/brand blocks. Empty for `edit`. */
  systemPromptAddon: string;
  /**
   * The subset of tool names this mode offers. `undefined` = ALL tools (edit).
   * Read + orientation tools are always merged in (see `toolsForMode`).
   */
  allowedToolNames?: string[];
}

/**
 * Orientation / read tools every mode needs regardless of focus, so the agent
 * can always look before it acts and report back.
 */
const ALWAYS_TOOLS: readonly string[] = [
  "getAgentOverview",
  "listProjects",
  "openProject",
  "context",
  "viewProjectAssets",
  "viewItemDetails",
  "captureFrame",
];

/** research — "find & fetch": search / stock / b-roll / transcript tools. */
const RESEARCH_TOOLS: readonly string[] = [
  "searchProjectAssets",
  "detectFillers",
  "viewReferenceVideo",
  "setReferenceVideo",
  "importFromDir",
  "addMedia",
  // Optional modules (present only when their tool file landed) — harmless if absent.
  "searchStockMedia",
  "importStockMedia",
  "suggestBroll",
];

/** brand — "make it on-brand": brand-kit ingest/apply + persona + styling. */
const BRAND_TOOLS: readonly string[] = [
  "browseTemplatesAndStyles",
  "setTemplate",
  "editProperties",
  "addText",
  "addCaptions",
  "listCaptionTemplates",
  // Optional brand/persona modules.
  "ingestBrandKit",
  "createBrandKit",
  "listBrandKits",
  "updateBrandKit",
  "applyBrandKit",
  "listPersonas",
  "setPersona",
  "createPersona",
  "updatePersona",
];

/** design — "compose the frame": layout / motion-graphic / caption / shape. */
const DESIGN_TOOLS: readonly string[] = [
  "layoutItem",
  "addText",
  "addShape",
  "addCaptions",
  "listCaptionTemplates",
  "addMotionGraphic",
  "browsePresets",
  "editMotionGraphic",
  "transformItem",
  "moveItem",
  "changeTrack",
  "editProperties",
  "createMask",
  "editMaskProperties",
  "removeMask",
  "writeKeyframes",
  "writeEffects",
  "listEffects",
  "getEffectDetails",
];

const RESEARCH_ADDON = `## Active mode: RESEARCH ("find & fetch")

You are in research mode. Focus on FINDING and FETCHING the right material, not
composing the final frame. Use \`searchProjectAssets\` for semantic search over
the user's footage, \`detectFillers\` to survey transcript issues, and (when
available) stock/b-roll search + import tools. Locate the best moments, report
what you found with timestamps, and only place media the user asked for. Defer
heavy styling/animation to design mode.`;

const BRAND_ADDON = `## Active mode: BRAND ("make it on-brand")

You are in brand mode. Every choice should reinforce the project's identity.
Prefer the attached brand kit's colors, fonts, voice, hashtags, and CTA. Ingest
or apply a brand kit when asked, keep typography and captions consistent, and
apply project templates/styles rather than one-off ad-hoc colors. If no kit is
attached, offer to ingest one from a URL.`;

const DESIGN_ADDON = `## Active mode: DESIGN ("compose the frame")

You are in design mode. Focus on layout, motion, and legibility. PREFER the
Layout DSL over raw pixel math: place items with named anchors (\`anchor\` on
addText/addShape/addMotionGraphic/addCaptions, or the \`layoutItem\` tool) such as
\`lower-third\`, \`title-safe\`, or \`safe-zone-centered\` — the last keeps text clear
of the TikTok/Reels action rail and caption band on vertical/social projects.
Use motion-graphic presets for lower-thirds/titles/cards, keyframes for motion,
and verify with \`captureFrame\`.`;

export const MODE_SPECS: Record<ChatMode, ModeSpec> = {
  edit: { mode: "edit", systemPromptAddon: "" }, // all tools, today's behavior
  research: {
    mode: "research",
    systemPromptAddon: RESEARCH_ADDON,
    allowedToolNames: [...ALWAYS_TOOLS, ...RESEARCH_TOOLS],
  },
  brand: {
    mode: "brand",
    systemPromptAddon: BRAND_ADDON,
    allowedToolNames: [...ALWAYS_TOOLS, ...BRAND_TOOLS],
  },
  design: {
    mode: "design",
    systemPromptAddon: DESIGN_ADDON,
    allowedToolNames: [...ALWAYS_TOOLS, ...DESIGN_TOOLS],
  },
};

/** Keyword scorers, checked in priority order on a ties. Word-ish boundaries. */
const KEYWORDS: Record<Exclude<ChatMode, "edit">, RegExp[]> = {
  research: [
    /\bfind\b/,
    /\bsearch(?:ing)?\b/,
    /\bb-?roll\b/,
    /\bstock\b/,
    /\bfootage\b/,
    /\bwhere('?s| is)\b.*\b(clip|moment|part|scene)\b/,
    /\blook (for|up)\b/,
    /\bfetch\b/,
    /\bsource\b/,
  ],
  brand: [
    /\bbrand\b/,
    /\bon-?brand\b/,
    /\blogo\b/,
    /\bbrand kit\b/,
    /\bgot2eat\b/,
    /\bpalette\b/,
    /\bidentity\b/,
    /\bhashtag/,
    /\bpersona\b/,
    /\bvoice\b/,
  ],
  design: [
    /\blayout\b/,
    /\btitle\b/,
    /\bcaption/,
    /\blower[- ]?third\b/,
    /\bposition\b/,
    /\banchor\b/,
    /\bsafe[- ]?zone\b/,
    /\bplace (it|the|a)\b/,
    /\balign\b/,
    /\bmotion graphic/,
    /\bcompose\b/,
    /\bframe\b/,
  ],
};

/**
 * Route a message to a mode with a fast keyword scorer (NO LLM call). Counts
 * keyword hits per candidate mode; the highest score wins, ties broken by the
 * order research → brand → design; zero hits → `edit`.
 */
export function routeByHeuristic(message: string): ChatMode {
  const text = message.toLowerCase();
  const scores: Record<Exclude<ChatMode, "edit">, number> = {
    research: 0,
    brand: 0,
    design: 0,
  };
  for (const mode of ["research", "brand", "design"] as const) {
    for (const re of KEYWORDS[mode]) if (re.test(text)) scores[mode]++;
  }
  let best: ChatMode = "edit";
  let bestScore = 0;
  for (const mode of ["research", "brand", "design"] as const) {
    if (scores[mode] > bestScore) {
      best = mode;
      bestScore = scores[mode];
    }
  }
  return best;
}

/** Coerce an untrusted `mode` param to a valid ChatMode, else null. */
export function parseMode(raw: unknown): ChatMode | null {
  if (typeof raw !== "string") return null;
  const m = raw.trim().toLowerCase();
  return (CHAT_MODES as readonly string[]).includes(m) ? (m as ChatMode) : null;
}

/**
 * Resolve the active mode for a request: an explicit valid `mode` wins; else
 * "auto" / absent → the keyword heuristic over the last user message.
 */
export function resolveMode(
  explicit: unknown,
  lastUserMessage: string,
): ChatMode {
  const parsed = parseMode(explicit);
  if (parsed) return parsed;
  // "auto" (or anything unrecognized) → heuristic.
  return routeByHeuristic(lastUserMessage);
}

/**
 * Filter the full tool-def list to the mode's subset. `edit` (or a mode with no
 * allowlist) returns the list unchanged. Names in an allowlist that aren't
 * present (optional modules not loaded) are simply skipped.
 */
export function toolsForMode(mode: ChatMode, toolDefs: ToolDef[]): ToolDef[] {
  const spec = MODE_SPECS[mode];
  if (!spec.allowedToolNames) return toolDefs;
  const allow = new Set(spec.allowedToolNames);
  return toolDefs.filter((d) => allow.has(d.name));
}

/** The system-prompt addon for a mode ("" for edit). */
export function promptAddonForMode(mode: ChatMode): string {
  return MODE_SPECS[mode].systemPromptAddon;
}
