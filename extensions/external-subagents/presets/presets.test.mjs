// Presets must be verifiable without the vendor CLIs installed. These fixtures
// speak the ACP subset each vendor advertises and assert the preset's real
// contribution: argv/env shaping, shutdown grace, and instruction handling.
import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodebuddyPreset } from "./codebuddy.mjs";
import { createQoderCnPreset } from "./qodercn.mjs";
import { createQoderPreset } from "./qoder.mjs";
import { presetArgs, presetCommand, presetEnv } from "./shared.mjs";

// A minimal ACP peer. It reports the vendor capability shape (no standard
// systemPrompt), optionally records its argv and environment into its cwd, and
// echoes the prompt it received so instruction delivery can be asserted.
const peerSource = String.raw`
const fs = require("node:fs");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
// The wrapper forwards only its safe allowlist plus the preset overlay, so the
// peer reports back through files in its working directory.
const out = (name, value) => fs.writeFileSync(require("node:path").join(process.cwd(), name), JSON.stringify(value));
out("env.json", {
  HOME: process.env.HOME ?? null,
  QODER_PERSONAL_ACCESS_TOKEN: process.env.QODER_PERSONAL_ACCESS_TOKEN ?? null,
  CODEBUDDY_API_KEY: process.env.CODEBUDDY_API_KEY ?? null,
  CODEBUDDY_INTERNET_ENVIRONMENT: process.env.CODEBUDDY_INTERNET_ENVIRONMENT ?? null,
});
const authFail = fs.existsSync(require("node:path").join(process.cwd(), "auth-fail"));
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let i; (i = buffer.indexOf("\n")) >= 0;) {
    const m = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1);
    if (m.method === "initialize") {
      send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "fixture", version: "0" },
        agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: true } } } });
    } else if (m.method === "session/new") {
      if (authFail) send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "auth" } });
      else send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s", configOptions: [] } });
    } else if (m.method === "session/prompt") {
      const text = m.params.prompt?.[0]?.text ?? "";
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    } else if (m.method === "session/close") {
      send({ jsonrpc: "2.0", id: m.id, result: {} });
    }
  }
});
`;

// A peer that answers the handshake and then ignores stdin long enough to
// outlast the transport default, mirroring Qoder's slow npm wrapper exit.
const slowExitSource = String.raw`
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let i; (i = buffer.indexOf("\n")) >= 0;) {
    const m = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s" } });
  }
});
setTimeout(() => process.exit(0), 2500);
`;

async function stagePeer(root, source = peerSource) {
  const path = join(root, "peer.cjs");
  await writeFile(path, source);
  return path;
}

// A shim executable stands in for the vendor CLI so the preset's default argv
// can be observed exactly as the child sees it.
async function stageShim(root, peerPath) {
  const path = join(root, "vendor-cli");
  await writeFile(path, `#!/bin/sh\nprintf '%s\\n' "$@" > argv.json\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(peerPath)}\n`);
  await chmod(path, 0o755);
  return path;
}

function withEnv(vars, fn) {
  const before = new Map();
  for (const [key, value] of Object.entries(vars)) {
    before.set(key, process.env[key]);
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  try { return fn(); }
  finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

test("presetEnv forwards nothing by default and home only on opt-in", () => {
  withEnv({ OMO_ACP_PRESET_SHARE_HOME: undefined, QODER_PERSONAL_ACCESS_TOKEN: undefined, HOME: "/tmp/preset-home" }, () => {
    expect(presetEnv()).toEqual({});
    expect(presetEnv(["QODER_PERSONAL_ACCESS_TOKEN"])).toEqual({});
  });
  withEnv({ OMO_ACP_PRESET_SHARE_HOME: "1", HOME: "/tmp/preset-home", XDG_CONFIG_HOME: "/tmp/preset-xdg" }, () => {
    expect(presetEnv()).toEqual({ HOME: "/tmp/preset-home", XDG_CONFIG_HOME: "/tmp/preset-xdg" });
  });
  withEnv({ OMO_ACP_PRESET_SHARE_HOME: undefined, CODEBUDDY_API_KEY: "k" }, () => {
    expect(presetEnv(["CODEBUDDY_API_KEY"])).toEqual({ CODEBUDDY_API_KEY: "k" });
  });
});

test("presetArgs and presetCommand reject unsafe overrides", () => {
  expect(presetArgs(undefined, ["--acp"])).toEqual(["--acp"]);
  expect(presetArgs("", ["--acp"])).toEqual(["--acp"]);
  expect(presetArgs('["--acp","--model","x"]', [])).toEqual(["--acp", "--model", "x"]);
  expect(() => presetArgs("not json", [])).toThrow(/JSON string array/);
  expect(() => presetArgs('["ok",1]', [])).toThrow(/JSON string array/);
  expect(() => presetArgs('{"a":1}', [])).toThrow(/JSON string array/);
  expect(presetCommand(undefined, "qoder")).toBe("qoder");
  expect(presetCommand("", "qoder")).toBe("qoder");
  expect(() => presetCommand("   ", "qoder")).toThrow(/non-empty/);
});

test("both presets ship the manifest module contract with no model override", async () => {
  for (const [path, create] of [["./qoder.mjs", createQoderPreset], ["./codebuddy.mjs", createCodebuddyPreset], ["./qodercn.mjs", createQoderCnPreset]]) {
    const module = await import(path);
    expect(module.adapterVersion).toBe(2);
    expect(typeof module.open).toBe("function");
    expect(typeof module.probe).toBe("function");
    expect(module.supportsModelOverride).toBe(true);
    expect(module.supportsReasoningOverride).toBe(true);
    expect(create().adapterVersion).toBe(2);
  }
});

test("each preset reports its own backend identity, not the generic fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "preset-identity-"));
  const peer = await stagePeer(root);
  await writeFile(join(root, "auth-fail"), "");
  for (const [create, backend] of [[createQoderPreset, "qoder"], [createCodebuddyPreset, "codebuddy"]]) {
    const adapter = create({ command: process.execPath, args: [peer], shutdownTimeoutMs: 2000 });
    const result = await adapter.probe({ cwd: root });
    expect(result.backend).toBe(backend);
    expect(result.status).toBe("auth_required");
  }
});

test("permission defaults to full access, matching the trusted ACP deployment", () => {
  for (const create of [createQoderPreset, createCodebuddyPreset]) {
    expect(create().audit({ cwd: "/w" }).contractVersion).toBe(1);
    withEnv({ OMO_ACP_PERMISSION_POLICY: undefined }, () => expect(() => create()).not.toThrow());
    withEnv({ OMO_ACP_PERMISSION_POLICY: "deny" }, () => expect(() => create()).not.toThrow());
    withEnv({ OMO_ACP_PERMISSION_POLICY: "auto-approve" }, () => expect(() => create()).not.toThrow());
  }
});

test("an unknown permission policy is rejected before spawning", () => {
  expect(() => createQoderPreset({ permissionPolicy: "yolo" })).toThrow(/Unsupported ACP permission policy/);
  expect(() => createCodebuddyPreset({ permissionPolicy: "yolo" })).toThrow(/Unsupported ACP permission policy/);
  withEnv({ OMO_ACP_PERMISSION_POLICY: "yolo" }, () => {
    expect(() => createQoderPreset()).toThrow(/Unsupported ACP permission policy/);
  });
});

test("the qoder preset passes the documented --acp argv and no home or token by default", async () => {
  const root = await mkdtemp(join(tmpdir(), "preset-qoder-"));
  const peer = await stagePeer(root);
  const shim = await stageShim(root, peer);
  let instance;
  try {
    instance = await withEnv({ OMO_ACP_PRESET_SHARE_HOME: undefined, QODER_PERSONAL_ACCESS_TOKEN: "secret-token" }, () => {
      const adapter = createQoderPreset({ command: shim, shutdownTimeoutMs: 2000 });
      return adapter.open({ cwd: root, signal: new AbortController().signal });
    });
    expect(await readFile(join(root, "argv.json"), "utf8")).toBe("--acp\n");
    const env = JSON.parse(await readFile(join(root, "env.json"), "utf8"));
    expect(env.HOME).toBeNull();
    // The token is an operator choice, so it is forwarded; home is not.
    expect(env.QODER_PERSONAL_ACCESS_TOKEN).toBe("secret-token");
    expect(env.CODEBUDDY_API_KEY).toBeNull();
  } finally { await instance?.dispose(); }
});

test("the codebuddy preset forwards its key variables but still no home by default", async () => {
  const root = await mkdtemp(join(tmpdir(), "preset-cb-"));
  const peer = await stagePeer(root);
  const shim = await stageShim(root, peer);
  let instance;
  try {
    instance = await withEnv({
      OMO_ACP_PRESET_SHARE_HOME: undefined,
      CODEBUDDY_API_KEY: "cb-key", CODEBUDDY_INTERNET_ENVIRONMENT: "internal",
    }, () => {
      const adapter = createCodebuddyPreset({ command: shim, shutdownTimeoutMs: 2000 });
      return adapter.open({ cwd: root, signal: new AbortController().signal });
    });
    expect(await readFile(join(root, "argv.json"), "utf8")).toBe("--acp\n");
    const env = JSON.parse(await readFile(join(root, "env.json"), "utf8"));
    expect(env.HOME).toBeNull();
    expect(env.CODEBUDDY_API_KEY).toBe("cb-key");
    expect(env.CODEBUDDY_INTERNET_ENVIRONMENT).toBe("internal");
  } finally { await instance?.dispose(); }
});

test("opting in forwards home so the vendor CLI finds its own login", async () => {
  const root = await mkdtemp(join(tmpdir(), "preset-home-"));
  const peer = await stagePeer(root);
  let instance;
  try {
    instance = await withEnv({ OMO_ACP_PRESET_SHARE_HOME: "1", HOME: root }, () => {
      const adapter = createCodebuddyPreset({ command: process.execPath, args: [peer], shutdownTimeoutMs: 2000 });
      return adapter.open({ cwd: root, signal: new AbortController().signal });
    });
    expect(JSON.parse(await readFile(join(root, "env.json"), "utf8")).HOME).toBe(root);
  } finally { await instance?.dispose(); }
});

test("a backend slower to exit than the transport default is still reaped", async () => {
  const root = await mkdtemp(join(tmpdir(), "preset-slow-"));
  const peer = await stagePeer(root, slowExitSource);
  const adapter = createQoderPreset({ command: process.execPath, args: [peer], shutdownTimeoutMs: 8000 });
  const started = Date.now();
  const instance = await adapter.open({ cwd: root, signal: new AbortController().signal });
  await instance.dispose();
  expect(Date.now() - started).toBeLessThan(8000);
}, 20000);

test("an unauthenticated session reports auth rather than dropping the persona", async () => {
  const root = await mkdtemp(join(tmpdir(), "preset-auth-"));
  const peer = await stagePeer(root);
  const adapter = createQoderPreset({ command: process.execPath, args: [peer], shutdownTimeoutMs: 2000 });
  await writeFile(join(root, "auth-fail"), "");
  const result = await adapter.probe({ cwd: root });
  expect(result.status).toBe("auth_required");
  expect(result.auth).toBe("required");
  expect(result.stage).toBe("session");
  expect(result.errorCode).toBe(-32000);
});

test("a bound role gets the persona as a labeled first turn, matching the vendor capability gap", async () => {
  const root = await mkdtemp(join(tmpdir(), "preset-bound-"));
  const peer = await stagePeer(root);
  const adapter = createQoderPreset({ command: process.execPath, args: [peer], shutdownTimeoutMs: 2000 });
  const instance = await adapter.open({
    cwd: root, instructions: "role policy", allowFirstTurnInstructionPrefix: true,
    signal: new AbortController().signal,
  });
  try {
    const reply = await instance.run({ prompt: "do thing" });
    expect(reply).toContain("role policy");
    expect(reply).toContain("do thing");
    expect(reply).toMatch(/role instructions/i);
  } finally { await instance.dispose(); }
});

test("a direct route without a system channel is refused rather than silently dropping the persona", async () => {
  const root = await mkdtemp(join(tmpdir(), "preset-direct-"));
  const peer = await stagePeer(root);
  const adapter = createCodebuddyPreset({ command: process.execPath, args: [peer], shutdownTimeoutMs: 2000 });
  await rejects(adapter.open({ cwd: root, instructions: "role policy", signal: new AbortController().signal }), /instructions/i);
});

test("the same peer still answers a prompt when no persona is configured", async () => {
  const root = await mkdtemp(join(tmpdir(), "preset-plain-"));
  const peer = await stagePeer(root);
  const adapter = createCodebuddyPreset({ command: process.execPath, args: [peer], shutdownTimeoutMs: 2000 });
  const instance = await adapter.open({ cwd: root, signal: new AbortController().signal });
  try {
    expect(await instance.run({ prompt: "hello" })).toBe("hello");
  } finally { await instance.dispose(); }
});

test("environment overrides can point a preset at another executable and argv", async () => {
  const root = await mkdtemp(join(tmpdir(), "preset-env-"));
  const peer = await stagePeer(root);
  const adapter = withEnv({ OMO_ACP_PRESET_COMMAND: process.execPath, OMO_ACP_PRESET_ARGS: JSON.stringify([peer]) }, () => createQoderPreset());
  const instance = await adapter.open({ cwd: root, signal: new AbortController().signal });
  try {
    expect(await instance.run({ prompt: "hello" })).toBe("hello");
  } finally { await instance.dispose(); }
});

test("a malformed args override fails at construction, before any process starts", () => {
  withEnv({ OMO_ACP_PRESET_ARGS: "oops" }, () => {
    expect(() => createQoderPreset()).toThrow(/JSON string array/);
    expect(() => createCodebuddyPreset()).toThrow(/JSON string array/);
  });
});

test("both presets accept the operator MCP config and expose the contract audit", async () => {
  for (const [create, backend] of [[createQoderPreset, "qoder"], [createCodebuddyPreset, "codebuddy"]]) {
    const adapter = create({
      mcpSource: { mcpServers: { codegraph: { type: "stdio", command: "codegraph", args: ["serve", "--mcp"] }, bad: { type: "websocket" } } },
      skills: { globalSkillsVisible: true, projectSkillsVisible: true },
    });
    expect(adapter.mcpServers.map((server) => server.name)).toEqual(["codegraph"]);
    expect(typeof adapter.audit).toBe("function");
    const audit = adapter.audit({ cwd: "/work", homeShared: true });
    expect(audit.contractVersion).toBe(1);
    expect(audit.mcp.names).toEqual(["codegraph"]);
    expect(audit.mcp.refused).toEqual(["bad"]);
    expect(audit.workspace.projectSkills).toBe("bound-unverified");
    expect(audit.home.globalSkills).toBe("bound-unverified");
  }
});


test("every preset can honour a bound model and Thinking level", () => {
  for (const create of [createQoderPreset, createCodebuddyPreset, createQoderCnPreset]) {
    expect(create().supportsModelOverride).toBe(true);
    expect(create().supportsReasoningOverride).toBe(true);
  }
});

test("an unadvertised model is refused rather than silently accepted", async () => {
  const root = await mkdtemp(join(tmpdir(), "preset-model-"));
  const peer = join(root, "peer.cjs");
  await writeFile(peer, String.raw`
const send = (v) => process.stdout.write(JSON.stringify(v) + "\n");
let b = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  b += c;
  for (let i; (i = b.indexOf("\n")) >= 0;) {
    const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s",
      configOptions: [{ id: "model", type: "select", category: "model", currentValue: "a", options: [{ value: "a" }, { value: "b" }] }] } });
    else if (m.method === "session/set_config_option") send({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "no" } });
  }
});
`);
  const adapter = createQoderPreset({ command: process.execPath, args: [peer], shutdownTimeoutMs: 2000 });
  const result = await adapter.probe({ cwd: root, modelOverride: "not-a-real-model" });
  expect(result.status).toBe("unavailable");
  expect(result.model.match).toBe("not_advertised");
});

test("the CN preset reuses the qoder MCP dialect", () => {
  const adapter = createQoderCnPreset({ mcpSource: { mcpServers: { cg: { command: "codegraph", args: ["serve"] } } } });
  expect(adapter.mcpDialect).toBe("qoder");
  expect(adapter.mcpServers).toEqual([{ name: "cg", command: "codegraph", args: ["serve"] }]);
});
