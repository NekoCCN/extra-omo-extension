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

async function runPicker({ start = "omo", inputs = [], width = 40, columns } = {}) {
  const commands = new Map();
  const saved = [];
  const notices = [];
  let view;
  let picked;
  let settled = false;
  const ctx = {
    mode: "tui",
    hasUI: true,
    sessionManager: { getHeader: () => ({}), getSessionId: () => "root" },
    ui: {
      notify: (text) => notices.push(text),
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
  });
  const command = commands.get("mode");
  await command.handler(start, ctx);
  saved.length = 0;
  await command.handler("", ctx);
  return { current: saved.at(-1) ?? start, saved, notices, render: (w = width) => view.render(w) };
}

function machineHost({ spawnedBy, entries = [], tuiWithoutCustom = false } = {}) {
  const commands = new Map();
  const hooks = new Map();
  const notices = [];
  const ctx = {
    sessionManager: {
      getHeader: () => ({ spawnedBy }),
      getSessionId: () => "root",
      getEntries: () => entries,
    },
    ...(tuiWithoutCustom ? { hasUI: true, mode: "tui" } : {}),
    ui: { notify: (text, level) => notices.push({ text, level }) },
  };
  planningGuide({
    sessionKind: "interactive",
    getActiveTools: () => ["read", "write", "task"],
    getAllTools: () => [{ name: "read" }, { name: "write" }, { name: "task" }, { name: "task_output" }],
    setActiveTools: () => {},
    on: (name, fn) => hooks.set(name, fn),
    registerCommand: (name, command) => commands.set(name, command),
    registerTool() {},
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
  });
  return {
    entries,
    notices,
    hooks,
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
  expect(session.notices.at(-1).text).toBe("Usage: /mode [standard | bot | omo]");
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
  expect(lines.join("\n")).toContain("omo");
  expect(lines.join("\n")).toContain("standard");
  expect(lines.join("\n")).toContain("bot");
  const marked = lines.filter((line) => line.includes("›"));
  expect(marked).toHaveLength(1);
  expect(marked[0]).toContain("bot");
  expect(seen.saved).toEqual([]);
});

test("picker keys move with wrap-around, enter selects, escape keeps the mode", async () => {
  const wrapped = await runPicker({ start: "omo", inputs: ["up", "enter"] });
  expect(wrapped.saved).toEqual(["bot"]);
  expect(wrapped.current).toBe("bot");
  expect(wrapped.notices.at(-1)).toBe("Session mode: bot");
  const stepped = await runPicker({ start: "standard", inputs: ["down", "enter"] });
  expect(stepped.current).toBe("bot");
  const kept = await runPicker({ start: "standard", inputs: ["down", "escape"] });
  expect(kept.saved).toEqual([]);
  expect(kept.current).toBe("standard");
  expect(kept.notices.at(-1)).toBe("Session mode: standard");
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
  const seen = await runPicker({ start: "bot", inputs: ["down", "enter"] });
  expect(seen.saved).toEqual(["omo"]);
});

test("a TUI without a custom view falls back to the legacy notice", async () => {
  const session = machineHost({ tuiWithoutCustom: true });
  await session.mode("");
  expect(session.notices).toHaveLength(1);
  expect(session.entries).toHaveLength(0);
});
