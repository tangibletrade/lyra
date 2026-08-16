import { z } from "zod";
import { guard, jsonContent, errorContent, type ToolResult } from "./helpers.js";
import { SKILLS, getSkill, skillIndex } from "./skills.js";

/**
 * MCP module — the agent skill layer (see skills.ts for why it exists).
 * Loaded by `tools.ts` via `loadOptionalToolModules`, same flat-register
 * pattern as the other optional modules. Absent module → no-op.
 *
 *   listSkills  — the index: name + description + when to use. Cheap.
 *   loadSkill   — the full procedure for one skill.
 *
 * These are pure reads over static content: no project binding, no ownership
 * concerns, nothing to mutate.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SkillToolHandler = (args: any) => Promise<ToolResult>;

export type RegisterSkillTool = (
  name: string,
  description: string,
  inputSchema: Record<string, z.ZodTypeAny>,
  handler: SkillToolHandler,
) => void;

export interface SkillToolDeps {
  [k: string]: unknown;
}

export function registerSkillTools(
  register: RegisterSkillTool,
  _deps: SkillToolDeps = {},
): void {
  void _deps;

  register(
    "listSkills",
    "List Lyra's agent skills: short procedures for common editing jobs (captions, short-form assembly, beat sync, clip farm, generation, b-roll, audio cleanup, masking/keyframes, brand, delivery). Each entry says when it applies. Call this when a request maps to a multi-step editing job, then loadSkill the match BEFORE the first edit — the skills encode ordering and preconditions the tool list alone does not.",
    {},
    async () =>
      guard(async () =>
        jsonContent({
          skills: skillIndex(),
          usage:
            "loadSkill({name}) for the full procedure. Load before editing, not after.",
        }),
      ),
  );

  register(
    "loadSkill",
    "Load the full step-by-step procedure for one skill by name (see listSkills). Returns ordering, preconditions, the tools to use at each step, and the judgement calls that separate a good result from a merely valid one. Follow it in place of improvising a workflow; the user's explicit instructions still win over any skill default.",
    {
      name: z
        .string()
        .describe(
          `Skill name from listSkills. One of: ${SKILLS.map((s) => s.name).join(", ")}.`,
        ),
    },
    async (args: { name: string }) =>
      guard(async () => {
        const skill = getSkill(args.name);
        if (!skill) {
          return errorContent(
            `SKILL_NOT_FOUND: ${args.name}. Available: ${SKILLS.map((s) => s.name).join(", ")}`,
          );
        }
        return jsonContent({
          name: skill.name,
          description: skill.description,
          whenToUse: skill.whenToUse,
          skill: skill.body,
        });
      }),
  );
}
