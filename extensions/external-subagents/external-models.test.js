import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as externalModels from "./external-models.js";
const { describeExternal, getExternalBindings, isExternalEnabled, setExternalEnabled, setExternalModel } = externalModels;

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

test("setExternalEnabled persists disabledBackends as true-only, removes keys on enable, and reports enabled state", () => fixture(async ({ ctx, path, original }) => {
  const withReadOnly = {
    ...original,
    roles: { ...original.roles, "external-readonly": original.roles["external-test"] },
  };
  await writeFile(path, JSON.stringify(withReadOnly, null, 2) + "\n");

  let bindings = getExternalBindings(ctx);
  expect(bindings.disabledBackends).toEqual({});
  expect(isExternalEnabled(bindings, "external-test")).toBe(true);
  expect(isExternalEnabled(bindings, "external-readonly")).toBe(true);
  expect(isExternalEnabled(bindings, "external-unknown")).toBe(false);
  expect(describeExternal(bindings, "external-test")).toMatchObject({
    kind: "external", name: "external-test", managed: true, managedModel: null, enabled: true,
  });
  expect(describeExternal(bindings, "external-readonly")).toMatchObject({
    kind: "external", name: "external-readonly", managed: false, managedModel: null, enabled: true,
  });
  let unknownError;
  try {
    describeExternal(bindings, "external-unknown");
  } catch (error) {
    unknownError = error;
  }
  expect(unknownError).toMatchObject({ code: "unknown_role" });

  // No-op enable does not rewrite the manifest.
  const initialRaw = await readFile(path, "utf8");
  expect(await setExternalEnabled(ctx, bindings, "external-test", true)).toMatchObject({
    name: "external-test", enabled: true, changed: false, scope: "next_staged_runtime",
  });
  expect(await readFile(path, "utf8")).toBe(initialRaw);

  // Disable both a managed and a read-only backend.
  expect(await setExternalEnabled(ctx, bindings, "external-test", false)).toMatchObject({
    name: "external-test", enabled: false, changed: true, scope: "next_staged_runtime",
  });
  bindings = getExternalBindings(ctx);
  expect(await setExternalEnabled(ctx, bindings, "external-readonly", false)).toMatchObject({
    name: "external-readonly", enabled: false, changed: true, scope: "next_staged_runtime",
  });
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    ...withReadOnly,
    disabledBackends: { "external-test": true, "external-readonly": true },
  });

  bindings = getExternalBindings(ctx);
  expect(bindings.disabledBackends).toEqual({ "external-test": true, "external-readonly": true });
  expect(isExternalEnabled(bindings, "external-test")).toBe(false);
  expect(describeExternal(bindings, "external-test").enabled).toBe(false);
  expect(await setExternalEnabled(ctx, bindings, "external-test", false)).toMatchObject({
    name: "external-test", enabled: false, changed: false, scope: "next_staged_runtime",
  });

  // Re-enabling removes the role key instead of storing false.
  expect(await setExternalEnabled(ctx, bindings, "external-test", true)).toMatchObject({
    name: "external-test", enabled: true, changed: true, scope: "next_staged_runtime",
  });
  const afterEnable = JSON.parse(await readFile(path, "utf8"));
  expect(afterEnable).toEqual({
    ...withReadOnly,
    disabledBackends: { "external-readonly": true },
  });
  expect(Object.hasOwn(afterEnable.disabledBackends, "external-test")).toBe(false);

  bindings = getExternalBindings(ctx);
  expect(isExternalEnabled(bindings, "external-test")).toBe(true);
  expect(isExternalEnabled(bindings, "external-readonly")).toBe(false);
  expect(describeExternal(bindings, "external-test").enabled).toBe(true);

  // Rejects unknown roles, non-boolean states, locks, and stale manifests without modifying the file.
  const beforeErrors = await readFile(path, "utf8");
  await expect(setExternalEnabled(ctx, bindings, "external-unknown", false)).rejects.toMatchObject({ code: "unknown_role" });
  for (const invalid of ["false", 0, null, undefined]) {
    await expect(setExternalEnabled(ctx, bindings, "external-readonly", invalid)).rejects.toMatchObject({ code: "invalid_arguments" });
  }
  await writeFile(`${path}.omo-ext.lock`, "");
  await expect(setExternalEnabled(ctx, bindings, "external-readonly", true)).rejects.toMatchObject({ code: "config_busy" });
  await rm(`${path}.omo-ext.lock`);
  expect(await readFile(path, "utf8")).toBe(beforeErrors);

  const staleBindings = bindings;
  const newer = JSON.stringify({ ...afterEnable, other: { preserve: "newer" } });
  await writeFile(path, newer);
  await expect(setExternalEnabled(ctx, staleBindings, "external-readonly", true)).rejects.toMatchObject({ code: "config_changed" });
  expect(await readFile(path, "utf8")).toBe(newer);
}));

test("disabled roles retain health/model observation and clear/inspect paths while rejecting new bindings", () => fixture(async ({ ctx, path, original }) => {
  const savedRole = { backend: "external-test", model: "accepted", reasoning: "high" };
  const savedCategory = { backend: "external-test", model: null };
  const initial = {
    ...original,
    roles: { ...original.roles, "external-enabled": original.roles["external-test"] },
    managedModels: { "external-test": "accepted" },
    roleBindings: { "delivery-worker": savedRole },
    categoryBindings: { "deep-low": savedCategory },
    disabledBackends: { "external-test": true },
  };
  await writeFile(path, JSON.stringify(initial, null, 2) + "\n");

  let bindings = getExternalBindings(ctx);
  // Health/model observation and binding inspection stay available for disabled backends.
  expect(await externalModels.probeExternal(ctx, bindings, "external-test")).toMatchObject({
    name: "external-test",
    enabled: false,
    managed: true,
    managedModel: "accepted",
    supportsModelOverride: true,
    health: { status: "ready", model: { selected: "accepted", choices: [{ id: "accepted" }] } },
  });
  expect(await externalModels.probeRoleBinding(ctx, bindings, savedRole)).toMatchObject({
    supportsModelOverride: true,
    supportsReasoningOverride: true,
    health: { status: "ready", model: { selected: "accepted" }, reasoning: { selected: "high" } },
  });
  expect(await externalModels.probeRoleBinding(ctx, bindings, savedCategory)).toMatchObject({
    supportsModelOverride: true,
    health: { status: "ready" },
  });

  // Rejects new or modified bindings targeting a disabled backend (including null model).
  const beforeRejects = await readFile(path, "utf8");
  for (const [section, name, candidate] of [
    ["agents", "new-worker", { backend: "external-test", model: null }],
    ["agents", "new-worker", { backend: "external-test", model: "accepted" }],
    ["categories", "new-category", { backend: "external-test", model: null }],
    ["categories", "deep-low", { backend: "external-test", model: "accepted" }],
    ["agents", "delivery-worker", { backend: "external-test", model: null }],
    ["agents", "delivery-worker", { backend: "external-test", model: "accepted", reasoning: "low" }],
  ]) {
    await expect(externalModels.setNativeBinding(ctx, bindings, section, name, candidate))
      .rejects.toMatchObject({ code: "external_backend_disabled" });
  }
  expect(await readFile(path, "utf8")).toBe(beforeRejects);

  // Preserves no-op read/check, clearing Thinking override, clearing entire bindings, and switching to an enabled backend.
  expect(await externalModels.setNativeBinding(ctx, bindings, "agents", "delivery-worker", savedRole))
    .toMatchObject({ acpBinding: savedRole, changed: false });
  expect(await externalModels.setNativeBinding(ctx, bindings, "agents", "delivery-worker", { ...savedRole, reasoning: null }))
    .toMatchObject({ acpBinding: { backend: "external-test", model: "accepted" }, changed: true });

  bindings = getExternalBindings(ctx);
  expect(await externalModels.setRoleBinding(ctx, bindings, "delivery-worker", null))
    .toMatchObject({ acpBinding: null, changed: true });

  bindings = getExternalBindings(ctx);
  expect(await externalModels.setNativeBinding(ctx, bindings, "categories", "deep-low", null))
    .toMatchObject({ acpBinding: null, changed: true });

  bindings = getExternalBindings(ctx);
  const enabledBinding = { backend: "external-enabled", model: null };
  expect(await externalModels.setNativeBinding(ctx, bindings, "categories", "deep-low", enabledBinding))
    .toMatchObject({ acpBinding: enabledBinding, changed: true });

  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    ...initial,
    roleBindings: {},
    categoryBindings: { "deep-low": enabledBinding },
  });
}, true));
