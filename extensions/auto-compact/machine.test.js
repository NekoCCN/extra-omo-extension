import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import lockfile from "proper-lockfile";
import { machineAction, resolveModelWindow, summarize, writeSettings } from "./machine.js";

const model = "test/model";
const window = 922000;

test("show is the default action and reports the live geometry", () => {
  const { result, next } = machineAction({}, {}, model, window);
  expect(result).toMatchObject({ action: "show", model, window, baseline: 80 });
  expect(result.limit).toBeLessThan(window);
  expect(result.trigger).toBeLessThanOrEqual(result.limit);
  expect(next).toBeUndefined();
});

test.each([
  [{ action: "turbo" }],
  [{ action: "show", percent: 70 }],
  [{ action: "show", confirm: true }],
  [{ action: "preview", confirm: true }],
  [{ action: "preview", percent: "70" }],
  [{ action: "preview", percent: 85 }],
  [{ action: "preview", percent: 19 }],
  [{ action: "preview", percent: 81 }],
  [{ action: "set" }],
  [{ action: "set", percent: 70 }],
  [{ action: "set", percent: 70, confirm: false }],
  [{ action: "set", percent: 70, confirm: "yes" }],
  [{ action: "set", percent: 200, confirm: true }],
  [{ action: "reset" }],
  [{ action: "reset", confirm: false }],
  [{ action: "reset", percent: 70, confirm: true }],
  [{ action: "set", percent: 70, confirm: true, extra: 1 }],
])("machine rejects invalid input without a write: %j", (input) => {
  expect(() => machineAction(input, {}, model, window)).toThrow();
  try {
    machineAction(input, {}, model, window);
  } catch (error) {
    expect(error.code).toMatch(/^(invalid_arguments|confirmation_required)$/);
  }
});

test.each([20, 30, 39, 80])("preview and set agree at %i percent", (percent) => {
  const limit = Math.floor(window * percent / 100);
  expect(machineAction({ action: "preview", percent }, {}, model, window).result.proposed.limit).toBe(limit);
  expect(machineAction({ action: "set", percent, confirm: true }, {}, model, window).result.current.limit).toBe(limit);
});

test("preview shows old and proposed values without writing", () => {
  const config = {};
  const { result, next } = machineAction({ action: "preview", percent: 70 }, config, model, window);
  expect(next).toBe(config);
  expect(result.action).toBe("preview");
  expect(result.current.limit).toBe(summarize(config, model, window).limit);
  expect(result.proposed.limit).toBe(Math.floor(window * 0.7));
  expect(result.proposed.limit).toBeLessThan(result.current.limit);
});

test("set writes a model reserve without touching other settings", () => {
  const config = { keepRecent: 1, compaction: { keepRecentTokens: 5 } };
  const { result, next } = machineAction({ action: "set", percent: 70, confirm: true }, config, model, window);
  expect(result).toMatchObject({ action: "set", model, changed: true });
  expect(result.previous.limit).toBe(summarize(config.compaction ?? {}, model, window).limit);
  expect(result.current.limit).toBe(Math.floor(window * 0.7));
  expect(next.compaction.modelOverrides[model].reserveTokens).toBe(window - Math.floor(window * 0.7));
  expect(next.keepRecent).toBe(1);
  expect(next.compaction.keepRecentTokens).toBe(5);
});

test("set with the current value reports no change and no write", () => {
  const config = {};
  const settled = machineAction({ action: "set", percent: 70, confirm: true }, config, model, window).next;
  const { result, next } = machineAction({ action: "set", percent: 70, confirm: true }, settled, model, window);
  expect(result.changed).toBe(false);
  expect(next).toBe(settled);
});

test("reset removes only the selected model reserve", () => {
  const config = { compaction: { reserveTokens: 1, modelOverrides: { [model]: { reserveTokens: 9 } } } };
  const { result, next } = machineAction({ action: "reset", confirm: true }, config, model, window);
  expect(result.changed).toBe(true);
  expect(next.compaction).toEqual({ reserveTokens: 1 });
  const idle = machineAction({ action: "reset", confirm: true }, next, model, window);
  expect(idle.result.changed).toBe(false);
  expect(idle.next).toBe(next);
});

test("resolveModelWindow uses the actual selected model and live window", () => {
  expect(resolveModelWindow({
    model: { provider: "test", id: "model", contextWindow: 1000 },
    getContextUsage: () => ({ contextWindow: 2000 }),
  })).toEqual({ model, window: 2000 });
  expect(() => resolveModelWindow({})).toThrow(/usable context window/);
  expect(() => resolveModelWindow({ model: { provider: "test", id: "model" } })).toThrow(/usable context window/);
});

test("show, preview, set and reset carry a non-empty compaction through every receipt", () => {
  const model = "fixture/local";
  const window = 131072;
  const global = { compaction: { modelOverrides: { [model]: { reserveTokens: 72000 } } } };
  const show = machineAction({ action: "show" }, global, model, window);
  expect(show.result).toMatchObject({ action: "show", override: 72000, limit: 59072 });
  expect(show.next).toBeUndefined();
  const viewed = machineAction({ action: "preview", percent: 45 }, global, model, window);
  expect(viewed.result.current).toMatchObject({ override: 72000, limit: 59072 });
  expect(viewed.result.proposed).toMatchObject({ override: 72090, limit: 58982 });
  const changed = machineAction({ action: "set", percent: 45, confirm: true }, global, model, window);
  expect(changed.result.previous).toMatchObject({ override: 72000, limit: 59072 });
  expect(changed.result.current).toMatchObject({ override: 72090, limit: 58982 });
  const cleared = machineAction({ action: "reset", confirm: true }, global, model, window);
  expect(cleared.result.previous).toMatchObject({ override: 72000, limit: 59072 });
  expect(cleared.next).toEqual({});
});

test.each([[{}], [{ action: "preview" }]])("preview without a percent is rejected: %j", (input) => {
  let error;
  try {
    machineAction({ action: "preview", ...input }, {}, model, window);
  } catch (caught) {
    error = caught;
  }
  expect(error?.code).toBe("invalid_arguments");
});

test("set with confirm but no percent is rejected instead of reporting success", () => {
  let error;
  try {
    machineAction({ action: "set", confirm: true }, {}, model, window);
  } catch (caught) {
    error = caught;
  }
  expect(error?.code).toBe("invalid_arguments");
});

test("concurrent writers on one base cannot both commit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "compact-race-"));
  const path = join(dir, "settings.json");
  await writeFile(path, "{}\n");
  const results = await Promise.allSettled([
    writeSettings(path, "{}\n", { left: 1 }),
    writeSettings(path, "{}\n", { right: 1 }),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  const rejected = results.filter((result) => result.status === "rejected");
  expect(rejected).toHaveLength(1);
  expect(rejected[0].reason?.code).toBe("conflict");
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual(
    results[0].status === "fulfilled" ? { left: 1 } : { right: 1 },
  );
});

test("a null base never replaces a concurrent creation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "compact-absent-"));
  const path = join(dir, "settings.json");
  await writeFile(path, `${JSON.stringify({ unrelated: "concurrent creation" })}\n`);
  let conflict;
  try {
    await writeSettings(path, null, { next: true });
  } catch (error) {
    conflict = error;
  }
  expect(conflict?.code).toBe("conflict");
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ unrelated: "concurrent creation" });
});

test("writeSettings keeps the file mode and refuses a stale write", async () => {
  const dir = await mkdtemp(join(tmpdir(), "compact-"));
  const path = join(dir, "settings.json");
  await writeFile(path, "{}\n", { mode: 0o600 });
  const before = await stat(path);
  await writeSettings(path, "{}\n", { compaction: { keepRecentTokens: 1 } });
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ compaction: { keepRecentTokens: 1 } });
  expect((await stat(path)).mode).toBe(before.mode);
  let conflict;
  try {
    await writeSettings(path, "{}\n", { compaction: { keepRecentTokens: 2 } });
  } catch (error) {
    conflict = error;
  }
  expect(conflict?.code).toBe("conflict");
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ compaction: { keepRecentTokens: 1 } });
});

test("a symlink or directory at the settings path is refused without touching the target", async () => {
  const dir = await mkdtemp(join(tmpdir(), "compact-link-"));
  const target = join(dir, "real.json");
  await writeFile(target, '{"keep":true}\n');
  const linked = join(dir, "settings.json");
  await symlink(target, linked);
  let refused;
  try {
    await writeSettings(linked, '{"keep":true}\n', { changed: true });
  } catch (error) {
    refused = error;
  }
  expect(refused?.code).toBe("unsupported");
  expect(await readFile(target, "utf8")).toBe('{"keep":true}\n');
  const asDir = join(dir, "dir.json");
  await mkdir(asDir);
  let dirRefused;
  try {
    await writeSettings(asDir, null, { created: true });
  } catch (error) {
    dirRefused = error;
  }
  expect(dirRefused?.code).toBe("unsupported");
});

test("writers in separate processes cannot both commit one base", async () => {
  const dir = await mkdtemp(join(tmpdir(), "compact-xproc-"));
  const path = join(dir, "settings.json");
  await writeFile(path, "{}\n");
  const machineUrl = new URL("./machine.js", import.meta.url).href;
  const run = promisify(execFile);
  const attempt = (name, payload) => {
    const ready = join(dir, `${name}.ready`);
    const go = join(dir, "go");
    const script = `const fs = await import("node:fs");
const { writeSettings } = await import(${JSON.stringify(machineUrl)});
fs.writeFileSync(${JSON.stringify(ready)}, "1");
while (!fs.existsSync(${JSON.stringify(go)})) await new Promise((resolve) => setTimeout(resolve, 5));
try {
  await writeSettings(${JSON.stringify(path)}, "{}\\n", ${JSON.stringify(payload)});
  console.log("COMMITTED");
} catch (error) {
  console.log("REFUSED:" + error?.code);
  process.exitCode = 1;
}`;
    return run(process.execPath, ["-e", script]).then(
      ({ stdout }) => stdout.trim(),
      (error) => String(error.stdout ?? "").trim(),
    );
  };
  const pending = [attempt("left", { left: 1 }), attempt("right", { right: 1 })];
  const deadline = Date.now() + 15000;
  while ((!existsSync(join(dir, "left.ready")) || !existsSync(join(dir, "right.ready"))) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await writeFile(join(dir, "go"), "1");
  const [first, second] = await Promise.all(pending);
  expect([first, second].filter((outcome) => outcome === "COMMITTED")).toHaveLength(1);
  expect([first, second].filter((outcome) => outcome === "REFUSED:conflict")).toHaveLength(1);
  expect(JSON.parse(await readFile(path, "utf8")))
    .toEqual(first === "COMMITTED" ? { left: 1 } : { right: 1 });
});

test("a lock held in one process blocks another process until released", async () => {
  const dir = await mkdtemp(join(tmpdir(), "compact-xlock-"));
  const path = join(dir, "settings.json");
  const source = "{}\n";
  await writeFile(path, source);
  const release = await lockfile.lock(path, { realpath: false, stale: 30_000, update: 10_000 });
  const machineUrl = new URL("./machine.js", import.meta.url).href;
  const run = promisify(execFile);
  const attempt = `const { writeSettings } = await import(${JSON.stringify(machineUrl)});
try {
  await writeSettings(${JSON.stringify(path)}, ${JSON.stringify(source)}, { changed: true });
  console.log("SAVED");
} catch (error) {
  console.log("BLOCKED:" + error?.code);
  process.exitCode = 1;
}`;
  try {
    try {
      const blocked = await run(process.execPath, ["-e", attempt]).then(
        ({ stdout }) => stdout.trim(),
        (error) => String(error.stdout ?? "").trim(),
      );
      expect(blocked).toBe("BLOCKED:conflict");
      expect(await readFile(path, "utf8")).toBe(source);
    } finally {
      await release();
    }
    const { stdout } = await run(process.execPath, ["-e", attempt]);
    expect(stdout.trim()).toBe("SAVED");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ changed: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.each(["settings.json", "settings.jsonc"])("does not bypass the native settings lock on %s", async (name) => {
  const dir = await mkdtemp(join(tmpdir(), "compact-native-lock-"));
  const path = join(dir, name);
  try {
    const source = '{"provider":"preserve"}\n';
    await writeFile(path, source);
    // Senpi's proper-lockfile writer holds this path as a lock directory.
    await mkdir(`${path}.lock`);
    await expect(writeSettings(path, source, { provider: "changed" })).rejects.toMatchObject({ code: "conflict" });
    expect(await readFile(path, "utf8")).toBe(source);
    expect((await stat(`${path}.lock`)).isDirectory()).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a pending native JSONC creation also fences a JSON write", async () => {
  const dir = await mkdtemp(join(tmpdir(), "compact-precedence-lock-"));
  const path = join(dir, "settings.json");
  const source = '{"provider":"preserve"}\n';
  try {
    await writeFile(path, source);
    await mkdir(join(dir, "settings.jsonc.lock"));
    await expect(writeSettings(path, source, { provider: "changed" })).rejects.toMatchObject({ code: "conflict" });
    expect(await readFile(path, "utf8")).toBe(source);
    // Failing the second acquisition leaves the first available to the host.
    const release = await lockfile.lock(path, { realpath: false, stale: 30_000, update: 10_000 });
    await release();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
