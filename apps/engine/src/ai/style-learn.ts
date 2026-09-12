import type { Project, Track } from "@lyra/timeline";
import { CAPTION_TEMPLATES, type CaptionStyle } from "@lyra/timeline";
import type { AssetMeta } from "../db/repo.js";
import type { PersonaPatch } from "../personas/store.js";
import { canvasAspect } from "./house-style.js";
import { SFX_TRACK_ID } from "./sound-design.js";

/**
 * "Learn my house style from the vlogs I already finished."
 *
 * A pure measurer over already-built projects: no I/O, no DB, no network — it
 * takes the project docs + their asset metadata (already loaded by the
 * caller — see personas/learn.ts) and proposes persona defaults from what the
 * creator actually shipped. Never throws on odd/partial docs: every lookup is
 * defensive (missing tracks, items without a style, samples with no assets),
 * because a stray malformed project must not sink the whole learn pass.
 */

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export interface LearnSample {
  project: Project;
  assets: Array<Pick<AssetMeta, "id" | "filename" | "kind">>;
}

export interface LearnedStyle {
  sampleSize: number;
  /** Nearest built-in template by style distance, or undefined if none is close. */
  captionTemplate?: string;
  /** The modal inline style, only set when no template is within tolerance. */
  captionStyle?: Partial<CaptionStyle>;
  /** Per canvasAspect, median video-track length rounded to 5s. */
  platforms: Array<{ aspect: string; durationTargetSec: number; samples: number }>;
  /** 0..3 from SFX density (sfx items per minute of picture). */
  memeIntensity?: number;
  /** Sound names used in >=2 samples (or all, if sampleSize<2); most frequent first, max 8. */
  sfxPalette: string[];
  /** Mean fraction of picture time covered by overlay-track video items. */
  brollShare?: number;
  /** Median volume of audio items on non-sfx (music bed) tracks. */
  musicVolume?: number;
  /** Median length of main-track video items. */
  medianBeatSeconds?: number;
  /** One sentence per learned field, for display next to the "Learn" button. */
  evidence: string[];
}

/* -------------------------------------------------------------------------- */
/* Small pure helpers                                                         */
/* -------------------------------------------------------------------------- */

function median(nums: number[]): number | undefined {
  if (!nums.length) return undefined;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function roundToStep(n: number, step: number): number {
  return Math.max(step, Math.round(n / step) * step);
}

/** The item that occurs most often, keyed by `keyFn`; ties keep first-seen. */
function modeBy<T>(items: T[], keyFn: (t: T) => string): T | undefined {
  const counts = new Map<string, { item: T; count: number }>();
  for (const it of items) {
    const k = keyFn(it);
    const cur = counts.get(k);
    if (cur) cur.count++;
    else counts.set(k, { item: it, count: 1 });
  }
  let best: { item: T; count: number } | undefined;
  for (const v of counts.values()) {
    if (!best || v.count > best.count) best = v;
  }
  return best?.item;
}

/** Total on-screen time of "picture" (video/image) items on a track. */
function pictureLen(track: Track): number {
  let maxEnd = 0;
  for (const item of track.items) {
    if (item.type === "video" || item.type === "image") {
      maxEnd = Math.max(maxEnd, item.end);
    }
  }
  return maxEnd;
}

/** The lowest-index "video" track that actually carries picture. */
function mainTrackOf(project: Project): Track | undefined {
  return [...project.tracks]
    .filter((t) => t.kind === "video" && pictureLen(t) > 0)
    .sort((a, b) => a.index - b.index)[0];
}

/**
 * Distance between two caption styles: count of differing keys among the
 * fields that matter for "does this look like template X" — font, colors,
 * uppercasing, alignment, stroke color and background presence/color.
 */
const STYLE_DISTANCE_KEYS = [
  "fontFamily",
  "fill",
  "activeFill",
  "uppercase",
  "align",
] as const;

function styleDistance(a: CaptionStyle, b: CaptionStyle): number {
  let d = 0;
  for (const key of STYLE_DISTANCE_KEYS) {
    if (a[key] !== b[key]) d++;
  }
  if ((a.stroke?.color ?? null) !== (b.stroke?.color ?? null)) d++;
  if ((a.background ?? null) !== (b.background ?? null)) d++;
  return d;
}

const TEMPLATE_MATCH_TOLERANCE = 2;

/* -------------------------------------------------------------------------- */
/* learnStyle                                                                 */
/* -------------------------------------------------------------------------- */

interface UsableSample {
  sample: LearnSample;
  main: Track;
  /** Runtime of the main track's picture, in seconds. */
  len: number;
  aspect: string;
}

export function learnStyle(samples: LearnSample[]): LearnedStyle {
  const result: LearnedStyle = {
    sampleSize: 0,
    platforms: [],
    sfxPalette: [],
    evidence: [],
  };

  const usable: UsableSample[] = [];
  for (const sample of samples) {
    try {
      const main = mainTrackOf(sample.project);
      if (!main) continue;
      const len = pictureLen(main);
      if (len <= 0) continue;
      const aspect = canvasAspect(sample.project.width, sample.project.height);
      usable.push({ sample, main, len, aspect });
    } catch {
      // Malformed sample — skip it, never let one bad doc sink the batch.
    }
  }

  result.sampleSize = usable.length;
  if (!usable.length) return result;

  /* ------------------------------- platforms -------------------------------- */
  const lensByAspect = new Map<string, number[]>();
  for (const u of usable) {
    const arr = lensByAspect.get(u.aspect) ?? [];
    arr.push(u.len);
    lensByAspect.set(u.aspect, arr);
  }
  const platformLines: string[] = [];
  for (const [aspect, lens] of lensByAspect) {
    const med = median(lens);
    if (med == null) continue;
    const target = roundToStep(med, 5);
    result.platforms.push({ aspect, durationTargetSec: target, samples: lens.length });
    platformLines.push(`${aspect} → ${target}s (${lens.length} vlog${lens.length === 1 ? "" : "s"})`);
  }
  if (platformLines.length) {
    result.evidence.push(`Length: ${platformLines.join(", ")}.`);
  }

  /* -------------------------------- captions -------------------------------- */
  try {
    const perProjectModal: CaptionStyle[] = [];
    const templateVotes = new Map<string, number>();
    for (const u of usable) {
      const styles: CaptionStyle[] = [];
      for (const track of u.sample.project.tracks) {
        for (const item of track.items) {
          if (item.type === "caption") styles.push(item.style);
        }
      }
      if (!styles.length) continue;
      const modal = modeBy(styles, (s) => JSON.stringify(s));
      if (!modal) continue;
      perProjectModal.push(modal);

      let best: { name: string; dist: number } | null = null;
      for (const tmpl of CAPTION_TEMPLATES) {
        const dist = styleDistance(modal, tmpl.style);
        if (dist <= TEMPLATE_MATCH_TOLERANCE && (!best || dist < best.dist)) {
          best = { name: tmpl.name, dist };
        }
      }
      if (best) templateVotes.set(best.name, (templateVotes.get(best.name) ?? 0) + 1);
    }

    if (templateVotes.size) {
      let winner = "";
      let winnerCount = 0;
      for (const [name, count] of templateVotes) {
        if (count > winnerCount) {
          winner = name;
          winnerCount = count;
        }
      }
      result.captionTemplate = winner;
      result.evidence.push(
        `Captions: ${winner} in ${winnerCount} of ${perProjectModal.length} vlogs.`,
      );
    } else if (perProjectModal.length) {
      const modal = modeBy(perProjectModal, (s) => JSON.stringify(s));
      if (modal) {
        result.captionStyle = modal;
        result.evidence.push(
          `Captions: a custom style (no built-in template matched) across ${perProjectModal.length} vlog${perProjectModal.length === 1 ? "" : "s"}.`,
        );
      }
    }
  } catch {
    // Caption analysis is best-effort.
  }

  /* ------------------------------ SFX / meme -------------------------------- */
  try {
    const densities: number[] = [];
    const sfxSampleCounts = new Map<string, number>(); // sound name -> # samples using it

    for (const u of usable) {
      const sfxTrack = u.sample.project.tracks.find((t) => t.id === SFX_TRACK_ID);
      if (!sfxTrack) continue;
      const audioItems = sfxTrack.items.filter((it) => it.type === "audio");
      if (!audioItems.length) continue;

      const minutes = u.len / 60;
      if (minutes > 0) densities.push(audioItems.length / minutes);

      const assetNames = new Map(u.sample.assets.map((a) => [a.id, a.filename]));
      const namesThisSample = new Set<string>();
      for (const it of audioItems) {
        const name = assetNames.get(it.assetId);
        if (name) namesThisSample.add(name);
      }
      for (const name of namesThisSample) {
        sfxSampleCounts.set(name, (sfxSampleCounts.get(name) ?? 0) + 1);
      }
    }

    const medDensity = median(densities);
    if (medDensity != null) {
      const level = medDensity === 0 ? 0 : medDensity < 4 ? 1 : medDensity < 10 ? 2 : 3;
      result.memeIntensity = level;
      result.evidence.push(
        `Sound design: ~${Math.round(medDensity)} SFX/min → meme intensity ${level}/3.`,
      );
    }

    const minSamplesForInclusion = usable.length < 2 ? 1 : 2;
    const palette = [...sfxSampleCounts.entries()]
      .filter(([, count]) => count >= minSamplesForInclusion)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([name]) => name);
    result.sfxPalette = palette;
    if (palette.length) {
      result.evidence.push(`SFX palette: ${palette.join(", ")}.`);
    }
  } catch {
    // Sound-design analysis is best-effort.
  }

  /* --------------------------------- b-roll ---------------------------------- */
  try {
    const shares: number[] = [];
    for (const u of usable) {
      let overlayLen = 0;
      for (const track of u.sample.project.tracks) {
        if (track.kind !== "overlay") continue;
        for (const item of track.items) {
          if (item.type === "video") overlayLen += Math.max(0, item.end - item.start);
        }
      }
      if (overlayLen > 0) shares.push(overlayLen / u.len);
    }
    if (shares.length) {
      const mean = shares.reduce((a, b) => a + b, 0) / shares.length;
      result.brollShare = mean;
      result.evidence.push(
        `B-roll: overlay video covers ~${Math.round(mean * 100)}% of picture time on average.`,
      );
    }
  } catch {
    // B-roll analysis is best-effort.
  }

  /* --------------------------------- music ------------------------------------ */
  try {
    const bedVolumes: number[] = [];
    for (const u of usable) {
      for (const track of u.sample.project.tracks) {
        if (track.kind !== "audio" || track.id === SFX_TRACK_ID) continue;
        for (const item of track.items) {
          if (item.type === "audio") bedVolumes.push(item.volume);
        }
      }
    }
    const medVolume = median(bedVolumes);
    if (medVolume != null) {
      result.musicVolume = medVolume;
      result.evidence.push(`Music bed volume: ~${medVolume.toFixed(2)} typical.`);
    }
  } catch {
    // Music analysis is best-effort.
  }

  /* --------------------------------- pacing ------------------------------------ */
  try {
    const beatLens: number[] = [];
    for (const u of usable) {
      for (const item of u.main.items) {
        if (item.type === "video") beatLens.push(Math.max(0, item.end - item.start));
      }
    }
    const medBeat = median(beatLens);
    if (medBeat != null) {
      result.medianBeatSeconds = medBeat;
      result.evidence.push(`Pacing: typical clip length ~${medBeat.toFixed(1)}s.`);
    }
  } catch {
    // Pacing analysis is best-effort.
  }

  return result;
}

/* -------------------------------------------------------------------------- */
/* toPersonaPatch                                                             */
/* -------------------------------------------------------------------------- */

/** Generic platform label per aspect — persona platforms need a tag, learning has no brand name. */
const PLATFORM_LABEL_BY_ASPECT: Record<string, string> = {
  "9:16": "shorts",
  "16:9": "youtube",
  "1:1": "square",
};

/**
 * Only fields that were actually learned (have evidence) make it into the
 * patch, and only the ones a `Persona` can represent — `brollShare`,
 * `musicVolume` and `medianBeatSeconds` are informational (surfaced via
 * `evidence`) since Persona has no field for them yet.
 */
export function toPersonaPatch(learned: LearnedStyle): PersonaPatch {
  const patch: PersonaPatch = {};
  if (learned.captionTemplate) {
    patch.captionTemplate = learned.captionTemplate;
  }
  if (learned.platforms.length) {
    patch.platforms = learned.platforms.map((p) => ({
      platform: PLATFORM_LABEL_BY_ASPECT[p.aspect] ?? p.aspect,
      aspect: p.aspect,
      durationTargetSec: p.durationTargetSec,
    }));
  }
  if (learned.memeIntensity !== undefined) {
    patch.memeIntensity = learned.memeIntensity;
  }
  if (learned.sfxPalette.length) {
    patch.sfxPalette = learned.sfxPalette;
  }
  return patch;
}
