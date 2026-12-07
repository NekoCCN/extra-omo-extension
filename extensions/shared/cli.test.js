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
