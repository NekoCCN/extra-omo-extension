import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { commandPrefix } from "../shared/command.js";
import acpagent from "./index.js";

const exec = promisify(execFile);
const acpExtension = new URL("./index.js", import.meta.url).href;
const pickerModule = new URL("../subagent-model/model-picker.js", import.meta.url).href;

const makePeer = (promptLog) => String.raw`
const fs = require("node:fs");
const promptLog = ${JSON.stringify(promptLog)};
const send = (v) => process.stdout.write(JSON.stringify(v) + "\n");
let b = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  b += c;
  for (let i; (i = b.indexOf("\n")) >= 0;) {
    const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s",
      configOptions: [
        { id: "model", type: "select", category: "model", currentValue: "m1",
          options: [{ value: "m1", name: "Model One" }, { value: "m2", name: "Model Two" }] },
        { id: "reasoning_effort", type: "select", category: "thought_level", currentValue: "high",
          options: [{ value: "high" }, { value: "max" }] },
      ] } });
    else if (m.method === "session/set_config_option") {
      const chosen = m.params.value;
      send({ jsonrpc: "2.0", id: m.id, result: { configOptions: [
        { id: "model", type: "select", category: "model", currentValue: chosen,
          options: [{ value: "m1", name: "Model One" }, { value: "m2", name: "Model Two" }] },
        { id: "reasoning_effort", type: "select", category: "thought_level", currentValue: "high",
          options: [{ value: "high" }, { value: "max" }] },
      ] } });
    } else if (m.method === "session/prompt") {
      fs.appendFileSync(promptLog, "prompt\n");
      const text = m.params?.prompt?.[0]?.text ?? "";
      const marker = text.split(": ").pop() ?? "";
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: marker } } } });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;

async function host({ extraManifest = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "acpagent-"));
  const wrapper = join(dir, "peer.mjs");
  const broken = join(dir, "broken.mjs");
  const promptLog = join(dir, "prompts.log");
  await writeFile(wrapper, `import { defineAcpAdapter } from ${JSON.stringify(new URL("../external-subagents/acp/adapter.js", import.meta.url).href)};
export const { adapterVersion, supportsModelOverride, supportsReasoningOverride, open, probe } = defineAcpAdapter({ command: process.execPath, args: ["-e", ${JSON.stringify(makePeer(promptLog))}], allowModelOverride: true, allowReasoningOverride: true, shutdownTimeoutMs: 200 });
`);
  await writeFile(broken, `export const adapterVersion = 2; export async function probe() { return { status: "unavailable" }; }\n`);
  const manifestPath = join(dir, "manifest.json");
  await writeFile(manifestPath, JSON.stringify({
    version: 1,
    roles: { "external-fixture": wrapper, ...extraManifest.roles },
    managedModels: { "external-fixture": null, ...extraManifest.managedModels },
    ...(extraManifest.roleBindings ? { roleBindings: extraManifest.roleBindings } : {}),
    ...(extraManifest.categoryBindings ? { categoryBindings: extraManifest.categoryBindings } : {}),
    ...(extraManifest.disabledBackends ? { disabledBackends: extraManifest.disabledBackends } : {}),
  }));
  const commands = new Map();
  const tools = new Map();
  const notices = [];
  acpagent({
    on: () => {},
    registerCommand: (name, spec) => commands.set(name, spec),
    registerTool: (tool) => tools.set(tool.name, tool),
  });
  const ctx = {
    mode: "rpc", hasUI: false, cwd: dir,
    sessionEnv: { OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifestPath },
    ui: { notify: (text, level) => notices.push({ text, level }) },
  };
  async function rpc(request, commandName = "acp-model") {
    const emitted = [];
    const spec = commands.get(commandName);
    expect(spec).toBeDefined();
    await spec.handler(`--json ${JSON.stringify(request)}`, { ...ctx, ui: { notify: (text) => emitted.push(text) } });
    const raw = emitted.find((text) => text.startsWith(commandPrefix));
    expect(raw).toBeDefined();
    return JSON.parse(raw.slice(commandPrefix.length));
  }
  async function runTui(scenario) {
    const script = `
      import { mock } from "bun:test";
      const scenario = ${JSON.stringify(scenario)};
      const menus = [];
      const modelPrompts = [];
      const confirmations = [];
      const notifications = [];
      let menuStep = 0;
      let confirmStep = 0;
      mock.module(${JSON.stringify(pickerModule)}, () => ({
        async pickList(_ui, options) {
          menus.push({ title: options.title, search: options.search ?? false, details: options.details ?? [],
            items: options.items.map((item) => ({ label: item.label, value: typeof item.value === "object" && item.value ? item.value.role ?? item.value : item.value })) });
          const step = scenario.picks[menuStep++];
          if (step === undefined) return undefined;
          if (typeof step === "function") return step(options);
          if (step && typeof step === "object" && "role" in step) {
            return options.items.find((item) => item.value?.role === step.role)?.value;
          }
          if (step && typeof step === "object" && "value" in step) {
            return options.items.find((item) => item.value === step.value)?.value;
          }
          return step;
        },
        async pickModel(_ui, models, routeName) {
          modelPrompts.push({ models, routeName });
          return scenario.pickModel ?? undefined;
        },
      }));
      const { default: register } = await import(${JSON.stringify(acpExtension)});
      let handler;
      register({ on() {}, registerCommand(name, spec) { if (name === "acp-model") handler = spec.handler; } });
      await handler("", {
        mode: "tui", hasUI: true, cwd: ${JSON.stringify(dir)},
        sessionEnv: { OMO_EXTERNAL_SUBAGENTS_MANIFEST: ${JSON.stringify(manifestPath)} },
        ui: {
          async confirm(title, message) {
            confirmations.push({ title, message });
            const reply = scenario.confirms?.[confirmStep++];
            return reply ?? true;
          },
          notify(message, type) { notifications.push({ message, type }); },
        },
      });
      console.log(JSON.stringify({ menus, modelPrompts, confirmations, notifications }));
    `;
    const { stdout } = await exec(process.execPath, ["-e", script], {
      env: { ...process.env, ACP_PROMPT_LOG: promptLog },
    });
    return JSON.parse(stdout);
  }
  return { rpc, runTui, ctx, dir, wrapper, broken, manifestPath, promptLog, notices, commands, tools };
}

test("registers only the acp-model command", () => {
  const names = [];
  acpagent({ on() {}, registerCommand: (name) => names.push(name) });
  expect(names).toEqual(["acp-model"]);
});

test("list reports every manifest role with its managed model", async () => {
  const h = await host();
  try {
    const out = await h.rpc({ action: "list" });
    expect(out.ok).toBe(true);
    expect(out.result.agents.map((a) => a.role)).toEqual(["external-fixture"]);
    expect(out.result.agents[0]).toMatchObject({ backend: "fixture", registered: true, managedModel: null });
    expect(out.result.agents[0].enabled).toBe(true);
  } finally { await rm(h.dir, { recursive: true, force: true }); }
});

test("models reports what the backend really advertises", async () => {
  const h = await host();
  try {
    const out = await h.rpc({ action: "models", role: "external-fixture" });
    expect(out.ok).toBe(true);
    expect(out.result.status).toBe("ready");
    expect(out.result.models.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(out.result.reasoning.map((r) => r.id)).toEqual(["high", "max"]);
  } finally { await rm(h.dir, { recursive: true, force: true }); }
});

test("health probes a role without sending a model turn", async () => {
  const h = await host();
  try {
    const out = await h.rpc({ action: "health", role: "external-fixture" });
    expect(out.ok).toBe(true);
    expect(out.result.health.status).toBe("ready");
    expect(out.result.health.verification).toBe("not_run");
    expect(await readFile(h.promptLog, "utf8").catch((error) => error.code)).toBe("ENOENT");
  } finally { await rm(h.dir, { recursive: true, force: true }); }
});

test("health does not open unsupported adapters and sanitizes peer model labels", async () => {
  const h = await host();
  try {
    const legacy = join(h.dir, "legacy.mjs");
    const probe = join(h.dir, "probe.mjs");
    await writeFile(legacy, `export function open() { throw new Error("must not open"); }`);
    await writeFile(probe, `export async function probe() { return {
      backend: "generic", status: "ready", stage: "ready", secret: "PRIVATE_DATA",
      model: { choices: [{ id: "m1", label: "/private/credential-file" }] }
    }; }`);
    await writeFile(h.manifestPath, JSON.stringify({
      version: 1, roles: { "external-legacy": legacy, "external-probe": probe },
    }));
    const unsupported = await h.rpc({ action: "health", role: "external-legacy" });
    expect(unsupported).toMatchObject({ ok: true, result: { health: { status: "unsupported" } } });
    const supported = await h.rpc({ action: "health", role: "external-probe" });
    expect(supported).toMatchObject({ ok: true, result: { health: {
      model: { choices: [{ id: "m1", label: "[redacted]" }] },
    } } });
    expect(JSON.stringify(supported)).not.toContain("PRIVATE_DATA");
  } finally { await rm(h.dir, { recursive: true, force: true }); }
});

test("an unknown role is a structured error, not a crash", async () => {
  const h = await host();
  try {
    const out = await h.rpc({ action: "health", role: "external-nope" });
    expect(out.ok).toBe(false);
  } finally { await rm(h.dir, { recursive: true, force: true }); }
});

test("a non-TUI caller never opens a picker", async () => {
  const h = await host();
  try {
    const spec = h.commands.get("acp-model");
    await spec.handler("", h.ctx);
    expect(h.notices.some((n) => n.level === "warning")).toBe(true);
  } finally { await rm(h.dir, { recursive: true, force: true }); }
});

test("set saves a confirmed model, refuses an unadvertised one and only clears on explicit null", async () => {
  const h = await host();
  try {
    const route = { role: "external-fixture" };
    const set = await h.rpc({ action: "set", ...route, model: "m2" });
    expect(set).toMatchObject({ ok: true, result: { changed: true, managedModel: "m2" } });
    const unknown = await h.rpc({ action: "set", ...route, model: "not-advertised" });
    expect(unknown).toMatchObject({ ok: false, error: { code: "external_model_unconfirmed" } });
    const omitted = await h.rpc({ action: "set", ...route });
    expect(omitted).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    const after = await h.rpc({ action: "models", ...route });
    expect(after.result).toMatchObject({ configured: "m2", selected: "m2" });
    const clear = await h.rpc({ action: "set", ...route, model: null });
    expect(clear).toMatchObject({ ok: true, result: { changed: true, managedModel: null } });
  } finally { await rm(h.dir, { recursive: true, force: true }); }
});

test("set rejects a malformed model id before probing", async () => {
  const h = await host();
  try {
    const out = await h.rpc({ action: "set", role: "external-fixture", model: "  " });
    expect(out.ok).toBe(false);
  } finally { await rm(h.dir, { recursive: true, force: true }); }
});

test("canonical acp-model list includes enabled state, managed flag, bound routes, and staged scope", async () => {
  const h = await host();
  try {
    await writeFile(h.manifestPath, JSON.stringify({
      version: 1,
      roles: { "external-fixture": h.wrapper, "external-readonly": h.wrapper },
      managedModels: { "external-fixture": "m1" },
      disabledBackends: { "external-readonly": true },
      roleBindings: { "delivery-worker": { backend: "external-fixture", model: null } },
      categoryBindings: { "deep-low": { backend: "external-readonly", model: null } },
    }));
    const out = await h.rpc({ action: "list" }, "acp-model");
    expect(out).toMatchObject({
      ok: true,
      command: "acp-model",
      result: { scope: "next_staged_runtime", restartRequired: true },
    });
    expect(out.result.agents).toEqual([
      expect.objectContaining({
        role: "external-fixture",
        enabled: true,
        managed: true,
        managedModel: "m1",
        boundRoles: ["delivery-worker"],
        boundCategories: [],
      }),
      expect.objectContaining({
        role: "external-readonly",
        enabled: false,
        managed: false,
        managedModel: null,
        boundRoles: [],
        boundCategories: ["deep-low"],
      }),
    ]);
  } finally { await rm(h.dir, { recursive: true, force: true }); }
});

test("acp-model models without role catalogues enabled backends without masking individual failure", async () => {
  const h = await host();
  try {
    await writeFile(h.manifestPath, JSON.stringify({
      version: 1,
      roles: {
        "external-fixture": h.wrapper,
        "external-broken": h.broken,
        "external-disabled": h.wrapper,
      },
      managedModels: { "external-fixture": null },
      disabledBackends: { "external-disabled": true },
    }));
    const out = await h.rpc({ action: "models" }, "acp-model");
    expect(out).toMatchObject({ ok: true, command: "acp-model" });
    expect(out.result.roles.map((r) => r.role)).toEqual(["external-broken", "external-fixture"]);
    expect(out.result.roles[0]).toMatchObject({ role: "external-broken", enabled: true, status: "unavailable", models: [] });
    expect(out.result.roles[1]).toMatchObject({
      role: "external-fixture",
      enabled: true,
      managed: true,
      status: "ready",
      models: [{ id: "m1", label: "Model One" }, { id: "m2", label: "Model Two" }],
    });
    const disabledRole = await h.rpc({ action: "models", role: "external-disabled" }, "acp-model");
    expect(disabledRole).toMatchObject({
      ok: true,
      result: { role: "external-disabled", enabled: false, managed: false, status: "ready" },
    });
    expect(disabledRole.result.models.map((m) => m.id)).toEqual(["m1", "m2"]);
  } finally { await rm(h.dir, { recursive: true, force: true }); }
});

test("acp-model health requires confirm=true for paid verify", async () => {
  const h = await host();
  try {
    for (const confirmation of [{}, { confirm: false }]) {
      const denied = await h.rpc({ action: "health", role: "external-fixture", verify: true, ...confirmation });
      expect(denied).toMatchObject({ ok: false, command: "acp-model", error: { code: "confirmation_required" } });
    }
    expect(await readFile(h.promptLog, "utf8").catch((error) => error.code)).toBe("ENOENT");
    const confirmed = await h.rpc({ action: "health", role: "external-fixture", verify: true, confirm: true }, "acp-model");
    expect(confirmed).toMatchObject({
      ok: true,
      command: "acp-model",
      result: { role: "external-fixture", health: { status: "ready", verification: "passed" } },
    });
  } finally { await rm(h.dir, { recursive: true, force: true }); }
});

test("acp-model enable and disable persist disabledBackends atomically for managed and read-only roles", async () => {
  const h = await host();
  try {
    await writeFile(h.manifestPath, JSON.stringify({
      version: 1,
      roles: { "external-fixture": h.wrapper, "external-readonly": h.wrapper },
      managedModels: { "external-fixture": null },
    }));
    const disabled = await h.rpc({ action: "disable", role: "external-readonly" }, "acp-model");
    expect(disabled).toMatchObject({
      ok: true,
      command: "acp-model",
      result: { role: "external-readonly", enabled: false, managed: false, changed: true, scope: "next_staged_runtime", restartRequired: true },
    });
    expect(JSON.parse(await readFile(h.manifestPath, "utf8")).disabledBackends).toEqual({ "external-readonly": true });
    const noop = await h.rpc({ action: "disable", role: "external-readonly" }, "acp-model");
    expect(noop.result).toMatchObject({ enabled: false, changed: false });
    const enabled = await h.rpc({ action: "enable", role: "external-readonly", confirm: true }, "acp-model");
    expect(enabled.result).toMatchObject({ role: "external-readonly", enabled: true, changed: true });
    expect(JSON.parse(await readFile(h.manifestPath, "utf8")).disabledBackends).toEqual({});
    const unknown = await h.rpc({ action: "disable", role: "external-missing" }, "acp-model");
    expect(unknown).toMatchObject({ ok: false, error: { code: "unknown_role" } });
  } finally { await rm(h.dir, { recursive: true, force: true }); }
});

test("acp-model TUI lists enabled state and bindings, drills down read-only models without writing, and confirms edits", async () => {
  const h = await host();
  try {
    await writeFile(h.manifestPath, JSON.stringify({
      version: 1,
      roles: { "external-fixture": h.wrapper, "external-readonly": h.wrapper },
      managedModels: { "external-fixture": null },
      disabledBackends: { "external-readonly": true },
      roleBindings: { "delivery-worker": { backend: "external-fixture", model: null } },
      categoryBindings: { "deep-low": { backend: "external-readonly", model: null } },
    }));

    // 1. Read-only role: list shows enabled state + bindings; drill-down to searchable models works without set/clear and never writes.
    const readonlyBefore = await readFile(h.manifestPath, "utf8");
    const readonlyUi = await h.runTui({
      picks: [{ role: "external-readonly" }, { value: "models" }, { value: "m2" }, { value: "back" }],
    });
    const listMenu = readonlyUi.menus[0];
    expect(listMenu.search).toBe(true);
    expect(listMenu.items.find((i) => i.value === "external-fixture").label).toContain("已启用");
    expect(listMenu.items.find((i) => i.value === "external-fixture").label).toContain("角色:delivery-worker");
    expect(listMenu.items.find((i) => i.value === "external-readonly").label).toContain("已禁用");
    expect(listMenu.items.find((i) => i.value === "external-readonly").label).toContain("分类:deep-low");
    expect(listMenu.details.join("\n")).toContain("staged");
    expect(listMenu.details.join("\n")).toContain("原生 OMO");

    const readonlyRoleMenu = readonlyUi.menus[1];
    expect(readonlyRoleMenu.items.map((i) => i.value)).toEqual(["models", "enable", "health", "verify", "back"]);
    const readonlyModelsMenu = readonlyUi.menus[2];
    expect(readonlyModelsMenu.search).toBe(true);
    expect(readonlyModelsMenu.title).toContain("只读");
    expect(readonlyModelsMenu.items.map((i) => i.value)).toEqual(["m1", "m2"]);
    expect(readonlyUi.confirmations).toHaveLength(0);
    expect(await readFile(h.manifestPath, "utf8")).toBe(readonlyBefore);

    // 2. Managed role: confirmed set, confirmed clear, confirmed disable/enable, and cancelled vs confirmed verify.
    const managedUi = await h.runTui({
      picks: [
        { role: "external-fixture" },
        { value: "set" },
        { value: "clear" },
        { value: "disable" },
        { value: "health" },
        { value: "verify" }, // cancelled confirm -> no prompt
        { value: "verify" }, // confirmed -> prompt sent
        { value: "back" },
      ],
      pickModel: "m2",
      confirms: [true, true, true, false, true],
    });
    expect(managedUi.modelPrompts).toEqual([{ models: ["m1", "m2"], routeName: "ACP · external-fixture" }]);
    expect(managedUi.confirmations).toHaveLength(5);
    expect(managedUi.confirmations[0].message).toContain("staged");
    expect(managedUi.confirmations[2].title).toContain("禁用");
    expect(JSON.parse(await readFile(h.manifestPath, "utf8"))).toMatchObject({
      managedModels: { "external-fixture": null },
      disabledBackends: { "external-fixture": true, "external-readonly": true },
    });
    expect((await readFile(h.promptLog, "utf8")).trim().split("\n")).toHaveLength(1);
    expect(managedUi.notifications.some((n) => n.message.includes("Verify：passed"))).toBe(true);

    // 3. Re-enable from TUI after confirmation, and verify cancelled set/disable confirmations never write.
    const reenableUi = await h.runTui({
      picks: [{ role: "external-fixture" }, { value: "enable" }, { value: "back" }],
      confirms: [true],
    });
    expect(reenableUi.confirmations[0].title).toContain("启用");
    expect(JSON.parse(await readFile(h.manifestPath, "utf8")).disabledBackends).toEqual({ "external-readonly": true });

    const beforeCancel = await readFile(h.manifestPath, "utf8");
    const cancelledUi = await h.runTui({
      picks: [{ role: "external-fixture" }, { value: "set" }, { value: "disable" }, { value: "back" }],
      pickModel: "m2",
      confirms: [false, false],
    });
    expect(cancelledUi.confirmations).toHaveLength(2);
    expect(await readFile(h.manifestPath, "utf8")).toBe(beforeCancel);
  } finally { await rm(h.dir, { recursive: true, force: true }); }
});

test("acp-model set writes managed defaults, rejects read-only roles and confirm=false", async () => {
  const h = await host();
  try {
    await writeFile(h.manifestPath, JSON.stringify({
      version: 1,
      roles: { "external-fixture": h.wrapper, "external-readonly": h.wrapper },
      managedModels: { "external-fixture": null },
    }));
    const set = await h.rpc({ action: "set", role: "external-fixture", model: "m2", confirm: true }, "acp-model");
    expect(set).toMatchObject({
      ok: true,
      command: "acp-model",
      result: { role: "external-fixture", managedModel: "m2", changed: true, scope: "next_staged_runtime", restartRequired: true },
    });
    const denied = await h.rpc({ action: "set", role: "external-fixture", model: "m1", confirm: false }, "acp-model");
    expect(denied).toMatchObject({ ok: false, error: { code: "confirmation_required" } });
    const readonly = await h.rpc({ action: "set", role: "external-readonly", model: "m1", confirm: true }, "acp-model");
    expect(readonly).toMatchObject({ ok: false, error: { code: "external_model_read_only" } });
    const cleared = await h.rpc({ action: "set", role: "external-fixture", model: null, confirm: true }, "acp-model");
    expect(cleared).toMatchObject({ ok: true, result: { managedModel: null, changed: true } });
    const spec = h.commands.get("acp-model");
    await spec.handler("", h.ctx);
    expect(h.notices.some((n) => n.level === "warning" && n.text.includes("/acp-model --json"))).toBe(true);
  } finally { await rm(h.dir, { recursive: true, force: true }); }
});

test("acp-model models returns exact refs, one-shot selectability without managedModels, and non-selectable diagnostics", async () => {
  const h = await host();
  try {
    const slashOverride = join(h.dir, "slash-override.mjs");
    const readonlyReady = join(h.dir, "readonly-ready.mjs");
    const authRequired = join(h.dir, "auth-required.mjs");
    const emptyReady = join(h.dir, "empty-ready.mjs");
    await writeFile(slashOverride, `export const adapterVersion = 2;
export const supportsModelOverride = true;
export async function probe() {
  return {
    backend: "generic", status: "ready", stage: "ready",
    secret: "TOP_SECRET_TOKEN",
    model: {
      configured: null, selected: "openrouter/anthropic/claude-sonnet-4", match: "not_configured",
      choices: [
        { id: "openrouter/anthropic/claude-sonnet-4", label: "Claude Sonnet 4" },
        { id: "bad model id", label: "Has Whitespace" },
        { id: "/private/key-path", label: "/private/key-path" },
      ],
    },
  };
}`);
    await writeFile(readonlyReady, `export const adapterVersion = 2;
export const supportsModelOverride = false;
export async function probe() {
  return {
    backend: "generic", status: "ready", stage: "ready",
    model: { configured: null, selected: "ro-1", match: "not_configured", choices: [{ id: "ro-1", label: "Read Only One" }] },
  };
}`);
    await writeFile(authRequired, `export const adapterVersion = 2;
export const supportsModelOverride = true;
export async function probe() {
  return {
    backend: "generic", status: "auth_required", auth: "required", stage: "session",
    model: { configured: null, selected: null, match: "unknown", choices: [{ id: "gated-1", label: "Gated" }] },
  };
}`);
    await writeFile(emptyReady, `export const adapterVersion = 2;
export const supportsModelOverride = true;
export async function probe() {
  return { backend: "generic", status: "ready", stage: "ready", model: { configured: null, selected: null, match: "not_configured", choices: [] } };
}`);
    await writeFile(h.manifestPath, JSON.stringify({
      version: 1,
      roles: {
        "external-slash": slashOverride,
        "external-ro": readonlyReady,
        "external-auth": authRequired,
        "external-empty": emptyReady,
        "external-disabled": slashOverride,
      },
      disabledBackends: { "external-disabled": true },
    }));

    const out = await h.rpc({ action: "models" });
    expect(out.ok).toBe(true);
    expect(out.result.roles.map((r) => r.role)).toEqual(["external-auth", "external-empty", "external-ro", "external-slash"]);

    const slash = out.result.roles.find((r) => r.role === "external-slash");
    expect(slash.managed).toBe(false);
    expect(slash.supportsModelOverride).toBe(true);
    expect(slash.models).toEqual([
      {
        id: "openrouter/anthropic/claude-sonnet-4",
        label: "Claude Sonnet 4",
        ref: "acp:external-slash/openrouter/anthropic/claude-sonnet-4",
        selectable: true,
      },
      {
        id: "bad model id",
        label: "Has Whitespace",
        ref: null,
        selectable: false,
        reason: "non_portable_model_id",
      },
      {
        id: "[redacted]",
        label: "[redacted]",
        ref: null,
        selectable: false,
        reason: "non_portable_model_id",
      },
    ]);
    expect(JSON.stringify(out)).not.toContain("TOP_SECRET_TOKEN");
    expect(JSON.stringify(out)).not.toContain("/private/key-path");

    const ro = out.result.roles.find((r) => r.role === "external-ro");
    expect(ro.models).toEqual([
      {
        id: "ro-1",
        label: "Read Only One",
        ref: "acp:external-ro/ro-1",
        selectable: false,
        reason: "override_unsupported",
      },
    ]);

    const auth = out.result.roles.find((r) => r.role === "external-auth");
    expect(auth.models).toEqual([
      {
        id: "gated-1",
        label: "Gated",
        ref: "acp:external-auth/gated-1",
        selectable: false,
        reason: "auth_required",
      },
    ]);

    const empty = out.result.roles.find((r) => r.role === "external-empty");
    expect(empty.status).toBe("ready");
    expect(empty.models).toEqual([]);

    const disabled = await h.rpc({ action: "models", role: "external-disabled" });
    expect(disabled.ok).toBe(true);
    expect(disabled.result.enabled).toBe(false);
    expect(disabled.result.models[0]).toMatchObject({
      ref: "acp:external-disabled/openrouter/anthropic/claude-sonnet-4",
      selectable: false,
      reason: "backend_disabled",
    });
    expect(await readFile(h.promptLog, "utf8").catch((error) => error.code)).toBe("ENOENT");
  } finally { await rm(h.dir, { recursive: true, force: true }); }
});

test("acp-model TUI first screen provides searchable 模型列表 cross-backend catalogue without writing or probing disabled backends", async () => {
  const h = await host();
  try {
    const readonlyReady = join(h.dir, "readonly-ready.mjs");
    const emptyReady = join(h.dir, "empty-ready.mjs");
    const disabledProbeMarker = join(h.dir, "disabled-probed.log");
    const disabledSpy = join(h.dir, "disabled-spy.mjs");
    await writeFile(readonlyReady, `export const adapterVersion = 2;
export const supportsModelOverride = false;
export async function probe() {
  return { backend: "generic", status: "ready", stage: "ready", model: { configured: null, selected: "ro-1", match: "not_configured", choices: [{ id: "ro-1", label: "Read Only One" }] } };
}`);
    await writeFile(emptyReady, `export const adapterVersion = 2;
export const supportsModelOverride = true;
export async function probe() {
  return { backend: "generic", status: "ready", stage: "ready", model: { configured: null, selected: null, match: "not_configured", choices: [] } };
}`);
    await writeFile(disabledSpy, `import { writeFileSync } from "node:fs";
export const adapterVersion = 2;
export const supportsModelOverride = true;
export async function probe() {
  writeFileSync(${JSON.stringify(disabledProbeMarker)}, "probed");
  return { backend: "generic", status: "ready", stage: "ready", model: { choices: [{ id: "secret-m" }] } };
}`);
    await writeFile(h.manifestPath, JSON.stringify({
      version: 1,
      roles: {
        "external-fixture": h.wrapper,
        "external-ro": readonlyReady,
        "external-empty": emptyReady,
        "external-broken": h.broken,
        "external-disabled": disabledSpy,
      },
      disabledBackends: { "external-disabled": true },
    }));
    const beforeManifest = await readFile(h.manifestPath, "utf8");

    const ui = await h.runTui({
      picks: [
        { value: "all_models" },
        { value: "acp:external-fixture/m1" },
        { value: "all_models" },
        { value: "acp:external-ro/ro-1" },
      ],
    });

    const firstMenu = ui.menus[0];
    expect(firstMenu.search).toBe(true);
    expect(firstMenu.items[0].value).toBe("all_models");
    expect(firstMenu.items[0].label).toContain("模型列表");
    expect(firstMenu.items.find((i) => i.value === "external-disabled").label).toContain("已禁用");

    const catalogueMenu = ui.menus[1];
    expect(catalogueMenu.title).toBe("模型列表");
    expect(catalogueMenu.search).toBe(true);
    expect(catalogueMenu.details.join("\n")).toContain("已跳过 1 个已禁用后端");
    const labels = catalogueMenu.items.map((i) => i.label);
    expect(labels.some((l) => l.includes("acp:external-fixture/m1") && l.includes("可单次派发"))).toBe(true);
    expect(labels.some((l) => l.includes("acp:external-ro/ro-1") && l.includes("仅只读通告"))).toBe(true);
    expect(labels.some((l) => l.includes("external-empty") && l.includes("无已通告模型"))).toBe(true);
    expect(labels.some((l) => l.includes("external-broken") && l.includes("unavailable"))).toBe(true);
    expect(labels.some((l) => l.includes("external-disabled") || l.includes("secret-m"))).toBe(false);

    expect(ui.notifications.some((n) => n.level !== "error" && n.message.includes("acp:external-fixture/m1"))).toBe(true);
    expect(ui.notifications.some((n) => n.type === "warning" && n.message.includes("acp:external-ro/ro-1"))).toBe(true);
    expect(await readFile(disabledProbeMarker, "utf8").catch((error) => error.code)).toBe("ENOENT");
    expect(await readFile(h.promptLog, "utf8").catch((error) => error.code)).toBe("ENOENT");
    expect(await readFile(h.manifestPath, "utf8")).toBe(beforeManifest);
  } finally { await rm(h.dir, { recursive: true, force: true }); }
});

test("registers read-only acp_models tool for Task/DAG discovery without model prompt or secrets", async () => {
  const h = await host();
  try {
    const tool = h.tools.get("acp_models");
    expect(tool).toBeDefined();
    expect(tool.description).toMatch(/only when the user explicitly/i);
    expect(tool.description).toMatch(/not .*routine .*dispatch/i);
    expect(tool.runs).toBe("brain");
    expect(tool.parameters).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: { backend: { type: "string" } },
    });

    const large = join(h.dir, "large.mjs");
    const readonlyReady = join(h.dir, "readonly-ready.mjs");
    await writeFile(large, `export const adapterVersion = 2;
export const supportsModelOverride = true;
export async function probe() {
  const choices = Array.from({ length: 60 }, (_, idx) => ({ id: "model-" + idx, label: "Model " + idx }));
  return { backend: "generic", status: "ready", stage: "ready", secret: "ADAPTER_SECRET",
    model: { configured: null, selected: "model-55", match: "not_configured", choices } };
}`);
    await writeFile(readonlyReady, `export const adapterVersion = 2;
export const supportsModelOverride = false;
export async function probe() {
  return { backend: "generic", status: "ready", stage: "ready",
    model: { configured: null, selected: "ro-1", match: "not_configured", choices: [{ id: "ro-1", label: "RO 1" }] } };
}`);
    await writeFile(h.manifestPath, JSON.stringify({
      version: 1,
      roles: {
        "external-fixture": h.wrapper,
        "external-ro": readonlyReady,
        "external-large": large,
        "external-broken": h.broken,
        "external-disabled": h.wrapper,
      },
      disabledBackends: { "external-disabled": true },
    }));

    const all = await tool.execute("t1", {}, undefined, undefined, h.ctx);
    expect(all.isError).toBeFalsy();
    const allText = all.content.map((c) => c.text).join("\n");
    expect(allText).toContain("acp:external-fixture/m1");
    expect(allText).toContain("[selectable");
    expect(allText).toContain("acp:external-ro/ro-1");
    expect(allText).toContain("[read-only: override_unsupported]");
    expect(allText).toContain("external-broken");
    expect(allText).toContain("unavailable");
    expect(allText).not.toContain("external-disabled");
    expect(allText).not.toContain("ADAPTER_SECRET");
    expect(allText).not.toContain(h.manifestPath);
    expect(allText).not.toContain(h.wrapper);
    expect(allText).toContain("acp:external-large/model-55");
    expect(all.details.truncated).toBe(true);
    expect(all.details.roles.find((r) => r.role === "external-large").models.length).toBeLessThanOrEqual(40);
    expect(all.details.roles.find((r) => r.role === "external-large").models.some((m) => m.id === "model-55")).toBe(true);

    const byBackend = await tool.execute("t2", { backend: "fixture" }, undefined, undefined, h.ctx);
    expect(byBackend.isError).toBeFalsy();
    expect(byBackend.details.roles.map((r) => r.role)).toEqual(["external-fixture"]);
    expect(byBackend.content[0].text).toContain("acp:external-fixture/m2");

    const disabled = await tool.execute("t3", { backend: "external-disabled" }, undefined, undefined, h.ctx);
    expect(disabled.isError).toBeFalsy();
    expect(disabled.details.roles).toEqual([expect.objectContaining({ role: "external-disabled", enabled: false, status: "disabled", models: [] })]);
    expect(disabled.content[0].text).toContain("disabled");

    const unknown = await tool.execute("t4", { backend: "external-missing" }, undefined, undefined, h.ctx);
    expect(unknown.isError).toBe(true);

    const invalid = await tool.execute("t5", { backend: "", extra: true }, undefined, undefined, h.ctx);
    expect(invalid.isError).toBe(true);

    expect(await readFile(h.promptLog, "utf8").catch((error) => error.code)).toBe("ENOENT");
  } finally { await rm(h.dir, { recursive: true, force: true }); }
});
