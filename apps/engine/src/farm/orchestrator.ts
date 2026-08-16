import { getProject, listAssets, type AssetMeta } from "../db/repo.js";
import { currentUserId, runWithUser } from "../auth/context.js";
import { applyOps, type OpSpec } from "../services/apply-ops.js";
import { broadcastAll } from "../ws.js";
import { getPersona, type Persona } from "../personas/store.js";
import { mineProject, NotConfiguredError, type ScoredMoment } from "./mining.js";
import { assembleClip } from "./assemble.js";
import {
  createRun,
  getRun,
  updateRun,
  createClip,
  updateClip,
  getClip,
  type FarmRun,
  type FarmClip,
} from "./runs.js";

/**
 * Wave 18 — Clip Farm orchestrator. Runs the mine → assemble → export pipeline
 * for a run, at concurrency 1–2, and streams progress on the WS `farm:progress`
 * channel (broadcast to all clients since a run spans multiple projects). The
 * REST layer kicks a run off and returns immediately; this drives it in the
 * background.
 */

const CONCURRENCY = 2;

interface FarmProgress {
  type: "farm:progress";
  runId: string;
  status: FarmRun["status"];
  note: string;
  clip?: FarmClip;
  error?: string;
}

function emit(p: Omit<FarmProgress, "type">): void {
  broadcastAll({ type: "farm:progress", ...p });
}

/**
 * Resolve the source project's `isReference` asset, if any. The farm inbox can
 * hold at most one meaningful reference (the UI only marks one); the first hit
 * wins if more than one was somehow flagged. Returns null rather than throwing
 * — a farm run with no reference is the ordinary case and must still work.
 */
async function resolveReferenceAsset(sourceProjectId: string): Promise<AssetMeta | null> {
  const assets = await listAssets(sourceProjectId);
  return assets.find((a) => a.isReference) ?? null;
}

/** Start a run (persist + kick off the async pipeline). Returns the run row. */
export async function startRun(input: {
  sourceProjectId: string;
  sourceAssetIds: string[];
  personas: string[];
  clipsPerPersona: number;
  variation?: number;
}): Promise<FarmRun> {
  const reference = await resolveReferenceAsset(input.sourceProjectId);
  // The reference is inspiration, never footage — strip it out even if the
  // caller (or an older client) included it in the asset list.
  const sourceAssetIds = reference
    ? input.sourceAssetIds.filter((id) => id !== reference.id)
    : input.sourceAssetIds;
  const run = await createRun({
    sourceProjectId: input.sourceProjectId,
    sourceAssetIds,
    personas: input.personas,
    params: { clipsPerPersona: input.clipsPerPersona, variation: input.variation },
    referenceAssetId: reference?.id ?? null,
  });
  // H2: capture the enqueuing user so the background pipeline (which runs
  // OUTSIDE the request's ALS scope) resolves the OWNER's Anthropic key when
  // mining, and its owner-scoped repo reads/writes see the right user. In local
  // mode this is "local" — a transparent no-op.
  const ownerId = currentUserId();
  // Fire-and-forget; errors are captured onto the run row.
  void runWithUser(ownerId, () => driveRun(run.id)).catch(async (err) => {
    const message = err instanceof Error ? err.message : String(err);
    await runWithUser(ownerId, () =>
      updateRun(run.id, { status: "error", error: message, note: message }),
    );
    emit({ runId: run.id, status: "error", note: message, error: message });
  });
  return run;
}

/** Resolve the requested personas (skips unknown ids). */
async function resolvePersonas(ids: string[]): Promise<Persona[]> {
  const out: Persona[] = [];
  for (const id of ids) {
    const p = await getPersona(id);
    if (p) out.push(p);
  }
  return out;
}

async function driveRun(runId: string): Promise<void> {
  const run = await getRun(runId);
  if (!run) return;

  const personas = await resolvePersonas(run.personas);
  if (personas.length === 0) {
    await updateRun(runId, { status: "error", error: "No valid personas", note: "No valid personas" });
    emit({ runId, status: "error", note: "No valid personas", error: "No valid personas" });
    return;
  }

  /* --------------------- ensure footage is on the timeline -------------- */
  // A "farm inbox" project holds uploaded assets that aren't placed yet. Mining
  // reads the TIMELINE (transcript utterances are mapped through placement), so
  // lay any un-placed source video/audio out end-to-end before mining. Existing
  // (already-edited) source projects keep their placement untouched.
  await ensureFootagePlaced(run.sourceProjectId, run.sourceAssetIds);

  /* -------------------------------- mine -------------------------------- */
  await updateRun(runId, { status: "mining", note: "Mining moments…" });
  emit({ runId, status: "mining", note: "Mining moments…" });

  let mined;
  try {
    mined = await mineProject(run.sourceProjectId, personas, run.sourceAssetIds);
  } catch (err) {
    if (err instanceof NotConfiguredError) {
      await updateRun(runId, {
        status: "error",
        error: "NOT_CONFIGURED",
        note: "Anthropic key required to mine moments.",
      });
      emit({
        runId,
        status: "error",
        note: "Anthropic key required to mine moments.",
        error: "NOT_CONFIGURED",
      });
      return;
    }
    throw err;
  }

  if (mined.candidates.length === 0) {
    await updateRun(runId, {
      status: "error",
      error: "NO_MOMENTS",
      note: "No candidate moments found (no speech/scenes in source).",
    });
    emit({
      runId,
      status: "error",
      note: "No candidate moments found.",
      error: "NO_MOMENTS",
    });
    return;
  }

  /* ----------------------------- select plan ---------------------------- */
  // Per persona, pick the top-N distinct moments by that persona's score.
  const plan = selectPlan(mined.candidates, personas, run.params.clipsPerPersona);

  const sourceRow = await getProject(run.sourceProjectId);
  const sourceName = sourceRow?.project.name ?? "footage";

  await updateRun(runId, {
    status: "assembling",
    note: `Assembling ${plan.length} clip(s)…`,
  });
  emit({ runId, status: "assembling", note: `Assembling ${plan.length} clip(s)…` });

  /* ---------------------------- assemble (pool) ------------------------- */
  let done = 0;
  const queue = [...plan];
  const sourceProjectId = run.sourceProjectId;
  const variation = run.params.variation;
  async function worker(): Promise<void> {
    for (;;) {
      const job = queue.shift();
      if (!job) return;
      await assembleOne(runId, sourceProjectId, sourceName, job, variation);
      done++;
      emit({
        runId,
        status: "assembling",
        note: `Assembled ${done}/${plan.length} clip(s)…`,
      });
    }
  }
  const workers = Array.from({ length: Math.min(CONCURRENCY, plan.length) }, () => worker());
  await Promise.all(workers);

  await updateRun(runId, { status: "done", note: `Done — ${done} clip(s).` });
  emit({ runId, status: "done", note: `Done — ${done} clip(s).` });
}

/**
 * Lay any un-placed source video/audio assets end-to-end on the source project
 * timeline so mining (which reads transcript placement) has material. Assets
 * already on a track are left where they are. Idempotent-ish: only appends
 * assets that have no instance on any track yet.
 */
async function ensureFootagePlaced(
  projectId: string,
  assetIds: string[],
): Promise<void> {
  const row = await getProject(projectId);
  if (!row) return;
  const project = row.project;
  const placed = new Set<string>();
  for (const t of project.tracks) {
    for (const i of t.items) {
      const aid = (i as { assetId?: string }).assetId;
      if (aid) placed.add(aid);
    }
  }
  const assets = await listAssets(projectId);
  const allow = assetIds.length ? new Set(assetIds) : null;
  const toPlace = assets.filter(
    (a) =>
      (a.kind === "video" || a.kind === "audio") &&
      !a.isReference && // inspiration only — never laid onto the timeline as footage
      !placed.has(a.id) &&
      (!allow || allow.has(a.id)),
  );
  if (toPlace.length === 0) return;

  // Append sequentially after the current timeline end.
  let cursor = 0;
  for (const t of project.tracks) {
    for (const i of t.items) cursor = Math.max(cursor, i.end);
  }
  const ops: OpSpec[] = [];
  for (const a of toPlace) {
    const dur = a.duration ?? 5;
    const type = a.kind === "audio" ? "audio" : "video";
    ops.push({
      op: "addItem",
      args: {
        item: {
          type,
          assetId: a.id,
          start: cursor,
          end: cursor + dur,
          trimStart: 0,
          trimEnd: dur,
        },
      },
    });
    cursor += dur;
  }
  if (ops.length) {
    await applyOps(projectId, ops, { source: { kind: "mcp", label: "farm:place" } });
  }
}

interface PlanJob {
  moment: ScoredMoment;
  persona: Persona;
}

/** Choose top-N distinct moments per persona (greedy, avoids duplicates). */
function selectPlan(
  candidates: ScoredMoment[],
  personas: Persona[],
  perPersona: number,
): PlanJob[] {
  const jobs: PlanJob[] = [];
  for (const persona of personas) {
    const ranked = [...candidates]
      .map((c) => ({
        moment: c,
        score: c.scores.find((s) => s.persona === persona.id)?.score ?? 0,
      }))
      .sort((a, b) => b.score - a.score);
    const used = new Set<string>();
    let taken = 0;
    for (const r of ranked) {
      if (taken >= perPersona) break;
      const key = `${r.moment.itemId}:${r.moment.start.toFixed(1)}`;
      if (used.has(key)) continue;
      used.add(key);
      jobs.push({ moment: r.moment, persona });
      taken++;
    }
  }
  return jobs;
}

async function assembleOne(
  runId: string,
  sourceProjectId: string,
  sourceName: string,
  job: PlanJob,
  variation?: number,
): Promise<void> {
  const score = job.moment.scores.find((s) => s.persona === job.persona.id);
  if (!score) return;

  // Create the clip row up-front so the board shows it as "assembling".
  const clipRow = await createClip({
    runId,
    projectId: "",
    persona: job.persona.id,
    personaName: job.persona.name,
    score: score.score,
    hook: score.hook,
    caption: score.caption,
    segmentStart: job.moment.start,
    segmentEnd: job.moment.end,
    durationSec: job.moment.end - job.moment.start,
    status: "assembling",
  });
  emit({ runId, status: "assembling", note: `Building "${score.hook}"…`, clip: clipRow });

  try {
    const assembled = await assembleClip({
      sourceProjectId,
      sourceName,
      moment: job.moment,
      persona: job.persona,
      score,
      variation,
    });
    const updated = await updateClip(clipRow.id, {
      projectId: assembled.projectId,
      mainItemId: assembled.mainItemId,
      exports: assembled.exports,
      status: "exporting",
    });
    emit({ runId, status: "assembling", note: `Exporting "${score.hook}"…`, clip: updated ?? clipRow });

    // The clip is "ready" as soon as it's a real project + exports are queued.
    // Export completion is tracked via the export:progress WS separately; mark
    // ready now so open-in-editor/preview work immediately.
    const ready = await updateClip(clipRow.id, { status: "ready" });
    if (ready) emit({ runId, status: "assembling", note: `Ready: "${score.hook}"`, clip: ready });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const failed = await updateClip(clipRow.id, { status: "error", error: message });
    emit({ runId, status: "assembling", note: `Failed: ${message}`, clip: failed ?? clipRow, error: message });
  }
}

/**
 * Regenerate one clip with a variation (re-assemble the SAME moment with a small
 * trim jitter + a temperature bump conceptually). Reuses the moment stored on
 * the clip row. Returns the new clip row (a fresh project).
 */
export async function regenerateClip(clipId: string): Promise<FarmClip | null> {
  const clip = await getClip(clipId);
  if (!clip) return null;
  const run = await getRun(clip.runId);
  if (!run) return null;
  const persona = await getPersona(clip.persona);
  if (!persona) return null;

  // Re-mine to recover the scored moment for this segment (deterministic under
  // stub; under a real key this re-scores, giving the "variation").
  const personas = [persona];
  const mined = await mineProject(run.sourceProjectId, personas, run.sourceAssetIds).catch(
    () => null,
  );
  const moment =
    mined?.candidates.find(
      (c) => Math.abs(c.start - clip.segmentStart) < 0.5 && c.itemId,
    ) ?? mined?.candidates[0];
  if (!moment) return null;
  const score = moment.scores.find((s) => s.persona === persona.id);
  if (!score) return null;

  const sourceRow = await getProject(run.sourceProjectId);
  const sourceName = sourceRow?.project.name ?? "footage";
  const variation = (clip.updatedAt % 1000) / 1000 + 0.15;

  emit({ runId: run.id, status: "assembling", note: `Regenerating "${clip.hook}"…`, clip });
  try {
    const assembled = await assembleClip({
      sourceProjectId: run.sourceProjectId,
      sourceName,
      moment,
      persona,
      score,
      variation,
    });
    const updated = await updateClip(clipId, {
      projectId: assembled.projectId,
      mainItemId: assembled.mainItemId,
      exports: assembled.exports,
      hook: assembled.hook,
      caption: assembled.caption,
      score: assembled.score,
      approved: false,
      status: "ready",
      error: null,
    });
    if (updated) emit({ runId: run.id, status: "assembling", note: `Regenerated "${updated.hook}"`, clip: updated });
    return updated;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const failed = await updateClip(clipId, { status: "error", error: message });
    return failed;
  }
}
