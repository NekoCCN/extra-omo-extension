import { afterAll, beforeAll, expect, onTestFinished, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, watch } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { stageOverlay } from "./stage.js";

const source = process.env.OMO_EXTERNAL_SUBAGENTS_TEST_SOURCE;
const pinned = source === undefined ? test.skip : test;
const paragraphBatch = ["first", "second", "third"].map((name) => `${name} paragraph ${name.repeat(750)} ends.`).join("\n\n") + "\n";

let overlayRoot;
let overlay;
beforeAll(async () => {
  if (source === undefined) return;
  overlayRoot = await mkdtemp(join(tmpdir(), "omo-acp-rpc-stage-"));
  overlay = await stageOverlay(source, join(overlayRoot, "overlay"));
}, 120_000);
afterAll(async () => {
  if (overlayRoot) await rm(overlayRoot, { recursive: true, force: true });
});

const peer = String.raw`
  import { appendFileSync, watchFile, unwatchFile } from "node:fs";
  import { createInterface } from "node:readline";
  const send = row => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...row }) + "\n");
  const sessionId = "foreign-session-secret";
  const update = data => send({ method: "session/update", params: { sessionId, update: data } });
  const chunk = text => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const tool = (id, name, kind, title = "/private/peer-tool-title") => update({ sessionUpdate: "tool_call", toolCallId: id, name, kind,
    status: "pending", title, rawInput: { command: "raw-command-secret" },
    locations: [{ path: "/private/peer-tool-path" }] });
  const end = (id, status) => update({ sessionUpdate: "tool_call_update", toolCallId: id, status,
    rawOutput: "raw-result-secret", content: status === "completed" ? [{ type: "content", content: { type: "text", text: "raw-payload-secret" } }] : [] });
  let activePrompt;
  createInterface({ input: process.stdin }).on("line", line => {
    const msg = JSON.parse(line);
    const reply = result => send({ id: msg.id, result });
    switch (msg.method) {
      case "initialize": return reply({ protocolVersion: 1 });
      case "session/new": return reply({ sessionId });
      case "session/cancel":
        appendFileSync("peer-events", "cancel\n");
        return send({ id: activePrompt, result: { stopReason: "cancelled" } });
      case "session/prompt": {
        const prompt = msg.params.prompt[0].text;
        if (prompt.includes("hold-until-cancel")) {
          activePrompt = msg.id;
          appendFileSync("peer-events", "prompt\n");
          return;
        }
        if (prompt.includes("fail-after-dispatch")) {
          appendFileSync("peer-events", "prompt\n");
          return send({ id: msg.id, error: { code: -32603, message: "Local fixture failed after dispatch" } });
        }
        if (!prompt.includes("category-append-secret")) {
          chunk("Follow-up response.");
          return reply({ stopReason: "end_turn" });
        }
        chunk("Progress token=sk-");
        chunk("split_secret_value at /private/");
        chunk("peer-location\n");
        chunk("-----BEGIN PRIVATE KEY-----\n");
        chunk("pem-body-secret\n-----END PRIVATE KEY-----\n");
        chunk("start of long line " + "x".repeat(20_000) + " beyond-display-limit\n" + ${JSON.stringify(paragraphBatch)});
        const fence = String.fromCharCode(96).repeat(3);
        chunk(fence + "js\n");
        chunk("const continuity = true;\n");
        chunk(fence + "\n");
        update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thought-secret" } });
        tool("foreign-read-id", undefined, "other", "Read /private/peer-tool-title");
        update({ sessionUpdate: "tool_call_update", toolCallId: "foreign-read-id",
          status: "in_progress", kind: "read", title: "Read /private/peer-tool-title" });
        tool("foreign-write-id", "write_file", "edit");
        tool("foreign-pending-id", "scan_workspace", "other");
        chunk("Progress ready.\n");
        watchFile("release", { interval: 25 }, stat => {
          if (!stat.size) return;
          unwatchFile("release");
          end("foreign-write-id", "failed");
          end("foreign-read-id", "completed");
          end("foreign-read-id", "completed");
          chunk("Terminal answer.");
          reply({ stopReason: "end_turn" });
        });
      }
    }
  });
`;

function watchReady(directory, file = "ready") {
  const signal = AbortSignal.timeout(8_000);
  return new Promise((resolve, reject) => {
    const watcher = watch(directory, { signal }, check);
    watcher.on("error", reject);
    signal.addEventListener("abort", () => reject(new Error(`Native fixture did not write ${file}`)), { once: true });
    function check() {
      if (existsSync(join(directory, file))) {
        watcher.close();
        resolve();
      }
    }
    check();
  });
}

async function nativeTaskFixture({ backend = "generic", resultText = "raw-payload-secret", disabledBackends } = {}) {
  const root = await mkdtemp(join(tmpdir(), "omo-acp-transcript-"));
  const agent = join(root, ".omo", "agent");
  const cwd = join(root, "project");
  const webBucket = `project-${createHash("sha256").update(cwd).digest("hex").slice(0, 12)}`;
  const state = join(agent, "projects", webBucket, "senpi-task");
  const manifest = join(root, "manifest.json");
  const extension = join(root, "qa.mjs");
  const adapter = join(root, "adapter.mjs");
  const legacy = join(root, "legacy.mjs");
  const script = join(root, "peer.mjs");
  let runtime;
  onTestFinished(async () => {
    if (runtime && runtime.exitCode === null) runtime.kill("SIGKILL");
    await runtime?.exited;
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([mkdir(agent, { recursive: true }), mkdir(cwd)]);
  const json = (path, value) => writeFile(path, JSON.stringify(value));
  await Promise.all([
    json(manifest, { version: 1, roles: { "external-acp": adapter, "external-legacy": legacy },
      disabledBackends,
      categoryBindings: { "deep-low": { backend: "external-acp", model: null } } }),
    json(join(root, ".omo/omo.json"), {
      agents: { "external-acp": { description: "Fixture ACP" }, "external-legacy": { description: "Fixture non-ACP" } },
      categories: { "deep-low": { prompt_append: "category-append-secret" } } }),
    json(join(agent, "settings.json"), { defaultProvider: "fixture", defaultModel: "local-test" }),
    json(join(agent, "models.json"), { providers: { fixture: {
      baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "unused-local-fixture",
      models: [{ id: "local-test", name: "Local fixture", contextWindow: 131072, maxTokens: 2048 }],
    } } }),
    writeFile(script, peer.replace('"raw-payload-secret"', () => JSON.stringify(resultText))),
    writeFile(adapter, `
      import { defineAcpAdapter } from ${JSON.stringify(new URL("./acp/adapter.js", import.meta.url).href)};
      export const { adapterVersion, open } = defineAcpAdapter({
        command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(script)}],
        backend: ${JSON.stringify(backend)},
        requestTimeoutMs: 2_000, turnTimeoutMs: 12_000, shutdownTimeoutMs: 200
      });
    `),
    // Adapter v2 is not evidence of an ACP wire connection.
    writeFile(legacy, `export const adapterVersion = 2;
      export const open = async () => ({ run: async () => "Non-ACP adapter answer." });`),
    writeFile(extension, `
      import { writeFileSync } from "node:fs";
      import { join } from "node:path";
      export default pi => pi.registerCommand("child-transcript-test", {
        description: "Exercise the real Native task tool",
        handler: async (args, ctx) => {
          const { name, input } = JSON.parse(args);
          const result = await pi.executeTool(name, input, {
            activateInactiveTool: true,
            onUpdate: partial => {
              if (name === "task" && partial.details?.lastAssistantLine?.includes("Progress ready.")) {
                writeFileSync(join(ctx.cwd, "ready"), ctx.sessionManager.getSessionId());
              }
            },
          });
          ctx.ui.notify("TRANSCRIPT_TEST " + JSON.stringify(result), "info");
        }
      });
    `),
  ]);
  runtime = Bun.spawn([process.execPath, join(overlay, "bin/omo.js"), "--mode", "rpc", "--no-session",
    "--no-approve", "--extension", extension], {
    cwd,
    env: { HOME: root, USERPROFILE: root, PATH: process.env.PATH, TMPDIR: root, TMP: root, TEMP: root,
      APPDATA: join(root, "appdata"), LOCALAPPDATA: join(root, "local"), OMO_CODING_AGENT_DIR: agent,
      XDG_CACHE_HOME: join(root, "cache"), XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"),
      ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec } : {}),
      OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest, DO_NOT_TRACK: "1" },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const stderr = new Response(runtime.stderr).text();
  const stream = createInterface({ input: Readable.fromWeb(runtime.stdout) });
  const lines = stream[Symbol.asyncIterator]();
  // Keep launcher startup time outside the live-progress deadline.
  runtime.stdin.write(`${JSON.stringify({ type: "get_state", id: "fixture-ready" })}\n`);
  runtime.stdin.flush();
  for (;;) {
    const { value: line, done } = await lines.next();
    if (done) throw new Error(`OMO RPC exited before readiness: ${await stderr}`);
    if (!line.startsWith("{")) continue;
    const row = JSON.parse(line);
    if (row.type !== "response" || row.id !== "fixture-ready") continue;
    expect(row.success).toBe(true);
    break;
  }
  let requestId = 0;
  async function call(name, input) {
    const id = String(++requestId);
    runtime.stdin.write(`${JSON.stringify({ type: "prompt", id,
      message: `/child-transcript-test ${JSON.stringify({ name, input })}` })}\n`);
    runtime.stdin.flush();
    let result;
    for (;;) {
      const { value: line, done } = await lines.next();
      if (done) break;
      if (!line.startsWith("{")) continue;
      const row = JSON.parse(line);
      if (typeof row.message === "string" && row.message.startsWith("TRANSCRIPT_TEST ")) {
        result = JSON.parse(row.message.slice(16));
      }
      if (row.type === "response" && row.id === id) {
        expect(row).toMatchObject({ success: true });
        expect(result).toBeDefined();
        return result;
      }
    }
    throw new Error(`OMO RPC exited during ${name}: ${await stderr}`);
  }
  async function record() {
    const dir = join(state, "tasks");
    const records = await readdir(dir);
    expect(records).toHaveLength(1);
    return JSON.parse(await readFile(join(dir, records[0]), "utf8"));
  }
  return { cwd, state, call, record };
}

async function readJournal(state, task) {
  const dir = join(state, "children", task.task_id, "sessions", task.task_id);
  const journals = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  expect(journals).toHaveLength(1);
  const raw = await readFile(join(dir, journals[0]), "utf8");
  const [header, ...rows] = raw.trimEnd().split("\n").map(JSON.parse);
  return { header, messages: rows.filter((row) => row.type === "message").map((row) => row.message), raw };
}

pinned("a native ACP journal preserves live paragraphs and correlated safe terminal tool summaries", async () => {
  const { cwd, state, call, record } = await nativeTaskFixture();
  const ready = watchReady(cwd);
  const run = call("task", { category: "deep-low", execution_mode: "in-process",
    prompt: 'Caller task; password="caller-private-value".' });
  const running = run.then(() => { throw new Error("Task ended before the live transcript check"); });
  try {
    await Promise.race([ready, running]);
    const live = await record();
    const owner = await readFile(join(cwd, "ready"), "utf8");
    expect(live).toMatchObject({ status: "running", parent_session_id: owner, root_session_id: owner });
    expect(live.child_session_id).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu);
    expect(live.host_session).toBeUndefined();
    const journal = await readJournal(state, live);
    expect(journal.header).toMatchObject({ type: "session", version: 3, id: live.child_session_id, cwd,
      spawnedBy: { parentSessionId: owner, rootSessionId: owner, taskId: live.task_id } });
    expect(journal.messages[0]).toMatchObject({ role: "user", content: "Caller task; password=[redacted]." });
    expect(journal.messages.filter((message) => message.role === "toolResult")).toEqual([]);
    const calls = journal.messages.flatMap((message) => message.role === "assistant"
      ? message.content.filter((part) => part.type === "toolCall") : []);
    expect(calls.map(({ name }) => name)).toEqual(["read", "write", "scan_workspace"]);
    for (const { id, arguments: args } of calls) {
      expect(id).toMatch(/^tool-[a-f0-9]{24}-[1-9]\d{0,2}$/u);
      expect(args ?? {}).toEqual({});
    }
    expect(new Set(calls.map(({ id }) => id)).size).toBe(3);
    expect(journal.raw).toContain("Progress ready.");
    expect(journal.raw).toContain("start of long line");
    expect(journal.raw).not.toContain("beyond-display-limit");
    expect(journal.raw).not.toContain("Terminal answer.");
    const liveText = journal.messages.filter((message) => message.role === "assistant")
      .flatMap((message) => message.content).filter((part) => part.type === "text").map((part) => part.text).join("");
    expect(journal.messages.flatMap((message) => message.role === "assistant" ? message.content : [])
      .some((part) => part.type === "text" && part.text.includes("```js\nconst continuity = true;\n```"))).toBe(true);

    await writeFile(join(cwd, "release"), "release");
    await run;
    const terminal = await record();
    expect(terminal).toMatchObject({ status: "completed", child_session_id: live.child_session_id });
    const finished = await readJournal(state, terminal);
    expect(finished.header).toEqual(journal.header);
    const results = finished.messages.filter((message) => message.role === "toolResult");
    const receipts = results.map(({ toolCallId, toolName, isError, content }) => ({ toolCallId, toolName, isError, content }));
    expect({ completeLiveBatch: liveText.includes(paragraphBatch), receipts }).toEqual({ completeLiveBatch: true, receipts: [
      { toolCallId: calls[1].id, toolName: "write", isError: true, content: [{ type: "text", text: "Failed" }] },
      { toolCallId: calls[0].id, toolName: "read", isError: false, content: [{ type: "text", text: "Completed · 1 text block" }] },
    ] });
    expect(finished.messages.filter((message) => message.role === "assistant")
      .flatMap((message) => message.content).filter((part) => part.type === "toolCall")).toEqual(calls);
    expect(finished.raw.match(/Progress ready\./gu)).toHaveLength(1);
    expect(finished.raw.match(/Terminal answer\./gu)).toHaveLength(1);
    expect(finished.raw).not.toMatch(/caller-private-value|category-append-secret|split_secret_value|peer-location|pem-body-secret|thought-secret|foreign-|raw-(?:command|result|payload)-secret|peer-tool-(?:path|title)|\/private\//u);
    const fallback = await call("task_output", { task_id: terminal.task_id, mode: "full" });
    expect(JSON.stringify(fallback)).toContain("tool[error]: write");
    const followUp = await call("task_send", { to: terminal.task_id, message: "Second turn." });
    expect(followUp.details).toMatchObject({ kind: "revived", task_id: terminal.task_id });
    const deadline = Date.now() + 8_000;
    let continued;
    do {
      continued = await record();
      if (continued.status === "completed" && continued.notification.run_epoch > terminal.notification.run_epoch) break;
      await Bun.sleep(25);
    } while (Date.now() < deadline);
    const next = await call("task_output", { task_id: terminal.task_id, mode: "full" });
    expect(JSON.stringify(next)).toContain("Follow-up response.");
    expect(continued).toMatchObject({ status: "completed", child_session_id: terminal.child_session_id,
      notification: { run_epoch: terminal.notification.run_epoch + 1 } });
  } finally {
    await writeFile(join(cwd, "release"), "release");
    await run.catch(() => undefined);
  }
}, 60_000);

pinned("a structured ACP terminal result reaches the native journal without raw payloads", async () => {
  const { cwd, state, call, record } = await nativeTaskFixture({
    backend: "agy", resultText: "Structured tool result; password=fixture-password.",
  });
  const ready = watchReady(cwd);
  const run = call("task", { category: "deep-low", execution_mode: "in-process", prompt: "Read the fixture." });
  try {
    await Promise.race([ready, run.then(() => { throw new Error("Task ended before tool progress"); })]);
    await writeFile(join(cwd, "release"), "release");
    await run;
    const journal = await readJournal(state, await record());
    const read = journal.messages.flatMap(message => message.role === "assistant" ? message.content : [])
      .find(block => block.type === "toolCall" && block.name === "read");
    expect(journal.messages.find(message => message.role === "toolResult" && message.toolCallId === read?.id))
      .toMatchObject({ toolName: "read", isError: false, content: [{ type: "text", text: "Structured tool result; password=[redacted]" }] });
    expect(journal.raw).not.toMatch(/fixture-password|raw-result-secret|raw-command-secret/u);
  } finally {
    await writeFile(join(cwd, "release"), "release");
    await run.catch(() => {});
  }
});

pinned("an external adapter without an ACP wire retains the flattened native task output", async () => {
  const { call, record } = await nativeTaskFixture();
  await call("task", { subagent_type: "external-legacy", execution_mode: "in-process", prompt: "Legacy task." });
  const terminal = await record();
  expect(terminal).toMatchObject({ status: "completed", final_response: "Non-ACP adapter answer." });
  expect(terminal.child_session_id).toBeUndefined();
  const fallback = await call("task_output", { task_id: terminal.task_id, mode: "full" });
  expect(JSON.stringify(fallback)).toContain("assistant: Non-ACP adapter answer.");
}, 45_000);

pinned("a disabled backend rejects direct and category-bound native dispatch before sending a prompt", async () => {
  const { cwd, call } = await nativeTaskFixture({ disabledBackends: { "external-acp": true } });
  for (const target of [{ subagent_type: "external-acp" }, { category: "deep-low" }]) {
    const outcome = await call("task", { ...target, execution_mode: "in-process", prompt: "fail-after-dispatch" });
    expect(JSON.stringify(outcome)).toMatch(/external-acp[^"]*disabled|disabled[^"]*external-acp/iu);
    expect(existsSync(join(cwd, "peer-events"))).toBe(false);
  }
}, 45_000);

for (const route of ["direct", "dag"]) pinned(`real staged ${route} cancellation reaches the ACP peer once`, async () => {
  const { cwd, call, record } = await nativeTaskFixture();
  const prompt = "TASK: hold-until-cancel. STOP WHEN cancelled.";
  const node = { id: "hold", subagent_type: "external-acp", prompt };
  const { details } = route === "dag"
    ? await call("workflow", { action: "start", definition: { key: "cancel-probe", name: "Cancel probe", nodes: [node] } })
    : await call("task", { subagent_type: node.subagent_type, prompt, run_in_background: true });
  await watchReady(cwd, "peer-events");
  const live = await record();
  expect(live.status).toBe("running");
  const outcome = route === "dag"
    ? await call("workflow", { action: "cancel", run_id: details.run_id })
    : await call("task_cancel", { task_id: live.task_id });
  expect(outcome.details.kind).toBe("cancelled");
  const terminal = await record();
  expect(terminal.status).toBe("cancelled");
  expect(terminal.error_message ?? "").not.toMatch(/unconfirmed|not confirmed/i);
  expect(await readFile(join(cwd, "peer-events"), "utf8")).toBe("prompt\ncancel\n");
}, 45_000);

pinned("a failed staged ACP DAG turn is not replayed or turned into native fallback", async () => {
  const { cwd, call, record } = await nativeTaskFixture();
  const { details } = await call("workflow", { action: "start", definition: { key: "fail-probe", name: "Failure probe", nodes: [
    { id: "fail", subagent_type: "external-acp", prompt: "TASK: fail-after-dispatch. STOP WHEN failed." },
  ] } });
  expect(details.kind).toBe("started");
  const result = await call("workflow", { action: "wait", run_id: details.run_id, detach: false });
  expect(result.details.result.snapshot.status).toBe("failed");
  const failure = await record();
  expect(failure).toMatchObject({ status: "error", model: "external-task/external-acp", failure_kind: "child-prompt-failed" });
  expect(failure.error_message).toMatch(/^\[ACP_[A-Z_]+\]/);
  expect(await readFile(join(cwd, "peer-events"), "utf8")).toBe("prompt\n");
}, 45_000);
