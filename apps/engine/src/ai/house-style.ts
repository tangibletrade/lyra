import { getPersona } from "../personas/store.js";

/**
 * House style — Wave 17 personas feeding the vlog builder's defaults.
 *
 * A persona already carries the creator's editorial voice (tone, target
 * platforms/lengths, meme intensity). Before this module, "make me a vlog"
 * always used MY defaults (30s, no style notes, full-strength SFX) even on a
 * project with a persona attached. `resolveHouseStyle` reads the project's
 * active persona (if any) and turns it into the concrete numbers/text the
 * draft builder already knows how to consume — length, judge style notes,
 * and a sound-design level — so a persona project defaults to ITS creator's
 * voice, not a generic one. Callers that pass an explicit value (e.g.
 * targetSeconds on the request) always win; this only fills in the gaps.
 */

export interface HouseStyle {
  personaId?: string;
  personaName?: string;
  /** From the platform whose aspect matches the canvas; undefined when none matches. */
  targetSeconds?: number;
  /** persona.tonePrompt (+ description, + learned editNotes, if non-empty), trimmed, ≤ 1000 chars. */
  styleNotes?: string;
  /** 0..3 → sound-design level: 0→0.5, 1→0.7, 2→0.85, 3→1. undefined when no persona. */
  soundLevel?: number;
}

const MAX_STYLE_NOTES_LEN = 1000;

/** memeIntensity (0..3) → sound-design level multiplier. */
const SOUND_LEVEL_BY_INTENSITY: Record<number, number> = {
  0: 0.5,
  1: 0.7,
  2: 0.85,
  3: 1,
};

/**
 * Classify a canvas size into the same aspect labels personas store their
 * platforms under. Square-ish canvases (within 5% of 1:1) count as square
 * rather than falling to whichever side is a pixel taller — social square
 * exports are rarely EXACTLY equal dimensions.
 */
export function canvasAspect(width: number, height: number): "16:9" | "9:16" | "1:1" {
  const max = Math.max(width, height, 1);
  if (Math.abs(width - height) / max < 0.05) return "1:1";
  return width > height ? "16:9" : "9:16";
}

/**
 * Resolve a project's house style from its active persona. Returns `{}` (no
 * defaults) when the project has no personaId, or the persona was deleted —
 * this must never throw, since it sits in front of every vlog build.
 */
export async function resolveHouseStyle(project: {
  personaId?: string;
  width: number;
  height: number;
}): Promise<HouseStyle> {
  if (!project.personaId) return {};
  const persona = await getPersona(project.personaId);
  if (!persona) return {};

  const aspect = canvasAspect(project.width, project.height);
  const platform = persona.platforms.find((p) => p.aspect === aspect);

  const noteParts = [persona.tonePrompt.trim()];
  if (persona.description.trim()) noteParts.push(persona.description.trim());
  if (persona.editNotes.trim()) noteParts.push(persona.editNotes.trim());
  const styleNotes = noteParts.filter(Boolean).join(" ").trim().slice(0, MAX_STYLE_NOTES_LEN) || undefined;

  return {
    personaId: persona.id,
    personaName: persona.name,
    targetSeconds: platform?.durationTargetSec,
    styleNotes,
    soundLevel: SOUND_LEVEL_BY_INTENSITY[persona.memeIntensity] ?? 1,
  };
}
