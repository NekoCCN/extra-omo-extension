import { afterAll, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { patchMemory } from "./adapter.js";

const source = process.env.OMO_SESSION_MEMORY_TEST_SOURCE ?? process.env.OMO_EXTERNAL_SUBAGENTS_TEST_SOURCE;
const version = source ? JSON.parse(await readFile(join(source, "package.json"), "utf8")).version : undefined;
const is164 = version === "5.1.164";
const native = source ? test : test.skip;
const key = Symbol.for("extra-omo-extension.session-memory.v1");
let dir, probe;
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

test("a foreign bundle cannot be staged as a memory adapter", () => {
  expect(() => patchMemory("function Fce(e={}){}")).toThrow(/memory/i);
});

async function load() {
  dir = await mkdtemp(join(tmpdir(), "extra-session-memory-"));
  await cp(join(source, "plugin"), join(dir, "plugin"), { recursive: true });
  const parent = dirname(await realpath(source));
  const modules = basename(parent) === "node_modules" ? parent : join(source, "node_modules");
  await symlink(await realpath(modules), join(dir, "node_modules"), "dir");
  const file = join(dir, "plugin/extensions/omo.js");
  const original = await readFile(file, "utf8");
  const patched = patchMemory(original);
  const exports = is164
    ? "Qfe as Fce, k5 as L3, rne as G7, m4 as T2, uR as Bj, jQ as Pending, xH as FactsQueue, D4 as X2, T7 as prepare, zoe as Ore"
    : "Fce, L3, G7, T2, Bj, iV as Pending, QW as FactsQueue, X2, U9, Ore";
  await writeFile(file, `${patched}\nexport { ${exports} };
    export { SessionManager } from "@code-yeongyu/senpi";`);
  return { original, patched, ...await import(pathToFileURL(file).href) };
}

native("only the audited native source is accepted, once", async () => {
  const { original, patched } = await (probe ??= load());
  expect(() => patchMemory(patched)).toThrow(/memory/i);
  expect(() => patchMemory(original.replace(is164 ? "function Qfe(" : "function Fce(", "function Other("))).toThrow(/memory/i);
  expect(() => patchMemory(original + original)).toThrow(/memory/i);
  expect(() => patchMemory(original, is164 ? "5.1.108" : "5.1.164")).toThrow(/memory/i);
});

async function session(id, entries = [], file) {
  const { Fce, L3, T2, SessionManager, Bj } = await (probe ??= load());
  const handlers = new Map(), commands = new Map(), tools = new Map(), rpc = new Map();
  const manager = SessionManager.inMemory(dir, { id }, entries);
  if (file) manager.getSessionFile = () => file;
  const ctx = { sessionManager: manager, cwd: dir, hasUI: false };
  const pi = {
    cwd: dir,
    on(name, callback, options) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push({ callback, options });
    },
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand(name, command) { commands.set(name, command); },
    rpc: { handle(name, handler) { rpc.set(name, handler); } },
    registerEntryRenderer() {}, registerReadClassifier() {},
    appendEntry: manager.appendCustomEntry.bind(manager),
  };
  const memory = { ...L3(), enabled: true, agent: `test-${id}` };
  const env = { OMO_MEMORY_HOME: join(dir, "memory") };
  const { paths } = Bj(memory.agent, dir, env);
  await mkdir(paths.repo, { recursive: true });
  memory.facts.enabled = false;
  memory.recall.enabled = true;
  memory.reflection.enabled = true;
  memory.dream.enabled = false;
  const evaluations = [], runtime = {};
  const component = Fce({
    env,
    createRuntime: (_, options) => Object.assign(runtime, {
      options,
      store: { evaluate: async (session, trigger) => { evaluations.push([session, trigger.kind]); return null; } },
      reconcile: async () => {}, settled: async () => {},
    }),
    loadConfig: () => ({ config: { memory } }),
    syncRunner: { status: async () => ({ kind: "never_synced" }) }, deviceAccount: {}, sweepTransientRuns: async () => {},
  });
  component.register(pi, { config: { getFlag: () => false }, logger: console });
  async function emit(type, event = {}) {
    const results = [];
    for (const { callback } of handlers.get(type)) results.push(await callback({ type, ...event }, ctx));
    return results.filter(value => value !== undefined);
  }
  await emit("session_start");
  return {
    manager, paths, emit, commands, rpc, ctx, memory, evaluations, runtime,
    binding: async () => (await manager.getEntries()).filter(e => e.customType === T2),
    control: globalThis[key]?.get(manager),
    prompt: () => emit("before_agent_start", { preview: true, systemPrompt: "base", prompt: "hello" }),
    tool: () => tools.get("memory").execute("call", {}, undefined, undefined, ctx),
    shutdown: () => emit("session_shutdown", { reason: "quit" }).finally(() => manager.dispose()),
  };
}

native("reflection and dream cannot acquire a raw journal even before the first pause", async () => {
  const id = "fork", file = "/parent.jsonl";
  const snapshot = { parentContextTokens: 5000, parentSessionFile: file };
  const model = { provider: "p", id: "m", contextWindow: 128000, cost: { input: 1, cacheRead: 0.1 } };
  let run = 0;
  function route({ X2, U9, prepare }, options, { trigger, snapshot }) {
    // 164 removed the fork selector. Exercise the real process spec without spawning.
    if (is164) return X2({ conversationIds: [id], snapshot }, async () => {
      const repo = join(dir, "worktree");
      await mkdir(repo, { recursive: true });
      const spec = await prepare({
        run: { runId: `test-${++run}`, request: { trigger, conversationIds: [id], snapshots: [] } },
        worktree: { dir: repo, commonConfigPath: join(repo, ".git/config") },
        reflectionSessionsDir: join(dir, "runs"), model: "p/m", env: {}, senpiCommand: "omo",
        skillsUsageSource: join(dir, "skills"), memoryUsageSource: join(dir, "usage"),
        dreamStateSource: join(dir, "state"), systemTokenBudget: 30000, systemTokenTarget: 20000,
      });
      expect(spec.kind).toBe(trigger === "dream" ? "dream" : "reflection");
      expect(spec.args).toContain("--session-dir");
      expect(spec.args).not.toContain("--fork");
      expect(JSON.stringify(spec)).not.toContain(file);
      expect(await readFile(spec.paths.transcript, "utf8")).not.toMatch(/parent\.jsonl|PRIVATE/);
      return [spec.args.includes("--fork") ? "fork" : "quick", options.resolveParentContextTokens, options.resolveParentSessionFile];
    });
    return X2({ conversationIds: [id], snapshot }, () => [new U9(options).chooseLaunchRoute(
      { request: { trigger, snapshots: [] } }, { model: "p/m" }, { find: () => model }, model,
    ).route, options.resolveParentContextTokens(), options.resolveParentSessionFile()]);
  }
  const patched = await (probe ??= load());
  if (!is164) {
    const control = join(dir, "plugin/extensions/original.js");
    await writeFile(control, `${patched.original}\nexport { Ple, X2, U9 };`);
    const original = await import(pathToFileURL(control).href);
    const options = original.Ple({ createRuntime: (_, opts) => opts }, {}).runtimeFor({ identity: id });
    expect(route(original, options, { trigger: "dream", snapshot })).toEqual(["fork", 5000, file]);
  }

  let a = await session(id, [], file);
  async function turn(trigger) {
    a.ctx.getContextUsage = () => ({ tokens: 5000 });
    await a.emit("input", { inputId: trigger, source: "interactive", text: trigger });
    await a.emit("input_disposition", { inputId: trigger, disposition: "started" });
    await a.emit("agent_end");
    await a.emit("agent_settled");
    return route(patched, a.runtime.options, { trigger });
  }
  try {
    // A launch can retain its resolved path across the entire pause.
    const first = await turn("dream");
    const frozen = await route(patched, a.runtime.options, { trigger: "settled", snapshot });
    await a.control("off");
    a.manager.appendMessage({ role: "user", content: "PRIVATE", timestamp: Date.now() });
    await a.control("on");
    a.manager.appendMessage({ role: "user", content: "VISIBLE", timestamp: Date.now() });
    expect(await turn("settled")).toEqual(["quick", undefined, undefined]);
    const entries = await a.manager.getEntries();
    await a.shutdown();
    a = await session(id, entries, file);
    expect(await turn("dream")).toEqual(["quick", undefined, undefined]);
    expect(first).toEqual(["quick", undefined, undefined]);
    expect(frozen).toEqual(["quick", undefined, undefined]);
  } finally {
    await a.shutdown();
  }
});

native("recall blocked in the ledger cannot repopulate delivery after pause", async () => {
  const { Ore } = await (probe ??= load());
  const { promise, resolve } = Promise.withResolvers(), queued = [];
  const delivery = Ore({
    ledgerFor: () => ({ markSurfaced: () => promise }), pendingFor: () => ({ write: async () => {} }),
    coordinator: { enqueue: item => queued.push(item.key), remove: key => queued.splice(queued.indexOf(key), 1) },
  });
  const ctx = {}, nudges = [{ path: "late", hint: "late" }];
  const late = delivery.accept("a", ctx, nudges, () => true);
  delivery.onSessionShutdown("a");
  resolve();
  await late;
  expect(queued).toEqual([]);
  expect(delivery.drainForPrompt("a")).toEqual([]);
  await delivery.accept("a", ctx, nudges, () => false);
  expect(queued).toEqual([]);
  await delivery.accept("a", ctx, nudges, () => true);
  expect(queued).toEqual(["kibitzer:late"]);
});

for (const other of ["beta", "alpha"]) native(`pause isolates hooks, tools, commands and facts with ${other === "alpha" ? "duplicate" : "distinct"} journal IDs`, async () => {
  const a = await session("alpha", [], "/A.jsonl"), b = await session(other, [], "/B.jsonl");
  try {
    expect(await a.binding()).toHaveLength(1);
    expect(await a.prompt()).toHaveLength(1);
    expect(await globalThis[key].get(a.manager)("off")).toEqual({ sessionId: "alpha", paused: true });
    expect(await a.control("status")).toEqual({ sessionId: "alpha", paused: true });
    const markers = async s => (await s.manager.getEntries()).filter(e => e.customType === key.description);
    expect(await markers(a)).toHaveLength(1);
    expect(await markers(b)).toHaveLength(0);
    expect(await a.prompt()).toEqual([]);
    expect(await a.emit("agent_settled")).toEqual([]);
    expect(await a.tool()).toMatchObject({ isError: true, details: { errorCode: "memory_paused" } });
    await expect(a.commands.get("reflect").handler("", a.ctx)).rejects.toThrow(/paused/i);
    expect(await a.rpc.get("omo.memory.facts.apply")({})).toMatchObject({ kind: "unavailable" });
    expect(await b.prompt()).toHaveLength(1);
    expect(await b.control("status")).toEqual({ sessionId: other, paused: false });
    await a.control("on");
    expect(await a.prompt()).toHaveLength(1);
    expect(await a.binding()).toHaveLength(1);
  } finally {
    await a.shutdown();
    await b.shutdown();
  }
  expect(globalThis[key].has(a.manager)).toBe(false);
  await expect(a.control("off")).rejects.toThrow(/session/i);
});

native("batched transcript and facts backfill excludes paused turns, including on quit", async () => {
  const a = await session("turns");
  const { FactsQueue } = await probe;
  const queue = new FactsQueue({ identityPaths: a.paths });
  const transcript = join(a.paths.transcripts, "turns", "transcript.jsonl");
  async function turn(inputId) {
    await a.emit("input", { inputId, source: "interactive", text: inputId });
    await a.emit("input_disposition", { inputId, disposition: "started" });
    a.manager.appendMessage({ role: "user", content: inputId, timestamp: Date.now() });
    a.manager.appendMessage({ role: "assistant", content: [{ type: "text", text: `reply-${inputId}` }], timestamp: Date.now() });
    await a.emit("agent_end");
    await a.emit("agent_settled");
  }
  try {
    // Defer the first facts enqueue so both admitted turns share one batch.
    await turn("before");
    a.memory.facts.enabled = true;
    await a.control("off");
    await turn("private");
    expect(a.evaluations).toEqual([["turns", "settled"]]);
    expect(await queue.listPending()).toEqual([]);
    await a.control("on");
    await turn("visible");
    expect(a.evaluations).toEqual([["turns", "settled"], ["turns", "settled"]]);
    await a.control("off");
    await turn("hidden");
  } finally {
    await a.shutdown();
  }
  expect(a.evaluations).toHaveLength(2);
  const expected = ["before", "reply-before", "visible", "reply-visible"];
  const lines = (await readFile(transcript, "utf8")).trim().split("\n");
  expect(lines.map(line => JSON.parse(line).text)).toEqual(expected);
  const batches = await queue.listPending();
  expect(batches.map(batch => batch.entries.map(e => e.text))).toEqual([expected]);
  expect(JSON.stringify(batches)).not.toMatch(/private|hidden/);
});

native("paused prompts leave queued recall untouched and retain read provenance safeguards", async () => {
  const a = await session("recall");
  try {
    const { Pending } = await probe;
    const pending = new Pending(a.paths.recallPending);
    await pending.write("recall", [{ path: "notes/test", hint: "sample recall" }]);
    await a.control("off");
    const event = { prompt: "example", systemPrompt: "base" };
    expect(await a.emit("before_agent_start", event)).toEqual([]);
    const results = await a.emit("tool_result", {
      toolName: "read", content: [{ type: "text", text: "verified user receipt" }],
    });
    expect(results[0]?.content.at(-1).text).toContain("UNVERIFIED");
    await a.control("on");
    const prompt = await a.emit("before_agent_start", event);
    expect(prompt.some(result => result.message?.content.includes("sample recall"))).toBe(true);
  } finally {
    await a.shutdown();
  }
});

native("restart while paused skips binding and resume excludes paused messages from native reconciliation", async () => {
  const { G7 } = await (probe ??= load());
  const refs = G7.refCount;
  const a = await session("journal");
  const message = content => ({ role: "user", content, timestamp: Date.now() });
  a.manager.appendMessage(message("before"));
  await a.control("off");
  a.manager.appendMessage(message("private"));
  const entries = await a.manager.getEntries();
  await a.shutdown();
  expect(G7.refCount).toBe(refs);
  const restored = await session("journal", entries);
  try {
    expect(await restored.control("status")).toEqual({ sessionId: "journal", paused: true });
    expect(await restored.binding()).toHaveLength(1);
    expect(await restored.prompt()).toEqual([]);
    await restored.control("on");
    expect(await restored.binding()).toHaveLength(2);
    restored.manager.appendMessage(message("after"));
    const results = await restored.emit("agent_settled");
    expect(results).toContainEqual({ appended: 1, skipped: 1 });
    expect((await restored.manager.getBranch()).filter(e => e.type === "message")).toHaveLength(3);
  } finally {
    await restored.shutdown();
  }
  expect(G7.refCount).toBe(refs);
});
