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

test("standard collaboration is opt-in, stable on preview and cleared by an explicit standard selection", async () => {
  const a = session();
  await a.mode("standard");
  const normal = a.prompt();
  expect(normal).not.toBe("Project rules");
  expect(a.prompt(normal, true)).toBe(normal);
  expect((await a.mode("standard", "plan")).result).toMatchObject({ mode: "standard", collaboration: "plan", advisory: true });
  const plan = a.prompt();
  expect(plan).not.toBe(normal);
  expect(a.prompt(normal, true)).toBe(plan);
  const reopened = session({ entries: a.entries });
  await reopened.emit("session_start", {});
  expect(reopened.prompt()).toBe(plan);
  await reopened.mode("standard");
  expect(reopened.prompt(plan)).toBe(normal);
  expect(reopened.active()).toEqual(a.original);
});

test.each(["bot", "omo", "chat", "pure", "purechat", "liner"])("%s cannot acquire standard collaboration through a mode option", async value => {
  const a = session();
  expect((await a.mode(value, "plan")).ok).toBe(false);
  expect(a.entries).toEqual([]);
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
  expect(a.gate("read")).toBeUndefined();
  expect(a.gate("web_search")).toBeUndefined();
});
