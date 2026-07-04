import Anthropic from "@anthropic-ai/sdk";
import { CODE_CONTRACT, EXAMPLE_PRESETS } from "./contract.js";

/**
 * The scout's LLM surface. Kept SEPARATE from the Wave-7 chat client
 * (chat/anthropic-client.ts) because the scout needs the Anthropic `web_search`
 * server tool, which that client's ChatModelClient contract does not expose.
 * We use the @anthropic-ai/sdk directly here (BYOK key from chat settings/env,
 * same resolution as chat) so the trend surface is fully self-contained and
 * never touches chat/*.
 *
 * The interface `ScoutLLM` is what runTrendScout depends on; a test can inject a
 * canned implementation (see makeStubScoutLLM) so the whole pipeline runs with
 * no network and no key.
 */

/** One scouted format from the discovery call. */
export interface ScoutedTrend {
  name: string;
  why: string;
}

/** The JSON a per-trend generation call must return alongside the code. */
export interface GeneratedPreset {
  name: string;
  title: string;
  description: string;
  code: string;
  defaultProps: Record<string, unknown>;
  durationHint: number;
  previewFrame: number;
}

export interface ScoutLLM {
  /** Discovery: return N currently-viral short-form formats. */
  discoverTrends(count: number): Promise<ScoutedTrend[]>;
  /**
   * Generation: author a dynamic-MG preset for `trend`. `retryError`, when
   * present, is the validation failure from a prior attempt to feed back.
   */
  generatePreset(
    trend: ScoutedTrend,
    retryError?: string,
  ): Promise<GeneratedPreset>;
  /** Human label for logs (e.g. "anthropic:web_search" / "anthropic" / "stub"). */
  readonly label: string;
}

/* --------------------------- prompt builders ------------------------------ */

const DISCOVERY_PROMPT = (count: number): string =>
  `Identify ${count} short-form video graphic/caption FORMATS that are currently ` +
  `popular on TikTok, Reels, and YouTube Shorts. Focus on reusable VISUAL formats ` +
  `(caption styles, hook cards, meme layouts, stat/number reveals, POV titles, ` +
  `countdown bugs, "text pop" kinetic type, etc.) — NOT specific memes or audio.\n\n` +
  `Return ONLY a JSON array of exactly ${count} objects, each:\n` +
  `{ "name": "<short kebab-case id, e.g. pov-title-card>", "why": "<one line on why it works>" }\n` +
  `No prose, no markdown fences — just the JSON array.`;

const GENERATION_PROMPT = (
  trend: ScoutedTrend,
  retryError?: string,
): string => {
  const retry = retryError
    ? `\n\nYOUR PREVIOUS ATTEMPT FAILED VALIDATION with this error:\n${retryError}\n` +
      `Fix it. Common causes: importing something other than react/remotion, ` +
      `using Math.random (use Remotion's random(seed) instead), referencing ` +
      `document/window, or not default-exporting a component.\n`
    : "";
  return (
    `Author a Lyra dynamic motion-graphic PRESET that recreates this viral ` +
    `short-form format:\n\nFORMAT: ${trend.name}\nWHY IT WORKS: ${trend.why}\n\n` +
    `=== CODE CONTRACT ===\n${CODE_CONTRACT}\n\n` +
    `=== TWO EXAMPLE PRESETS (follow this style/structure) ===\n${EXAMPLE_PRESETS}\n\n` +
    `=== YOUR TASK ===\n` +
    `Design a self-contained, text-driven preset for a 1080x1920 vertical canvas ` +
    `(but keep it responsive — read useVideoConfig). It must animate over its full ` +
    `duration, not freeze after entry. Use ONLY react + remotion. All randomness ` +
    `MUST use Remotion's random(seed) — never Math.random (renders must be ` +
    `deterministic). No fetch/eval/import()/document/window.${retry}\n\n` +
    `Return ONLY a single JSON object (no markdown fences, no prose) with EXACTLY ` +
    `these keys:\n` +
    `{\n` +
    `  "name": "<kebab-case id>",\n` +
    `  "title": "<short human title>",\n` +
    `  "description": "<one line>",\n` +
    `  "code": "<the full TSX source as a JSON string; default-export a component>",\n` +
    `  "defaultProps": { ...sample props the component reads... },\n` +
    `  "durationHint": <seconds, 2..8>,\n` +
    `  "previewFrame": <a frame index that shows the format at its best, e.g. 30>\n` +
    `}`
  );
};

/* ------------------------- JSON extraction -------------------------------- */

/** Pull the first JSON array out of a model text response. */
export function extractJsonArray(text: string): unknown[] {
  const cleaned = stripFences(text);
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start === -1 || end === -1 || end < start) {
    throw new Error("no JSON array found in response");
  }
  const parsed = JSON.parse(cleaned.slice(start, end + 1));
  if (!Array.isArray(parsed)) throw new Error("expected a JSON array");
  return parsed;
}

/** Pull the first JSON object out of a model text response. */
export function extractJsonObject(text: string): Record<string, unknown> {
  const cleaned = stripFences(text);
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) {
    throw new Error("no JSON object found in response");
  }
  const parsed = JSON.parse(cleaned.slice(start, end + 1));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("expected a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function stripFences(text: string): string {
  return text.replace(/```(?:json)?/gi, "").trim();
}

/** Coerce a raw parsed object into a GeneratedPreset (throws on missing code). */
export function coercePreset(obj: Record<string, unknown>): GeneratedPreset {
  const code = obj.code;
  if (typeof code !== "string" || code.trim().length === 0) {
    throw new Error("generated preset has no `code` string");
  }
  const name =
    typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : "trend";
  const title =
    typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : name;
  const description =
    typeof obj.description === "string" ? obj.description : "";
  const durationHint =
    typeof obj.durationHint === "number" && obj.durationHint > 0
      ? Math.min(30, obj.durationHint)
      : 5;
  const previewFrame =
    typeof obj.previewFrame === "number" && obj.previewFrame >= 0
      ? Math.round(obj.previewFrame)
      : 0;
  const defaultProps =
    obj.defaultProps && typeof obj.defaultProps === "object"
      ? (obj.defaultProps as Record<string, unknown>)
      : {};
  return { name, title, description, code, defaultProps, durationHint, previewFrame };
}

/* -------------------------- Anthropic implementation ---------------------- */

/**
 * Real scout backed by @anthropic-ai/sdk. Adds the `web_search` server tool to
 * the discovery call when available; on any tool error it retries WITHOUT the
 * tool (knowledge-only), so a plan that lacks web_search still degrades cleanly.
 */
export function createAnthropicScout(apiKey: string, model: string): ScoutLLM {
  const client = new Anthropic({ apiKey });
  let webSearchOk = true;

  async function complete(
    prompt: string,
    useWebSearch: boolean,
  ): Promise<string> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tools: any[] =
      useWebSearch && webSearchOk
        ? [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }]
        : [];
    const res = await client.messages.create({
      model,
      max_tokens: 4096,
      messages: [{ role: "user", content: prompt }],
      ...(tools.length ? { tools } : {}),
    });
    let out = "";
    for (const block of res.content) {
      if (block.type === "text") out += block.text;
    }
    return out;
  }

  return {
    label: "anthropic",
    async discoverTrends(count: number): Promise<ScoutedTrend[]> {
      let text: string;
      try {
        text = await complete(DISCOVERY_PROMPT(count), true);
      } catch (err) {
        // web_search unsupported on this key/plan → degrade to knowledge-only.
        webSearchOk = false;
        // eslint-disable-next-line no-console
        console.warn(
          "[trends] web_search failed, falling back to knowledge-only:",
          err instanceof Error ? err.message : err,
        );
        text = await complete(DISCOVERY_PROMPT(count), false);
      }
      const arr = extractJsonArray(text);
      return arr
        .filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null)
        .map((x) => ({
          name: String((x as { name?: unknown }).name ?? "trend").trim(),
          why: String((x as { why?: unknown }).why ?? "").trim(),
        }))
        .filter((t) => t.name.length > 0);
    },
    async generatePreset(
      trend: ScoutedTrend,
      retryError?: string,
    ): Promise<GeneratedPreset> {
      const text = await complete(GENERATION_PROMPT(trend, retryError), false);
      return coercePreset(extractJsonObject(text));
    },
  };
}

/* ------------------------------ test stub --------------------------------- */

/**
 * A scripted scout for tests: returns fixed trends + fixed presets, ignoring the
 * prompt. `presets` is the list generation returns in order (one per trend).
 */
export function makeStubScoutLLM(
  trends: ScoutedTrend[],
  presets: GeneratedPreset[],
): ScoutLLM {
  let idx = 0;
  return {
    label: "stub",
    async discoverTrends(): Promise<ScoutedTrend[]> {
      return trends;
    },
    async generatePreset(): Promise<GeneratedPreset> {
      const p = presets[Math.min(idx, presets.length - 1)];
      idx += 1;
      if (!p) throw new Error("stub scout has no preset to return");
      return p;
    },
  };
}
