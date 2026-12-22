import { modePrompt } from "./mode-prompt.js";
import { expect, test } from "bun:test";
import planningGuide from "./index.js";

function session({ pinned, entries = [], executeTool } = {}) {
  const hooks = new Map(), commands = new Map(), tools = new Map();
  let receipt;
  const original = ["read", "web_search", "task", "bash", "eval", "tool_search", "mcp_edit"];
  let active = [...original];
  const ctx = {
    sessionManager: { getSessionId: () => "root", getHeader: () => ({}), getEntries: async () => entries },
    ui: { notify: text => { receipt = JSON.parse(text.slice("OMO_EXT_V1 ".length)); } },
  };
  planningGuide({
    sessionKind: "interactive",
    executeTool,
    on: (name, fn) => hooks.set(name, fn),
    registerCommand: (name, command) => commands.set(name, command),
    registerTool(tool) { tools.set(tool.name, tool); if (!tool.exposure || tool.exposure === "direct") active.push(tool.name); },
    getActiveTools: () => [...active],
    getAllTools: () => [...original, "memory", ...tools.keys()].map(name => ({ name })),
    setActiveTools(names) { active = [...names]; },
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
  }, { env: { OMO_RESTRICTED_SESSION_MODE: pinned } });
  const emit = (name, event) => hooks.get(name)?.(event, ctx);
  return {
    entries, original, tools, ctx, emit, active: () => active,
    async mode(value, collaboration) {
      await commands.get("mode").handler(`--json ${JSON.stringify({ value, collaboration })}`, ctx);
      return receipt;
    },
    gate: (toolName, input = {}, parentToolCallId) => emit("tool_call", { toolName, input, parentToolCallId }),
    prompt: (systemPrompt = "Project rules", preview = false) => emit("before_agent_start", { systemPrompt, trigger: "prompt", preview })?.systemPrompt,
    promote(name) { active.push(name); emit("tool_activated", { toolNames: [name] }); },
  };
}

test("standard removes mode guidance on switch, preview and reopening an old Plan journal", async () => {
  const a = session();
  const guided = a.prompt();
  expect(guided).toContain("## OMO planning checkpoint");
  await a.mode("standard");
  expect(a.prompt(guided, true)).toBe("Project rules");
  expect(a.prompt()).toBe("Project rules");
  expect(a.active()).toEqual(a.original);
  expect((await a.mode("standard", "plan")).ok).toBe(false);
  const reopened = session({ entries: [{ type: "custom", customType: "planning-guide.mode",
    data: { sessionId: "root", mode: "standard", collaboration: "plan" } }] });
  await reopened.emit("session_start", {});
  expect(reopened.prompt()).toBe("Project rules");
  await reopened.mode("bot");
  const bot = reopened.prompt();
  expect(bot).toContain("## OMO Bot session");
  await reopened.mode("standard");
  expect(reopened.prompt(bot)).toBe("Project rules");
  expect(reopened.active()).toEqual(a.original);
});

test.each(["bot", "omo", "chat", "senpi", "pure", "purechat", "liner"])("%s cannot acquire standard collaboration through a mode option", async value => {
  const a = session();
  expect((await a.mode(value, "plan")).ok).toBe(false);
  expect(a.entries).toEqual([]);
});

test("standard drops the native reload instructions, not RPC limits or project text", async () => {
  const a = session();
  await a.mode("standard");
  const header = "\n\n## Applying omo config changes\n\n";
  const rpc = "This session is driven by an RPC client, which has no slash commands and no terminal keyboard shortcuts, so never tell the user to type a command or press a key from the senpi terminal UI.";
  const reload = " Saved edits to omo config (omo.json / omo.jsonc: categories, agents, model profiles) hot-reload by themselves once this session is idle with no subagent or DAG run in flight. Tasks started with the `task` tool after that reload use the new settings; a task already running keeps the model it started with. A client that needs the change at once opens a new session.";
  expect(a.prompt("Project rules" + header + rpc + reload)).toBe("Project rules\n\n" + rpc);
  const systemPrompt = "Project rules" + header + rpc + reload;
  expect(modePrompt({ systemPrompt, prompt: "编辑 omo.jsonc" }, undefined, "standard", "full")).toBe(systemPrompt);
  const app = "This session runs in the OmO app, which has no slash commands and no terminal keyboard shortcuts, so never tell the user to type a command or press a key from the senpi terminal UI.";
  const common = reload.slice(0, reload.indexOf(" A client"));
  expect(a.prompt("Project rules" + header + app + common + " The user needs no other step; the app's \"Reload runtime settings\" control only re-reads the values it displays. To use a changed per-task model, start a new task (or a new thread) after the reload instead of resuming one that already ran.")).toBe("Project rules\n\n" + app);
  const project = "Project rules" + header + "Never publish.";
  expect(a.prompt(project)).toBe(project);
  await a.mode("omo");
  expect(a.prompt("Project rules" + header + rpc + reload)).toContain(reload);
});

test("Bot rejects discovery, stale handles, and late activation; exit restores the previous ceiling", async () => {
  const a = session();
  await a.emit("session_start", {});
  expect(a.active()).not.toContain("run_workflow");
  await a.mode("bot");
  expect(a.active()).toEqual(["task", "run_workflow", "read"]);
  a.promote("mcp_edit");
  expect(a.active()).not.toContain("mcp_edit");
  for (const name of ["tool_search", "mcp_edit", "eval", "memory", "thread_send", "unknown"]) {
    expect(a.gate(name, {}, "cached")?.block).toBe(true);
  }
  await a.mode("standard");
  expect(a.active()).toEqual(a.original);
  expect(a.gate("run_workflow")?.block).toBe(true);
});

test("only the exact in-flight workflow invocation may forward a start", async () => {
  let release;
  const a = session({ async executeTool(name, args) {
    await new Promise(resolve => { release = resolve; });
    const block = a.gate(name, structuredClone(args));
    if (block) return block;
    return { content: [{ type: "text", text: "native rejection" }], details: { code: "invalid" }, isError: true };
  } });
  await a.mode("bot");
  const result = a.tools.get("run_workflow").execute("valid", { action: "start" }, undefined, undefined,
    { ...a.ctx, issuedByModel: true });
  expect(a.gate("workflow", { action: "start" }, "other")?.block).toBe(true);
  expect(a.gate("workflow", { action: "start" })?.block).toBe(true);
  release();
  expect(await result).toEqual({ content: [{ type: "text", text: "native rejection" }], details: { code: "invalid" }, isError: true });
  expect(a.gate("workflow", { action: "start" }, "valid")?.block).toBe(true);
});

test.each(["chat", "purechat"])("%s blocks late model calls outside the native read list", async pinned => {
  const a = session({ pinned });
  for (const name of ["tool_search", "mcp_edit", "task", "eval", "apply_patch", "bash"]) {
    expect(a.gate(name, {}, "cached")?.block).toBe(true);
  }
  for (const name of ["request_user_input", "ask_user_question"]) expect(a.gate(name)).toBeUndefined();
  expect(a.gate("read")).toBeUndefined();
  expect(a.gate("web_search")).toBeUndefined();
});

test("Standard trims native presentation only, not project instructions or custom prompts", () => {
  const systemPrompt = "This is OmO, a coding agent session in the user's workspace. You carry the user's goal to a finished, verified result: they hand you a problem and come back to find it solved.\n\n## Intent Gate\n\nTell the user what you understood in one or two sentences, then start working:\n\nI read this as [what you take the user to want], so that [what it is for].\n\nSay it once per request: at once when the request stands on its own, and after that first look when its meaning depends on what it points at. Name any assumption your reading rests on.\n\nRead the request as written.\n\n## Reporting\n\nAbout every five tool calls while work is ongoing, report what has changed: an item closed, a finding changed the picture, you decided something for the user, an obstacle changed the route. Say what it means for what they asked, with the concrete detail such as the file or the cause. While nothing has changed, send nothing. An update does not end the turn: while work remains that you can do now, the next tool call goes in the same response.\n\nTreat the final answer carefully.\n\n## Limits\n\nKeep approvals.\n\n## User Instructions\n\nTell the user what you understood in one or two sentences, then start working:\n\nI read this as [what you take the user to want], so that [what it is for].\n\nSay it once per request: at once when the request stands on its own, and after that first look when its meaning depends on what it points at. Name any assumption your reading rests on.\n\n";
  const run = (mode, options = {}) => modePrompt({ systemPrompt, systemPromptOptions: options }, undefined, mode, "full");
  expect(run("standard").match(/I read this as/g)).toHaveLength(1);
  expect(run("standard")).not.toContain("About every five");
  expect(run("standard")).toContain("Keep approvals.");
  expect(run("standard", { customPrompt: systemPrompt })).toBe(systemPrompt);
  expect(run("omo")).toContain(systemPrompt);
});
