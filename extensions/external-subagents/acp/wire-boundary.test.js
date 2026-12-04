import { expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineAcpAdapter } from "./adapter.js";

function peerAdapter(body, { protocolVersion = 1, ...options } = {}) {
  const code = `
const readline = require("node:readline");
const send = (...frames) => process.stdout.write(frames.map(frame => JSON.stringify({jsonrpc:"2.0", ...frame})).join("\\n") + "\\n");
const reply = (id, result) => ({id, result});
const update = (update, sessionId = "s") => ({method:"session/update", params:{sessionId, update}});
const text = (text) => update({sessionUpdate:"agent_message_chunk", content:{type:"text", text}});
const tool = (sessionUpdate, toolCallId, fields = {}) => update({sessionUpdate, toolCallId, ...fields});
const permissions = [
  {optionId:"always", name:"Allow always", kind:"allow_always"},
  {optionId:"reject", name:"Reject this time", kind:"reject_once"},
  {optionId:"once", name:"Allow this time", kind:"allow_once"}
];
const ask = (id, sessionId = "s", options = permissions) => ({id, method:"session/request_permission", params:{
  sessionId, options, toolCall:{toolCallId:"write-1", title:"write_file", kind:"edit", rawInput:{token:"fixture-private"}}
}});
const outcome = (message) => {
  const receipt = message.result?.outcome;
  if (receipt?.outcome === "selected" && typeof receipt.optionId === "string") return receipt.optionId;
  if (receipt?.outcome === "cancelled" && !Object.hasOwn(receipt, "optionId")) return "cancelled";
  return "invalid";
};
${body}
readline.createInterface({input:process.stdin}).on("line", line => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send(reply(m.id, {protocolVersion:${protocolVersion}}));
  else if (m.method === "session/new") {
    if (typeof created === "function") created(m);
    else send(reply(m.id, {sessionId:"s"}));
  } else if (m.method === "session/close") send(reply(m.id, {}));
  else handle(m);
});`;
  return defineAcpAdapter({
    command: process.execPath, args: ["-e", code], protocolVersion,
    requestTimeoutMs: 400, turnTimeoutMs: 1200, shutdownTimeoutMs: 50, ...options,
  });
}

function openPeer(body, options) {
  return peerAdapter(body, options).open({ cwd: process.cwd() });
}

test("v1 ignores assistant text after its prompt response in the same stdout write", async () => {
  const instance = await openPeer(`
function handle(m) {
  if (m.method === "session/prompt") send(text("finished"),
    reply(m.id, {stopReason:"end_turn"}), text("outside the turn"));
}`);
  const events = [];
  try {
    const answer = await instance.run({ prompt: "fixture", emit: event => events.push(event) });
    expect({ answer, events }).toEqual({ answer: "finished", events: [{ type: "text", text: "finished" }] });
  } finally {
    await instance.dispose();
  }
});

test.each([1, 2])("v%i ordinary prompt is not on a total-turn timer", async (protocolVersion) => {
  const instance = await openPeer(`
function handle(m) {
  if (m.method !== "session/prompt") return;
  if (${protocolVersion} === 2) send(reply(m.id, {messageId:"user"}),
    update({sessionUpdate:"state_update", state:"running", background:[]}),
    update({sessionUpdate:"user_message", messageId:"user"}));
  setTimeout(() => {
    if (${protocolVersion} === 1) send(text("finished"), reply(m.id, {stopReason:"end_turn"}));
    else send(update({sessionUpdate:"agent_message_chunk", messageId:"assistant", content:{type:"text", text:"finished"}}),
      update({sessionUpdate:"state_update", state:"idle", stopReason:"end_turn", background:[]}));
  }, 550);
}`, { protocolVersion, turnTimeoutMs: undefined });
  try {
    const timer = spyOn(globalThis, "setTimeout");
    let result;
    let scheduled;
    try {
      result = instance.run({ prompt: "fixture" });
      scheduled = timer.mock.calls.map(([, delay]) => delay);
    } finally {
      timer.mockRestore();
    }
    // The 400ms transport budget still applies to short control RPCs/writes;
    // neither the old 300s turn timer nor its transport twin may be armed.
    await expect(result).resolves.toBe("finished");
    expect(scheduled).toEqual(protocolVersion === 1 ? [400] : [400, 400]);
  } finally {
    await instance.dispose();
  }
});

test.each(["setup-recovered", "setup-still-lost", "prompt-lost"])("reconnect is bounded and never replays a submitted prompt (%s)", async (scenario) => {
  const dir = await mkdtemp(join(tmpdir(), "acp-reconnect-"));
  let instance;
  try {
    const tracePath = join(dir, "trace");
    const adapter = peerAdapter(`
const fs = require("node:fs");
const trace = ${JSON.stringify(tracePath)};
const scenario = ${JSON.stringify(scenario)};
function created(m) {
  const first = !fs.existsSync(trace);
  fs.appendFileSync(trace, "session\\n");
  if (scenario === "setup-still-lost" || (first && scenario === "setup-recovered")) process.exit(1);
  send(reply(m.id,{sessionId:"s"}));
}
function handle(m) {
  if (m.method !== "session/prompt") return;
  fs.appendFileSync(trace, "prompt\\n");
  if (scenario === "prompt-lost") process.exit(1);
  send(text("completed after reconnect"),reply(m.id,{stopReason:"end_turn"}));
}`, { turnTimeoutMs: undefined });
    if (scenario === "setup-still-lost") {
      await expect(adapter.open({ cwd: dir })).rejects.toMatchObject({ code: "ACP_TRANSPORT_LOST" });
    } else {
      instance = await adapter.open({ cwd: dir });
      const turn = instance.run({ prompt: "fixture" });
      if (scenario === "prompt-lost") {
        await expect(turn).rejects.toMatchObject({ code: "ACP_TRANSPORT_LOST", message: expect.stringContaining("may have executed tools") });
      } else {
        await expect(turn).resolves.toBe("completed after reconnect");
      }
    }
    expect(await readFile(tracePath, "utf8")).toBe({
      "setup-recovered": "session\nsession\nprompt\n", "setup-still-lost": "session\nsession\n", "prompt-lost": "session\nprompt\n",
    }[scenario]);
  } finally {
    await instance?.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test.each([
  ["agy", ["\n⚠", "\uFE0F Verifi", "cation Required\n"], true],
  ["agy", ["Verification Required", " is the report heading."], false],
  ["generic", ["⚠ Verification Required"], false],
])("AGY verification banner is not task output (%s, %j)", async (backend, chunks, blocked) => {
  const instance = await openPeer(`
function handle(m) {
  if (m.method === "session/prompt") send(...${JSON.stringify(chunks)}.map(text), reply(m.id, {stopReason:"end_turn"}));
}`, { backend });
  try {
    const events = [];
    const run = instance.run({ prompt: "fixture", emit: event => events.push(event) });
    if (blocked) {
      await expect(run).rejects.toMatchObject({ code: "ACP_VERIFICATION_REQUIRED" });
      expect(events).toEqual([]);
    } else {
      expect(await run).toBe(chunks.join(""));
      expect(events.map(event => event.text).join("")).toBe(chunks.join(""));
    }
  } finally {
    await instance.dispose();
  }
});

test.each([
  { name: "opted in", policy: "auto-approve", options: "permissions", session: "s", wire: "once" },
  { name: "other session", policy: "auto-approve", options: "permissions", session: "other", wire: "cancelled" },
  { name: "only persistent grant offered", policy: "auto-approve", options: "permissions.slice(0, 2)", session: "s", wire: "cancelled", denied: true },
  { name: "ambiguous option ID", policy: "auto-approve", options: "[...permissions, {...permissions[0], optionId:'once'}]", session: "s", wire: "cancelled", denied: true },
  { name: "explicit deny despite peer success", policy: "deny", options: "permissions", session: "s", wire: "cancelled", denied: true },
  { name: "standing grant preferred even when single-use appears first", policy: "always-approve", options: "permissions.toReversed()", session: "s", wire: "always" },
  { name: "standing grant without single-use", policy: "always-approve", options: "permissions.slice(0, 2)", session: "s", wire: "always" },
  { name: "standing grant falls back to advertised single-use", policy: "always-approve", options: "permissions.slice(1)", session: "s", wire: "once" },
  { name: "standing policy refuses reject-only options", policy: "always-approve", options: "[permissions[1]]", session: "s", wire: "cancelled", denied: true },
  { name: "standing policy refuses a different session", policy: "always-approve", options: "permissions", session: "other", wire: "cancelled" },
  { name: "standing policy refuses ambiguous IDs even after an allow", policy: "always-approve", options: "[...permissions, {...permissions[1], optionId:'always'}]", session: "s", wire: "cancelled", denied: true },
  { name: "standing policy refuses malformed options even with valid single-use", policy: "always-approve", options: "[...permissions, {optionId:'broken'}]", session: "s", wire: "cancelled", denied: true },
])("v1 permission policy: $name", async ({ policy, options, session, wire, denied }) => {
  const instance = await openPeer(`
let prompt;
function handle(m) {
  if (m.method === "session/prompt") {
    prompt = m.id;
    send(ask("approval", ${JSON.stringify(session)}, ${options}));
  } else if (m.id === "approval") send(text("wire:" + outcome(m)), reply(prompt, {stopReason:"end_turn"}));
}`, { permissionPolicy: policy });
  try {
    const events = [];
    const run = instance.run({ prompt: "fixture", emit: (event) => events.push(event) });
    if (denied) await expect(run).rejects.toMatchObject({ code: "ACP_PERMISSION_DENIED" });
    else expect(await run).toBe(`wire:${wire}`);
    expect(events).toEqual([{ type: "text", text: `wire:${wire}` }]);
  } finally {
    await instance.dispose();
  }
});

test("a misspelled permission policy fails closed before opening a peer", () => {
  expect(() => peerAdapter("", { permissionPolicy: "always_allow" })).toThrow(TypeError);
});

test("a verification probe cannot grant standing permission", async () => {
  const adapter = peerAdapter(`
let prompt;
function handle(m) {
  if (m.method === "session/prompt") {
    prompt = m.id;
    send(ask("probe"));
  } else if (m.id === "probe") {
    if (outcome(m) === "cancelled") send({id:prompt, error:{code:-32000, message:"fixture"}});
    else send(text("unexpected-grant"), reply(prompt, {stopReason:"end_turn"}));
  }
}`, { permissionPolicy: "always-approve" });
  expect(await adapter.probe({ cwd: process.cwd(), verify: true })).toMatchObject({
    stage: "verify", errorCode: -32000, verification: "failed",
  });
});

test.each(["empty", "rpc-error"])("v1 default deny returns the redacted denial instead of %s", async (terminal) => {
  const instance = await openPeer(`
let prompt;
function handle(m) {
  if (m.method === "session/prompt") {
    prompt = m.id;
    send(ask("approval"));
  } else if (m.id === "approval") {
    if (outcome(m) !== "cancelled") process.exit(4);
    if (${terminal === "empty"}) send(reply(prompt, {stopReason:"end_turn"}));
    else send({id:prompt, error:{code:-32603, message:"fixture-private"}});
  }
}`);
  try {
    const error = await instance.run({ prompt: "fixture" }).catch((failure) => failure);
    expect(error.code).toBe("ACP_PERMISSION_DENIED");
    expect(error.message).toMatch(/^\[ACP_PERMISSION_DENIED\] backend=generic stage=prompt: /u);
    expect(error.message).not.toContain("fixture-private");
  } finally {
    await instance.dispose();
  }
});

test.each(["auto-approve", "always-approve"])("v1 %s never grants before a prompt, from malformed requests, or after the wire response", async (permissionPolicy) => {
  const instance = await openPeer(`
const received = {};
let prompt;
function created(m) { send(ask("outside"), tool("tool_call", "setup", {status:"pending"}), reply(m.id, {sessionId:"s"})); }
function handle(m) {
  if (m.method === "session/prompt") {
    if (m.params.prompt[0].text === "first") {
      prompt = m.id;
      const malformed = ask("malformed");
      delete malformed.params.toolCall;
      send(malformed);
    } else if (m.params.prompt[0].text === "second") {
      const answer = () => send(text(JSON.stringify(received)), reply(m.id, {stopReason:"end_turn"}));
      if (Object.hasOwn(received, "late")) answer();
      else onLate = answer;
    }
  } else if (m.id === "outside" || m.id === "late" || m.id === "malformed") {
    received[m.id] = outcome(m);
    if (m.id === "malformed") send(text("first"), reply(prompt, {stopReason:"end_turn"}),
      tool("tool_call", "late", {name:"wrong_turn", status:"pending"}), ask("late"));
    if (m.id === "late") onLate?.();
  }
}
let onLate;`, { permissionPolicy });
  try {
    const events = [];
    expect(await instance.run({ prompt: "first", emit: (event) => events.push(event) })).toBe("first");
    expect(JSON.parse(await instance.followUp({ prompt: "second" }))).toEqual({
      outside: "cancelled", malformed: "cancelled", late: "cancelled",
    });
    expect(events).toEqual([{ type: "text", text: "first" }]);
  } finally {
    await instance.dispose();
  }
});

test.each(["auto-approve", "always-approve"])("v1 %s discards grants and tool updates after the turn aborts", async (permissionPolicy) => {
  const instance = await openPeer(`
let prompt;
function handle(m) {
  if (m.method === "session/prompt") {
    prompt = m.id;
    send(text("ready"), tool("tool_call", "same-batch", {status:"pending"}));
  } else if (m.method === "session/cancel") send(tool("tool_call", "after-cancel", {status:"completed"}), ask("late"));
  else if (m.id === "late") send(reply(prompt, {stopReason:outcome(m) === "cancelled" ? "cancelled" : "end_turn"}));
}`, { permissionPolicy, turnTimeoutMs: undefined });
  const controller = new AbortController();
  const events = [];
  try {
    await expect(instance.run({
      prompt: "fixture", signal: controller.signal, emit: (event) => {
        events.push(event);
        controller.abort();
      },
    })).rejects.toMatchObject({ code: "ACP_CANCELLED" });
    expect(events).toEqual([{ type: "text", text: "ready" }]);
  } finally {
    await instance.dispose();
  }
});

test.each([
  { background: [], permissionPolicy: "auto-approve" },
  { background: null, permissionPolicy: "auto-approve" },
  { background: [], permissionPolicy: "always-approve" },
  { background: null, permissionPolicy: "always-approve" },
])("v2 never guesses ownership of permissions or tools (%j)", async ({ background, permissionPolicy }) => {
  const instance = await openPeer(`
const decisions = new Map();
const permission = (id) => ({id, method:"session/request_permission", params:{
  sessionId:"s", title:"Allow operation", subject:{type:"tool_call", toolCall:{toolCallId:"ambiguous", name:"write_file"}}, options:permissions
}});
function handle(m) {
  if (m.method === "session/prompt") {
    send(permission("before"), reply(m.id, {messageId:"u"}),
      update({sessionUpdate:"user_message", messageId:"u", content:[]}),
      update({sessionUpdate:"state_update", state:"running", background:${JSON.stringify(background)}}),
      tool("tool_call", "ambiguous", {name:"write_file", status:"pending"}), permission("during"));
  } else if (m.id === "before" || m.id === "during") {
    decisions.set(m.id, outcome(m));
    if (decisions.size !== 2) return;
    send(update({sessionUpdate:"agent_message_chunk", messageId:"a", content:{type:"text", text:decisions.get("before") + "/" + decisions.get("during")}}),
      update({sessionUpdate:"state_update", state:"idle", stopReason:"end_turn", background:${JSON.stringify(background)}}));
  }
}`, { protocolVersion: 2, permissionPolicy });
  try {
    const events = [];
    expect(await instance.run({ prompt: "fixture", emit: (event) => events.push(event) })).toBe("cancelled/cancelled");
    expect(events).toEqual([{ type: "text", text: "cancelled/cancelled" }]);
  } finally {
    await instance.dispose();
  }
});

test("v1 projects real, deduplicated tool updates without free-form payloads", async () => {
  const instance = await openPeer(`
const hidden = {path:"/home/fixture/.secret", arguments:["--token", "fixture-private"]};
const content = [
  {type:"content", content:{type:"text", text:"fixture-private"}},
  {type:"content", content:{type:"text", text:"/home/fixture/.secret"}},
  {type:"diff", path:hidden.path, oldText:"fixture-private", newText:"changed"},
  {type:"terminal", terminalId:"fixture-private"},
  {type:"content", content:{type:"raw-secret-type", text:"fixture-private"}}
];
function handle(m) {
  if (m.method !== "session/prompt") return;
  send(
    update({sessionUpdate:"tool_call", toolCallId:"foreign", status:"completed"}, "another-session"),
    tool("tool_call", "../private/path", {status:"pending"}),
    tool("tool_call", "a".repeat(129), {status:"pending"}),
    tool("tool_call", "call-1", {name:"custom.Tool", title:"Custom Tool", kind:"other", status:"pending", rawInput:hidden}),
    tool("tool_call_update", "call-1", {title:"run --token fixture-private", status:"pending", rawOutput:hidden}),
    tool("tool_call_update", "call-1", {status:"in_progress", rawOutput:hidden}),
    tool("tool_call_update", "call-1", {status:"completed", content, locations:[{path:hidden.path}], summary:"fixture-private"}),
    tool("tool_call_update", "call-1", {status:"completed", content, rawOutput:"not-a-new-event"}),
    tool("tool_call_update", "call-2", {name:"/private/tool", title:"inspect private-input.txt", kind:"search", status:"failed", content:[{type:"fixture-private"}]}),
    tool("tool_call", "call-3", {name:"Key", title:"literal-secret-token", kind:"fake-kind", status:"fake-status"}),
    text("finished"),
    reply(m.id, {stopReason:"end_turn"})
  );
}`, { permissionPolicy: "deny" });
  const events = [];
  try {
    expect(await instance.run({ prompt: "fixture", emit: (event) => events.push(event) })).toBe("finished");
    const ids = [events[0]?.toolCallId, events[3]?.toolCallId, events[4]?.toolCallId];
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(["call-1", "call-2", "call-3"]).not.toContain(id);
    const common = { type: "tool", toolCallId: ids[0], name: "custom.Tool", title: "Custom Tool", kind: "other" };
    expect(events).toEqual([
      { ...common, status: "pending" },
      { ...common, status: "in_progress" },
      { ...common, status: "completed", summary: "2 text blocks, 1 diff, 1 terminal" },
      { type: "tool", toolCallId: ids[1], kind: "search", status: "failed" },
      { type: "tool", toolCallId: ids[2] },
      { type: "text", text: "finished" },
    ]);
  } finally {
    await instance.dispose();
  }
});

test("v1 never exposes peer identifiers or credential-shaped names and titles", async () => {
  const instance = await openPeer(`
const id = "ghp_FixtureSecretABCDEF012345678901234";
const name = "sk-proj-fixture-secret-1234567890";
function handle(m) {
  if (m.method !== "session/prompt") return;
  send(
    tool("tool_call", id, {name, title:name, kind:"execute", status:"pending"}),
    tool("tool_call_update", id, {name:"git." + id, status:"in_progress"}),
    tool("tool_call_update", id, {name:"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.fixture", status:"completed"}),
    tool("tool_call", "ordinary-id", {name:"get_secret_metadata", title:"Get Secret Metadata", status:"pending"}),
    text("finished"), reply(m.id, {stopReason:"end_turn"})
  );
}`);
  const events = [];
  try {
    expect(await instance.run({ prompt: "fixture", emit: (event) => events.push(event) })).toBe("finished");
    const toolCallId = events[0]?.toolCallId;
    expect(toolCallId).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u);
    expect(JSON.stringify(events)).not.toMatch(/ghp_|sk-proj-|eyJhbGci|ordinary-id/u);
    expect(events).toEqual([
      { type: "tool", toolCallId, kind: "execute", status: "pending" },
      { type: "tool", toolCallId, kind: "execute", status: "in_progress" },
      { type: "tool", toolCallId, kind: "execute", status: "completed" },
      { type: "tool", toolCallId: events[3]?.toolCallId, name: "get_secret_metadata", title: "Get Secret Metadata", status: "pending" },
      { type: "text", text: "finished" },
    ]);
  } finally {
    await instance.dispose();
  }
});

test("v1 keeps generic read/write and other action labels on unnamed AGY notifications", async () => {
  const instance = await openPeer(`
function handle(m) {
  if (m.method !== "session/prompt") return;
  send(
    tool("tool_call", "read", {kind:"read", status:"pending"}),
    tool("tool_call_update", "read", {title:"Reading /private/fixture.csv", status:"in_progress"}),
    tool("tool_call", "write", {title:"Writing: /private/fixture.md", kind:"edit", status:"in_progress"}),
    tool("tool_call_update", "write", {status:"completed"}),
    tool("tool_call", "edit", {title:"Editing /private/fixture.md", kind:"edit"}),
    tool("tool_call", "search", {title:"Searching for fixture-secret", kind:"other"}),
    tool("tool_call", "run", {title:"Running command --token fixture-secret", kind:"execute"}),
    tool("tool_call", "fetch", {title:"Fetching https://example.invalid/fixture-secret"}),
    tool("tool_call", "not-prefix", {title:"ReadingBad fixture-secret", kind:"read"}),
    tool("tool_call", "conflict", {title:"Writing /private/fixture.md", kind:"read"}),
    tool("tool_call", "explicit", {title:"Reading /private/fixture.csv", name:"custom.inspect", kind:"read"}),
    tool("tool_call", "renamed", {title:"Reading /private/fixture.csv"}),
    tool("tool_call_update", "renamed", {name:"custom.inspect", title:"Custom Inspect", kind:"read"}),
    tool("tool_call", "kind-late", {title:"Writing /private/fixture.csv"}),
    tool("tool_call_update", "kind-late", {kind:"read"}),
    text("finished"), reply(m.id, {stopReason:"end_turn"})
  );
}`, { backend: "agy" });
  const events = [];
  try {
    expect(await instance.run({ prompt: "fixture", emit: (event) => events.push(event) })).toBe("finished");
    const tools = events.filter((event) => event.type === "tool");
    expect(tools[0]?.toolCallId).toBe(tools[1]?.toolCallId);
    expect(tools[2]?.toolCallId).toBe(tools[3]?.toolCallId);
    expect(tools[1]?.toolCallId).not.toBe(tools[3]?.toolCallId);
    expect(tools.map(({ type, toolCallId, ...fields }) => fields)).toEqual([
      { kind: "read", status: "pending" },
      { name: "read", title: "Reading", kind: "read", status: "in_progress" },
      { name: "write", title: "Writing", kind: "edit", status: "in_progress" },
      { name: "write", title: "Writing", kind: "edit", status: "completed" },
      { name: "edit", title: "Editing", kind: "edit" },
      { name: "search", title: "Searching", kind: "other" },
      { name: "run", title: "Running", kind: "execute" },
      { name: "fetch", title: "Fetching" },
      { kind: "read" },
      { kind: "read" },
      { name: "custom.inspect", kind: "read" },
      { name: "read", title: "Reading" },
      { name: "custom.inspect", title: "Custom Inspect", kind: "read" },
      { name: "write", title: "Writing" },
      { kind: "read" },
    ]);
    expect(JSON.stringify(tools)).not.toMatch(/private|fixture-secret|--token|example\.invalid/u);
  } finally {
    await instance.dispose();
  }
});

test.each(["completed", "failed"])("v1 keeps %s terminal and fills a missing summary from a later statusless update", async (terminal) => {
  const instance = await openPeer(`
const id = "peer-id";
const stale = [{type:"terminal", terminalId:"should-not-be-counted"}];
const content = [{type:"content", content:{type:"text", text:"not forwarded"}}];
function handle(m) {
  if (m.method !== "session/prompt") return;
  send(
    tool("tool_call", id, {status:"in_progress"}),
    tool("tool_call_update", id, {status:${JSON.stringify(terminal)}}),
    tool("tool_call_update", id, {status:"pending", content:stale}),
    tool("tool_call_update", id, {status:"in_progress", content:stale}),
    tool("tool_call_update", id, {status:${JSON.stringify(terminal === "completed" ? "failed" : "completed")}, content:stale}),
    tool("tool_call_update", id, {content}),
    tool("tool_call_update", id, {content:stale}),
    text("finished"), reply(m.id, {stopReason:"end_turn"})
  );
}`);
  const events = [];
  try {
    expect(await instance.run({ prompt: "fixture", emit: (event) => events.push(event) })).toBe("finished");
    const tool = { type: "tool", toolCallId: events[0]?.toolCallId };
    expect(events).toEqual([
      { ...tool, status: "in_progress" },
      { ...tool, status: terminal },
      { ...tool, status: terminal, summary: "1 text block" },
      { type: "text", text: "finished" },
    ]);
  } finally {
    await instance.dispose();
  }
});

test("v1 bounds the tool stream and gives each prompt a fresh budget", async () => {
  const instance = await openPeer(`
function handle(m) {
  if (m.method !== "session/prompt") return;
  const calls = Array.from({length: 512}, (_, index) => tool("tool_call", "bounded-" + index, {status:"pending"}));
  calls[0].params.update.content = Array.from({length: 150}, () => ({type:"diff", path:"/private", newText:"secret"}));
  send(...calls, text("finished"), reply(m.id, {stopReason:"end_turn"}));
}`);
  const events = [];
  const seen = new Set();
  try {
    for (const run of [instance.run, instance.followUp]) {
      events.length = 0;
      expect(await run({ prompt: "fixture", emit: (event) => events.push(event) })).toBe("finished");
      expect(events).toHaveLength(257);
      expect(events[0]).toMatchObject({ type: "tool", status: "pending", summary: "First 64 items: 64 diffs" });
      expect(events.at(-2)).toMatchObject({ type: "tool", status: "pending" });
      for (const event of events.slice(0, -1)) seen.add(event.toolCallId);
      expect(events.at(-1)).toEqual({ type: "text", text: "finished" });
    }
    expect(seen.size).toBe(512);
  } finally {
    await instance.dispose();
  }
});
