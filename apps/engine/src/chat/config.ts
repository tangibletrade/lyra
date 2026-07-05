import { AGENT_OVERVIEW } from "../mcp/overview.js";
import { personaBlockForProject } from "../personas/inject.js";
import { getChatSettings, type ChatSettings } from "./store.js";
import { createAnthropicClient } from "./anthropic-client.js";
import { createOpenAIClient } from "./openai-client.js";
import { createOllamaClient } from "./ollama-client.js";
import type { ChatModelClient } from "./model.js";

/**
 * Resolve which model backend to use for a chat request, and build the system
 * prompt. Precedence for the Anthropic key: settings table → ANTHROPIC_API_KEY
 * env. If neither Anthropic nor Ollama is configured → NOT_CONFIGURED.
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
  return settings.apiKey || process.env.ANTHROPIC_API_KEY || undefined;
}

export function openaiKey(settings: ChatSettings): string | undefined {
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
  const settings = await getChatSettings();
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
  const settings = await getChatSettings();
  return Boolean(
    anthropicKey(settings) || hasOpenAI(settings) || settings.ollamaBaseUrl,
  );
}

/** System prompt: the agent overview + a hard project binding. */
export function buildSystemPrompt(projectId: string): string {
  return `${AGENT_OVERVIEW}

---

You are the in-app AI copilot embedded in the Lyra editor. You are operating on project ${projectId} — never ask which project; always act on it. All \`projectId\` params can be omitted (they default to this project). The user sees your edits live in their timeline as you work. Be concise; make the edit, then briefly say what you did.`;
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
  const personaBlock = await personaBlockForProject(projectId).catch(() => "");
  if (!personaBlock) return base;
  return `${base}\n\n---\n\n${personaBlock}`;
}
