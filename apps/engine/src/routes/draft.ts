import { Hono } from "hono";
import type { Project } from "@lyra/timeline";
import { getProject, listAssets, type AssetMeta } from "../db/repo.js";
import { planReferenceDraft, ReferenceDraftError } from "../ai/reference-draft.js";
import { planPacing, PacingError } from "../ai/pacing-ops.js";
import { buildCaptionOps, CaptionBuildError } from "../ai/caption-ops.js";
import { planGradeMatch, GradeError } from "../ai/grade-ops.js";
import { planAudioFixOps } from "../ai/audio-ops.js";
import { planDuckOps } from "../ai/ducking.js";
import { planCastIntro, CastIntroError } from "../ai/cast-intro.js";
import { planRetentionPunchIns, PunchInError, type PunchInSnap } from "../meme/punch-ins.js";
import { planSoundDesign, SoundDesignError } from "../ai/sound-design.js";
import { collectCuePoints, type CuePoints } from "../ai/cue-points.js";
import { applyOps, type OpSpec } from "../services/apply-ops.js";
import { applyOp } from "../ops-registry.js";

export const draftRoute = new Hono();

export interface DraftStageReport {
  stage:
    | "place"
    | "pacing"
    | "captions"
    | "castIntro"
    | "grade"
    | "punchIns"
    | "soundDesign"
    | "audio";
  status: "applied" | "skipped";
  message: string;
  code?: string;
}

export interface DraftBuildResult {
  projectId: string;
  version: number;
  /** Absent on a no-reference auto-edit. */
  referenceFilename?: string;
  stages: DraftStageReport[];
}

/** What `planAutoEdit` returns: the batch, unapplied. */
export interface AutoEditPlan {
  ops: OpSpec[];
  stages: DraftStageReport[];
  referenceFilename?: string;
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
  /** Mutation-log label; defaults to "draft/build". */
  label?: string;
  /**
   * The three creative stages. Default ON for /draft/auto and the autoEdit
   * MCP tool, OFF for /draft/build — so the reference-matching path keeps
   * behaving exactly as it did before these existed.
   */
  castIntro?: boolean;
  punchIns?: boolean;
  soundDesign?: boolean;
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
 * Plan the whole auto-edit as ONE batch of ops without touching the database.
 *
 * Every stage is a planner that returns ops (the house contract — see
 * ai/reference-draft.ts, ai/pacing-ops.ts, ai/caption-ops.ts, ai/grade-ops.ts,
 * ai/audio-ops.ts, ai/ducking.ts). This function folds each stage's ops into an
 * in-memory doc with the very same `applyOp` that `applyOps` folds with, so the
 * doc a later stage plans against is exactly the doc the batch will produce.
 * That is what lets the caller apply everything in a single `applyOps` — one
 * version bump, one undo, one WS broadcast — instead of one per stage.
 *
 * A REFERENCE IS OPTIONAL. The three stages that genuinely need one (place,
 * pacing, grade) report "skipped" with code NO_REFERENCE when it is absent;
 * captions and audio work off the footage's own transcript and run either way.
 * This is the whole point: a creator drops in footage and gets an edit without
 * having to find something to imitate first.
 *
 * Each stage after `place` stays independently best-effort: a stage whose
 * precondition doesn't hold (no transcript, nothing to tighten, already within
 * grade tolerance) is reported "skipped" with the planner's own code, and the
 * stages before it keep their ops in the batch. A stage whose ops fail to fold
 * is reported OP_FOLD_FAILED and contributes nothing — it can no longer take
 * the whole build down with it.
 */
export async function planAutoEdit(
  projectId: string,
  opts: DraftBuildOptions = {},
): Promise<AutoEditPlan> {
  const row = await getProject(projectId);
  if (!row) throw new DraftBuildRequestError("NOT_FOUND", "Project not found", 404);
  const assets = await listAssets(projectId);

  const reference = pickReference(assets, opts.assetId);

  const stages: DraftStageReport[] = [];
  let doc: Project = row.project;
  const pending: OpSpec[] = [];

  /**
   * Fold one stage's ops into the in-memory doc and queue them for the batch.
   * Returns false (and files the OP_FOLD_FAILED report itself) when the ops
   * don't apply cleanly, leaving `doc` untouched so later stages plan against
   * a coherent document.
   */
  const fold = (ops: OpSpec[], stage: DraftStageReport["stage"]): boolean => {
    if (ops.length === 0) return true;
    let next = doc;
    try {
      for (const o of ops) next = applyOp(next, o.op, o.args);
    } catch (err) {
      stages.push({
        stage,
        status: "skipped",
        message: err instanceof Error ? err.message : "ops did not apply",
        code: "OP_FOLD_FAILED",
      });
      return false;
    }
    doc = next;
    pending.push(...ops);
    return true;
  };

  /* -------------------------------------------------------------------- */
  /* Stage 1: place — needs the reference's shot rhythm to have anything   */
  /* to match, so it is the first stage to sit out a no-reference build.   */
  /* -------------------------------------------------------------------- */
  const alreadyPlaced = doc.tracks.some((t) =>
    t.items.some((i) => i.type === "video" || i.type === "image"),
  );
  // Did THIS call actually (re)place clips against the reference's own
  // per-shot lengths? If so, pacing must not run afterwards — see stage 2.
  let didPlace = false;
  if (!reference) {
    stages.push({
      stage: "place",
      status: "skipped",
      message: "No reference video on this project — placing footage against one needs it.",
      code: "NO_REFERENCE",
    });
  } else if (alreadyPlaced && !opts.replace) {
    stages.push({
      stage: "place",
      status: "skipped",
      message: "Timeline already has placed clips — pass replace:true to rebuild the draft.",
    });
  } else {
    // Explicit replace: clear the previous draft's clips AND its overlay
    // (caption/text) items before laying the new ones. Captions are timed
    // against the clips they were built on top of — leaving them behind
    // when the clips are replaced orphans them against footage that no
    // longer exists (words stretching past the new, shorter video track,
    // then caption-over-black for the remainder). Re-running never doubles
    // anything up because the whole prior draft, not just the video track,
    // is cleared first.
    let cleared = true;
    if (alreadyPlaced) {
      const priorIds = doc.tracks.flatMap((t) =>
        t.items
          .filter((i) => i.type === "video" || i.type === "image" || i.type === "caption" || i.type === "text")
          .map((i) => i.id),
      );
      if (priorIds.length > 0) {
        cleared = fold([{ op: "deleteItems", args: { itemIds: priorIds } }], "place");
      }
    }
    // planReferenceDraft reads the doc as it stands, so the clear above has to
    // be folded before it plans.
    if (cleared) {
      let plan;
      try {
        plan = planReferenceDraft({ project: doc, assets, reference, trackId: opts.trackId });
      } catch (err) {
        if (err instanceof ReferenceDraftError) {
          throw new DraftBuildRequestError(err.code, err.message, 422);
        }
        throw err;
      }
      if (fold(plan.ops, "place")) {
        didPlace = true;
        stages.push({
          stage: "place",
          status: "applied",
          message: `Placed ${plan.shotCount} clip(s) matching ${reference.filename}'s shot order.`,
        });
      }
    }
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
  if (!reference) {
    stages.push({
      stage: "pacing",
      status: "skipped",
      message: "Retiming toward a reference's shot rhythm needs a reference.",
      code: "NO_REFERENCE",
    });
  } else if (didPlace) {
    stages.push({
      stage: "pacing",
      status: "skipped",
      message:
        "clips were cut to the reference's own per-shot lengths — a global-median retime would flatten them",
    });
  } else {
    try {
      const plan = planPacing({ project: doc, assets, reference });
      if (fold(plan.ops, "pacing")) {
        stages.push({
          stage: "pacing",
          status: "applied",
          message: `Retimed ${plan.changes.length} clip(s) toward the ${plan.targetShotLength}s median shot length — ${plan.secondsRemoved}s removed.`,
        });
      }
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
    if (fold(capPlan.ops, "captions")) {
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
      fold(clampOps, "captions");

      stages.push({
        stage: "captions",
        status: "applied",
        message: `Added ${capPlan.count} caption(s) (style: ${capPlan.styleSource}).`,
      });
    }
  } catch (err) {
    if (err instanceof CaptionBuildError) {
      stages.push({ stage: "captions", status: "skipped", message: err.message, code: err.code });
    } else {
      throw err;
    }
  }

  /* -------------------------------------------------------------------- */
  /* Stage 3b: cast intro — the ~2s freeze with nametags.                   */
  /*                                                                        */
  /* Runs AFTER captions and BEFORE everything that reasons in timeline     */
  /* seconds, because it is the one stage that changes the time base: it    */
  /* splits at the hook, ripples every track by the hold and drops the      */
  /* frozen frame into the gap. Captions must already be real items so they */
  /* ripple with everything else; punch-ins and sound design must come      */
  /* after so their cue times are the final ones.                           */
  /* -------------------------------------------------------------------- */
  let dingCues: number[] = [];
  if (opts.castIntro) {
    try {
      const intro = await planCastIntro(projectId, doc, assets, {
        replace: opts.replace,
      });
      if (fold(intro.ops, "castIntro")) {
        dingCues = intro.dingCues;
        const named = intro.cast.filter((c) => c.fromUser).length;
        stages.push({
          stage: "castIntro",
          status: "applied",
          message:
            `Froze ${intro.hold.toFixed(1)}s at ${intro.at.toFixed(1)}s to introduce ` +
            `${intro.cast.map((c) => c.label).join(", ")}` +
            (named < intro.cast.length
              ? ` (${intro.cast.length - named} unnamed — set speakerNames to label them).`
              : "."),
        });
      }
    } catch (err) {
      // A creative stage must never take the build down. CastIntroError covers
      // the preconditions it knows about, but frame extraction shells out to
      // ffmpeg and throws plain Errors (ASSET_PATH_UNRESOLVED, a missing file,
      // a decode failure) — those degrade this stage to "skipped" too, exactly
      // as the audio stage has always done.
      const typed = err instanceof CastIntroError;
      stages.push({
        stage: "castIntro",
        status: "skipped",
        message: err instanceof Error ? err.message : "Cast intro failed unexpectedly.",
        code: typed ? (err as InstanceType<typeof CastIntroError>).code : "CAST_INTRO_ERROR",
      });
    }
  } else {
    stages.push({
      stage: "castIntro",
      status: "skipped",
      message: "castIntro not requested.",
      code: "NOT_REQUESTED",
    });
  }

  /* -------------------------------------------------------------------- */
  /* Stage 4: grade                                                        */
  /* -------------------------------------------------------------------- */
  if (!reference) {
    stages.push({
      stage: "grade",
      status: "skipped",
      message: "Colour matching needs a reference to match toward.",
      code: "NO_REFERENCE",
    });
  } else {
    try {
      const gradePlan = await planGradeMatch({ project: doc, assets, reference });
      if (fold(gradePlan.ops, "grade")) {
        stages.push({
          stage: "grade",
          status: "applied",
          message: `Graded ${gradePlan.changes.length} clip(s) toward ${reference.filename}'s colour profile.`,
        });
      }
    } catch (err) {
      if (err instanceof GradeError) {
        stages.push({ stage: "grade", status: "skipped", message: err.message, code: err.code });
      } else {
        throw err;
      }
    }
  }

  /* -------------------------------------------------------------------- */
  /* Stage 4b: punch-ins — retention framing snaps.                         */
  /*                                                                        */
  /* After grade (which is timing-neutral) and after the cast intro, so the */
  /* snap times are final. Shares its cut/clause/keyword analysis with the  */
  /* sound design stage below via `cues`, so the two agree on where the     */
  /* cuts are by construction rather than by coincidence.                   */
  /* -------------------------------------------------------------------- */
  let cues: CuePoints | undefined;
  let snaps: PunchInSnap[] = [];
  if (opts.punchIns) {
    try {
      cues = await collectCuePoints(projectId, doc, assets);
      const plan = await planRetentionPunchIns(projectId, doc, assets, {});
      if (fold(plan.ops, "punchIns")) {
        snaps = plan.snaps;
        const tight = plan.snaps.filter((s) => s.to === "tight").length;
        stages.push({
          stage: "punchIns",
          status: "applied",
          message: `${plan.snaps.length} framing snap(s) — ${tight} in, ${plan.snaps.length - tight} out.`,
        });
      }
    } catch (err) {
      const typed = err instanceof PunchInError;
      stages.push({
        stage: "punchIns",
        status: "skipped",
        message: err instanceof Error ? err.message : "Punch-ins failed unexpectedly.",
        code: typed ? (err as InstanceType<typeof PunchInError>).code : "PUNCH_IN_ERROR",
      });
    }
  } else {
    stages.push({
      stage: "punchIns",
      status: "skipped",
      message: "punchIns not requested.",
      code: "NOT_REQUESTED",
    });
  }

  /* -------------------------------------------------------------------- */
  /* Stage 4c: sound design — the only writer of SFX.                       */
  /*                                                                        */
  /* Consumes the cast intro's ding cues and the punch-in snap times, which */
  /* is why it has to be last of the creative stages. Its asset ids are     */
  /* handed to the audio stage below so the duck does not lower the clicks  */
  /* and dings under the voice they exist to punctuate.                     */
  /* -------------------------------------------------------------------- */
  let sfxAssetIds: string[] = [];
  if (opts.soundDesign) {
    try {
      const plan = await planSoundDesign(projectId, doc, assets, {
        snaps,
        dingCues,
        cuePoints: cues,
      });
      if (fold(plan.ops, "soundDesign")) {
        sfxAssetIds = plan.sfxAssetIds;
        const byReason = new Map<string, number>();
        for (const p of plan.placements) byReason.set(p.reason, (byReason.get(p.reason) ?? 0) + 1);
        const breakdown = [...byReason.entries()].map(([r, n]) => `${n} ${r}`).join(", ");
        stages.push({
          stage: "soundDesign",
          status: "applied",
          message: `${plan.placements.length} sound(s) on the ${plan.trackName} track — ${breakdown}.`,
        });
      }
    } catch (err) {
      const typed = err instanceof SoundDesignError;
      stages.push({
        stage: "soundDesign",
        status: "skipped",
        message: err instanceof Error ? err.message : "Sound design failed unexpectedly.",
        code: typed ? (err as InstanceType<typeof SoundDesignError>).code : "SOUND_DESIGN_ERROR",
      });
    }
  } else {
    stages.push({
      stage: "soundDesign",
      status: "skipped",
      message: "soundDesign not requested.",
      code: "NOT_REQUESTED",
    });
  }

  /* -------------------------------------------------------------------- */
  /* Stage 5: audio — clean/normalize the placed clips' own audio, then    */
  /* duck any remaining bed under speech. 11 clips off 11 different        */
  /* cameras otherwise play back at whatever level each one recorded at.   */
  /* Never fatal: a bad source file or an absent transcript degrades this  */
  /* stage to "skipped" with a code, exactly like pacing/captions/grade —  */
  /* it must never unwind the draft already built.                         */
  /* -------------------------------------------------------------------- */
  try {
    const audioFix = await planAudioFixOps(projectId, doc, assets, {
      masterLoudness: opts.masterLoudness,
    });
    fold(audioFix.ops, "audio");

    // planDuckOps is the pure half of duckProject (ai/ducking.ts): it reads the
    // doc we have folded so far — including the volumes audioFix just set — and
    // returns ops rather than applying them, so the duck lands in this batch
    // instead of being a second mutation. It is always safe to call, returning
    // no ops when there are no speech spans rather than throwing.
    // excludeItemIds keeps the sound-design layer's clicks and dings out of
    // the duck. The default policy ducks every non-speech audio item, which
    // would quietly lower the exact sounds that were placed to punctuate the
    // voice — the opposite of the intent.
    const sfxItemIds = doc.tracks
      .flatMap((t) => t.items)
      .filter((i) => i.type === "audio" && sfxAssetIds.includes((i as { assetId?: string }).assetId ?? ""))
      .map((i) => i.id);
    const duck = planDuckOps(doc, assets, { excludeItemIds: sfxItemIds });
    fold(duck.ops, "audio");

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
    // Belt-and-suspenders: planAudioFixOps/planDuckOps already swallow their
    // own per-item failures, but the audio stage must never be able to throw
    // and take the whole build down with it.
    stages.push({
      stage: "audio",
      status: "skipped",
      message: err instanceof Error ? err.message : "Audio stage failed unexpectedly.",
      code: "AUDIO_STAGE_ERROR",
    });
  }

  return { ops: pending, stages, referenceFilename: reference?.filename };
}

/**
 * Plan-and-apply the whole draft in one call. Thin wrapper over `planAutoEdit`:
 * the entire build lands as a SINGLE `applyOps` — one mutation-log entry, one
 * version bump, one undo, one `project:update` broadcast — rather than one per
 * stage as it did before. Callers that want to apply the ops themselves (the
 * web editor does, so the whole draft is one client-side undo) should call
 * `planAutoEdit`, or POST /draft/auto/plan, instead.
 *
 * Shared by the REST routes below and the MCP tools so curl and Claude drive
 * the identical sequence.
 */
export async function buildReferenceDraft(
  projectId: string,
  opts: DraftBuildOptions = {},
): Promise<DraftBuildResult> {
  const plan = await planAutoEdit(projectId, opts);

  if (plan.ops.length === 0) {
    const row = await getProject(projectId);
    return {
      projectId,
      version: row?.version ?? 0,
      referenceFilename: plan.referenceFilename,
      stages: plan.stages,
    };
  }

  const { version } = await applyOps(projectId, plan.ops, {
    source: { ...BUILD_SOURCE, label: opts.label ?? "draft/build" },
  });

  return {
    projectId,
    version,
    referenceFilename: plan.referenceFilename,
    stages: plan.stages,
  };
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


/**
 * The auto-edit path turns the three creative stages on unless the caller says
 * otherwise; /draft/build leaves them off so the reference-matching flow keeps
 * behaving exactly as it did before they existed.
 */
function withAutoDefaults(body: DraftBuildOptions): DraftBuildOptions {
  return {
    castIntro: true,
    punchIns: true,
    soundDesign: true,
    ...body,
  };
}

/**
 * Plan the auto-edit WITHOUT a reference requirement and WITHOUT applying it.
 * Returns `{ops, stages, referenceFilename?}` so the editor can post the ops
 * through /ops/batch itself and land the whole edit as one client-side undo —
 * the same contract /captions/plan, /pacing/plan and /draft/plan follow, and
 * the reason engine-client.ts prefers a plan route over a build route.
 *
 * Unlike /draft/plan, this never 422s for a missing reference: the stages that
 * need one report themselves skipped and the rest still run.
 */
draftRoute.post("/:id/draft/auto/plan", async (c) => {
  const projectId = c.req.param("id");
  const body = await c.req
    .json<{ assetId?: string; trackId?: string; replace?: boolean; masterLoudness?: boolean }>()
    .catch(() => ({}) as Record<string, never>);

  try {
    const plan = await planAutoEdit(projectId, withAutoDefaults(body));
    return c.json(plan);
  } catch (err) {
    if (err instanceof DraftBuildRequestError) {
      return c.json({ error: { code: err.code, message: err.message } }, err.httpStatus);
    }
    throw err;
  }
});

/**
 * Plan-and-apply the auto-edit in one call (curl/MCP convenience). Identical
 * to /draft/build except that it does not require a reference video.
 */
draftRoute.post("/:id/draft/auto", async (c) => {
  const projectId = c.req.param("id");
  const body = await c.req
    .json<{ assetId?: string; trackId?: string; replace?: boolean; masterLoudness?: boolean }>()
    .catch(() => ({}) as Record<string, never>);

  try {
    const result = await buildReferenceDraft(projectId, {
      ...withAutoDefaults(body),
      label: "draft/auto",
    });
    return c.json(result);
  } catch (err) {
    if (err instanceof DraftBuildRequestError) {
      return c.json({ error: { code: err.code, message: err.message } }, err.httpStatus);
    }
    throw err;
  }
});
