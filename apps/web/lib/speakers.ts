/**
 * Wave 14D — shared speaker helpers for diarization UI.
 *
 * A small palette of MUTED, DISTINCT hues (per DESIGN-SPEC's neutrals-first
 * philosophy) used to color-code diarized speakers across the transcript panel
 * and inspector. Deliberately NOT the phosphor `--accent` (interactive/brand)
 * nor `--ai` violet (reserved for Claude) — these are quiet informational tints
 * with a faint green-cool bias to sit inside the darkroom identity.
 *
 * Colors are assigned deterministically by the speaker's index (parsed from the
 * SPEAKER_N label) so the same speaker keeps the same hue everywhere.
 */

export interface SpeakerColor {
  /** Foreground text tint. */
  fg: string;
  /** Faint background wash (for chips / word highlights). */
  bg: string;
  /** Border/edge tint. */
  border: string;
}

/**
 * Eight muted hues. Chosen to be legible on the warm-black grounds (bg-0..3)
 * and clearly separable from each other and from accent/ai. Ordered so the two
 * most common cases (2 speakers) get the most distinct pair first.
 */
const PALETTE: Array<{ h: number; s: number }> = [
  { h: 200, s: 34 }, // slate blue
  { h: 28, s: 42 }, // amber-tan
  { h: 150, s: 26 }, // muted teal-green (distinct from phosphor accent)
  { h: 320, s: 30 }, // dusty magenta
  { h: 96, s: 28 }, // olive
  { h: 250, s: 22 }, // muted indigo (kept low-sat to avoid --ai violet)
  { h: 12, s: 40 }, // terracotta
  { h: 180, s: 24 }, // steel cyan
];

/** Parse the 1-based number out of a SPEAKER_N label (fallback: hash). */
function speakerIndex(label: string): number {
  const m = /_(\d+)$/.exec(label);
  if (m) return Math.max(0, Number(m[1]) - 1);
  // Fallback: stable hash of the string.
  let h = 0;
  for (let i = 0; i < label.length; i++) h = (h * 31 + label.charCodeAt(i)) | 0;
  return Math.abs(h);
}

/** Deterministic muted color set for a speaker label. */
export function speakerColor(label: string): SpeakerColor {
  const { h, s } = PALETTE[speakerIndex(label) % PALETTE.length]!;
  return {
    fg: `hsl(${h} ${s}% 68%)`,
    bg: `hsl(${h} ${s}% 68% / 0.14)`,
    border: `hsl(${h} ${s}% 68% / 0.4)`,
  };
}

/** Display name for a speaker: the user override, else "Speaker N". */
export function speakerDisplayName(
  label: string,
  names?: Record<string, string>,
): string {
  const override = names?.[label];
  if (override && override.trim().length > 0) return override;
  const m = /_(\d+)$/.exec(label);
  return m ? `Speaker ${m[1]}` : label;
}

/** Collect the distinct speaker labels present on a transcript, in first-seen order. */
export function transcriptSpeakers(transcript: unknown): string[] {
  const t = transcript as
    | { utterances?: Array<{ speaker?: string }>; words?: Array<{ speaker?: string }> }
    | undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (s?: string) => {
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  };
  for (const u of t?.utterances ?? []) add(u.speaker);
  // Fall back to word-level labels if utterances lack them.
  if (out.length === 0) for (const w of t?.words ?? []) add(w.speaker);
  return out.sort((a, b) => {
    const ai = speakerIndex(a);
    const bi = speakerIndex(b);
    return ai - bi;
  });
}
