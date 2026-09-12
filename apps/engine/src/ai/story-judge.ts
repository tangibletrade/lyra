import { resolveModel, NotConfiguredError } from "../chat/config.js";

/**
 * The story judge: an LLM decides WHICH beats tell the story; code decides
 * everything else.
 *
 * ai/story-draft.ts cuts the footage into candidate beats on utterance
 * boundaries and enforces the rules (length ceiling, boundary cuts, b-roll
 * caps). Its choice of hook and payoff, though, was a keyword list — fine on
 * a fixture, mechanical on a real day. This module hands the candidates, as
 * text, to the configured chat model and asks for the picks: the opener, the
 * closer, and the body in the order it should play. Speaker labels ride
 * along so a two-person exchange can keep a question next to its answer.
 *
 * Deterministic code stays in charge of the numbers. The verdict is a list
 * of candidate ids; the planner still fits every pick to the budget, trims
 * on utterance boundaries, and fills any remaining time with its own
 * scoring. A verdict that names an id that does not exist, or picks more
 * than fits, is corrected rather than trusted.
 *
 * Absent a configured model (or with LYRA_STORY_JUDGE=off) the judge returns
 * null and the planner uses its heuristics — the same degradation Clip Farm's
 * scorer has always had. Never throws.
 */

export interface JudgeCandidate {
  /** Stable index into the planner's candidate list. */
  id: number;
  /** Words spoken in the beat (empty for silent b-roll — those are not sent). */
  text: string;
  /** Diarized speaker, mapped to a display name when the user set one. */
  speaker?: string;
  /** Source clip filename. */
  source: string;
  /** Chronological rank of the source clip among the day's footage. */
  order: number;
  /** Seconds into the source clip. */
  at: number;
  length: number;
  /** Heuristic hook score 0–1, as a hint. */
  hook: number;
  /** Ends on sentence-final punctuation. */
  complete: boolean;
}

export interface JudgeVerdict {
  hook: number | null;
  payoff: number | null;
  /** Body beats in play order, hook and payoff excluded. */
  body: number[];
  /** One or two sentences on the story the picks tell. */
  notes: string;
  provider: string;
}

export interface JudgeOptions {
  targetSeconds: number;
  /** Free-text house style / learned preferences, when any exist. */
  styleNotes?: string;
  /** Hard cap on model wait; past it the planner proceeds without a verdict. */
  timeoutMs?: number;
}

type JudgeStub = (candidates: JudgeCandidate[], opts: JudgeOptions) => JudgeVerdict | null;
let stub: JudgeStub | null = null;
/** Inject a scripted verdict for tests (no model, no key). */
export function setStoryJudgeStub(fn: JudgeStub | null): void {
  stub = fn;
}

const SYSTEM = `You are a short-form video editor cutting a creator's raw day into one vlog. You are given candidate BEATS: short spans of speech, each with its words, speaker, source clip, and the order the clips were shot in. Choose the beats that tell the best story for the target length.

Rules:
- HOOK: the single strongest opener — a question, a reveal, a promise, a strong emotion. It plays first. Prefer one that starts clean, not mid-thought.
- PAYOFF: a complete sentence that lands the ending — a callback, a result, a sign-off. It plays last.
- BODY: the beats between, in PLAY order. Default to the order the day was shot; reorder only when it clearly serves the story. Keep a question next to its answer when two people talk, and do not let one speaker vanish for the whole middle.
- Prefer beats that carry new information over repeats, and clean delivery over filler ("um", "so", "like").
- Total length must fit the target; leave room rather than overrun. Fewer strong beats beat many weak ones.
- Every id you return must come from the candidate list. Do not invent text.

Respond with ONLY a JSON object: {"hook": id|null, "payoff": id|null, "body": [ids...], "notes": "one or two sentences"}.`;

function buildPrompt(candidates: JudgeCandidate[], opts: JudgeOptions): string {
  const lines = candidates.map(
    (c) =>
      `#${c.id} [${c.source} · clip ${c.order + 1} · ${c.at.toFixed(0)}s · ${c.length.toFixed(1)}s` +
      (c.speaker ? ` · ${c.speaker}` : "") +
      `${c.complete ? "" : " · trails off"}] ${c.text}`,
  );
  return (
    `Target length: ${opts.targetSeconds} seconds.\n` +
    (opts.styleNotes ? `House style: ${opts.styleNotes}\n` : "") +
    `\nCandidates (${candidates.length}):\n${lines.join("\n")}\n\nReturn the JSON now.`
  );
}

/** Pull the JSON object out of a model reply and validate it against the candidates. Exported for tests. */
export function parseVerdict(text: string, candidates: JudgeCandidate[], provider: string): JudgeVerdict | null {
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first < 0 || last <= first) return null;
  let raw: { hook?: unknown; payoff?: unknown; body?: unknown; notes?: unknown };
  try {
    raw = JSON.parse(text.slice(first, last + 1));
  } catch {
    return null;
  }
  const ids = new Set(candidates.map((c) => c.id));
  const asId = (v: unknown): number | null => {
    const n = typeof v === "string" ? Number(v.replace(/^#/, "")) : v;
    return typeof n === "number" && Number.isInteger(n) && ids.has(n) ? n : null;
  };
  const hook = asId(raw.hook);
  const payoff = asId(raw.payoff);
  const seen = new Set<number>();
  if (hook != null) seen.add(hook);
  if (payoff != null && payoff !== hook) seen.add(payoff);
  const body: number[] = [];
  for (const v of Array.isArray(raw.body) ? raw.body : []) {
    const id = asId(v);
    if (id == null || seen.has(id)) continue;
    seen.add(id);
    body.push(id);
  }
  if (hook == null && payoff == null && body.length === 0) return null;
  return {
    hook,
    payoff: payoff === hook ? null : payoff,
    body,
    notes: typeof raw.notes === "string" ? raw.notes.trim().slice(0, 400) : "",
    provider,
  };
}

/**
 * Ask the model for the picks. Resolves null when no model is configured,
 * the judge is switched off, the call fails or times out, or the reply cannot
 * be read — every one of those means "use the heuristics", never "fail the
 * cut".
 */
export async function judgeStory(
  candidates: JudgeCandidate[],
  opts: JudgeOptions,
): Promise<JudgeVerdict | null> {
  if (candidates.length === 0) return null;
  if ((process.env.LYRA_STORY_JUDGE ?? "").toLowerCase() === "off") return null;
  if (stub) return stub(candidates, opts);

  let resolved;
  try {
    resolved = await resolveModel();
  } catch (err) {
    if (err instanceof NotConfiguredError) return null;
    return null;
  }
  // The chat stub answers every prompt with a scripted tool call; it cannot
  // judge a story and must not pretend to.
  if (resolved.provider === "stub") return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 45_000);
  try {
    let text = "";
    const turn = await resolved.client.run(
      {
        system: SYSTEM,
        messages: [{ role: "user", content: buildPrompt(candidates, opts) }],
        tools: [],
        model: resolved.model,
        signal: controller.signal,
      },
      () => {},
    );
    for (const block of turn.blocks) if (block.type === "text") text += block.text;
    return parseVerdict(text, candidates, resolved.provider);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
