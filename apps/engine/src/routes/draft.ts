import { Hono } from "hono";
import type { Project } from "@lyra/timeline";
import { getProject, listAssets, type AssetMeta } from "../db/repo.js";
import { planReferenceDraft, ReferenceDraftError } from "../ai/reference-draft.js";
import { planPacing, PacingError } from "../ai/pacing-ops.js";
import { buildCaptionOps, CaptionBuildError } from "../ai/caption-ops.js";
import { planGradeMatch, GradeError } from "../ai/grade-ops.js";
import { planAudioFixOps } from "../ai/audio-ops.js";
import { duckProject } from "../ai/ducking.js";
import { applyOps, type OpSpec } from "../services/apply-ops.js";

export const draftRoute = new Hono();

export interface DraftStageReport {
  stage: "place" | "pacing" | "captions" | "grade" | "audio";
  status: "applied" | "skipped";
  message: string;
  code?: string;
}

export interface DraftBuildResult {
  projectId: string;
  version: number;
  referenceFilename: string;
  stages: DraftStageReport[];
}

export interface DraftBuildOptions {
  assetId?: string;
  trackId?: string;
  /** Rebuild the placed clips even if the timeline already has some. */
  replace?: boolean;
  /** Lift the audio stage's per-span target to the reference's measured
   *  programme loudness (-14.2 LUFS) instead of the legacy -16 LUFS
   *  clip-consistency-only target. Default true; set false to opt out. */
  masterLoudness?: boolean;
}

/** Thrown with a stable HTTP-shaped code so both REST and MCP can map it. */
export class DraftBuildRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus: 404 | 422,
  ) {
    super(message);
    this.name = "DraftBuildRequestError";
  }
}

const BUILD_SOURCE = { kind: "mcp" as const, label: "draft/build" };

/** Resolve the project's reference video the same way /draft/plan does. */
function pickReference(assets: AssetMeta[], explicitId?: string): AssetMeta | undefined {
  return explicitId
    ? assets.find((a) => a.id === explicitId)
    : assets.find((a) => a.isReference && Array.isArray(a.sceneCuts));
}

/**
 * Plan-and-apply the whole reference-driven draft in one call: place shot-
 * matched footage (ai/reference-draft.ts), then chain the three follow-on
 * passes that already exist but had no caller wiring them together —
 * pacing (ai/pacing-ops.ts), captions (ai/caption-ops.ts), and grade
 * (ai/grade-ops.ts) — applying each stage's ops through the same
 * `applyOps` the REST `/ops/batch` route and every MCP tool use, so this is
 * one mutation-log entry per stage and every WS-connected editor updates
 * live exactly as if a human had clicked four buttons in a row.
 *
 * Each stage after `place` is independently best-effort: a stage whose
 * precondition doesn't hold (no transcript for captions, nothing left to
 * tighten, clip already within grade tolerance) is reported "skipped" with
 * the planner's own error code/message, and the stages before it stay
 * applied — a caption failure must never unwind the clips already placed.
 * Only `place` failing is fatal (there is nothing downstream to run against
 * an empty timeline), and its NO_REFERENCE/NO_FOOTAGE/etc codes surface via
 * `DraftBuildRequestError` exactly like `/draft/plan`'s 422s.
 *
 * Shared by the REST route below and the `buildReferenceDraft` MCP tool so
 * curl and Claude drive the identical apply sequence.
 */
export async function buildReferenceDraft(
  projectId: string,
  opts: DraftBuildOptions = {},
): Promise<DraftBuildResult> {
  const row = await getProject(projectId);
  if (!row) throw new DraftBuildRequestError("NOT_FOUND", "Project not found", 404);
  const assets = await listAssets(projectId);

  const reference = pickReference(assets, opts.assetId);
  if (!reference) {
    throw new DraftBuildRequestError(
      "NO_REFERENCE",
      "No analyzed reference video on this project — mark one and run analysis.",
      422,
    );
  }

  const stages: DraftStageReport[] = [];
  let doc: Project = row.project;
  let version = row.version;

  const run = async (ops: OpSpec[], label: string) => {
    const res = await applyOps(projectId, ops, {
      source: { ...BUILD_SOURCE, label },
    });
    doc = res.project;
    version = res.version;
  };

  /* -------------------------------------------------------------------- */
  /* Stage 1: place — the only stage with nothing to fall back to.         */
  /* -------------------------------------------------------------------- */
  const alreadyPlaced = doc.tracks.some((t) =>
    t.items.some((i) => i.type === "video" || i.type === "image"),
  );
  // Did THIS call actually (re)place clips against the reference's own
  // per-shot lengths? If so, pacing must not run afterwards — see stage 2.
  let didPlace = false;
  if (alreadyPlaced && !opts.replace) {
    stages.push({
      stage: "place",
      status: "skipped",
      message: "Timeline already has placed clips — pass replace:true to rebuild the draft.",
    });
  } else {
    if (alreadyPlaced) {
      // Explicit replace: clear the previous draft's clips AND its overlay
      // (caption/text) items before laying the new ones. Captions are timed
      // against the clips they were built on top of — leaving them behind
      // when the clips are replaced orphans them against footage that no
      // longer exists (words stretching past the new, shorter video track,
      // then caption-over-black for the remainder). Re-running never doubles
      // anything up because the whole prior draft, not just the video track,
      // is cleared first.
      const priorIds = doc.tracks.flatMap((t) =>
        t.items
          .filter((i) => i.type === "video" || i.type === "image" || i.type === "caption" || i.type === "text")
          .map((i) => i.id),
      );
      if (priorIds.length > 0) {
        await run([{ op: "deleteItems", args: { itemIds: priorIds } }], "draft/build replace");
      }
    }
    let plan;
    try {
      plan = planReferenceDraft({ project: doc, assets, reference, trackId: opts.trackId });
    } catch (err) {
      if (err instanceof ReferenceDraftError) {
        throw new DraftBuildRequestError(err.code, err.message, 422);
      }
      throw err;
    }
    await run(plan.ops, "draft/build place");
    didPlace = true;
    stages.push({
      stage: "place",
      status: "applied",
      message: `Placed ${plan.shotCount} clip(s) matching ${reference.filename}'s shot order.`,
    });
  }

  /* -------------------------------------------------------------------- */
  /* Stage 2: pacing                                                       */
  /*                                                                       */
  /* planPacing clamps every clip longer than median*1.35 down to the      */
  /* global median shot length (pacing-ops.ts). That is the right move for */
  /* a timeline a human assembled by hand, but stage 1 (place) already cut */
  /* each clip to the reference's OWN per-shot length — running pacing     */
  /* right after it re-flattens shots the reference itself made long,      */
  /* destroying the very shot-length distribution place just matched (see  */
  /* verify-reference-draft.mjs's p25/p75 parity check). So: skip pacing   */
  /* whenever this call did the placing, and only run it when place itself */
  /* was skipped (i.e. we're touching an existing, human-built timeline).  */
  /* -------------------------------------------------------------------- */
  if (didPlace) {
    stages.push({
      stage: "pacing",
      status: "skipped",
      message:
        "clips were cut to the reference's own per-shot lengths — a global-median retime would flatten them",
    });
  } else {
    try {
      const plan = planPacing({ project: doc, assets, reference });
      await run(plan.ops, "draft/build pacing");
      stages.push({
        stage: "pacing",
        status: "applied",
        message: `Retimed ${plan.changes.length} clip(s) toward the ${plan.targetShotLength}s median shot length — ${plan.secondsRemoved}s removed.`,
      });
    } catch (err) {
      if (err instanceof PacingError) {
        stages.push({ stage: "pacing", status: "skipped", message: err.message, code: err.code });
      } else {
        throw err;
      }
    }
  }

  /* -------------------------------------------------------------------- */
  /* Stage 3: captions — onlyGaps so a re-run never stacks a second set.   */
  /* -------------------------------------------------------------------- */
  try {
    const capPlan = await buildCaptionOps({ projectId, project: doc, assets, onlyGaps: true });
    await run(capPlan.ops, "draft/build captions");

    // buildCaptionOps maps each caption to its underlying transcript word
    // timing verbatim, so the last utterance's last word can run a couple
    // hundred ms past the clip's trimmed-out point on the timeline. Clamp any
    // caption/text tail back to the video track's own end so a build never
    // leaves a caption-only sliver hanging past the last picture — the same
    // failure mode (words surviving past the video they were built on) that
    // the replace-path fix above targets, just at the tail instead of a
    // whole stale set.
    const maxVideoEnd = Math.max(
      0,
      ...doc.tracks.flatMap((t) =>
        t.items.filter((i) => i.type === "video" || i.type === "image").map((i) => i.end),
      ),
    );
    const clampOps: OpSpec[] = [];
    for (const t of doc.tracks) {
      for (const i of t.items) {
        if ((i.type === "caption" || i.type === "text") && i.end > maxVideoEnd && i.start < maxVideoEnd) {
          clampOps.push({ op: "editItemProperties", args: { itemId: i.id, patch: { end: maxVideoEnd } } });
        }
      }
    }
    if (clampOps.length > 0) {
      await run(clampOps, "draft/build caption tail clamp");
    }

    stages.push({
      stage: "captions",
      status: "applied",
      message: `Added ${capPlan.count} caption(s) (style: ${capPlan.styleSource}).`,
    });
  } catch (err) {
    if (err instanceof CaptionBuildError) {
      stages.push({ stage: "captions", status: "skipped", message: err.message, code: err.code });
    } else {
      throw err;
    }
  }

  /* -------------------------------------------------------------------- */
  /* Stage 4: grade                                                        */
  /* -------------------------------------------------------------------- */
  try {
    const gradePlan = await planGradeMatch({ project: doc, assets, reference });
    await run(gradePlan.ops, "draft/build grade");
    stages.push({
      stage: "grade",
      status: "applied",
      message: `Graded ${gradePlan.changes.length} clip(s) toward ${reference.filename}'s colour profile.`,
    });
  } catch (err) {
    if (err instanceof GradeError) {
      stages.push({ stage: "grade", status: "skipped", message: err.message, code: err.code });
    } else {
      throw err;
    }
  }

  /* -------------------------------------------------------------------- */
  /* Stage 5: audio — clean/normalize the placed clips' own audio, then     */
  /* duck any remaining bed under speech. 11 clips off 11 different        */
  /* cameras otherwise play back at whatever level each one recorded at.   */
  /* Never fatal: a bad source file or an absent transcript degrades this  */
  /* stage to "skipped" with a code, exactly like pacing/captions/grade —  */
  /* it must never unwind the draft already built.                        */
  /* -------------------------------------------------------------------- */
  try {
    const audioFix = await planAudioFixOps(projectId, doc, assets, {
      masterLoudness: opts.masterLoudness,
    });
    if (audioFix.ops.length > 0) {
      await run(audioFix.ops, "draft/build audio fix");
    }

    // duckProject re-loads the project itself and applies its own ops
    // through applyOps (ai/ducking.ts:242-345) — it is intentionally always
    // safe to call, returning a no-op "skipped" result when there are no
    // speech spans (no transcript) rather than throwing.
    const duck = await duckProject(projectId, {
      source: { ...BUILD_SOURCE, label: "draft/build duck" },
    });
    const reloaded = await getProject(projectId);
    if (reloaded) {
      doc = reloaded.project;
      version = reloaded.version;
    } else {
      version = duck.version;
    }

    const duckedCount = duck.results.length;
    const duckNote =
      duckedCount > 0
        ? `ducked ${duckedCount} bed(s) under speech`
        : "nothing to duck";
    stages.push({
      stage: "audio",
      status: audioFix.status === "applied" || duckedCount > 0 ? "applied" : "skipped",
      message: `${audioFix.message} (${duckNote})`,
      code: audioFix.status === "skipped" && duckedCount === 0 ? audioFix.code : undefined,
    });
  } catch (err) {
    // Belt-and-suspenders: planAudioFixOps/duckProject already swallow their
    // own per-item failures, but the audio stage must never be able to throw
    // and take the whole build down with it.
    stages.push({
      stage: "audio",
      status: "skipped",
      message: err instanceof Error ? err.message : "Audio stage failed unexpectedly.",
      code: "AUDIO_STAGE_ERROR",
    });
  }

  return { projectId, version, referenceFilename: reference.filename, stages };
}

/**
 * Plan a shot-matched rough draft: pick spans of the user's own analyzed
 * footage to reproduce the reference's shot count, order, and per-shot
 * durations. Returns ops (not applied) — same contract as /captions/plan and
 * /pacing/plan — so the editor posts them through /ops/batch and the whole
 * draft lands as one undo.
 */
draftRoute.post("/:id/draft/plan", async (c) => {
  const projectId = c.req.param("id");
  const project = await getProject(projectId);
  if (!project) return c.json({ error: { code: "NOT_FOUND", message: "Project not found" } }, 404);
  const assets = await listAssets(projectId);
  const body = await c.req
    .json<{ assetId?: string; trackId?: string }>()
    .catch(() => ({}) as Record<string, never>);
  const reference = body.assetId
    ? assets.find((a) => a.id === body.assetId)
    : assets.find((a) => a.isReference && Array.isArray(a.sceneCuts));
  if (!reference) {
    return c.json(
      {
        error: {
          code: "NO_REFERENCE",
          message: "No analyzed reference video on this project — mark one and run analysis.",
        },
      },
      422,
    );
  }
  try {
    const plan = planReferenceDraft({
      project: project.project,
      assets,
      reference,
      trackId: body.trackId,
    });
    return c.json({ ...plan, referenceFilename: reference.filename });
  } catch (err) {
    if (err instanceof ReferenceDraftError) {
      return c.json({ error: { code: err.code, message: err.message } }, 422);
    }
    throw err;
  }
});

/**
 * REST entry point for `buildReferenceDraft` — see that function's doc for
 * the stage sequence and error semantics. Thin: parse the body, call the
 * shared builder, map `DraftBuildRequestError` to its HTTP status.
 */
draftRoute.post("/:id/draft/build", async (c) => {
  const projectId = c.req.param("id");
  const body = await c.req
    .json<{ assetId?: string; trackId?: string; replace?: boolean; masterLoudness?: boolean }>()
    .catch(() => ({}) as Record<string, never>);

  try {
    const result = await buildReferenceDraft(projectId, body);
    return c.json(result);
  } catch (err) {
    if (err instanceof DraftBuildRequestError) {
      return c.json({ error: { code: err.code, message: err.message } }, err.httpStatus);
    }
    throw err;
  }
});
