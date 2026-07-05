import { z } from "zod";
import { nanoid } from "nanoid";
import { Project } from "@lyra/timeline";
import {
  guard,
  jsonContent,
  resolveProjectId,
  loadProject,
  setActiveProject,
  contextLite,
  type ToolResult,
} from "./helpers.js";
import { createProject as dbCreateProject } from "../db/repo.js";
import {
  saveProjectAsTemplate,
  listUserTemplates,
  getUserTemplate,
  projectFromSkeleton,
} from "../services/templates.js";

/**
 * Wave 16-Q2 user-template MCP tools, in their own module so the tool-registry
 * in tools.ts wires them in without merge conflicts (same flat register shape as
 * tools-thumbnails.ts / tools-checkpoints.ts). `registerTemplateTools(register,
 * deps)` receives (name, description, inputSchema, handler).
 *
 * - saveAsTemplate: store the current project's structure/style/canvas as a
 *   reusable template with empty media slots.
 * - listMyTemplates: enumerate saved user templates.
 * - createFromTemplate: mint a new project from a saved template (empty slots).
 *
 * WIRING: exposed via `loadOptionalToolModules()` in tools.ts (dynamic import +
 * registerExtraTools), mirroring the trends/article/thumbnail blocks.
 *
 * NOTE: the built-in `createProject` tool in tools.ts also accepts a
 * `userTemplateId` param (added in this wave) so create-from-template works
 * from the primary constructor too.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TemplateToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterTemplateTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: TemplateToolHandler,
) => void;

export interface TemplateToolDeps {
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

export function registerTemplateTools(
  register: RegisterTemplateTool,
  _deps: TemplateToolDeps = {},
): void {
  void _deps;

  register(
    "saveAsTemplate",
    "Save the current project as a reusable USER template. Stores the timeline STRUCTURE (tracks + items), project style, and canvas format — but strips every media reference to an empty placeholder SLOT (assetIds do not travel). Later, createProject with the returned templateId (or createFromTemplate) rebuilds the layout with empty slots for the user to fill. Params: name (required), description (optional).",
    {
      ...projectIdParam,
      name: z.string().describe("Template name."),
      description: z.string().optional().describe("Optional description."),
    },
    async ({ projectId, name, description }) =>
      guard(async () => {
        const id = await resolveProjectId(projectId);
        const project = await loadProject(id);
        if (!name || !name.trim()) {
          throw new Error("INVALID_ARGS: name is required.");
        }
        const template = await saveProjectAsTemplate(
          project,
          name,
          description ?? "",
        );
        return jsonContent({
          template,
          note: `Saved "${template.name}" with ${template.slotCount} empty media slot(s). Create a project from it with createProject({ userTemplateId: "${template.id}" }).`,
        });
      }),
  );

  register(
    "listMyTemplates",
    "List the user's saved templates (from saveAsTemplate) with id, name, description, canvas size, and how many empty media slots each has. Pass a template's id to createProject as `userTemplateId` (or to createFromTemplate) to start a new project from it.",
    {},
    async () =>
      guard(async () => {
        const templates = await listUserTemplates();
        return jsonContent({ templates, count: templates.length });
      }),
  );

  register(
    "createFromTemplate",
    "Create a new project from a saved USER template (see listMyTemplates). Rebuilds the template's layout/style/canvas with EMPTY media slots the user then fills. Params: templateId (required), name (optional — defaults to the template name). Makes the new project active.",
    {
      templateId: z.string().describe("Saved user template id (utpl_…)."),
      name: z.string().optional().describe("New project name (default: template name)."),
    },
    async ({ templateId, name }) =>
      guard(async () => {
        const tpl = await getUserTemplate(templateId);
        if (!tpl) throw new Error(`NOT_FOUND: template not found: ${templateId}`);
        const id = `proj_${nanoid(10)}`;
        const built = projectFromSkeleton(tpl.skeleton, id, name ?? tpl.name);
        const project = Project.parse(built.project);
        await dbCreateProject(project);
        setActiveProject(id);
        return jsonContent({
          project: {
            id: project.id,
            name: project.name,
            width: project.width,
            height: project.height,
            fps: project.fps,
            template: project.template,
            style: project.style,
            version: project.version,
          },
          fromTemplate: tpl.id,
          slotCount: built.slotCount,
          note: `Created "${project.name}" from template. ${built.slotCount} empty media slot(s) need filling — add footage from the Assets panel.`,
          contextLite: contextLite(project),
        });
      }),
  );
}
