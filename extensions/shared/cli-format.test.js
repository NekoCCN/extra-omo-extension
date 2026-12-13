import { expect, test } from "bun:test";
import { formatReceipt } from "./cli-format.js";

test("readable native assignment output identifies backend, model, and next-runtime scope", () => {
  const binding = { backend: "external-test", model: "model-one" };
  const list = formatReceipt({ ok: true, command: "subagent-model", result: {
    routes: [{ kind: "native", section: "agents", name: "worker", primary: "native/model", acpBinding: binding }],
  } });
  const saved = formatReceipt({ ok: true, command: "subagent-model", result: {
    kind: "native", name: "worker", acpBinding: binding, changed: true, scope: "next_staged_runtime",
  } });
  expect(list).toContain("external-test");
  expect(list).toContain("model-one");
  expect(saved).toContain("external-test");
  expect(saved).toContain("model-one");
  expect(saved).toMatch(/staged/i);
});

test("bound compact list shows ACP before the native model", () => {
  const list = formatReceipt({ ok: true, command: "subagent-model", result: {
    routes: [{ kind: "native", section: "agents", name: "worker", primary: "native/model", status: "available",
      acpBinding: { backend: "external-test", model: "model-one" } }],
  } });
  expect(list.indexOf("ACP external-test")).toBeGreaterThan(-1);
  expect(list.indexOf("ACP external-test")).toBeLessThan(list.indexOf("native native/model"));
  expect(list).toMatch(/next staged runtime/);
});

test("bound role detail keeps ACP as primary and native settings for after clearing", () => {
  const detail = formatReceipt({ ok: true, command: "subagent-model", result: {
    kind: "native", section: "agents", name: "worker", primary: "native/model", reasoning: "high",
    status: "available", acpBinding: { backend: "external-test", model: "model-one" },
  } });
  expect(detail).toMatch(/Model\s+ACP external-test \/ model-one/);
  expect(detail).toMatch(/Native model \(after clearing\)\s*native\/model/);
  expect(detail).toMatch(/Thinking\s+n\/a \(bound to ACP\)/);
  expect(detail).toMatch(/Native thinking \(after clearing\)\s*high/);
});

test("ACP Thinking output distinguishes the saved override, observed value and native fallback", () => {
  const binding = { backend: "external-test", model: "model-one", reasoning: "medium" };
  const route = { kind: "native", section: "agents", name: "worker", primary: "native/model", reasoning: "high",
    status: "available", acpBinding: binding };
  const receipt = (result) => formatReceipt({ ok: true, command: "subagent-model", result });
  expect(receipt(route)).toMatch(/ACP Thinking \(saved\)\s+medium/);
  expect(receipt(route)).toMatch(/Native thinking \(after clearing\)\s+high/);
  expect(receipt({ routes: [route] })).toContain("Thinking medium");
  expect(receipt({ ...route, changed: true, scope: "next_staged_runtime" })).toMatch(/ACP Thinking \(saved\)\s+medium/);
  const probe = receipt({ ...route, savedAcpBinding: binding, acpBinding: { backend: "external-test", model: "model-one" },
    health: { role: "external-test", status: "ready", model: { selected: "model-one", choices: [] },
      reasoning: { configured: null, selected: "low", choices: [{ id: "low" }, { id: "medium" }] } } });
  expect(probe).toMatch(/ACP Thinking \(saved\)\s+medium/);
  expect(probe).toMatch(/ACP Thinking \(reported\)\s+low/);
  expect(probe).toMatch(/ACP Thinking choices\s+low, medium/);
});

test("null ACP model renders adapter default while detail stays bound", () => {
  const list = formatReceipt({ ok: true, command: "subagent-model", result: {
    routes: [{ kind: "native", section: "agents", name: "worker", primary: "native/model", status: "available",
      acpBinding: { backend: "external-test", model: null } }],
  } });
  const detail = formatReceipt({ ok: true, command: "subagent-model", result: {
    kind: "native", section: "agents", name: "worker", primary: "native/model", status: "available",
    acpBinding: { backend: "external-test", model: null },
  } });
  expect(list).toContain("adapter default");
  expect(detail).toContain("adapter default");
  expect(detail).toMatch(/Native model \(after clearing\)/);
});


test("unbound native list and detail output is unchanged", () => {
  const list = formatReceipt({ ok: true, command: "subagent-model", result: {
    routes: [{ kind: "native", section: "agents", name: "worker", primary: "native/model", status: "available" }],
  } });
  const detail = formatReceipt({ ok: true, command: "subagent-model", result: {
    kind: "native", section: "agents", name: "worker", primary: "native/model", reasoning: "high", status: "available",
  } });
  expect(list).not.toContain("ACP");
  expect(detail).toMatch(/Model\s+native\/model/);
  expect(detail).not.toMatch(/after clearing/);
});

test("same-name category and role receipts preserve their explicit identities", () => {
  const binding = { backend: "external-test", model: null };
  const receipt = (result) => formatReceipt({ ok: true, command: "subagent-model", result });
  const list = receipt({ routes: [
    { kind: "native", section: "agents", name: "worker", primary: "role/model", status: "available" },
    { kind: "native", section: "categories", name: "worker", primary: "category/model", status: "available", acpBinding: binding },
  ] });
  expect(list).toContain("Role  ·  worker");
  expect(list).toContain("Category  ·  worker  ·  ACP external-test");
  expect(receipt({ kind: "native", section: "categories", name: "worker", acpBinding: binding,
    changed: true, scope: "next_staged_runtime" })).toMatch(/Type\s+Category/);
  expect(receipt({ kind: "native", section: "categories", name: "worker", acpBinding: binding }))
    .toMatch(/Type\s+Category/);
  const probe = receipt({ kind: "native", section: "categories", name: "worker", acpBinding: binding,
    health: { role: "external-test", status: "ready", model: { configured: null, selected: "confirmed", choices: [] } } });
  expect(probe).toMatch(/Type\s+Category/);
  expect(probe).toMatch(/Selected\s+confirmed/);
  expect(probe).toContain("ACP external-test / adapter default");
});

test("custom technical-lead output shows its native model even with legacy parent flags", () => {
  const receipt = (result) => formatReceipt({ ok: true, command: "subagent-model", result });
  const bound = { kind: "native", section: "agents", name: "technical-lead", primary: "native/model",
    followsParent: false, nativeFollowsParent: true, acpBinding: { backend: "external-test", model: null } };
  expect(receipt({ routes: [bound] })).toContain("native native/model");
  expect(receipt(bound)).toMatch(/Native model \(after clearing\)\s*native\/model/);
  expect(receipt({ routes: [{ ...bound, acpBinding: undefined, followsParent: true }] })).toContain("native/model");
});

test("external probe continues to show backend health and configured versus selected model", () => {
  const formatted = formatReceipt({ ok: true, command: "subagent-model", result: {
    kind: "external", name: "external-test", health: {
      role: "external-test", status: "ready", backend: "generic", auth: "unknown", verification: "not_run",
      model: { configured: "configured-model", selected: "confirmed-model", choices: [{ id: "confirmed-model" }] },
    },
  } });
  expect(formatted).toContain("external-test  ·  ready  ·  generic");
  expect(formatted).toMatch(/Configured\s+configured-model/);
  expect(formatted).toMatch(/Selected\s+confirmed-model/);
  expect(formatted).toMatch(/Advertised\s+1/);
});

test("created route receipt identifies its category and restart requirement", () => {
  const formatted = formatReceipt({ ok: true, command: "subagent-model", result: {
    kind: "native", section: "categories", name: "new-route", changed: true,
    scope: "user_config", restartRequired: true,
  } });
  expect(formatted).toMatch(/Type\s+Category/);
  expect(formatted).toContain("new-route");
  expect(formatted).toMatch(/restart/i);
});

test("acp-model formatting shows enabled state, catalogue failures, and manifest restart scope", () => {
  const list = formatReceipt({
    ok: true,
    command: "acp-model",
    result: {
      agents: [
        { role: "external-a", enabled: true, managed: true, managedModel: "m1", boundRoles: ["worker"], boundCategories: [] },
        { role: "external-b", enabled: false, managed: false, managedModel: null, boundRoles: [], boundCategories: ["deep"] },
      ],
    },
  });
  expect(list).toContain("external-a  ·  enabled  ·  m1  ·  managed  ·  roles: worker");
  expect(list).toContain("external-b  ·  disabled  ·  adapter default  ·  read only  ·  categories: deep");
  expect(list).toContain("separate from native OMO role registration");
  expect(list).toContain("next staged runtime / restart required");

  const catalogue = formatReceipt({
    ok: true,
    command: "acp-model",
    result: {
      roles: [
        {
          role: "external-a", status: "ready", selected: "m1", supportsModelOverride: true,
          models: [
            { id: "m1", ref: "acp:external-a/m1", selectable: true },
            { id: "m2", ref: "acp:external-a/m2", selectable: true },
          ],
        },
        {
          role: "external-ro", status: "ready", selected: "ro-1", supportsModelOverride: false,
          models: [{ id: "ro-1", ref: "acp:external-ro/ro-1", selectable: false, reason: "override_unsupported" }],
        },
        { role: "external-c", status: "unavailable", auth: "required", errorCode: null, models: [] },
      ],
    },
  });
  expect(catalogue).toContain("external-a  ·  ready  ·  m1  ·  2 advertised");
  expect(catalogue).toContain("acp:external-a/m1 [selectable]");
  expect(catalogue).toContain("acp:external-ro/ro-1 [read-only: override_unsupported]");
  expect(catalogue).toContain("external-c  ·  unavailable");
  expect(catalogue).toMatch(/Models\s+none/);

  const single = formatReceipt({
    ok: true,
    command: "acp-model",
    result: {
      role: "external-ro",
      enabled: true,
      managed: false,
      supportsModelOverride: false,
      status: "ready",
      configured: null,
      selected: "ro-1",
      models: [{ id: "ro-1", ref: "acp:external-ro/ro-1", selectable: false, reason: "override_unsupported" }],
    },
  });
  expect(single).toMatch(/Override\s+read-only/);
  expect(single).toContain("acp:external-ro/ro-1 [read-only: override_unsupported]");

  const toggled = formatReceipt({
    ok: true,
    command: "acp-model",
    result: { role: "external-a", enabled: false, managedModel: "m1", changed: true, scope: "next_staged_runtime", restartRequired: true },
  });
  expect(toggled).toMatch(/Enabled\s+no/);
  expect(toggled).toContain("next staged runtime / restart required");
});

test("subagent-model formatting surfaces disabled external and bound backend state", () => {
  const list = formatReceipt({
    ok: true,
    command: "subagent-model",
    result: {
      routes: [
        { kind: "external", name: "external-disabled", enabled: false, managed: false, managedModel: null },
        { kind: "native", section: "agents", name: "worker", primary: "native/model", status: "available",
          acpBinding: { backend: "external-disabled", model: null }, acpBackendEnabled: false },
      ],
    },
  });
  expect(list).toContain("ACP  ·  external-disabled  ·  disabled");
  expect(list).toContain("ACP external-disabled (disabled) / adapter default");

  const detail = formatReceipt({
    ok: true,
    command: "subagent-model",
    result: {
      kind: "native", section: "agents", name: "worker", primary: "native/model", status: "available",
      acpBinding: { backend: "external-disabled", model: null }, acpBackendEnabled: false,
    },
  });
  expect(detail).toMatch(/ACP backend\s+disabled/);
});

test("prompts formatting covers list, get with multiline sanitization, remove, and errors without leaking list text", () => {
  const emptyList = formatReceipt({ ok: true, command: "prompts", result: { prompts: [] } });
  expect(emptyList).toBe("Prompts\n  No saved prompts.");

  const list = formatReceipt({
    ok: true,
    command: "prompts",
    result: {
      prompts: [
        { name: "brief", mode: "always", enabled: true },
        { name: "review", mode: "start-and-compact", enabled: false },
      ],
    },
  });
  expect(list).toContain("Prompts");
  expect(list).toContain("brief  ·  enabled  ·  always");
  expect(list).toContain("review  ·  disabled  ·  start-and-compact");

  const detail = formatReceipt({
    ok: true,
    command: "prompts",
    result: {
      prompt: { name: "review", mode: "start-and-compact", enabled: true, text: "Line \x1b[31mone\x1b[0m\n  Line two" },
    },
  });
  expect(detail).toMatch(/Prompt\s+review/);
  expect(detail).toMatch(/Enabled\s+yes/);
  expect(detail).toMatch(/Schedule\s+start-and-compact/);
  expect(detail).toContain("  Text\n    Line one\n      Line two");
  expect(detail).not.toMatch(/\u001b/);

  const singleLine = formatReceipt({
    ok: true,
    command: "prompts",
    result: { prompt: { name: "brief", mode: "always", enabled: false, text: "Stay brief." } },
  });
  expect(singleLine).toMatch(/Text\s+Stay brief\./);

  const removed = formatReceipt({ ok: true, command: "prompts", result: { removed: "brief" } });
  expect(removed).toMatch(/Removed\s+brief/);

  const err = formatReceipt({
    ok: false,
    command: "prompts",
    error: { code: "confirmation_required", message: "The remove action requires confirm:true." },
  });
  expect(err).toBe("Error [confirmation_required]: The remove action requires confirm:true.");
});
