import {
  Project,
  emptyProject,
  resolveCaptionStyle,
  getStylePreset,
  findItem,
  type Project as ProjectT,
} from "@lyra/timeline";
import { nanoid } from "nanoid";
import {
  createProject as dbCreateProject,
  getProject,
  listAssets,
  getAsset,
  insertAsset,
  type AssetMeta,
} from "../db/repo.js";
import { applyOps, type OpSpec, type MutationSource, type ApplyOpsOptions } from "../services/apply-ops.js";
import { computeReframedDoc, reframeProject } from "../ai/reframe.js";
import { duckProject } from "../ai/ducking.js";
import { createCheckpoint } from "../services/checkpoints.js";
import { enqueueExport } from "../render/queue.js";
import { dimsForAspect, type ExportAspect } from "../render/export-matrix.js";
import {
  impactCaption,
  planEmphasisZooms,
  freezeScratch,
} from "../meme/moves.js";
import { prepareAddSfx } from "../meme/sfx.js";
import type { Persona } from "../personas/store.js";
import type { BrandKit } from "@lyra/timeline";
import { getBrandKit } from "../brand/store.js";
import { brandProjectStyle, brandCaptionStyle } from "../brand/apply.js";
import type { ScoredMoment, MomentScore } from "./mining.js";

/**
 * Wave 18 — Clip assembly. DETERMINISTIC (no agent loop). Given one mined
 * moment + one persona, it composes a finished vertical/social clip as a REAL
 * Lyra project by orchestrating the wave 13–17 building blocks in a fixed order:
 *
 *   createProject (persona canvas/style/mode)
 *     → addMedia (trimmed segment)
 *     → autoReframe if the persona's aspect is vertical/square (wave 13R)
 *     → persona captions from the segment transcript (wave 14D styles)
 *     → hook title card in the first ~1.2s (impactCaption / boldStatement)
 *     → meme pass scaled by persona.memeIntensity
 *         (emphasisZooms + SFX at cues + freezeScratch at the punchline)
 *     → duck any music under speech (wave 15-P1)
 *     → save checkpoint "farm v1"
 *     → enqueue export per persona aspect (reuses the export-matrix reframe path)
 *
 * Every timeline mutation goes through `applyOps` (source kind "mcp", label
 * "farm") so the WS + version bump fire exactly once per stage, identical to the
 * editor. The clip's own project is the payoff; the source project is untouched.
 */

const SOURCE: MutationSource = { kind: "mcp", label: "farm" };
/** applyOps options wrapper. */
const SRC: ApplyOpsOptions = { source: SOURCE };

export interface AssembledClip {
  projectId: string;
  mainItemId: string | null;
  exports: Array<{ aspect: string; jobId: string }>;
  hook: string;
  caption: string;
  score: number;
}

/** Map a persona aspect label to canvas dims + the export ExportAspect. */
function personaAspects(persona: Persona): {
  /** The primary (first) aspect the clip canvas is built for. */
  canvas: { width: number; height: number; aspect: ExportAspect };
  /** All distinct export aspects. */
  exportAspects: ExportAspect[];
} {
  const labels = persona.platforms.map((p) => p.aspect);
  const distinct: ExportAspect[] = [];
  for (const l of labels) {
    const a = l === "9:16" ? "9:16" : l === "1:1" ? "1:1" : "16:9";
    if (!distinct.includes(a)) distinct.push(a);
  }
  if (distinct.length === 0) distinct.push("9:16");
  // Canvas: prefer the first vertical/square aspect (social default), else 16:9.
  const primary = distinct.find((a) => a !== "16:9") ?? distinct[0]!;
  const dims =
    primary === "9:16"
      ? { width: 1080, height: 1920 }
      : primary === "1:1"
        ? { width: 1080, height: 1080 }
        : { width: 1920, height: 1080 };
  return { canvas: { ...dims, aspect: primary }, exportAspects: distinct };
}

/** The main video item id on a project (first video item). */
function mainVideoItemId(project: ProjectT): string | null {
  for (const t of project.tracks) {
    for (const i of t.items) {
      if (i.type === "video") return i.id;
    }
  }
  return null;
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

/**
 * Assemble one clip for (moment × persona). Progress notes are surfaced by the
 * caller (runs orchestrator); this returns the finished clip descriptor.
 */
export async function assembleClip(args: {
  sourceProjectId: string;
  sourceName: string;
  moment: ScoredMoment;
  persona: Persona;
  score: MomentScore;
  /** A ~0.3s micro-jitter on trims when regenerating a variation. */
  variation?: number;
}): Promise<AssembledClip> {
  const { moment, persona, score } = args;
  const sourceAssets = await listAssets(args.sourceProjectId);

  const { canvas, exportAspects } = personaAspects(persona);

  /* 1. Create the clip project (persona canvas/style/mode set). M1: if the
   * persona points at a brand kit, the kit's derived style OVERRIDES the generic
   * persona style preset so the whole clip renders on-brand. */
  const id = `proj_${nanoid(10)}`;
  const base = emptyProject(id, clipName(args.sourceName, score.hook, persona));
  let brandKit: BrandKit | null = null;
  if (persona.brandKitId) {
    brandKit = await getBrandKit(persona.brandKitId).catch(() => null);
  }
  let style: ProjectT["style"] | undefined;
  if (brandKit) {
    style = brandProjectStyle(brandKit) as ProjectT["style"];
  } else if (persona.stylePreset) {
    const s = getStylePreset(persona.stylePreset);
    if (s) {
      const { description: _d, ...rest } = s as unknown as Record<string, unknown> & {
        description?: string;
      };
      void _d;
      style = rest as ProjectT["style"];
    }
  }
  const project = Project.parse({
    ...base,
    width: canvas.width,
    height: canvas.height,
    fps: 30,
    personaId: persona.id,
    ...(brandKit ? { brandKitId: brandKit.id } : {}),
    ...(style ? { style } : {}),
  });
  await dbCreateProject(project);

  /* 1b. Register the source asset into the clip project. The media files stay
   * in the source project's folder; we copy the AssetMeta row verbatim (same
   * originalUrl/proxyUrl/transcript) under the clip's projectId so the renderer
   * resolves footage via originalUrl and captions can read the transcript. */
  const srcAsset = await getAsset(args.sourceProjectId, moment.assetId);
  if (!srcAsset) throw new Error(`ASSET_NOT_FOUND: ${moment.assetId}`);
  await insertAsset({ ...srcAsset, projectId: id, status: "ready" });

  /* 2. addMedia — the trimmed source segment, placed at t=0. */
  // Map the timeline-time window back to the source asset in-seconds.
  const item = findSourceItem(args.sourceProjectId, moment.itemId);
  const jitter = args.variation ? (args.variation % 1) * 0.3 : 0;
  const segTLStart = Math.max(0, moment.start + jitter);
  const segTLEnd = moment.end;
  const { trimStart, trimEnd } = await sourceTrim(
    args.sourceProjectId,
    moment.itemId,
    segTLStart,
    segTLEnd,
  );
  const segDur = Math.max(0.5, trimEnd - trimStart);
  await applyOps(
    id,
    [
      {
        op: "addItem",
        args: {
          item: {
            type: "video",
            assetId: moment.assetId,
            start: 0,
            end: segDur,
            trimStart,
            trimEnd,
          },
        },
      },
    ],
    SRC,
  );
  void item;

  let cur = (await getProject(id))!.project;
  const mainItemId = mainVideoItemId(cur);

  /* 3. autoReframe if the persona canvas is vertical/square (wave 13R). */
  if (canvas.aspect !== "16:9" && mainItemId) {
    try {
      await reframeProject(id, {
        targetWidth: canvas.width,
        targetHeight: canvas.height,
        forceFallback: process.env.LYRA_REFRAME_FALLBACK === "1",
        source: SOURCE,
      });
    } catch {
      // Reframe is best-effort — a center-cropped clip still renders.
    }
    cur = (await getProject(id))!.project;
  }

  /* 4. Persona captions from the placed segment transcript (wave 14D). M1: brand
   * caption style (brand colors + heading font) wins when a kit is attached. */
  await addPersonaCaptions(id, cur, sourceAssets, persona, brandKit);
  cur = (await getProject(id))!.project;

  /* 5. Hook title card in the first ~1.2s (impactCaption / boldStatement). */
  const titleAccent =
    brandKit?.colors.accent ??
    (style as { colors?: { accent?: string } } | undefined)?.colors?.accent;
  const titleCard = impactCaption(cur, {
    text: score.hook,
    atSeconds: 0.1,
    durationSeconds: 1.2,
    accentColor: titleAccent,
  });
  await applyOps(id, titleCard.ops as OpSpec[], SRC);
  cur = (await getProject(id))!.project;

  /* 6. Meme pass scaled by persona.memeIntensity. */
  if (persona.memeIntensity > 0 && mainItemId) {
    await memePass(id, cur, sourceAssets, persona, score, mainItemId, segDur);
    cur = (await getProject(id))!.project;
  }

  /* 7. Duck any music under speech (no-op if there's no music bed). */
  try {
    await duckProject(id, { source: SOURCE });
    cur = (await getProject(id))!.project;
  } catch {
    // No music to duck — fine.
  }

  /* 8. Save the "farm v1" checkpoint. */
  await createCheckpoint(id, "farm v1").catch(() => null);

  /* 9. Enqueue export per persona aspect (reuse the export-matrix reframe path). */
  const exports = await enqueueClipExports(id, cur, exportAspects);

  /* M1: fold the brand kit's CTA + hashtags into the clip caption so the farm's
   * output is on-brand end-to-end (asserted in verification via the doc). */
  const caption = brandKit
    ? [
        score.caption,
        brandKit.cta,
        brandKit.hashtags.length ? brandKit.hashtags.join(" ") : "",
      ]
        .filter(Boolean)
        .join("\n")
    : score.caption;

  return {
    projectId: id,
    mainItemId,
    exports,
    hook: score.hook,
    caption,
    score: score.score,
  };
}

/* ------------------------------ sub-steps --------------------------------- */

function clipName(source: string, hook: string, persona: Persona): string {
  const src = truncate(source.replace(/\.[a-z0-9]+$/i, ""), 24);
  return `${src} — ${truncate(hook, 30)} [${persona.name}]`;
}

/** Locate the source item synchronously from a cached project (best-effort). */
function findSourceItem(_projectId: string, _itemId: string): unknown {
  return null;
}

/**
 * Map a timeline-time window on a source item back to source in-seconds
 * (respecting the item's own trimStart + speed).
 */
async function sourceTrim(
  projectId: string,
  itemId: string,
  tlStart: number,
  tlEnd: number,
): Promise<{ trimStart: number; trimEnd: number }> {
  const row = await getProject(projectId);
  if (!row) return { trimStart: tlStart, trimEnd: tlEnd };
  const found = findItem(row.project, itemId);
  if (!found) return { trimStart: tlStart, trimEnd: tlEnd };
  const item = found.item as {
    start: number;
    trimStart?: number;
    timeRemap?: { speed?: number };
  };
  const speed = item.timeRemap?.speed ?? 1;
  const base = item.trimStart ?? 0;
  return {
    trimStart: Math.max(0, base + (tlStart - item.start) * speed),
    trimEnd: Math.max(0, base + (tlEnd - item.start) * speed),
  };
}

/**
 * Build persona-styled caption items from the placed clip's transcript. Mirrors
 * the addCaptions tool (chunk <=5 words) but resolves the style from the
 * persona's captionTemplate directly (deterministic, no chat).
 */
async function addPersonaCaptions(
  projectId: string,
  project: ProjectT,
  sourceAssets: AssetMeta[],
  persona: Persona,
  brandKit: BrandKit | null,
): Promise<void> {
  const { timelineUtterances } = await import("../ai/transcript-map.js");
  // The clip's own asset ids match the source ids (same assets, new project rows
  // aren't created — we placed the source asset id directly). Fall back to the
  // source assets for transcript lookup.
  let assets = await listAssets(projectId);
  if (assets.length === 0) assets = sourceAssets;
  const utts = timelineUtterances(project, assets.length ? assets : sourceAssets);
  if (utts.length === 0) return;

  // M1: brand caption style (brand colors + heading font) wins over the persona
  // template when a kit is attached.
  const style = brandKit
    ? brandCaptionStyle(brandKit)
    : resolveCaptionStyle(persona.captionTemplate || undefined);
  const chunkSize = 5;
  const ops: OpSpec[] = [];
  for (const u of utts) {
    const words = u.words.map((w) => ({
      text: w.text.trim(),
      start: w.start,
      end: w.end,
    }));
    for (let i = 0; i < words.length; i += chunkSize) {
      const chunk = words.slice(i, i + chunkSize);
      if (!chunk.length) continue;
      const start = Math.min(...chunk.map((w) => w.start));
      const end = Math.max(...chunk.map((w) => w.end));
      if (!(end > start)) continue;
      const item: Record<string, unknown> = {
        type: "caption",
        start,
        end,
        words: chunk,
      };
      if (style) item.style = style;
      if (u.speaker) item.speaker = u.speaker;
      ops.push({ op: "addItem", args: { item } });
    }
  }
  if (ops.length) await applyOps(projectId, ops, SRC);
}

/**
 * Meme pass: emphasisZooms capped by intensity, SFX at the LLM-suggested cues,
 * and a freezeScratch at the punchline for high-intensity personas.
 */
async function memePass(
  projectId: string,
  project: ProjectT,
  sourceAssets: AssetMeta[],
  persona: Persona,
  score: MomentScore,
  mainItemId: string,
  segDur: number,
): Promise<void> {
  const ops: OpSpec[] = [];
  let assets = await listAssets(projectId);
  if (assets.length === 0) assets = sourceAssets;

  // emphasisZooms — auto crash-zooms at the loudest words, capped by intensity.
  try {
    const plan = await planEmphasisZooms(project, assets, {
      itemId: mainItemId,
      memeIntensity: persona.memeIntensity,
    });
    ops.push(...(plan.ops as OpSpec[]));
  } catch {
    // No transcript/audio — skip zooms.
  }

  // SFX at the LLM-suggested cues, aligned to punch-word times (clip-local).
  const cues = score.sfxCues.length ? score.sfxCues : persona.sfxPalette;
  if (cues.length) {
    // Resolve punch-word times to clip time. The clip starts at 0 with the
    // segment's own captions already on the timeline; use the caption item times.
    const punchTimes = punchTimesFor(project, score, segDur);
    for (let i = 0; i < punchTimes.length && i < 3; i++) {
      const cue = cues[i % cues.length]!;
      try {
        const sfx = await prepareAddSfx(projectId, cue, punchTimes[i]!, 0.9);
        ops.push(sfx.op as OpSpec);
      } catch {
        // SFX not in library — skip.
      }
    }
  }

  if (ops.length) await applyOps(projectId, ops, SRC);

  // freezeScratch at the punchline for MAX intensity personas.
  if (persona.memeIntensity >= 3) {
    const cur = (await getProject(projectId))!.project;
    const punchTimes = punchTimesFor(cur, score, segDur);
    const at = punchTimes[punchTimes.length - 1] ?? Math.min(segDur * 0.7, segDur - 0.7);
    if (at > 0.5 && at < segDur - 0.5) {
      try {
        const fs = await freezeScratch(cur, { itemId: mainItemId, atSeconds: at }, { projectId });
        await applyOps(projectId, fs.ops as OpSpec[], SRC);
      } catch {
        // Freeze needs a video frame — skip on failure.
      }
    }
  }
}

/** Clip-local times of the punch words (from caption items or even spacing). */
function punchTimesFor(project: ProjectT, score: MomentScore, segDur: number): number[] {
  // Collect caption word times on the timeline (already clip-local).
  const capWords: Array<{ start: number; end: number }> = [];
  for (const t of project.tracks) {
    for (const i of t.items) {
      if (i.type === "caption") {
        const words = (i as { words?: Array<{ start: number; end: number }> }).words ?? [];
        for (const w of words) capWords.push({ start: w.start, end: w.end });
      }
    }
  }
  capWords.sort((a, b) => a.start - b.start);
  const out: number[] = [];
  for (const idx of score.punchWordIndexes) {
    const w = capWords[idx];
    if (w) out.push((w.start + w.end) / 2);
  }
  if (out.length === 0) {
    // Even spacing fallback.
    out.push(Math.min(0.6, segDur * 0.2), Math.min(segDur - 0.6, segDur * 0.6));
  }
  return out.filter((t) => t > 0 && t < segDur).sort((a, b) => a - b);
}

/**
 * Enqueue one export per aspect. 16:9 renders the clip canvas as-is; 9:16/1:1
 * that differ from the canvas pipe through the reframe → docOverride path
 * (never mutating the clip project), identical to the export matrix.
 */
async function enqueueClipExports(
  projectId: string,
  project: ProjectT,
  aspects: ExportAspect[],
): Promise<Array<{ aspect: string; jobId: string }>> {
  const out: Array<{ aspect: string; jobId: string }> = [];
  for (const aspect of aspects) {
    const dims = dimsForAspect(aspect, { width: project.width, height: project.height });
    const sameAsCanvas =
      dims.width === project.width && dims.height === project.height;
    let jobId: string;
    if (sameAsCanvas) {
      jobId = await enqueueExport(projectId, {
        width: dims.width,
        height: dims.height,
        fps: project.fps,
      });
    } else {
      const reframed = await computeReframedDoc(projectId, {
        targetWidth: dims.width,
        targetHeight: dims.height,
        forceFallback: process.env.LYRA_REFRAME_FALLBACK === "1",
      }).catch(() => null);
      jobId = await enqueueExport(projectId, {
        width: dims.width,
        height: dims.height,
        fps: project.fps,
        docOverride: reframed?.doc,
      });
    }
    out.push({ aspect, jobId });
  }
  return out;
}
