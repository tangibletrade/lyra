import { AGENT_OVERVIEW } from "../mcp/overview.js";
import { getChatSettings, type ChatSettings } from "./store.js";
import { createAnthropicClient } from "./anthropic-client.js";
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
      "NOT_CONFIGURED: No chat model configured. Set ANTHROPIC_API_KEY (env) or add an API key in chat settings, or configure Ollama (ollamaBaseUrl + model).",
    );
    this.name = "NotConfiguredError";
  }
}

export interface ResolvedModel {
  client: ChatModelClient;
  model: string;
  provider: "anthropic" | "ollama" | "stub";
}

export function anthropicKey(settings: ChatSettings): string | undefined {
  return settings.apiKey || process.env.ANTHROPIC_API_KEY || undefined;
}

/** Resolve a model client from persisted settings + env, honoring the stub. */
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
  const key = anthropicKey(settings);
  if (key) {
    return {
      client: createAnthropicClient(key),
      model: settings.model || DEFAULT_MODEL,
      provider: "anthropic",
    };
  }
  if (settings.ollamaBaseUrl) {
    const model = settings.ollamaModel || settings.model || "llama3.1";
    return {
      client: createOllamaClient(settings.ollamaBaseUrl, model),
      model,
      provider: "ollama",
    };
  }
  throw new NotConfiguredError();
}

/** Whether any backend is configured (used by settings GET status). */
export async function isConfigured(): Promise<boolean> {
  if (process.env.LYRA_CHAT_STUB === "1") return true;
  const settings = await getChatSettings();
  return Boolean(anthropicKey(settings) || settings.ollamaBaseUrl);
}

/** System prompt: the agent overview + a hard project binding. */
export function buildSystemPrompt(projectId: string): string {
  return `${AGENT_OVERVIEW}

---

You are the in-app AI copilot embedded in the Lyra editor. You are operating on project ${projectId} — never ask which project; always act on it. All \`projectId\` params can be omitted (they default to this project). The user sees your edits live in their timeline as you work. Be concise; make the edit, then briefly say what you did.`;
}
