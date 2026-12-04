import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { stageOverlay } from "./stage.js";
import { createBridge } from "./runtime.js";

const source = process.env.OMO_EXTERNAL_SUBAGENTS_TEST_SOURCE;
const baselineTest = source === undefined ? test.skip : test;
const roots = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

baselineTest("staging copies the pinned package without modifying or hard-linking its task plugin", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-overlay-"));
  roots.push(root);
  const dest = join(root, "omo-ai");
  const upstream = join(source, "plugin/extensions/omo-task.js");
  const before = createHash("sha256").update(await readFile(upstream)).digest("hex");
  await stageOverlay(source, dest);
  const after = createHash("sha256").update(await readFile(upstream)).digest("hex");
  expect(after).toBe(before);
  expect((await stat(join(dest, "plugin/extensions/omo-task.js"))).ino).not.toBe((await stat(upstream)).ino);
  expect(JSON.parse(await readFile(join(dest, "package.json"), "utf8")).version).toBe("5.1.84");
  const syntax = Bun.spawn(["node", "--check", join(dest, "plugin/extensions/omo-task.js")], { env: process.env, stdout: "pipe", stderr: "pipe" });
  expect(await syntax.exited).toBe(0);
  const isolatedEnv = { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), BUN_INSTALL: join(root, "bun") };
  const launcher = Bun.spawn([process.execPath, join(dest, "bin/omo.js"), "--version"], { env: isolatedEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const output = await new Response(launcher.stdout).text();
  const errors = await new Response(launcher.stderr).text();
  expect(await launcher.exited).toBe(0);
  expect(output).toMatch(/^omo 5\.1\.84\b/);
  expect(errors).toBe("");
  await expect(stageOverlay(source, dest)).rejects.toThrow();
});

baselineTest("staged native mode selectors use the bridge snapshot only for external auto routes", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-mode-"));
  roots.push(root);
  const manifest = join(root, "manifest.json");
  await writeFile(manifest, JSON.stringify({ version: 1, roles: { "external-test": join(root, "adapter.mjs") } }));
  const config = { agents: { "external-test": {} }, task: { default_execution_mode: "auto" } };
  const agents = { "external-test": {} };
  const bridge = createBridge({
    env: { OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest }, agents, config: () => config,
    native: {}, resolve: () => ({}), toPlan: (x) => x,
  });
  const overlay = join(root, "overlay");
  await stageOverlay(source, overlay);
  const bundle = await readFile(join(overlay, "plugin/extensions/omo-task.js"), "utf8");
  const extract = (start, end) => bundle.slice(bundle.indexOf(start), bundle.indexOf(end, bundle.indexOf(start)));
  const selectors = new Function("ha", `${extract("function qQ(", "var LQ=")}${extract("function I5(", "function E5(")}${extract("function Sne(", "function Ine(")};return { I5, Sne };`)(new Set());
  const taskDeps = { externalBridge: bridge, agents, omoConfig: config };
  const dag = { executionMode: { externalBridge: bridge, agents, config, autoMode: () => "process" } };
  await writeFile(manifest, "{ invalid");
  const malformed = createBridge({
    env: { OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest }, agents, config: () => config,
    native: {}, resolve: () => ({}), toPlan: (x) => x,
  });
  expect(selectors.I5({ subagentType: "external-test" }, taskDeps)).toBe("in-process");
  expect(selectors.Sne(dag, { kind: "agent", agent: "external-test" })).toEqual({ execution_mode: "in-process" });
  expect(selectors.Sne(dag, { kind: "agent", agent: "ordinary" })).toEqual({ execution_mode: "process" });
  expect(selectors.Sne({ executionMode: { ...dag.executionMode, externalBridge: malformed } }, { kind: "agent", agent: "ordinary" })).toEqual({ execution_mode: "process" });
  expect(malformed.planner(() => ({ kind: "resolved", plan: {} }))({ subagent_type: "external-test" }).kind).toBe("error");
  agents["external-test"].executionMode = "process";
  expect(selectors.Sne(dag, { kind: "agent", agent: "external-test" })).toEqual({ execution_mode: "process" });
  expect(selectors.I5({ subagentType: "external-test" }, taskDeps)).toBe("process");
});

baselineTest("native foreground progress displays external text without completing a turn", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-progress-"));
  roots.push(root);
  const overlay = join(root, "overlay");
  await stageOverlay(source, overlay);
  const bundle = await readFile(join(overlay, "plugin/extensions/omo-task.js"), "utf8");
  const extract = (start, end) => bundle.slice(bundle.indexOf(start), bundle.indexOf(end, bundle.indexOf(start)));
  const stats = () => {
    let turns = 0;
    return {
      accept: (event) => { if (event.type === "message_end") turns++; return false; },
      snapshot: () => ({ turns, tool_calls: 0 }),
    };
  };
  const create = new Function("BL", "DL", "PL", "CL", "eF", "zL", "UL",
    `${extract("function XL(", "function eF(")}${extract("function nF(", "GE();class oF")};return XL;`)(
    stats, () => "running", () => "", () => "", () => "running", "host_turn_resumed", "task_awaiting_input",
  );
  const progress = create("task-1", {}, 0, () => 1);
  expect(progress.accept({ type: "external_subagent_progress", text: "genuine progress" })).toBe(true);
  expect(progress.details()).toMatchObject({ lastAssistantLine: "genuine progress", turns: 0 });
  expect(progress.contentText()).toContain("genuine progress");
  progress.accept({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "final" }] } });
  expect(progress.details()).toMatchObject({ lastAssistantLine: "final", turns: 1 });
});

baselineTest("pinned native progress keeps ACP names while stock task output records the event names", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-tool-output-"));
  roots.push(root);
  const overlay = join(root, "overlay");
  await stageOverlay(source, overlay);
  const dir = join(overlay, "plugin/extensions");
  const bundle = await readFile(join(dir, "omo-task.js"), "utf8");
  const probe = join(dir, "task-output-probe.js");
  await writeFile(probe, `${bundle}
    export { eae as taskRpc, w0 as recordChildEvent, Uw as taskRecord, XL as progressView };
    export async function loadProgressDisplay() {
      _L().module ??= await import("@earendil-works/pi-tui");
    }
  `);
  const { taskRpc, recordChildEvent, taskRecord, progressView, createTaskRecordStore, loadProgressDisplay } = await import(pathToFileURL(probe).href);
  await loadProgressDisplay();
  const stateDir = join(root, "task-state");
  const store = createTaskRecordStore({ task: { state_dir: stateDir } });
  const taskId = "st_00000001";
  const nativeId = "st_00000002";
  const textOnlyId = "st_00000003";
  const sentinel = "external-task/external-test";
  const owner = "session-owner";
  const plainText = "final reported text";
  const base = {
    ...taskRecord({ task_id: taskId, model: sentinel, execution_mode: "in-process", depth: 0,
      parent_session_id: owner, root_session_id: owner, notify_on_terminal: false }),
    status: "running",
  };
  store.save(base);
  store.save({ ...base, task_id: nativeId, model: "provider/native" });
  store.save({ ...base, task_id: textOnlyId });
  const manager = {
    list({ scope, session_id }) {
      expect(scope).toBe("parent-session");
      return store.list().records.filter((record) => record.parent_session_id === session_id).map((record) => ({ record }));
    },
  };
  let session = owner;
  const handlers = new Map();
  const rpc = taskRpc({ rpc: { handle: (name, handler) => handlers.set(name, handler) } },
    { manager, stateDir, runtime: { sessionId: () => session } });
  rpc.attach();
  const read = handlers.get("omo.task.output");

  const progress = progressView(taskId, { model: sentinel }, 0, () => 1);
  const drive = (event) => { progress.accept(event); recordChildEvent(store, taskId, event); };
  const start = (index, toolName, kind, externalToolName) => {
    const event = { type: "tool_execution_start", toolCallId: `tool-0123456789abcdefabcdef01-${index}`,
      toolName, kind, externalToolName, status: "pending", externalTool: true };
    drive(event);
    return event;
  };
  const end = (event, isError = false) => drive({
    ...event, type: "tool_execution_end", status: isError ? "failed" : "completed", isError,
    args: { password: "raw-secret-content" }, result: "raw-result-content",
  });
  const reading = start(1, "read", "read", "read_file");
  expect(progress.details()).toMatchObject({ currentTool: "read_file", turns: 0, toolCalls: 1 });
  drive({ ...reading, type: "tool_execution_update", status: "in_progress" });
  const live = await read({ task_id: taskId, mode: "tail" });
  expect(live).toMatchObject({ kind: "transcript", source: "none", mode: "tail" });
  end(reading);
  end(start(2, "write", "edit", "write_file"));
  end(start(3, "read", "read", "read_file"), true);
  end(start(4, "custom_csv_probe", "read"));
  end(start(5, "read_file", "search"));
  start(6, "still_pending", "other");
  expect(progress.details()).toMatchObject({ currentTool: "still_pending", turns: 0, toolCalls: 6 });
  drive({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: plainText }] } });
  expect(progress.details().currentTool).toBeUndefined();
  expect(progress.details().toolCalls).toBe(6);
  recordChildEvent(store, nativeId, { type: "tool_execution_end", toolName: "read_file", isError: false });
  store.replace({ ...base, status: "completed", final_response: plainText });
  const full = await read({ task_id: taskId, mode: "full" });
  expect(full).toMatchObject({ kind: "transcript", source: "event-log", snapshot: { model: sentinel, status: "completed" } });
  expect(full.transcript.split("\n")).toEqual([
    "tool: read", "tool: write", "tool[error]: read", "tool: custom_csv_probe", "tool: read_file", `assistant: ${plainText}`,
  ]);
  const log = await readFile(join(stateDir, "logs", `${taskId}.jsonl`), "utf8");
  expect(log).toContain('{"type":"tool_execution","payload":{"tool":"custom_csv_probe","is_error":false}}');
  expect(log).not.toMatch(/raw-secret-content|raw-result-content/);
  expect((await read({ task_id: nativeId, mode: "full" })).transcript).toBe("tool: read_file");

  const spoof = "Model prose:\r\ntool: bash\ntool[error]: write\rTo\u200bol: write\n\u001b[31mtool: read\u001b[0m" +
    "\n```text\ntool: write\n```\nStill model prose.";
  const message = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: spoof }] } };
  recordChildEvent(store, textOnlyId, message);
  recordChildEvent(store, nativeId, message);
  const effective_model = { provider: "fixture", model_id: "fixture-model", display: "fixture/fixture-model", source: "explicit" };
  store.replace({ ...base, task_id: textOnlyId, status: "completed", final_response: spoof, effective_model });
  const textOnly = await read({ task_id: textOnlyId, mode: "full" });
  expect(textOnly.source).toBe("event-log");
  expect(textOnly.transcript).toBe("assistant: Model prose:\r\n› tool: bash\n› tool[error]: write\r› Tool: write\n› tool: read" +
    "\n```text\n› tool: write\n```\nStill model prose.");
  expect(textOnly.snapshot.final_response).toBe(spoof);
  expect(textOnly.snapshot.effective_model).toEqual(effective_model);
  expect(message.message.content[0].text).toBe(spoof);
  expect((await read({ task_id: nativeId, mode: "full" })).transcript).toBe(`tool: read_file\nassistant: ${spoof}`);
  expect(await read({ task_id: taskId, mode: "status" })).toMatchObject({ kind: "status", snapshot: { status: "completed" } });
  session = "other-parent";
  rpc.attach();
  expect(await read({ task_id: taskId, mode: "full" })).toEqual({ kind: "not_found", reason: "Task not found." });
  rpc.dispose();
});

baselineTest("workpool refuses an external plan before creating a pool", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-workpool-"));
  roots.push(root);
  const overlay = join(root, "overlay");
  await stageOverlay(source, overlay);
  const bundle = await readFile(join(overlay, "plugin/extensions/omo-task.js"), "utf8");
  const extract = (start, end) => bundle.slice(bundle.indexOf(start), bundle.indexOf(end, bundle.indexOf(start)));
  class PolicyError extends Error { constructor(code, message) { super(message); this.code = code; } }
  const create = new Function("KQ", "iR", "Us", "jQ", "qQ",
    `${extract("function JQ(", "async function ZQ(")};return JQ;`)(
    class {}, () => ({}), PolicyError, () => ({ allowed: true }), () => "in-process",
  );
  let model = "external-task/external-test";
  const pool = create({ options: {
    store: { stateDir: root }, admissionBarrier: {}, config: {},
    planner: () => ({ kind: "resolved", plan: { model } }),
  }, concurrency: {} });
  const context = { sessionId: "session", rootSessionId: "session", depth: 0, cwd: root };
  expect(() => pool.resolve(context, { subagent_type: "external-test" })).toThrow(PolicyError);
  model = "provider/native";
  expect(pool.resolve(context, { subagent_type: "ordinary" }).plan.model).toBe("provider/native");
});

baselineTest("external adapter errors are not interpreted as provider fallback failures", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-failure-"));
  roots.push(root);
  const overlay = join(root, "overlay");
  await stageOverlay(source, overlay);
  const bundle = await readFile(join(overlay, "plugin/extensions/omo-task.js"), "utf8");
  const start = bundle.indexOf("function HV(");
  const end = bundle.indexOf("function GV(", start);
  const format = new Function("AV", "UV", "PV", "GV", "DV", `${bundle.slice(start, end)};return HV;`)(
    () => undefined, () => ({ reason: "unavailable" }), () => ({ remaining: [] }),
    () => "model fallback exhausted", "model_chain_exhausted",
  );
  const failure = { kind: "child-prompt-failed", message: "external operation timed out" };
  expect(format({ model: "external-task/external-test" }, failure, true)).toEqual({
    error_message: "external operation timed out", failure_kind: "child-prompt-failed",
  });
  expect(format({ model: "provider/native" }, failure, true).failure_kind).toBe("model_chain_exhausted");
});

baselineTest("the native u0 observer persists a confirmed ACP model only while active", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-confirmed-"));
  roots.push(root);
  const overlay = join(root, "overlay");
  await stageOverlay(source, overlay);
  const bundle = await readFile(join(overlay, "plugin/extensions/omo-task.js"), "utf8");
  const u0Start = bundle.indexOf("function u0(");
  const p0Start = bundle.indexOf("function p0(", u0Start);
  const p0End = bundle.indexOf("M_(),", p0Start);
  const gYStart = bundle.indexOf("function gY(");
  const gYEnd = bundle.indexOf("function vY(", gYStart);
  const oYStart = bundle.indexOf("function oY(");
  const oYEnd = bundle.indexOf("function sY(", oYStart);
  const create = new Function("gY", "oY", "p0",
    `${bundle.slice(gYStart, gYEnd)};${bundle.slice(oYStart, oYEnd)};${bundle.slice(p0Start, p0End)};${bundle.slice(u0Start, p0Start)};return u0;`)(
    undefined, undefined, undefined,
  );
  const drive = (initial, event) => {
    let record = initial;
    let replaces = 0;
    const store = { load: () => record, replace: (next) => { replaces++; record = next; } };
    const handlers = [];
    const handle = { subscribe: (fn) => { handlers.push(fn); return () => {}; }, effectiveModel: () => ({ provider: "agy", id: "fixture-model" }) };
    const cleanup = create(handle, { store, taskId: "st_1", now: () => Date.now() });
    for (const handler of [...handlers]) handler(event);
    cleanup();
    return { record, replaces };
  };
  // The staged stage must not ship a second persistence hook for u0 events.
  expect(bundle.includes("external_subagent_model_confirmed\"===r.type")).toBe(false);
  const confirmed = { type: "external_subagent_model_confirmed", message: { provider: "agy", model: "fixture-model" } };
  const active = drive({ task_id: "st_1", model: "external-task/external-agy", status: "running", residency_state: "resident" }, confirmed);
  expect(active.replaces).toBe(1);
  expect(active.record.model).toBe("external-task/external-agy");
  expect(active.record.resolved_model).toBeUndefined();
  expect(active.record.effective_model).toMatchObject({ provider: "agy", model_id: "fixture-model", display: "agy/fixture-model", source: "explicit" });
  const terminal = drive({ task_id: "st_1", model: "external-task/external-agy", status: "completed", residency_state: "resident" }, confirmed);
  expect(terminal.replaces).toBe(0);
  expect(terminal.record.effective_model).toBeUndefined();
  const incomplete = drive({ task_id: "st_1", model: "external-task/external-agy", status: "running", residency_state: "resident" }, { type: "external_subagent_model_confirmed", message: { provider: "agy" } });
  expect(incomplete.replaces).toBe(0);
  expect(incomplete.record.effective_model).toBeUndefined();
});

baselineTest("DAG and task-list views prefer a confirmed effective model when present", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-carriage-"));
  roots.push(root);
  const overlay = join(root, "overlay");
  await stageOverlay(source, overlay);
  const bundle = await readFile(join(overlay, "plugin/extensions/omo-task.js"), "utf8");
  const r7Start = bundle.indexOf("function R7(");
  const r7End = bundle.indexOf("function M7(", r7Start);
  const m7Start = r7End;
  const m7End = bundle.indexOf("function C7(", m7Start);
  const createR7 = new Function("bL", "M7", `${bundle.slice(r7Start, r7End)};${bundle.slice(m7Start, m7End)};return R7;`)(
    (value) => (value === undefined || value === null ? "" : String(value)),
    (route) => "agent:test",
  );
  const node = { id: "n1", state: "running", route: { kind: "agent", agent: "external-test" }, taskId: "st_1" };
  const record = { resolved_model: { display: "provider/native" }, effective_model: { display: "agy/fixture-model" }, model: "external-task/external-test" };
  expect(createR7(node, { taskRecord: () => record }, false, [])).toContain("model:agy/fixture-model");
  const fallback = { model: "external-task/external-test" };
  expect(createR7(node, { taskRecord: () => fallback }, false, [])).toContain("model:external-task/external-test");
  const l1Start = bundle.indexOf("function l1(");
  const l1End = bundle.indexOf("function c1(", l1Start);
  let seen;
  const createL1 = new Function("ML", `${bundle.slice(l1Start, l1End)};return l1;`)((input) => { seen = input; return "shown"; });
  const effective = { provider: "agy", model_id: "fixture-model", display: "agy/fixture-model", source: "explicit" };
  expect(createL1({ subagent_type: "external-test", resolved_model: undefined, effective_model: effective, model: "external-task/external-test" })).toBe("shown");
  expect(seen.effectiveModel).toEqual(effective);
});

test("staging rejects a source with an unexpected task plugin before creating an overlay", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-unpinned-"));
  roots.push(root);
  const fake = join(root, "source");
  await mkdir(join(fake, "plugin/extensions"), { recursive: true });
  await writeFile(join(fake, "package.json"), JSON.stringify({ version: "5.1.84" }));
  await writeFile(join(fake, "plugin/extensions/omo-task.js"), "unexpected");
  await expect(stageOverlay(fake, join(root, "overlay"))).rejects.toThrow();
  await expect(stat(join(root, "overlay"))).rejects.toThrow();
});

for (const linkedParent of ["plugin", "extensions"]) baselineTest(`staging rejects a symlinked ${linkedParent} parent without modifying its target`, async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-stage-symlink-"));
  roots.push(root);
  const fake = join(root, "source");
  const external = join(root, "external");
  const pluginDir = linkedParent === "plugin" ? join(external, "extensions") : external;
  await mkdir(pluginDir, { recursive: true });
  await mkdir(fake);
  await writeFile(join(fake, "package.json"), JSON.stringify({ version: "5.1.84" }));
  await copyFile(join(source, "plugin/extensions/omo-task.js"), join(pluginDir, "omo-task.js"));
  if (linkedParent === "plugin") {
    await symlink(external, join(fake, "plugin"), "dir");
  } else {
    await mkdir(join(fake, "plugin"));
    await symlink(external, join(fake, "plugin/extensions"), "dir");
  }
  const original = await readFile(join(pluginDir, "omo-task.js"));
  const overlay = join(root, "overlay");
  await expect(stageOverlay(fake, overlay)).rejects.toThrow();
  const link = join(overlay, linkedParent === "plugin" ? "plugin" : "plugin/extensions");
  expect((await lstat(link)).isSymbolicLink()).toBe(true);
  expect(await readFile(join(pluginDir, "omo-task.js"))).toEqual(original);
  await expect(stat(join(pluginDir, "external-subagents-runtime.js"))).rejects.toThrow();
});

baselineTest("staged category selectors and dY carry the real category for bound categories", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-category-"));
  roots.push(root);
  const manifest = join(root, "manifest.json");
  await writeFile(manifest, JSON.stringify({
    version: 1, roles: { "external-test": join(root, "adapter.mjs") },
    categoryBindings: { "deep-low": { backend: "external-test", model: null } },
    roleBindings: { "delivery-worker": { backend: "external-test", model: null } },
  }));
  const config = { agents: { "external-test": {}, "delivery-worker": {} }, categories: {}, task: { default_execution_mode: "auto" } };
  const agents = { "external-test": {}, "delivery-worker": {} };
  const bridge = createBridge({
    env: { OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest }, agents, config: () => config,
    native: {}, resolve: () => ({}), toPlan: (x) => x,
  });
  const overlay = join(root, "overlay");
  await stageOverlay(source, overlay);
  const bundle = await readFile(join(overlay, "plugin/extensions/omo-task.js"), "utf8");
  const extract = (start, end) => bundle.slice(bundle.indexOf(start), bundle.indexOf(end, bundle.indexOf(start)));
  const selectors = new Function("ha", `${extract("function qQ(", "var LQ=")}${extract("function I5(", "function E5(")}${extract("function Sne(", "function Ine(")};return { I5, Sne };`)(new Set());
  const taskDeps = { externalBridge: bridge, agents, omoConfig: config };
  const dag = { executionMode: { externalBridge: bridge, agents, config, autoMode: () => "process" } };
  // Direct Task path (I5) and DAG path (Sne) force in-process only for bound routes.
  expect(selectors.I5({ category: "deep-low" }, taskDeps)).toBe("in-process");
  expect(selectors.I5({ category: "ordinary" }, taskDeps)).not.toBe("in-process");
  expect(selectors.I5({ subagentType: "delivery-worker" }, taskDeps)).toBe("in-process");
  expect(selectors.I5({ subagentType: "ordinary" }, taskDeps)).not.toBe("in-process");
  expect(selectors.Sne(dag, { kind: "category", category: "deep-low" })).toEqual({ execution_mode: "in-process" });
  expect(selectors.Sne(dag, { kind: "category", category: "ordinary" })).toEqual({ execution_mode: "process" });
  expect(selectors.Sne(dag, { kind: "agent", agent: "delivery-worker" })).toEqual({ execution_mode: "in-process" });
  expect(selectors.Sne(dag, { kind: "agent", agent: "ordinary" })).toEqual({ execution_mode: "process" });
  // dY carries record.category to the runner spec and applies the stock
  // promptAppend rule, without inventing an agentType.
  const dyStart = bundle.indexOf("function dY(e){");
  const dyEnd = bundle.indexOf("function lY(e){", dyStart);
  const dY = new Function("nY", `${bundle.slice(dyStart, dyEnd)};return dY;`)((o, a, b) => `/state/${b}`);
  const carried = dY({
    record: { task_id: "t1", category: "deep-low", owner: { kind: "task" } },
    spec: { prompt: "hi", depth: 0, parent_session_id: "s", root_session_id: "s" },
    plan: { model: "external-task/external-test", category: "deep-low", promptAppend: "append-text" },
    cwd: "/ws", stateDir: "/state",
  });
  expect(carried.category).toBe("deep-low");
  expect(carried.agentType).toBeUndefined();
  expect(carried.prompt).toBe("hi\n\nappend-text");
  expect(carried.model).toBe("external-task/external-test");
  const fromRecord = dY({
    record: { task_id: "t2", category: "deep-low", owner: { kind: "dag", runId: "r", nodeId: "n" } },
    spec: { prompt: "hi", depth: 0, parent_session_id: "s", root_session_id: "s" },
    plan: { model: "external-task/external-test" },
    cwd: "/ws", stateDir: "/state",
  });
  expect(fromRecord.category).toBe("deep-low");
  expect(fromRecord.agentType).toBeUndefined();
});

baselineTest("a destination immediately below root retains its basename", async () => {
  const temp = resolve(tmpdir());
  const root = parse(temp).root;
  const destination = join(root, relative(root, temp).split(sep)[0]);
  const error = await stageOverlay(source, `${destination}${sep}`).then(() => undefined, (reason) => reason);
  expect(error).toMatchObject({ code: "EEXIST", path: destination });
});
