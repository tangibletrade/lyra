import type { AssetMeta } from "../db/repo.js";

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
    lines.push(
      `Shot rhythm: ${shotCount} shot(s)` +
        (avgShotLength != null
          ? `, avg ${avgShotLength}s each — ${pace} pace`
          : ""),
    );
  }
  if (tags.length) {
    lines.push(`Visual style / subjects: ${tags.join(", ")}`);
  } else {
    lines.push("Visual style / subjects: (no tags — analysis pending or failed)");
  }
  if (transcriptGist) {
    lines.push(`Spoken content (gist): "${transcriptGist}"`);
  }
  lines.push(
    "",
    "Use this as STYLE GUIDANCE (pacing, framing, tone) — not as footage to place on the timeline.",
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
