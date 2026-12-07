import { afterEach, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const keys = {
  up: "\x1b[A",
  down: "\x1b[B",
  escape: "\x1b",
  enter: "\r",
  pageUp: "\x1b[5~",
  pageDown: "\x1b[6~",
  ctrl: (key) => `ctrl-${key}`,
};

mock.module("@earendil-works/pi-tui", () => ({
  Input: class {
    constructor({ prompt = "", placeholder = "" } = {}) {
      this.prompt = prompt;
      this.placeholder = placeholder;
      this.value = "";
      this.focused = false;
    }
    setValue(value) { this.value = value ?? ""; }
    getValue() { return this.value; }
    invalidate() {}
    handleInput(data) {
      if (data === "\x7f") this.value = this.value.slice(0, -1);
      else this.value += data;
    }
    render() { return [`${this.prompt}${this.value || this.placeholder}`]; }
  },
  Key: keys,
  matchesKey: (data, key) => data === key,
  truncateToWidth: (text, width) => Bun.stringWidth(text) <= width
    ? text : `${Bun.sliceAnsi(text, 0, Math.max(0, width - 1))}…`,
  visibleWidth: (text) => Bun.stringWidth(text),
  wrapTextWithAnsi: (text) => [text],
}));

const { managePrompts } = await import("./store.js");
const { managePromptUi } = await import("./ui.js");

const tempDirs = [];
async function makeAgentDir() {
  const dir = await mkdtemp(join(tmpdir(), "prompts-ui-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop(), { recursive: true, force: true });
});

function createUiDriver({ menus = [], inputs = [], editors = [], confirms = [] } = {}) {
  const renders = [];
  const ui = {
    async custom(create) {
      let result;
      let resolved = false;
      const tui = { terminal: { rows: 30 }, requestRender() {} };
      const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };
      const view = create(tui, theme, {}, (value) => {
        resolved = true;
        result = value;
      });
      const first = view.render(80).join("\n");
      const menuRenders = [first];
      const step = menus.shift();
      if (step) {
        await step({
          view,
          first,
          render: () => {
            const frame = view.render(80).join("\n");
            menuRenders.push(frame);
            return frame;
          },
          send: (...sequence) => {
            for (const key of sequence) {
              if (resolved) break;
              view.handleInput(key);
            }
          },
          keys,
        });
      }
      if (!resolved) view.handleInput(keys.escape);
      renders.push(menuRenders);
      return result;
    },
    async input(...args) {
      const next = inputs.shift();
      return typeof next === "function" ? next(...args) : next;
    },
    async editor(...args) {
      const next = editors.shift();
      return typeof next === "function" ? next(...args) : next;
    },
    async confirm(...args) {
      const next = confirms.shift();
      return typeof next === "function" ? next(...args) : next;
    },
  };
  return { ui, renders };
}

test("first render is framed and searchable, filters live, and hides full prompt text outside the editor", async () => {
  const agentDir = await makeAgentDir();
  await managePrompts(agentDir, { action: "add", name: "alpha-review", text: "SECRET_ALPHA_TEXT" });
  await managePrompts(agentDir, { action: "add", name: "beta-guard", text: "SECRET_BETA_TEXT", mode: "always", enabled: true });

  const { ui, renders } = createUiDriver({
    menus: [
      ({ first, render, send }) => {
        expect(first).toContain("╭");
        expect(first).toContain("│");
        expect(first).toContain("╰");
        expect(first).toContain("Prompts  ·  3/3");
        expect(first).toContain("⌕ ");
        expect(first).toContain("Add prompt");
        expect(first).toContain("alpha-review · Disabled · Start / after compaction");
        expect(first).toContain("beta-guard · Enabled · Every prompt");
        expect(first).not.toContain("SECRET_ALPHA_TEXT");
        expect(first).not.toContain("SECRET_BETA_TEXT");

        send("b", "e", "t", "a");
        const filtered = render();
        expect(filtered).toContain("Prompts  ·  1/3");
        expect(filtered).toContain("beta-guard · Enabled · Every prompt");
        expect(filtered).not.toContain("alpha-review");
        expect(filtered).not.toContain("Add prompt");
        send(keys.enter);
      },
      ({ first, send }) => {
        expect(first).toContain("╭");
        expect(first).toContain("Prompt · beta-guard  ·  6 项");
        expect(first).toContain("Status: Enabled  ·  Schedule: Every prompt");
        expect(first).toContain("View text");
        expect(first).toContain("Disable prompt");
        expect(first).not.toContain("SECRET_BETA_TEXT");
        send(keys.escape);
      },
      ({ send }) => send(keys.escape),
    ],
  });

  await managePromptUi({ agentDir, ui });
  expect(renders).toHaveLength(3);
});

test("cancelling top menu, add flow, edit, rename, schedule change, or deletion performs zero writes", async () => {
  const emptyDir = await makeAgentDir();
  const emptyCancel = createUiDriver({ menus: [({ send }) => send(keys.escape)] });
  await managePromptUi({ agentDir: emptyDir, ui: emptyCancel.ui });
  expect(emptyCancel.renders[0][0]).toContain("Prompts · No user prompts yet  ·  1/1");
  expect(existsSync(join(emptyDir, "prompts.json"))).toBe(false);

  // Cancel add at name input, text editor, and framed schedule picker
  for (const driverOpts of [
    { menus: [({ send }) => send(keys.enter)], inputs: [undefined] },
    { menus: [({ send }) => send(keys.enter)], inputs: ["Draft"], editors: [undefined] },
    {
      menus: [
        ({ send }) => send(keys.enter),
        ({ first, send }) => {
          expect(first).toContain("╭");
          expect(first).toContain("Injection schedule  ·  2 项");
          expect(first).toContain("Start / after compaction");
          expect(first).toContain("Every prompt");
          send(keys.escape);
        },
      ],
      inputs: ["Draft"],
      editors: ["Draft text"],
    },
  ]) {
    const dir = await makeAgentDir();
    await managePromptUi({ agentDir: dir, ui: createUiDriver(driverOpts).ui });
    expect(existsSync(join(dir, "prompts.json"))).toBe(false);
  }

  // Cancel mutations on an existing prompt
  const dir = await makeAgentDir();
  await managePrompts(dir, { action: "add", name: "Review", text: "Line 1\nLine 2" });
  const storePath = join(dir, "prompts.json");
  const before = await readFile(storePath, "utf8");

  await managePromptUi({
    agentDir: dir,
    ui: createUiDriver({
      menus: [
        ({ send }) => send(keys.down, keys.enter), // open Review
        ({ send }) => send(keys.down, keys.enter), // Edit text -> cancel editor
        ({ send }) => send(keys.down, keys.down, keys.enter), // Rename -> cancel input
        ({ send }) => send(keys.down, keys.down, keys.down, keys.down, keys.enter), // Change schedule
        ({ first, send }) => {
          expect(first).toContain("Start / after compaction (current)");
          send(keys.escape);
        },
        ({ send }) => send(keys.down, keys.down, keys.down, keys.down, keys.down, keys.enter), // Delete -> decline
        ({ send }) => send(keys.escape), // back to top
        ({ send }) => send(keys.escape), // exit
      ],
      editors: [undefined],
      inputs: [undefined],
      confirms: [false],
    }).ui,
  });

  expect(await readFile(storePath, "utf8")).toBe(before);
});

test("viewing accepts multiline text without saving anything typed in the native editor", async () => {
  const agentDir = await makeAgentDir();
  const text = "First line\nSecond line";
  let shown;
  await managePrompts(agentDir, { action: "add", name: "Review", text });

  const { ui } = createUiDriver({
    menus: [
      ({ send }) => send(keys.down, keys.enter),
      ({ send }) => send(keys.enter), // View text (first action)
      ({ send }) => send(keys.escape),
      ({ send }) => send(keys.escape),
    ],
    editors: [(_title, prefill) => {
      shown = prefill;
      return "This must not become prompt text.";
    }],
  });

  await managePromptUi({ agentDir, ui });
  expect(shown).toBe(text);
  const { prompt } = await managePrompts(agentDir, { action: "get", name: "Review" });
  expect(prompt.text).toBe(text);
});

test("full add, edit, rename, toggle, schedule change, and confirmed delete workflow persists via store", async () => {
  const agentDir = await makeAgentDir();
  const { ui } = createUiDriver({
    menus: [
      ({ send }) => send(keys.enter), // Add prompt
      ({ send }) => send(keys.down, keys.enter), // Choose Every prompt
      ({ send }) => send(keys.down, keys.enter), // Open newly added Draft
      ({ send }) => send(keys.down, keys.enter), // Edit text
      ({ send }) => send(keys.down, keys.down, keys.enter), // Rename prompt
      ({ send }) => send(keys.down, keys.down, keys.down, keys.enter), // Enable prompt
      ({ send }) => send(keys.down, keys.down, keys.down, keys.down, keys.enter), // Change schedule
      ({ send }) => send(keys.down, keys.enter), // Switch to Start / after compaction
      ({ send }) => send(keys.escape), // Back to top
      ({ send }) => send(keys.escape), // Exit
    ],
    inputs: ["Draft", "Renamed"],
    editors: ["Initial\nLines", "Updated\nLines"],
  });

  await managePromptUi({ agentDir, ui });
  expect(await managePrompts(agentDir, { action: "get", name: "Renamed" })).toEqual({
    prompt: { name: "Renamed", text: "Updated\nLines", mode: "start-and-compact", enabled: true },
  });

  await managePromptUi({
    agentDir,
    ui: createUiDriver({
      menus: [
        ({ send }) => send(keys.down, keys.enter),
        ({ send }) => send(keys.down, keys.down, keys.down, keys.down, keys.down, keys.enter), // Delete prompt
        ({ send }) => send(keys.escape),
      ],
      confirms: [true],
    }).ui,
  });
  expect(await managePrompts(agentDir, { action: "list" })).toEqual({ prompts: [] });
});
