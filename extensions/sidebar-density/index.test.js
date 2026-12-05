import { expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";

const nativeTui = process.env.BACKGROUND_TEST_PI_TUI;
const tuiExports = nativeTui ? await import(nativeTui) : {
  Container: class {}, Text: class {}, Input: class {}, Key: {},
  matchesKey: () => false, visibleWidth: Bun.stringWidth,
  truncateToWidth: (text, width) => Bun.sliceAnsi(text, 0, width),
  wrapTextWithAnsi: (text, width) => Bun.wrapAnsi(text, width, { hard: true }).split("\n"),
};
mock.module("@earendil-works/pi-tui", () => tuiExports);
const { default: sidebarDensity } = await import("./index.js");

const layout = Symbol.for("@earendil-works/pi-tui/layout-node");
const viewport = Symbol.for("@earendil-works/pi-tui/viewport");

function fixture() {
  const events = new EventEmitter();
  const panel = { render: () => ["native sidebar"] };
  const nativeTodo = {
    completionKeys: new Set(), model: { rows: [] },
    updateDisplay() {}, render: () => ["native TODO"],
  };
  const node = { type: "hstack", entries: [
    { minSize: 1, component: nativeTodo },
    { grow: 0, shrink: 0, visible: () => true, component: panel },
  ] };
  const root = { [layout]: () => node };
  const renders = mock(() => {});
  const tui = { [viewport]: true, layoutRoot: root, terminal: { columns: 100, rows: 30 }, requestRender: renders };
  const theme = { fg: (_color, text) => text };
  const reads = [];
  let anchor;
  let leaf = "a";
  const sessionManager = {
    getLeafId: () => leaf,
    getBranch(id, { signal } = {}) {
      const pending = Promise.withResolvers();
      // Like OmO, reject legacy property reads directly on the promise.
      Object.defineProperty(pending.promise, "findLast", { get() {
        throw Object.assign(new Error("getBranch() returns a Promise: await it"), { name: "SessionReadNotAwaitedError" });
      } });
      reads.push({ id, signal, ...pending });
      return pending.promise;
    },
  };
  sidebarDensity({
    on: events.on.bind(events), registerCommand() {}, events: { on: () => () => {} },
  });
  events.emit("session_start", {}, {
    hasUI: true, mode: "tui", sessionManager,
    ui: { setWidget(_key, content) { anchor = content(tui, theme); } },
  });
  anchor.render();
  return {
    layout: () => root[layout](), node, renders, reads,
    move: (id) => { leaf = id; }, panel: () => panel.render(40), todo: () => nativeTodo.render(40),
    shutdown: () => events.emit("session_shutdown"),
  };
}

const phases = (content) => [{ name: "Phase", tasks: [{ content, status: "pending" }] }];
const customTodo = (title) => ({ type: "custom", customType: "senpi.todo-state", data: { phases: phases(title) } });
const toolTodo = (title) => ({ type: "message", message: { role: "toolResult", toolName: "todo", details: { phases: phases(title) } } });

test("layout stays synchronous while reading and refreshing the TODO panel", async () => {
  const f = fixture();
  await setImmediate();
  expect(f.layout()).toBe(f.node);
  expect(f.layout()).toBe(f.node);
  expect(f.reads).toHaveLength(1);
  expect(f.reads[0].id).toBe("a");
  expect(f.todo()).toEqual(["native TODO"]);
  const renderCount = f.renders.mock.calls.length;
  f.reads[0].resolve([customTodo("old TODO"), toolTodo("new TODO")]);
  await setImmediate();
  expect(f.renders.mock.calls.length).toBeGreaterThan(renderCount);
  expect(f.panel()).toContain("○ new TODO");
  expect(f.panel()).not.toContain("○ old TODO");
  expect(f.todo()).toEqual([]);
  f.shutdown();
});

test("older branch reads cannot overwrite the current TODOs", async () => {
  const f = fixture();
  await setImmediate();
  f.layout();
  f.move("b");
  f.layout();
  expect(f.reads.map(({ id }) => id)).toEqual(["a", "b"]);
  expect(f.reads[0].signal.aborted).toBe(true);
  f.reads[1].resolve([customTodo("branch B")]);
  await setImmediate();
  f.reads[0].resolve([customTodo("branch A")]);
  await setImmediate();
  expect(f.panel()).toContain("○ branch B");
  expect(f.panel()).not.toContain("○ branch A");
  f.move(null);
  f.layout();
  expect(f.reads).toHaveLength(2);
  expect(f.panel()).not.toContain("○ branch B");
  expect(f.todo()).toEqual(["native TODO"]);
  f.shutdown();
});

test("failed reads fall back to native TODOs and shutdown cancels an in-flight read", async () => {
  const f = fixture();
  await setImmediate();
  f.layout();
  f.reads[0].resolve([customTodo("branch A")]);
  await setImmediate();
  f.move("b");
  f.layout();
  f.reads[1].reject(new Error("transcript unavailable"));
  await setImmediate();
  expect(f.panel()).not.toContain("○ branch A");
  expect(f.todo()).toEqual(["native TODO"]);
  f.move("c");
  f.layout();
  f.shutdown();
  expect(f.reads[2].signal.aborted).toBe(true);
  const renderCount = f.renders.mock.calls.length;
  f.reads[2].reject(Object.assign(new Error("closed"), { name: "SessionDisposedError" }));
  await setImmediate();
  expect(f.renders.mock.calls).toHaveLength(renderCount);
  expect(f.layout()).toBe(f.node);
  expect(f.panel()).toEqual(["native sidebar"]);
});
