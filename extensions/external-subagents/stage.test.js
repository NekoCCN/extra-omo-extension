import { afterAll, afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, parse, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { stageOverlay } from "./stage.js";
import { createBridge } from "./runtime.js";
import { childFor } from "./external-subagents-child.js";

const source = process.env.OMO_EXTERNAL_SUBAGENTS_TEST_SOURCE;
const version = source ? JSON.parse(await readFile(join(source, "package.json"), "utf8")).version : undefined;
const is164 = version === "5.1.164";
const baselineTest = source === undefined ? test.skip : test;
const roots = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

let probeRoot;
let probeModule;
afterAll(async () => {
  if (probeRoot) await rm(probeRoot, { recursive: true, force: true });
});

function nativeProbe() {
  return probeModule ??= loadNativeProbe();
}

async function loadNativeProbe() {
  const root = probeRoot = await mkdtemp(join(tmpdir(), "omo-staged-probe-"));
  const overlay = join(root, "overlay");
  await stageOverlay(source, overlay);
  const dir = join(overlay, "plugin/extensions");
  const bundle = await readFile(join(dir, "omo-task.js"), "utf8");
  const probe = join(dir, "task-overlay-probe.js");
  // Exercise the pinned bundle's functions, not copies of their logic.
  const exports = is164 ? `fte as directMode, Cde as dagMode, m1 as managedSpec, Xfe as taskRpc,
      r6 as recordChildEvent, bS as taskRecord, iB as progressView, K4 as observeModel,
      v3 as createPool, Iie as dagRow, L4 as recoverChild, k2 as recoveryTranscript, V1 as createSendEngine,
      G1 as createCancelControls, Nse as stopRunChildren, u9 as teardownHandle,
      ec as canonicalCategory, _te as validateTarget, Vce as validateDagNodes, Qce as toDagDefinition,
      cse as toDagRoute, Zse as canonicalDagNode, Nde as dagDispatchSpec, Lle as dagRecoverySpec,
      h7 as batchItemDetail, npe as workflowHelp` : `A7 as directMode, Hse as dagMode, jX as managedSpec, lpe as taskRpc,
      I3 as recordChildEvent, Tb as taskRecord, eU as progressView, m3 as observeModel,
      L1 as createPool, Lne as dagRow, a3 as recoverChild, B0 as recoveryTranscript, _0 as createSendEngine,
      m0 as createCancelControls, Die as stopRunChildren, O6 as teardownHandle,
      Qu as canonicalCategory, C7 as validateTarget, aue as validateDagNodes, lue as toDagDefinition,
      pie as toDagRoute, Vie as canonicalDagNode, Gse as dagDispatchSpec, Vae as dagRecoverySpec,
      P9 as batchItemDetail, fue as workflowHelp`;
  await writeFile(probe, `${bundle}
    export { ${exports} };
    export async function loadProgressDisplay() {
      ${is164 ? "SU" : "yz"}().module ??= await import("@earendil-works/pi-tui");
    }
  `);
  return { bundle, ...(await import(pathToFileURL(probe).href)) };
}

baselineTest("staged Task and DAG help default to configured routes, not ACP discovery", async () => {
  const { bundle, workflowHelp } = await nativeProbe();
  expect(workflowHelp).toMatch(/omit.*model.*by default/i);
  expect(workflowHelp).not.toContain("acp_models");
  expect(bundle).not.toContain("use acp_models to discover");
  expect(bundle).toContain("Only override an ACP model if the user explicitly requests it");
});

baselineTest("staging copies the pinned package without modifying or hard-linking its task plugin", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-overlay-"));
  roots.push(root);
  const dest = join(root, "omo-ai");
  const upstream = join(source, "plugin/extensions/omo-task.js");
  const before = createHash("sha256").update(await readFile(upstream)).digest("hex");
  const memory = join(source, "plugin/extensions/omo.js");
  const native = await readFile(memory, "utf8");
  await stageOverlay(source, dest);
  expect(await readFile(memory, "utf8") === native).toBe(true);
  expect((await readFile(join(dest, "plugin/extensions/omo.js"), "utf8")).includes("extra-omo-extension.session-memory.v1")).toBe(true);
  const after = createHash("sha256").update(await readFile(upstream)).digest("hex");
  expect(after).toBe(before);
  expect((await stat(join(dest, "plugin/extensions/omo-task.js"))).ino).not.toBe((await stat(upstream)).ino);
  expect(["5.1.164", "5.1.108"]).toContain(version);
  expect(JSON.parse(await readFile(join(dest, "package.json"), "utf8")).version).toBe(version);
  const dependencies = join(await realpath(dest), "node_modules");
  const sourceRoot = await realpath(source);
  const hasPrivateDependencies = await lstat(join(sourceRoot, "node_modules")).then(() => true, (error) => {
    if (error.code !== "ENOENT") throw error;
    return false;
  });
  if (!hasPrivateDependencies) {
    expect((await lstat(dependencies)).isSymbolicLink()).toBe(true);
    expect(await realpath(dependencies)).toBe(dirname(sourceRoot));
  }
  const syntax = Bun.spawn(["node", "--check", join(dest, "plugin/extensions/omo-task.js")], { env: process.env, stdout: "pipe", stderr: "pipe" });
  expect(await syntax.exited).toBe(0);
  const isolatedEnv = { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), BUN_INSTALL: join(root, "bun") };
  const launcher = Bun.spawn([process.execPath, join(dest, "bin/omo.js"), "--version"], { env: isolatedEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const output = await new Response(launcher.stdout).text();
  const errors = await new Response(launcher.stderr).text();
  expect({ exit: await launcher.exited, errors }).toEqual({ exit: 0, errors: "" });
  expect(output.split(/\s+/).slice(0, 2)).toEqual(["omo", version]);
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
  const { directMode, dagMode } = await nativeProbe();
  const taskDeps = { externalBridge: bridge, agents, omoConfig: config };
  const dag = { executionMode: { externalBridge: bridge, agents, config, autoMode: () => "process" } };
  await writeFile(manifest, "{ invalid");
  const malformed = createBridge({
    env: { OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest }, agents, config: () => config,
    native: {}, resolve: () => ({}), toPlan: (x) => x,
  });
  expect(directMode({ subagentType: "external-test" }, taskDeps)).toBe("in-process");
  expect(dagMode(dag, { kind: "agent", agent: "external-test" })).toEqual({ execution_mode: "in-process" });
  expect(dagMode(dag, { kind: "agent", agent: "ordinary" })).toEqual({ execution_mode: "process" });
  expect(dagMode({ executionMode: { ...dag.executionMode, externalBridge: malformed } }, { kind: "agent", agent: "ordinary" })).toEqual({ execution_mode: "process" });
  expect(malformed.planner(() => ({ kind: "resolved", plan: {} }))({ subagent_type: "external-test" }).kind).toBe("error");
  agents["external-test"].executionMode = "process";
  expect(dagMode(dag, { kind: "agent", agent: "external-test" })).toEqual({ execution_mode: "process" });
  expect(directMode({ subagentType: "external-test" }, taskDeps)).toBe("process");
});

baselineTest("native foreground progress displays external text without completing a turn", async () => {
  const { progressView, loadProgressDisplay } = await nativeProbe();
  await loadProgressDisplay();
  const progress = progressView("task-1", {}, 0, () => 1);
  expect(progress.accept({ type: "external_subagent_progress", text: "genuine progress" })).toBe(true);
  expect(progress.details()).toMatchObject({ lastAssistantLine: "genuine progress", turns: 0 });
  expect(progress.contentText()).toContain("genuine progress");
  progress.accept({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "final" }] } });
  expect(progress.details()).toMatchObject({ lastAssistantLine: "final", turns: 1 });
});

baselineTest("pinned native progress keeps ACP names while stock task output records the event names", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-tool-output-"));
  roots.push(root);
  const { taskRpc, recordChildEvent, taskRecord, progressView, createTaskRecordStore, loadProgressDisplay } = await nativeProbe();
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
    get: id => store.load(id),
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
  const { createPool } = await nativeProbe();
  let model = "external-task/external-test";
  const pool = createPool({ options: {
    store: { stateDir: root }, admissionBarrier: {}, config: { max_depth: 4 },
    planner: () => ({ kind: "resolved", plan: { model } }),
  }, concurrency: {} });
  const context = { sessionId: "session", rootSessionId: "session", depth: 0, cwd: root };
  expect(() => pool.resolve(context, { subagent_type: "external-test" })).toThrow("External subagents do not support workpool workers");
  model = "provider/native";
  expect(pool.resolve(context, { subagent_type: "ordinary" }).plan.model).toBe("provider/native");
});

baselineTest("external adapter errors are not interpreted as provider fallback failures", async () => {
  const { bundle } = await nativeProbe();
  const [name, ...deps] = is164 ? ["V0", "WY", "K0", "GY", "Y0", "z0"] : ["yX", "pV", "gX", "mV", "kX", "uX"];
  const start = bundle.indexOf(`function ${name}(`);
  const end = bundle.indexOf(`function ${deps[3]}(`, start);
  const format = new Function("__omoExternalTask", ...deps, `${bundle.slice(start, end)};return ${name};`)(
    (task) => task.model.startsWith("external-task/"), () => undefined,
    () => ({ reason: "unavailable" }), () => ({ remaining: [], skipped: [] }),
    () => "model fallback exhausted", "model_chain_exhausted",
  );
  const failure = { kind: "child-prompt-failed", message: "external operation timed out" };
  expect(format({ model: "external-task/external-test" }, failure, true)).toEqual({
    error_message: "external operation timed out", failure_kind: "child-prompt-failed",
  });
  expect(format({ model: "provider/native" }, failure, true).failure_kind).toBe("model_chain_exhausted");
});

baselineTest("the native model observer persists a confirmed ACP model only while active", async () => {
  const { bundle, observeModel } = await nativeProbe();
  const drive = (initial, event) => {
    let record = initial;
    let replaces = 0;
    const store = { load: () => record, replace: (next) => { replaces++; record = next; } };
    const handlers = [];
    const handle = { subscribe: (fn) => { handlers.push(fn); return () => {}; }, effectiveModel: () => ({ provider: "agy", id: "fixture-model" }) };
    const cleanup = observeModel(handle, { store, taskId: "st_1", now: () => Date.now() });
    for (const handler of [...handlers]) handler(event);
    cleanup();
    return { record, replaces };
  };
  // The stager must not ship a second persistence hook for ACP model events.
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
  const { bundle, dagRow, loadProgressDisplay } = await nativeProbe();
  await loadProgressDisplay();
  const node = { id: "n1", state: "running", route: { kind: "agent", agent: "external-test" }, taskId: "st_1" };
  const record = { resolved_model: { display: "provider/native" }, effective_model: { display: "agy/fixture-model" }, model: "external-task/external-test" };
  expect(dagRow(node, { taskRecord: () => record }, false, [])).toContain("model:agy/fixture-model");
  const fallback = { model: "external-task/external-test" };
  expect(dagRow(node, { taskRecord: () => fallback }, false, [])).toContain("model:external-task/external-test");
  let seen;
  const [name, next, label] = is164 ? ["B6", "W6", "qU"] : ["u4", "c4", "Cz"];
  const start = bundle.indexOf(`function ${name}(`);
  const end = bundle.indexOf(`function ${next}(`, start);
  const captureTaskLabel = new Function(label, `${bundle.slice(start, end)};return ${name};`)((input) => { seen = input; return "shown"; });
  const effective = { provider: "agy", model_id: "fixture-model", display: "agy/fixture-model", source: "explicit" };
  expect(captureTaskLabel({ subagent_type: "external-test", resolved_model: undefined, effective_model: effective,
    model: "external-task/external-test" })).toBe("shown");
  expect(seen.effectiveModel).toEqual(effective);
});

baselineTest("display journals are not recovery input and external tasks cannot replay", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-display-only-"));
  roots.push(root);
  const { recoverChild, recoveryTranscript } = await nativeProbe();
  const taskId = "st_00000001";
  const journal = join(root, "children", taskId, "sessions", taskId, "display.jsonl");
  await mkdir(dirname(journal), { recursive: true });
  await writeFile(journal, '{"type":"session"}\n');
  const record = { task_id: taskId, execution_mode: "in-process", model: "external-task/external-test" };
  const store = { stateDir: root, load: () => record };
  expect(recoveryTranscript({ store }, taskId)).toBeUndefined();
  for (const sessionPath of [undefined, journal]) {
    const outcome = await recoverChild({ record, sessionPath, beforeLaunch: () => { throw Error("replay"); } });
    expect(outcome).toMatchObject({ ok: false, disposition: "unrecoverable", code: "respawn_failed" });
  }
  record.model = "provider/native";
  expect(recoveryTranscript({ store }, taskId)).toBe(journal);
});

baselineTest("external send checks owner and epoch before refusing held or queued input", async () => {
  const { createSendEngine } = await nativeProbe();
  const record = {
    task_id: "st_00000001", name: "same-name", model: "external-task/external-test",
    parent_session_id: "owner", root_session_id: "root-owner", notification: { run_epoch: 2 },
    status: "pending", residency_state: "resident", execution_mode: "in-process",
  };
  const native = { ...record, task_id: "st_00000002", parent_session_id: "other", model: "provider/native" };
  const records = [native, record];
  const unwanted = () => { throw Error("refused input reached queue or held admission"); };
  const engine = createSendEngine({
    store: { load: (id) => records.find((entry) => entry.task_id === id), list: () => ({ records }),
      mutate: unwanted, appendEvent: unwanted },
    liveHandle: () => undefined,
    sendWhileRunHeld: unwanted,
  });
  const send = (idOrName, callerSessionId, expectedRunEpoch) =>
    engine.sendToTask({ idOrName, callerSessionId, expectedRunEpoch, message: "do not enqueue" });
  expect(await send(record.task_id, "other", 1)).toMatchObject({ kind: "not_found" });
  expect(await send(record.name, "owner", 1)).toMatchObject({ kind: "stale", task_id: record.task_id, run_epoch: 2 });
  expect(await send(record.name, "owner", 2)).toMatchObject({ kind: "not_continuable", task_id: record.task_id });
  expect(await send(record.task_id, "root-owner", 2)).toMatchObject({ kind: "not_continuable", task_id: record.task_id });
  expect(record.pending_steering).toBeUndefined();
});

for (const route of ["direct", "dag", "dag-timeout"]) baselineTest(`native ${route} cancel reports cleanup honestly and disposes once`, async () => {
  const { createCancelControls, stopRunChildren, teardownHandle } = await nativeProbe();
  const root = await mkdtemp(join(tmpdir(), "omo-cancel-"));
  roots.push(root);
  const adapter = join(root, "adapter.mjs");
  await writeFile(adapter, `
    export const adapterVersion = 2;
    export const ready = Promise.withResolvers();
    export const release = Promise.withResolvers();
    export let aborted = 0, disposed = 0;
    export const open = async () => ({
      run({ signal }) {
        return new Promise(resolve => {
          signal.addEventListener("abort", () => { aborted++; resolve("stopped"); }, { once: true });
          ready.resolve();
        });
      },
      async dispose() { disposed++; ${route === "dag-timeout" ? "await release.promise;" : ""} },
    });
  `);
  const peer = await import(pathToFileURL(adapter).href);
  const taskId = "st_00000001";
  const stage = childFor({ taskId, agentType: "external-test", prompt: "test", cwd: root }, { modulePath: adapter });
  let record = { task_id: taskId, status: "running", residency_state: "resident", model: "external-task/external-test",
    notification: { run_epoch: 1 }, owner: { kind: "dag", runId: "run-test" } };
  const stopped = [];
  let destroyCalls = 0;
  const controls = createCancelControls({
    now: Date.now,
    liveHandle: () => stage.child,
    runStatsSnapshot: () => undefined,
    store: {
      transition: (_id, event) => {
        expect(event.type).toBe("cancel");
        record = { ...record, status: "cancelled", error_message: event.error_message };
        return { applied: true, record };
      },
      mutate: (_id, fn) => { record = fn(record); },
      appendEvent: () => {},
    },
    destruction: {
      async destroyResidentTask() {
        destroyCalls++;
        await teardownHandle({ teardownStepDeadline: () => route === "dag-timeout" ? Promise.resolve() : new Promise(() => {}) }, stage.child);
      },
    },
  }, () => record, () => {});
  stage.begin();
  await peer.ready.promise;
  try {
    if (route === "direct") {
      expect(await controls.cancelTask(taskId)).toMatchObject({ kind: "cancelled" });
    } else {
      expect(await stopRunChildren({
        findOwnedTasks: () => [record],
        cancelTask: (...args) => { stopped.push(args[2]); return controls.cancelTask(...args); },
      }, { runId: "run-test" }, new Set([taskId]))).toBeUndefined();
      expect(stopped).toEqual([{ abort: "skip", expectedRunEpoch: 1 }]);
    }
    expect(destroyCalls).toBe(1);
    expect(peer.aborted).toBe(1);
    if (route === "dag-timeout") expect(record.error_message).toContain("cleanup was not confirmed");
    else expect(record.error_message).toBeUndefined();
  } finally {
    peer.release.resolve();
    await stage.child.dispose();
  }
  expect(peer.disposed).toBe(1);
});

test("staging rejects a source with an unexpected task plugin before creating an overlay", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-unpinned-"));
  roots.push(root);
  const fake = join(root, "source");
  await mkdir(join(fake, "plugin/extensions"), { recursive: true });
  await writeFile(join(fake, "package.json"), JSON.stringify({ name: "omo-ai", version: "5.1.164" }));
  await writeFile(join(fake, "plugin/extensions/omo-task.js"), "unexpected");
  await expect(stageOverlay(fake, join(root, "overlay"))).rejects.toThrow("source version or task plugin hash does not match 5.1.164");
  await expect(stat(join(root, "overlay"))).rejects.toMatchObject({ code: "ENOENT" });
});

baselineTest("the guarded patch rejects missing and duplicate anchors", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-anchor-guard-"));
  roots.push(root);
  const stager = await readFile(new URL("./stage.js", import.meta.url), "utf8");
  const probe = join(root, "patch-probe.mjs");
  await writeFile(probe, `${stager}\nexport { patch };\n`);
  const { patch } = await import(pathToFileURL(probe).href);
  const bundle = await readFile(join(source, "plugin/extensions/omo-task.js"), "utf8");
  const anchor = `E=e.runnerFactories??${is164 ? "Ipe" : "Nue"},$=()=>s.modelRegistry()`;
  expect(patch(bundle, version)).toContain("__externalBridge.factories");
  for (const invalid of [bundle.replace(anchor, ""), `${bundle}\n${anchor}`]) {
    expect(() => patch(invalid, version)).toThrow(`OMO ${version} staging anchor missing or ambiguous: ${anchor}`);
  }
});

baselineTest("staging rejects a wrong package version even with the exact task bundle", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-wrong-version-"));
  roots.push(root);
  const fake = join(root, "source");
  await mkdir(join(fake, "plugin/extensions"), { recursive: true });
  await writeFile(join(fake, "package.json"), JSON.stringify({ name: "omo-ai", version: "5.1.84" }));
  await copyFile(join(source, "plugin/extensions/omo-task.js"), join(fake, "plugin/extensions/omo-task.js"));
  const overlay = join(root, "overlay");
  await expect(stageOverlay(fake, overlay)).rejects.toThrow("source version or task plugin hash does not match 5.1.84");
  await expect(stat(overlay)).rejects.toMatchObject({ code: "ENOENT" });
});

for (const linkedParent of ["plugin", "extensions"]) baselineTest(`staging rejects a symlinked ${linkedParent} parent without modifying its target`, async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-stage-symlink-"));
  roots.push(root);
  const fake = join(root, "source");
  const external = join(root, "external");
  const pluginDir = linkedParent === "plugin" ? join(external, "extensions") : external;
  await mkdir(pluginDir, { recursive: true });
  await mkdir(fake);
  await writeFile(join(fake, "package.json"), JSON.stringify({ name: "omo-ai", version }));
  await copyFile(join(source, "plugin/extensions/omo-task.js"), join(pluginDir, "omo-task.js"));
  if (linkedParent === "extensions") await mkdir(join(fake, "plugin"));
  const link = join(fake, linkedParent === "plugin" ? "plugin" : "plugin/extensions");
  await symlink(external, link, process.platform === "win32" ? "junction" : "dir");
  expect((await lstat(link)).isSymbolicLink()).toBe(true);
  expect(await realpath(link)).toBe(await realpath(external));
  const original = await readFile(join(pluginDir, "omo-task.js"));
  const overlay = join(root, "overlay");
  await expect(stageOverlay(fake, overlay)).rejects.toThrow("Source plugin parents must be real directories");
  await expect(lstat(overlay)).rejects.toMatchObject({ code: "ENOENT" });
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
  const { directMode, dagMode, managedSpec } = await nativeProbe();
  const taskDeps = { externalBridge: bridge, agents, omoConfig: config };
  const dag = { executionMode: { externalBridge: bridge, agents, config, autoMode: () => "process" } };
  // The direct and DAG selectors force in-process only for bound routes.
  expect(directMode({ category: "deep-low" }, taskDeps)).toBe("in-process");
  expect(directMode({ category: "ordinary" }, taskDeps)).not.toBe("in-process");
  expect(directMode({ subagentType: "delivery-worker" }, taskDeps)).toBe("in-process");
  expect(directMode({ subagentType: "ordinary" }, taskDeps)).not.toBe("in-process");
  expect(dagMode(dag, { kind: "category", category: "deep-low" })).toEqual({ execution_mode: "in-process" });
  expect(dagMode(dag, { kind: "category", category: "ordinary" })).toEqual({ execution_mode: "process" });
  expect(dagMode(dag, { kind: "agent", agent: "delivery-worker" })).toEqual({ execution_mode: "in-process" });
  expect(dagMode(dag, { kind: "agent", agent: "ordinary" })).toEqual({ execution_mode: "process" });
  // The managed spec carries record.category and applies the stock
  // promptAppend rule, without inventing an agentType.
  const carried = managedSpec({
    record: { task_id: "t1", category: "deep-low", owner: { kind: "task" } },
    spec: { prompt: "hi", depth: 0, parent_session_id: "s", root_session_id: "s" },
    plan: { model: "external-task/external-test", category: "deep-low", promptAppend: "append-text" },
    cwd: "/ws", stateDir: "/state",
  });
  expect(carried.category).toBe("deep-low");
  expect(carried.agentType).toBeUndefined();
  expect(carried.prompt).toBe("hi\n\nappend-text");
  expect(carried.externalTaskPrompt).toBe("hi");
  expect(carried.model).toBe("external-task/external-test");
  const fromRecord = managedSpec({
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

baselineTest("the native category merge never silently falls back or chooses between legacy bindings", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-acp-category-merge-"));
  roots.push(root);
  const manifest = join(root, "manifest.json");
  const { canonicalCategory } = await nativeProbe();
  expect(["deep-low", "deep-high", "deep", "quick"].map(canonicalCategory)).toEqual(["deep", "deep", "deep", "quick"]);
  const legacy = { backend: "external-legacy", model: null };
  const canonical = { backend: "external-canonical", model: null };
  const makeBridge = async (categoryBindings) => {
    await writeFile(manifest, JSON.stringify({ version: 1, categoryBindings, roles: {
      "external-legacy": join(root, "legacy.mjs"), "external-canonical": join(root, "canonical.mjs"),
    } }));
    return createBridge({ env: { OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest }, agents: {},
      config: () => ({}), canonicalCategory, categoryInfo: (name) => ({ known: name === "deep", category: name }) });
  };
  const conflicting = await makeBridge({ "deep-low": legacy, "deep-high": canonical });
  const stock = () => ({ kind: "resolved", plan: { model: "native/default" } });
  expect(conflicting.isExternalCategoryRoute("deep-high")).toBe(true);
  expect(conflicting.planner(stock)({ category: "deep" })).toMatchObject({ kind: "error",
    error: { message: "Ambiguous ACP bindings for category deep; use the canonical category name." } });
  expect(conflicting.planner(stock)({ category: "quick" })).toEqual(stock());
  const explicit = await makeBridge({ "deep-low": legacy, "deep-high": legacy, deep: canonical });
  expect(explicit.planner(stock)({ category: "deep-low" })).toMatchObject({ kind: "resolved",
    plan: { category: "deep", model: "external-task/external-canonical" } });
});

baselineTest("pinned native guards, DAG persistence/dispatch, and presentation carry one-shot ACP models without weakening stock gates", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-acp-stage-model-"));
  roots.push(root);
  const manifest = join(root, "manifest.json");
  await writeFile(manifest, JSON.stringify({
    version: 1,
    roles: { "external-acp": join(root, "adapter.mjs") },
    roleBindings: { explore: { backend: "external-acp", model: null } },
    categoryBindings: { "deep-low": { backend: "external-acp", model: null } },
  }));
  const config = { agents: { "external-acp": {} }, categories: {}, task: { default_execution_mode: "auto" } };
  const agents = { "external-acp": {}, explore: {}, librarian: {} };
  const { canonicalCategory } = await nativeProbe();
  const bridge = createBridge({
    env: { OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest },
    agents, config: () => config, native: {},
    resolve: () => ({}), toPlan: (x) => x,
    canonicalCategory,
  });
  const {
    validateTarget, validateDagNodes, toDagDefinition, toDagRoute, canonicalDagNode,
    dagDispatchSpec, dagRecoverySpec, dagRow, progressView, batchItemDetail, loadProgressDisplay,
  } = await nativeProbe();
  await loadProgressDisplay();

  // Ordinary/builtin guards stay intact unless the target is ACP-routed AND model uses acp:.
  expect(validateTarget({ category: "quick", model: "acp:external-acp/google/gemini-2.5-pro" }, bridge)).toMatchObject({
    kind: "error", error: { code: "category_with_model" },
  });
  expect(validateTarget({ category: "deep", model: "vendor/native" }, bridge)).toMatchObject({
    kind: "error", error: { code: "category_with_model" },
  });
  expect(validateTarget({ subagent_type: "librarian", model: "acp:external-acp/google/gemini-2.5-pro" }, bridge)).toMatchObject({
    kind: "error", error: { code: "agent_with_model" },
  });
  expect(validateTarget({ subagent_type: "explore", model: "vendor/native" }, bridge)).toMatchObject({
    kind: "error", error: { code: "agent_with_model" },
  });
  expect(validateTarget({ category: "deep-low", model: "acp:external-acp/google/gemini-2.5-pro" }, bridge)).toEqual({
    kind: "category", category: "deep",
  });
  expect(validateTarget({ category: "deep", model: "acp:external-acp/google/gemini-2.5-pro" }, bridge)).toEqual({
    kind: "category", category: "deep",
  });
  expect(validateTarget({ subagent_type: "explore", model: "acp:external-acp/google/gemini-2.5-pro" }, bridge)).toEqual({
    kind: "subagent_type", subagentType: "explore",
  });

  // DAG validation, definition, route persistence, fingerprint canonicalization, and both dispatch/recovery builders preserve category+model.
  const catNode = { id: "n1", category: "deep", model: "acp:external-acp/google/gemini-2.5-pro", prompt: "TASK: go\nSTOP WHEN done." };
  const plainCatNode = { id: "n2", category: "deep", prompt: "TASK: go\nSTOP WHEN done." };
  expect(validateDagNodes([catNode, plainCatNode], bridge)).toEqual([]);
  expect(validateDagNodes([{ id: "n3", category: "quick", model: "acp:external-acp/m", prompt: "x" }], bridge))
    .toMatchObject([{ node_id: "n3", code: "category_with_model" }]);
  expect(toDagDefinition({ key: "k", name: "n", nodes: [catNode] }).nodes[0].model).toBe(catNode.model);
  expect(toDagRoute(catNode)).toEqual({ kind: "category", category: "deep", model: catNode.model });
  expect(toDagRoute(plainCatNode)).toEqual({ kind: "category", category: "deep" });
  expect(canonicalDagNode(catNode).route).toEqual({ kind: "category", category: "deep", model: catNode.model });
  expect(canonicalDagNode(plainCatNode).route).toEqual({ kind: "category", category: "deep" });

  const checkpoint = {
    parentSessionId: "p1", rootSessionId: "r1",
    definition: { nodes: [{ id: "n1", effectivePrompt: "go" }] },
    nodes: [{ id: "n1", route: toDagRoute(catNode), execAttempt: 0 }],
  };
  const primarySpec = dagDispatchSpec({
    journal: { snapshot: () => checkpoint },
    definitionNodes: new Map([["n1", { id: "n1", effectivePrompt: "go" }]]),
    executionMode: { externalBridge: bridge, agents, config, autoMode: () => "process" },
  }, "n1");
  expect(primarySpec).toMatchObject({ category: "deep", model: catNode.model, execution_mode: "in-process" });
  const recoverySpec = dagRecoverySpec(checkpoint, "n1", 0);
  expect(recoverySpec).toMatchObject({ category: "deep", model: catNode.model });

  // Presentation: dagRow, progressView, and batchItemDetail carry effective_model.
  const pendingNode = { id: "n1", state: "pending", route: toDagRoute(catNode) };
  expect(dagRow(pendingNode, { taskRecord: () => undefined }, false, [])).toContain(`model:${catNode.model}`);
  const effective = { provider: "agy", model_id: "google/gemini-2.5-pro", display: "agy/google/gemini-2.5-pro", source: "explicit" };
  expect(batchItemDetail({ kind: "category", category: "deep" }, { task_id: "t1", name: "t1", status: "completed", effective_model: effective }))
    .toMatchObject({ effective_model: effective });
  const pv = progressView("t1", { category: "deep", model: "external-task/external-acp/google%2Fgemini-2.5-pro" }, 0, () => 1);
  expect(pv.accept({ type: "external_subagent_model_confirmed", message: { provider: "agy", model: "google/gemini-2.5-pro" } })).toBe(true);
  expect(pv.details().progress.activity).toContain("agy/google/gemini-2.5-pro");
});
