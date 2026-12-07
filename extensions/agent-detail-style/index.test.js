import { expect, mock, test } from "bun:test";

mock.module("@earendil-works/pi-tui", () => {
  const ANSI = /\[[0-9;]*m/g;
  const strip = (value) => value.replace(ANSI, "");
  const chars = (value) => [...strip(value)];
  const visibleWidth = (value) => chars(value).length;
  const truncateToWidth = (value, width) => {
    const plain = chars(value);
    if (plain.length <= width) return value;
    return `${plain.slice(0, Math.max(0, width - 1)).join("")}…`;
  };
  const wrapTextWithAnsi = (text, width) => {
    const out = [];
    for (const paragraph of strip(text).split("\n")) {
      let line = "";
      const flush = () => {
        out.push(line);
        line = "";
      };
      const pushWord = (word) => {
        if (!line) {
          line = word;
          return;
        }
        if (chars(line).length + 1 + chars(word).length <= width) line += ` ${word}`;
        else {
          flush();
          line = word;
        }
      };
      for (const word of paragraph.split(" ")) {
        let rest = word;
        if (chars(rest).length > width && !line) {
          const units = chars(rest);
          while (units.length > width) out.push(units.splice(0, width).join(""));
          line = units.join("");
        } else if (chars(rest).length > width) {
          flush();
          const units = chars(rest);
          while (units.length > width) out.push(units.splice(0, width).join(""));
          line = units.join("");
        } else pushWord(rest);
      }
      flush();
    }
    return out;
  };
  const RAW = {
    "ctrl+o": "",
    escape: "",
    up: "[A",
    down: "[B",
    pageUp: "[5~",
    pageDown: "[6~",
    home: "[H",
    end: "[F",
    tab: "	",
    enter: "\r",
  };
  const Key = {
    ctrl: (name) => `ctrl+${name}`,
    up: "up",
    down: "down",
    pageUp: "pageUp",
    pageDown: "pageDown",
    home: "home",
    end: "end",
    escape: "escape",
    tab: "tab",
    enter: "enter",
  };
  class ScrollView {
    constructor() {
      this.scrollTop = 0;
      this.viewportHeight = 0;
    }
    updateLayout(total, pageSize) {
      this.total = total;
      this.page = pageSize;
      this.viewportHeight = pageSize;
    }
    scrollTo(position) {
      this.scrollTop = Math.max(0, position);
    }
  }
  return {
    Input: class {
      value = "";
      getValue() { return this.value; }
      handleInput(data) { this.value += data; }
      render() { return [`⌕ ${this.value}`]; }
    },
    Key,
    matchesKey: (data, def) => data === RAW[def],
    ScrollView,
    truncateToWidth,
    visibleWidth,
    wrapTextWithAnsi,
  };
});

const { default: agentDetailStyle } = await import("./index.js");

const TITLE = "my-agent  (agent)";
const HEAD = ["status ● running", "elapsed 12s", "turns 4"];
const PROSE_TAIL = "second line of the same turn carrying tail token TAIL-XYZ-7";
const BODY = [
  "assistant: first line of the explanation",
  PROSE_TAIL,
  "third line still same turn",
  "tool: read",
  "tool: read",
  "tool: bash",
  "user: follow up question here",
  "error: something failed badly",
];

function frameLines(rows, footer, width = 110, title = TITLE) {
  const inner = width - 4;
  const body = [title, ...rows, footer].map((text) => `│ ${text.padEnd(inner).slice(0, inner)} │`);
  return [`┌${"─".repeat(width - 2)}┐`, ...body, `└${"─".repeat(width - 2)}┘`];
}

const fullFrame = () => frameLines([...HEAD, "", ...BODY], "esc close");
const flatText = (lines) => lines.join("\n").replace(/\s+/g, " ");
const theme = {
  fg: (_color, text) => text,
  bg: (_background, text) => text,
  bold: (text) => text,
};

function makeTui(rows = 30, cols = 80) {
  return {
    terminal: { columns: cols, rows },
    renders: 0,
    requestRender() {
      this.renders += 1;
    },
    showOverlay(component, options) {
      this.lastShown = { component, options };
      return "native-shown";
    },
  };
}

function install() {
  const handlers = new Map();
  const pi = { on: (event, handler) => handlers.set(event, handler), registerCommand() {} };
  agentDetailStyle(pi);
  return handlers;
}

function openOverlay(frame, rows = 30, cols = 80, customTheme = theme) {
  const handlers = install();
  const tui = makeTui(rows, cols);
  const widgets = new Map();
  handlers.get("session_start")({}, { hasUI: true, mode: "tui", ui: { setWidget: (id, factory) => widgets.set(id, factory) } });
  widgets.get("agent-detail-style-anchor")(tui, customTheme);
  const component = {
    inputSeen: [],
    mouseSeen: [],
    render(_width) {
      return frame;
    },
    scrollBy(delta) {
      this.scrolled = (this.scrolled ?? 0) + delta;
    },
    handleInput(data) {
      this.inputSeen.push(data);
      return "native-input";
    },
    handleMouse(event) {
      this.mouseSeen.push(event);
      return "native-mouse";
    },
  };
  const result = tui.showOverlay(component, { anchor: "center", width: "70%", minWidth: 52 });
  return { tui, component, result, handlers };
}

test("registers the widget for TUI sessions and cleans up on shutdown", () => {
  const handlers = install();
  expect(handlers.has("session_start")).toBe(true);
  expect(handlers.has("session_shutdown")).toBe(true);
  const widgets = new Map();
  handlers.get("session_start")({}, { hasUI: true, mode: "worker", ui: { setWidget: (id, factory) => widgets.set(id, factory) } });
  expect(widgets.size).toBe(0);
  const tui = makeTui();
  const original = tui.showOverlay;
  handlers.get("session_start")({}, { hasUI: true, mode: "tui", ui: { setWidget: (id, factory) => widgets.set(id, factory) } });
  widgets.get("agent-detail-style-anchor")(tui, theme);
  expect(tui.showOverlay).not.toBe(original);
  handlers.get("session_shutdown")({}, { mode: "tui" });
  expect(tui.showOverlay).toBe(original);
});

test("renders Transcript with Expand counts and preserves the prose tail", () => {
  const { tui, component, result } = openOverlay(fullFrame());
  expect(result).toBe("native-shown");
  expect(tui.lastShown.options.width).toBe("100%");
  const collapsed = flatText(component.render(76));
  expect(collapsed).toContain("Transcript");
  expect(collapsed).toContain("+2 lines · Expand");
  expect(collapsed).toContain("+3 lines · Expand");
  expect(collapsed).not.toContain("TAIL-XYZ-7");
  component.handleInput("");
  const open = flatText(component.render(76));
  expect(open).toContain("Collapse");
  expect(open).toContain(PROSE_TAIL);
  component.scrollBy(3);
  expect(flatText(component.render(76))).toContain("tool: bash");
});

test("expanding renders the full first line instead of the clipped fold label", () => {
  const first = "assistant: first line of a long explanation that keeps going past narrow widths with FIRST-LINE-TAIL";
  const frame = frameLines([...HEAD, "", first, ...BODY.slice(1)], "esc close");
  const { component } = openOverlay(frame);
  expect(flatText(component.render(76))).not.toContain("FIRST-LINE-TAIL");
  component.handleInput("\x0f");
  expect(flatText(component.render(76))).toContain("FIRST-LINE-TAIL");
  expect(flatText(component.render(76))).toContain(PROSE_TAIL);
});

test("scrolls the transcript body and keeps Escape closing natively", () => {
  const { component } = openOverlay(fullFrame());
  expect(flatText(component.render(76))).toContain("1–4 of 4");
  component.scrollBy(2);
  expect(flatText(component.render(76))).toContain("3–4 of 4");
  const escapeResult = component.handleInput("");
  expect(escapeResult).toBe("native-input");
  expect(component.inputSeen).toContain("");
});

test("toggles individual folds with mouse, Tab focus, and Enter", () => {
  const { component } = openOverlay(fullFrame());
  expect(flatText(component.render(76))).toContain("›");
  component.handleInput("\r");
  let rendered = flatText(component.render(76));
  expect(rendered).toContain("Collapse");
  expect(rendered).toContain("+3 lines · Expand");
  component.handleInput("\r");
  rendered = flatText(component.render(76));
  expect(rendered).toContain("+2 lines · Expand");
  let toggled = false;
  const lines = component.render(76);
  for (let y = 0; y < lines.length; y++) {
    const outcome = component.handleMouse({ y, button: "left", type: "click" });
    if (outcome?.handled === true && outcome?.render === true) {
      toggled = true;
      break;
    }
  }
  expect(toggled).toBe(true);
  expect(flatText(component.render(76))).toContain("Collapse");
});

test("marks capped native transcripts explicitly instead of faking expansion", () => {
  const paged = frameLines([...HEAD, "", ...BODY], "1-27/59  ↑↓/wheel  esc close");
  const { component } = openOverlay(paged);
  const rendered = flatText(component.render(76));
  expect(rendered).toContain("Native transcript capped by host");
  expect(rendered).toMatch(/showing \d+ of 59 rows/);
  expect(rendered).not.toContain("Click to show more");
  const huge = frameLines([...HEAD, "", ...BODY], "1-5/99999  ↑↓/wheel  esc close");
  const second = openOverlay(huge);
  expect(flatText(second.component.render(76))).toContain("of 99999 rows");
});

test("leaves unrecognized popups native and skips already-styled overlays", () => {
  const handlers = install();
  const tui = makeTui();
  const widgets = new Map();
  handlers.get("session_start")({}, { hasUI: true, mode: "tui", ui: { setWidget: (id, factory) => widgets.set(id, factory) } });
  widgets.get("agent-detail-style-anchor")(tui, theme);
  const menu = { render: () => [], scrollBy: () => {}, handleInput: () => "menu" };
  expect(tui.showOverlay(menu, { anchor: "center", width: "50%", minWidth: 52 })).toBe("native-shown");
  const styled = tui.showOverlay;
  const other = makeTui();
  other.showOverlay = styled;
  widgets.get("agent-detail-style-anchor")(other, theme);
  expect(other.showOverlay).toBe(styled);
  const legacy = new Function("return function showStyled(){ /* (agent) */ }")();
  const third = makeTui();
  third.showOverlay = legacy;
  widgets.get("agent-detail-style-anchor")(third, theme);
  expect(third.showOverlay).toBe(legacy);
});

test("matches the real baseline capture shape from before-agent-120-open", () => {
  const tail = "中文子代理修正 — retain these exact words.";
  const body = [
    "user: Fixture user prompt",
    "First user continuation",
    "Second user continuation",
    "assistant: The summary is only the first line.",
    "The actual answer continues for several lines.",
    tail,
    "tool: read",
    "tool: read",
    "tool: bash",
    "assistant: Detail 1 — scrolling sample",
    "assistant: Detail 14 — scrolling sample",
  ];
  const frame = frameLines(
    ["status ✓ finished", "elapsed 0s", "id st_readable_details_fixture", "", ...body],
    "1-27/59  ↑↓/wheel  esc close",
    120,
    "Readable details fixture  (agent)",
  );
  const { component } = openOverlay(frame);
  const collapsed = flatText(component.render(76));
  expect(collapsed).toContain("Transcript");
  expect(collapsed).toContain("Expand");
  expect(collapsed).not.toContain("retain these exact words");
  component.handleInput("");
  const open = flatText(component.render(120));
  expect(open).toContain(tail);
  expect(open).toContain("Native transcript capped by host");
});

test("Tab reveals the focused fold outside the current viewport and keeps the close hint", () => {
  const frame = frameLines([...HEAD, "", ...BODY.slice(0, 3),
    ...Array.from({ length: 16 }, (_, i) => `user: sample ${i}`), ...BODY.slice(3)], "esc close");
  const { component } = openOverlay(frame, 14, 56);
  const initial = component.render(52);
  expect(initial.join("\n")).not.toContain("Tools ");
  component.handleInput("\t");
  const focused = component.render(52);
  expect(focused).toHaveLength(initial.length);
  expect(focused.join("\n")).toContain("› Tools");
  expect(focused.at(-2)).toContain("Esc close");
  component.handleInput("\r");
  expect(component.render(52)).toHaveLength(initial.length);
  expect(component.render(52).join("\n")).toContain("› Tools");
});

test("host capture notices stay within the fixed short viewport", () => {
  const frame = frameLines([...HEAD, "", ...Array.from({ length: 30 }, (_, i) => `user: line ${i}`)],
    "1-30/99999  ↑↓/wheel  esc close", 56);
  const { component } = openOverlay(frame, 12, 56);
  const initial = component.render(52);
  expect(initial).toHaveLength(10);
  expect(initial.join("\n")).toContain("of 99999 rows");
  expect(initial.at(-2)).toContain("Esc close");
  expect(initial.at(-1)).toMatch(/^╰─+╯$/u);
});

test("/agent-detail JSON returns only checked native status with no TUI calls", async () => {
  const events = new Map();
  const commands = new Map();
  const taskId = "st_ui_fixture";
  const executeTool = mock(async () => ({ content: [{ type: "text", text: "PRIVATE_TRANSCRIPT" }], details: {
    kind: "status", snapshot: {
      parent_session_id: "parent", task_id: taskId, status: "completed", final_response: "PRIVATE_RESPONSE",
      error_message: "PRIVATE_ERROR", child_session_id: "PRIVATE_CHILD",
    },
  } }));
  agentDetailStyle({ on: events.set.bind(events), registerCommand: commands.set.bind(commands), executeTool });
  const notify = mock();
  const custom = mock();
  const setWidget = mock();
  const ctx = { hasUI: true, mode: "tui", ui: { notify, custom, setWidget },
    sessionManager: { getSessionId: () => "parent" } };
  const command = commands.get("agent-detail");
  expect(command?.handler).toBeFunction();
  const invoke = async (args) => {
    notify.mockClear();
    await command.handler(args, ctx);
    expect(notify).toHaveBeenCalledTimes(1);
    const message = notify.mock.calls[0][0];
    expect(message).toStartWith("OMO_EXT_V1 ");
    expect(message).not.toContain("PRIVATE_");
    return JSON.parse(message.slice("OMO_EXT_V1 ".length));
  };
  expect(await invoke(`--json {"taskId":"${taskId}"}`)).toEqual({
    version: 1, command: "agent-detail", ok: true,
    result: { scope: "parent-session", taskId, status: "completed" },
  });
  expect(executeTool).toHaveBeenCalledWith("task_output", { task_id: taskId, mode: "status" });
  executeTool.mockResolvedValueOnce({ details: { kind: "no_progress", task_id: taskId, status: "running" } });
  expect((await invoke(`--json {"taskId":"${taskId}"}`)).result.status).toBe("running");
  executeTool.mockResolvedValueOnce({ details: { kind: "status", snapshot: {
    parent_session_id: "different-parent", task_id: taskId, status: "completed",
  } } });
  expect((await invoke(`--json {"taskId":"${taskId}"}`)).error.code).toBe("task_not_found");
  executeTool.mockResolvedValueOnce({ details: { kind: "not_found", known_tasks: ["PRIVATE_OTHER"] } });
  expect((await invoke(`--json {"taskId":"${taskId}"}`)).error.code).toBe("task_not_found");
  executeTool.mockRejectedValueOnce(Object.assign(new Error("PRIVATE_HOST"), { code: "inactive_tool" }));
  expect((await invoke(`--json {"taskId":"${taskId}"}`)).error.code).toBe("task_status_unavailable");
  expect((await invoke("--json")).result).toMatchObject({ scope: "parent-session", reason: expect.any(String) });
  for (const args of ['--json []', '--json {"status":"running"}', '--json {"taskId":"private/fs"}']) {
    expect((await invoke(args)).error.code).toBe("invalid_arguments");
  }
  expect(executeTool).toHaveBeenCalledTimes(5);
  expect(custom).not.toHaveBeenCalled();
  expect(setWidget).not.toHaveBeenCalled();
});

test("aligns palette, focused fold accent, SGR reset preservation, and tiny-terminal fallback", () => {
  const palette = {
    fg: (color, text) => {
      const code = { borderMuted: 90, accent: 36, muted: 92, success: 32, error: 31 }[color] ?? 39;
      return `\x1b[${code}m${text}\x1b[39m`;
    },
    bg: (color, text) => {
      const code = { customMessageBg: 44, toolPendingBg: 40, selectedBg: 46 }[color] ?? 49;
      return `\x1b[${code}m${text}\x1b[49m`;
    },
    bold: (text) => `\x1b[1m${text}\x1b[22m`,
  };
  const { component } = openOverlay(fullFrame(), 30, 80, palette);
  const collapsed = component.render(76);
  expect(collapsed[0]).toContain("\x1b[90m╭");
  expect(collapsed[1]).toContain("\x1b[44m");
  expect(collapsed.at(-2)).toContain("\x1b[44m");
  expect(collapsed.at(-1)).toContain("\x1b[90m╰");
  const focusedLine = collapsed.find((line) => line.includes("+2 lines · Expand"));
  expect(focusedLine).toContain("\x1b[46m");
  expect(focusedLine).toContain("\x1b[36massistant: first line");
  // Expand all and confirm wrapped/styled lines contain no raw \x1b[0m reset that drops toolPendingBg.
  component.handleInput("\x0f");
  const expanded = component.render(76);
  expect(expanded.some((line) => line.includes("\x1b[0m"))).toBe(false);
  expect(expanded.some((line) => line.includes("\x1b[40m"))).toBe(true);
  // Resizing below minimum dimensions falls back safely and Escape still closes natively.
  expect(component.render(12)).toEqual(["Esc close"]);
  expect(component.handleInput("\x1b")).toBe("native-input");
});

test("/agent-detail in TUI mode without --json only notifies without opening an overlay", async () => {
  const events = new Map();
  const commands = new Map();
  const notify = mock();
  const custom = mock();
  agentDetailStyle({ on: events.set.bind(events), registerCommand: commands.set.bind(commands) });
  await commands.get("agent-detail").handler("", { hasUI: true, mode: "tui", ui: { notify, custom } });
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify.mock.calls[0][0]).toContain("/actions");
  expect(custom).not.toHaveBeenCalled();
});
