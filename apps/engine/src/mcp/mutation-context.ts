import { AsyncLocalStorage } from "node:async_hooks";
import type { MutationSource } from "../services/apply-ops.js";

/**
 * Per-invocation mutation source. The MCP tool handlers are shared between the
 * MCP transports and the in-app chat loop, so they can't hardcode the WS
 * broadcast source. Instead, the caller runs the handler inside
 * `withMutationSourceKind("chat", …)` and the shared `mutate` helper reads the
 * current kind (defaulting to "mcp" — the MCP transports don't set it, so their
 * behavior is unchanged).
 */

const storage = new AsyncLocalStorage<MutationSource["kind"]>();

export function withMutationSourceKind<T>(
  kind: MutationSource["kind"],
  fn: () => Promise<T>,
): Promise<T> {
  return storage.run(kind, fn);
}

/** Current mutation source kind, or "mcp" when unset. */
export function currentMutationSourceKind(): MutationSource["kind"] {
  return storage.getStore() ?? "mcp";
}
