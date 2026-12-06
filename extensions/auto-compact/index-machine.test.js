import { expect, mock, test } from "bun:test";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandPrefix } from "../shared/command.js";

let agentDir = await mkdtemp(join(tmpdir(), "ac-host-"));
mock.module("@earendil-works/pi-coding-agent", () => ({ getAgentDir: () => agentDir }));

const { registerAutoCompact } = await import("./index.js");

const theme = { bold: (text) => text, fg: (_role, text) => text };
const model = { provider: "test", id: "model", contextWindow: 922000 };
const terminal = {
  Key: { escape: "\x1b", ctrl: () => "\x03" },
  matchesKey: (input, key) => input === key,
  truncateToWidth: (text) => text,
};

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

function host({ tui = false } = {}) {
  const notices = [];
  let rendered = [];
  const commands = new Map();
  registerAutoCompact({ registerCommand: (name, command) => commands.set(name, command) }, async () => terminal);
  const ctx = {
    ...(tui ? { hasUI: true, mode: "tui" } : {}),
    model,
    getContextUsage: () => ({ contextWindow: 922000, tokens: 1000 }),
    ui: {
      notify: (text, level) => notices.push({ text, level }),
      custom: async (view) => {
        let answer;
        const component = view({ requestRender() {} }, theme, {}, (value) => { answer = value; });
        rendered = component.render(40);
        component.handleInput("\x1b");
        return answer;
      },
    },
  };
  return {
    notices,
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
