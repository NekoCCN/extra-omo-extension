import { expect, test } from "bun:test";
import planningGuide from "./index.js";

const model = "openai/gpt-5.4-mini";
const modelEntry = {
  provider: "openai", id: "gpt-5.4-mini", api: "openai-responses", baseUrl: "https://api.openai.com/v1",
};
const magpieEntry = {
  provider: "magpie", api: "openai-responses", baseUrl: "http://127.0.0.1:3425/v1",
};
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
const completion = {
  kind: "status",
  snapshot: { task_id: planId, parent_session_id: "root", status: "completed" },
};

function host({
  sessionId = "root", entries = [], spawnedBy, sessionKind = "interactive",
  available = [modelEntry], aliases = [], upstream,
} = {}) {
  const hooks = new Map();
  const commands = new Map();
  const tools = new Map();
  const notices = [];
  const calls = [];
  let next = 0;
  const ctx = {
    agentDir: "/test/user/agent",
    sessionManager: {
      getHeader: () => ({ spawnedBy }),
      getSessionId: () => sessionId,
      getEntries: () => entries,
    },
    ui: { notify: (text) => notices.push(text) },
    modelRegistry: {
      getAvailable: () => available,
      getAll: () => [...available, ...aliases],
      getUpstreamModelId: () => upstream,
    },
  };
  planningGuide({
    sessionKind,
    on: (name, fn) => hooks.set(name, fn),
    registerCommand: (name, command) => commands.set(name, command),
    registerTool: (tool) => tools.set(tool.name, tool),
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
    async executeTool(name, input, { signal } = {}) {
      await beforeNested(name);
      if (signal?.aborted || (await guard(name, input, undefined, `codemode-${++next}`))?.block) {
        return { isError: true };
      }
      calls.push({ name, input });
      return { content: [{ type: "text", text: "Native output" }], details: await native(name, input) };
    },
  });
  const emit = (name, event) => hooks.get(name)?.(event, ctx);
  const mode = (arg = "") => commands.get("mode")?.handler(arg, ctx);
  const prompt = (event = {}) => emit("before_agent_start", {
    trigger: "prompt", prompt: "Please start the external work.", systemPrompt: "Base", ...event,
  });
  const human = (attribution = "user", source = "interactive") =>
    emit("input", { text: "Please start the external work.", attribution, source });
  const guard = (toolName, input, parentToolCallId, toolCallId = "raw") =>
    emit("tool_call", { toolName, input, parentToolCallId, toolCallId });

  let native = (name) => {
    if (name === "task_output") return completion;
    if (name === "workflow") return { kind: "started", run_id: "run_1", reused: false };
    return { task_id: planId, status: "running", mode: "spawn", run_in_background: true };
  };
  let beforeNested = () => {};
  async function dispatch(args) {
    const tool = tools.get("omo_dispatch");
    if (!tool) return { isError: true };
    const id = `wrapper-${++next}`;
    let nested = 0;
    return tool.execute(id, args, undefined, undefined, {
      ...ctx,
      issuedByModel: true,
      async executeTool(name, input, { signal } = {}) {
        if (name === "workflow") return { isError: true, result: { content: ["Tool workflow not found"] } };
        await beforeNested(name);
        const nestedId = `${id}/${++nested}`;
        if (signal?.aborted || (await guard(name, input, id, nestedId))?.block) return { isError: true };
        calls.push({ name, input });
        return {
          toolCall: { id: nestedId, name, arguments: input },
          isError: false,
          result: { content: [{ type: "text", text: "Native output" }], details: await native(name, input) },
        };
      },
    });
  }
  return {
    entries, notices, emit, mode, prompt, human, guard, dispatch, calls, tools,
    native: (handler) => { native = handler; },
    beforeNested: (handler) => { beforeNested = handler; },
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
  resumed.emit("session_start", { reason: "resume" });
  await resumed.mode();
  expect(resumed.notices.at(-1)).toMatch(/\bstandard\b/);
  const forked = host({ sessionId: "fork", entries: root.entries });
  forked.emit("session_start", { reason: "fork" });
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
  const projection = session.emit("context", { messages, source: "agent" })?.messages ?? messages;
  expect(projection).toEqual(mode === "standard" ? [user, completion, status, adjacent] : messages);
  expect(messages).toContain(usage);
});

test.each([0, 1])("standard removes a normalized native reminder with a %i ms journal delay, not the human's identical quote", async (delay) => {
  const text = "<omo-senpi-task>\nBackground task results are automatically delivered.\n</omo-senpi-task>";
  const timestamp = Date.parse("2026-11-28T10:00:00.000Z");
  const entry = { type: "custom_message", customType: "senpi-task.usage", content: text, timestamp: new Date(timestamp + delay).toISOString() };
  const session = host({ entries: [entry] });
  if (delay) session.emit("message_end", { message: { role: "custom", customType: "senpi-task.usage", content: text, timestamp } });
  await session.mode("standard");
  const usage = { role: "user", timestamp, content: [{ type: "text", text }] };
  const quote = { ...usage, timestamp: timestamp + 2 };
  const sameTime = { ...usage, content: [{ type: "text", text: "Keep my text." }] };
  const messages = [usage, quote, sameTime];
  expect(session.emit("context", { messages, source: "agent" })?.messages).toEqual([quote, sameTime]);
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

test("Bot blocks native launches at both direct and nested boundaries while retaining status", async () => {
  const session = host();
  await session.mode("bot");
  for (const parentId of [undefined, "eval"]) {
    for (const name of ["task", "task_send", "team_create"]) {
      expect(session.guard(name, {}, parentId)?.block).toBe(true);
    }
    for (const op of ["create", "push", "close"]) {
      expect(session.guard("workpool", { op }, parentId)?.block).toBe(true);
    }
    expect(session.guard("workpool", { op: "inspect" }, parentId)).toBeUndefined();
    expect(session.guard("workpool", { op: "cancel" }, parentId)).toBeUndefined();
    for (const action of ["start", "retry", "amend", "send"]) {
      expect(session.guard("workflow", { action }, parentId)?.block).toBe(true);
    }
    expect(session.guard("task_output", { task_id: planId }, parentId)).toBeUndefined();
    expect(session.guard("workflow", { action: "snapshot" }, parentId)).toBeUndefined();
    expect(session.guard("workflow", { action: "cancel" }, parentId)).toBeUndefined();
    for (const options of [{}, { detach: true }, { detach: false }]) {
      const decision = session.guard("workflow", { action: "wait", ...options }, parentId);
      expect(decision?.block).toBe(true);
    }
  }
});

test("Bot ordinary chat and agent-attributed input do not dispatch or authorize a fresh worker", async () => {
  const session = await bot();
  const humanPrompt = session.prompt({ preview: true });
  session.human("agent", "rpc");
  const agentPrompt = session.prompt();
  expect(agentPrompt.systemPrompt).toBe(humanPrompt.systemPrompt);
  expect((await session.dispatch(task)).isError).toBe(true);
  expect(session.calls).toEqual([]);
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

test.each([
  ["single background task", task, { name: "task", input: { ...task.task, run_in_background: true } }],
  ["nonblocking workflow", dag, { name: "workflow", input: { action: "start", definition: dag.workflow } }],
])("Bot dispatches a %s through the native tool without waiting for completion", async (_label, args, nativeCall) => {
  const session = await bot();
  expect((await session.dispatch(args)).isError).not.toBe(true);
  expect(session.calls).toEqual([nativeCall]);
});

test.each([
  [{ task: { ...task.task, tasks: [task.task] } }],
  [{ task: { ...task.task, model: "anthropic/claude-fable-5" } }],
  [{ task: { ...task.task, model: undefined } }],
  [{ task: { ...task.task, subagent_type: "escalation" } }],
  [{ workflow: { ...dag.workflow, nodes: [...dag.workflow.nodes, { id: "unknown", category: "quick", prompt: "Do work." }] } }],
])("Bot refuses batches and any route without a proven non-Astra pin: %j", async (args) => {
  const session = await bot();
  expect((await session.dispatch(args)).isError).toBe(true);
  expect(session.calls).toEqual([]);
});

test.each([
  { available: [] },
  { available: [{ ...modelEntry, baseUrl: "https://example.org/v1" }] },
  { upstream: "some-other-model" },
  { aliases: [{ ...modelEntry, provider: "proxy", id: model }] },
])("Bot refuses pins whose registry lookup does not prove an unambiguous direct route: %j", async (options) => {
  const session = await bot(options);
  expect((await session.dispatch(task)).isError).toBe(true);
  expect(session.calls).toEqual([]);
});

test.each([
  ["nekoccapi/gpt-6.2-sol", true],
  ["nekoccapi/gpt-6.1-terra", true],
  ["nekoccapi/muse-spark-1.3", true],
  ["nekoccapi/muse-spark-1.3-contributor", true],
  ["nekoccapi/muse-ember-1.0", true],
  ["nekoccapi/muse-spark-1.2-contributor", false],
  ["auto", false],
])("Bot admits only known Magpie targets, even when another target is in the registry: %s", async (id, permitted) => {
  const session = await bot({ available: [{ ...magpieEntry, id }] });
  const pinned = { ...task.task, model: `magpie/${id}` };
  const result = await session.dispatch({ task: pinned });
  expect(result.isError === true).toBe(!permitted);
  expect(session.calls).toEqual(permitted ? [{ name: "task", input: { ...pinned, run_in_background: true } }] : []);
});

test.each([task, dag])("handoff starts only once using the actual completed native planning ID: %j", async (work) => {
  const session = await bot();
  await session.dispatch(plan);
  session.prompt({ trigger: "delivery" });
  expect((await session.dispatch({ ...work, after_task_id: "st_unrelated" })).isError).toBe(true);
  expect((await session.dispatch(work)).isError).toBe(true);
  const args = { ...work, after_task_id: planId };
  const outcomes = await Promise.all([session.dispatch(args), session.dispatch(args)]);
  expect(outcomes.filter((result) => !result.isError)).toHaveLength(1);
  expect(session.calls.map(({ name }) => name)).toEqual(["task", "task_output", work.task ? "task" : "workflow"]);
  expect(session.calls[1].input).toEqual({ task_id: planId, mode: "status" });
});

test.each([
  ["human RPC", (session) => session.human("user", "rpc")],
  ["human extension answer", (session) => session.human("user", "extension")],
  ["mode switch", async (session) => { await session.mode("standard"); await session.mode("bot"); }],
])("%s invalidates both direct and DAG handoffs, even as a status check resolves", async (_label, invalidate) => {
  const session = await bot();
  await session.dispatch(plan);
  const observed = Promise.withResolvers();
  const release = Promise.withResolvers();
  session.native(async (name) => {
    if (name !== "task_output") throw Error("Stale work reached native launch");
    observed.resolve();
    await release.promise;
    return completion;
  });
  const inFlight = session.dispatch({ ...dag, after_task_id: planId });
  await Promise.race([observed.promise, inFlight]);
  await invalidate(session);
  release.resolve();
  expect((await inFlight).isError).toBe(true);
  expect((await session.dispatch({ ...task, after_task_id: planId })).isError).toBe(true);
  expect(session.calls.map(({ name }) => name)).toEqual(["task", "task_output"]);
});

test.each([
  [{ kind: "no_progress", task_id: planId, status: "completed" }],
  [{ ...completion, snapshot: { ...completion.snapshot, status: "running" } }],
  [{ ...completion, snapshot: { ...completion.snapshot, parent_session_id: "different" } }],
])("handoff refuses ambiguous, unfinished, or foreign native status: %j", async (status) => {
  const session = await bot();
  await session.dispatch(plan);
  session.native(() => status);
  expect((await session.dispatch({ ...dag, after_task_id: planId })).isError).toBe(true);
  expect(session.calls.map(({ name }) => name)).toEqual(["task", "task_output"]);
});

test("a queued plan receipt arriving after human input cannot be used for unattended handoff", async () => {
  const session = await bot();
  const observed = Promise.withResolvers();
  const release = Promise.withResolvers();
  session.native(async () => {
    observed.resolve();
    await release.promise;
    return { task_id: planId, status: "pending", mode: "spawn", run_in_background: true };
  });
  const starting = session.dispatch(plan);
  await Promise.race([observed.promise, starting]);
  session.human();
  release.resolve();
  await starting;
  expect((await session.dispatch({ ...dag, after_task_id: planId })).isError).toBe(true);
  expect(session.calls.map(({ name }) => name)).toEqual(["task"]);
});

test("fresh human requests can start unrelated tasks without reviving the stale planning ticket", async () => {
  const session = await bot();
  await session.dispatch(plan);
  session.human();
  session.prompt();
  expect((await session.dispatch({ ...task, after_task_id: planId })).isError).toBe(true);
  expect((await session.dispatch({ ...dag, after_task_id: planId })).isError).toBe(true);
  expect((await session.dispatch({ task: { ...task.task, prompt: "Handle a new unrelated request." } })).isError).not.toBe(true);
  expect(session.calls.map(({ name }) => name)).toEqual(["task", "task"]);
});

test("the Bot launch permit cannot be reused by another parent or after human input", async () => {
  const session = await bot();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  session.beforeNested(async () => { entered.resolve(); await release.promise; });
  const dispatch = session.dispatch(task);
  await Promise.race([entered.promise, dispatch]);
  expect(session.guard("task", { ...task.task, run_in_background: true }, "eval")?.block).toBe(true);
  session.human();
  release.resolve();
  expect((await dispatch).isError).toBe(true);
  expect(session.calls).toEqual([]);
});
