import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as externalModels from "./external-models.js";
const { getExternalBindings, setExternalModel } = externalModels;

async function fixture(check, supportsReasoningOverride = false) {
  const cwd = await mkdtemp(join(tmpdir(), "external-models-"));
  try {
    const path = join(cwd, "manifest.json");
    const adapter = join(cwd, "adapter.mjs");
    const authRequired = join(cwd, "auth-required");
    await writeFile(adapter, `
      import { appendFileSync, existsSync } from "node:fs";
      export const adapterVersion = 2;
      export const supportsModelOverride = true;
      export const supportsReasoningOverride = ${JSON.stringify(supportsReasoningOverride)};
      export async function probe({ modelOverride, reasoningOverride, verify }) {
        if (verify) throw new Error("Management must never prompt");
        if (existsSync(${JSON.stringify(authRequired)})) {
          appendFileSync(${JSON.stringify(authRequired)}, "probe\\n");
          return { status: "auth_required" };
        }
        return {
          status: reasoningOverride === "auth" ? "auth_required" : "ready", verification: "passed",
          model: {
            configured: modelOverride, selected: modelOverride === "accepted" && reasoningOverride !== "model-reset" ? "accepted" : "current",
            match: modelOverride === "accepted" ? "advertised" : "not_advertised", choices: [{ id: "accepted" }],
          },
          ...(reasoningOverride === "absent" ? {} : { reasoning: {
            configured: reasoningOverride, selected: reasoningOverride === "high" ? "high" : "low",
            match: reasoningOverride === undefined ? "not_configured" : "advertised",
            choices: [{ id: "high", label: "High" }, { id: "low", label: "Low" }, { id: "/private/not-portable" }],
          } }),
        };
      }
    `);
    const original = {
      version: 1, roles: { "external-test": adapter }, managedModels: { "external-test": null },
      other: { preserve: true },
    };
    await writeFile(path, JSON.stringify(original, null, 2) + "\n");
    const ctx = { cwd, sessionEnv: { OMO_EXTERNAL_SUBAGENTS_MANIFEST: path } };
    await check({ ctx, path, original, authRequired });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test("a confirmed advertised managed model is stored without changing role bindings", () => fixture(async ({ ctx, path, original }) => {
  const bindings = getExternalBindings(ctx);
  await setExternalModel(ctx, bindings, "external-test", "accepted");
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    ...original, managedModels: { "external-test": "accepted" },
  });
}));

test("a refused managed model never overwrites the manifest", () => fixture(async ({ ctx, path }) => {
  const source = await readFile(path, "utf8");
  const bindings = getExternalBindings(ctx);
  await expect(setExternalModel(ctx, bindings, "external-test", "other")).rejects.toMatchObject({
    code: "external_model_unconfirmed",
  });
  expect(await readFile(path, "utf8")).toBe(source);
}));

test("management rejects a stale manifest before replacing newer settings", () => fixture(async ({ ctx, path, original }) => {
  const bindings = getExternalBindings(ctx);
  const newer = JSON.stringify({ ...original, other: { preserve: "newer" } });
  await writeFile(path, newer);
  await expect(setExternalModel(ctx, bindings, "external-test", "accepted")).rejects.toMatchObject({
    code: "config_changed",
  });
  expect(await readFile(path, "utf8")).toBe(newer);
}));

test("role binding saves an independently confirmed model and preserves managed defaults", () => fixture(async ({ ctx, path, original }) => {
  await externalModels.setRoleBinding(ctx, getExternalBindings(ctx), "delivery-worker", { backend: "external-test", model: "accepted" });
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    ...original, roleBindings: { "delivery-worker": { backend: "external-test", model: "accepted" } },
  });
}));

test("role binding rejects an unconfirmed model without modifying the manifest", () => fixture(async ({ ctx, path }) => {
  const before = await readFile(path, "utf8");
  await expect(externalModels.setRoleBinding(ctx, getExternalBindings(ctx), "delivery-worker", {
    backend: "external-test", model: "other",
  })).rejects.toMatchObject({ code: "external_model_unconfirmed" });
  expect(await readFile(path, "utf8")).toBe(before);
}));

test("clearing a role binding removes its entry rather than changing native settings", () => fixture(async ({ ctx, path, original }) => {
  await writeFile(path, JSON.stringify({ ...original, roleBindings: {
    "delivery-worker": { backend: "external-test", model: null },
    "other-worker": { backend: "external-test", model: "accepted" },
  } }));
  await externalModels.setRoleBinding(ctx, getExternalBindings(ctx), "delivery-worker", null);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ ...original, roleBindings: {
    "other-worker": { backend: "external-test", model: "accepted" },
  } });
}));

test("candidate and saved Thinking probes report non-inference receipts and null clears only the override", () => fixture(async ({ ctx, path, original }) => {
  const candidate = { backend: "external-test", model: "accepted", reasoning: "high" };
  let bindings = getExternalBindings(ctx);
  const source = await readFile(path, "utf8");
  const preview = await externalModels.probeRoleBinding(ctx, bindings, candidate);
  expect(preview).toMatchObject({
    supportsReasoningOverride: true, health: {
      supportsReasoningOverride: true, verification: "not_run", model: { selected: "accepted" },
      reasoning: { configured: "high", selected: "high", match: "advertised",
        choices: [{ id: "high", label: "High" }, { id: "low", label: "Low" }] },
    },
  });
  expect(await readFile(path, "utf8")).toBe(source);
  expect(await externalModels.setNativeBinding(ctx, bindings, "categories", "deep-low", candidate)).toMatchObject({
    acpBinding: candidate, changed: true,
  });
  bindings = getExternalBindings(ctx);
  expect(await externalModels.probeRoleBinding(ctx, bindings, bindings.categoryBindings["deep-low"])).toEqual(preview);
  expect(await externalModels.setNativeBinding(ctx, bindings, "categories", "deep-low", candidate)).toMatchObject({ changed: false });

  const legacy = { backend: "external-test", model: "accepted" };
  expect(await externalModels.setNativeBinding(ctx, bindings, "categories", "deep-low", { ...candidate, reasoning: null })).toMatchObject({
    acpBinding: legacy, changed: true,
  });
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    ...original, categoryBindings: { "deep-low": legacy },
  });
}, true));

test("clearing only saved Thinking does not probe an unauthenticated backend", () => fixture(async ({ ctx, path, original, authRequired }) => {
  const base = { backend: "external-test", model: "accepted" };
  const saved = { ...base, reasoning: "high" };
  const initial = { ...original, roles: { ...original.roles, "external-other": original.roles["external-test"] } };
  await writeFile(path, JSON.stringify(initial));
  await externalModels.setNativeBinding(ctx, getExternalBindings(ctx), "agents", "delivery-worker", saved);
  await externalModels.setNativeBinding(ctx, getExternalBindings(ctx), "categories", "deep-low", saved);
  await writeFile(authRequired, "");

  const before = await readFile(path, "utf8");
  const bindings = getExternalBindings(ctx);
  for (const candidate of [
    { ...base, model: "other" },
    { ...base, backend: "external-other" },
    { ...base, reasoning: "low" },
  ]) {
    await expect(externalModels.setNativeBinding(ctx, bindings, "agents", "delivery-worker", candidate))
      .rejects.toMatchObject({ code: "external_auth_required" });
  }
  expect(await readFile(path, "utf8")).toBe(before);
  const attempts = await readFile(authRequired, "utf8");
  expect(attempts).toBe("probe\n".repeat(3));

  expect(await externalModels.setNativeBinding(ctx, bindings, "agents", "delivery-worker", { ...base, reasoning: null }))
    .toMatchObject({ acpBinding: base, changed: true });
  expect(await externalModels.setNativeBinding(ctx, getExternalBindings(ctx), "categories", "deep-low", base))
    .toMatchObject({ acpBinding: base, changed: true });
  expect(await readFile(authRequired, "utf8")).toBe(attempts);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    ...initial, roleBindings: { "delivery-worker": base }, categoryBindings: { "deep-low": base },
  });
}, true));

test.each([
  ["auth", "external_auth_required"],
  ["absent", "external_reasoning_unconfirmed"],
  ["downgrade", "external_reasoning_unconfirmed"],
  ["model-reset", "external_model_unconfirmed"],
])("binding preflight never writes a manifest on %s", (reasoning, code) => fixture(async ({ ctx, path }) => {
  const before = await readFile(path, "utf8");
  await expect(externalModels.setNativeBinding(ctx, getExternalBindings(ctx), "agents", "delivery-worker", {
    backend: "external-test", model: "accepted", reasoning,
  })).rejects.toMatchObject({ code });
  expect(await readFile(path, "utf8")).toBe(before);
}, true));

test("a Thinking binding uses the existing manifest lock", () => fixture(async ({ ctx, path }) => {
  const before = await readFile(path, "utf8");
  await writeFile(`${path}.omo-ext.lock`, "");
  await expect(externalModels.setNativeBinding(ctx, getExternalBindings(ctx), "agents", "delivery-worker", {
    backend: "external-test", model: "accepted", reasoning: "high",
  })).rejects.toMatchObject({ code: "config_busy" });
  expect(await readFile(path, "utf8")).toBe(before);
}, true));

test("binding preflight rejects Thinking without opt-in but preserves an ordinary ACP binding", () => fixture(async ({ ctx, path, original }) => {
  const before = await readFile(path, "utf8");
  const legacy = { backend: "external-test", model: "accepted" };
  const proposed = { ...legacy, reasoning: "high" };
  const bindings = getExternalBindings(ctx);
  expect(await externalModels.probeRoleBinding(ctx, bindings, proposed)).toMatchObject({
    supportsReasoningOverride: false,
    health: { status: "unsupported", reasoning: { configured: "high", selected: null, match: "unknown", choices: [] } },
  });
  await expect(externalModels.setNativeBinding(ctx, bindings, "agents", "delivery-worker", proposed))
    .rejects.toMatchObject({ code: "external_reasoning_unconfirmed" });
  expect(await readFile(path, "utf8")).toBe(before);
  await externalModels.setNativeBinding(ctx, bindings, "agents", "delivery-worker", legacy);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    ...original, roleBindings: { "delivery-worker": legacy },
  });
}));
