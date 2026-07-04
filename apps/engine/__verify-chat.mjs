/* Wave 7 Agent E verification. Assumes engine running on PORT (env). */
import WebSocket from "ws";

const PORT = process.env.PORT || "3411";
const BASE = `http://localhost:${PORT}`;
let pass = 0,
  fail = 0;
const ok = (c, m) => {
  if (c) { pass++; console.log("  PASS", m); }
  else { fail++; console.log("  FAIL", m); }
};

async function rpc(method, params, id = 1) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await res.text();
  // Streamable HTTP may reply as SSE; extract the data: JSON line.
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  const json = line ? line.slice(5).trim() : text;
  return JSON.parse(json);
}

async function main() {
  console.log("== MCP regression ==");
  const init = await rpc("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "verify", version: "1" },
  });
  ok(init.result?.serverInfo?.name === "lyra", "initialize → server lyra");

  const list = await rpc("tools/list", {}, 2);
  const tools = list.result?.tools ?? [];
  const names = tools.map((t) => t.name);
  console.log("  tool count:", tools.length);
  ok(tools.length >= 30, `tools/list count ${tools.length} >= 30`);
  ok(names.includes("addText"), "addText present");
  ok(names.includes("context"), "context present");
  ok(names.includes("browsePresets"), "browsePresets present");
  const hasCheckpoints = names.includes("saveCheckpoint");
  console.log("  checkpoint tools present:", hasCheckpoints);

  // Create a project via REST for the tests.
  const proj = await (
    await fetch(`${BASE}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "verify" }),
    })
  ).json();
  const projectId = proj.project?.id ?? proj.id;
  ok(!!projectId, `created project ${projectId}`);

  // MCP addText via tools/call.
  const call = await rpc(
    "tools/call",
    { name: "addText", arguments: { projectId, text: "MCP hi", start: 0, end: 2 } },
    3,
  );
  const callText = call.result?.content?.[0]?.text ?? "";
  ok(!call.result?.isError && /version/.test(callText), "MCP addText succeeded");

  // MCP context.
  const ctx = await rpc("tools/call", { name: "context", arguments: { projectId } }, 4);
  ok(!ctx.result?.isError, "MCP context ok");

  // MCP browsePresets.
  const bp = await rpc("tools/call", { name: "browsePresets", arguments: {} }, 5);
  ok(!bp.result?.isError && /categories/.test(bp.result?.content?.[0]?.text ?? ""), "browsePresets ok");

  console.log("== NOT_CONFIGURED path (stub off) ==");
  if (process.env.LYRA_CHAT_STUB === "1") {
    console.log("  (skipped — stub is ON this run)");
  }

  console.log("== Chat SSE loop (stubbed model) ==");
  // Subscribe to WS to capture broadcast source kind.
  const wsEvents = [];
  const ws = new WebSocket(`${BASE.replace("http", "ws")}/ws?projectId=${projectId}`);
  ws.on("message", (d) => {
    try {
      const m = JSON.parse(d.toString());
      if (m.type === "project:update") wsEvents.push(m);
    } catch {}
  });
  await new Promise((res, rej) => {
    ws.on("open", res);
    ws.on("error", rej);
    setTimeout(res, 1500);
  });
  // Small settle so the room subscription is registered server-side.
  await new Promise((r) => setTimeout(r, 300));

  const evOrder = [];
  const res = await fetch(`${BASE}/api/projects/${projectId}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "add a title" }] }),
  });
  ok(res.ok, `chat SSE responded ${res.status}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const events = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) !== -1) {
      const frame = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const evLine = frame.split("\n").find((l) => l.startsWith("event:"));
      const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
      if (evLine) {
        const name = evLine.slice(6).trim();
        evOrder.push(name);
        if (dataLine) events.push({ name, data: JSON.parse(dataLine.slice(5).trim()) });
      }
    }
  }
  console.log("  SSE event order:", evOrder.join(" "));
  ok(evOrder.includes("text"), "got text event");
  ok(evOrder.includes("tool"), "got tool event");
  ok(evOrder.includes("toolResult"), "got toolResult event");
  ok(evOrder[evOrder.length - 1] === "done", "last event is done");
  const iText = evOrder.indexOf("text");
  const iTool = evOrder.indexOf("tool");
  const iRes = evOrder.indexOf("toolResult");
  ok(iText < iTool && iTool < iRes, "order text < tool < toolResult");
  const toolEv = events.find((e) => e.name === "tool");
  ok(toolEv?.data?.name === "addText", "tool was addText");

  // Give WS a moment.
  await new Promise((r) => setTimeout(r, 800));
  console.log("  wsEvents captured:", wsEvents.length, "sources:", JSON.stringify(wsEvents.map((m) => m.source)));
  const chatBroadcast = wsEvents.find((m) => m.source?.kind === "chat");
  ok(!!chatBroadcast, "WS broadcast carried source kind 'chat'");

  // Verify the item was created in the project.
  const after = await (await fetch(`${BASE}/api/projects/${projectId}`)).json();
  const items = (after.project?.tracks ?? []).flatMap((t) => t.items);
  const hasChatText = items.some(
    (it) => it.type === "text" && it.text === (process.env.LYRA_CHAT_STUB_TEXT || "Hello from chat"),
  );
  ok(hasChatText, "text item created by chat loop");

  // History persisted.
  const hist = await (await fetch(`${BASE}/api/projects/${projectId}/chat/history`)).json();
  ok((hist.messages ?? []).length >= 2, `chat history persisted (${hist.messages?.length} msgs)`);
  const roles = hist.messages.map((m) => m.role);
  ok(roles.includes("user") && roles.includes("assistant"), "history has user + assistant turns");

  ws.close();
  console.log(`\n== ${pass} passed, ${fail} failed ==`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("VERIFY ERROR", e);
  process.exit(2);
});
