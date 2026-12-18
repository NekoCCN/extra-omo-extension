import { expect, onTestFinished, test } from "bun:test";
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as staging from "./stage.js";

test("a staged runtime leaf invalidates the patch fingerprint without changes to stage.js or runtime.js", async () => {
  expect(typeof staging.getOverlayPatchFingerprint).toBe("function");
  const base = await mkdtemp(join(tmpdir(), "omo-stage-fingerprint-"));
  onTestFinished(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "external-subagents");
  const adapter = join(base, "session-memory/adapter.js");
  await cp(fileURLToPath(new URL("../session-memory/adapter.js", import.meta.url)), adapter);
  await cp(fileURLToPath(new URL(".", import.meta.url)), root, { recursive: true });
  const { getOverlayPatchFingerprint } = await import(pathToFileURL(join(root, "stage.js")).href);
  const before = await staging.getOverlayPatchFingerprint();
  expect(before).toMatch(/^[a-f0-9]{64}$/u);
  expect(await getOverlayPatchFingerprint()).toBe(before);

  for (const leaf of ["external-subagents-child.js", "external-subagents-tool-progress.js", "external-subagents-transcript.js"]) {
    const file = join(root, leaf);
    const original = await readFile(file);
    await appendFile(file, "\n// Leaf-only staging change.\n");
    expect(await getOverlayPatchFingerprint()).not.toBe(before);
    await writeFile(file, original);
    expect(await getOverlayPatchFingerprint()).toBe(before);
  }
  await appendFile(join(root, "ACP-README.md"), "\nDocumentation-only change.\n");
  expect(await getOverlayPatchFingerprint()).toBe(before);
  await appendFile(adapter, "\nthrow Error('must not execute');\n");
  await expect(getOverlayPatchFingerprint()).rejects.toThrow("adapter hash");
  await rm(adapter);
  await expect(getOverlayPatchFingerprint()).rejects.toMatchObject({ code: "ENOENT" });
});

test("the launcher can hash an explicit bridge fixture with only the named runtime leaves", async () => {
  expect(typeof staging.stageRuntimeHash).toBe("function");
  const root = await mkdtemp(join(tmpdir(), "omo-explicit-bridge-hash-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const bridge = join(root, "fixture-bridge.mjs");
  const leaves = ["external-subagents-child.js", "external-subagents-tool-progress.js", "external-subagents-transcript.js"]
    .map((name) => join(root, name));
  await writeFile(bridge, "bridge fixture");
  for (const leaf of leaves) await writeFile(leaf, "leaf fixture");
  const before = await staging.stageRuntimeHash(bridge);
  expect(before).toMatch(/^[a-f0-9]{64}$/u);
  await writeFile(join(root, "not-staged.js"), "ignored fixture");
  expect(await staging.stageRuntimeHash(bridge)).toBe(before);
  for (const filename of [bridge, ...leaves]) {
    await appendFile(filename, "\nchanged");
    expect(await staging.stageRuntimeHash(bridge)).not.toBe(before);
    await writeFile(filename, filename === bridge ? "bridge fixture" : "leaf fixture");
    expect(await staging.stageRuntimeHash(bridge)).toBe(before);
  }
  await rm(leaves[0]);
  await expect(staging.stageRuntimeHash(bridge)).rejects.toMatchObject({ code: "ENOENT", path: leaves[0] });
});
