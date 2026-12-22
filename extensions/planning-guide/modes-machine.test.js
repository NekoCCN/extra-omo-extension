import { expect, mock, test } from "bun:test";
import planningGuide from "./index.js";
import { commandPrefix } from "../shared/command.js";

const stubTheme = { bold: (text) => text, fg: (_role, text) => text, bg: (_role, text) => text };
const keys = { up: "\x1b[A", down: "\x1b[B", enter: "\r", escape: "\x1b" };
mock.module("@earendil-works/pi-tui", () => ({
  Input: class {},
  Key: { ...keys, pageUp: "pageUp", pageDown: "pageDown", ctrl: (key) => `ctrl-${key}` },
  matchesKey: (data, key) => data === key,
  visibleWidth: (line) => [...line].length,
  truncateToWidth: (line, width) => [...line].slice(0, width).join(""),
  wrapTextWithAnsi: (line) => [line],
}));

const restrictedModes = ["liner", "chat", "pure", "purechat"];
const journaledBot = { type: "custom", customType: "planning-guide.mode", data: { sessionId: "root", mode: "bot" } };

async function runPicker({ start = "omo", inputs = [], width = 40, columns, launchMode, sessionFile } = {}) {
  const commands = new Map();
  const saved = [];
  const notices = [];
  let view;
  let picked;
  let settled = false;
  const ctx = {
    mode: "tui",
    hasUI: true,
    sessionManager: { getHeader: () => ({}), getSessionId: () => "root", getSessionFile: () => sessionFile },
    ui: {
      notify: (text, level) => notices.push({ text, level }),
      custom: async (build) => {
        view = build({ terminal: { rows: 30, columns }, requestRender() {} }, stubTheme, {}, (choice) => {
          picked = choice;
          settled = true;
          return choice;
        });
        for (const input of inputs) {
          view.handleInput(keys[input]);
          if (settled) break;
        }
        return picked;
      },
    },
  };
  planningGuide({
    on() {},
    registerTool() {},
    registerCommand(name, command) { commands.set(name, command); },
    appendEntry(_type, { mode }) { saved.push(mode); },
    getActiveTools: () => [],
    getAllTools: () => [],
    setActiveTools() {},
  }, { env: { OMO_RESTRICTED_SESSION_MODE: launchMode } });
  const command = commands.get("mode");
  if (!launchMode) await command.handler(start, ctx);
  saved.length = 0;
  await command.handler("", ctx);
  return { current: saved.at(-1) ?? launchMode ?? start, saved, notices, render: (w = width) => view.render(w) };
}

function machineHost({ spawnedBy, entries = [], tuiWithoutCustom = false, launchMode, sessionFile } = {}) {
  const commands = new Map();
  const hooks = new Map();
  const notices = [];
  const tools = [];
  const toolChanges = [];
  const ctx = {
    sessionManager: {
      getHeader: () => ({ spawnedBy }),
      getSessionId: () => "root",
      getSessionFile: () => sessionFile,
      getEntries: () => entries,
    },
    ...(tuiWithoutCustom ? { hasUI: true, mode: "tui" } : {}),
    ui: { notify: (text, level) => notices.push({ text, level }) },
  };
  planningGuide({
    sessionKind: "interactive",
    getActiveTools: () => ["read", "write", "task"],
    getAllTools: () => [{ name: "read" }, { name: "write" }, { name: "task" }, { name: "task_output" }],
    setActiveTools: (names) => toolChanges.push(names),
    on: (name, fn) => hooks.set(name, fn),
    registerCommand: (name, command) => commands.set(name, command),
    registerTool: ({ name }) => tools.push(name),
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
  }, { env: { OMO_RESTRICTED_SESSION_MODE: launchMode } });
  return {
    entries,
    notices,
    hooks,
    tools,
    toolChanges,
    ctx,
    async mode(args) {
      await commands.get("mode")?.handler(args, ctx);
    },
    prompt(event = {}) {
      return hooks.get("before_agent_start")?.(
        { trigger: "prompt", systemPrompt: "Base", ...event }, ctx,
      );
    },
    result() {
      expect(notices).toHaveLength(1);
      const [{ text, level }] = notices;
      expect(text.startsWith(commandPrefix)).toBe(true);
      return { ...JSON.parse(text.slice(commandPrefix.length)), level };
    },
  };
}

test("machine query reports the current mode without a write", async () => {
  const session = machineHost();
  await session.mode("--json");
  expect(session.result()).toEqual({
    version: 1, command: "mode", ok: true,
    result: { mode: "omo", previous: "omo", changed: false },
    level: "info",
  });
  expect(session.entries).toHaveLength(0);
});

test.each(restrictedModes)("machine request for %s from journaled Bot requires restart without changing tools or journal", async (requestedMode) => {
  const sessionFile = "/test/sessions/previous chat.jsonl";
  const session = machineHost({ entries: [journaledBot], sessionFile });
  await session.hooks.get("session_start")({}, session.ctx);
  const toolChanges = session.toolChanges.length;
  await session.mode(`--json ${JSON.stringify({ value: requestedMode })}`);
  expect(session.result()).toEqual({
    version: 1, command: "mode", ok: true, level: "info",
    result: { mode: "bot", previous: "bot", changed: false, restartRequired: true, requestedMode, sessionFile },
  });
  expect(session.toolChanges).toHaveLength(toolChanges);
  expect(session.entries).toEqual([journaledBot]);
});

test.each(restrictedModes)("machine query and no-op report pinned %s; leaving it requires a normal launch", async (launchMode) => {
  const session = machineHost({ launchMode, entries: [journaledBot] });
  await session.hooks.get("session_start")?.({}, session.ctx);
  for (const args of ["--json", `--json ${JSON.stringify({ value: launchMode })}`]) {
    session.notices.length = 0;
    await session.mode(args);
    expect(session.result().result).toEqual({ mode: launchMode, previous: launchMode, changed: false });
  }
  session.notices.length = 0;
  await session.mode('--json {"value":"standard"}');
  expect(session.result().result).toEqual({
    mode: launchMode, previous: launchMode, changed: false, restartRequired: true, requestedMode: "standard",
  });
  expect(session.entries).toEqual([journaledBot]);
});

test.each(restrictedModes)("pinned %s registers no prompt, context, or task forwarding effects", async (launchMode) => {
  const session = machineHost({ launchMode, entries: [journaledBot] });
  await session.hooks.get("session_start")?.({}, session.ctx);
  if (launchMode === "chat" || launchMode === "purechat") {
    expect([...session.hooks.keys()]).toEqual(["user_bash", "tool_call"]);
    expect(session.hooks.get("user_bash")()).toMatchObject({ result: { exitCode: 1, cancelled: false } });
  } else {
    expect([...session.hooks.keys()]).toEqual([]);
  }
  expect(session.tools).toEqual([]);
  expect(session.toolChanges).toEqual([]);
});

test("machine transition between restricted profiles preserves the current pin and file", async () => {
  const sessionFile = "/test/sessions/pinned.jsonl";
  const session = machineHost({ launchMode: "liner", sessionFile });
  await session.mode('--json {"value":"purechat"}');
  expect(session.result().result).toEqual({
    mode: "liner", previous: "liner", changed: false, restartRequired: true, requestedMode: "purechat", sessionFile,
  });
  expect(session.entries).toEqual([]);
});

test("machine set persists like the legacy command", async () => {
  const session = machineHost();
  await session.mode('--json {"value":"standard"}');
  expect(session.result()).toEqual({
    version: 1, command: "mode", ok: true,
    result: { mode: "standard", previous: "omo", changed: true },
    level: "info",
  });
  expect(session.entries).toEqual([{
    type: "custom", customType: "planning-guide.mode",
    data: { sessionId: "root", mode: "standard" },
  }]);
  session.notices.length = 0;
  await session.mode('--json {"value":"standard"}');
  expect(session.result().result).toEqual({ mode: "standard", previous: "standard", changed: false });
  expect(session.entries).toHaveLength(1);
});

test("machine set changes the prompt behavior exactly like the legacy command", async () => {
  const session = machineHost();
  await session.mode('--json {"value":"bot"}');
  expect(session.result().ok).toBe(true);
  expect(session.prompt().systemPrompt).toContain("OMO Bot session");
  expect(session.prompt().systemPrompt).toContain("`task` tool");
  session.notices.length = 0;
  await session.mode('--json {"value":"standard"}');
  expect(session.result().ok).toBe(true);
  expect(session.prompt().systemPrompt).not.toContain("OMO Bot session");
});

test("a machine switch to bot arms the workspace write fence", async () => {
  const session = machineHost();
  await session.mode('--json {"value":"bot"}');
  expect(session.result().ok).toBe(true);
  const gate = session.hooks.get("tool_call");
  expect(gate({ toolName: "write", input: {}, toolCallId: "t1" }, session.ctx))
    .toMatchObject({ block: true });
  session.notices.length = 0;
  await session.mode('--json {"value":"omo"}');
  expect(session.result().ok).toBe(true);
  expect(session.hooks.get("tool_call")({ toolName: "write", input: {}, toolCallId: "t2" }, session.ctx))
    .toBeUndefined();
});

test.each([
  ['--json {"value":"turbo"}'],
  ['--json {"value":"standard","extra":true}'],
  ["--json []"],
])("machine rejects invalid input without touching state: %s", async (args) => {
  const session = machineHost();
  await session.mode(args);
  expect(session.result()).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
  expect(session.entries).toHaveLength(0);
});

test("machine set is unavailable in a spawned session but query still works", async () => {
  const child = machineHost({ spawnedBy: { parentSessionId: "root" } });
  await child.mode('--json {"value":"standard"}');
  expect(child.result()).toMatchObject({ ok: false, error: { code: "unsupported" } });
  const query = machineHost({ spawnedBy: { parentSessionId: "root" } });
  await query.mode("--json");
  expect(query.result().result).toEqual({ mode: "omo", previous: "omo", changed: false });
});

test("legacy bare and explicit commands keep their plain behavior", async () => {
  const session = machineHost();
  await session.mode("");
  expect(session.notices.at(-1).text).toBe("Session mode: omo");
  await session.mode("bot");
  expect(session.notices.at(-1).text).toBe("Session mode: bot");
  await session.mode("quiet");
  expect(session.notices.at(-1).text).toBe("Usage: /mode [omo | standard | bot | liner | chat | pure | purechat]");
});

test("plain command warns and shell-quotes a session file without claiming a live switch", async () => {
  const session = machineHost({ sessionFile: "/test/session's $(example).jsonl" });
  await session.mode("  ChAt  ");
  expect(session.notices).toEqual([{
    level: "warning",
    text: "Session mode: omo (unchanged). Restart required: omo --session-mode chat --session '/test/session'\\''s $(example).jsonl'",
  }]);
  expect(session.entries).toEqual([]);
});

test("plain command omits a session path containing terminal controls", async () => {
  const session = machineHost({ launchMode: "chat", sessionFile: "/test/unsafe\n\x1b[31m.jsonl" });
  await session.mode("liner");
  expect(session.notices).toEqual([{
    level: "warning",
    text: "Session mode: chat (unchanged). Restart required: omo --session-mode liner",
  }]);
});

test("bare command without a TUI falls back to the legacy notice", async () => {
  const session = machineHost();
  await session.mode("");
  expect(session.notices).toHaveLength(1);
  expect(session.entries).toHaveLength(0);
});

test("picker lists every mode and starts on the current one", async () => {
  const seen = await runPicker({ start: "bot" });
  const lines = seen.render(56);
  for (const name of ["omo", "standard", "bot", ...restrictedModes]) {
    expect(lines.some((line) => new RegExp(`\\b${name}(?: \\(current\\))?  ·  \\S`, "u").test(line))).toBe(true);
  }
  const marked = lines.filter((line) => line.includes("›"));
  expect(marked).toHaveLength(1);
  expect(marked[0]).toContain("bot");
  expect(seen.saved).toEqual([]);
});

test("picker keys move with wrap-around, enter selects, escape keeps the mode", async () => {
  const wrapped = await runPicker({ start: "omo", inputs: ["up", "enter"] });
  expect(wrapped.saved).toEqual([]);
  expect(wrapped.notices.at(-1)).toEqual({
    text: "Session mode: omo (unchanged). Restart required: omo --session-mode purechat", level: "warning",
  });
  const stepped = await runPicker({ start: "standard", inputs: ["down", "enter"] });
  expect(stepped.current).toBe("bot");
  const kept = await runPicker({ start: "standard", inputs: ["down", "escape"] });
  expect(kept.saved).toEqual([]);
  expect(kept.current).toBe("standard");
  expect(kept.notices.at(-1)).toEqual({ text: "Session mode: standard", level: "info" });
});

test("picker renders within the requested width", async () => {
  const seen = await runPicker({ start: "omo" });
  for (const line of seen.render(28)) {
    expect([...line].length).toBeLessThanOrEqual(28);
  }
  expect(seen.render(28).join("\n")).toContain("Enter");
});

test("picker keeps its right border on screen when the host offers a wider canvas", async () => {
  const seen = await runPicker({ columns: 55 });
  const lines = seen.render(86);
  expect([...lines[0]]).toHaveLength(55);
  expect(lines[0]).toEndWith("╮");
  expect(lines.at(-1)).toEndWith("╯");
});

test("picker wraps from the last mode to the first", async () => {
  const sessionFile = "/test/sessions/reopen this.jsonl";
  const current = await runPicker({ launchMode: "purechat", sessionFile, inputs: ["enter"] });
  expect(current.render(56).find((line) => line.includes("›"))).toContain("purechat (current)");
  expect(current.notices).toEqual([{ text: "Session mode: purechat", level: "info" }]);
  const seen = await runPicker({ launchMode: "purechat", sessionFile, inputs: ["down", "enter"] });
  expect(seen.saved).toEqual([]);
  expect(seen.notices).toEqual([{
    text: "Session mode: purechat (unchanged). Restart required: launch normally with omo --session '/test/sessions/reopen this.jsonl', then use /mode omo.",
    level: "warning",
  }]);
});

test("a TUI without a custom view falls back to the legacy notice", async () => {
  const session = machineHost({ tuiWithoutCustom: true });
  await session.mode("");
  expect(session.notices).toHaveLength(1);
  expect(session.entries).toHaveLength(0);
});
