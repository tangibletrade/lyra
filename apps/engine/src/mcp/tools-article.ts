import { z } from "zod";
import {
  guard,
  jsonContent,
  resolveProjectId,
  loadProject,
} from "./helpers.js";
import { listAssets } from "../db/repo.js";
import { NotConfiguredError } from "../chat/config.js";
import {
  generateArticle,
  type ArticleLength,
  type ArticleTone,
} from "../ai/article.js";
import type { ToolResult } from "./helpers.js";

/**
 * Wave 8 (Agent G) article-writer MCP tool, in its own module so it wires into
 * tools.ts via the same optional-modules hook Agent F's checkpoints use. The
 * `register` callback is the flat (name, description, inputSchema, handler)
 * shape — identical to registerCheckpointTools — so the tool lands on BOTH the
 * MCP surface and the in-app chat loop.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ArticleToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterArticleTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: ArticleToolHandler,
) => void;

export interface ArticleToolDeps {
  [k: string]: unknown;
}

const projectIdParam = {
  projectId: z
    .string()
    .optional()
    .describe(
      "Target project id. Optional — falls back to the openProject active project, or the sole project if only one exists.",
    ),
};

export function registerArticleTools(
  register: RegisterArticleTool,
  _deps: ArticleToolDeps = {},
): void {
  void _deps;

  register(
    "writeArticle",
    "Generate a LinkedIn post or article (Markdown) from the project's video: its transcript, content tags, title, and duration. tone: professional | casual | thought-leader. length: post (~120-200 words) | article (~400-600 words with section headers). Returns markdown with a hook line, narrative, 3-5 takeaway bullets, a CTA, and 3-5 hashtags. Requires a configured chat model (ANTHROPIC_API_KEY / chat settings / Ollama) — errors NOT_CONFIGURED otherwise.",
    {
      ...projectIdParam,
      tone: z
        .enum(["professional", "casual", "thought-leader"])
        .optional()
        .describe("Writing tone (default professional)."),
      length: z
        .enum(["post", "article"])
        .optional()
        .describe("post = short LinkedIn post; article = long-form (default post)."),
    },
    async (args: { projectId?: string; tone?: ArticleTone; length?: ArticleLength }) =>
      guard(async () => {
        const pid = await resolveProjectId(args.projectId);
        const project = await loadProject(pid);
        const assets = await listAssets(pid);
        try {
          const result = await generateArticle(
            { project, assets },
            { tone: args.tone, length: args.length },
          );
          return jsonContent({
            projectId: pid,
            tone: result.tone,
            length: result.length,
            markdown: result.markdown,
            summary: `Wrote a ${result.length} (${result.tone} tone) — ${result.markdown.length} chars of markdown.`,
          });
        } catch (err) {
          if (err instanceof NotConfiguredError) {
            throw new Error(err.message);
          }
          throw err;
        }
      }),
  );
}
