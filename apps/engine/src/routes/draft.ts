import { Hono } from "hono";
import type { Project } from "@lyra/timeline";
import { getProject, listAssets, type AssetMeta } from "../db/repo.js";
import { planReferenceDraft, ReferenceDraftError } from "../ai/reference-draft.js";
import { planStoryDraft, collectStoryCandidates, StoryDraftError, type StoryBeat } from "../ai/story-draft.js";
import { judgeStory, type JudgeVerdict } from "../ai/story-judge.js";
import { suggestMusic, planMusicBed, type MusicSuggestion } from "../ai/music.js";
import { castHoldSeconds } from "../ai/cast-intro.js";
import { asTranscript } from "../ai/reference-draft.js";
import { analysisReport, waitForAnalysis } from "../ai/analyze.js";
import { planPacing, PacingError } from "../ai/pacing-ops.js";
import { buildCaptionOps, CaptionBuildError } from "../ai/caption-ops.js";
import { planGradeMatch, GradeError } from "../ai/grade-ops.js";
import { planAudioFixOps } from "../ai/audio-ops.js";
import { planDuckOps } from "../ai/ducking.js";
import { planCastIntro, CastIntroError } from "../ai/cast-intro.js";
import { planRetentionPunchIns, PunchInError, type PunchInSnap, type PunchInArgs } from "../meme/punch-ins.js";
import { referenceMoves, type MovesProfile } from "../ai/reference-moves.js";
import { planFreezeMove } from "../ai/freeze-move.js";
import { planSoundDesign, SoundDesignError } from "../ai/sound-design.js";
import { planBrollOverlay, type BrollOverlay } from "../ai/broll-overlay.js";
import { planFraming, type FramingReport } from "../ai/framing.js";
import { checkDraft, type CheckFinding, type DraftCheckResult } from "../ai/draft-check.js";
import { collectCuePoints, stressCutoff, type CuePoints } from "../ai/cue-points.js";
import { resolveHouseStyle } from "../ai/house-style.js";
import { applyOps, type OpSpec } from "../services/apply-ops.js";
import { applyOp } from "../ops-registry.js";

export const draftRoute = new Hono();

export interface DraftStageReport {
  stage:
    | "analysis"
    | "place"
    | "framing"
    | "pacing"
    | "captions"
    | "castIntro"
    | "grade"
    | "punchIns"
    | "freeze"
    | "soundDesign"
    | "broll"
    | "music"
    | "audio"
    | "duration"
    | "check";
  status: "applied" | "skipped";
  message: string;
  code?: string;
}

/**
 * One-glance verdict on a build, so a caller never has to parse the stage
 * list to tell "finished a cut" from "returned normally having done nothing".
 * Both of those returned the same shape before: an ops array and a list of
 * stage reports, every one of which might say "skipped".
 */
/**
 * What the build actually produced.
 *
 *   assembled — there is picture on the timeline. Nothing more.
 *   needs-attention — assembled, but something the request implied is MISSING:
 *                     analysis failed, captions were asked for and are absent,
 *                     music was asked for and never landed.
 *   export-verified — reserved for a state proven by a rendered file, not by
 *                     inspecting the document. Never set by the builder.
 *
 * This exists because `complete` used to mean "some ops ran and there is
 * picture", which was true of a cut whose analysis failed and which therefore
 * had no captions, no SFX and no music. A silently-disabled feature and a
 * finished video were indistinguishable.
 */
export type DraftStatus = "assembled" | "needs-attention" | "export-verified";

export interface DraftSummary {
  /** Three-state outcome. Prefer this over `complete`. */
  status: DraftStatus;
  /**
   * Features the request implied that are NOT on the timeline. Empty means the
   * cut carries everything that was asked for.
   */
  missing: Array<{ feature: string; why: string }>;
  /**
   * @deprecated Means "assembled" only — it does NOT mean the cut has what was
   * asked for. Kept so existing callers keep working; read `status` instead.
   */
  complete: boolean;
  /** Length of the video track after the build, in seconds. */
  durationSeconds: number;
  /** Requested length, when the caller asked for one. */
  targetSeconds?: number;
  applied: DraftStageReport["stage"][];
  skipped: DraftStageReport["stage"][];
  /** Stages that skipped because something BROKE (fold failures, thrown
   *  errors, analysis that never finished) — as opposed to stages that
   *  correctly had nothing to do. Non-empty means the cut is missing
   *  something the user asked for. */
  problems: Array<{ stage: DraftStageReport["stage"]; code: string; message: string }>;
  /** Non-blocking issues the final check found and did not (or could not) fix
   *  automatically — missing footage, a loud mix, a silent cut. Always
   *  present, possibly empty; never affects `complete`. */
  warnings: Array<{ stage: DraftStageReport["stage"]; code: string; message: string }>;
}

export interface DraftBuildResult {
  projectId: string;
  version: number;
  /** Absent on a no-reference auto-edit. */
  referenceFilename?: string;
  stages: DraftStageReport[];
  summary: DraftSummary;
  /** The story beats laid down by a target-duration build, in timeline order. */
  beats?: StoryBeat[];
  /** How the story was chosen: the judge's provider and notes, or "heuristic". */
  story?: { by: string; notes: string };
  /** The music brief, and the pick or stock suggestions that came of it. */
  music?: MusicSuggestion;
  /** B-roll overlays laid over talking beats, when any were placed. */
  broll?: { overlays: BrollOverlay[]; coveredSeconds: number };
  /** How the project's persona (if any) shaped this build's defaults. */
  house?: HouseStyleReport;
  /** Findings from the final pass over the assembled timeline (see ai/draft-check.ts). */
  checks?: CheckFinding[];
  /** Subject-aware reframe of freshly-placed clips whose aspect doesn't match the canvas. */
  framing?: FramingReport;
  /** The reference's moves profile, when it shaped the punch-ins stage's cadence. */
  moves?: MovesProfile;
  /** The single freeze-frame move placed at the cut's climax, when the
   *  reference's moves profile called for one (ai/freeze-move.ts). */
  freeze?: { at: number; itemId: string; holdSeconds: number };
}

/** What `planAutoEdit` returns: the batch, unapplied. */
export interface AutoEditPlan {
  ops: OpSpec[];
  stages: DraftStageReport[];
  referenceFilename?: string;
  summary: DraftSummary;
  beats?: StoryBeat[];
  story?: { by: string; notes: string };
  music?: MusicSuggestion;
  /** B-roll overlays laid over talking beats, when any were placed. */
  broll?: { overlays: BrollOverlay[]; coveredSeconds: number };
  /** How the project's persona (if any) shaped this build's defaults. */
  house?: HouseStyleReport;
  /** Findings from the final pass over the assembled timeline (see ai/draft-check.ts). */
  checks?: CheckFinding[];
  /** Subject-aware reframe of freshly-placed clips whose aspect doesn't match the canvas. */
  framing?: FramingReport;
  /** The reference's moves profile, when it shaped the punch-ins stage's cadence. */
  moves?: MovesProfile;
  /** The single freeze-frame move placed at the cut's climax, when the
   *  reference's moves profile called for one (ai/freeze-move.ts). */
  freeze?: { at: number; itemId: string; holdSeconds: number };
}

/**
 * Where each house-style default actually came from, so a caller (and the
 * "Length from persona" note in the place stage) can tell a persona's length
 * from a caller-supplied one without re-deriving it.
 */
export interface HouseStyleReport {
  personaName?: string;
  targetFrom: "request" | "persona" | "default";
  styleNotesFrom: "request" | "persona" | "none";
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
  /**
   * Read the reference's cutting tricks (ai/reference-moves.ts — jump-cut
   * cadence, beat-synced cuts, freeze frames) and use them to seed the
   * punch-ins stage's cadence/intensity/maxPerMinute instead of the stage's
   * own defaults, so "match this Instagram edit" actually matches its punch
   * rhythm rather than the generic default. Only takes effect when
   * `punchIns` is on and a reference with shots is present. Failure to
   * profile the reference is ignored (punch-ins fall back to its defaults).
   * Default true.
   */
  referenceMoves?: boolean;
  /**
   * Place a single freeze-frame + record-scratch (ai/freeze-move.ts) at the
   * cut's climax when the reference's moves profile says it used freezes
   * (`referenceMoves` must also be on — this stage reads the same
   * `MovesProfile` the punch-ins stage fetches). No reference, no freezes in
   * it, or no qualifying moment on the timeline: the stage just skips.
   * Default true.
   */
  freeze?: boolean;
  /**
   * Subject-aware reframe (ai/framing.ts, built on ai/reframe.ts's
   * subject-following pan/scale math) of freshly-placed clips whose aspect
   * doesn't match the canvas — replacing the place stage's dead-center crop
   * with one that tracks the subject. Runs right after place, before pacing/
   * captions/castIntro/punchIns. Default true for the auto-edit path.
   */
  framing?: boolean;
  /**
   * Length of the finished piece in seconds. With no reference this is what
   * turns the build from "decorate whatever is on the timeline" into "cut the
   * uploaded footage into a 30s/60s story" (ai/story-draft.ts): the place
   * stage assembles beats to this budget and the final duration stage trims
   * anything that crept past it. With a reference it only enforces the
   * ceiling. Absent = no duration contract, exactly as before.
   */
  targetSeconds?: number;
  /**
   * Block until every asset on the project has finished AI analysis before
   * planning, up to this many milliseconds (true = 10 minutes). A cut planned
   * while transcription is still running silently treats un-transcribed
   * clips as silent b-roll — the single most common way a build "ignored my
   * footage". Default off for /draft/build and /draft/auto (they are
   * interactive and the editor shows analysis state); on for /draft/vlog.
   */
  waitForAnalysis?: boolean | number;
  /**
   * What "finished" means for the wait above. "speech" (default): every clip's
   * transcript has settled — enough to cut the story; frame embedding may
   * still be running and only affects b-roll ranking and the thumbnail.
   * "all": every stage on every clip.
   */
  waitFor?: "speech" | "all";
  /**
   * Ask the configured chat model to choose the hook, payoff and body order
   * (ai/story-judge.ts). Default true for a targetSeconds build; without a
   * configured model the planner's heuristics run and the report says so.
   */
  judge?: boolean;
  /** Free-text style notes handed to the judge (house style, learned preferences). */
  styleNotes?: string;
  /**
   * Suggest (and, when a library track fits, lay) a music bed matched to the
   * cut's tempo and mood (ai/music.ts). Default true for a targetSeconds build.
   */
  music?: boolean;
  /**
   * Overlay short b-roll from the user's OTHER footage on top of talking body
   * beats, matched to what is being said (ai/broll-overlay.ts) — the drone
   * shot over "let me show you the view", not just a silent clip spliced
   * between beats. Only runs on a targetSeconds build. Default true.
   */
  broll?: boolean;
  /**
   * Read the project's persona (ai/house-style.ts) for defaults the caller
   * did not supply: target length from the platform whose aspect matches the
   * canvas, style notes for the story judge from the persona's tone, and a
   * sound-design level from its meme intensity. The vlog route and makeVlog
   * set this; /draft/build and /draft/auto do not, so a project with no
   * persona (or a caller who passed explicit values) behaves exactly as
   * before.
   */
  useHouseStyle?: boolean;
}

const DEFAULT_ANALYSIS_WAIT_MS = 10 * 60 * 1000;
/** Over-length tolerance before the duration stage trims (seconds). */
const DURATION_SLACK = 0.5;

/** Codes that mean "something broke", not "nothing to do". */
const PROBLEM_CODES = new Set([
  "OP_FOLD_FAILED",
  "CAST_INTRO_ERROR",
  "PUNCH_IN_ERROR",
  "FREEZE_ERROR",
  "SOUND_DESIGN_ERROR",
  "AUDIO_STAGE_ERROR",
  "ANALYSIS_PENDING",
  "ANALYSIS_FAILED",
  "UNDER_TARGET",
  "OVER_TARGET",
  "NO_FOOTAGE",
  "NOTHING_TO_PLACE",
  "BROLL_ERROR",
  "CHECK_ERROR",
  "FRAMING_ERROR",
]);

/**
 * Story beats survive on the timeline as MARKERS (`beat_N`), one at each
 * beat's start: "HOOK · You won't believe what…". The plan's beat list is a
 * one-off report; markers are in the document, so the ruler shows them, the
 * clips wear them, trims and splits snap to them, and an agent reading
 * `context()` sees the story structure it is editing rather than a row of
 * anonymous clips. Re-running the build replaces its own markers.
 */
const BEAT_MARKER_PREFIX = "beat_";
const BEAT_COLORS: Record<StoryBeat["role"], string> = {
  hook: "#34e39b",
  payoff: "#34e39b",
  broll: "#5ba8e0",
  body: "#aab2be",
};
const BEAT_ROLE_LABEL: Record<StoryBeat["role"], string> = {
  hook: "HOOK",
  payoff: "PAYOFF",
  broll: "B-ROLL",
  body: "BEAT",
};

function beatLabel(beat: StoryBeat, index: number): string {
  const words = (beat.text ?? beat.filename).trim();
  const short = words.length > 30 ? `${words.slice(0, 29).trimEnd()}…` : words;
  const role = beat.role === "body" ? `${BEAT_ROLE_LABEL.body} ${index}` : BEAT_ROLE_LABEL[beat.role];
  return `${role} · ${short}`;
}

/** Marker ops for every beat whose clip is still on the timeline, at its current start. */
function beatMarkerOps(
  doc: Project,
  beatItems: Array<{ beat: StoryBeat; itemId: string }>,
): OpSpec[] {
  const ops: OpSpec[] = [];
  const byId = new Map(doc.tracks.flatMap((t) => t.items).map((i) => [i.id, i]));
  let n = 0;
  let bodyIndex = 0;
  for (const { beat, itemId } of beatItems) {
    const item = byId.get(itemId);
    if (!item) continue;
    n++;
    if (beat.role === "body") bodyIndex++;
    ops.push({
      op: "addMarker",
      args: {
        id: `${BEAT_MARKER_PREFIX}${n}`,
        time: Math.round(item.start * 1000) / 1000,
        label: beatLabel(beat, bodyIndex),
        color: BEAT_COLORS[beat.role],
      },
    });
  }
  return ops;
}

function existingBeatMarkerOps(doc: Project): OpSpec[] {
  return doc.markers
    .filter((m) => m.id.startsWith(BEAT_MARKER_PREFIX))
    .map((m) => ({ op: "deleteMarker", args: { markerId: m.id } }));
}

function videoEnd(doc: Project): number {
  return Math.max(
    0,
    ...doc.tracks.flatMap((t) =>
      t.items.filter((i) => i.type === "video" || i.type === "image").map((i) => i.end),
    ),
  );
}

/**
 * Features the request implied that are NOT on the finished timeline.
 *
 * Derived from the DOCUMENT, not from whether a stage claimed success: a stage
 * can report "applied" and still leave nothing behind, and a caller cares
 * whether the cut has captions, not whether the captions stage ran.
 *
 * Analysis is listed first and separately because everything downstream
 * depends on it — captions, sound design and punch-ins all need a transcript,
 * so a failed analysis explains their absence rather than adding four
 * independent mysteries.
 */
export function missingFeatures(
  doc: Project,
  stages: DraftStageReport[],
  opts: { music?: boolean } = {},
): Array<{ feature: string; why: string }> {
  const out: Array<{ feature: string; why: string }> = [];
  const stage = (name: DraftStageReport["stage"]) => stages.find((s) => s.stage === name);
  const items = doc.tracks.flatMap((t) => t.items);
  const has = (type: string) => items.some((i) => i.type === type);

  const analysis = stage("analysis");
  const analysisBroke =
    analysis?.status === "skipped" &&
    (analysis.code === "ANALYSIS_FAILED" || analysis.code === "ANALYSIS_PENDING");
  if (analysisBroke) {
    out.push({
      feature: "analysis",
      why: `${analysis!.code}: nothing that needs a transcript could run (captions, sound design, punch-ins).`,
    });
  }

  if (stage("captions") && !has("caption")) {
    out.push({
      feature: "captions",
      why: analysisBroke
        ? "no transcript, so no captions were written"
        : (stage("captions")!.message || "the caption stage produced none"),
    });
  }
  // Only a request for music makes its absence a problem.
  if (opts.music !== false && stage("music") && !items.some((i) => i.type === "audio")) {
    out.push({ feature: "music", why: stage("music")!.message || "no music bed was laid" });
  }
  return out;
}

function summarize(
  doc: Project,
  ops: OpSpec[],
  stages: DraftStageReport[],
  targetSeconds?: number,
  checkResult?: DraftCheckResult,
  opts: { music?: boolean } = {},
): DraftSummary {
  const durationSeconds = Math.round(videoEnd(doc) * 100) / 100;
  const assembled = ops.length > 0 && durationSeconds > 0;
  const missing = assembled ? missingFeatures(doc, stages, opts) : [];
  return {
    status: !assembled
      ? "needs-attention"
      : missing.length > 0
        ? "needs-attention"
        : "assembled",
    missing,
    complete: assembled,
    durationSeconds,
    targetSeconds,
    applied: stages.filter((s) => s.status === "applied").map((s) => s.stage),
    skipped: stages.filter((s) => s.status === "skipped").map((s) => s.stage),
    problems: stages
      .filter((s) => s.status === "skipped" && s.code && PROBLEM_CODES.has(s.code))
      .map((s) => ({ stage: s.stage, code: s.code!, message: s.message })),
    warnings: (checkResult?.findings ?? [])
      .filter((f) => f.severity === "warn")
      .map((f) => ({ stage: "check" as const, code: f.code, message: f.message })),
  };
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

  const stages: DraftStageReport[] = [];

  /* -------------------------------------------------------------------- */
  /* House style — the project's persona (if any) fills in defaults the    */
  /* caller left unset. Computed once, up front, into local `const`s so    */
  /* every stage below reads the SAME effective values rather than opts    */
  /* directly; opts itself is never mutated.                               */
  /* -------------------------------------------------------------------- */
  const house = opts.useHouseStyle ? await resolveHouseStyle(row.project) : {};
  // Only the house-style-aware callers (the vlog route, makeVlog) get a
  // persona/30s default when they left targetSeconds/styleNotes unset — every
  // other caller (/draft/build, /draft/auto, autoEdit) must see the exact
  // same undefined it always has, so their "no target requested" branches
  // (NO_REFERENCE, NOT_REQUESTED music) keep behaving exactly as before.
  const targetSeconds = opts.useHouseStyle
    ? (opts.targetSeconds ?? house.targetSeconds ?? 30)
    : opts.targetSeconds;
  const styleNotes = opts.useHouseStyle ? (opts.styleNotes ?? house.styleNotes) : opts.styleNotes;
  const soundLevel = house.soundLevel;
  const houseReport: HouseStyleReport | undefined = opts.useHouseStyle
    ? {
        personaName: house.personaName,
        targetFrom: opts.targetSeconds != null ? "request" : house.targetSeconds != null ? "persona" : "default",
        styleNotesFrom: opts.styleNotes != null ? "request" : house.styleNotes != null ? "persona" : "none",
      }
    : undefined;

  /* -------------------------------------------------------------------- */
  /* Stage 0: analysis — the footage has to be READ before it can be cut.  */
  /*                                                                       */
  /* "ready" only means the proxy exists; transcription and vision run     */
  /* afterwards on a concurrency-1 queue and can fail while the asset      */
  /* stays ready. Every planner below degrades silently when they have:    */
  /* an un-transcribed clip is b-roll to the story planner and nothing to  */
  /* the caption planner. So: optionally wait, and ALWAYS report — a build */
  /* that ran on half-analysed footage says so instead of looking done.    */
  /* -------------------------------------------------------------------- */
  if (opts.waitForAnalysis) {
    const timeoutMs =
      typeof opts.waitForAnalysis === "number" ? opts.waitForAnalysis : DEFAULT_ANALYSIS_WAIT_MS;
    await waitForAnalysis(projectId, timeoutMs, opts.waitFor ?? "speech");
  }
  const assets = await listAssets(projectId);
  {
    const report = analysisReport(assets);
    if (report.pending.length > 0) {
      stages.push({
        stage: "analysis",
        status: "skipped",
        message:
          `${report.pending.length} clip(s) still being analysed (${report.pending.slice(0, 4).join(", ")}` +
          `${report.pending.length > 4 ? ", …" : ""}) — they are cut as silent b-roll and get no captions.`,
        code: "ANALYSIS_PENDING",
      });
    } else if (report.failed.length > 0 && report.picturePending === 0) {
      stages.push({
        stage: "analysis",
        status: "skipped",
        message:
          `Analysis failed on ${report.failed.length} clip(s): ` +
          report.failed.map((f) => `${f.filename} (${f.stages.join(", ")})`).join("; ") +
          ". Re-run analysis on them to bring their speech into the cut.",
        code: "ANALYSIS_FAILED",
      });
    } else {
      stages.push({
        stage: "analysis",
        status: "applied",
        message:
          `${report.analysed + report.picturePending} clip(s) transcribed — ${report.transcribed} with speech` +
          (report.picturePending > 0
            ? `; ${report.picturePending} still being frame-tagged (b-roll ranking and thumbnail improve when that lands)`
            : "") +
          (report.failed.length > 0
            ? `; ${report.failed.length} with failed stages: ` +
              report.failed.map((f) => `${f.filename} (${f.stages.join(", ")})`).join("; ")
            : "") +
          ".",
      });
    }
  }

  const reference = pickReference(assets, opts.assetId);

  let doc: Project = row.project;
  const pending: OpSpec[] = [];
  let beats: StoryBeat[] | undefined;
  /** Beat → the item it became, so markers can follow the clips through later stages. */
  let beatItems: Array<{ beat: StoryBeat; itemId: string }> = [];
  let story: AutoEditPlan["story"];
  let music: MusicSuggestion | undefined;
  let broll: { overlays: BrollOverlay[]; coveredSeconds: number } | undefined;
  let framing: FramingReport | undefined;
  let moves: MovesProfile | undefined;
  let freeze: { at: number; itemId: string; holdSeconds: number } | undefined;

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
  if (!reference && targetSeconds == null) {
    stages.push({
      stage: "place",
      status: "skipped",
      message:
        "No reference video on this project and no targetSeconds — pass targetSeconds (30/60) to cut the footage into a story, or add a reference to shot-match.",
      code: "NO_REFERENCE",
    });
  } else if (!reference && alreadyPlaced && !opts.replace) {
    stages.push({
      stage: "place",
      status: "skipped",
      message: "Timeline already has placed clips — pass replace:true to rebuild the cut from the footage.",
    });
  } else if (!reference) {
    /*
     * Story assembly (ai/story-draft.ts): no reference, a target length. Clear
     * any prior draft first for the same reason the reference path does —
     * captions timed against clips that are about to vanish would orphan.
     */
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
    if (cleared) {
      // A previous build's beat markers describe clips that no longer exist.
      fold(existingBeatMarkerOps(doc), "place");
      // The cast intro freezes the picture for castHoldSeconds(n) and ripples
      // everything later — real time the viewer sits through. Budget for it
      // up front so a 30s ask does not come back as 33s, but only when the
      // intro can actually run (it needs diarized speakers to name).
      const speakers = new Set<string>();
      for (const a of assets) {
        const t = asTranscript(a.transcript);
        for (const w of t?.words ?? []) if (w.speaker) speakers.add(w.speaker);
      }
      const reserve = opts.castIntro && speakers.size > 0 ? castHoldSeconds(speakers.size) : 0;
      const budget = Math.max(5, targetSeconds! - reserve);
      try {
        // The judge sees the talking beats as text and returns ids; the
        // planner still owns every number. No model → null → heuristics.
        let verdict: JudgeVerdict | null = null;
        if (opts.judge !== false) {
          const speakerNames: Record<string, string> = {};
          for (const a of assets) Object.assign(speakerNames, a.speakerNames ?? {});
          const candidates = collectStoryCandidates(
            { project: doc, assets, targetSeconds: budget },
            speakerNames,
          );
          verdict = await judgeStory(candidates, { targetSeconds: budget, styleNotes });
        }
        const plan = planStoryDraft({
          project: doc,
          assets,
          targetSeconds: budget,
          trackId: opts.trackId,
          verdict,
        });
        if (fold(plan.ops, "place")) {
          didPlace = true;
          beats = plan.beats;
          // The planner lays beats back-to-back from 0 in order, so the placed
          // picture sorted by start IS the beat list; match on the source span
          // anyway so a stray pre-existing item cannot shift the pairing.
          const placedItems = doc.tracks
            .flatMap((t) => t.items)
            .filter((i) => i.type === "video" || i.type === "image")
            .sort((a, b) => a.start - b.start);
          beatItems = [];
          const taken = new Set<string>();
          for (const beat of plan.beats) {
            const match = placedItems.find((i) => {
              if (taken.has(i.id)) return false;
              const v = i as { assetId?: string; trimStart?: number; trimEnd?: number };
              if (v.assetId !== beat.assetId) return false;
              if (beat.type === "image") return true;
              return Math.abs((v.trimStart ?? 0) - beat.trimStart) < 0.02 && Math.abs((v.trimEnd ?? 0) - beat.trimEnd) < 0.02;
            });
            if (match) {
              taken.add(match.id);
              beatItems.push({ beat, itemId: match.id });
            }
          }
          story = plan.judged
            ? { by: plan.judged.provider, notes: plan.judged.notes }
            : { by: "heuristic", notes: opts.judge === false ? "judge disabled" : "no chat model configured — keyword hook/payoff picks" };
          const roles = plan.beats.reduce<Record<string, number>>((m, b) => {
            m[b.role] = (m[b.role] ?? 0) + 1;
            return m;
          }, {});
          const breakdown = Object.entries(roles).map(([r, n]) => `${n} ${r}`).join(", ");
          stages.push({
            stage: "place",
            status: plan.shortfall > 0 ? "skipped" : "applied",
            message:
              `Cut ${plan.beats.length} beat(s) (${breakdown}) from ${plan.assetsUsed.length} clip(s)` +
              (plan.judged ? `, story chosen by ${plan.judged.provider}` : ", story chosen by heuristics") +
              ` — ` +
              `${plan.totalSeconds}s of a ${budget}s budget` +
              (reserve > 0 ? ` (${reserve.toFixed(1)}s reserved for the cast intro)` : "") +
              (plan.shortfall > 0
                ? `. ${plan.shortfall}s short: the footage does not have enough usable speech.`
                : ".") +
              (plan.assetsSkipped.length > 0
                ? ` Unused: ${plan.assetsSkipped.map((s) => `${s.filename} — ${s.reason}`).join("; ")}.`
                : "") +
              (houseReport?.targetFrom === "persona" ? ` Length from persona "${houseReport.personaName}".` : ""),
            code: plan.shortfall > 0 ? "UNDER_TARGET" : undefined,
          });
        }
      } catch (err) {
        if (err instanceof StoryDraftError) {
          stages.push({ stage: "place", status: "skipped", message: err.message, code: err.code });
        } else {
          throw err;
        }
      }
    }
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
  /* Stage 1b: framing — subject-aware pan/scale on clips whose aspect      */
  /* doesn't match the canvas (ai/framing.ts, built on ai/reframe.ts's      */
  /* subject-following math). Runs right after placement, restricted to    */
  /* the beats this call just placed when it placed any (else every video  */
  /* item), and BEFORE pacing/captions/castIntro/punchIns — punch-ins in    */
  /* particular reads the item's base transform.scale as its "loose" rest  */
  /* value and merges only transform.scale keyframes, so the x/y pan       */
  /* framing writes here must already be in place by the time it runs.     */
  /* -------------------------------------------------------------------- */
  if (opts.framing) {
    try {
      const itemIds = beatItems.length > 0 ? beatItems.map((b) => b.itemId) : undefined;
      const { ops, report } = await planFraming(doc, assets, { itemIds });
      framing = report;
      if (report.reframed === 0) {
        if (report.skipped.length > 0) {
          stages.push({
            stage: "framing",
            status: "skipped",
            message: `${report.skipped.length} clip(s) needed reframing but could not be: ${report.skipped[0]!.reason}.`,
            code: "FRAMING_SKIPPED",
          });
        } else {
          stages.push({
            stage: "framing",
            status: "applied",
            message: "Every clip already matches the canvas aspect.",
          });
        }
      } else if (fold(ops, "framing")) {
        stages.push({
          stage: "framing",
          status: "applied",
          message:
            `Reframed ${report.reframed} clip(s) to keep the subject in frame` +
            (report.detector ? ` (${report.detector})` : "") +
            (report.skipped.length > 0 ? `; ${report.skipped.length} skipped.` : "."),
        });
      }
    } catch (err) {
      stages.push({
        stage: "framing",
        status: "skipped",
        message: err instanceof Error ? err.message : "Framing failed unexpectedly.",
        code: "FRAMING_ERROR",
      });
    }
  } else {
    stages.push({
      stage: "framing",
      status: "skipped",
      message: "framing not requested.",
      code: "NOT_REQUESTED",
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
  if (!reference) {
    stages.push({
      stage: "pacing",
      status: "skipped",
      message: didPlace
        ? "beats were cut on utterance boundaries to the target length — nothing to retime"
        : "Retiming toward a reference's shot rhythm needs a reference.",
      code: didPlace ? undefined : "NO_REFERENCE",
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
    // Best-effort: give captions the speaker's actual vocal stress instead of
    // a text-only guess (see caption-ops.ts `stressed`). Failure here must
    // not block captions — it just falls back to the text heuristic.
    const cuesForCaptions = await collectCuePoints(projectId, doc, assets).catch(() => undefined);
    const stressedForCaptions = cuesForCaptions
      ? (() => {
          const cutoff = stressCutoff(cuesForCaptions.keywords);
          // cutoff === 0 means no audio was decodable (every rms is 0) rather
          // than a genuine stress signal — punch-ins falls back to a
          // duration-ordered head in that case, but captions have no such
          // fallback that makes sense here, so leave `stressed` empty and let
          // `detectCaptionEmphasis`'s text rule apply instead.
          if (cutoff <= 0) return [];
          return cuesForCaptions.keywords
            .filter((k) => k.rms >= cutoff)
            .map((k) => ({ t: k.t, rms: k.rms }));
        })()
      : undefined;
    const capPlan = await buildCaptionOps({
      projectId,
      project: doc,
      assets,
      onlyGaps: true,
      stressed: stressedForCaptions,
    });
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
      // Read the reference's own cutting cadence (jump cuts, beat sync,
      // freezes) and seed the punch-ins args from it, so "match this edit"
      // matches its punch rhythm instead of the stage's generic default.
      // Best-effort: a reference with no shots, or a profiling failure,
      // just leaves the stage's own defaults in place.
      let punchInArgs: PunchInArgs = {};
      if (opts.referenceMoves && reference?.shots && reference.shots.length > 0) {
        try {
          moves = await referenceMoves(reference);
          if (moves.suggest.punchIns) punchInArgs = moves.suggest.punchIns;
        } catch {
          moves = undefined;
        }
      }
      const plan = await planRetentionPunchIns(projectId, doc, assets, punchInArgs);
      if (fold(plan.ops, "punchIns")) {
        snaps = plan.snaps;
        const tight = plan.snaps.filter((s) => s.to === "tight").length;
        const matched = moves?.suggest.punchIns
          ? ` (cadence matched to ${reference!.filename})`
          : "";
        stages.push({
          stage: "punchIns",
          status: "applied",
          message: `${plan.snaps.length} framing snap(s) — ${tight} in, ${plan.snaps.length - tight} out.${matched}`,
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
  /* Stage 4b-2: freeze — a single freeze-frame + record-scratch at the     */
  /* cut's own climax, when the reference's moves profile says it used one */
  /* (ai/reference-moves.ts's `suggest.freezes`). Runs after punch-ins (so  */
  /* `cues` is already collected and shared) and BEFORE sound design, whose */
  /* climax ding is pinned to this same instant via `climaxAt` below — the  */
  /* freeze and the bright ding land on one moment by construction.        */
  /* -------------------------------------------------------------------- */
  if (opts.freeze) {
    const freezeCount = moves?.suggest.freezes ?? 0;
    if (freezeCount <= 0 || !cues) {
      stages.push({
        stage: "freeze",
        status: "skipped",
        message: "the reference uses no freeze frames.",
      });
    } else {
      try {
        const plan = await planFreezeMove(projectId, doc, cues, { avoidSeconds: dingCues });
        if (plan.at == null || plan.itemId == null) {
          stages.push({
            stage: "freeze",
            status: "skipped",
            message: "No qualifying moment to freeze on.",
            code: "NO_MOMENT",
          });
        } else if (fold(plan.ops, "freeze")) {
          freeze = { at: plan.at, itemId: plan.itemId, holdSeconds: plan.holdSeconds };
          stages.push({ stage: "freeze", status: "applied", message: plan.summary });
        }
      } catch (err) {
        stages.push({
          stage: "freeze",
          status: "skipped",
          message: err instanceof Error ? err.message : "Freeze failed unexpectedly.",
          code: "FREEZE_ERROR",
        });
      }
    }
  } else {
    stages.push({
      stage: "freeze",
      status: "skipped",
      message: "freeze not requested.",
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
        level: soundLevel,
        climaxAt: freeze?.at,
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
  /* Stage 4c-2: b-roll overlays — the other footage laid OVER talking      */
  /* beats, not spliced between them. Runs after the story is placed (it   */
  /* needs `beatItems`) and after sound design/cast-intro/punch-ins, whose  */
  /* stage-4 ops can still move item boundaries; before music/audio so the  */
  /* new video items' own audio gets muted (volume 0) ahead of the duck.    */
  /* Only meaningful on a targetSeconds build — with no target there is no  */
  /* fixed picture to cap coverage against.                                */
  /* -------------------------------------------------------------------- */
  if (targetSeconds != null && opts.broll !== false) {
    try {
      if (beatItems.length === 0) {
        stages.push({
          stage: "broll",
          status: "skipped",
          message: "No placed talking beats to overlay — the place stage did not run or produced nothing.",
          code: "NO_BROLL",
        });
      } else {
        const plan = await planBrollOverlay({ project: doc, assets, beatItems });
        if (plan.overlays.length === 0) {
          stages.push({
            stage: "broll",
            status: "skipped",
            message:
              "No b-roll overlay found — no other footage matched what was being said well enough to cut over it.",
            code: "NO_BROLL",
          });
        } else if (fold(plan.ops, "broll")) {
          broll = { overlays: plan.overlays, coveredSeconds: plan.coveredSeconds };
          const pictureSeconds = beatItems.reduce((sum, { itemId }) => {
            const item = doc.tracks.flatMap((t) => t.items).find((i) => i.id === itemId);
            return item ? sum + (item.end - item.start) : sum;
          }, 0);
          const pct = pictureSeconds > 0 ? Math.round((plan.coveredSeconds / pictureSeconds) * 100) : 0;
          stages.push({
            stage: "broll",
            status: "applied",
            message:
              `Laid ${plan.overlays.length} b-roll overlay(s) over ${plan.overlays.length} talking beat(s) — ` +
              `${plan.coveredSeconds.toFixed(1)}s of picture (${pct}%).`,
          });
        }
      }
    } catch (err) {
      stages.push({
        stage: "broll",
        status: "skipped",
        message: err instanceof Error ? err.message : "B-roll overlay planning failed unexpectedly.",
        code: "BROLL_ERROR",
      });
    }
  } else {
    stages.push({
      stage: "broll",
      status: "skipped",
      message: targetSeconds == null ? "broll needs a targetSeconds build." : "broll not requested.",
      code: "NOT_REQUESTED",
    });
  }

  /* -------------------------------------------------------------------- */
  /* Stage 4d: music — a bed matched to the cut's tempo and mood.           */
  /*                                                                        */
  /* Before the audio stage so the duck lowers it under speech like any     */
  /* other bed. A library track that fits is laid; otherwise the brief and  */
  /* any stock suggestions ride the result for the UI to offer.             */
  /* -------------------------------------------------------------------- */
  if (opts.music && targetSeconds != null) {
    try {
      music = await suggestMusic(doc, assets, beats);
      if (music.pick) {
        const bed = planMusicBed(doc, music.pick, assets.find((a) => a.id === music!.pick!.assetId));
        if (fold(bed.ops, "music")) {
          stages.push({
            stage: "music",
            status: "applied",
            message: `Laid ${music.pick.filename} under the cut (${music.brief.mood}, ${music.brief.bpm.target} BPM wanted; ${music.pick.reason}).`,
          });
        }
      } else {
        stages.push({
          stage: "music",
          status: "skipped",
          message:
            `Wants ${music.brief.mood}, ~${music.brief.bpm.target} BPM (${music.brief.rationale}). ` +
            (music.stock?.length
              ? `${music.stock.length} stock suggestion(s) attached — import one to lay it.`
              : (music.note ?? "no track found") + `. Search: "${music.brief.query}".`),
          code: "NO_MUSIC",
        });
      }
    } catch (err) {
      stages.push({
        stage: "music",
        status: "skipped",
        message: err instanceof Error ? err.message : "Music suggestion failed.",
        code: "MUSIC_ERROR",
      });
    }
  } else {
    stages.push({ stage: "music", status: "skipped", message: "music not requested.", code: "NOT_REQUESTED" });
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

  /* -------------------------------------------------------------------- */
  /* Stage 6: duration — the deliverable is N seconds, not "about N".      */
  /*                                                                       */
  /* Last, because the cast intro grows the piece and captions/SFX can     */
  /* hang past the last picture. Anything beyond the target (plus a hair   */
  /* of slack) is trimmed back or, if it starts past the target, dropped.  */
  /* trimItem keeps a video's trimEnd in step with its end, so the cut     */
  /* stays honest to the source. Under-length is reported, never padded.   */
  /* -------------------------------------------------------------------- */
  if (targetSeconds != null) {
    const target = targetSeconds;
    const before = videoEnd(doc);
    if (before > target + DURATION_SLACK) {
      const deleteIds: string[] = [];
      const trimOps: OpSpec[] = [];
      for (const t of doc.tracks) {
        for (const i of t.items) {
          if (i.start >= target - 0.04) deleteIds.push(i.id);
          else if (i.end > target) trimOps.push({ op: "trimItem", args: { itemId: i.id, end: target } });
        }
      }
      const ops: OpSpec[] = [];
      if (deleteIds.length > 0) ops.push({ op: "deleteItems", args: { itemIds: deleteIds } });
      ops.push(...trimOps);
      if (fold(ops, "duration")) {
        stages.push({
          stage: "duration",
          status: "applied",
          message: `Trimmed ${before.toFixed(1)}s back to the ${target}s target (${trimOps.length} item(s) shortened, ${deleteIds.length} dropped).`,
        });
      }
    } else if (before < target * 0.85) {
      stages.push({
        stage: "duration",
        status: "skipped",
        message: `${before.toFixed(1)}s of a ${target}s target — not enough usable footage to fill it.`,
        code: "UNDER_TARGET",
      });
    } else {
      stages.push({
        stage: "duration",
        status: "applied",
        message: `${before.toFixed(1)}s, within the ${target}s target.`,
      });
    }
  }

  /* -------------------------------------------------------------------- */
  /* Stage 7: check — a pure lint pass over the assembled timeline. Runs    */
  /* after duration (so it lints the FINAL length, not a pre-trim draft)    */
  /* and before beat markers (so markers land at the clips' final, post-    */
  /* repair starts rather than positions the check stage is about to move). */
  /* Repairs mechanical faults outright (gaps, slivers, overhangs,          */
  /* overlapping captions) and reports the rest (missing footage, a loud   */
  /* mix, a silent cut) as warnings — never as problems, since none of      */
  /* those is something a build "broke".                                   */
  /* -------------------------------------------------------------------- */
  let checkResult: DraftCheckResult | undefined;
  try {
    checkResult = checkDraft(doc, assets);
    if (fold(checkResult.ops, "check")) {
      stages.push({
        stage: "check",
        status: "applied",
        message:
          checkResult.fixed === 0 && checkResult.warnings === 0
            ? "Timeline is clean."
            : `Fixed ${checkResult.fixed} thing(s), ${checkResult.warnings} warning(s).`,
      });
    }
  } catch (err) {
    stages.push({
      stage: "check",
      status: "skipped",
      message: err instanceof Error ? err.message : "Final check failed unexpectedly.",
      code: "CHECK_ERROR",
    });
  }

  /* -------------------------------------------------------------------- */
  /* Beat markers — last, so they land at the clips' FINAL starts: the     */
  /* cast intro ripples everything after the hook, the duration stage can   */
  /* drop a tail beat, and the check stage above may have closed gaps.      */
  /* Items are followed by id, not by time.                                 */
  /* -------------------------------------------------------------------- */
  if (beatItems.length > 0) {
    fold(beatMarkerOps(doc, beatItems), "place");
  }

  return {
    ops: pending,
    stages,
    referenceFilename: reference?.filename,
    summary: summarize(doc, pending, stages, targetSeconds, checkResult, { music: opts.music }),
    beats,
    story,
    music,
    broll,
    house: houseReport,
    checks: checkResult?.findings,
    framing,
    moves,
    freeze,
  };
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
      summary: plan.summary,
      beats: plan.beats,
      story: plan.story,
      music: plan.music,
      broll: plan.broll,
      house: plan.house,
      checks: plan.checks,
      framing: plan.framing,
      moves: plan.moves,
      freeze: plan.freeze,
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
    summary: plan.summary,
    beats: plan.beats,
    story: plan.story,
    music: plan.music,
    broll: plan.broll,
    house: plan.house,
    checks: plan.checks,
    framing: plan.framing,
    moves: plan.moves,
    freeze: plan.freeze,
  };
}

/** Body shape shared by every build/plan route below. */
interface DraftBody {
  assetId?: string;
  trackId?: string;
  replace?: boolean;
  masterLoudness?: boolean;
  targetSeconds?: number;
  waitForAnalysis?: boolean | number;
  judge?: boolean;
  styleNotes?: string;
  music?: boolean;
  broll?: boolean;
}

/** Reject a nonsense target before any stage runs. */
function validTarget(v: unknown): number | undefined {
  if (v == null) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 5 || n > 600) {
    throw new DraftBuildRequestError(
      "BAD_TARGET",
      "targetSeconds must be a number between 5 and 600.",
      422,
    );
  }
  return n;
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
  const body = await c.req.json<DraftBody>().catch(() => ({}) as DraftBody);

  try {
    const result = await buildReferenceDraft(projectId, {
      ...body,
      targetSeconds: validTarget(body.targetSeconds),
    });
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
    freeze: true,
    soundDesign: true,
    music: true,
    broll: true,
    framing: true,
    referenceMoves: true,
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
  const body = await c.req.json<DraftBody>().catch(() => ({}) as DraftBody);

  try {
    const plan = await planAutoEdit(
      projectId,
      withAutoDefaults({ ...body, targetSeconds: validTarget(body.targetSeconds) }),
    );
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
  const body = await c.req.json<DraftBody>().catch(() => ({}) as DraftBody);

  try {
    const result = await buildReferenceDraft(projectId, {
      ...withAutoDefaults({ ...body, targetSeconds: validTarget(body.targetSeconds) }),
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

/**
 * The one-button product: "make me a 30s / 60s vlog from what I uploaded".
 *
 * Differs from /draft/auto in its DEFAULTS, not its machinery: it waits for
 * analysis to finish (a cut planned mid-transcription treats clips as silent),
 * it always has a target length (30s unless told otherwise), and it rebuilds
 * the timeline rather than declining because clips are already on it — a
 * second press should give a second cut, not a no-op. Every creative stage is
 * on. Nothing here needs a reference video.
 *
 * Returns the same DraftBuildResult, whose `summary.complete` and
 * `summary.problems` are the fields to read before calling it a vlog.
 */
draftRoute.post("/:id/draft/vlog", async (c) => {
  const projectId = c.req.param("id");
  const body = await c.req.json<DraftBody>().catch(() => ({}) as DraftBody);

  try {
    const result = await buildReferenceDraft(projectId, {
      ...withAutoDefaults(body),
      targetSeconds: validTarget(body.targetSeconds),
      waitForAnalysis: body.waitForAnalysis ?? true,
      replace: body.replace ?? true,
      useHouseStyle: true,
      label: "draft/vlog",
    });
    return c.json(result);
  } catch (err) {
    if (err instanceof DraftBuildRequestError) {
      return c.json({ error: { code: err.code, message: err.message } }, err.httpStatus);
    }
    throw err;
  }
});
