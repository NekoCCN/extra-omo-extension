import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { fixture } from "./management-fixture.js";

const target = { kind: "native", section: "agents", name: "delivery-worker" };

test("native machine actions probe, save, list, show and clear the original role", () => fixture(async ({ run, manifest }) => {
  const { result: probe } = await run({ action: "probe", ...target, backend: "external-test" });
  expect(probe.health.model.selected).toBe("default-model");
  expect((await run({ action: "set", ...target, field: "acpBinding",
    value: { backend: "external-test", model: "model-one" }, confirm: true })).result.changed).toBe(true);
  const { result: list } = await run({ action: "list", kind: "native" });
  expect(list.routes.find((route) => route.name === target.name).acpBinding).toEqual({
    backend: "external-test", model: "model-one",
  });
  const { result: show } = await run({ action: "show", ...target });
  expect(show.acpBinding).toEqual({ backend: "external-test", model: "model-one" });
  expect((await run({ action: "probe", ...target })).result.health.model.selected).toBe("model-one");
  expect((await run({ action: "set", ...target, field: "acpBinding", value: null, confirm: true })).result.changed).toBe(true);
  expect(JSON.parse(await readFile(manifest, "utf8")).roleBindings).toEqual({});
}));

test("incompatible native scope cannot be assigned but stale bindings can be cleared", () => fixture(async ({ run, manifest }) => {
  expect((await run({ action: "set", ...target, field: "acpBinding",
    value: { backend: "external-test", model: null }, confirm: true })).error.code).toBe("incompatible_route");
  const data = JSON.parse(await readFile(manifest, "utf8"));
  data.roleBindings = { "delivery-worker": { backend: "external-test", model: null } };
  await writeFile(manifest, JSON.stringify(data));
  expect((await run({ action: "show", ...target })).result.acpIncompatibility).toMatch(/permission/i);
  expect((await run({ action: "set", ...target, field: "acpBinding", value: null, confirm: true })).result.changed).toBe(true);
  expect(JSON.parse(await readFile(manifest, "utf8")).roleBindings).toEqual({});
}, { agent: { permission: { bash: "deny" } } }));

test("native binding writes require confirmation", () => fixture(async ({ run }) => {
  expect((await run({ action: "set", ...target, field: "acpBinding",
    value: { backend: "external-test", model: null } })).error.code).toBe("confirmation_required");
}));

test("native RPC reports saved Thinking and previews an exact candidate without carrying old Thinking", () =>
  fixture(async ({ run, manifest }) => {
    const category = { ...target, section: "categories" };
    const binding = { backend: "external-test", model: "model-one", reasoning: "medium" };
    const set = (value) => run({ action: "set", ...category, field: "acpBinding", value, confirm: true });
    expect((await set(binding)).result.acpBinding).toEqual(binding);
    const saved = await readFile(manifest, "utf8");
    const probe = (fields = {}) => run({ action: "probe", ...category, ...fields });
    expect((await probe()).result.health.reasoning).toMatchObject({ configured: "medium", selected: "medium" });
    const candidate = (await probe({ model: "model-one" })).result;
    expect(candidate.acpBinding).toEqual({ backend: "external-test", model: "model-one" });
    expect(candidate.savedAcpBinding).toEqual(binding);
    expect(candidate.health.reasoning).toMatchObject({ configured: null, selected: "low" });
    expect(candidate.health.reasoning.choices.map(({ id }) => id)).toEqual(["low", "medium"]);
    expect((await probe({ backend: "external-test" })).result).toMatchObject({
      savedAcpBinding: binding, health: { reasoning: { selected: "high" } },
    });
    expect((await probe({ backend: "external-test", model: "default-model" })).result.health.reasoning.selected).toBe("high");
    expect((await probe({ model: null })).result).toMatchObject({
      acpBinding: { backend: "external-test", model: null }, health: { model: { selected: "default-model" } },
    });
    expect((await probe({ model: 1 })).error.code).toBe("invalid_arguments");
    expect((await run({ action: "probe", ...target, model: "model-one" })).error.code).toBe("invalid_arguments");
    expect((await run({ action: "probe", ...target, backend: "external-test", model: "model-one" }))
      .result.savedAcpBinding).toBeNull();
    expect((await run({ action: "probe", kind: "external", name: "external-test", model: null })).error.code)
      .toBe("invalid_arguments");
    expect(await readFile(manifest, "utf8")).toBe(saved);
    expect((await set({ ...binding, reasoning: "high" })).error.code).toBe("external_reasoning_unconfirmed");
    expect(await readFile(manifest, "utf8")).toBe(saved);
    expect((await set({ ...binding, reasoning: null })).result.acpBinding).toEqual({ backend: "external-test", model: "model-one" });
  }));

test("user-defined technical-lead supports native edits and ACP bind and clear", () => fixture(async ({ run }) => {
  const role = { ...target, name: "technical-lead" };
  expect(await run({ action: "create", section: role.section, name: role.name, confirm: true })).toMatchObject({ result: { changed: true } });
  for (const [field, value] of [["model", "native/model"], ["reasoning", "off"]]) {
    expect(await run({ action: "set", ...role, field, value, confirm: true })).toMatchObject({ result: { changed: true } });
  }
  expect((await run({ action: "set", ...role, field: "acpBinding",
    value: { backend: "external-test", model: null }, confirm: true })).result.changed).toBe(true);
  expect((await run({ action: "show", ...role })).result).toMatchObject({
    followsParent: false, acpBinding: { backend: "external-test", model: null },
  });
  expect((await run({ action: "set", ...role, field: "acpBinding", value: null, confirm: true })).result.changed).toBe(true);
  expect((await run({ action: "show", ...role })).result).toMatchObject({ primary: "native/model", reasoning: "off", followsParent: false });
}));

test("explicit category and same-name role independently probe, save, show, list and clear", () => fixture(async ({ run, manifest }) => {
  const category = { kind: "native", section: "categories", name: "delivery-worker" };
  const roleBinding = { backend: "external-test", model: null };
  const categoryBinding = { backend: "external-test", model: "model-one" };
  expect((await run({ action: "probe", ...category, backend: "external-test" })).result.health.model.selected).toBe("default-model");
  expect((await run({ action: "set", ...target, field: "acpBinding", value: roleBinding, confirm: true })).result.changed).toBe(true);
  expect((await run({ action: "set", ...category, field: "acpBinding", value: categoryBinding, confirm: true })).result.changed).toBe(true);
  const routes = (await run({ action: "list", kind: "native" })).result.routes;
  expect(routes.find((r) => r.section === "agents" && r.name === category.name).acpBinding).toEqual(roleBinding);
  expect(routes.find((r) => r.section === "categories" && r.name === category.name).acpBinding).toEqual(categoryBinding);
  expect((await run({ action: "show", ...category })).result.acpBinding).toEqual(categoryBinding);
  const probe = (await run({ action: "probe", ...category })).result;
  expect(probe.acpBinding).toEqual(categoryBinding);
  expect(probe.health.model.selected).toBe("model-one");
  expect((await run({ action: "set", ...category, field: "acpBinding", value: null, confirm: true })).result.changed).toBe(true);
  const data = JSON.parse(await readFile(manifest, "utf8"));
  expect(data.roleBindings["delivery-worker"]).toEqual(roleBinding);
  expect(data.categoryBindings).toEqual({});
  expect(data.managedModels["external-test"]).toBe("backend-override");
}));

test("an older runtime leaves ordinary category show and edit available but blocks ACP", () => fixture(async ({ run }) => {
  const category = { kind: "native", section: "categories", name: "built-in" };
  expect((await run({ action: "show", ...category })).result.name).toBe("built-in");
  expect((await run({ action: "set", ...category, field: "description", value: "local description", confirm: true }))
    .result.changed).toBe(true);
  expect((await run({ action: "show", ...category })).result.description).toBe("local description");
  expect((await run({ action: "probe", ...category, backend: "external-test" })).error.code).toBe("runtime_incompatible");
  expect((await run({ action: "set", ...category, field: "acpBinding", value: null, confirm: true }))
    .error.code).toBe("runtime_incompatible");
}, { oldRuntime: true }));

test("category restrictions and missing or disabled routes remain unavailable", () => fixture(async ({ run }) => {
  for (const name of ["restricted", "disabled-category", "absent"]) {
    const result = await run({ action: "set", kind: "native", section: "categories", name,
      field: "acpBinding", value: { backend: "external-test", model: null }, confirm: true });
    expect(result.error.code).toBe(name === "absent" ? "unknown_route" : "incompatible_route");
  }
}, { category: { permission: { bash: "deny" } } }));

test("an explicitly selected category never resolves to a same-name external role", () => fixture(async ({ run }) => {
  const category = { section: "categories", name: "external-test" };
  const result = await run({ action: "set", ...category, field: "acpBinding",
    value: { backend: "external-test", model: null }, confirm: true });
  expect(result.result).toMatchObject({ kind: "native", section: "categories", name: "external-test", changed: true });
  expect((await run({ action: "show", ...category })).result.acpBinding).toEqual({ backend: "external-test", model: null });
}));

test("clearing an unbound category does not treat inherited properties as saved bindings", () => fixture(async ({ run, manifest }) => {
  const category = { section: "categories", name: "constructor" };
  const before = await readFile(manifest, "utf8");
  const response = await run({ action: "set", field: "acpBinding", value: null, confirm: true, ...category });
  expect(response.result).toMatchObject({ changed: false, acpBinding: null });
  expect(await readFile(manifest, "utf8")).toBe(before);
}));
test("a process-only task default is incompatible with ACP assignment", () => fixture(async ({ run }) => {
  const response = await run({ action: "set", ...target, field: "acpBinding",
    value: { backend: "external-test", model: null }, confirm: true });
  expect(response.error.code).toBe("incompatible_route");
}, { task: { default_execution_mode: "process" } }));

test("ACP probing remains available when the native model registry is unavailable", () => fixture(async ({ run }) => {
  const response = await run({ action: "probe", ...target, backend: "external-test" });
  expect(response.result.health.model.selected).toBe("default-model");
}, { status: "unavailable" }));

test("create saves a model-free native role and category without changing the ACP manifest", () => fixture(async ({ run, manifest, config }) => {
  const before = await readFile(manifest, "utf8");
  for (const section of ["agents", "categories"]) {
    const response = await run({ action: "create", section, name: "Custom Review Fixture", description: "New route",
      instructions: "Do the work", confirm: true });
    expect(response.result).toMatchObject({ kind: "native", section, name: "Custom Review Fixture", changed: true, scope: "user_config" });
  }
  const saved = JSON.parse(await readFile(config, "utf8"))["[native]"];
  expect(saved.agents["Custom Review Fixture"]).toEqual({ description: "New route", prompt: "Do the work" });
  expect(saved.categories["Custom Review Fixture"]).toEqual({ description: "New route", prompt_append: "Do the work" });
  expect(await readFile(manifest, "utf8")).toBe(before);
}));

test("creation accepts printable names without an artificial length limit", () => fixture(async ({ run, config }) => {
  for (const name of ["审阅 / A", "__proto__", "long".repeat(40)]) {
    expect((await run({ action: "create", section: "agents", name, confirm: true })).result.name).toBe(name);
  }
  const agents = JSON.parse(await readFile(config, "utf8"))["[native]"].agents;
  expect(Object.keys(agents).sort()).toEqual(["__proto__", "long".repeat(40), "审阅 / A"].sort());
}));

test("creation rejects untrimmed, empty and unsafe control names", () => fixture(async ({ run, config }) => {
  const before = await readFile(config, "utf8");
  for (const name of [" ", " leading", "trailing ", "bad\nname", "bad\u202ename", "bad\u2066name"]) {
    expect((await run({ action: "create", section: "agents", name, confirm: true })).error.code).toBe("invalid_arguments");
  }
  expect(await readFile(config, "utf8")).toBe(before);
}));

test("create rejects existing native, mapped external, and other-profile names", () => fixture(async ({ run, config }) => {
  await writeFile(config, JSON.stringify({ profiles: { alternate: { "[senpi]": {
    agents: { hidden: {} }, categories: { hidden: {} },
  } } } }));
  for (const [section, name] of [["agents", "delivery-worker"], ["agents", "disabled-worker"],
    ["agents", "external-test"], ["agents", "hidden"], ["categories", "built-in"], ["categories", "hidden"]]) {
    const response = await run({ action: "create", section, name, confirm: true });
    expect(response.error.code).toBe("route_exists");
  }
}));

test("create rejects native legacy aliases that resolve to existing routes", () => fixture(async ({ run }) => {
  for (const [section, name] of [["agents", "omo-senpi-code-reviewer"], ["categories", "deep"]]) {
    const result = await run({ action: "create", section, name, confirm: true });
    expect(result.error.code).toBe("route_exists");
  }
}));

test("create validates confirmation and native model availability", () => fixture(async ({ run, config }) => {
  expect((await run({ action: "create", section: "agents", name: "new-route" })).error.code).toBe("confirmation_required");
  expect((await run({ action: "create", section: "agents", name: "new-route", model: "missing/model", confirm: true }))
    .error.code).toBe("model_unavailable");
  expect((await run({ action: "create", section: "agents", name: "new-route", model: "native/model", confirm: true }))
    .result.changed).toBe(true);
  expect(JSON.parse(await readFile(config, "utf8"))["[native]"].agents["new-route"]).toEqual({ model: "native/model" });
}));

test("TUI creation saves without a post-save ACP dialog or probing", () => fixture(async ({ runTui, config, manifest }) => {
  const before = await readFile(manifest, "utf8");
  const result = await runTui();
  expect(result.step).toBe(3);
  expect(result.confirms).toBe(1);
  expect(result.notifications.some((item) => item.type === "error")).toBe(false);
  expect(JSON.parse(await readFile(config, "utf8"))["[native]"].agents["Custom Review Fixture"]).toEqual({});
  expect(await readFile(manifest, "utf8")).toBe(before);
}));

test("create and edit model pickers expose the same available native models", () => fixture(async ({ runTui }) => {
  const expected = [["a/one", "z/two"]];
  expect((await runTui("create-model")).picked).toEqual(expected);
  expect((await runTui("edit-model")).picked).toEqual(expected);
}));

test("TUI discovers ACP Thinking after selecting an explicit model, then saves both together", () =>
  fixture(async ({ runTui, manifest, config }) => {
    const before = await readFile(config, "utf8");
    const result = await runTui("acp-select");
    const menu = result.menus.find(({ title }) => title.startsWith("ACP Thinking"));
    expect(menu.items.map(({ value }) => value)).toEqual([null, "low", "medium"]);
    expect(menu.items[0].label).toContain("适配器默认");
    expect(menu.items[1].label).toContain("适配器报告");
    expect(menu.details).toContain("已保存：无（该模型）");
    expect(result.confirmations[0].message).toContain("ACP Thinking：medium");
    expect(JSON.parse(await readFile(manifest, "utf8")).roleBindings["delivery-worker"])
      .toEqual({ backend: "external-test", model: "model-one", reasoning: "medium" });
    expect(await readFile(config, "utf8")).toBe(before);
  }));

test("TUI edits and clears ACP Thinking on an existing category without changing its model", () =>
  fixture(async ({ run, runTui, manifest }) => {
    const model = { backend: "external-test", model: "model-one" };
    await run({ action: "set", ...target, section: "categories", field: "acpBinding",
      value: { ...model, reasoning: "low" }, confirm: true });
    const dialog = await runTui("acp-thinking");
    const menu = dialog.menus.find(({ title }) => title.startsWith("ACP Thinking"));
    expect(menu.selected).toBe("low");
    expect(menu.details).toContain("已保存：low");
    expect(dialog.confirms).toBe(1);
    const getBinding = async () => JSON.parse(await readFile(manifest, "utf8")).categoryBindings["delivery-worker"];
    expect(await getBinding()).toEqual({ ...model, reasoning: "medium" });
    const before = await readFile(manifest, "utf8");
    const cancel = await runTui("acp-cancel-thinking");
    expect(cancel.confirms).toBe(0);
    expect(await readFile(manifest, "utf8")).toBe(before);
    expect((await runTui("acp-clear-thinking")).confirmations[0].message).toContain("ACP Thinking：适配器默认");
    expect(await getBinding()).toEqual(model);
  }));

test("TUI explains unsupported ACP Thinking and still allows model-only bindings", () =>
  fixture(async ({ run, runTui, manifest }) => {
    const binding = { backend: "external-test", model: "model-one" };
    const result = await runTui("acp-select");
    expect(result.menus.some(({ title }) => title.startsWith("ACP Thinking"))).toBe(false);
    expect(result.notifications).toContainEqual({ type: "info", message: "此 ACP 适配器未启用 Thinking 覆盖。" });
    expect(JSON.parse(await readFile(manifest, "utf8")).roleBindings["delivery-worker"]).toEqual(binding);
    await run({ action: "set", ...target, section: "categories", field: "acpBinding", value: binding, confirm: true });
    const before = await readFile(manifest, "utf8");
    const existing = await runTui("acp-unsupported-thinking");
    expect(existing.confirms).toBe(0);
    expect(existing.notifications).toContainEqual({ type: "info", message: "此 ACP 适配器未启用 Thinking 覆盖。" });
    expect(await readFile(manifest, "utf8")).toBe(before);
  }, { supportsReasoning: false }));

test("TUI choosing the adapter's default model skips Thinking and explains the explicit-model requirement", () =>
  fixture(async ({ runTui, manifest }) => {
    const result = await runTui("acp-default-model");
    expect(result.menus.some(({ title }) => title.startsWith("ACP Thinking"))).toBe(false);
    expect(result.notifications.some(({ message }) => message.includes("指定 ACP 模型后才能设置 Thinking"))).toBe(true);
    expect(JSON.parse(await readFile(manifest, "utf8")).categoryBindings["delivery-worker"])
      .toEqual({ backend: "external-test", model: null });
  }));

const savedModel = { backend: "external-test", model: "model-one" };
async function seedStaleThinking(manifest) {
  const contents = JSON.parse(await readFile(manifest, "utf8"));
  contents.categoryBindings = { [target.name]: { ...savedModel, reasoning: "retired" } };
  await writeFile(manifest, JSON.stringify(contents));
}

test("TUI distinguishes the adapter default from the explicit vendor ID default", () =>
  fixture(async ({ runTui, manifest }) => {
    await seedStaleThinking(manifest);
    const result = await runTui("acp-vendor-default");
    const menu = result.menus.find(({ title }) => title.startsWith("ACP Thinking"));
    expect(menu.details).toContain("已保存：retired（此模型不再提供）");
    expect(menu.items.find(({ value }) => value === null).label).toContain("不保存 Thinking 覆盖");
    expect(menu.items.find(({ value }) => value === "default").label).toContain("显式档位：default");
    expect(result.confirmations[0].message).toContain("ACP Thinking：default（显式覆盖）");
    expect(JSON.parse(await readFile(manifest, "utf8")).categoryBindings[target.name])
      .toEqual({ ...savedModel, reasoning: "default" });
  }, { vendorDefault: true }));

test("an advertised but unconfirmed ACP Thinking selection does not save a fallback", () =>
  fixture(async ({ runTui, manifest }) => {
    await seedStaleThinking(manifest);
    const before = await readFile(manifest, "utf8");
    const result = await runTui("acp-vendor-default");
    expect(result.confirmations[0].message).toContain("ACP Thinking：default（显式覆盖）");
    expect(result.notifications.some(({ type, message }) => type === "error" && message.includes("could not confirm"))).toBe(true);
    expect(await readFile(manifest, "utf8")).toBe(before);
  }, { vendorDefault: true, rejectReasoning: "default" }));

test("TUI can clear stale ACP Thinking from the binding menu immediately after discovery fails", () =>
  fixture(async ({ runTui, manifest }) => {
    await seedStaleThinking(manifest);
    const result = await runTui("acp-clear-after-failed-probe");
    expect(result.notifications.some(({ message }) => message.includes("后端未就绪"))).toBe(true);
    expect(result.menus.filter(({ title }) => title.startsWith("ACP 绑定"))).toHaveLength(2);
    expect(result.confirms).toBe(1);
    expect(JSON.parse(await readFile(manifest, "utf8")).categoryBindings[target.name]).toEqual(savedModel);
  }, { acpUnavailable: true }));

test("RPC clears stale ACP Thinking without verifying an unavailable route, but does not bypass other checks", () =>
  fixture(async ({ run, manifest }) => {
    const section = "categories";
    const name = "restricted";
    const contents = JSON.parse(await readFile(manifest, "utf8"));
    contents.categoryBindings = { [name]: { ...savedModel, reasoning: "retired" } };
    await writeFile(manifest, JSON.stringify(contents));
    const set = (value) => run({ action: "set", kind: "native", section, name, field: "acpBinding", value, confirm: true });
    expect((await run({ action: "probe", kind: "native", section, name })).error.code).toBe("incompatible_route");
    expect((await set({ ...savedModel, model: "default-model", reasoning: null })).error.code).toBe("incompatible_route");
    expect((await set({ ...savedModel, reasoning: null })).result.acpBinding).toEqual(savedModel);
  }, { category: { permission: { bash: "deny" } }, acpUnavailable: true }));

test("subagent-model RPC exposes disabled backend state, rejects new disabled bindings, and clears existing references", () =>
  fixture(async ({ run, manifest }) => {
    const contents = JSON.parse(await readFile(manifest, "utf8"));
    contents.roleBindings = { "delivery-worker": { backend: "external-disabled", model: "model-one", reasoning: "low" } };
    contents.categoryBindings = { "built-in": { backend: "external-disabled", model: null } };
    await writeFile(manifest, JSON.stringify(contents));

    const list = (await run({ action: "list" })).result.routes;
    expect(list.find((r) => r.kind === "external" && r.name === "external-disabled")).toMatchObject({ enabled: false });
    expect(list.find((r) => r.kind === "external" && r.name === "external-test")).toMatchObject({ enabled: true });
    expect(list.find((r) => r.section === "agents" && r.name === "delivery-worker")).toMatchObject({
      acpBinding: { backend: "external-disabled", model: "model-one", reasoning: "low" },
      acpBackendEnabled: false,
    });
    expect(await run({ action: "show", kind: "external", name: "external-disabled" })).toMatchObject({
      result: { kind: "external", name: "external-disabled", enabled: false },
    });
    expect(await run({ action: "show", kind: "native", section: "categories", name: "built-in" })).toMatchObject({
      result: { acpBackendEnabled: false },
    });

    const beforeReject = await readFile(manifest, "utf8");
    await run({ action: "create", section: "agents", name: "technical-lead", confirm: true });
    const rejected = await run({
      action: "set", kind: "native", section: "agents", name: "technical-lead",
      field: "acpBinding", value: { backend: "external-disabled", model: null }, confirm: true,
    });
    expect(rejected.error.code).toBe("external_backend_disabled");
    expect(await readFile(manifest, "utf8")).toBe(beforeReject);

    const clearedThinking = await run({
      action: "set", ...target, field: "acpBinding",
      value: { backend: "external-disabled", model: "model-one", reasoning: null }, confirm: true,
    });
    expect(clearedThinking.result.acpBinding).toEqual({ backend: "external-disabled", model: "model-one" });

    const clearedBinding = await run({ action: "set", ...target, field: "acpBinding", value: null, confirm: true });
    expect(clearedBinding.result).toMatchObject({ changed: true, acpBinding: null });
    expect(JSON.parse(await readFile(manifest, "utf8")).roleBindings).toEqual({});
  }, { extraRoles: { "external-disabled": true }, disabledBackends: { "external-disabled": true } }));

test("subagent-model TUI shows disabled state and excludes disabled backends from new binding choices", () =>
  fixture(async ({ runTui }) => {
    const viewExternal = await runTui("external-disabled-view");
    const routeList = viewExternal.menus[0];
    expect(routeList.items.find((i) => i.value?.kind === "external" && i.value?.name === "external-disabled").label).toContain("已禁用");
    expect(routeList.items.find((i) => i.value?.kind === "external" && i.value?.name === "external-test").label).toContain("已启用");
    const externalMenu = viewExternal.menus[1];
    expect(externalMenu.details.join("\n")).toContain("已禁用");

    const exclude = await runTui("acp-disabled-exclude");
    const backendPicker = exclude.menus.find((m) => m.title.startsWith("选择 ACP 后端"));
    expect(backendPicker.items.map((i) => i.value)).toEqual(["external-test"]);
  }, { extraRoles: { "external-disabled": true }, disabledBackends: { "external-disabled": true } }));

test("subagent-model TUI preserves inspect and clear when all ACP backends are disabled", () =>
  fixture(async ({ runTui, manifest }) => {
    const contents = JSON.parse(await readFile(manifest, "utf8"));
    contents.roleBindings = { "delivery-worker": { backend: "external-test", model: "model-one", reasoning: "low" } };
    await writeFile(manifest, JSON.stringify(contents));

    const result = await runTui("acp-disabled-clear");
    expect(result.routeActions[0]).toEqual({ name: "delivery-worker", hasAcpBackends: false, hasBinding: true });
    const routeList = result.menus[0];
    expect(routeList.items.find((i) => i.value?.section === "agents" && i.value?.name === "delivery-worker").label)
      .toContain("(已禁用)");
    const bindingMenu = result.menus.find((m) => m.title.startsWith("ACP 绑定"));
    expect(bindingMenu.items.map((i) => i.value)).toEqual(["clearThinking", "clear"]);
    expect(bindingMenu.details.join("\n")).toContain("已禁用");
    expect(result.confirms).toBe(1);
    expect(JSON.parse(await readFile(manifest, "utf8")).roleBindings).toEqual({});
  }, { disabledBackends: { "external-test": true } }));
