import { AGENT_OVERVIEW } from "../mcp/overview.js";
import { personaBlockForProject } from "../personas/inject.js";
import { getChatSettings, type ChatSettings } from "./store.js";
import { createAnthropicClient } from "./anthropic-client.js";
import { createOpenAIClient } from "./openai-client.js";
import { createOllamaClient } from "./ollama-client.js";
import type { ChatModelClient } from "./model.js";
import { isCloud } from "../auth/context.js";
import {
  getUserSettingsBlob,
  resolveUserAnthropicKey,
} from "../auth/user-settings.js";

/**
 * Resolve which model backend to use for a chat request, and build the system
 * prompt.
 *
 * Wave H2 — the Anthropic key + chat model config are PER-USER in cloud mode:
 *   - Cloud ON: the current user's decrypted `anthropic_key_enc` is the key
 *     (with an ANTHROPIC_API_KEY env fallback ONLY when LYRA_SHARED_AI=1); the
 *     rest of the chat config (provider/model/openai/ollama) comes from the
 *     user's `settings_json`. A user with no key → NOT_CONFIGURED.
 *   - Cloud OFF: the pre-H2 behaviour — global `settings` table key → env.
 *
 * Test hook: `LYRA_CHAT_STUB=1` makes the resolver return an injected stub
 * client (set via `setStubClient`) so the loop can be exercised without a real
 * provider. This is how the verification harness scripts a fake turn.
 */

export const DEFAULT_MODEL = "claude-sonnet-5";
export const BUDGET_MODEL = "claude-haiku-4-5";

let stubClient: ChatModelClient | null = null;
/** Inject a fake client for tests (activated by LYRA_CHAT_STUB=1). */
export function setStubClient(c: ChatModelClient | null): void {
  stubClient = c;
}

export class NotConfiguredError extends Error {
  code = "NOT_CONFIGURED";
  constructor() {
    super(
      "NOT_CONFIGURED: No chat model configured. Add an API key in chat settings (Anthropic, OpenAI, or any OpenAI-compatible provider), set ANTHROPIC_API_KEY / OPENAI_API_KEY (env), or configure Ollama (ollamaBaseUrl + model).",
    );
    this.name = "NotConfiguredError";
  }
}

export const DEFAULT_OPENAI_MODEL = "gpt-4o";

export interface ResolvedModel {
  client: ChatModelClient;
  model: string;
  provider: "anthropic" | "openai" | "ollama" | "stub";
}

export function anthropicKey(settings: ChatSettings): string | undefined {
  // In cloud mode `settings.apiKey` is already the per-user resolved key (see
  // effectiveChatSettings) — NEVER fall back to the shared env here, or one
  // user's request would silently borrow another operator-wide key. In local
  // mode the env fallback is the OSS single-user default.
  if (isCloud()) return settings.apiKey || undefined;
  return settings.apiKey || process.env.ANTHROPIC_API_KEY || undefined;
}

/**
 * The effective chat settings for the CURRENT request/user.
 *
 *   - Cloud ON: the user's `settings_json.chat` config with `apiKey` set to the
 *     per-user resolved Anthropic key (per-user key → shared env if
 *     LYRA_SHARED_AI=1 → none). The global `settings` table is NOT consulted.
 *   - Cloud OFF: the existing global chat settings (unchanged).
 */
export async function effectiveChatSettings(): Promise<ChatSettings> {
  if (!isCloud()) return getChatSettings();
  const blob = await getUserSettingsBlob();
  const key = await resolveUserAnthropicKey();
  return {
    provider: blob.chat?.provider,
    apiKey: key,
    model: blob.chat?.model,
    openaiApiKey: blob.chat?.openaiApiKey,
    openaiBaseUrl: blob.chat?.openaiBaseUrl,
    openaiModel: blob.chat?.openaiModel,
    ollamaBaseUrl: blob.chat?.ollamaBaseUrl,
    ollamaModel: blob.chat?.ollamaModel,
  };
}

export function openaiKey(settings: ChatSettings): string | undefined {
  if (isCloud()) return settings.openaiApiKey || undefined;
  return settings.openaiApiKey || process.env.OPENAI_API_KEY || undefined;
}

/** OpenAI backend counts as configured with a key OR a custom base URL (local
 *  OpenAI-compatible servers like LM Studio / vLLM run keyless). */
function hasOpenAI(settings: ChatSettings): boolean {
  return Boolean(openaiKey(settings) || settings.openaiBaseUrl);
}

function buildFor(
  provider: "anthropic" | "openai" | "ollama",
  settings: ChatSettings,
): ResolvedModel | null {
  switch (provider) {
    case "anthropic": {
      const key = anthropicKey(settings);
      if (!key) return null;
      return {
        client: createAnthropicClient(key),
        model: settings.model || DEFAULT_MODEL,
        provider,
      };
    }
    case "openai": {
      if (!hasOpenAI(settings)) return null;
      const model =
        settings.openaiModel || settings.model || DEFAULT_OPENAI_MODEL;
      return {
        client: createOpenAIClient(settings.openaiBaseUrl, openaiKey(settings), model),
        model,
        provider,
      };
    }
    case "ollama": {
      if (!settings.ollamaBaseUrl) return null;
      const model = settings.ollamaModel || settings.model || "llama3.1";
      return {
        client: createOllamaClient(settings.ollamaBaseUrl, model),
        model,
        provider,
      };
    }
  }
}

/** Resolve a model client from persisted settings + env, honoring the stub.
 *  An explicit `provider` setting wins; otherwise auto-detect in the order
 *  anthropic → openai → ollama. */
export async function resolveModel(): Promise<ResolvedModel> {
  if (process.env.LYRA_CHAT_STUB === "1") {
    // Lazily install the built-in scripted stub if none was injected.
    if (!stubClient) {
      const { createStubClient } = await import("./stub.js");
      stubClient = createStubClient();
    }
    return { client: stubClient, model: "stub", provider: "stub" };
  }
  const settings = await effectiveChatSettings();
  if (settings.provider) {
    const resolved = buildFor(settings.provider, settings);
    if (resolved) return resolved;
    throw new NotConfiguredError();
  }
  for (const p of ["anthropic", "openai", "ollama"] as const) {
    const resolved = buildFor(p, settings);
    if (resolved) return resolved;
  }
  throw new NotConfiguredError();
}

/** Whether any backend is configured (used by settings GET status). */
export async function isConfigured(): Promise<boolean> {
  if (process.env.LYRA_CHAT_STUB === "1") return true;
  const settings = await effectiveChatSettings();
  return Boolean(
    anthropicKey(settings) || hasOpenAI(settings) || settings.ollamaBaseUrl,
  );
}

/**
 * Caption doctrine. Without this the agent picks a caption look ad-hoc on every
 * rough cut, so the same request yields a different style each time and the
 * house styles only get used when the user names them explicitly. Stating the
 * default (and when to break it) is what makes "do a rough cut" land on-style
 * unprompted.
 */
const CAPTION_DOCTRINE = `## Caption style

Captions are burned in on every cut — assume sound-off viewing. Pick a template
with \`listCaptionTemplates\`; do not hand-roll a style when one fits.

- **Default to \`pop-word\`** for street, skit, and talking-head content: one
  word popping on the spoken word, parked lower-middle, clear of faces.
- **\`world-typography\` is a flourish, not a default.** Giant kinetic type on
  1-2 shots per video — an opener or a payoff. Used wall-to-wall it stops
  reading as emphasis and just buries the footage.
- Leave one **type-free shot before the payoff**. The break is what makes the
  punchline land; do not fill every second with text.
- Size up on punchlines rather than switching template mid-video.
- Never cover a face or a receipt/screen insert the viewer needs to read.

When a brand kit is attached its caption style wins over these defaults — apply
the kit rather than re-specifying colors and fonts inline.`;

/** System prompt: the agent overview + a hard project binding. */
export function buildSystemPrompt(projectId: string): string {
  return `${AGENT_OVERVIEW}

---

You are the in-app AI copilot embedded in the Lyra editor. You are operating on project ${projectId} — never ask which project; always act on it. All \`projectId\` params can be omitted (they default to this project). The user sees your edits live in their timeline as you work. Be concise; make the edit, then briefly say what you did.

---

${CAPTION_DOCTRINE}`;
}

/**
 * Wave 17: async system prompt that appends the active persona ("mode") block
 * when the project has a personaId set. Falls back to the base prompt when no
 * persona is active or the lookup fails. The chat route uses this so a "mode"
 * steers every creative decision.
 */
export async function buildSystemPromptWithPersona(
  projectId: string,
): Promise<string> {
  const base = buildSystemPrompt(projectId);
  const [personaBlock, brandBlock] = await Promise.all([
    personaBlockForProject(projectId).catch(() => ""),
    // M1: append the brand kit block when a kit is attached (direct or via persona).
    import("../brand/apply.js")
      .then((m) => m.brandBlockForProject(projectId))
      .catch(() => ""),
  ]);
  const blocks = [base, personaBlock, brandBlock].filter(Boolean);
  return blocks.join("\n\n---\n\n");
}
