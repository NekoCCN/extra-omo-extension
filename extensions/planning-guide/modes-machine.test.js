import { expect, test } from "bun:test";
import planningGuide, { pickModeWith, stepModeIndex, visibleCells } from "./index.js";
import { commandPrefix } from "../shared/command.js";

const stubTui = {
  Key: { up: "up", down: "down", enter: "enter", escape: "escape", ctrl: (name) => `ctrl-${name}` },
  matchesKey: (data, key) => data === key,
  truncateToWidth: (text, width) => String(text).slice(0, width),
};
const stubTheme = { bold: (text) => text, fg: (_role, text) => text };

async function runPicker({ start = "omo", inputs = [], width = 40 } = {}) {
  let current = start;
  const saved = [];
  const notices = [];
  let view;
  let picked;
  let settled = false;
  const ctx = {
    sessionManager: { getHeader: () => ({}), getSessionId: () => "root" },
    ui: {
      notify: (text) => notices.push(text),
      custom: async (build) => {
        view = build({ requestRender() {} }, stubTheme, {}, (choice) => {
          picked = choice;
          settled = true;
          return choice;
        });
        for (const input of inputs) {
          view.handleInput(input);
          if (settled) break;
        }
        return picked;
      },
    },
  };
  await pickModeWith({
    ctx, tui: stubTui, getMode: () => current, setMode: (value) => { saved.push(value); current = value; },
  });
  return { current, saved, notices, render: (w = width) => view.render(w) };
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
    expect(visibleCells(line)).toBeLessThanOrEqual(28);
  }
  expect(seen.render(28).join("\n")).toContain("Enter");
});

test("selection steps wrap and cell width ignores ANSI escapes", () => {
  expect(stepModeIndex(0, -1, 3)).toBe(2);
  expect(stepModeIndex(2, 1, 3)).toBe(0);
  expect(visibleCells("\u001b[31mhi\u001b[0m")).toBe(2);
});

test("a TUI without a custom view falls back to the legacy notice", async () => {
  const session = machineHost({ tuiWithoutCustom: true });
  await session.mode("");
  expect(session.notices).toHaveLength(1);
  expect(session.entries).toHaveLength(0);
});
