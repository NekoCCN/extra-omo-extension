import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandPrefix } from "../shared/command.js";
import acpagent from "./index.js";

const peer = String.raw`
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
    }
  }
});
`;

async function host() {
  const dir = await mkdtemp(join(tmpdir(), "acpagent-"));
  const wrapper = join(dir, "peer.mjs");
  await writeFile(wrapper, `import { defineAcpAdapter } from ${JSON.stringify(new URL("../external-subagents/acp/adapter.js", import.meta.url).href)};
export const { adapterVersion, supportsModelOverride, supportsReasoningOverride, open, probe } = defineAcpAdapter({ command: process.execPath, args: ["-e", ${JSON.stringify(peer)}], allowModelOverride: true, allowReasoningOverride: true, shutdownTimeoutMs: 200 });
`);
  const manifestPath = join(dir, "manifest.json");
  await writeFile(manifestPath, JSON.stringify({ version: 1, roles: { "external-fixture": wrapper }, managedModels: { "external-fixture": null } }));
  const commands = new Map();
  const notices = [];
  acpagent({
    on: () => {},
    registerCommand: (name, spec) => commands.set(name, spec),
  });
  const ctx = {
    mode: "rpc", hasUI: false, cwd: dir,
    sessionEnv: { OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifestPath },
    ui: { notify: (text, level) => notices.push({ text, level }) },
  };
  async function rpc(request) {
    const emitted = [];
    const spec = commands.get("acpagent");
    expect(spec).toBeDefined();
    await spec.handler(`--json ${JSON.stringify(request)}`, { ...ctx, ui: { notify: (text) => emitted.push(text) } });
    const raw = emitted.find((text) => text.startsWith(commandPrefix));
    expect(raw).toBeDefined();
    return JSON.parse(raw.slice(commandPrefix.length));
  }
  return { rpc, ctx, dir, notices, commands };
}

test("list reports every manifest role with its managed model", async () => {
  const h = await host();
  try {
    const out = await h.rpc({ action: "list" });
    expect(out.ok).toBe(true);
    expect(out.result.agents.map((a) => a.role)).toEqual(["external-fixture"]);
    expect(out.result.agents[0]).toMatchObject({ backend: "fixture", registered: true, managedModel: null });
    expect(out.result.agents[0]).not.toHaveProperty("enabled");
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
    const spec = h.commands.get("acpagent");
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
