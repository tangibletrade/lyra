import { getProject, listAssets, listProjects, listExportedProjectIds } from "../db/repo.js";
import { learnStyle, toPersonaPatch, type LearnSample, type LearnedStyle } from "../ai/style-learn.js";
import { getPersona, updatePersona, type Persona, type PersonaPatch } from "./store.js";

/**
 * "Learn my house style from the vlogs I already finished" — the sampling +
 * apply glue shared by the `POST /personas/:id/learn` route and the
 * `learnPersonaStyle` MCP tool, so the two never drift. The actual analysis
 * is pure and lives in `ai/style-learn.ts`; this module's only job is
 * gathering the sample (exported projects, or a recency fallback) and
 * optionally writing the result back onto the persona.
 */

export interface LearnPersonaOptions {
  /** Explicit projects to learn from. When omitted, sampled automatically. */
  projectIds?: string[];
  /** Write the learned patch onto the persona (default false: preview only). */
  apply?: boolean;
  /** Max projects to sample when no explicit `projectIds` is given. */
  limit?: number;
}

export interface LearnPersonaResult {
  learned: LearnedStyle;
  patch: PersonaPatch;
  persona?: Persona;
  sampledProjectIds: string[];
}

export type LearnPersonaErrorCode = "NOT_FOUND" | "NO_SAMPLES";

export class LearnPersonaError extends Error {
  code: LearnPersonaErrorCode;
  constructor(code: LearnPersonaErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "LearnPersonaError";
  }
}

/** Any track with at least one video item — the recency fallback's bar for "usable". */
function hasVideoItem(project: { tracks: Array<{ items: Array<{ type: string }> }> }): boolean {
  return project.tracks.some((t) => t.items.some((it) => it.type === "video"));
}

export async function learnPersonaStyle(
  personaId: string,
  opts: LearnPersonaOptions = {},
): Promise<LearnPersonaResult> {
  const persona = await getPersona(personaId);
  if (!persona) {
    throw new LearnPersonaError("NOT_FOUND", `PERSONA_NOT_FOUND: ${personaId}`);
  }

  const limit = opts.limit ?? 10;
  let projectIds = opts.projectIds;
  if (projectIds === undefined) {
    projectIds = await listExportedProjectIds(limit);
    if (!projectIds.length) {
      // Fallback: most recently updated projects that actually have a video item.
      const summaries = await listProjects();
      const fallback: string[] = [];
      for (const s of summaries) {
        if (fallback.length >= limit) break;
        const row = await getProject(s.id);
        if (row && hasVideoItem(row.project)) fallback.push(s.id);
      }
      projectIds = fallback;
    }
  }

  const samples: LearnSample[] = [];
  const sampledProjectIds: string[] = [];
  for (const id of projectIds) {
    try {
      const row = await getProject(id);
      if (!row) continue;
      const assets = await listAssets(id);
      samples.push({
        project: row.project,
        assets: assets.map((a) => ({ id: a.id, filename: a.filename, kind: a.kind })),
      });
      sampledProjectIds.push(id);
    } catch {
      // Skip a project we can't load rather than fail the whole learn pass.
    }
  }

  const learned = learnStyle(samples);
  if (learned.sampleSize === 0) {
    throw new LearnPersonaError("NO_SAMPLES", "NO_SAMPLES: No usable finished vlogs to learn from.");
  }

  const patch = toPersonaPatch(learned);

  let updated: Persona | undefined;
  if (opts.apply) {
    updated = (await updatePersona(personaId, patch)) ?? undefined;
  }

  return { learned, patch, persona: updated, sampledProjectIds };
}
