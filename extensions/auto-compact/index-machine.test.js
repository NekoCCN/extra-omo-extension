import { expect, mock, test } from "bun:test";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandPrefix } from "../shared/command.js";

let agentDir = await mkdtemp(join(tmpdir(), "ac-host-"));
mock.module("@earendil-works/pi-coding-agent", () => ({ getAgentDir: () => agentDir }));

const ansiRe = /\x1b\[[^m]*m/g;
const stripAnsi = (text) => String(text).replace(ansiRe, "");
const charCells = (ch) => (ch.codePointAt(0) > 0x2e7f ? 2 : 1);
const visibleWidth = (text) => [...stripAnsi(text)].reduce((sum, ch) => sum + charCells(ch), 0);
function truncateToWidth(text, max) {
  let out = "";
  let width = 0;
  const input = String(text);
  for (let i = 0; i < input.length; ) {
    if (input[i] === "\x1b") {
      const match = input.slice(i).match(/^\x1b\[[^m]*m/);
      if (match) { out += match[0]; i += match[0].length; continue; }
    }
    const cp = input.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const w = charCells(ch);
    if (width + w > max) break;
    out += ch;
    width += w;
    i += ch.length;
  }
  return out;
}

mock.module("@earendil-works/pi-tui", () => ({
  Input: class {},
  Key: { escape: "\x1b", enter: "\r", pageUp: "pageUp", pageDown: "pageDown", up: "up", down: "down", ctrl: (key) => `ctrl-${key}` },
  matchesKey: (data, key) => data === key,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi: (text) => [text],
}));

const { registerAutoCompact } = await import("./index.js");

const theme = {
  bold: (text) => text,
  fg: (_role, text) => text,
  bg: (_role, text) => text,
};
const paletteTheme = {
  bold: (text) => `\x1b[1m${text}\x1b[22m`,
  fg: (role, text) => `\x1b[38;5;${role}m${text}\x1b[39m`,
  bg: (role, text) => `\x1b[48;5;${role}m${text}\x1b[49m`,
};
const model = { provider: "test", id: "model", contextWindow: 922000 };

async function freshAgentDir() {
  agentDir = await mkdtemp(join(tmpdir(), "ac-host-"));
}

async function missing(path) {
  try {
    await stat(path);
    return false;
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    throw error;
  }
}

function host({
  tui = false,
  width = 40,
  inputs = ["\x1b"],
  inputAnswer,
  confirmAnswer = false,
  usedTokens = 1000,
  activeTheme = theme,
} = {}) {
  const notices = [];
  const confirms = [];
  const prompts = [];
  const frames = [];
  let rendered = [];
  const commands = new Map();
  registerAutoCompact({ registerCommand: (name, command) => commands.set(name, command) });
  const ctx = {
    ...(tui ? { hasUI: true, mode: "tui" } : {}),
    model,
    getContextUsage: () => ({ contextWindow: 922000, tokens: usedTokens }),
    ui: {
      notify: (text, level) => notices.push({ text, level }),
      input: async (title) => {
        prompts.push(title);
        return inputAnswer;
      },
      confirm: async (title, message) => {
        confirms.push({ title, message });
        return confirmAnswer;
      },
      custom: async (view) => {
        let answer;
        let settled = false;
        const component = view({ terminal: { rows: 30 }, requestRender() {} }, activeTheme, {}, (value) => {
          answer = value;
          settled = true;
        });
        rendered = component.render(width);
        frames.push(rendered);
        for (const key of inputs) {
          component.handleInput(key);
          rendered = component.render(width);
          frames.push(rendered);
          if (settled) break;
        }
        return answer;
      },
    },
  };
  return {
    notices,
    confirms,
    prompts,
    frames,
    get rendered() { return rendered; },
    async run(args) {
      await commands.get("auto-compact")?.handler(args, ctx);
    },
    result() {
      expect(notices).toHaveLength(1);
      const [{ text, level }] = notices;
      expect(text.startsWith(commandPrefix)).toBe(true);
      return { ...JSON.parse(text.slice(commandPrefix.length)), level };
    },
  };
}

test("machine set writes through the real handler and file transaction", async () => {
  await freshAgentDir();
  const session = host();
  await session.run('--json {"action":"set","percent":70,"confirm":true}');
  expect(session.result()).toMatchObject({ ok: true, command: "auto-compact", result: { scope: "user" } });
  const saved = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
  expect(saved.compaction.modelOverrides["test/model"].reserveTokens).toBe(922000 - Math.floor(922000 * 0.7));
});

test("machine show without a settings file reports live geometry and creates nothing", async () => {
  await freshAgentDir();
  const session = host();
  await session.run("--json");
  expect(session.result().result).toMatchObject({ action: "show", model: "test/model", baseline: 80 });
  expect(await missing(join(agentDir, "settings.json"))).toBe(true);
  expect(await missing(join(agentDir, "settings.jsonc"))).toBe(true);
});

test("machine set without confirm is rejected and leaves the exact bytes alone", async () => {
  await freshAgentDir();
  const before = '{"keep":true}\n';
  await writeFile(join(agentDir, "settings.json"), before);
  const session = host();
  await session.run('--json {"action":"set","percent":70}');
  expect(session.result()).toMatchObject({ ok: false, error: { code: "confirmation_required" } });
  expect(await readFile(join(agentDir, "settings.json"), "utf8")).toBe(before);
});

test("machine set on a JSONC file preserves comments and creates no shadow JSON", async () => {
  await freshAgentDir();
  const source = '{\n  // engine budget\n  "compaction": {\n    "modelOverrides": {\n      "test/model": { "reserveTokens": 1000 }\n    }\n  }\n}\n';
  await writeFile(join(agentDir, "settings.jsonc"), source);
  const session = host();
  await session.run('--json {"action":"set","percent":70,"confirm":true}');
  expect(session.result().result).toMatchObject({ scope: "user", file: "settings.jsonc", changed: true });
  const saved = await readFile(join(agentDir, "settings.jsonc"), "utf8");
  expect(saved).toContain("// engine budget");
  expect(JSON.parse(saved.replace(/\/\/.*/g, "")).compaction.modelOverrides["test/model"].reserveTokens)
    .toBe(922000 - Math.floor(922000 * 0.7));
  expect(await missing(join(agentDir, "settings.json"))).toBe(true);
});

test("an existing JSONC wins over a stale JSON sibling", async () => {
  await freshAgentDir();
  await writeFile(join(agentDir, "settings.json"), '{"compaction":{"reserveTokens":1}}\n');
  await writeFile(join(agentDir, "settings.jsonc"),
    '{"compaction":{"modelOverrides":{"test/model":{"reserveTokens":1000}}}}\n');
  const session = host();
  await session.run("--json");
  expect(session.result().result).toMatchObject({ file: "settings.jsonc", reserve: 36880 });
  session.notices.length = 0;
  await session.run('--json {"action":"set","percent":70,"confirm":true}');
  expect(await readFile(join(agentDir, "settings.json"), "utf8"))
    .toBe('{"compaction":{"reserveTokens":1}}\n');
});

test("an invalid JSONC file is reported and never overwritten", async () => {
  await freshAgentDir();
  const before = '{"compaction": {\n';
  await writeFile(join(agentDir, "settings.jsonc"), before);
  const session = host();
  await session.run("--json");
  expect(session.result()).toMatchObject({ ok: false, error: { code: "command_failed" } });
  expect(await readFile(join(agentDir, "settings.jsonc"), "utf8")).toBe(before);
});

test("TUI opens on the current setting, never on destructive reset", async () => {
  await freshAgentDir();
  await writeFile(join(agentDir, "settings.json"),
    JSON.stringify({ compaction: { modelOverrides: { "test/model": { reserveTokens: 922000 - Math.floor(922000 * 0.6) } } } }));
  const picker = host({ tui: true });
  await picker.run("");
  expect(picker.notices).toHaveLength(0);
  const marked = picker.rendered.filter((line) => line.includes("›"));
  expect(marked).toHaveLength(1);
  expect(marked[0]).toContain("60%");
  expect(marked[0]).not.toContain("移除");
});

test("TUI cancel writes nothing", async () => {
  await freshAgentDir();
  const before = '{"keep":true}\n';
  await writeFile(join(agentDir, "settings.json"), before);
  const picker = host({ tui: true });
  await picker.run("");
  expect(picker.notices).toHaveLength(0);
  expect(await readFile(join(agentDir, "settings.json"), "utf8")).toBe(before);
});

test("non-TUI bare command stays silent and never writes", async () => {
  await freshAgentDir();
  const session = host();
  await session.run("");
  expect(session.notices).toHaveLength(0);
  expect(await missing(join(agentDir, "settings.json"))).toBe(true);
});

test("TUI uses shared framed pickList with palette, compaction advice, and per-option boundary previews", async () => {
  await freshAgentDir();
  const picker = host({ tui: true, width: 86, usedTokens: 461000, inputs: ["down", "\x1b"], activeTheme: paletteTheme });
  await picker.run("");
  const lines = picker.frames[0];
  expect(stripAnsi(lines[0])).toMatch(/^╭─+╮$/);
  expect(stripAnsi(lines.at(-1))).toMatch(/^╰─+╯$/);
  expect(lines[0]).toContain("\x1b[38;5;borderMutedm");
  expect(lines[1]).toContain("\x1b[48;5;customMessageBgm");
  expect(lines[1]).toContain("Auto-Compact / 提前压缩");
  expect(lines.at(-2)).toContain("\x1b[48;5;customMessageBgm");

  const plain = lines.map(stripAnsi).join("\n");
  expect(plain).toContain("test/model");
  expect(plain).toContain("50.0% (461,000)");
  expect(plain).toContain("引擎可能更早压缩；增大预留也会影响响应和摘要预算。");
  expect(plain).toContain("40%  ·  边界 40.0% · 368,800 tokens  ·  预留 553,200");
  expect(plain).toContain("70%  ·  边界 70.0% · 645,400 tokens  ·  预留 276,600");
  expect(plain).toContain("80%  ·  边界 80.0% · 737,600 tokens  ·  预留 184,400");
  expect(plain).toContain("20%  ·  边界 20.0% · 184,400 tokens  ·  预留 737,600");
  expect(plain).toContain("自定义  ·  输入 20–80% 整数百分比");
  expect(plain).toContain("移除本模型覆盖  ·  当前无覆盖 (96.0% · 885,120 tokens)");

  // Default focus lands on 自定义 (never destructive reset) when no preset matches.
  const focused = lines.filter((line) => line.includes("selectedBg"));
  expect(focused).toHaveLength(1);
  expect(stripAnsi(focused[0])).toContain("› 自定义");
  // Previewing via keyboard moves focus without confirming or writing settings.
  const afterDown = picker.frames[1].filter((line) => line.includes("selectedBg"));
  expect(stripAnsi(afterDown[0])).toContain("› 移除本模型覆盖");
  expect(picker.confirms).toHaveLength(0);
  expect(await missing(join(agentDir, "settings.json"))).toBe(true);
});

test("TUI keyboard selection requires confirmation before writing and honors cancel", async () => {
  await freshAgentDir();
  const before = '{"keep":true}\n';
  await writeFile(join(agentDir, "settings.json"), before);

  // Move from 自定义 up to 80% and cancel confirmation: settings stay untouched.
  const declined = host({ tui: true, width: 86, inputs: ["up", "\r"], confirmAnswer: false });
  await declined.run("");
  expect(declined.confirms).toHaveLength(1);
  expect(await readFile(join(agentDir, "settings.json"), "utf8")).toBe(before);

  // Move up to 80% and confirm: writes 80% reserveTokens.
  const accepted = host({ tui: true, width: 86, inputs: ["up", "\r"], confirmAnswer: true });
  await accepted.run("");
  expect(accepted.confirms).toHaveLength(1);
  expect(accepted.notices.at(-1)).toMatchObject({ level: "info" });
  const saved = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
  expect(saved.compaction.modelOverrides["test/model"].reserveTokens).toBe(922000 - Math.floor(922000 * 0.8));

  // Selecting custom percent via input saves after confirmation (focus starts on 80%, so down -> 自定义).
  const custom = host({ tui: true, width: 86, inputs: ["down", "\r"], inputAnswer: "65", confirmAnswer: true });
  await custom.run("");
  expect(custom.prompts).toHaveLength(1);
  const savedCustom = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
  expect(savedCustom.compaction.modelOverrides["test/model"].reserveTokens).toBe(922000 - Math.floor(922000 * 0.65));

  // With custom override active, initial focus stays on 自定义 (marked 当前), and reset removes it after confirm.
  const reset = host({ tui: true, width: 86, inputs: ["down", "\r"], confirmAnswer: true });
  await reset.run("");
  expect(stripAnsi(reset.frames[0].filter((line) => line.includes("›"))[0])).toContain("自定义 (当前)");
  expect(reset.confirms).toHaveLength(1);
  const afterReset = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
  expect(afterReset.compaction).toBeUndefined();
});
