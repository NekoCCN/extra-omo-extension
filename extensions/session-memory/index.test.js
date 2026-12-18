import { expect, onTestFinished, test } from "bun:test";
import register from "./index.js";
import { commandPrefix } from "../shared/command.js";

const key = Symbol.for("extra-omo-extension.session-memory.v1");
function fixture(secondId = "b") {
  const previous = globalThis[key];
  const controls = globalThis[key] = new WeakMap();
  onTestFinished(() => {
    if (previous) globalThis[key] = previous;
    else delete globalThis[key];
  });
  function bind(sessionId, file) {
    const manager = { getSessionId: () => sessionId, getSessionFile: () => file };
    let paused = false;
    controls.set(manager, async action => {
      if (action !== "status") paused = action === "off";
      return { sessionId, paused };
    });
    return manager;
  }
  return { controls, a: bind("a", "/A.jsonl"), b: bind(secondId, "/B.jsonl") };
}

function host(sessionManager) {
  const hooks = {}, commands = {}, requests = {}, notices = [];
  register({
    on(name, handler) { hooks[name] = handler; },
    registerCommand(name, spec) { commands[name] = spec; },
    rpc: { handle(name, handler) { requests[name] = handler; } },
  });
  const ctx = { sessionManager, ui: { notify: message => notices.push(message) } };
  hooks.session_start({}, ctx);
  return {
    rpc: requests["session-memory"],
    shutdown: () => hooks.session_shutdown({}, ctx),
    async run(args) {
      await commands["session-memory"].handler(args, ctx);
      const text = notices.pop();
      return text.startsWith(commandPrefix) ? JSON.parse(text.slice(commandPrefix.length)) : text;
    },
  };
}

test("text, machine receipts and direct RPC share only the issuing session", async () => {
  const managers = fixture();
  const a = host(managers.a), b = host(managers.b);
  expect(await a.run("off")).toContain("off");
  expect(await a.run('--json {"action":"status"}')).toEqual({
    version: 1, command: "session-memory", ok: true, result: { sessionId: "a", paused: true },
  });
  expect(await b.rpc({})).toEqual({ sessionId: "b", paused: false });
  const denied = { admit() { throw Error("retired"); } };
  await expect(a.rpc({ action: "on" }, denied)).rejects.toThrow("retired");
  expect((await a.rpc({ action: "status" }, denied)).paused).toBe(true);
  expect((await a.rpc({ action: "on" }, { admit: run => run() })).paused).toBe(false);
  expect(await a.run("status")).toContain("on");
});

test("commands and RPC isolate different journal files with the same session ID", async () => {
  const managers = fixture("a");
  const a = host(managers.a), b = host(managers.b);
  expect(await a.run("off")).toContain("off");
  expect((await a.rpc({})).paused).toBe(true);
  expect((await b.rpc({})).paused).toBe(false);
  await a.rpc({ action: "on" });
  await b.rpc({ action: "off" });
  expect((await a.run("--json {}")).result.paused).toBe(false);
  expect((await b.run("--json {}")).result.paused).toBe(true);
  await expect(host({ ...managers.b }).rpc({ action: "on" })).rejects.toMatchObject({ code: "unavailable" });
  expect((await b.rpc({})).paused).toBe(true);
});

test("invalid targets, missing adapters and shutdown cannot mutate another session", async () => {
  const managers = fixture(), a = host(managers.a);
  for (const input of [{ action: "off", sessionId: "b" }, { action: null }, { action: "toggle" }, []]) {
    await expect(a.rpc(input)).rejects.toMatchObject({ code: "invalid_arguments" });
    expect((await a.run(`--json ${JSON.stringify(input)}`)).error.code).toBe("invalid_arguments");
  }
  managers.controls.delete(managers.a);
  expect((await a.run('--json {"action":"off"}')).error.code).toBe("unavailable");
  const b = host(managers.b);
  expect((await b.rpc({})).paused).toBe(false);
  b.shutdown();
  await expect(b.rpc({ action: "off" })).rejects.toMatchObject({ code: "unavailable" });
});
