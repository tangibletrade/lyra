import { z } from "zod";
import {
  guard,
  jsonContent,
  errorContent,
  resolveProjectId,
  type ToolResult,
} from "./helpers.js";
import { exportProjectFcpxml, exportProjectEdl } from "../nle/index.js";

/**
 * G2 MCP module — NLE interchange export. Loaded by `tools.ts` via
 * `loadOptionalToolModules` (same flat-register pattern as the stock/reframe/
 * thumbnail modules). Absent module → no-op.
 *
 *   exportNLE {projectId?, format} — returns the FCPXML or CMX3600 EDL TEXT for
 *     a project the caller owns (owner-scoped: another user's project → NOT_FOUND
 *     because the underlying getProject reads the current user via ALS).
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type NleToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterNleTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: NleToolHandler,
) => void;

export interface NleToolDeps {
  [k: string]: unknown;
}

export function registerNleTools(
  register: RegisterNleTool,
  _deps: NleToolDeps = {},
): void {
  void _deps;

  register(
    "exportNLE",
    "Export the timeline to a professional NLE interchange format so an editor can finish in Premiere Pro or DaVinci Resolve. format 'fcpxml' returns a FCPXML 1.9 document (imports into both Premiere and Resolve — resources + a sequence/spine of clips positioned by timeline offset, frame-accurate to the project fps; video/audio/image map to clips, text to titles, shapes/captions/motion-graphics to documented gap placeholders). format 'edl' returns a CMX3600 EDL (single primary video track: numbered cut/dissolve events with source + record timecodes). Returns the file text plus what mapped and what didn't. Owner-scoped.",
    {
      projectId: z
        .string()
        .optional()
        .describe(
          "Target project id. Optional — falls back to the active project, or the sole project if only one exists.",
        ),
      format: z
        .enum(["fcpxml", "edl"])
        .describe("'fcpxml' (Premiere/DaVinci) or 'edl' (CMX3600)."),
    },
    async (args: { projectId?: string; format: "fcpxml" | "edl" }) =>
      guard(async () => {
        const id = await resolveProjectId(args.projectId);
        if (args.format === "fcpxml") {
          const out = await exportProjectFcpxml(id);
          if (!out) return errorContent(`NOT_FOUND: project not found: ${id}`);
          return jsonContent({
            format: "fcpxml",
            filename: `${out.baseName}.fcpxml`,
            contentType: "application/xml",
            clipCount: out.result.clipCount,
            dropped: out.result.dropped,
            content: out.result.xml,
          });
        }
        const out = await exportProjectEdl(id);
        if (!out) return errorContent(`NOT_FOUND: project not found: ${id}`);
        return jsonContent({
          format: "edl",
          filename: `${out.baseName}.edl`,
          contentType: "text/plain",
          eventCount: out.result.eventCount,
          notes: out.result.notes,
          content: out.result.edl,
        });
      }),
  );
}
