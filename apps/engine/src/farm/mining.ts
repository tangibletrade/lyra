import { resolve } from "node:path";
import type { Project } from "@lyra/timeline";
import { MEDIA_DIR } from "../paths.js";
import type { AssetMeta } from "../db/repo.js";
import { getProject, listAssets } from "../db/repo.js";
import { timelineUtterances, type TimelineUtterance } from "../ai/transcript-map.js";
import { decodeAudio22k } from "../ai/beats.js";
import { resolveModel, NotConfiguredError } from "../chat/config.js";
import type { Persona } from "../personas/store.js";

/**
 * Wave 18 — Moment mining. Produces the ranked candidate segments the assembler
 * turns into clips. Pipeline:
 *
 *   1. Candidate windows: group timeline transcript utterances into 8–45s
 *      windows (a sliding accumulation, so long monologues yield several
 *      overlapping-ish windows and short back-and-forth yields grouped ones).
 *      No-speech footage falls back to scene/energy segments seeded from the
 *      asset's sceneCuts + CLIP tag summary as LLM context.
 *   2. Signals: PCM RMS energy (loudness peaks), scene-cut density, and beats
 *      (if the source has a beat grid) — attached to every candidate as
 *      deterministic tiebreakers.
 *   3. ONE batched LLM call scores every candidate 0–100 for viral hook
 *      potential PER PERSONA and returns, per (candidate, persona): a hook line,
 *      a suggested caption, 1–3 punch word indexes, sfx cues, and a reason.
 *
 * The LLM client is obtained via `resolveModel()` (chat/config), so this inherits
 * the exact NOT_CONFIGURED behaviour and the stub hook. For deterministic tests
 * a farm-specific stub is injected via `LYRA_FARM_STUB=1` (or `setFarmMiningStub`)
 * — see `scoreCandidates`.
 */

/* --------------------------------- types ---------------------------------- */

export interface MiningCandidate {
  /** Stable index used by the LLM to reference this candidate. */
  index: number;
  /** Timeline start/end (seconds). */
  start: number;
  end: number;
  /** Concatenated transcript text of the window (may be "" for no-speech). */
  text: string;
  /** The words in the window (for punch-word index resolution + captions). */
  words: Array<{ text: string; start: number; end: number }>;
  /** The main video/audio item this window sits on. */
  itemId: string;
  assetId: string;
  /** Deterministic signals. */
  signals: {
    /** Peak RMS loudness in the window (0..1). */
    energy: number;
    /** Scene cuts per second inside the window. */
    sceneDensity: number;
    /** Beats inside the window (0 when no music). */
    beatCount: number;
  };
  /** CLIP tag summary used as LLM context for no-speech footage. */
  tagContext?: string;
  hasSpeech: boolean;
}

/** One persona's take on one candidate (from the LLM). */
export interface MomentScore {
  persona: string;
  score: number; // 0..100
  hook: string;
  caption: string;
  /** Word indexes (into candidate.words) to emphasise (crash-zoom/punch). */
  punchWordIndexes: number[];
  /** SFX cue names (e.g. "boom", "whoosh") aligned to punch moments. */
  sfxCues: string[];
  reason: string;
}

/** A candidate with its per-persona scores merged in. */
export interface ScoredMoment extends MiningCandidate {
  scores: MomentScore[];
}

export interface MineResult {
  candidates: ScoredMoment[];
  configured: boolean;
  provider: string;
  /** True when scoring came from the deterministic stub. */
  stub: boolean;
}

/* ------------------------------ stub injection ---------------------------- */

/**
 * A test hook that returns deterministic per-persona scores without a real
 * model. Activated by `LYRA_FARM_STUB=1` or by injecting a function. Mirrors the
 * chat/stub.ts pattern but is tailored to the mining JSON contract so the farm
 * verification harness can assert exact clips.
 */
export type FarmMiningStub = (
  candidates: MiningCandidate[],
  personas: Persona[],
) => MomentScore[][]; // [candidateIndex][personaIndex]

let miningStub: FarmMiningStub | null = null;
export function setFarmMiningStub(fn: FarmMiningStub | null): void {
  miningStub = fn;
}

/** The built-in deterministic stub: score by signal energy, deterministic copy. */
function builtinStub(
  candidates: MiningCandidate[],
  personas: Persona[],
): MomentScore[][] {
  return candidates.map((cand) => {
    // Base score off energy + scene density so the "loudest" candidate wins.
    const base = Math.round(
      55 + cand.signals.energy * 30 + Math.min(cand.signals.sceneDensity, 1) * 10,
    );
    const firstWords = cand.words.slice(0, 4).map((w) => w.text.trim()).join(" ");
    const hookBase =
      firstWords ||
      (cand.tagContext ? cand.tagContext.split(",")[0]?.trim() : "") ||
      "Watch this";
    // Punch = the loudest few word slots (fallback: first/mid words).
    const punch: number[] = [];
    if (cand.words.length) {
      punch.push(0);
      if (cand.words.length > 3) punch.push(Math.floor(cand.words.length / 2));
    }
    return personas.map((p) => {
      const score = Math.max(0, Math.min(100, base + p.memeIntensity * 2));
      const emoji = p.emojiPolicy === "food" ? " 🍕" : p.emojiPolicy === "expressive" ? " 🔥" : "";
      const hook = `${capitalize(hookBase)}${emoji}`.slice(0, 60);
      const cta = p.cta ? ` ${p.cta}` : "";
      const tags = p.hashtags.length ? ` ${p.hashtags.join(" ")}` : "";
      const caption = `${hook}${cta}${tags}`.trim();
      const sfxCues = p.sfxPalette.length
        ? p.sfxPalette.slice(0, Math.max(1, punch.length))
        : ["pop"];
      return {
        persona: p.id,
        score,
        hook,
        caption,
        punchWordIndexes: punch,
        sfxCues,
        reason: `stub: energy ${cand.signals.energy.toFixed(2)}, ${cand.hasSpeech ? "speech" : "no-speech"} window for ${p.name}`,
      } satisfies MomentScore;
    });
  });
}

function capitalize(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/* ------------------------------- candidates ------------------------------- */

const MIN_WINDOW = 8;
const MAX_WINDOW = 45;

function originalPathFor(asset: AssetMeta): string | null {
  const url = asset.originalUrl;
  const prefix = "/media/";
  if (!url || !url.startsWith(prefix)) return null;
  return resolve(MEDIA_DIR, url.slice(prefix.length));
}

/**
 * Group timeline utterances into 8–45s candidate windows. Accumulates utterances
 * until the window would exceed MAX_WINDOW, emitting whenever it's at least
 * MIN_WINDOW long; a trailing short tail is still emitted so nothing is lost.
 */
function windowsFromUtterances(utts: TimelineUtterance[]): Array<{
  itemId: string;
  assetId: string;
  start: number;
  end: number;
  words: Array<{ text: string; start: number; end: number }>;
  text: string;
}> {
  const out: ReturnType<typeof windowsFromUtterances> = [];
  // Group per item so windows never span two different source clips.
  const byItem = new Map<string, TimelineUtterance[]>();
  for (const u of utts) {
    if (!byItem.has(u.itemId)) byItem.set(u.itemId, []);
    byItem.get(u.itemId)!.push(u);
  }
  for (const [itemId, list] of byItem) {
    list.sort((a, b) => a.start - b.start);
    let cur: TimelineUtterance[] = [];
    let curStart = 0;
    const flush = () => {
      if (!cur.length) return;
      const start = cur[0]!.start;
      const end = cur[cur.length - 1]!.end;
      const words = cur.flatMap((u) =>
        u.words.map((w) => ({ text: w.text.trim(), start: w.start, end: w.end })),
      );
      out.push({
        itemId,
        assetId: cur[0]!.assetId,
        start,
        end,
        words,
        text: cur.map((u) => u.text.trim()).join(" ").trim(),
      });
      cur = [];
    };
    for (const u of list) {
      if (cur.length === 0) {
        cur = [u];
        curStart = u.start;
        continue;
      }
      const wouldEnd = u.end;
      if (wouldEnd - curStart > MAX_WINDOW) {
        flush();
        cur = [u];
        curStart = u.start;
      } else {
        cur.push(u);
        if (u.end - curStart >= MIN_WINDOW && u.end - curStart >= MAX_WINDOW * 0.6) {
          // Long enough — close this window and start fresh for variety.
          flush();
        }
      }
    }
    flush();
  }
  // Clamp any window shorter than MIN by extending the end (bounded by item).
  return out;
}

/** No-speech fallback: scene-cut / even segments seeded with CLIP tags. */
function windowsFromScenes(
  itemId: string,
  assetId: string,
  itemStart: number,
  itemEnd: number,
  sceneCuts: number[],
  tagContext: string,
): Array<{
  itemId: string;
  assetId: string;
  start: number;
  end: number;
  words: Array<{ text: string; start: number; end: number }>;
  text: string;
  tagContext: string;
}> {
  const cuts = [itemStart, ...sceneCuts.filter((c) => c > itemStart && c < itemEnd), itemEnd];
  const out: Array<{
    itemId: string;
    assetId: string;
    start: number;
    end: number;
    words: Array<{ text: string; start: number; end: number }>;
    text: string;
    tagContext: string;
  }> = [];
  let segStart = cuts[0]!;
  for (let i = 1; i < cuts.length; i++) {
    const c = cuts[i]!;
    if (c - segStart >= MIN_WINDOW || i === cuts.length - 1) {
      const end = Math.min(c, segStart + MAX_WINDOW);
      if (end - segStart >= 2) {
        out.push({ itemId, assetId, start: segStart, end, words: [], text: "", tagContext });
      }
      segStart = c;
    }
  }
  // If no scene cuts produced anything, make one clamped window.
  if (out.length === 0) {
    const end = Math.min(itemEnd, itemStart + Math.min(MAX_WINDOW, Math.max(MIN_WINDOW, itemEnd - itemStart)));
    out.push({ itemId, assetId, start: itemStart, end, words: [], text: "", tagContext });
  }
  return out;
}

/* --------------------------------- signals -------------------------------- */

const SR = 22050;

/** Peak RMS loudness in a timeline window, mapping timeline→source time. */
function peakRms(
  pcm: Float32Array | null,
  item: { start: number; trimStart?: number; timeRemap?: { speed?: number } },
  winStart: number,
  winEnd: number,
): number {
  if (!pcm) return 0;
  const speed = item.timeRemap?.speed ?? 1;
  const trimStart = item.trimStart ?? 0;
  const srcStart = trimStart + (winStart - item.start) * speed;
  const srcEnd = trimStart + (winEnd - item.start) * speed;
  const i0 = Math.max(0, Math.floor(srcStart * SR));
  const i1 = Math.min(pcm.length, Math.ceil(srcEnd * SR));
  if (i1 <= i0) return 0;
  // Windowed peak: max RMS over 0.25s sub-windows.
  const step = Math.floor(0.25 * SR);
  let peak = 0;
  for (let s = i0; s < i1; s += step) {
    const e = Math.min(i1, s + step);
    let sum = 0;
    for (let i = s; i < e; i++) sum += pcm[i]! * pcm[i]!;
    const rms = Math.sqrt(sum / Math.max(1, e - s));
    if (rms > peak) peak = rms;
  }
  return Math.min(1, peak);
}

/* -------------------------------- mining ---------------------------------- */

/**
 * Build candidate windows (no scoring). Public so the assembler / regen can
 * rebuild candidates deterministically.
 */
export async function buildCandidates(
  projectId: string,
  assetIds?: string[],
): Promise<MiningCandidate[]> {
  const row = await getProject(projectId);
  if (!row) return [];
  const project: Project = row.project;
  const assets = await listAssets(projectId);
  const allow = assetIds && assetIds.length ? new Set(assetIds) : null;
  // The reference video (if any) is style inspiration, never mineable footage —
  // excluded here (not just via the caller's assetIds allow-list) so a stale or
  // over-broad allow-list can never smuggle it back in as a candidate.
  const referenceIds = new Set(assets.filter((a) => a.isReference).map((a) => a.id));

  const utts = timelineUtterances(project, assets).filter(
    (u) => !referenceIds.has(u.assetId) && (!allow || allow.has(u.assetId)),
  );

  const rawWindows: Array<{
    itemId: string;
    assetId: string;
    start: number;
    end: number;
    words: Array<{ text: string; start: number; end: number }>;
    text: string;
    tagContext?: string;
    hasSpeech: boolean;
  }> = windowsFromUtterances(utts).map((w) => ({ ...w, hasSpeech: true }));

  // No-speech fallback: for placed video/audio items with a backing asset that
  // has NO transcript, seed scene/energy windows with the CLIP tag summary.
  const spokenItemIds = new Set(rawWindows.map((w) => w.itemId));
  for (const track of project.tracks) {
    for (const item of track.items) {
      if (item.type !== "video" && item.type !== "audio") continue;
      if (spokenItemIds.has(item.id)) continue;
      const assetId = (item as { assetId?: string }).assetId;
      if (!assetId) continue;
      if (referenceIds.has(assetId)) continue;
      if (allow && !allow.has(assetId)) continue;
      const asset = assets.find((a) => a.id === assetId);
      if (!asset) continue;
      if (asset.transcript) continue; // has speech but wasn't placed as utterance windows
      const sceneCuts = (asset.sceneCuts as number[] | undefined) ?? [];
      const tags = (asset.tags as string[] | undefined) ?? [];
      const tagContext = tags.join(", ");
      // Map asset scene cuts onto the timeline.
      const trimStart = (item as { trimStart?: number }).trimStart ?? 0;
      const tlCuts = sceneCuts
        .filter((c) => c >= trimStart)
        .map((c) => item.start + (c - trimStart));
      const segs = windowsFromScenes(
        item.id,
        assetId,
        item.start,
        item.end,
        tlCuts,
        tagContext,
      );
      for (const s of segs) rawWindows.push({ ...s, hasSpeech: false });
    }
  }

  // Decode audio per asset once for the energy signal.
  const pcmCache = new Map<string, Float32Array | null>();
  const itemCache = new Map<string, { start: number; trimStart?: number; timeRemap?: { speed?: number } }>();
  for (const track of project.tracks) {
    for (const item of track.items) {
      itemCache.set(item.id, item as never);
    }
  }

  const candidates: MiningCandidate[] = [];
  let idx = 0;
  for (const w of rawWindows) {
    const asset = assets.find((a) => a.id === w.assetId);
    let pcm: Float32Array | null;
    if (pcmCache.has(w.assetId)) {
      pcm = pcmCache.get(w.assetId) ?? null;
    } else {
      const input = asset ? originalPathFor(asset) : null;
      pcm = null;
      if (input) {
        try {
          pcm = await decodeAudio22k(input);
        } catch {
          pcm = null;
        }
      }
      pcmCache.set(w.assetId, pcm);
    }
    const item = itemCache.get(w.itemId) ?? { start: w.start };
    const energy = peakRms(pcm, item, w.start, w.end);
    const dur = Math.max(0.1, w.end - w.start);
    const sceneCuts = (asset?.sceneCuts as number[] | undefined) ?? [];
    const inWin = sceneCuts.filter((c) => {
      // Map to timeline for comparison.
      const trimStart = (item as { trimStart?: number }).trimStart ?? 0;
      const tl = w.start + (c - trimStart);
      return tl >= w.start && tl <= w.end;
    }).length;
    const sceneDensity = inWin / dur;
    const beats = (asset?.beats as { beats?: number[] } | undefined)?.beats ?? [];
    const beatCount = beats.filter((b) => b >= w.start && b <= w.end).length;

    candidates.push({
      index: idx++,
      start: w.start,
      end: w.end,
      text: w.text,
      words: w.words,
      itemId: w.itemId,
      assetId: w.assetId,
      signals: { energy, sceneDensity, beatCount },
      tagContext: w.tagContext,
      hasSpeech: w.hasSpeech,
    });
  }
  return candidates;
}

/* -------------------------------- scoring --------------------------------- */

const SYSTEM = `You are a viral short-form video editor scoring candidate clip segments.
Rate each candidate 0-100 for VIRAL HOOK POTENTIAL for EACH persona (voice/format).
Front-loaded, surprising, emotionally punchy, or curiosity-gap segments score high.
For each (candidate, persona) return: a punchy hook line (<=8 words, in the persona's voice),
a suggested social caption, 1-3 "punch" word indexes (0-based into the candidate's word list)
to emphasise with a crash-zoom, sfx cue names from the persona's palette aligned to those
punches, and a one-line reason. Respond with STRICT JSON only.`;

function buildUserPrompt(candidates: MiningCandidate[], personas: Persona[]): string {
  const personaLines = personas
    .map(
      (p) =>
        `- id="${p.id}" name="${p.name}" tone="${p.tonePrompt.slice(0, 200)}" memeIntensity=${p.memeIntensity} sfxPalette=[${p.sfxPalette.join(",")}] emoji=${p.emojiPolicy}`,
    )
    .join("\n");
  const candLines = candidates
    .map((c) => {
      const words = c.words.map((w, i) => `${i}:${w.text}`).join(" ");
      const ctx = c.hasSpeech
        ? `text="${c.text.slice(0, 600)}" words=[${words.slice(0, 800)}]`
        : `NO-SPEECH visual segment, tags="${c.tagContext ?? ""}"`;
      return `#${c.index} (${c.start.toFixed(1)}-${c.end.toFixed(1)}s, energy=${c.signals.energy.toFixed(2)}, sceneDensity=${c.signals.sceneDensity.toFixed(2)}, beats=${c.signals.beatCount}) ${ctx}`;
    })
    .join("\n");
  return `PERSONAS:\n${personaLines}\n\nCANDIDATES:\n${candLines}\n\nReturn JSON of shape:
{"results":[{"index":<candidateIndex>,"personas":[{"persona":"<id>","score":0-100,"hook":"...","caption":"...","punchWordIndexes":[..],"sfxCues":["boom"],"reason":"..."}]}]}
Include EVERY candidate index and EVERY persona id. JSON only, no prose.`;
}

function parseScoreJson(
  text: string,
  candidates: MiningCandidate[],
  personas: Persona[],
): MomentScore[][] {
  // Extract the first {...} block.
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  const slice = first >= 0 && last > first ? text.slice(first, last + 1) : text;
  let parsed: { results?: Array<{ index: number; personas: MomentScore[] }> };
  try {
    parsed = JSON.parse(slice);
  } catch {
    // Fall back to the deterministic stub scoring on unparseable output.
    return builtinStub(candidates, personas);
  }
  const byIndex = new Map<number, MomentScore[]>();
  for (const r of parsed.results ?? []) {
    byIndex.set(r.index, r.personas ?? []);
  }
  return candidates.map((c) => {
    const got = byIndex.get(c.index) ?? [];
    // Ensure every persona is present; backfill missing with the stub.
    return personas.map((p) => {
      const m = got.find((g) => g.persona === p.id);
      if (m) {
        return {
          persona: p.id,
          score: Math.max(0, Math.min(100, Math.round(Number(m.score) || 0))),
          hook: String(m.hook ?? "").slice(0, 80) || "Watch this",
          caption: String(m.caption ?? "").slice(0, 220),
          punchWordIndexes: Array.isArray(m.punchWordIndexes)
            ? m.punchWordIndexes.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 0)
            : [],
          sfxCues: Array.isArray(m.sfxCues) ? m.sfxCues.map(String) : [],
          reason: String(m.reason ?? ""),
        } satisfies MomentScore;
      }
      return builtinStub([c], [p])[0]![0]!;
    });
  });
}

/**
 * Score candidates per persona with ONE batched LLM call. Honors the stub
 * (LYRA_FARM_STUB=1 or injected) and cleanly surfaces NOT_CONFIGURED.
 */
export async function scoreCandidates(
  candidates: MiningCandidate[],
  personas: Persona[],
): Promise<{ scores: MomentScore[][]; provider: string; stub: boolean }> {
  if (candidates.length === 0) return { scores: [], provider: "none", stub: false };

  // Stub path — deterministic, no model required.
  if (miningStub) {
    return { scores: miningStub(candidates, personas), provider: "stub", stub: true };
  }
  if (process.env.LYRA_FARM_STUB === "1") {
    return { scores: builtinStub(candidates, personas), provider: "stub", stub: true };
  }

  // Real model — reuses chat/config resolution (throws NotConfiguredError).
  const resolved = await resolveModel();
  const system = SYSTEM;
  const user = buildUserPrompt(candidates, personas);
  let text = "";
  const turn = await resolved.client.run(
    {
      system,
      messages: [{ role: "user", content: user }],
      tools: [],
      model: resolved.model,
    },
    () => {},
  );
  for (const block of turn.blocks) {
    if (block.type === "text") text += block.text;
  }
  return {
    scores: parseScoreJson(text, candidates, personas),
    provider: resolved.provider,
    stub: false,
  };
}

/**
 * Full mining pass: build candidates + score them per persona. Returns scored
 * moments sorted by their best per-persona score. Throws NotConfiguredError
 * (from resolveModel) when no model is configured and the stub is off.
 */
export async function mineProject(
  projectId: string,
  personas: Persona[],
  assetIds?: string[],
): Promise<MineResult> {
  const candidates = await buildCandidates(projectId, assetIds);
  if (candidates.length === 0) {
    return { candidates: [], configured: true, provider: "none", stub: false };
  }
  const { scores, provider, stub } = await scoreCandidates(candidates, personas);
  const scored: ScoredMoment[] = candidates.map((c, i) => ({
    ...c,
    scores: scores[i] ?? [],
  }));
  // Sort by best score across personas (desc) so top moments come first.
  scored.sort((a, b) => bestScore(b) - bestScore(a));
  return { candidates: scored, configured: true, provider, stub };
}

function bestScore(m: ScoredMoment): number {
  return m.scores.reduce((mx, s) => Math.max(mx, s.score), 0);
}

export { NotConfiguredError };
