# Connect an agent to Lyra

Lyra's editing surface is an MCP server. The browser UI and any external agent
drive the *same* timeline document: an edit made by Claude Code in your terminal
shows up live in an open Lyra tab, and vice versa. There is exactly one writer
(the engine), so the two never race.

This is a first-class way to use Lyra, not a developer escape hatch. Pick the
row that matches how you work.

| You use | Transport | Section |
| --- | --- | --- |
| Claude Code (CLI / IDE) | HTTP | [Claude Code](#claude-code) |
| Claude Desktop | stdio, one-click | [Claude Desktop](#claude-desktop-bundle) |
| Cursor, Codex, other MCP clients | stdio or HTTP | [Other clients](#other-mcp-clients) |
| Hosted Lyra (cloud) | HTTP + token | [Hosted Lyra](#hosted-lyra) |

**First call, every client:** `getAgentOverview()`, then `listSkills()`. The
overview covers the ID system, track layering, and the edit rules; the skills
carry the ordering for specific jobs. Agents that skip both produce technically
valid, visibly worse edits.

---

## Claude Code

With the engine running (`npm run dev`, which serves the engine on `:3333`):

```bash
claude mcp add --transport http lyra http://localhost:3333/mcp
```

Verify:

```bash
curl http://localhost:3333/mcp/health
# {"ok":true,"service":"lyra-mcp","transport":"streamable-http"}
```

`/mcp/health` is the one MCP path that skips auth, so it answers even when the
rest of the server would reject you — a 200 here plus failures elsewhere means
an auth problem, not a connectivity one.

---

## Claude Desktop (bundle)

Claude Desktop installs MCP servers from a `.mcpb` bundle. Build Lyra's:

```bash
npm run mcp:bundle
```

That writes `dist/lyra.mcpb`. Double-click it (or drag it into Claude Desktop →
Settings → Extensions). Desktop will ask for your **Lyra directory** — the
repository root, the folder holding `apps/` and `package.json`.

The bundle does not vendor a copy of the engine; it launches *your* install over
stdio. That matters because the MCP tools read the same SQLite database and
media folder the browser app uses. A vendored copy would quietly edit a
different set of projects than the ones you can see.

Requirements: Node 20+, and `npm install` already run in the Lyra directory.

### Manual alternative

If you would rather not use the bundle, add this to Claude Desktop's
`claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "lyra": {
      "command": "npm",
      "args": ["run", "--silent", "mcp:stdio", "-w", "engine"],
      "cwd": "/absolute/path/to/lyra"
    }
  }
}
```

On Windows, use `"command": "npm.cmd"`.

---

## Other MCP clients

**stdio** (Cursor, Codex, anything that spawns a process) — same shape as the
manual Claude Desktop config above: run `npm run mcp:stdio -w engine` with `cwd`
set to the Lyra root.

**HTTP** — point the client at `http://localhost:3333/mcp`. The transport is
stateless streamable-HTTP, so there is no session to manage.

The tool surface is identical across transports; both go through
`createMcpServer`, so there is no "stdio-only" or "HTTP-only" tool.

---

## Hosted Lyra

A cloud install is multi-user, so MCP requests must identify the user. Each
account gets a token (`lmcp_…`), shown in Settings and rotatable there.

```bash
claude mcp add --transport http lyra https://your-lyra.example/mcp \
  --header "Authorization: Bearer lmcp_your_token_here"
```

Everything the token reaches is scoped to that one account — another user's
projects return NOT_FOUND rather than being invisible-but-present. Rotate the
token from Settings if it leaks; the old one stops working immediately.

---

## Troubleshooting

**"No projects found"** — the agent has not bound a project. `listProjects()`,
then `openProject({projectId})`. With exactly one project, tools bind to it
automatically.

**Edits do not appear in the browser** — the tab is showing a different project,
or the client is pointed at a different data directory than the browser (check
`LYRA_DATA_DIR`). MCP writes broadcast over WebSocket to the project's tab only.

**Search returns `mode: "substring"`, or visual hits are weak** — the semantic
index is not usable for those assets: analysis has not finished, or the
embeddings predate the current vision model. `visionIndexStatus()` tells you
which; `reindexVision({allProjects: true})` queues the fix (it re-embeds frames
only — it does not re-transcribe). The REST equivalents are
`GET /api/projects/:id/assets/vision-index` and
`POST /api/projects/:id/assets/reindex-vision`.

**Generation returns NOT_CONFIGURED** — expected without an API key. Editing is
free and always works; generation calls a paid third-party provider. Add a key
in Settings (see `listGenProviders()` for which ones are configured).
