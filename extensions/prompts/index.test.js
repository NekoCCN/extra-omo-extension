import { afterEach, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandPrefix } from "../shared/command.js";
import promptsExtension from "./index.js";

const tempDirs = [];
async function makeAgentDir() {
  const dir = await mkdtemp(join(tmpdir(), "prompts-index-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop(), { recursive: true, force: true });
});

function createAsyncBranchReader(branch) {
  return () => {
    const pending = Promise.resolve([...branch]);
    for (const key of ["length", "findLast", "at", "slice"]) {
      Object.defineProperty(pending, key, {
        get() {
          throw Object.assign(new Error("SessionManager.getBranch() returns a Promise: await it"), { name: "SessionReadNotAwaitedError" });
        },
      });
    }
    return pending;
  };
}

function createHost({ agentDir, branch = [], spawnedBy, sessionKind = "interactive", sessionContext, mode = "rpc", hasUI = false } = {}) {
  const commands = new Map();
  const hooks = new Map();
  const hookOptions = new Map();
  const notices = [];
  promptsExtension({
    sessionKind, sessionContext,
    registerCommand: (name, spec) => commands.set(name, spec),
    on: (name, handler, options) => { hooks.set(name, handler); hookOptions.set(name, options); },
  });
  const ctx = {
    agentDir, mode, hasUI,
    sessionManager: {
      getHeader: () => ({ spawnedBy }), getBranch: createAsyncBranchReader(branch),
    },
    ui: {
      notify: (text, level) => notices.push({ text, level }),
      custom: () => { throw new Error("unexpected ui.custom call"); },
      select: () => { throw new Error("unexpected ui.select call"); },
      input: () => { throw new Error("unexpected ui.input call"); },
      editor: () => { throw new Error("unexpected ui.editor call"); },
      confirm: () => { throw new Error("unexpected ui.confirm call"); },
    },
  };
  async function command(args = "") {
    const entry = commands.get("prompts");
    expect(entry).toBeDefined();
    const before = notices.length;
    await entry.handler(args, ctx);
    return notices.slice(before);
  }
  async function rpc(request) {
    const emitted = await command(request === undefined ? "--json" : `--json ${JSON.stringify(request)}`);
    expect(emitted).toHaveLength(1);
    const [{ text, level }] = emitted;
    expect(text.startsWith(commandPrefix)).toBe(true);
    return { ...JSON.parse(text.slice(commandPrefix.length)), level };
  }
  async function promptTurn(promptText, { trigger = "prompt", preview = false, systemPrompt = "Host base prompt" } = {}) {
    const handler = hooks.get("before_agent_start");
    expect(handler).toBeDefined();
    const result = await handler({ trigger, prompt: promptText, preview, systemPrompt }, ctx);
    // Host builds userMessage in memory before before_agent_start and persists it afterward.
    if (!preview && trigger === "prompt") {
      branch.push(
        { type: "message", message: { role: "user", content: [{ type: "text", text: promptText }] } },
        { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Assistant reply" }] } },
      );
    }
    return result;
  }
  return {
    commands, hooks, hookOptions, notices, branch, ctx, command, rpc, promptTurn,
    compact: (summary = "Compacted summary") => branch.push({ type: "compaction", summary }),
  };
}

test("RPC /prompts --json manages persisted prompts.json through the machine envelope", async () => {
  const agentDir = await makeAgentDir();
  const host = createHost({ agentDir });
  expect(await host.rpc()).toEqual({
    version: 1, command: "prompts", ok: true, level: "info",
    result: { prompts: [] },
  });
  expect(existsSync(join(agentDir, "prompts.json"))).toBe(false);

  expect(await host.rpc({ action: "add", name: "brief", text: "Keep answers brief." })).toEqual({
    version: 1, command: "prompts", ok: true, level: "info",
    result: { prompt: { name: "brief", text: "Keep answers brief.", mode: "start-and-compact", enabled: false } },
  });
  expect(await host.rpc({ action: "update", name: "brief", enabled: true, mode: "always" })).toMatchObject({
    ok: true, result: { prompt: { name: "brief", mode: "always", enabled: true } }, level: "info",
  });
  expect(await host.rpc({ action: "get", name: "brief" })).toMatchObject({
    ok: true, result: { prompt: { name: "brief", text: "Keep answers brief.", mode: "always", enabled: true } },
  });
  expect(await host.rpc({ action: "remove", name: "planner", confirm: true })).toMatchObject({
    ok: false, error: { code: "unknown_prompt" }, level: "error",
  });
  expect(await host.rpc({ action: "remove", name: "brief", confirm: true })).toEqual({
    version: 1, command: "prompts", ok: true, result: { removed: "brief" }, level: "info",
  });
  expect(JSON.parse(await readFile(join(agentDir, "prompts.json"), "utf8"))).toEqual({ version: 1, prompts: [] });

  const badJson = await host.command("--json {not-json");
  expect(badJson).toHaveLength(1);
  expect(JSON.parse(badJson[0].text.slice(commandPrefix.length))).toMatchObject({
    ok: false, command: "prompts", error: { code: "invalid_arguments" },
  });
});

test.each([
  ["rpc without UI", { mode: "rpc", hasUI: false, args: "" }],
  ["rpc even with hasUI true", { mode: "rpc", hasUI: true, args: "" }],
  ["print mode without UI", { mode: "print", hasUI: false, args: "" }],
  ["unexpected positional args in TUI", { mode: "tui", hasUI: true, args: "list" }],
])("non-TUI safeguard rejects %s without loading UI or creating prompts.json", async (_label, { mode, hasUI, args }) => {
  const agentDir = await makeAgentDir();
  const host = createHost({ agentDir, mode, hasUI });
  const emitted = await host.command(args);
  expect(emitted).toHaveLength(1);
  expect(emitted[0].level).toBe("warning");
  expect(existsSync(join(agentDir, "prompts.json"))).toBe(false);
});

test("RPC and --json calls never display UI even when hasUI is true", async () => {
  const agentDir = await makeAgentDir();
  for (const opts of [{ mode: "rpc", hasUI: false }, { mode: "rpc", hasUI: true }, { mode: "tui", hasUI: true }]) {
    const host = createHost({ agentDir, ...opts });
    expect(await host.rpc({ action: "list" })).toMatchObject({ ok: true, command: "prompts" });
    expect(await host.rpc({ action: "add", name: `p-${opts.mode}-${opts.hasUI}`, text: "Keep concise." }))
      .toMatchObject({ ok: true, command: "prompts", result: { prompt: { enabled: false } } });
  }
});

test("plain TUI invocation lazily imports managePromptUi from ./ui.js", async () => {
  const agentDir = await makeAgentDir();
  let receivedCtx;
  mock.module("./ui.js", () => ({
    async managePromptUi(ctx) {
      receivedCtx = ctx;
      return "ui-opened";
    },
  }));
  const host = createHost({ agentDir, mode: "tui", hasUI: true });
  expect(await host.commands.get("prompts").handler("", host.ctx)).toBe("ui-opened");
  expect(receivedCtx).toBe(host.ctx);
  expect(host.notices).toHaveLength(0);
});

test("start-and-compact injects on first turn and first turn after compact, then stops on next turn", async () => {
  const agentDir = await makeAgentDir();
  const host = createHost({ agentDir });
  expect(host.hookOptions.get("before_agent_start")).toEqual({ previewSafe: true });

  await host.rpc({ action: "add", name: "sc", text: "USER_START_COMPACT", mode: "start-and-compact", enabled: true });
  await host.rpc({ action: "add", name: "alw", text: "USER_ALWAYS", mode: "always", enabled: true });
  await host.rpc({ action: "add", name: "off", text: "USER_DISABLED", mode: "always", enabled: false });

  const turn1 = await host.promptTurn("First turn");
  expect(turn1).toEqual({ systemPrompt: "Host base prompt\n\nUSER_START_COMPACT\n\nUSER_ALWAYS", systemPromptCache: "stable" });
  expect(turn1.systemPrompt).not.toContain("USER_DISABLED");

  expect(await host.promptTurn("Second turn")).toEqual({
    systemPrompt: "Host base prompt\n\nUSER_ALWAYS", systemPromptCache: "stable",
  });

  host.compact();
  expect(await host.promptTurn("First turn after compact")).toEqual({
    systemPrompt: "Host base prompt\n\nUSER_START_COMPACT\n\nUSER_ALWAYS", systemPromptCache: "stable",
  });
  expect(await host.promptTurn("Next turn after compact")).toEqual({
    systemPrompt: "Host base prompt\n\nUSER_ALWAYS", systemPromptCache: "stable",
  });

  await host.rpc({ action: "update", name: "alw", enabled: false });
  expect(await host.promptTurn("Only disabled prompts left")).toBeUndefined();
});

test.each([
  [
    "resumed/forked branch with prior user message does not rearm start-and-compact",
    [{ type: "message", message: { role: "user", content: [{ type: "text", text: "prior" }] } }, { type: "message", message: { role: "assistant" } }],
    false,
  ],
  [
    "resumed/forked branch with user after compaction does not rearm start-and-compact",
    [{ type: "compaction", summary: "earlier" }, { type: "message", message: { role: "user" } }, { type: "message", message: { role: "assistant" } }],
    false,
  ],
  [
    "branch ending in compaction with trailing custom_message rearms start-and-compact once",
    [{ type: "message", message: { role: "user" } }, { type: "compaction", summary: "fresh" }, { type: "custom_message", customType: "note" }],
    true,
  ],
])("%s", async (_name, initialBranch, shouldInject) => {
  const agentDir = await makeAgentDir();
  const host = createHost({ agentDir, branch: [...initialBranch] });
  await host.rpc({ action: "add", name: "once", text: "ONCE_TEXT", mode: "start-and-compact", enabled: true });

  const first = await host.promptTurn("Next prompt");
  if (shouldInject) {
    expect(first).toEqual({ systemPrompt: "Host base prompt\n\nONCE_TEXT", systemPromptCache: "stable" });
    expect(await host.promptTurn("Following prompt")).toBeUndefined();
  } else {
    expect(first).toBeUndefined();
  }
});

test("preview mirrors prompt injection without persisting journal or prompts.json and stays silent on malformed store", async () => {
  const agentDir = await makeAgentDir();
  const host = createHost({ agentDir });
  await host.rpc({ action: "add", name: "sc", text: "PREVIEW_SC", mode: "start-and-compact", enabled: true });
  const beforeDisk = await readFile(join(agentDir, "prompts.json"), "utf8");

  expect(await host.promptTurn("Preview text", { preview: true, systemPrompt: "Base" })).toEqual({
    systemPrompt: "Base\n\nPREVIEW_SC", systemPromptCache: "stable",
  });
  expect(host.branch).toHaveLength(0);
  expect(await readFile(join(agentDir, "prompts.json"), "utf8")).toBe(beforeDisk);
  expect(await host.promptTurn("Real turn 1", { systemPrompt: "Base" })).toEqual({
    systemPrompt: "Base\n\nPREVIEW_SC", systemPromptCache: "stable",
  });

  const storePath = join(agentDir, "prompts.json");
  await writeFile(storePath, "{corrupt");
  const cleanHost = createHost({ agentDir });
  expect(await cleanHost.promptTurn("Preview bad store", { preview: true })).toBeUndefined();
  expect(cleanHost.notices).toHaveLength(0);
  expect(await cleanHost.promptTurn("Live bad store")).toBeUndefined();
  expect(cleanHost.notices).toHaveLength(1);
  expect(cleanHost.notices[0].level).toBe("warning");
  expect(await readFile(storePath, "utf8")).toBe("{corrupt");
});

test("skips worker attachments, spawned sessions, and background delivery or extension turns", async () => {
  const agentDir = await makeAgentDir();
  await createHost({ agentDir }).rpc({ action: "add", name: "guard", text: "ROOT_ONLY", mode: "always", enabled: true });

  for (const workerOpts of [{ sessionKind: "worker" }, { sessionContext: { task_id: "task-123" } }]) {
    const worker = createHost({ agentDir, ...workerOpts });
    expect(worker.commands.size).toBe(0);
    expect(worker.hooks.size).toBe(0);
  }

  const spawned = createHost({ agentDir, spawnedBy: { parentSessionId: "root", taskId: "child" }, mode: "tui", hasUI: true });
  expect(await spawned.promptTurn("Child prompt")).toBeUndefined();
  expect(await spawned.command("")).toHaveLength(0);

  const root = createHost({ agentDir });
  expect(await root.promptTurn("Delivery", { trigger: "delivery" })).toBeUndefined();
  expect(await root.promptTurn("Extension", { trigger: "extension" })).toBeUndefined();
});
