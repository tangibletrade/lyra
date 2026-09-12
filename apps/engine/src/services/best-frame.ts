import type { Project } from "@lyra/timeline";
import { getProject, listAssets, type AssetMeta } from "../db/repo.js";
import { cosine } from "../ai/pipelines.js";
import { embedVisionText, visionFramesUsable } from "../ai/vision.js";
import { asTranscript, hookScore } from "../ai/reference-draft.js";

/**
 * Pick the frame a thumbnail should be built from.
 *
 * The studio could compose a thumbnail from any frame, but every entry point
 * grabbed t=0 (a black frame, a hand over the lens, the half-second before the
 * subject looks up) unless someone scrubbed to a better one by hand. This
 * chooses one the way a human does — a face, looking at the camera, sharp,
 * mid-sentence on the hook — using data analysis already produced: the
 * sampled CLIP/SigLIP frame embeddings on each clip, scored against a
 * text description of a good thumbnail and against a description of a bad
 * one, plus a nudge toward the moment the strongest line is being said.
 *
 * Candidates come from the clips ON THE TIMELINE (a finished cut's hero
 * frame should be in the cut), or from one asset when asked. Falls back to a
 * plausible timestamp (a quarter in, off the very first frame) when no
 * embeddings are usable or the vision model cannot load, and says so.
 */

export interface BestFrame {
  assetId: string;
  filename: string;
  /** Asset-time seconds to extract at. */
  tSeconds: number;
  /** 0–1, higher is better; 0 when chosen by fallback. */
  score: number;
  /** Why this one — for the toast and for debugging a bad pick. */
  reason: string;
  /** How many frames were actually scored (0 = fallback). */
  candidates: number;
}

const POSITIVE =
  "a close-up of a person looking at the camera with an expressive face, sharp, well lit, eye contact, mid-sentence";
const NEGATIVE =
  "a blurry dark frame, motion blur, the back of a head, closed eyes, an empty room, a black screen";

/** Weight of the "is this the hook being said" nudge. */
const W_HOOK = 0.25;
/** Frames this close to the clip's very start are almost never the shot. */
const HEAD_EXCLUDE = 0.4;

interface Candidate {
  asset: AssetMeta;
  t: number;
  embedding: number[];
}

function placedAssetIds(project: Project): Array<{ assetId: string; trimStart: number; trimEnd: number }> {
  const out: Array<{ assetId: string; trimStart: number; trimEnd: number }> = [];
  for (const track of project.tracks) {
    for (const item of track.items) {
      if (item.type !== "video") continue;
      const v = item as { assetId: string; trimStart?: number; trimEnd?: number };
      out.push({ assetId: v.assetId, trimStart: v.trimStart ?? 0, trimEnd: v.trimEnd ?? Infinity });
    }
  }
  return out;
}

export async function pickBestFrame(
  projectId: string,
  opts: { assetId?: string } = {},
): Promise<BestFrame> {
  const row = await getProject(projectId);
  if (!row) throw new Error(`NOT_FOUND: Project not found: ${projectId}`);
  const assets = await listAssets(projectId);
  const byId = new Map(assets.map((a) => [a.id, a]));

  // Which clips, and which spans of them, are in play.
  let spans: Array<{ asset: AssetMeta; start: number; end: number }> = [];
  if (opts.assetId) {
    const a = byId.get(opts.assetId);
    if (!a) throw new Error(`ASSET_NOT_FOUND: ${opts.assetId}`);
    spans = [{ asset: a, start: 0, end: a.duration ?? Infinity }];
  } else {
    for (const p of placedAssetIds(row.project)) {
      const a = byId.get(p.assetId);
      if (a && a.kind === "video") spans.push({ asset: a, start: p.trimStart, end: p.trimEnd });
    }
    if (spans.length === 0) {
      // Nothing placed yet: consider all the footage.
      for (const a of assets) {
        if (a.kind === "video" && !a.isReference && (a.duration ?? 0) > 0) {
          spans.push({ asset: a, start: 0, end: a.duration! });
        }
      }
    }
  }
  if (spans.length === 0) throw new Error("NO_FOOTAGE: No video on the project to pick a frame from.");

  const candidates: Candidate[] = [];
  for (const s of spans) {
    if (!visionFramesUsable(s.asset)) continue;
    for (const f of s.asset.clipFrames ?? []) {
      if (f.t < s.start || f.t > s.end) continue;
      if (f.t < HEAD_EXCLUDE) continue;
      candidates.push({ asset: s.asset, t: f.t, embedding: f.embedding });
    }
  }

  const fallback = (): BestFrame => {
    // Longest span, a quarter of the way in — the same heuristic the ingest
    // thumbnail uses, which at least avoids the first frame.
    const longest = [...spans].sort(
      (a, b) => Math.min(b.end, b.asset.duration ?? b.end) - b.start - (Math.min(a.end, a.asset.duration ?? a.end) - a.start),
    )[0]!;
    const end = Math.min(longest.end, longest.asset.duration ?? longest.end);
    const t = longest.start + (end - longest.start) * 0.25;
    return {
      assetId: longest.asset.id,
      filename: longest.asset.filename,
      tSeconds: Math.round(t * 100) / 100,
      score: 0,
      reason: "no frame embeddings to score yet — took a frame a quarter into the longest clip",
      candidates: 0,
    };
  };
  if (candidates.length === 0) return fallback();

  let pos: number[];
  let neg: number[];
  try {
    [pos, neg] = await Promise.all([embedVisionText(POSITIVE), embedVisionText(NEGATIVE)]);
  } catch {
    return fallback();
  }
  if (pos.length === 0 || neg.length === 0) return fallback();

  let best: { c: Candidate; score: number; visual: number; hook: number } | null = null;
  for (const c of candidates) {
    // Contrastive: how much more "good thumbnail" than "bad frame" this is.
    const visual = cosine(c.embedding, pos) - cosine(c.embedding, neg);
    // Is the strongest line being said around this frame?
    const t = asTranscript(c.asset.transcript);
    const hook = t ? hookScore(t, Math.max(0, c.t - 1.5), c.t + 1.5) : 0;
    const score = visual + W_HOOK * hook;
    if (!best || score > best.score) best = { c, score, visual, hook };
  }
  const b = best!;
  // Map the contrastive margin (typically -0.1..0.15) onto 0–1 for display.
  const norm = Math.max(0, Math.min(1, (b.visual + 0.05) / 0.2 + W_HOOK * b.hook));
  return {
    assetId: b.c.asset.id,
    filename: b.c.asset.filename,
    tSeconds: Math.round(b.c.t * 100) / 100,
    score: Math.round(norm * 100) / 100,
    reason:
      `scored ${candidates.length} sampled frame(s) for an expressive, sharp, camera-facing subject` +
      (b.hook > 0 ? " on the hook line" : ""),
    candidates: candidates.length,
  };
}
