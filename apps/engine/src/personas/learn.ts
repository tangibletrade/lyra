import { getProject, listAssets, listProjects, listExportedProjectIds, type AssetMeta } from "../db/repo.js";
import { learnStyle, toPersonaPatch, type LearnSample, type LearnedStyle } from "../ai/style-learn.js";
import { alignPostedToRaw, editNotesFrom, type EditAlignment, type RawSource } from "../ai/edit-alignment.js";
import { asTranscript } from "../ai/reference-draft.js";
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
  /** One entry per sampled project that had both raw footage and a posted reference to align. */
  alignments: Array<{ projectId: string; keptFraction: number; reorderedFraction: number; spans: number }>;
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

/**
 * "Learn from my editing": when a project's assets carry BOTH a transcribed
 * reference (the creator's posted video, `isReference: true`) and at least
 * one transcribed raw (non-reference) video clip, align the posted transcript
 * back onto the raw footage. Raw sources are ordered by `recordedAt` (ffprobe
 * capture time) when available, else by asset list order (already
 * `created_at ASC` from `listAssets`) — `Array.prototype.sort` is stable, so
 * assets without a `recordedAt` keep their relative list order.
 */
function alignmentFor(assets: AssetMeta[]): EditAlignment | undefined {
  const referenceAsset = assets.find((a) => a.isReference);
  const postedTranscript = referenceAsset ? asTranscript(referenceAsset.transcript) : undefined;
  if (!postedTranscript) return undefined;

  const rawAssets = assets.filter(
    (a) => !a.isReference && a.kind === "video" && asTranscript(a.transcript),
  );
  if (!rawAssets.length) return undefined;

  const ordered = [...rawAssets].sort((a, b) => {
    if (a.recordedAt && b.recordedAt) return a.recordedAt < b.recordedAt ? -1 : a.recordedAt > b.recordedAt ? 1 : 0;
    if (a.recordedAt) return -1;
    if (b.recordedAt) return 1;
    return 0;
  });
  const rawSources: RawSource[] = ordered.map((a, i) => ({
    assetId: a.id,
    filename: a.filename,
    order: i,
    transcript: asTranscript(a.transcript)!,
  }));
  return alignPostedToRaw(rawSources, postedTranscript);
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
  const editAlignments: Array<{ projectId: string; alignment: EditAlignment }> = [];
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

      try {
        const alignment = alignmentFor(assets);
        if (alignment) editAlignments.push({ projectId: id, alignment });
      } catch {
        // Editing alignment is best-effort; a bad transcript must not sink
        // the whole learn pass.
      }
    } catch {
      // Skip a project we can't load rather than fail the whole learn pass.
    }
  }

  const learned = learnStyle(samples);
  if (learned.sampleSize === 0) {
    throw new LearnPersonaError("NO_SAMPLES", "NO_SAMPLES: No usable finished vlogs to learn from.");
  }

  const patch = toPersonaPatch(learned);

  if (editAlignments.length) {
    const editNotes = editNotesFrom(editAlignments.map((e) => e.alignment));
    if (editNotes) patch.editNotes = editNotes;

    const avgKeptPct = Math.round(
      (editAlignments.reduce((sum, e) => sum + e.alignment.keptFraction, 0) / editAlignments.length) * 100,
    );
    learned.evidence.push(
      `Editing: kept ${avgKeptPct}% of the talking across ${editAlignments.length} posted vlog${editAlignments.length === 1 ? "" : "s"}.`,
    );
  }

  let updated: Persona | undefined;
  if (opts.apply) {
    updated = (await updatePersona(personaId, patch)) ?? undefined;
  }

  return {
    learned,
    patch,
    persona: updated,
    sampledProjectIds,
    alignments: editAlignments.map((e) => ({
      projectId: e.projectId,
      keptFraction: e.alignment.keptFraction,
      reorderedFraction: e.alignment.reorderedFraction,
      spans: e.alignment.spans.length,
    })),
  };
}
