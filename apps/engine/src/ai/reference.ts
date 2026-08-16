import type { CaptionStyle } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import { rhythmFromCuts, paceLabel } from "./rhythm.js";

/**
 * Reference-video style report (Wave 3b parity feature). Turns an asset's
 * analysis (scene cuts, tags, transcript) into a short text report agents use
 * for style guidance — shot rhythm (avg shot length + pace), a tag summary, and
 * a transcript gist. Inspiration only; never timeline content.
 */

export interface ReferenceReport {
  assetId: string;
  filename: string;
  duration?: number;
  /** Undefined when scene analysis has not produced data for this asset. */
  shotCount?: number;
  avgShotLength?: number;
  pace: "very fast" | "fast" | "moderate" | "slow" | "unknown";
  tags: string[];
  transcriptGist?: string;
  report: string;
}

export function buildReferenceReport(asset: AssetMeta): ReferenceReport {
  const dur = asset.duration;

  /*
   * `sceneCuts` missing means scene analysis never ran (or failed) — NOT that
   * the video is one continuous take. Defaulting it to [] conflated the two
   * and reported "1 shot … slow pace" for every unanalyzed reference, which is
   * fabricated data: confidently wrong style guidance derived purely from an
   * absence. An empty array with analysis actually having run is a real
   * finding (a genuine single-take clip), so only `undefined` is unknown.
   */
  const cuts = Array.isArray(asset.sceneCuts) ? asset.sceneCuts : undefined;
  // Shots = cuts + 1 (a cut splits one shot into two).
  const shotCount = cuts ? cuts.length + 1 : undefined;
  let avgShotLength: number | undefined;
  if (shotCount != null && dur && dur > 0) {
    avgShotLength = round(dur / shotCount);
  }

  let pace: ReferenceReport["pace"] = "unknown";
  if (avgShotLength != null) {
    if (avgShotLength < 1.5) pace = "very fast";
    else if (avgShotLength < 3) pace = "fast";
    else if (avgShotLength < 6) pace = "moderate";
    else pace = "slow";
  }

  const tags = asset.tags ?? [];
  const text = (asset.transcript as { text?: string } | undefined)?.text;
  const transcriptGist =
    text && text.length > 0
      ? text.length > 280
        ? text.slice(0, 279) + "…"
        : text
      : undefined;

  const lines: string[] = [];
  lines.push(`# Reference: ${asset.filename}`);
  if (dur != null) lines.push(`Duration: ${round(dur)}s`);
  if (shotCount == null) {
    // `analysis.scenes` distinguishes never-ran from actually-failed, which
    // tells you whether to wait or to go re-run it.
    const state = asset.analysis?.scenes;
    const why =
      state === "failed"
        ? "scene detection failed"
        : state === "pending"
          ? "scene detection still running"
          : "scene analysis has not run";
    lines.push(
      `Shot rhythm: unknown (${why} for this asset — do NOT infer pacing)`,
    );
  } else {
    // The median + quartiles, not just the mean: a montage bookended by two
    // long talking-head shots averages to a "moderate" that describes neither
    // half, and pacing guidance derived from that average is actively wrong.
    const r = rhythmFromCuts(asset.sceneCuts, dur);
    if (r) {
      lines.push(
        `Shot rhythm: ${r.shotCount} shots — median ${r.medianShotLength}s ` +
          `(typical range ${r.p25}–${r.p75}s), ${r.cutsPerMinute} cuts/min — ${paceLabel(r.medianShotLength)} pace`,
      );
      if (asset.motion != null) {
        const feel =
          asset.motion < 0.02
            ? "locked-off / static camera"
            : asset.motion < 0.06
              ? "gentle movement"
              : "energetic — handheld or fast motion";
        lines.push(`Motion: ${asset.motion} mean frame change — ${feel}`);
      }
    } else {
      lines.push(
        `Shot rhythm: ${shotCount} shot(s)` +
          (avgShotLength != null
            ? `, avg ${avgShotLength}s each — ${pace} pace`
            : ""),
      );
    }
  }
  if (tags.length) {
    lines.push(`Visual style / subjects: ${tags.join(", ")}`);
  } else {
    lines.push("Visual style / subjects: (no tags — analysis pending or failed)");
  }
  if (transcriptGist) {
    lines.push(`Spoken content (gist): "${transcriptGist}"`);
  }
  // The palette is not advisory — captions actually adopt these colours (see
  // referenceCaptionStyle + the precedence chain in ai/caption-ops.ts), so the
  // report says so plainly rather than leaving the user to wonder.
  if (asset.textLayout) {
    const t = asset.textLayout;
    lines.push(
      `Caption geometry (measured from this video's own burned-in captions): ` +
        `${t.zone}, ${t.align}-aligned, ${(t.heightFraction * 100).toFixed(1)}% of frame height, ` +
        `${t.movement} — text present in ${t.framesWithText}/${t.framesAnalyzed} sampled frames (confidence ${t.confidence}). ` +
        `Size and alignment are APPLIED to new captions.`,
    );
  }
  if (asset.palette) {
    const p = asset.palette;
    lines.push(
      `Palette: ${p.colors.join(", ")}`,
      `Caption colours APPLIED from this reference — text ${p.text}, highlight ${p.accent}, outline ${p.background} (a brand kit, if attached, overrides this).`,
    );
  } else {
    const state = asset.analysis?.palette;
    lines.push(
      `Palette: unknown (${state === "failed" ? "extraction failed" : state === "pending" ? "still running" : "colour analysis has not run"}) — captions fall back to the default style`,
    );
  }
  lines.push(
    "",
    "Use the pacing/framing/tone notes as STYLE GUIDANCE — this is not footage to place on the timeline.",
  );

  return {
    assetId: asset.id,
    filename: asset.filename,
    duration: dur,
    shotCount,
    avgShotLength,
    pace,
    tags,
    transcriptGist,
    report: lines.join("\n"),
  };
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/* --------------------------- reference → style ---------------------------- */

/**
 * Derive a CaptionStyle from a reference asset's sampled palette, so marking a
 * video as "reference" actually changes how the edit looks instead of only
 * producing prose for an agent to read.
 *
 * Mirrors `brandCaptionStyle`'s role mapping (text fill, accent highlight,
 * background stroke) so reference-styled and brand-styled captions are the same
 * shape and the same renderer path handles both.
 *
 * Returns null when the asset has no palette — callers then fall through to the
 * next style source rather than emitting a half-derived look.
 */
export function referenceCaptionStyle(
  asset: AssetMeta,
  /** Project canvas height, so a measured height fraction becomes real px. */
  canvasHeight?: number,
): CaptionStyle | null {
  const palette = asset.palette;
  if (!palette) return null;
  // Geometry measured from the reference's own burned-in captions, when the
  // detector found any. Size is the headline win: a caption matched only on
  // colour still looks nothing like the reference if it is twice the size.
  const layout = asset.textLayout;
  const measuredSize =
    layout && canvasHeight
      ? clamp(Math.round(layout.heightFraction * canvasHeight), 24, 200)
      : undefined;
  return {
    // Colour and geometry are derived; the typeface is NOT. Identifying a font
    // from compressed frames is not something we can do honestly — and it does
    // not need to be, since the brand pass supplies the typeface.
    fontFamily: "Inter",
    fontSize: measuredSize ?? 72,
    fill: palette.text,
    activeFill: palette.accent,
    stroke: { color: palette.background, width: 4 },
    align: (layout?.align as CaptionStyle["align"]) ?? "center",
    maxWords: layout?.suggestedMaxWords ?? 3,
    uppercase: true,
  };
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/**
 * Derive the caption transform that puts a caption where the reference's own
 * burned-in captions actually sit, from the same measured `textLayout` box
 * `referenceCaptionStyle` already uses for size/alignment.
 *
 * Caption items render as a full-canvas box that is flex-centered
 * (render-item.tsx: justifyContent/alignItems center, transformOrigin center
 * center) — `transform.{x,y}` is a translate OFFSET applied on top of that
 * center, not an absolute position. So the offset is (box vertical
 * center-fraction − 0.5) × canvasHeight: 0 reproduces dead-center (the
 * pre-existing default), and a lower-third box yields a positive y that
 * pushes the caption down off the subject's face.
 *
 * Returns null when there is no measured layout or no canvas height to scale
 * against — callers then fall back to their existing default (0,0) rather
 * than emitting a half-derived offset.
 */
export function referenceCaptionTransform(
  asset: AssetMeta,
  canvasHeight?: number,
): { x: number; y: number } | null {
  const layout = asset.textLayout;
  if (!layout || !canvasHeight) return null;
  const centerFraction = layout.box.y + layout.box.h / 2;
  let y = Math.round((centerFraction - 0.5) * canvasHeight);
  // Guard against a measurement that contradicts the coarse zone the
  // detector already committed to: a "lower-third" reading whose computed
  // center sits at or above mid-frame is a broken measurement, not a real
  // position — floor it to a modest lower-third offset instead of silently
  // re-centering the caption over the subject's face.
  if (layout.zone === "lower-third" && y <= 0) {
    y = Math.round(canvasHeight * 0.15);
  }
  return { x: 0, y };
}
