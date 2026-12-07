import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cli = fileURLToPath(new URL("../../bin/omo-ext.js", import.meta.url));
const exec = promisify(execFile);

async function invoke(behavior, machine = true) {
  const root = await mkdtemp(join(tmpdir(), "omo-ext-cli-"));
  try {
    const host = join(root, "fixture-host.cjs");
    await writeFile(host, `const { createInterface } = require("node:readline");
const send = (value) => console.log(JSON.stringify(value));
const behavior = ${JSON.stringify(behavior)};
createInterface({ input: process.stdin }).on("line", (line) => {
  const r = JSON.parse(line);
  const response = { type: "response", id: r.id, command: r.type, success: true };
  if (r.type === "get_commands") {
    send({ ...response, data: { commands: [{ name: "mode", source: "extension" }] } });
    return;
  }
  if (r.type !== "prompt" || r.message !== '/mode --json {"value":"standard"}') return process.exit(3);
  if (behavior === "model") send({ type: "agent_start" });
  if (behavior === "receipt") {
    send({ type: "extension_ui_request", method: "notify", message:
      'OMO_EXT_V1 {"version":1,"command":"mode","ok":true,"result":{"mode":"standard"}}' });
  }
  send(response);
});
`);
    const args = [cli, "mode", "--data", '{"value":"standard"}', "--omo", host, ...(machine ? ["--json"] : [])];
    return await exec(process.execPath, args, { timeout: 5000 }).then(
      ({ stdout, stderr }) => machine ? { code: 0, output: JSON.parse(stdout) } : { code: 0, stdout, stderr },
      ({ stdout, stderr, code }) => machine ? { code, output: JSON.parse(stdout || "null") } : { code, stdout, stderr },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("plain CLI returns the extension receipt as a single JSON result", async () => {
  expect(await invoke("receipt")).toEqual({
    code: 0, output: { version: 1, command: "mode", ok: true, result: { mode: "standard" } },
  });
});

test("plain CLI rejects prompt success without an extension command receipt", async () => {
  expect(await invoke("no_receipt")).toMatchObject({
    code: 1, output: { ok: false, error: { code: "missing_receipt" } },
  });
});

test("plain CLI fails if the native host starts a model turn", async () => {
  expect(await invoke("model")).toMatchObject({
    code: 1, output: { ok: false, error: { code: "unexpected_model_turn" } },
  });
});

test("default CLI prints readable mode status without JSON or terminal control codes", async () => {
  const { code, stdout, stderr } = await invoke("receipt", false);
  expect(code).toBe(0);
  expect(stdout).toMatch(/^Session mode\n\s+Current\s+standard$/m);
  expect(stdout).not.toMatch(/[\u001b{}]/);
  expect(stderr).toBe("");
});

test("default CLI errors go to stderr with the diagnostic code", async () => {
  const { code, stdout, stderr } = await invoke("no_receipt", false);
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("[missing_receipt]");
});

test("CLI only exposes acp-model for ACP management and diagnostics", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-ext-acp-cli-"));
  try {
    const help = await exec(process.execPath, [cli, "--help"], { timeout: 5000 });
    expect(help.stdout).toContain("acp-model");
    for (const retired of ["acpagent", "acp-health"]) {
      expect(help.stdout).not.toContain(retired);
      await expect(exec(process.execPath, [cli, retired, "--json"], { timeout: 5000 })).rejects
        .toMatchObject({ code: 2, stdout: expect.stringContaining('"ok":false') });
    }

    const host = join(root, "fixture-host.cjs");
    await writeFile(host, `const { createInterface } = require("node:readline");
const send = (value) => console.log(JSON.stringify(value));
createInterface({ input: process.stdin }).on("line", (line) => {
  const r = JSON.parse(line);
  const response = { type: "response", id: r.id, command: r.type, success: true };
  if (r.type === "get_commands") {
    send({ ...response, data: { commands: [{ name: "acp-model", source: "extension" }] } });
    return;
  }
  if (r.type !== "prompt" || r.message !== '/acp-model --json {"action":"list"}') return process.exit(3);
  send({ type: "extension_ui_request", method: "notify", message:
    'OMO_EXT_V1 {"version":1,"command":"acp-model","ok":true,"result":{"manifest":"/m.json","scope":"next_staged_runtime","restartRequired":true,"agents":[{"role":"external-qoder","enabled":false,"managed":true,"managedModel":null,"boundRoles":["worker"],"boundCategories":[]}]}}' });
  send(response);
});
`);
    const jsonOut = await exec(process.execPath, [cli, "acp-model", "--data", '{"action":"list"}', "--omo", host, "--json"], { timeout: 5000 });
    expect(JSON.parse(jsonOut.stdout)).toMatchObject({
      version: 1,
      command: "acp-model",
      ok: true,
      result: { agents: [{ role: "external-qoder", enabled: false }] },
    });
    const textOut = await exec(process.execPath, [cli, "acp-model", "--data", '{"action":"list"}', "--omo", host], { timeout: 5000 });
    expect(textOut.stdout).toContain("ACP models");
    expect(textOut.stdout).toContain("external-qoder  ·  disabled");
    expect(textOut.stdout).toContain("next staged runtime");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI exposes prompts and executes list, add, get, update, remove via the real extension receipt", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-ext-prompts-cli-"));
  try {
    const help = await exec(process.execPath, [cli, "--help"], { timeout: 5000 });
    expect(help.stdout).toContain("prompts");

    const agentDir = join(root, "agent");
    const host = join(root, "real-prompts-host.mjs");
    await writeFile(host, `import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const send = (value) => console.log(JSON.stringify(value));
const args = process.argv.slice(2);
const extPath = args[args.indexOf("--extension") + 1];
const commands = new Map();
const { default: register } = await import(pathToFileURL(extPath).href);
register({
  sessionKind: "interactive",
  registerCommand: (name, spec) => commands.set(name, spec),
  on: () => {},
});

const rejectUi = (method) => () => {
  send({ type: "extension_ui_request", method });
  throw new Error("unexpected interactive UI request: " + method);
};
const ctx = {
  agentDir: ${JSON.stringify(agentDir)},
  mode: "rpc",
  hasUI: false,
  ui: {
    notify: (message) => send({ type: "extension_ui_request", method: "notify", message }),
    custom: rejectUi("custom"),
    select: rejectUi("select"),
    input: rejectUi("input"),
    editor: rejectUi("editor"),
    confirm: rejectUi("confirm"),
  },
};

createInterface({ input: process.stdin }).on("line", async (line) => {
  const req = JSON.parse(line);
  const response = { type: "response", id: req.id, command: req.type, success: true };
  if (req.type === "get_commands") {
    send({ ...response, data: { commands: [...commands.keys()].map((name) => ({ name, source: "extension" })) } });
    return;
  }
  if (req.type === "prompt" && req.message.startsWith("/prompts ")) {
    await commands.get("prompts").handler(req.message.slice("/prompts ".length), ctx);
    send(response);
    return;
  }
  process.exit(3);
});
`);

    const runCli = (extraArgs) => exec(process.execPath, [cli, "prompts", "--omo", host, ...extraArgs], { timeout: 5000 }).then(
      ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
      ({ stdout, stderr, code }) => ({ code, stdout, stderr }),
    );

    const emptyList = await runCli([]);
    expect(emptyList).toEqual({ code: 0, stdout: "Prompts\n  No saved prompts.\n", stderr: "" });

    const added = await runCli(["--data", '{"action":"add","name":"brief","text":"Line 1\\nLine 2"}', "--json"]);
    expect(added.code).toBe(0);
    expect(JSON.parse(added.stdout)).toEqual({
      version: 1,
      command: "prompts",
      ok: true,
      result: { prompt: { name: "brief", text: "Line 1\nLine 2", mode: "start-and-compact", enabled: false } },
    });

    const updated = await runCli(["--data", '{"action":"update","name":"brief","enabled":true,"mode":"always"}', "--json"]);
    expect(updated.code).toBe(0);
    expect(JSON.parse(updated.stdout)).toEqual({
      version: 1,
      command: "prompts",
      ok: true,
      result: { prompt: { name: "brief", text: "Line 1\nLine 2", mode: "always", enabled: true } },
    });

    const listedJson = await runCli(["--data", '{"action":"list"}', "--json"]);
    expect(listedJson.code).toBe(0);
    expect(JSON.parse(listedJson.stdout)).toEqual({
      version: 1,
      command: "prompts",
      ok: true,
      result: { prompts: [{ name: "brief", mode: "always", enabled: true }] },
    });

    const listedText = await runCli([]);
    expect(listedText).toEqual({ code: 0, stdout: "Prompts\n  brief  ·  enabled  ·  always\n", stderr: "" });

    const gotText = await runCli(["--data", '{"action":"get","name":"brief"}']);
    expect(gotText.code).toBe(0);
    expect(gotText.stdout).toContain("Prompt           brief");
    expect(gotText.stdout).toContain("Enabled          yes");
    expect(gotText.stdout).toContain("Schedule         always");
    expect(gotText.stdout).toContain("  Text\n    Line 1\n    Line 2");

    const unconfirmedRemove = await runCli(["--data", '{"action":"remove","name":"brief"}', "--json"]);
    expect(unconfirmedRemove.code).toBe(1);
    expect(JSON.parse(unconfirmedRemove.stdout)).toMatchObject({
      version: 1,
      command: "prompts",
      ok: false,
      error: { code: "confirmation_required" },
    });

    const removedText = await runCli(["--data", '{"action":"remove","name":"brief","confirm":true}']);
    expect(removedText.code).toBe(0);
    expect(removedText.stdout).toMatch(/^Prompts\n\s+Removed\s+brief\n$/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
