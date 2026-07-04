import { broadcastAll } from "../ws.js";
import {
  listActivePresets,
  insertPreset,
  archiveOlderThan,
  capActive,
  type CommunityPreset,
} from "./store.js";
import { validatePreset } from "./validate.js";
import {
  createAnthropicScout,
  type ScoutLLM,
  type GeneratedPreset,
} from "./scout-llm.js";
import { markScoutRun, resolveApiKey } from "./settings.js";

/**
 * runTrendScout — the recurring "viral format scout" job (Wave 9).
 *
 * Pipeline:
 *   1. discovery LLM call → N viral short-form formats
 *   2. per-trend generation LLM call → dynamic-MG TSX + preset JSON
 *   3. validate: string-screen safety caps → sucrase compile → renderDocStill
 *      (>5KB PNG). One retry with the error fed back, then skip.
 *   4. dedup by title similarity vs existing active presets; insert survivors
 *   5. archive presets >60 days; cap 24 active
 *   6. broadcast WS presets:update; return + log a summary
 *
 * Runs on the AI queue (see schedule.ts) and NEVER throws to its caller for a
 * per-trend failure — only a total inability to start (no key/LLM) rejects.
 */

const TREND_COUNT = 5;
const MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000; // 60 days
const MAX_ACTIVE = 24;

export class ScoutNotConfiguredError extends Error {
  code = "NOT_CONFIGURED";
  constructor() {
    super(
      "NOT_CONFIGURED: The trend scout needs an Anthropic API key. Add one in chat settings or set ANTHROPIC_API_KEY.",
    );
    this.name = "ScoutNotConfiguredError";
  }
}

export interface RejectedTrend {
  name: string;
  stage: string;
  reason: string;
}

export interface ScoutSummary {
  ran: boolean;
  scouted: number;
  created: number;
  rejected: RejectedTrend[];
  duplicates: string[];
  archivedOld: number;
  archivedCap: number;
  createdPresets: Array<{ id: string; title: string }>;
  llm: string;
  startedAt: number;
  durationMs: number;
}

export interface RunScoutOptions {
  /** Inject a scout LLM (tests). When absent, an Anthropic scout is built. */
  llm?: ScoutLLM;
  /** Model id for the real scout (defaults to chat's default model). */
  model?: string;
  /** How many trends to scout (default 5). */
  count?: number;
}

/* ------------------------------- dedup ------------------------------------ */

/** Normalize a title for similarity comparison. */
function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Token-overlap (Jaccard) similarity of two titles, 0..1. */
export function titleSimilarity(a: string, b: string): number {
  const ta = new Set(norm(a).split(" ").filter(Boolean));
  const tb = new Set(norm(b).split(" ").filter(Boolean));
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter += 1;
  const union = ta.size + tb.size - inter;
  return union === 0 ? 0 : inter / union;
}

const DUP_THRESHOLD = 0.6;

/** True when `title` is a near-duplicate of any existing active preset title. */
export function isDuplicateTitle(
  title: string,
  existing: Array<Pick<CommunityPreset, "title" | "name">>,
): boolean {
  const nt = norm(title);
  return existing.some((e) => {
    if (norm(e.title) === nt || norm(e.name) === nt) return true;
    return (
      titleSimilarity(title, e.title) >= DUP_THRESHOLD ||
      titleSimilarity(title, e.name) >= DUP_THRESHOLD
    );
  });
}

/* ---------------------------- one trend ----------------------------------- */

interface TrendOutcome {
  created?: CommunityPreset;
  rejected?: RejectedTrend;
  duplicate?: string;
}

async function processTrend(
  llm: ScoutLLM,
  trend: { name: string; why: string },
  existingTitles: Array<Pick<CommunityPreset, "title" | "name">>,
): Promise<TrendOutcome> {
  let gen: GeneratedPreset;
  try {
    gen = await llm.generatePreset(trend);
  } catch (err) {
    return {
      rejected: { name: trend.name, stage: "generate", reason: friendly(err) },
    };
  }

  let result = await validatePreset(
    gen.code,
    gen.defaultProps,
    gen.durationHint,
    gen.previewFrame,
  );

  // One retry, feeding the validation error back to the model.
  if (!result.ok) {
    const firstError = `${result.stage}: ${result.error}`;
    try {
      gen = await llm.generatePreset(trend, firstError);
      result = await validatePreset(
        gen.code,
        gen.defaultProps,
        gen.durationHint,
        gen.previewFrame,
      );
    } catch (err) {
      return {
        rejected: {
          name: trend.name,
          stage: "generate-retry",
          reason: friendly(err),
        },
      };
    }
  }

  if (!result.ok) {
    return {
      rejected: {
        name: trend.name,
        stage: result.stage ?? "validate",
        reason: result.error ?? "unknown validation failure",
      },
    };
  }

  if (isDuplicateTitle(gen.title, existingTitles)) {
    return { duplicate: gen.title };
  }

  const created = await insertPreset({
    name: gen.name,
    title: gen.title,
    description: gen.description,
    sourceNote: `Based on the "${trend.name}" format — ${trend.why}`,
    code: gen.code,
    defaultProps: gen.defaultProps,
    durationHint: gen.durationHint,
    previewFrame: gen.previewFrame,
  });
  // Add to the in-run dedup set so two scouted trends can't both land the same
  // title in one pass.
  existingTitles.push({ title: created.title, name: created.name });
  return { created };
}

/* ------------------------------- run -------------------------------------- */

export async function runTrendScout(
  opts: RunScoutOptions = {},
): Promise<ScoutSummary> {
  const startedAt = Date.now();
  const count = opts.count ?? TREND_COUNT;

  // Resolve the LLM (injected stub or a real Anthropic scout).
  let llm = opts.llm;
  if (!llm) {
    const key = await resolveApiKey();
    if (!key) throw new ScoutNotConfiguredError();
    const model = opts.model ?? "claude-sonnet-5";
    llm = createAnthropicScout(key, model);
  }

  const summary: ScoutSummary = {
    ran: true,
    scouted: 0,
    created: 0,
    rejected: [],
    duplicates: [],
    archivedOld: 0,
    archivedCap: 0,
    createdPresets: [],
    llm: llm.label,
    startedAt,
    durationMs: 0,
  };

  const trends = await llm.discoverTrends(count);
  summary.scouted = trends.length;

  const existing = (await listActivePresets()).map((p) => ({
    title: p.title,
    name: p.name,
  }));

  for (const trend of trends) {
    let outcome: TrendOutcome;
    try {
      outcome = await processTrend(llm, trend, existing);
    } catch (err) {
      outcome = {
        rejected: { name: trend.name, stage: "process", reason: friendly(err) },
      };
    }
    if (outcome.created) {
      summary.created += 1;
      summary.createdPresets.push({
        id: outcome.created.id,
        title: outcome.created.title,
      });
    } else if (outcome.duplicate) {
      summary.duplicates.push(outcome.duplicate);
    } else if (outcome.rejected) {
      summary.rejected.push(outcome.rejected);
    }
  }

  // Housekeeping: archive stale, then cap active.
  summary.archivedOld = await archiveOlderThan(MAX_AGE_MS);
  summary.archivedCap = await capActive(MAX_ACTIVE);

  await markScoutRun(startedAt);

  summary.durationMs = Date.now() - startedAt;

  // Broadcast to every connected client so open browsers refresh the tab.
  broadcastAll({ type: "presets:update", scope: "trending", created: summary.created });

  logSummary(summary);
  return summary;
}

function logSummary(s: ScoutSummary): void {
  // eslint-disable-next-line no-console
  console.log(
    `[trends] scout done via ${s.llm}: scouted ${s.scouted}, created ${s.created}, ` +
      `duplicates ${s.duplicates.length}, rejected ${s.rejected.length}, ` +
      `archived(old ${s.archivedOld} / cap ${s.archivedCap}) in ${(s.durationMs / 1000).toFixed(1)}s`,
  );
  for (const r of s.rejected) {
    // eslint-disable-next-line no-console
    console.log(`[trends]   rejected "${r.name}" @ ${r.stage}: ${r.reason}`);
  }
}

function friendly(err: unknown): string {
  if (err instanceof Error) return err.message;
  try {
    return String(err);
  } catch {
    return "unknown error";
  }
}
