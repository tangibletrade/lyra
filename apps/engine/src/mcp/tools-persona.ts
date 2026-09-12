import { z } from "zod";
import {
  guard,
  jsonContent,
  resolveProjectId,
  loadProject,
  contextLite,
  type ToolResult,
} from "./helpers.js";
import { applyOps } from "../services/apply-ops.js";
import { currentMutationSourceKind } from "./mutation-context.js";
import {
  listPersonas,
  getPersona,
  createPersona,
  updatePersona,
  type NewPersona,
} from "../personas/store.js";
import { learnPersonaStyle } from "../personas/learn.js";

/**
 * Wave 17 persona ("mode") MCP tools, in their own optional module (loaded by
 * tools.ts via loadOptionalToolModules, same flat-register pattern as the audio
 * / reframe / beats modules).
 *
 *   listPersonas   — list personas with all fields
 *   setPersona     — activate a persona on the project (setProjectPersona op)
 *   createPersona  — define a new persona
 *   updatePersona  — edit an existing persona
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PersonaToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterPersonaTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: PersonaToolHandler,
) => void;

export interface PersonaToolDeps {
  [k: string]: unknown;
}

const projectIdParam = {
  projectId: z
    .string()
    .optional()
    .describe(
      "Target project id. Optional — falls back to the active project, or the sole project if only one exists.",
    ),
};

const platformSchema = z.object({
  platform: z.string(),
  aspect: z.string(),
  durationTargetSec: z.number().positive(),
});

const personaFields = {
  name: z.string().describe("Display name."),
  description: z.string().optional(),
  tonePrompt: z.string().describe("The core voice/tone directive injected into the agent prompt."),
  platforms: z.array(platformSchema).optional(),
  captionTemplate: z.string().optional().describe("Caption template name (clean-bottom | bold-center-word | karaoke-highlight | subtle-lower)."),
  stylePreset: z.string().optional().describe("Project style preset applied on activation."),
  memeIntensity: z.number().int().min(0).max(3).optional().describe("0 = clean, 3 = maximum meme treatment."),
  sfxPalette: z.array(z.string()).optional(),
  hashtags: z.array(z.string()).optional(),
  cta: z.string().optional(),
  emojiPolicy: z.enum(["none", "sparing", "expressive", "food"]).optional(),
};

export function registerPersonaTools(
  register: RegisterPersonaTool,
  _deps: PersonaToolDeps = {},
): void {
  void _deps;

  register(
    "listPersonas",
    "List all editorial personas ('modes') with their full fields (tonePrompt, platforms, captionTemplate, stylePreset, memeIntensity 0-3, sfxPalette, hashtags, cta, emojiPolicy). Activate one on a project with setPersona so every creative decision follows it.",
    {},
    async () =>
      guard(async () => {
        const personas = await listPersonas();
        return jsonContent({ personas });
      }),
  );

  register(
    "setPersona",
    "Set (or clear) the active persona ('mode') on the project. When set, the chat system prompt and getAgentOverview gain a persona block, addCaptions defaults to the persona's caption template, and meme moves respect its meme intensity. Pass personaId (see listPersonas) or null to clear.",
    {
      ...projectIdParam,
      personaId: z
        .string()
        .nullable()
        .describe("Persona id to activate, or null to clear the project's persona."),
    },
    async (args: { projectId?: string; personaId: string | null }) =>
      guard(async () => {
        const id = await resolveProjectId(args.projectId);
        if (args.personaId) {
          const persona = await getPersona(args.personaId);
          if (!persona) {
            throw new Error(
              `PERSONA_NOT_FOUND: ${args.personaId}. Call listPersonas for valid ids.`,
            );
          }
        }
        const { project, version } = await applyOps(
          id,
          [{ op: "setProjectPersona", args: { personaId: args.personaId } }],
          { source: { kind: currentMutationSourceKind(), label: "setPersona" } },
        );
        const persona = args.personaId ? await getPersona(args.personaId) : null;
        return jsonContent({
          version,
          personaId: args.personaId,
          summary: args.personaId
            ? `Project is now in "${persona?.name ?? args.personaId}" mode.`
            : "Cleared the project's persona.",
          persona,
          contextLite: contextLite(project),
        });
      }),
  );

  register(
    "createPersona",
    "Create a new editorial persona ('mode'). Requires name + tonePrompt; optional platforms, captionTemplate, stylePreset, memeIntensity (0-3), sfxPalette, hashtags, cta, emojiPolicy.",
    personaFields,
    async (args: NewPersona) =>
      guard(async () => {
        const persona = await createPersona(args);
        return jsonContent({ persona, summary: `Created persona "${persona.name}".` });
      }),
  );

  register(
    "updatePersona",
    "Update an existing persona by id. Any provided field replaces the stored value (built-ins are editable). Returns the updated persona.",
    {
      personaId: z.string(),
      ...Object.fromEntries(
        Object.entries(personaFields).map(([k, v]) => [k, v.optional()]),
      ),
    },
    async (args: { personaId: string } & Partial<NewPersona>) =>
      guard(async () => {
        const { personaId, ...patch } = args;
        const persona = await updatePersona(personaId, patch);
        if (!persona) {
          throw new Error(`PERSONA_NOT_FOUND: ${personaId}`);
        }
        return jsonContent({ persona, summary: `Updated persona "${persona.name}".` });
      }),
  );

  register(
    "learnPersonaStyle",
    "Measure the creator's already-finished vlogs (exports, or their most recent edited projects) and propose persona values from what they actually shipped — caption template, per-aspect target length, meme intensity, SFX palette. Use this when the user says 'use my usual style', 'learn from my last videos', or asks to match the vibe of their previous vlogs. Defaults to a preview (apply: false); pass apply: true to write the learned values onto the persona.",
    {
      personaId: z.string(),
      projectIds: z
        .array(z.string())
        .optional()
        .describe("Specific projects to learn from. Omit to sample the creator's exported (or most recent) vlogs automatically."),
      apply: z
        .boolean()
        .optional()
        .describe("Write the learned values onto the persona (default false: preview only)."),
    },
    async (args: { personaId: string; projectIds?: string[]; apply?: boolean }) =>
      guard(async () => {
        const result = await learnPersonaStyle(args.personaId, {
          projectIds: args.projectIds,
          apply: args.apply,
        });
        return jsonContent(result);
      }),
  );
}
