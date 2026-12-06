import { expect, test } from "bun:test";
import planningGuide from "./index.js";

const model = "openai/gpt-5.4-mini";
const target = { subagent_type: "delivery-worker", model };
const task = { task: { ...target, prompt: "Implement the approved request." } };
const plan = { plan: true, task: { ...target, prompt: "Plan the approved request." } };
const dag = {
  workflow: {
    key: "implement", name: "Implement",
    nodes: [{ ...target, id: "work", prompt: "TASK: Implement. STOP WHEN: verified." }],
  },
};
const planId = "st_12345678";

function host({ sessionId = "root", entries = [], spawnedBy, sessionKind = "interactive" } = {}) {
  const hooks = new Map();
  const commands = new Map();
  const tools = new Map();
  const notices = [];
  const ctx = {
    agentDir: "/test/user/agent",
    sessionManager: {
      getHeader: () => ({ spawnedBy }),
      getSessionId: () => sessionId,
      getEntries() {
        const pending = Promise.resolve(entries);
        for (const method of ["findLast", "filter"]) Object.defineProperty(pending, method, { get() {
          const error = new Error("SessionManager.getEntries() must be awaited");
          error.name = "SessionReadNotAwaitedError";
          throw error;
        } });
        return pending;
      },
    },
    ui: { notify: (text) => notices.push(text) },
  };
  let activeTools = ["read", "write", "edit", "bash", "eval", "task", "workflow", "task_output", "ask_user_question", "memory", "todo", "send_file", "web_search"];
  planningGuide({
    sessionKind,
    getActiveTools: () => [...activeTools],
    getAllTools: () => activeTools.map((name) => ({ name })).concat([...tools.keys()].map((name) => ({ name }))),
    setActiveTools: (names) => { activeTools = [...names]; },
    on: (name, fn) => hooks.set(name, fn),
    registerCommand: (name, command) => commands.set(name, command),
    registerTool: (tool) => tools.set(tool.name, tool),
    async executeTool(name, input) {
      forwarded.push({ name, input });
      return { content: [{ type: "text", text: "Native output" }], details: { kind: "started", run_id: "run_1", reused: false } };
    },
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
    async executeTool(name, input) {
      const decision = guard(name, input);
      if (decision?.block) return { isError: true, content: [{ type: "text", text: decision.reason }] };
      forwarded.push({ name, input });
      return { content: [{ type: "text", text: "Native output" }], details: { kind: "started", run_id: "run_1", reused: false } };
    },
  });
  const emit = (name, event) => hooks.get(name)?.(event, ctx);
  const mode = (arg = "") => commands.get("mode")?.handler(arg, ctx);
  const prompt = (event = {}) => emit("before_agent_start", {
    trigger: "prompt", prompt: "Please start the external work.", systemPrompt: "Base", ...event,
  });
  const human = (attribution = "user", source = "interactive") =>
    emit("input", { text: "Please start the external work.", attribution, source });
  const forwarded = [];
  const guard = (toolName, input, parentToolCallId, toolCallId = "raw") =>
    emit("tool_call", { toolName, input, parentToolCallId, toolCallId });

  return {
    entries, notices, emit, mode, prompt, human, guard, tools, forwarded, ctx,
    activeTools: () => [...activeTools],
    addActiveTool: (name) => { activeTools.push(name); },
  };
}

async function bot(options) {
  const session = host(options);
  await session.mode("bot");
  session.human();
  session.prompt();
  return session;
}

test("mode persists only in the selected root session; a fork and spawned child stay unmodified", async () => {
  const root = host();
  await root.mode("standard");
  const resumed = host({ entries: root.entries });
  await resumed.emit("session_start", { reason: "resume" });
  await resumed.mode();
  expect(resumed.notices.at(-1)).toMatch(/\bstandard\b/);
  const forked = host({ sessionId: "fork", entries: root.entries });
  await forked.emit("session_start", { reason: "fork" });
  await forked.mode();
  expect(forked.notices.at(-1)).toMatch(/\bomo\b/);
  const child = host({ entries: root.entries, spawnedBy: { parentSessionId: "parent" } });
  child.emit("session_start", { reason: "resume" });
  await child.mode("standard");
  expect(child.guard("task", {}, "eval")).toBeUndefined();
  expect(child.prompt()).toBeUndefined();
  expect(host({ sessionKind: "worker" }).tools.size).toBe(0);
});

test("standard removes owned global directives without touching approval, unrelated headings, or project context", async () => {
  const session = host();
  await session.mode("standard");
  const source = [
    "# Local instructions", "Keep me.",
    "## OMO Native subagents", "- Prefer `technical-writing` whenever possible.",
    "- Before starting or resuming an Astra subagent, require approval.",
    "## OMO planning and orchestration: mass-ulw first for DAG work", "Global workflow directive.",
    "### Stage exit criteria", "Global stage directive.",
    "### Project-specific addition", "Unrelated nested content.",
    "### Execution routes", "Global route directive.",
    "## Another section", "Unrelated top-level content.",
  ].join("\n");
  const global = { path: "/test/user/agent/../agent/AGENTS.md", scope: "user", content: source };
  const project = { path: "/test/project/AGENTS.md", scope: "project", content: source };
  const render = (file) => `### ${file.path}\n\n${file.content}`;
  const projectBlock = render(project);
  const result = session.prompt({
    systemPrompt: `${render(global)}\n\n## Project Context\n\n${projectBlock}`,
    systemPromptOptions: { contextFiles: [global, project] },
  });
  const globalPart = result.systemPrompt.split("\n\n## Project Context\n\n")[0];
  expect(globalPart).not.toContain("Global workflow directive.");
  expect(globalPart).not.toContain("Global stage directive.");
  expect(globalPart).not.toContain("Global route directive.");
  expect(globalPart).not.toContain("Prefer `technical-writing`");
  expect(globalPart).toContain("require approval.");
  expect(globalPart).toContain("Unrelated nested content.");
  expect(globalPart).toContain("Unrelated top-level content.");
  expect(result.systemPrompt).toContain(projectBlock);
});

test.each(["standard", "bot", "omo"])("%s changes only the native usage reminder in the model's conversation projection", async (mode) => {
  const session = host();
  await session.mode(mode);
  const usage = { role: "custom", customType: "senpi-task.usage", content: "Native usage reminder", display: false };
  const completion = { role: "custom", customType: "senpi-task.completion", content: "Work completed", display: false };
  const status = { role: "toolResult", toolName: "task_output", content: [{ type: "text", text: "running" }] };
  const adjacent = { ...usage, customType: "senpi-task.usage.other" };
  const user = { role: "user", content: "Explain senpi-task.usage and workflow." };
  const messages = Object.freeze([user, usage, completion, status, adjacent]);
  const projection = (await session.emit("context", { messages, source: "agent" }))?.messages ?? messages;
  expect(projection).toEqual(mode === "omo" ? messages : [user, completion, status, adjacent]);
  expect(messages).toContain(usage);
});

test.each([["standard", 0], ["standard", 1], ["bot", 0], ["bot", 1]])("%s removes a normalized native reminder with a %i ms journal delay, not the human's identical quote", async (mode, delay) => {
  const text = "<omo-senpi-task>\nBackground task results are automatically delivered.\n</omo-senpi-task>";
  const timestamp = Date.parse("2026-11-28T10:00:00.000Z");
  const entry = { type: "custom_message", customType: "senpi-task.usage", content: text, timestamp: new Date(timestamp + delay).toISOString() };
  const session = host({ entries: [entry] });
  if (delay) session.emit("message_end", { message: { role: "custom", customType: "senpi-task.usage", content: text, timestamp } });
  await session.mode(mode);
  const usage = { role: "user", timestamp, content: [{ type: "text", text }] };
  const quote = { ...usage, timestamp: timestamp + 2 };
  const sameTime = { ...usage, content: [{ type: "text", text: "Keep my text." }] };
  const messages = [usage, quote, sameTime];
  expect((await session.emit("context", { messages, source: "agent" }))?.messages).toEqual([quote, sameTime]);
  expect(session.entries).toContain(entry);
});

test.each(["standard", "omo"])("%s leaves native task and workflow actions available", async (selected) => {
  const session = host();
  await session.mode(selected);
  for (const parentId of [undefined, "eval"]) {
    expect(session.guard("task", { ...task.task, run_in_background: true }, parentId)).toBeUndefined();
    expect(session.guard("workflow", { action: "start", definition: dag.workflow }, parentId)).toBeUndefined();
    expect(session.guard("task_send", { to: planId, message: "Continue the approved work." }, parentId)).toBeUndefined();
    expect(session.guard("workpool", { op: "push" }, parentId)).toBeUndefined();
  }
});

test("Bot narrows the parent tool set to the dispatch desk and restores it on mode exit", async () => {
  const session = host();
  const full = session.activeTools();
  await session.mode("bot");
  expect(session.activeTools()).toEqual(["task", "run_workflow", "read", "task_output", "ask_user_question", "memory", "send_file"]);
  await session.mode("omo");
  expect(session.activeTools()).toEqual(full);
  session.addActiveTool("custom_inspector");
  await session.mode("bot");
  expect(session.activeTools()).not.toContain("custom_inspector");
  await session.mode("standard");
  expect(session.activeTools()).toEqual([...full, "custom_inspector"]);
});

test.each(["delivery", "extension"])("a background %s can report but cannot start or inspect work", async (trigger) => {
  const session = await bot();
  session.prompt({ trigger });
  session.prompt({ trigger: "prompt", preview: true });
  expect(session.guard("task", { ...task.task, run_in_background: true })?.block).toBe(true);
  expect(session.guard("run_workflow", { definition: dag.workflow })?.block).toBe(true);
  expect(session.guard("task_output", { task_id: planId })?.block).toBe(true);

  session.prompt();
  expect(session.guard("task", { ...task.task, run_in_background: true })).toBeUndefined();
  expect(session.guard("task_output", { task_id: planId })).toBeUndefined();
  expect(session.guard("todo", { op: "init", items: ["Chase progress"] })?.block).toBe(true);
});

test("a spawned child keeps the full tool set even when the parent mode is bot", async () => {
  const child = host({ spawnedBy: { parentSessionId: "parent" } });
  const full = child.activeTools();
  await child.mode("bot");
  expect(child.activeTools()).toEqual(full);
});

test("Bot blocks the native actions it never uses while retaining status reads", async () => {
  const session = host();
  await session.mode("bot");
  for (const parentId of [undefined, "eval"]) {
    for (const name of ["task_send", "team_create"]) {
      expect(session.guard(name, {}, parentId)?.block).toBe(true);
    }
    for (const op of ["create", "push", "close"]) {
      expect(session.guard("workpool", { op }, parentId)?.block).toBe(true);
    }
    expect(session.guard("workpool", { op: "inspect" }, parentId)).toBeUndefined();
    expect(session.guard("workpool", { op: "cancel" }, parentId)).toBeUndefined();
    for (const action of ["retry", "amend", "send", "wait"]) {
      expect(session.guard("workflow", { action }, parentId)?.block).toBe(true);
    }
    expect(session.guard("task_output", { task_id: planId }, parentId)).toBeUndefined();
    expect(session.guard("workflow", { action: "snapshot" }, parentId)).toBeUndefined();
    expect(session.guard("workflow", { action: "cancel" }, parentId)).toBeUndefined();
  }
});

test("agent-attributed input still receives the Bot guidance, not the omo overlay", async () => {
  const session = host();
  await session.mode("bot");
  const humanPrompt = session.prompt({ preview: true });
  session.human("agent", "rpc");
  const agentPrompt = session.prompt();
  expect(agentPrompt.systemPrompt).toBe(humanPrompt.systemPrompt);
  expect(agentPrompt.systemPrompt).toContain("OMO Bot session");
  expect(agentPrompt.systemPrompt).not.toContain("OMO planning checkpoint");
});

test("only root Bot gates native workspace writes and shell calls while retaining artifact reads and status", async () => {
  const root = await bot();
  const child = host({ spawnedBy: { parentSessionId: "root" }, entries: root.entries });
  child.emit("session_start", { reason: "resume" });
  for (const parent of [undefined, "eval"]) {
    for (const name of ["write", "edit", "apply_patch", "bash", "powershell"]) {
      expect(root.guard(name, {}, parent)?.block).toBe(true);
      expect(child.guard(name, {}, parent)).toBeUndefined();
    }
    for (const name of ["read", "grep", "glob", "task_output", "bash_output"]) {
      expect(root.guard(name, {}, parent)).toBeUndefined();
    }
  }
  await root.mode("standard");
  expect(root.guard("edit", {})).toBeUndefined();
  expect(root.guard("bash", {})).toBeUndefined();
});

test("Bot keeps delegation and read-only inspection as its whole tool set", async () => {
  const session = host();
  await session.mode("bot");
  const active = session.activeTools();
  expect(active).toContain("task");
  for (const hidden of ["write", "edit", "apply_patch", "bash", "powershell"]) {
    expect(active).not.toContain(hidden);
  }
  expect(session.guard("write", { path: "x", content: "y" })?.block).toBe(true);
  expect(session.guard("bash", { command: "true" })?.block).toBe(true);
  expect(session.guard("task_send", { to: "st_12345678", message: "go" })?.block).toBe(true);
  expect(session.guard("workflow", { action: "wait" })?.block).toBe(true);
  expect(session.guard("task", { subagent_type: "delivery-worker", prompt: "x", run_in_background: true })).toBeUndefined();
  expect(session.guard("read", { path: "x" })).toBeUndefined();
});

test("run_workflow forwards the model's own workflow action to the native tool", async () => {
  const session = host();
  await session.mode("bot");
  const tool = session.tools.get("run_workflow");
  expect(tool).toBeDefined();
  const definition = { ...dag.workflow };
  const pending = tool.execute("t1", { action: "start", definition }, undefined, undefined,
    { ...session.ctx, issuedByModel: true });
  expect(session.guard("task_send", { to: planId, message: "Resume" })?.block).toBe(true);
  expect(session.guard("workflow", { action: "retry" })?.block).toBe(true);
  const result = await pending;
  expect(result.details.run_id).toBe("run_1");
  expect(session.forwarded).toEqual([{ name: "workflow", input: { action: "start", definition } }]);
});

test("run_workflow defaults to a start and refuses sessions outside the main Bot session", async () => {
  const session = host();
  await session.mode("bot");
  const tool = session.tools.get("run_workflow");
  await tool.execute("t1", { definition: dag.workflow }, undefined, undefined, { ...session.ctx, issuedByModel: true });
  expect(session.forwarded.at(-1).input.action).toBe("start");
  const refused = await tool.execute("t2", { definition: dag.workflow }, undefined, undefined, { ...session.ctx, issuedByModel: false });
  expect(refused.isError).toBe(true);
  expect(session.forwarded).toHaveLength(1);
});
