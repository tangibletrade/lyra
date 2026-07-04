# Wave 7 — In-app chat agent + checkpoints/history

Two agents: E (chat) and F (history). Strict scopes; both land after Wave 6.

## Agent E — In-app AI chat (Vyra-style editor copilot)

The editor gets a chat drawer where the user talks to an agent that edits the
open project using the SAME tool registry as the MCP server. This requires an
LLM — design is bring-your-own-key, Anthropic-first:

- **Engine** (`src/chat/`):
  - Settings: `ANTHROPIC_API_KEY` env var, plus `POST /api/settings/chat`
    {apiKey?, model?, ollamaBaseUrl?} persisted to a `settings` table (key
    stored locally only — this is self-hosted; still mask it in GETs).
  - `POST /api/projects/:id/chat` — SSE stream. Body {messages: [{role, content}]}.
    Runs an agent loop with `@anthropic-ai/sdk` (preinstalled by orchestrator):
    model default `claude-sonnet-5` (configurable; document `claude-haiku-4-5`
    as the budget option), system prompt = getAgentOverview content + "you are
    operating on project <id> — never ask which project", tools = the SAME
    registry the MCP server registers (refactor `registerTools(server, deps)`
    so the tool defs {name, description, zod schema, handler} are exported as
    data and BOTH the MCP server and the chat loop consume them; zod → JSON
    schema for the Anthropic tools param). Loop: stream text deltas + tool_use
    events over SSE (`event: text|tool|toolResult|done|error`), execute tool
    handlers in-process (they broadcast WS updates already — the timeline
    updates live while the agent works), feed tool_results back, max 25
    iterations, abort on client disconnect.
  - captureFrame results (images) get passed back to the model as image blocks
    so the agent can SEE its work.
  - Optional Ollama fallback (ollamaBaseUrl + model set): same loop via
    /api/chat with tool support (works with llama3.1+); if configured neither →
    endpoint returns a clear NOT_CONFIGURED error.
- **Web** (`components/chat/`): right-side chat drawer (toggle in TopBar,
  keyboard `C`): message list (markdown rendering — hand-roll basic md: bold/
  code/lists; no new deps), streaming text, collapsible tool-call chips showing
  tool name + summary result (and thumbnail when captureFrame returns images),
  input with Enter-to-send / Shift+Enter newline, stop button (aborts SSE),
  suggested prompts when empty ("Put together a rough cut", "Add captions",
  "Find the best moments"), settings gear → API key/model dialog (posts to
  settings endpoint; shows NOT_CONFIGURED guidance). Chat history persisted per
  project in the settings/chats table (last 50 messages), loaded on open.
- Scope: `apps/engine/src/chat/**`, `apps/engine/src/mcp/**` (the registerTools
  → tool-data refactor; MCP behavior must remain byte-identical — retest with
  MCP client), `apps/engine/src/db/` additive settings/chats tables,
  `apps/engine/src/index.ts` route mount, `apps/web/components/chat/**`,
  minimal TopBar diff. Verify: with a mock (no key) → NOT_CONFIGURED path;
  with key if present in env → real chat smoke test creating a text item via
  chat SSE (skip gracefully if no key available on the machine — verify the
  loop with a stubbed model call instead: inject a fake client that returns a
  scripted tool_use then end_turn, assert the item was created and SSE events
  ordered correctly).

## Agent F — Checkpoints, saves, history

All edits are already persisted (op-per-request + WS). Add explicit versioning:

- **Engine**:
  - `checkpoints` table (id `chk_<nanoid>`, project_id, version, name, doc TEXT,
    auto INTEGER, created_at). New `src/services/checkpoints.ts`.
  - Auto-checkpoint policy: in applyOps, if (ops since last checkpoint ≥ 20) or
    (last checkpoint older than 5 min AND any op since) → create auto checkpoint
    (name "Auto", auto=1) BEFORE applying. Cap: keep newest 50 auto per project
    (prune), manual ones unlimited.
  - REST: `GET /api/projects/:id/checkpoints` (list, no docs), `POST .../checkpoints`
    {name} (manual save), `POST .../checkpoints/:chkId/restore` → doc replaced,
    version bumped, WS project:update, and an auto checkpoint of the pre-restore
    state is created first (so restore is undoable); `DELETE` a checkpoint.
  - `GET /api/projects/:id/history` → recent op_log entries (op name, ts,
    version) merged with checkpoint markers, newest first, limit 100.
  - MCP tools: `saveCheckpoint({name})`, `listCheckpoints`, `restoreCheckpoint({checkpointId})`.
  - Make undo survive restarts cheaply: on engine boot, nothing to do — undo
    stays in-memory, but document that checkpoints are the durable layer.
- **Web**: History drawer (TopBar clock icon): timeline of checkpoints (manual
  starred, auto subtle) + op history entries; hover shows relative time;
  Restore button w/ confirm dialog ("current state is checkpointed first");
  "Save checkpoint" button + Ctrl+S binding (with a toast "Saved ✓"); unsaved-
  indicator not needed (everything persists live — show "All changes saved"
  status text in TopBar like Google Docs, flipping to "Saving…" while an op
  request is in flight).
- Scope: `apps/engine/src/services/checkpoints.ts` (new), minimal additive
  diffs to `services/apply-ops.ts`, `routes/projects.ts`, `db/client.ts` or
  repo (table create), `apps/engine/src/mcp/tools.ts` (3 tools — coordinate:
  Agent E is refactoring tools.ts to tool-data format; F adds tools AFTER
  E's shape if both run concurrently → to avoid conflict F is launched after E
  finishes OR F's tools go in a separate `mcp/tools-checkpoints.ts` module that
  E's registry imports — orchestrator will decide at launch), `apps/web/
  components/editor/HistoryDrawer.tsx` + TopBar minimal diff.
- Verify: curl flow — 25 ops → auto checkpoint exists; manual save; restore
  returns older doc + version bumped + WS fired; pre-restore auto checkpoint
  created; prune works (loop 60 auto checkpoints → ≤50 remain); Ctrl+S path;
  MCP tools listed and functional.
