import { projectDuration, type Project } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import { resolveModel } from "../chat/config.js";
import type { ModelMessage } from "../chat/model.js";
import { timelineUtterances } from "./transcript-map.js";

/**
 * LinkedIn article/post writer (Wave 8 Agent G).
 *
 * Reuses the Wave 7 chat model client + settings/env resolution (respecting the
 * NOT_CONFIGURED path — the caller surfaces that as a clean 400). Builds a
 * one-shot prompt from the project's transcript utterances, tags, title, and
 * duration, and returns markdown. No tools, no streaming loop — a single turn.
 */

export type ArticleTone = "professional" | "casual" | "thought-leader";
export type ArticleLength = "post" | "article";

export interface WriteArticleInput {
  tone?: ArticleTone;
  length?: ArticleLength;
}

export interface ArticleContext {
  project: Project;
  assets: AssetMeta[];
}

const TONE_GUIDE: Record<ArticleTone, string> = {
  professional:
    "Polished, credible, and clear. Industry-aware but not stuffy. First person, confident.",
  casual:
    "Warm, conversational, and human. Short sentences, a little personality, light emoji use OK.",
  "thought-leader":
    "Opinionated and forward-looking. Lead with a sharp point of view; frame a lesson or a trend.",
};

const LENGTH_GUIDE: Record<ArticleLength, string> = {
  post:
    "A LinkedIn POST: ~120-200 words. Punchy hook line, 2-3 short paragraphs, tight.",
  article:
    "A LinkedIn ARTICLE: ~400-600 words with 2-3 short section headers (## …), more narrative depth.",
};

/** Gather transcript utterance text from the timeline (best-effort, capped). */
function collectTranscript(project: Project, assets: AssetMeta[]): string {
  const utts = timelineUtterances(project, assets);
  if (utts.length === 0) return "";
  const text = utts
    .map((u) => u.text.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  // Cap to keep the prompt bounded (~4000 chars of transcript).
  return text.length > 4000 ? text.slice(0, 4000) + "…" : text;
}

/** Distinct tags across the project's assets (capped). */
function collectTags(assets: AssetMeta[]): string[] {
  const set = new Set<string>();
  for (const a of assets) {
    for (const t of a.tags ?? []) {
      const tag = t.trim();
      if (tag) set.add(tag);
    }
  }
  return [...set].slice(0, 20);
}

/** Build the system + user prompt for the article generation turn. */
export function buildArticlePrompt(
  ctx: ArticleContext,
  input: WriteArticleInput,
): { system: string; user: string } {
  const tone: ArticleTone = input.tone ?? "professional";
  const length: ArticleLength = input.length ?? "post";
  const { project, assets } = ctx;

  const transcript = collectTranscript(project, assets);
  const tags = collectTags(assets);
  const durationSec = Math.round(projectDuration(project));

  const system = [
    "You are an expert LinkedIn ghostwriter. You turn a video's content into a",
    "high-performing LinkedIn post or article in Markdown.",
    "",
    `TONE: ${tone} — ${TONE_GUIDE[tone]}`,
    `FORMAT: ${LENGTH_GUIDE[length]}`,
    "",
    "ALWAYS include, in order:",
    "1. A strong one-line HOOK as the very first line (no header).",
    "2. The narrative body (paragraphs; for an article, use ## section headers).",
    "3. A '**Key takeaways**' block with 3-5 concise bullet points.",
    "4. A clear call-to-action line (invite comments / follow / watch).",
    "5. A final line of 3-5 relevant #hashtags.",
    "",
    "Write ONLY the Markdown. No preamble, no explanation, no code fences.",
  ].join("\n");

  const parts: string[] = [];
  parts.push(`Video title: ${project.name || "Untitled"}`);
  parts.push(`Approx duration: ${durationSec}s`);
  if (tags.length) parts.push(`Content tags: ${tags.join(", ")}`);
  if (transcript) {
    parts.push("");
    parts.push("Transcript (what is said in the video):");
    parts.push(transcript);
  } else {
    parts.push("");
    parts.push(
      "No transcript is available. Base the post on the title and tags; keep it plausible and generic to the topic, do not invent specific quotes.",
    );
  }
  parts.push("");
  parts.push(
    `Write the LinkedIn ${length} now (${tone} tone), following the required structure.`,
  );

  return { system, user: parts.join("\n") };
}

/**
 * Generate the article markdown via the resolved model client. Throws
 * NotConfiguredError (from resolveModel) when no backend is configured — the
 * caller maps that to a 400. Single non-streaming turn.
 */
export async function generateArticle(
  ctx: ArticleContext,
  input: WriteArticleInput,
): Promise<{ markdown: string; tone: ArticleTone; length: ArticleLength; model: string; provider: string }> {
  const tone: ArticleTone = input.tone ?? "professional";
  const length: ArticleLength = input.length ?? "post";

  const { client, model, provider } = await resolveModel();
  const { system, user } = buildArticlePrompt(ctx, input);

  const messages: ModelMessage[] = [{ role: "user", content: user }];

  let text = "";
  const turn = await client.run(
    { system, messages, tools: [], model },
    (ev) => {
      if (ev.type === "text_delta") text += ev.text;
    },
  );

  // Prefer the assembled text blocks (some clients don't stream deltas).
  const blockText = turn.blocks
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("");
  const markdown = (blockText || text).trim();

  return { markdown, tone, length, model, provider };
}
