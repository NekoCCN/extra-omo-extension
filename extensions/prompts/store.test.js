import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { loadPrompts, managePrompts } from "./store.js";

const storeUrl = new URL("./store.js", import.meta.url).href;
const tempDirs = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), "prompts-store-"));
  tempDirs.push(dir);
  return dir;
}

async function expectErrorCode(promise, expectedCode) {
  let caught;
  try { await promise; } catch (error) { caught = error; }
  expect(caught?.name).toBe("CommandError");
  expect(caught?.code).toBe(expectedCode);
}

function spawnStoreWorker(agentDir, input) {
  const script = `
const { managePrompts } = await import(${JSON.stringify(storeUrl)});
process.stdout.write("READY\\n");
const signal = await new Promise((resolve) => process.stdin.once("data", (chunk) => resolve(chunk.toString("utf8"))));
if (!signal.startsWith("GO")) process.exit(2);
try {
  console.log("OK:" + JSON.stringify(await managePrompts(${JSON.stringify(agentDir)}, ${JSON.stringify(input)})));
} catch (error) {
  console.log("ERR:" + (error?.code ?? "unknown"));
  process.exitCode = 1;
}`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  let readyResolve;
  const ready = new Promise((resolve) => { readyResolve = resolve; });
  child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); if (stdout.includes("READY\n")) readyResolve(); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  const done = new Promise((resolve) => {
    child.on("close", (code) => {
      const lines = stdout.trim().split("\n").filter((line) => line !== "READY");
      resolve({ code, output: lines.at(-1) ?? "", stderr: stderr.trim() });
    });
  });
  return { ready, go: () => child.stdin.end("GO\n"), done };
}

afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop(), { recursive: true, force: true });
});

test("reads an empty library without creating prompts.json", async () => {
  const dir = await makeTempDir();
  expect(await loadPrompts(dir)).toEqual([]);
  expect(await managePrompts(dir, {})).toEqual({ prompts: [] });
  expect(existsSync(join(dir, "prompts.json"))).toBe(false);
});

test("planner is an ordinary editable name if the user creates it", async () => {
  const dir = await makeTempDir();
  await expectErrorCode(managePrompts(dir, { action: "get", name: "planner" }), "unknown_prompt");
  await managePrompts(dir, { action: "add", name: "planner", text: "My own prompt." });
  expect(await managePrompts(dir, { action: "remove", name: "planner", confirm: true })).toEqual({ removed: "planner" });
});

test("CRUD lifecycle preserves Unicode names, multiline text, separate enabled/schedule, and read-after-write", async () => {
  const dir = await makeTempDir();
  const unicodeName = "代码审查 — café 🚀";
  const multiline = "  Line one\nLine two\n\tIndented line\n";

  expect(await managePrompts(dir, { action: "add", name: unicodeName, text: multiline })).toEqual({
    prompt: { name: unicodeName, text: multiline, mode: "start-and-compact", enabled: false },
  });
  expect(await managePrompts(dir, { action: "add", name: "System Guard", text: "Check invariants.", mode: "always", enabled: true })).toEqual({
    prompt: { name: "System Guard", text: "Check invariants.", mode: "always", enabled: true },
  });
  expect(await managePrompts(dir, { action: "list" })).toEqual({
    prompts: [
      { name: unicodeName, mode: "start-and-compact", enabled: false },
      { name: "System Guard", mode: "always", enabled: true },
    ],
  });
  expect(await managePrompts(dir, { action: "get", name: unicodeName })).toEqual({
    prompt: { name: unicodeName, text: multiline, mode: "start-and-compact", enabled: false },
  });

  const renamed = "日本語プロンプト";
  const updatedText = "First line\nSecond line";
  expect(await managePrompts(dir, {
    action: "update", name: unicodeName, nextName: renamed, text: updatedText, mode: "always", enabled: true,
  })).toEqual({ prompt: { name: renamed, text: updatedText, mode: "always", enabled: true } });
  expect(await managePrompts(dir, {
    action: "update", name: renamed, nextName: renamed, mode: "start-and-compact", enabled: false,
  })).toEqual({ prompt: { name: renamed, text: updatedText, mode: "start-and-compact", enabled: false } });

  await expectErrorCode(managePrompts(dir, { action: "remove", name: renamed }), "confirmation_required");
  expect(await managePrompts(dir, { action: "remove", name: renamed, confirm: true })).toEqual({ removed: renamed });
  await expectErrorCode(managePrompts(dir, { action: "get", name: renamed }), "unknown_prompt");
  expect(await loadPrompts(dir)).toEqual([
    { name: "System Guard", text: "Check invariants.", mode: "always", enabled: true },
  ]);
});

test.each([
  [null, "invalid_arguments"], [[], "invalid_arguments"], [{ action: "unknown" }, "invalid_arguments"],
  [{ action: "list", path: "/tmp/evil.json" }, "invalid_arguments"], [{ action: "list", extra: 1 }, "invalid_arguments"],
  [{ action: "get" }, "invalid_arguments"], [{ action: "get", name: "x", text: "y" }, "invalid_arguments"],
  [{ action: "add", name: "", text: "ok" }, "invalid_arguments"], [{ action: "add", name: "   ", text: "ok" }, "invalid_arguments"],
  [{ action: "add", name: " lead", text: "ok" }, "invalid_arguments"], [{ action: "add", name: "trail ", text: "ok" }, "invalid_arguments"],
  [{ action: "add", name: "line\nbreak", text: "ok" }, "invalid_arguments"], [{ action: "add", name: "tab\there", text: "ok" }, "invalid_arguments"],
  [{ action: "add", name: "nul\u0000byte", text: "ok" }, "invalid_arguments"], [{ action: "add", name: "bidi\u202ehide", text: "ok" }, "invalid_arguments"],
  [{ action: "add", name: "valid", text: "   \n\t  " }, "invalid_arguments"], [{ action: "add", name: "valid", text: "nul\u0000text" }, "invalid_arguments"],
  [{ action: "add", name: "valid", text: 123 }, "invalid_arguments"], [{ action: "add", name: "valid", text: "ok", mode: null }, "invalid_arguments"],
  [{ action: "add", name: "valid", text: "ok", mode: "off" }, "invalid_arguments"], [{ action: "add", name: "valid", text: "ok", mode: "first" }, "invalid_arguments"],
  [{ action: "add", name: "valid", text: "ok", enabled: "true" }, "invalid_arguments"], [{ action: "add", name: "valid", text: "ok", enabled: 1 }, "invalid_arguments"],
  [{ action: "add", name: "valid", text: "ok", path: "/etc/passwd" }, "invalid_arguments"],
  [{ action: "update", name: "valid" }, "invalid_arguments"], [{ action: "update", name: "valid", nextName: " bad" }, "invalid_arguments"],
  [{ action: "update", name: "valid", mode: "off" }, "invalid_arguments"], [{ action: "update", name: "valid", enabled: null }, "invalid_arguments"],
  [{ action: "remove", name: "valid", confirm: false }, "confirmation_required"], [{ action: "remove", name: "valid", confirm: "true" }, "confirmation_required"],
])("rejects invalid request %j with %s without writing", async (input, code) => {
  const dir = await makeTempDir();
  await expectErrorCode(managePrompts(dir, input), code);
  expect(existsSync(join(dir, "prompts.json"))).toBe(false);
});

test("rejects invalid agentDir, missing entries, and duplicate names", async () => {
  await expectErrorCode(loadPrompts(""), "invalid_arguments");
  await expectErrorCode(managePrompts("   ", {}), "invalid_arguments");
  await expectErrorCode(managePrompts("/tmp/a\0b", {}), "invalid_arguments");

  const dir = await makeTempDir();
  await managePrompts(dir, { action: "add", name: "alpha", text: "A" });
  await managePrompts(dir, { action: "add", name: "beta", text: "B" });
  await expectErrorCode(managePrompts(dir, { action: "add", name: "alpha", text: "dup" }), "prompt_exists");
  await expectErrorCode(managePrompts(dir, { action: "update", name: "alpha", nextName: "beta" }), "prompt_exists");
  await expectErrorCode(managePrompts(dir, { action: "update", name: "missing", text: "X" }), "unknown_prompt");
  await expectErrorCode(managePrompts(dir, { action: "remove", name: "missing", confirm: true }), "unknown_prompt");
});

test("refuses symlinks and non-regular files without altering the target", async () => {
  const dir = await makeTempDir();
  const target = join(dir, "outside.json");
  await writeFile(target, '{"keep":true}\n');
  await symlink(target, join(dir, "prompts.json"));
  await expectErrorCode(loadPrompts(dir), "unsupported");
  await expectErrorCode(managePrompts(dir, { action: "add", name: "x", text: "y" }), "unsupported");
  expect(await readFile(target, "utf8")).toBe('{"keep":true}\n');

  const dirStore = await makeTempDir();
  await mkdir(join(dirStore, "prompts.json"));
  await expectErrorCode(loadPrompts(dirStore), "unsupported");
  await expectErrorCode(managePrompts(dirStore, { action: "add", name: "x", text: "y" }), "unsupported");
});

test.each([
  "", "{bad json", "[]", "{}", '{"version":2,"prompts":[]}', '{"version":1,"prompts":[],"extra":1}',
  '{"version":1,"builtins":null,"prompts":[]}', '{"version":1,"builtins":{"other":false},"prompts":[]}',
  '{"version":1,"builtins":{"planner":"false"},"prompts":[]}', '{"version":1,"builtins":{"planner":{"enabled":false,"text":"x"}},"prompts":[]}',
  '{"version":1,"prompts":[{"name":"bad name ","text":"ok","mode":"always","enabled":true}]}',
  '{"version":1,"prompts":[{"name":"ok","text":"ok","mode":"off","enabled":false}]}',
  '{"version":1,"prompts":[{"name":"ok","text":"ok","mode":"first","enabled":true}]}',
  '{"version":1,"prompts":[{"name":"ok","text":"ok","mode":"always"}]}',
  '{"version":1,"prompts":[{"name":"ok","text":"ok","mode":"always","enabled":"true"}]}',
  '{"version":1,"prompts":[{"name":"ok","text":"ok","mode":"always","enabled":true,"builtin":false}]}',
  '{"version":1,"prompts":[{"name":"dup","text":"a","mode":"always","enabled":false},{"name":"dup","text":"b","mode":"start-and-compact","enabled":true}]}',
])("malformed prompts.json (%j) fails safely without overwriting", async (raw) => {
  const dir = await makeTempDir();
  const filePath = join(dir, "prompts.json");
  await writeFile(filePath, raw);
  await expectErrorCode(loadPrompts(dir), "command_failed");
  await expectErrorCode(managePrompts(dir, { action: "list" }), "command_failed");
  await expectErrorCode(managePrompts(dir, { action: "add", name: "fresh", text: "hi" }), "command_failed");
  expect(await readFile(filePath, "utf8")).toBe(raw);
});

test("concurrent in-process writers preserve every distinct addition", async () => {
  const dir = await makeTempDir();
  const names = ["p1", "p2", "p3", "p4"];
  await Promise.all(names.map((name) => managePrompts(dir, { action: "add", name, text: `body-${name}` })));
  expect((await loadPrompts(dir)).map((entry) => entry.name).sort()).toEqual(names);
});

test("concurrent processes serialize without dropping updates and reject duplicate adds", async () => {
  const dir = await makeTempDir();
  const names = ["proc-a", "proc-b", "proc-c", "proc-d"];
  const workers = [
    ...names.map((name) => spawnStoreWorker(dir, { action: "add", name, text: `text-${name}`, mode: "start-and-compact" })),
  ];
  await Promise.all(workers.map((worker) => worker.ready));
  workers.forEach((worker) => worker.go());
  const outcomes = await Promise.all(workers.map((worker) => worker.done));
  expect(outcomes.every((outcome) => outcome.code === 0 && outcome.output.startsWith("OK:"))).toBe(true);
  const stored = await loadPrompts(dir);
  expect(stored.map((entry) => entry.name).sort()).toEqual(names);

  const dupWorkers = [
    spawnStoreWorker(dir, { action: "add", name: "race-dup", text: "first" }),
    spawnStoreWorker(dir, { action: "add", name: "race-dup", text: "second" }),
  ];
  await Promise.all(dupWorkers.map((worker) => worker.ready));
  dupWorkers.forEach((worker) => worker.go());
  const dupOutcomes = await Promise.all(dupWorkers.map((worker) => worker.done));
  expect(dupOutcomes.filter((outcome) => outcome.output.startsWith("OK:"))).toHaveLength(1);
  expect(dupOutcomes.filter((outcome) => outcome.output === "ERR:prompt_exists")).toHaveLength(1);
});

test("active lockfile blocks concurrent writes with conflict and preserves file mode once released", async () => {
  const dir = await makeTempDir();
  const filePath = join(dir, "prompts.json");
  await managePrompts(dir, { action: "add", name: "seed", text: "initial" });
  await chmod(filePath, 0o600);
  const initialMode = (await stat(filePath)).mode;

  const release = await lockfile.lock(filePath, { realpath: false, stale: 30_000, update: 10_000 });
  try {
    await expectErrorCode(managePrompts(dir, { action: "add", name: "blocked", text: "nope" }), "conflict");
    expect(await loadPrompts(dir)).toEqual([{ name: "seed", text: "initial", mode: "start-and-compact", enabled: false }]);
  } finally {
    await release();
  }

  await managePrompts(dir, { action: "update", name: "seed", mode: "always", enabled: true });
  expect((await stat(filePath)).mode).toBe(initialMode);
  expect(await loadPrompts(dir)).toEqual([{ name: "seed", text: "initial", mode: "always", enabled: true }]);
});
