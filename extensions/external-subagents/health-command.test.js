import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import healthCommand from "./health-command.js";

const roots = [];
const previousManifest = process.env.OMO_EXTERNAL_SUBAGENTS_MANIFEST;
afterEach(async () => {
  if (previousManifest === undefined) delete process.env.OMO_EXTERNAL_SUBAGENTS_MANIFEST;
  else process.env.OMO_EXTERNAL_SUBAGENTS_MANIFEST = previousManifest;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "health-command-"));
  roots.push(root);
  const trace = join(root, "trace");
  const adapter = join(root, "adapter.mjs");
  const legacy = join(root, "legacy.mjs");
  const broken = join(root, "broken.mjs");
  await writeFile(adapter, `
    import { appendFileSync } from "node:fs";
    export const adapterVersion = 2;
    export async function probe(input) {
      appendFileSync(${JSON.stringify(trace)}, JSON.stringify(input) + "\\n");
      return { backend: "generic", requestedProtocol: 1, negotiatedProtocol: 1, stage: "ready",
        status: "ready", auth: "unknown", verification: input.verify ? "passed" : "not_run",
        model: { configured: "fixture-model", selected: "fixture-model", match: "advertised",
          choices: [{ id: "fixture-model", label: "Fixture\\u001b[31m" },
            { id: "org/model", label: "/private/credential-file" }] },
        errorCode: null, secret: "PRIVATE_DATA" };
    }
  `);
  await writeFile(legacy, `export function open() { throw new Error("must not open"); }`);
  await writeFile(broken, `export function probe() { throw new Error("PRIVATE_DATA /private/path"); }`);
  const manifest = join(root, "manifest.json");
  await writeFile(manifest, JSON.stringify({ version: 1, roles: {
    "external-agy": adapter, "external-legacy": legacy, "external-broken": broken,
  } }));
  process.env.OMO_EXTERNAL_SUBAGENTS_MANIFEST = manifest;
  let handler;
  healthCommand({ registerCommand(name, spec) {
    expect(name).toBe("acp-health");
    handler = spec.handler;
  } });
  const notifications = [];
  const selections = [];
  const replies = [];
  const ctx = { cwd: root, hasUI: true, mode: "tui", ui: {
    notify: (message, level) => notifications.push({ message, level }),
    select: async (title, choices) => { selections.push({ title, choices }); return replies.shift(); },
  } };
  async function invoke(args) {
    await handler(args, ctx);
    return notifications.map(({ message }) => {
      expect(message.startsWith("ACP_HEALTH ")).toBe(true);
      return JSON.parse(message.slice("ACP_HEALTH ".length));
    });
  }
  return { root, trace, manifest, handler, ctx, notifications, selections, replies, invoke };
}

test("JSON role probe emits one safe structured notification without selection", async () => {
  const f = await fixture();
  f.ctx.mode = "rpc";
  const [result] = await f.invoke("external-agy --json");
  expect(f.notifications).toHaveLength(1);
  expect(f.selections).toHaveLength(0);
  expect(result.results[0]).toMatchObject({
    role: "external-agy", status: "ready", auth: "unknown", verification: "not_run",
    model: { selected: "fixture-model", choices: [
      { id: "fixture-model", label: "Fixture[31m" }, { id: "org/model", label: "[redacted]" },
    ] },
  });
  expect(JSON.stringify(result)).not.toContain("PRIVATE_DATA");
  expect(JSON.parse((await readFile(f.trace, "utf8")).trim())).toEqual({ cwd: f.root, verify: false });
});

test("session environment overrides the process manifest for this invocation", async () => {
  const f = await fixture();
  const original = JSON.parse(await readFile(f.manifest, "utf8"));
  const sessionManifest = join(f.root, "session-manifest.json");
  await writeFile(sessionManifest, JSON.stringify({
    version: 1, roles: { "external-session": original.roles["external-agy"] },
  }));
  f.ctx.mode = "rpc";
  f.ctx.sessionEnv = { OMO_EXTERNAL_SUBAGENTS_MANIFEST: sessionManifest };
  const [result] = await f.invoke("external-session --json");
  expect(result.results.map(({ role }) => role)).toEqual(["external-session"]);
  expect(process.env.OMO_EXTERNAL_SUBAGENTS_MANIFEST).toBe(f.manifest);
  expect(f.selections).toHaveLength(0);
});

test("session environment without a manifest key falls back to process manifest", async () => {
  const f = await fixture();
  f.ctx.mode = "rpc";
  f.ctx.sessionEnv = { UNRELATED_SESSION_VALUE: "fixture" };
  const [result] = await f.invoke("external-agy --json");
  expect(result.results.map(({ role }) => role)).toEqual(["external-agy"]);
});

test("JSON checks every role sequentially and treats legacy as unsupported", async () => {
  const f = await fixture();
  f.ctx.mode = "rpc";
  const [result] = await f.invoke("--json");
  expect(f.notifications).toHaveLength(1);
  expect(f.selections).toHaveLength(0);
  expect(result.results.map(({ role, status }) => [role, status])).toEqual([
    ["external-agy", "ready"], ["external-legacy", "unsupported"], ["external-broken", "unavailable"],
  ]);
  expect(result.results[0].verification).toBe("not_run");
  expect(JSON.stringify(result)).not.toContain("PRIVATE_DATA");
  expect(JSON.parse((await readFile(f.trace, "utf8")).trim()).verify).toBe(false);
});

test("RPC verification requires one chosen role before launching any adapter", async () => {
  const f = await fixture();
  f.ctx.mode = "rpc";
  const [result] = await f.invoke("--json --verify");
  expect(result.error).toBeDefined();
  expect(f.notifications).toHaveLength(1);
  expect(f.selections).toHaveLength(0);
  expect(await readFile(f.trace, "utf8").catch((error) => error.code)).toBe("ENOENT");
});

test("RPC verification probes only the explicitly chosen role", async () => {
  const f = await fixture();
  f.ctx.mode = "rpc";
  const [result] = await f.invoke("external-agy --json --verify");
  expect(result.results.map(({ role, verification }) => [role, verification])).toEqual([
    ["external-agy", "passed"],
  ]);
  expect(f.notifications).toHaveLength(1);
  expect(f.selections).toHaveLength(0);
  expect(JSON.parse((await readFile(f.trace, "utf8")).trim()).verify).toBe(true);
});

test("RPC without JSON stays headless even when hasUI is true", async () => {
  const f = await fixture();
  f.ctx.mode = "rpc";
  await f.handler("", f.ctx);
  expect(f.selections).toHaveLength(0);
  expect(f.notifications).toHaveLength(1);
  expect(await readFile(f.trace, "utf8").catch((error) => error.code)).toBe("ENOENT");
});

test("TUI verification selects exactly one role before probing", async () => {
  const f = await fixture();
  f.replies.push("external-agy", "Dismiss");
  await f.handler("--verify", f.ctx);
  expect(f.selections).toHaveLength(2);
  expect(JSON.parse((await readFile(f.trace, "utf8")).trim()).verify).toBe(true);
});

test("TUI verification refreshes without requesting another model turn", async () => {
  const f = await fixture();
  f.replies.push("Refresh", "Refresh", "Dismiss");
  await f.handler("external-agy --verify", f.ctx);
  const calls = (await readFile(f.trace, "utf8")).trim().split("\n").map(JSON.parse);
  expect(calls.map(({ verify }) => verify)).toEqual([true, false, false]);
  expect(f.selections).toHaveLength(3);
  expect(JSON.stringify(f.selections[0])).toContain("Verify: passed");
  expect(JSON.stringify(f.selections[1])).toContain("Verify: not_run");
});

test("JSON invalid arguments and manifest errors stay structured and private", async () => {
  const f = await fixture();
  for (const args of ["--json /private/path", "--json --unknown", "external-missing --json"]) {
    f.notifications.length = 0;
    const [result] = await f.invoke(args);
    expect(f.notifications).toHaveLength(1);
    expect(result.error).toBeDefined();
    expect(JSON.stringify(result)).not.toContain("/private/path");
  }
  await writeFile(f.manifest, "{invalid");
  f.notifications.length = 0;
  const [result] = await f.invoke("--json");
  expect(result.error).toBeDefined();
  expect(JSON.stringify(result)).not.toContain(f.root);
});

test("TUI picker cancellation never starts an adapter", async () => {
  const f = await fixture();
  await f.handler("", f.ctx);
  expect(f.selections).toHaveLength(1);
  expect(f.notifications).toHaveLength(0);
  expect(await readFile(f.trace, "utf8").catch((error) => error.code)).toBe("ENOENT");
});

test("TUI reports model and refreshes only after explicit selection", async () => {
  const f = await fixture();
  f.replies.push("external-agy", "Refresh", "Dismiss");
  await f.handler("", f.ctx);
  expect(f.selections).toHaveLength(3);
  expect(JSON.stringify(f.selections[1])).toContain("fixture-model");
  expect(JSON.stringify(f.selections[1])).not.toContain("\u001b");
  const calls = (await readFile(f.trace, "utf8")).trim().split("\n").map(JSON.parse);
  expect(calls).toHaveLength(2);
  expect(calls.every((call) => call.verify === false)).toBe(true);
});
