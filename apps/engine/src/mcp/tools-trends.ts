import { z } from "zod";
import { guard, jsonContent, errorContent, type ToolResult } from "./helpers.js";
import { listActivePresets } from "../trends/store.js";
import { triggerManualScout } from "../trends/schedule.js";
import { ScoutNotConfiguredError } from "../trends/scout.js";

/**
 * Wave 9 trend-scout MCP tools, in their own module (mirroring
 * tools-checkpoints.ts) so tools.ts wires them in without merge conflicts via
 * the same flat (name, description, inputSchema, handler) register callback.
 *
 * - refreshTrendingPresets: run a manual scout (returns a summary).
 * - browseTrendingPresets: list the active "Trending" community presets.
 *
 * NOTE for the orchestrator: the spec also wants the built-in `browsePresets`
 * tool to gain the trending category (community presets merged into its
 * response with `source:"trending"`). `browsePresets` lives in tools.ts (not
 * this agent's file); the merge is a ~3-line TODO documented in the wave report.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TrendToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterTrendTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: TrendToolHandler,
) => void;

export interface TrendToolDeps {
  [k: string]: unknown;
}

export function registerTrendTools(
  register: RegisterTrendTool,
  _deps: TrendToolDeps = {},
): void {
  void _deps;

  register(
    "refreshTrendingPresets",
    "Run the trend scout NOW: the LLM discovers currently-viral short-form graphic/caption formats and authors each as a validated dynamic motion-graphic preset in the Trending category. Returns how many were created (plus duplicates/rejections). Requires an Anthropic API key (chat settings or env) — otherwise returns NOT_CONFIGURED. Runs on the AI queue; concurrent calls coalesce onto one run.",
    {},
    async () =>
      guard(async () => {
        try {
          const summary = await triggerManualScout();
          return jsonContent({
            created: summary.created,
            scouted: summary.scouted,
            duplicates: summary.duplicates,
            rejected: summary.rejected,
            createdPresets: summary.createdPresets,
            llm: summary.llm,
            summary: `Trend scout created ${summary.created} preset(s) from ${summary.scouted} scouted format(s) (${summary.duplicates.length} dup, ${summary.rejected.length} rejected).`,
          });
        } catch (err) {
          if (err instanceof ScoutNotConfiguredError) {
            return errorContent(err.message);
          }
          throw err;
        }
      }),
  );

  register(
    "browseTrendingPresets",
    "List the active Trending community presets (auto-authored by the trend scout). Each entry has id, name, title, description, source_note (the trend + date it's based on), durationHint, and previewFrame. These are dynamic-code motion graphics; add one with addMotionGraphic by passing its `code` (copy it onto the timeline item so it never breaks if the preset is later archived).",
    {},
    async () =>
      guard(async () => {
        const presets = await listActivePresets();
        return jsonContent({
          count: presets.length,
          presets: presets.map((p) => ({
            id: p.id,
            name: p.name,
            title: p.title,
            description: p.description,
            sourceNote: p.sourceNote,
            durationHint: p.durationHint,
            previewFrame: p.previewFrame,
            code: p.code,
            defaultProps: p.defaultProps,
            source: "trending" as const,
          })),
        });
      }),
  );
}
