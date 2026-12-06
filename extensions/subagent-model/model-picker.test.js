import { expect, mock, test } from "bun:test";

mock.module("@earendil-works/pi-tui", () => ({
  Input: class {},
  Key: { escape: "\x1b", enter: "\r", pageUp: "pageUp", pageDown: "pageDown", up: "up", down: "down", ctrl: (key) => `ctrl-${key}` },
  matchesKey: (data, key) => data === key,
  truncateToWidth: (text) => text,
  visibleWidth: (text) => text.length,
  wrapTextWithAnsi: (text) => [text],
}));
const { pickRouteAction } = await import("./model-picker.js");

test("native role action menu exposes the assigned backend under the original role", async () => {
  let rendered;
  const ui = {
    custom(create) {
      let result;
      const tui = { terminal: { rows: 30 }, requestRender() {} };
      const theme = { fg: (_color, text) => text };
      const view = create(tui, theme, {}, (value) => { result = value; });
      rendered = view.render(100).join("\n");
      view.handleInput("4");
      return result;
    },
  };
  const action = await pickRouteAction(ui, {
    section: "agents", name: "delivery-worker", primary: "native/model",
    acpBinding: { backend: "external-test", model: "model-one" },
  }, {}, false, true);
  expect(action).toBe("acpBinding");
  expect(rendered).toContain("delivery-worker");
  expect(rendered).toContain("external-test");
  expect(rendered).toContain("model-one");
});

test("bound role detail shows ACP first with native settings marked for after clearing", async () => {
  let rendered;
  const ui = { custom(create) {
    const tui = { terminal: { rows: 30 }, requestRender() {} };
    const view = create(tui, { fg: (_color, text) => text }, {}, () => {});
    rendered = view.render(100).join("\n");
  } };
  await pickRouteAction(ui, {
    section: "agents", name: "delivery-worker", primary: "native/model",
    acpBinding: { backend: "external-test", model: "model-one", reasoning: "medium" },
  }, { reasoning: "high" }, false, true);
  expect(rendered.indexOf("ACP \u6a21\u578b")).toBeLessThan(rendered.indexOf("\u539f\u751f\u6a21\u578b"));
  expect(rendered).toContain("external-test · model-one");
  expect(rendered).toContain("\u539f\u751f\u6a21\u578b\uff08\u6e05\u9664\u7ed1\u5b9a\u540e\u7528\uff09");
  expect(rendered).toContain("ACP Thinking（已保存）：medium");
  expect(rendered).toContain("原生 Thinking（清除绑定后用）：high");
  expect(rendered).toContain("1. \u6539\u6a21\u578b");
  expect(rendered).toContain("2. 只改原生 Thinking（清除 ACP 绑定后用）");
  expect(rendered).toContain("4. 管理 ACP 绑定 / ACP Thinking");
});

test("bound role detail with null model uses adapter default", async () => {
  let rendered;
  const ui = { custom(create) {
    const tui = { terminal: { rows: 30 }, requestRender() {} };
    const view = create(tui, { fg: (_color, text) => text }, {}, () => {});
    rendered = view.render(100).join("\n");
  } };
  await pickRouteAction(ui, {
    section: "agents", name: "delivery-worker", primary: "native/model",
    acpBinding: { backend: "external-test", model: null },
  }, {}, false, true);
  expect(rendered).toContain("\u9002\u914d\u5668\u9ed8\u8ba4");
});

test("native action menu hides ACP when no backends or binding exist", async () => {
  let rendered;
  const ui = { custom(create) {
    let result;
    const view = create({ terminal: { rows: 30 }, requestRender() {} },
      { fg: (_color, text) => text }, {}, (value) => { result = value; });
    rendered = view.render(100).join("\n");
    view.handleInput("3");
    return result;
  } };
  expect(await pickRouteAction(ui, { section: "agents", name: "worker", primary: "native/model" }, {}, false, false)).toBe("description");
  expect(rendered).not.toContain("4. ");
});

test("category and technical-lead menus can reach ACP without enabling native pins", async () => {
  for (const route of [
    { section: "categories", name: "worker", primary: "native/model",
      acpBinding: { backend: "external-test", model: "model-one" } },
    { section: "agents", name: "technical-lead", primary: "native/model" },
  ]) {
    let rendered;
    const ui = { custom(create) {
      let result;
      const view = create({ terminal: { rows: 30 }, requestRender() {} },
        { fg: (_color, text) => text }, {}, (value) => { result = value; });
      rendered = view.render(100).join("\n");
      view.handleInput("4");
      return result;
    } };
    expect(await pickRouteAction(ui, route, {}, route.name === "technical-lead", true)).toBe("acpBinding");
    if (route.section === "categories") expect(rendered).toContain("external-test · model-one");
    else expect(rendered).toContain("（跟随父会话）");
  }
});
