import { GEN_PROVIDERS, getProvider } from "./providers/index.js";
import { resolveProviderKey } from "./keys.js";
import type { GenKind } from "./types.js";

/**
 * The one place that answers "is this allowed, and if not, what does the user
 * do about it?"
 *
 * Lyra's line, stated once so every surface can agree on it:
 *
 *   **Editing and understanding are free, forever, for everyone.** The
 *   timeline, transcription, semantic search, diarization, beat sync, the clip
 *   farm, captions, masks, effects, export, NLE interchange — all of it runs on
 *   the user's own machine or install and is never gated.
 *
 *   **Generation is the only metered surface**, because it is the only one that
 *   spends someone else's money: every generated frame is a paid third-party
 *   API call. It is bring-your-own-key — Lyra does not resell inference.
 *
 * That split is why this module gates ONLY `gen/`. If you find yourself
 * importing it anywhere else, the feature you are gating is on the free side of
 * the line and should not be calling this.
 *
 * The failure mode this exists to prevent: a missing key surfacing as a generic
 * job failure. "Generation failed" reads as a broken product; "add a Replicate
 * token in Settings" reads as a setup step. Same condition, completely
 * different user response.
 */

/** Stable prefix so callers/UI can branch on the cause without string-sniffing. */
export const NOT_CONFIGURED = "NOT_CONFIGURED";

export interface ProviderStatus {
  id: string;
  label: string;
  kinds: GenKind[];
  /** True when this provider needs an API key at all. */
  requiresKey: boolean;
  /** True when it can be used right now by the current user. */
  ready: boolean;
  /** What to do about it, when `ready` is false. */
  hint?: string;
}

/** Human-readable setup step per provider. Keep in step with the Settings UI. */
function setupHint(providerId: string): string {
  switch (providerId) {
    case "openai-image":
      return "Add an OpenAI API key in Settings → AI keys.";
    case "replicate":
      return "Add a Replicate API token in Settings → AI keys.";
    default:
      return "Add this provider's API key in Settings → AI keys.";
  }
}

/**
 * Per-provider availability for the current user. Drives `listGenProviders`
 * and the generation UI, so the user can see what is usable BEFORE writing a
 * prompt rather than after waiting on a job.
 */
export async function generationStatus(): Promise<{
  editorFree: true;
  providers: ProviderStatus[];
  anyReady: boolean;
}> {
  const providers: ProviderStatus[] = [];
  for (const p of GEN_PROVIDERS) {
    const requiresKey = !!p.requiresKey;
    let ready = true;
    if (requiresKey) {
      ready = !!(await resolveProviderKey(p.id).catch(() => undefined));
    }
    providers.push({
      id: p.id,
      label: p.label ?? p.id,
      kinds: p.kinds,
      requiresKey,
      ready,
      hint: ready ? undefined : setupHint(p.id),
    });
  }
  return {
    // Restated in the payload so any client rendering this cannot accidentally
    // present Lyra as gated overall.
    editorFree: true,
    providers,
    anyReady: providers.some((p) => p.ready),
  };
}

/**
 * Throw unless `providerId` is usable by the current user. Called at the START
 * of every generation entry point — before a job row exists — so an
 * unconfigured provider costs the user a clear message instead of a queued job
 * that fails minutes later.
 */
export async function assertGenerationAllowed(providerId: string): Promise<void> {
  const provider = getProvider(providerId);
  if (!provider) {
    throw new Error(
      `INVALID_ARGS: unknown generation provider "${providerId}". ` +
        `Known: ${GEN_PROVIDERS.map((p) => p.id).join(", ")}.`,
    );
  }
  if (!provider.requiresKey) return;

  const key = await resolveProviderKey(providerId).catch(() => undefined);
  if (!key) {
    throw new Error(
      `${NOT_CONFIGURED}: generation via "${provider.label ?? providerId}" needs an API key. ` +
        `${setupHint(providerId)} Editing, transcription, search, and export do not require a key and are unaffected.`,
    );
  }
}
