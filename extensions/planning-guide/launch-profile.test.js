import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchModeFromEnv, prepareLaunchProfile, RESTRICTED_MODES } from "./launch-profile.js";

const marker = "OMO_RESTRICTED_SESSION_MODE";
const planningGuide = fileURLToPath(new URL("./index.js", import.meta.url));
const readTools = "read,grep,find,ls,web_search,webfetch,request_user_input,ask_user_question";
const bytes = (dir, name) => readFileSync(join(dir, name), "utf8");
const settings = (dir) => JSON.parse(bytes(dir, "settings.json"));

async function fixture(run) {
  const home = mkdtempSync(join(tmpdir(), "omo-profile-test-"));
  try { await run(home); }
  finally { rmSync(home, { force: true, recursive: true }); }
}

test("the environment marker describes an explicitly selected process mode", () => {
  expect(RESTRICTED_MODES).toEqual(["senpi", "chat"]);
  expect(launchModeFromEnv({})).toBeUndefined();
  expect(launchModeFromEnv({ [marker]: "standard" })).toBeUndefined();
  expect(launchModeFromEnv({ [marker]: "CHAT" })).toBeUndefined();
  for (const mode of RESTRICTED_MODES) expect(launchModeFromEnv({ [marker]: mode })).toBe(mode);
  expect(() => prepareLaunchProfile(undefined, [], { [marker]: "chat" })).toThrow(/mode/i);
  expect(() => prepareLaunchProfile("standard", [], {})).toThrow(/mode/i);
});

test("chat uses the exact native tool allowlist, with hook, skill, and MCP isolation", () => {
  const env = { [marker]: "pure", HOME: "/home/example", OMO_CODING_AGENT_DIR: "/canonical", OMO_EXTERNAL_SUBAGENTS_MANIFEST: "/overlay/manifest" };
  const initial = ["--mode", "rpc", "--session", "/existing.jsonl", "--", "--attach", "--tools=write"];
  const profile = prepareLaunchProfile("chat", initial, env, { extensionPath: planningGuide });
  const separator = profile.args.indexOf("--");
  expect(profile.args.slice(separator)).toEqual(initial.slice(4));
  expect(profile.args.slice(0, separator)).toContain("--no-extensions");
  expect(profile.args[profile.args.indexOf("--tools") + 1]).toBe(readTools);
  expect(profile.args[profile.args.indexOf("--extension") + 1]).toBe(planningGuide);
  expect(profile.args).toContain("--no-approve");
  expect(profile.args).toContain("--no-skills");
  expect(profile.env.OMO_CODING_AGENT_DIR).not.toBe("/canonical");
  expect(profile.env).toMatchObject({ [marker]: "chat", OMO_SENPI_DISABLED: "1" });
  expect(profile.env.OMO_EXTERNAL_SUBAGENTS_MANIFEST).toBeUndefined();
  expect(env[marker]).toBe("pure");
  expect(initial).toHaveLength(7);
  profile.cleanup();
});

test("conflicting or host-opening arguments fail closed, including attached values and aliases", () => {
  for (const arg of ["--attach=x", "host", "remote", "daemon", "thread", "--listen", "--multi-session",
    "--headless", "--hand", "--mcp-presenter-fd", "--extension=x", "-e", "-ne", "--tools=write", "-t",
    "-nt", "-nbt", "-xt", "--approve", "-a", "--omo-senpi-task-disabled=false", "--session-mode"]) {
    expect(() => prepareLaunchProfile("chat", [arg], {})).toThrow(/not supported|not allowed|cannot/i);
  }
  // The engine consumes a value even if it looks like --; don't allow that to expose the tail as flags.
  expect(() => prepareLaunchProfile("chat", ["--session", "--", "--extension", "evil.js"], {})).toThrow(/value/i);
  expect(() => prepareLaunchProfile("chat", ["--mode", "json"], {})).toThrow(/mode/i);
  expect(() => prepareLaunchProfile("chat", [], {}, { extensionPath: "/some/other/index.js" })).toThrow(/planning-guide/);
  for (const mode of ["senpi", "chat", "pure", "purechat"]) {
    expect(() => prepareLaunchProfile(mode, ["--skill", "/canary/SKILL.md"], {})).toThrow(/skill/i);
  }
});

test("liner disables native hooks and delegation without replacing the normal tool registry", () => fixture((home) => {
  const agent = join(home, "override");
  mkdirSync(join(agent, "skills"), { recursive: true });
  const original = JSON.stringify({ defaultModel: "test-model", disabledBuiltinExtensions: ["imagegen"], enabledBuiltinExtensions: ["rules", "mcp"], defaultTools: ["read", "write"], skills: ["./custom-skills"] });
  writeFileSync(join(agent, "settings.json"), original);
  writeFileSync(join(agent, "mcp.json"), '{"mcpServers":{}}');
  writeFileSync(join(agent, "trust.json"), '{}');
  const profile = prepareLaunchProfile("liner", ["--skill", "./explicit-skill"], { HOME: home, SENPI_CODING_AGENT_DIR: agent });
  const dir = profile.env.OMO_CODING_AGENT_DIR;
  try {
    expect(profile.args).toEqual(expect.arrayContaining(["--no-approve", "--no-extensions", "--skill", "./explicit-skill"]));
    expect(profile.args).not.toContain("--tools");
    expect(profile.args[profile.args.indexOf("--exclude-tools") + 1]).toBe("eval");
    expect(profile.args).not.toContain("--no-skills");
    expect(profile.env.OMO_SENPI_DISABLED).toBe("1");
    expect(profile.env.SENPI_CODING_AGENT_DIR).toBe(dir);
    expect(profile.env.OMO_CODING_AGENT_SESSION_DIR).toBe(join(agent, "sessions", `--${process.cwd().replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`));
    expect(settings(dir)).toMatchObject({ defaultModel: "test-model", enabledBuiltinExtensions: ["rules", "mcp"], defaultTools: ["read", "write"], skills: [join(agent, "custom-skills")] });
    expect(settings(dir).disabledBuiltinExtensions).toEqual(expect.arrayContaining(["imagegen", "hooks", "rules"]));
    for (const builtin of ["mcp", "codemode"]) expect(settings(dir).disabledBuiltinExtensions).not.toContain(builtin);
    expect(statSync(join(dir, "skills")).isDirectory()).toBe(true);
    expect(bytes(dir, "mcp.json")).toBe(bytes(agent, "mcp.json"));
    expect(readdirSync(dir)).not.toContain("trust.json");
    expect(bytes(agent, "settings.json")).toBe(original);
  } finally { profile.cleanup(); }
}));

test("pure modes snapshot only needed state, disable every shipped skill contributor and MCP, and clean up", () => fixture((home) => {
  const agent = join(home, ".omo", "agent");
  mkdirSync(agent, { recursive: true });
  const original = '{"theme":"test-theme","sessionDir":"stored-sessions","packages":["example"],"skills":["./skills"],"extensions":["./evil"],"disabledBuiltinExtensions":["imagegen"],"enableSkillCommands":true}';
  writeFileSync(join(agent, "settings.json"), original);
  for (const file of ["auth.json", "models.json", "models-store.json", "mcp.json", "trust.json"]) {
    writeFileSync(join(agent, file), "{}", { mode: 0o644 });
  }
  mkdirSync(join(agent, "skills"));

  for (const mode of ["senpi", "chat", "pure", "purechat"]) {
    const requested = join(home, "preferred-sessions");
    const profile = prepareLaunchProfile(mode, ["--mode", "rpc", "--"], { HOME: home,
      OMO_CODING_AGENT_DIR: agent, SENPI_CODING_AGENT_DIR: "/ignored", PI_CODING_AGENT_DIR: "/also-ignored",
      OMO_CODING_AGENT_SESSION_DIR: requested, OMO_BUNDLED_SKILLS_DIR: "/extra/skills" });
    const dir = profile.env.OMO_CODING_AGENT_DIR;
    try {
      expect(profile.args).toEqual(expect.arrayContaining(["--no-approve", "--no-extensions", "--no-skills"]));
      expect(profile.env.OMO_SENPI_DISABLED).toBe("1");
      expect(profile.args.includes("--tools")).toBe(mode === "purechat" || mode === "chat");
      if (mode === "purechat" || mode === "chat") expect(profile.args[profile.args.indexOf("--tools") + 1]).toBe(readTools);
      expect(profile.args.at(-1)).toBe("--");
      expect(dir).not.toBe(agent);
      expect(profile.env.PI_CODING_AGENT_DIR).toBe(dir);
      expect(profile.env.OMO_CODING_AGENT_SESSION_DIR).toBe(requested);
      expect(profile.env.OMO_BUNDLED_SKILLS_DIR).toBeUndefined();
      expect(settings(dir)).toMatchObject({ theme: "test-theme", enableSkillCommands: false });
      expect(settings(dir).disabledBuiltinExtensions).toEqual(expect.arrayContaining(["imagegen", "hooks", "rules", "mcp", "codemode"]));
      for (const key of ["skills", "extensions", "packages"]) expect(settings(dir)).not.toHaveProperty(key);
      expect(readdirSync(dir).sort()).toEqual(["auth.json", "models-store.json", "models.json", "settings.json"]);
      if (process.platform !== "win32") {
        expect(statSync(dir).mode & 0o777).toBe(0o700);
        for (const file of readdirSync(dir)) expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
      }
      expect(bytes(agent, "settings.json")).toBe(original);
    } finally { profile.cleanup(); }
    profile.cleanup();
    expect(() => statSync(dir)).toThrow();
  }
}));

test("native settings.jsonc takes precedence; malformed settings never fall back", () => fixture((home) => {
  const agent = join(home, "agent");
  mkdirSync(agent);
  writeFileSync(join(agent, "settings.json"), '{"defaultModel":"older"}');
  writeFileSync(join(agent, "settings.jsonc"), '\uFEFF{ // canonical\n "defaultModel":"preferred","sessionDir":"chosen-sessions",}');
  const env = { HOME: home, PI_CODING_AGENT_DIR: agent };
  const profile = prepareLaunchProfile("pure", [], env);
  try {
    expect(settings(profile.env.OMO_CODING_AGENT_DIR).defaultModel).toBe("preferred");
    expect(profile.env.OMO_CODING_AGENT_SESSION_DIR).toBe(join(process.cwd(), "chosen-sessions"));
  } finally { profile.cleanup(); }
  writeFileSync(join(agent, "settings.jsonc"), '{ // malformed\n "defaultModel": }');
  expect(() => prepareLaunchProfile("pure", [], env)).toThrow(/settings\.jsonc/i);
  writeFileSync(join(agent, "settings.jsonc"), '[]');
  expect(() => prepareLaunchProfile("pure", [], env)).toThrow(/JSON object/i);
}));

test.skipIf(process.platform === "win32")("unsafe state-file links are neither copied nor followed", () => fixture((home) => {
  const agent = join(home, "agent");
  mkdirSync(agent);
  writeFileSync(join(home, "outside-auth.json"), "{}");
  symlinkSync(join(home, "outside-auth.json"), join(agent, "auth.json"));
  expect(() => prepareLaunchProfile("pure", [], { HOME: home, OMO_CODING_AGENT_DIR: agent })).toThrow(/auth\.json.*regular file/i);
}));
