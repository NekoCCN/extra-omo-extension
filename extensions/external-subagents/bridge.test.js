import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBridge, loadExternalManifest, validRoleBinding, validateCategoryBindings, validateRoleBindings } from "./runtime.js";

const roots = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(options = {}) {
  const root = await mkdtemp(join(tmpdir(), "omo-bridge-"));
  roots.push(root);
  const adapter = join(root, "adapter.mjs");
  await writeFile(adapter, `
    import { writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(join(root, "loaded"))}, "yes");
    export const adapterVersion = 1;
    export async function run({prompt, instructions, role, cwd, signal}) {
      if (prompt === "fail") throw new Error("adapter failure");
      if (prompt === "wait") {
        await new Promise(resolve => {
          signal.addEventListener("abort", resolve, {once: true});
          globalThis[Symbol.for(${JSON.stringify(root)})]();
        });
        await import("node:fs/promises").then(fs => fs.writeFile(${JSON.stringify(join(root, "cleaned"))}, "yes"));
        return "cancelled";
      }
      return [role, prompt, instructions, cwd].join("|");
    }
  `);
  const manifest = join(root, "manifest.json");
  await writeFile(manifest, JSON.stringify({
    version: 1, roles: { "external-test": adapter, ...options.extraRoles }, managedModels: options.managedModels, roleBindings: options.roleBindings, categoryBindings: options.categoryBindings, disabledBackends: options.disabledBackends,
  }));
  const native = {
    inProcess: () => ({
      start: async () => "native-start",
      startStaged: async () => "native-staged",
      resume: async () => "native-resume",
    }),
    process: () => ({ start: async () => "native-process" }),
  };
  const agents = { "external-test": { prompt: "policy" }, ...options.agents };
  const config = { agents: { "external-test": {}, ...options.configAgents } };
  const bridge = createBridge({
    env: { OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest, ...options.env },
    agents, config: () => config, native,
    resolve: (role, model) => ({ kind: "resolved", agentType: role, model, instructions: agents[role].prompt }),
    toPlan: (value) => value,
    ...(options.bridge ?? {}),
  });
  return { root, manifest, bridge, config };
}

const spec = { taskId: "task-1", agentType: "external-test", model: "external-task/external-test", prompt: "hello", instructions: "policy", cwd: "/workspace" };
const stock = () => ({ kind: "resolved", plan: { model: "provider/ordinary" } });

test("explicit configured role resolves without a model registry and leaves ordinary routes native", async () => {
  const { bridge } = await fixture();
  const plan = bridge.planner(stock);
  expect(plan({ subagent_type: "external-test" }).plan).toMatchObject({ model: spec.model, agentType: spec.agentType, instructions: "policy" });
  expect(plan({ subagent_type: "ordinary" })).toEqual(stock());
  const runner = bridge.factories.inProcess({});
  expect(await runner.start({ model: "provider/ordinary" })).toBe("native-start");
  expect(await runner.startStaged({ model: "provider/ordinary" })).toBe("native-staged");
  expect(await runner.resume({ model: "provider/ordinary" }, {})).toBe("native-resume");
});

test.each(["mapped manifest", "no manifest"])("unmapped external-looking roles retain native routing with %s", async (mode) => {
  const env = mode === "no manifest" ? { OMO_EXTERNAL_SUBAGENTS_MANIFEST: undefined } : {};
  const { bridge } = await fixture({
    env,
    agents: { "external-review": { model: "provider/ordinary" } },
    configAgents: { "external-review": { model: "provider/ordinary" } },
  });
  const ordinary = { agentType: "external-review", model: "provider/ordinary", prompt: "review" };
  expect(bridge.planner(stock)({ subagent_type: "external-review" })).toEqual(stock());
  expect(bridge.planner(stock)({ subagent_type: "external-review", model: "provider/ordinary" })).toEqual(stock());
  const inProcess = bridge.factories.inProcess({});
  expect(await inProcess.start(ordinary)).toBe("native-start");
  expect(await inProcess.startStaged(ordinary)).toBe("native-staged");
  expect(await inProcess.resume(ordinary, {})).toBe("native-resume");
  expect(await bridge.factories.process({}).start(ordinary)).toBe("native-process");
  expect(bridge.planner(stock)({ subagent_type: "external-review", model: "external-task/external-review" }).kind).toBe("error");
  await expect(inProcess.start({ ...ordinary, model: "external-task/external-review" })).rejects.toThrow();
});

test("refuses explicit models, disabled roles, missing opt-in, restrictions, and reserved model routes", async () => {
  const { bridge, config } = await fixture();
  const plan = bridge.planner(stock);
  expect(plan({ subagent_type: "external-test", model: "vendor/model" }).kind).toBe("error");
  expect(plan({ model: spec.model }).kind).toBe("error");
  expect(plan({ subagent_type: " external-test " }).kind).toBe("error");
  expect(bridge.planner(() => ({ kind: "resolved", plan: { model: spec.model } }))({ category: "ordinary" }).kind).toBe("error");
  config.agents["external-test"].disable = true;
  expect(plan({ subagent_type: "external-test" }).kind).toBe("error");
  config.agents["external-test"] = { tools: { bash: false } };
  expect(plan({ subagent_type: "external-test" }).kind).toBe("error");
  delete config.agents["external-test"];
  expect(plan({ subagent_type: "external-test" }).kind).toBe("error");
  expect(plan({ subagent_type: "external-unknown" })).toEqual(stock());
});

test("staged adapter waits for admission and returns the native outcome", async () => {
  const { bridge, root } = await fixture();
  const staged = await bridge.factories.inProcess({}).startStaged(spec);
  await expect(readFile(join(root, "loaded"))).rejects.toThrow();
  expect(staged.child.lastAssistantText()).toBeUndefined();
  const turn = staged.begin();
  expect(await turn.outcome).toEqual({ status: "completed", finalResponse: "external-test|hello|policy|/workspace" });
  expect(await readFile(join(root, "loaded"), "utf8")).toBe("yes");
  expect(staged.child.lastAssistantText()).toBe("external-test|hello|policy|/workspace");
  await expect(staged.child.steer("next")).rejects.toThrow();
  await expect(staged.child.followUp("next")).rejects.toThrow();
  await staged.child.dispose();
});

test("a managed manifest model reaches its bound adapter, not the native planner", async () => {
  const { bridge, root } = await fixture({ managedModels: { "external-test": "external-gemini" } });
  await writeFile(join(root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export const supportsModelOverride = true;
    export async function open({ modelOverride }) {
      return { run: async ({ prompt }) => [modelOverride, prompt].join(":") };
    }
  `);
  expect(bridge.planner(stock)({ subagent_type: "external-test" }).plan.model).toBe(spec.model);
  const handle = await bridge.factories.inProcess({}).start(spec);
  expect(await handle.waitForOutcome()).toEqual({ status: "completed", finalResponse: "external-gemini:hello" });
  await handle.dispose();
});

test("a managed model cannot silently fall back through an unsupported adapter", async () => {
  const { bridge } = await fixture({ managedModels: { "external-test": "external-gemini" } });
  const handle = await bridge.factories.inProcess({}).start(spec);
  expect(await handle.waitForOutcome()).toMatchObject({
    status: "error", failure: { cause: { code: "ACP_OPTION_REJECTED" } },
  });
  await handle.dispose();
});

test("a positively reported ACP model is confirmed separately from the external route", async () => {
  const { bridge, root } = await fixture();
  await writeFile(join(root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export async function open() {
      return {
        async run({ prompt }) { return "confirmed:" + prompt; },
        effectiveModel: () => ({ provider: "agy", id: "fixture-model" }),
      };
    }
  `);
  // The native planner sentinel is unchanged: record.model stays external-task/*.
  expect(bridge.planner(stock)({ subagent_type: "external-test" }).plan.model).toBe(spec.model);
  const staged = await bridge.factories.inProcess({}).startStaged(spec);
  const events = [];
  staged.child.subscribe(() => { throw new Error("subscriber failed"); });
  staged.child.subscribe((event) => events.push(event));
  expect(staged.child.effectiveModel()).toBeUndefined();
  const turn = staged.begin();
  expect(await turn.outcome).toEqual({ status: "completed", finalResponse: "confirmed:hello" });
  expect(staged.child.effectiveModel()).toEqual({ provider: "agy", id: "fixture-model" });
  expect(events.filter((event) => event.type === "external_subagent_model_confirmed"))
    .toEqual([{ type: "external_subagent_model_confirmed", message: { provider: "agy", model: "fixture-model" } }]);
  // No transcript or token payload travels with the model claim.
  expect(JSON.stringify(events.filter((event) => event.type === "external_subagent_model_confirmed"))).not.toContain("content");
  await staged.child.dispose();
});

test("an unreported ACP model stays unknown without a confirmed event", async () => {
  const { bridge, root } = await fixture();
  await writeFile(join(root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export async function open() {
      return { async run({ prompt }) { return "plain:" + prompt; } };
    }
  `);
  const staged = await bridge.factories.inProcess({}).startStaged(spec);
  const events = [];
  staged.child.subscribe((event) => events.push(event));
  expect(staged.child.effectiveModel()).toBeUndefined();
  expect(await staged.begin().outcome).toEqual({ status: "completed", finalResponse: "plain:hello" });
  expect(staged.child.effectiveModel()).toBeUndefined();
  expect(events.some((event) => event.type === "external_subagent_model_confirmed")).toBe(false);
  await staged.child.dispose();
});

test("an unbounded or invalid ACP model claim is never surfaced", async () => {
  const { bridge, root } = await fixture();
  await writeFile(join(root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export async function open() {
      return {
        async run({ prompt }) { return "plain:" + prompt; },
        effectiveModel: () => ({ provider: "agy", id: "x".repeat(501) }),
      };
    }
  `);
  const staged = await bridge.factories.inProcess({}).startStaged(spec);
  const events = [];
  staged.child.subscribe((event) => events.push(event));
  expect(await staged.begin().outcome).toEqual({ status: "completed", finalResponse: "plain:hello" });
  expect(staged.child.effectiveModel()).toBeUndefined();
  expect(events.some((event) => event.type === "external_subagent_model_confirmed")).toBe(false);
  await staged.child.dispose();
});

test("abort awaits adapter cleanup and resolves as cancelled", async () => {
  const { bridge, root } = await fixture();
  const staged = await bridge.factories.inProcess({}).startStaged({ ...spec, prompt: "wait" });
  const ready = new Promise((resolve) => { globalThis[Symbol.for(root)] = resolve; });
  const turn = staged.begin();
  await ready;
  delete globalThis[Symbol.for(root)];
  await staged.child.abort();
  expect(await turn.outcome).toEqual({ status: "cancelled" });
  expect(await readFile(join(root, "cleaned"), "utf8")).toBe("yes");
});

test("a lost ACP cancel acknowledgement remains visible without exposing peer data", async () => {
  const { bridge, root } = await fixture();
  const key = Symbol.for(root);
  const ready = new Promise((resolve) => { globalThis[key] = resolve; });
  await writeFile(join(root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export async function open() {
      return {
        async run({ signal }) {
          await new Promise((resolve) => {
            signal.addEventListener("abort", resolve, { once: true });
            globalThis[Symbol.for(${JSON.stringify(root)})]();
          });
          throw Object.assign(new Error("private peer diagnostic"), { code: "ACP_CANCEL_UNCONFIRMED" });
        },
      };
    }
  `);
  try {
    const handle = await bridge.factories.inProcess({}).start(spec);
    await ready;
    await handle.abort();
    expect(await handle.waitForOutcome()).toEqual({ status: "cancelled" });
    expect(handle.externalCancellationNote()).toBe(
      "ACP cancellation was not confirmed by the agent; external effects may still have occurred.",
    );
  } finally {
    delete globalThis[key];
  }
});

test("adapter failures have native child-prompt-failed outcome and cannot resume", async () => {
  const { bridge } = await fixture();
  const runner = bridge.factories.inProcess({});
  const child = await runner.start({ ...spec, prompt: "fail" });
  expect(await child.waitForOutcome()).toMatchObject({ status: "error", failure: { kind: "child-prompt-failed", message: "adapter failure" } });
  await expect(runner.resume(spec, {})).rejects.toThrow();
  await expect(bridge.factories.process({}).start(spec)).rejects.toThrow();
  await expect(runner.start({ ...spec, agentType: "external-other" })).rejects.toThrow();
});

test("manifest paths and adapter contract fail closed", async () => {
  const { bridge } = await fixture({ env: { OMO_EXTERNAL_SUBAGENTS_MANIFEST: "relative.json" } });
  expect(bridge.planner(stock)({ subagent_type: "external-test" }).kind).toBe("error");
  expect(bridge.planner(stock)({ subagent_type: "ordinary" })).toEqual(stock());
});

test("aborted staged work never calls the adapter", async () => {
  const { bridge, root } = await fixture();
  const staged = await bridge.factories.inProcess({}).startStaged({ ...spec, prompt: "wait" });
  await staged.child.abort();
  expect(await staged.begin().outcome).toEqual({ status: "cancelled" });
  await expect(readFile(join(root, "loaded"))).rejects.toThrow();
  await expect(readFile(join(root, "cleaned"))).rejects.toThrow();
});

test("aborting during adapter import prevents its run function from executing", async () => {
  const { bridge, root } = await fixture();
  const enteredKey = Symbol.for(`${root}-entered`);
  const gateKey = Symbol.for(`${root}-gate`);
  const entered = new Promise((resolve) => { globalThis[enteredKey] = resolve; });
  let release;
  globalThis[gateKey] = new Promise((resolve) => { release = resolve; });
  await writeFile(join(root, "adapter.mjs"), `
    import { writeFileSync } from "node:fs";
    globalThis[Symbol.for(${JSON.stringify(`${root}-entered`)})]();
    await globalThis[Symbol.for(${JSON.stringify(`${root}-gate`)})];
    export const adapterVersion = 1;
    export async function run() {
      writeFileSync(${JSON.stringify(join(root, "ran"))}, "yes");
      return "done";
    }
  `);
  try {
    const staged = await bridge.factories.inProcess({}).startStaged(spec);
    const turn = staged.begin();
    await entered;
    const aborted = staged.child.abort();
    release();
    await aborted;
    expect(await turn.outcome).toEqual({ status: "cancelled" });
    await expect(readFile(join(root, "ran"))).rejects.toThrow();
  } finally {
    release();
    delete globalThis[enteredKey];
    delete globalThis[gateKey];
  }
});

test("missing adapters, unsupported scopes and malformed contracts are rejected", async () => {
  const { bridge, manifest, root } = await fixture();
  await expect(bridge.factories.inProcess({}).start({ ...spec, kernelTools: [] })).rejects.toThrow();
  await writeFile(manifest, JSON.stringify({ version: 1, roles: {} }));
  const native = { inProcess: () => ({}), process: () => ({}) };
  const common = { agents: { "external-test": {} }, config: () => ({ agents: { "external-test": {} } }), native, resolve: () => ({}), toPlan: (x) => x };
  const missing = createBridge({ ...common, env: { OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest } });
  expect(missing.planner(stock)({ subagent_type: "external-test" })).toEqual(stock());
  const badModule = join(root, "bad.mjs");
  await writeFile(badModule, "export const adapterVersion = 2; export async function run() { return ''; }");
  await writeFile(manifest, JSON.stringify({ version: 1, roles: { "external-test": badModule } }));
  const invalid = createBridge({ ...common, env: { OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest } });
  const child = await invalid.factories.inProcess({}).start(spec);
  expect(await child.waitForOutcome()).toMatchObject({ status: "error", failure: { kind: "child-prompt-failed" } });
});

test("v2 resident adapter delivers live inputs and starts a follow-up turn", async () => {
  const { bridge, root } = await fixture();
  const key = Symbol.for(root);
  let started;
  let finish;
  const ready = new Promise((resolve) => { started = resolve; });
  const pending = new Promise((resolve) => { finish = resolve; });
  const sent = [];
  let disposed = 0;
  globalThis[key] = {
    async open(context) {
      expect(context.signal.aborted).toBe(false);
      return {
        async run({ signal, emit }) {
          expect(signal).not.toBe(context.signal);
          emit({ type: "text", text: "working" });
          started();
          return pending;
        },
        async send(input) { sent.push(input); },
        async followUp({ prompt }) { return `continued:${prompt}`; },
        async dispose() { disposed++; },
      };
    },
  };
  await writeFile(join(root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export const open = globalThis[Symbol.for(${JSON.stringify(root)})].open;
  `);
  try {
    const staged = await bridge.factories.inProcess({}).startStaged(spec);
    const events = [];
    staged.child.subscribe((event) => events.push(event));
    const turn = staged.begin();
    const started = await Promise.race([ready.then(() => true), turn.outcome.then(() => false)]);
    expect(started).toBe(true);
    await staged.child.steer("direction", { clientMessageId: "message-1" });
    await staged.child.followUp("queued");
    expect(sent).toEqual([
      { message: "direction", mode: "steer", clientMessageId: "message-1" },
      { message: "queued", mode: "followUp", clientMessageId: undefined },
    ]);
    finish("final");
    expect(await turn.outcome).toEqual({ status: "completed", finalResponse: "final" });
    expect(events.some((event) => event.type === "external_subagent_progress" && event.text === "working")).toBe(true);
    expect(events.some((event) => event.type === "message_end" && event.message.content[0].text === "final")).toBe(true);
    await staged.child.followUp("again");
    expect(await staged.child.waitForOutcome()).toEqual({ status: "completed", finalResponse: "continued:again" });
    await staged.child.dispose();
    await staged.child.dispose();
    expect(disposed).toBe(1);
  } finally {
    finish("cleanup");
    delete globalThis[key];
  }
});

test("explicit native permissions are rejected before adapter admission", async () => {
  const { bridge } = await fixture({ configAgents: { "external-test": { permission: { bash: "deny" } } } });
  expect(bridge.planner(stock)({ subagent_type: "external-test" }).kind).toBe("error");
});

test("external admission rejects unsupported execution modes", async () => {
  const { bridge } = await fixture();
  expect(bridge.planner(stock)({ subagent_type: "external-test", execution_mode: "process" }).kind).toBe("error");
  expect(bridge.planner(stock)({ subagent_type: "external-test", execution_mode: "unknown" }).kind).toBe("error");
});

test("explicit in-process role overrides a process global default", async () => {
  const { bridge, config } = await fixture({ configAgents: { "external-test": { execution_mode: "in-process" } } });
  config.task = { default_execution_mode: "process" };
  expect(bridge.planner(stock)({ subagent_type: "external-test" }).kind).toBe("resolved");
});

test("workflow routing uses the bridge manifest snapshot", async () => {
  const { bridge, manifest } = await fixture();
  await writeFile(manifest, "{ invalid");
  expect(bridge.isExternalRoute("external-test")).toBe(true);
  expect(bridge.isExternalRoute("ordinary")).toBe(false);
  expect(bridge.planner(stock)({ subagent_type: "external-test" }).kind).toBe("resolved");
  const bad = await fixture({ env: { OMO_EXTERNAL_SUBAGENTS_MANIFEST: "relative.json" } });
  expect(bad.bridge.isExternalRoute("external-test")).toBe(true);
  expect(bad.bridge.planner(stock)({ subagent_type: "external-test" }).kind).toBe("error");
  expect(bad.bridge.planner(stock)({ subagent_type: "ordinary" })).toEqual(stock());
});

test("a failing progress subscriber cannot change the adapter outcome", async () => {
  const { bridge, root } = await fixture();
  await writeFile(join(root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export async function open() {
      return { async run({ emit }) { emit({type:"text",text:"working"}); return "final"; } };
    }
  `);
  const staged = await bridge.factories.inProcess({}).startStaged(spec);
  const events = [];
  staged.child.subscribe(() => { throw new Error("subscriber failed"); });
  staged.child.subscribe((event) => events.push(event));
  expect(await staged.begin().outcome).toEqual({ status: "completed", finalResponse: "final" });
  expect(events.map((event) => event.type)).toEqual(["external_subagent_progress", "message_end"]);
  await staged.child.dispose();
});

test("a failing diagnostic reporter cannot change the adapter outcome", async () => {
  const { bridge, root } = await fixture();
  await writeFile(join(root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export async function open() {
      return { async run({ emit }) { emit({type:"text",text:"working"}); return "final"; } };
    }
  `);
  const staged = await bridge.factories.inProcess({}).startStaged(spec);
  staged.child.subscribe(() => { throw new Error("subscriber failed"); });
  const report = console.error;
  try {
    console.error = () => { throw new Error("diagnostic reporter failed"); };
    expect(await staged.begin().outcome).toEqual({ status: "completed", finalResponse: "final" });
  } finally {
    console.error = report;
    await staged.child.dispose();
  }
});

test("a previous turn cannot emit progress during a later turn", async () => {
  const { bridge, root } = await fixture();
  const key = Symbol.for(root);
  let oldEmit;
  let followStarted;
  let finish;
  const ready = new Promise((resolve) => { followStarted = resolve; });
  const pending = new Promise((resolve) => { finish = resolve; });
  globalThis[key] = {
    async open() {
      return {
        async run({ emit }) { oldEmit = emit; return "first"; },
        async followUp({ emit }) { emit({ type: "text", text: "current" }); followStarted(); return pending; },
      };
    },
  };
  await writeFile(join(root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export const open = globalThis[Symbol.for(${JSON.stringify(root)})].open;
  `);
  try {
    const staged = await bridge.factories.inProcess({}).startStaged(spec);
    const events = [];
    staged.child.subscribe((event) => events.push(event));
    expect(await staged.begin().outcome).toEqual({ status: "completed", finalResponse: "first" });
    await staged.child.followUp("next");
    await ready;
    oldEmit({ type: "text", text: "stale" });
    finish("second");
    expect(await staged.child.waitForOutcome()).toEqual({ status: "completed", finalResponse: "second" });
    expect(events.filter((event) => event.type === "external_subagent_progress").map((event) => event.text)).toEqual(["current"]);
    await staged.child.dispose();
  } finally {
    finish("cleanup");
    delete globalThis[key];
  }
});

test("ACP tool progress is deduplicated and resets for a new resident turn", async () => {
  const { bridge, root } = await fixture();
  const toolCallId = "tool-0123456789abcdefabcdef01-1";
  await writeFile(join(root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export async function open() {
      const activity = { type: "tool", toolCallId: ${JSON.stringify(toolCallId)}, name: "custom_csv_probe" };
      return {
        async run({ emit }) {
          emit({ ...activity, status: "pending", title: "Reading /private/report", rawInput: "private" });
          emit({ ...activity, status: "pending", rawInput: "changed private" });
          emit({ ...activity, status: "in_progress" });
          emit({ ...activity, status: "completed" });
          emit({ ...activity, status: "in_progress" });
          emit({ ...activity, status: "completed", summary: "1 text block", rawOutput: "private" });
          emit({ ...activity, status: "completed", summary: "1 text block" });
          return "first";
        },
        async followUp({ emit }) {
          emit({ ...activity, name: undefined, kind: "read", status: "in_progress" });
          return "second";
        },
      };
    }
  `);
  const staged = await bridge.factories.inProcess({}).startStaged(spec);
  const tools = [];
  staged.child.subscribe((event) => { if (event.type.startsWith("tool_execution_")) tools.push(event); });
  expect(await staged.begin().outcome).toEqual({ status: "completed", finalResponse: "first" });
  await staged.child.followUp("next");
  expect(await staged.child.waitForOutcome()).toEqual({ status: "completed", finalResponse: "second" });
  expect(tools.map(({ type, status, toolName, toolCallId: id, isError }) => [type, status, toolName, id, isError])).toEqual([
    ["tool_execution_start", "pending", "custom_csv_probe", toolCallId, undefined],
    ["tool_execution_update", "in_progress", "custom_csv_probe", toolCallId, undefined],
    ["tool_execution_end", "completed", "custom_csv_probe", toolCallId, false],
    ["tool_execution_start", "in_progress", "acp-tool", toolCallId, undefined],
  ]);
  expect(tools[3].summary).toBeUndefined();
  expect(tools[0].args).toEqual({});
  expect(tools[1].partialResult?.content).toEqual([]);
  expect(tools[2].result?.content).toEqual([]);
  expect(JSON.stringify(tools)).not.toMatch(/private|rawInput|rawOutput/);
  await staged.child.dispose();
});

test("ACP wire actions use stock event names without losing original identity", async () => {
  const { bridge, root } = await fixture();
  await writeFile(join(root, "adapter.mjs"), `
    import { createToolProjection } from ${JSON.stringify(new URL("./acp/tool-events.js", import.meta.url).href)};
    export const adapterVersion = 2;
    export async function open() {
      return { async run({ emit }) {
        const project = createToolProjection();
        const tool = (sessionUpdate, toolCallId, update) => {
          const event = project({ sessionUpdate, toolCallId, ...update });
          if (event) emit(event);
        };
        tool("tool_call", "peer-read", { name: "read_file", kind: "read", status: "pending" });
        tool("tool_call_update", "peer-read", { status: "in_progress" });
        tool("tool_call_update", "peer-read", { status: "completed" });
        tool("tool_call", "peer-write", { name: "write_file", kind: "edit", status: "failed" });
        tool("tool_call", "peer-custom", { name: "custom_csv_probe", kind: "read", status: "completed" });
        tool("tool_call", "peer-conflict", { name: "read_file", kind: "search", status: "completed" });
        tool("tool_call", "peer-command", { name: "run_command", kind: "execute", status: "completed" });
        tool("tool_call", "peer-not-command", { name: "run_command", kind: "read", status: "completed" });
        tool("tool_call", "peer-edit", { name: "edit_file", kind: "edit", status: "in_progress" });
        tool("tool_call_update", "peer-edit", { status: "in_progress", content: [{ type: "diff", path: "/private/file" }] });
        tool("tool_call_update", "peer-edit", { status: "completed", rawInput: { path: "/private/file" }, rawOutput: "private" });
        tool("tool_call", "peer-unnamed-read", { title: "Read /private/vendor-file", kind: "read", status: "pending",
          locations: [{ path: "/private/vendor-file" }], rawInput: { file_path: "/private/vendor-file" } });
        tool("tool_call_update", "peer-unnamed-read", { status: "completed" });
        tool("tool_call", "peer-ambiguous-read", { title: "Read /private/vendor-file", kind: "other", status: "completed" });
        for (const [name, kind] of [["view_file", "read"], ["write_to_file", "edit"], ["replace_file_content", "edit"],
          ["search_web", "search"], ["search_web", "read"], ["call_mcp_tool", "execute"], ["manage_task", "other"]]) {
          tool("tool_call", "peer-extra-" + name + "-" + kind, { name, kind, status: "completed" });
        }
        return "done";
      }};
    }
  `);
  const staged = await bridge.factories.inProcess({}).startStaged(spec);
  const events = [];
  staged.child.subscribe((event) => { if (event.type.startsWith("tool_execution_")) events.push(event); });
  expect(await staged.begin().outcome).toEqual({ status: "completed", finalResponse: "done" });
  expect(events.map(({ type, toolName, externalToolName, status, isError }) => [type, toolName, externalToolName, status, isError])).toEqual([
    ["tool_execution_start", "read", "read_file", "pending", undefined],
    ["tool_execution_update", "read", "read_file", "in_progress", undefined],
    ["tool_execution_end", "read", "read_file", "completed", false],
    ["tool_execution_start", "write", "write_file", "failed", undefined],
    ["tool_execution_end", "write", "write_file", "failed", true],
    ["tool_execution_start", "custom_csv_probe", undefined, "completed", undefined],
    ["tool_execution_end", "custom_csv_probe", undefined, "completed", false],
    ["tool_execution_start", "read_file", undefined, "completed", undefined],
    ["tool_execution_end", "read_file", undefined, "completed", false],
    ["tool_execution_start", "bash", "run_command", "completed", undefined],
    ["tool_execution_end", "bash", "run_command", "completed", false],
    ["tool_execution_start", "run_command", undefined, "completed", undefined],
    ["tool_execution_end", "run_command", undefined, "completed", false],
    ["tool_execution_start", "edit", "edit_file", "in_progress", undefined],
    ["tool_execution_update", "edit", "edit_file", "in_progress", undefined],
    ["tool_execution_end", "edit", "edit_file", "completed", false],
    ["tool_execution_start", "read", undefined, "pending", undefined],
    ["tool_execution_end", "read", undefined, "completed", false],
    ["tool_execution_start", "acp-tool", undefined, "completed", undefined],
    ["tool_execution_end", "acp-tool", undefined, "completed", false],
    ...[["read", "view_file"], ["write", "write_to_file"], ["edit", "replace_file_content"], ["web_search", "search_web"],
      ["search_web", undefined], ["call_mcp_tool", undefined], ["manage_task", undefined]].flatMap(([name, original]) => [
      ["tool_execution_start", name, original, "completed", undefined],
      ["tool_execution_end", name, original, "completed", false],
    ]),
  ]);
  const ids = events.map(({ toolCallId }) => toolCallId);
  expect(ids.every((id) => /^tool-[a-f\d]{24}-[1-9]\d*$/u.test(id))).toBe(true);
  expect(new Set(ids).size).toBe(16);
  expect(ids.slice(0, 3)).toEqual(Array(3).fill(ids[0]));
  expect(ids.slice(3, 5)).toEqual(Array(2).fill(ids[3]));
  expect(ids.slice(5, 7)).toEqual(Array(2).fill(ids[5]));
  expect(ids.slice(7, 9)).toEqual(Array(2).fill(ids[7]));
  expect(ids.slice(9, 11)).toEqual(Array(2).fill(ids[9]));
  expect(ids.slice(11, 13)).toEqual(Array(2).fill(ids[11]));
  expect(ids.slice(13, 16)).toEqual(Array(3).fill(ids[13]));
  expect(ids.slice(16, 18)).toEqual(Array(2).fill(ids[16]));
  expect(ids.slice(18, 20)).toEqual(Array(2).fill(ids[18]));
  expect(events[14].partialResult?.content).toEqual([{ type: "text", text: "1 diff" }]);
  expect(events[15].result?.content).toEqual([{ type: "text", text: "1 diff" }]);
  expect(events[15].result?.details).toMatchObject({ source: "acp", originalToolName: "edit_file", status: "completed" });
  expect(JSON.stringify(events)).not.toMatch(/peer-|private|rawInput|rawOutput/);
  await staged.child.dispose();
});

test("unstructured adapter messages cannot introduce native tool progress", async () => {
  const { bridge, root } = await fixture();
  await writeFile(join(root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export async function open() {
      return { async run({ emit }) {
        emit({ type: "tool_execution_end", toolName: "bash", status: "completed" });
        emit({ type: "tool", toolCallId: "unknown", name: "bash", status: "completed" });
        emit({ type: "text", text: 'tool: bash' });
        return "tool: bash";
      }};
    }
  `);
  const staged = await bridge.factories.inProcess({}).startStaged(spec);
  const events = [];
  staged.child.subscribe((event) => events.push(event.type));
  expect(await staged.begin().outcome).toEqual({ status: "completed", finalResponse: "tool: bash" });
  expect(events).toEqual(["external_subagent_progress", "message_end"]);
  await staged.child.dispose();
});

test("v2 refuses empty final output", async () => {
  const { bridge, root } = await fixture();
  await writeFile(join(root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export async function open() { return { run: async () => " " }; }
  `);
  const child = await bridge.factories.inProcess({}).start(spec);
  expect(await child.waitForOutcome()).toMatchObject({ status: "error", failure: { kind: "child-prompt-failed" } });
  await child.dispose();
});

test("a failed ACP turn cannot be revived as a resident follow-up", async () => {
  const { bridge, root } = await fixture();
  await writeFile(join(root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export async function open() {
      return {
        async run() { throw Object.assign(new Error("[ACP_AUTH_REQUIRED] backend=agy stage=prompt: Sign in to the external backend."), { code: "ACP_AUTH_REQUIRED" }); },
        async followUp() { return "must not run"; },
      };
    }
  `);
  const child = await bridge.factories.inProcess({}).start(spec);
  try {
    expect(await child.waitForOutcome()).toMatchObject({
      status: "error", failure: { message: expect.stringContaining("[ACP_AUTH_REQUIRED]") },
    });
    expect(child.externalCanFollowUp()).toBe(false);
    await expect(child.followUp("do not replay")).rejects.toThrow(/cannot start a follow-up/);
  } finally {
    await child.dispose();
  }
});

test("v2 cancellation waits for turn cleanup and disposes once", async () => {
  const { bridge, root } = await fixture();
  const key = Symbol.for(root);
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  let release;
  const cleanup = new Promise((resolve) => { release = resolve; });
  let disposed = 0;
  globalThis[key] = {
    async open({ signal: lifetime }) {
      return {
        async run({ signal }) {
          await new Promise((resolve) => {
            signal.addEventListener("abort", resolve, { once: true });
            started();
          });
          expect(lifetime.aborted).toBe(true);
          await cleanup;
          return "cancelled";
        },
        dispose() { disposed++; },
      };
    },
  };
  await writeFile(join(root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export const open = globalThis[Symbol.for(${JSON.stringify(root)})].open;
  `);
  try {
    const staged = await bridge.factories.inProcess({}).startStaged(spec);
    const result = staged.begin().outcome;
    expect(await Promise.race([ready.then(() => true), result.then(() => false)])).toBe(true);
    const stopping = staged.child.abort();
    expect(disposed).toBe(0);
    release();
    await stopping;
    expect(await result).toEqual({ status: "cancelled" });
    await staged.child.dispose();
    expect(disposed).toBe(1);
    await expect(staged.child.followUp("late")).rejects.toThrow();
  } finally {
    release();
    delete globalThis[key];
  }
});

test("a delivery scheduled before disposal cannot invoke the adapter afterward", async () => {
  const { bridge, root } = await fixture();
  const key = Symbol.for(root);
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  let deliveries = 0;
  globalThis[key] = {
    async open() {
      return {
        async run({ signal }) {
          await new Promise((resolve) => {
            signal.addEventListener("abort", resolve, { once: true });
            started();
          });
          return "cancelled";
        },
        async send() { deliveries++; },
      };
    },
  };
  await writeFile(join(root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export const open = globalThis[Symbol.for(${JSON.stringify(root)})].open;
  `);
  try {
    const staged = await bridge.factories.inProcess({}).startStaged(spec);
    const result = staged.begin().outcome;
    expect(await Promise.race([ready.then(() => true), result.then(() => false)])).toBe(true);
    const delivery = staged.child.steer("late");
    const stopped = staged.child.dispose();
    await expect(delivery).rejects.toThrow();
    await stopped;
    expect(deliveries).toBe(0);
    expect(await result).toEqual({ status: "cancelled" });
  } finally {
    delete globalThis[key];
  }
});

const boundSpec = { taskId: "task-1", agentType: "delivery-worker", model: "external-task/external-test", prompt: "hello", instructions: "native policy", cwd: "/workspace" };

async function boundFixture(extra = {}) {
  return fixture({
    roleBindings: { "delivery-worker": { backend: "external-test", model: null } },
    agents: { "delivery-worker": { prompt: "native policy" } },
    configAgents: { "delivery-worker": {} },
    ...extra,
  });
}

test("a bound native role preserves original identity and instructions through its backend adapter", async () => {
  const { bridge } = await boundFixture();
  const plan = bridge.planner(stock);
  expect(plan({ subagent_type: "delivery-worker" }).plan).toMatchObject({
    model: "external-task/external-test", agentType: "delivery-worker", instructions: "native policy",
  });
  expect(bridge.isExternalRoute("delivery-worker")).toBe(true);
  expect(bridge.isExternalRoute("ordinary")).toBe(false);
  const handle = await bridge.factories.inProcess({}).start(boundSpec);
  expect(await handle.waitForOutcome()).toEqual({ status: "completed", finalResponse: "delivery-worker|hello|native policy|/workspace" });
  await handle.dispose();
  expect(plan({ subagent_type: "external-test" }).plan).toMatchObject({ model: spec.model, agentType: spec.agentType });
  expect(plan({ subagent_type: "ordinary" })).toEqual(stock());
  expect(plan({ category: "delivery-worker" })).toEqual(stock());
});

test("a bound model is independent of the backend managed model", async () => {
  const bound = await fixture({
    managedModels: { "external-test": "external-gemini" },
    roleBindings: { "delivery-worker": { backend: "external-test", model: "bound-model" } },
    agents: { "delivery-worker": { prompt: "native policy" } },
    configAgents: { "delivery-worker": {} },
  });
  await writeFile(join(bound.root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export const supportsModelOverride = true;
    export async function open({ modelOverride }) { return { run: async ({ prompt }) => [modelOverride, prompt].join(":") }; }
  `);
  const handle = await bound.bridge.factories.inProcess({}).start(boundSpec);
  expect(await handle.waitForOutcome()).toEqual({ status: "completed", finalResponse: "bound-model:hello" });
  await handle.dispose();
  const fallback = await boundFixture({ managedModels: { "external-test": "external-gemini" } });
  await writeFile(join(fallback.root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export const supportsModelOverride = true;
    export async function open({ modelOverride }) { return { run: async ({ prompt }) => [modelOverride ?? "adapter-default", prompt].join(":") }; }
  `);
  const fallbackHandle = await fallback.bridge.factories.inProcess({}).start(boundSpec);
  expect(await fallbackHandle.waitForOutcome()).toEqual({ status: "completed", finalResponse: "adapter-default:hello" });
  await fallbackHandle.dispose();
});

test("bound roles reject explicit models and unsupported restrictions like direct roles", async () => {
  const { bridge, config } = await boundFixture();
  const plan = bridge.planner(stock);
  expect(plan({ subagent_type: "delivery-worker", model: "vendor/model" }).kind).toBe("error");
  expect(plan({ subagent_type: "delivery-worker", model: "external-task/external-test" }).kind).toBe("error");
  config.agents["delivery-worker"].disable = true;
  expect(plan({ subagent_type: "delivery-worker" }).kind).toBe("error");
  config.agents["delivery-worker"] = { tools: { bash: false } };
  expect(plan({ subagent_type: "delivery-worker" }).kind).toBe("error");
  config.agents["delivery-worker"] = { permission: { bash: "deny" } };
  expect(plan({ subagent_type: "delivery-worker" }).kind).toBe("error");
  config.agents["delivery-worker"] = { execution_mode: "process" };
  expect(plan({ subagent_type: "delivery-worker" }).kind).toBe("error");
  // No config entry is needed: the loaded agent registry alone enables
  // a stock synthesized agent (config entries are optional overrides).
  delete config.agents["delivery-worker"];
  expect(plan({ subagent_type: "delivery-worker" }).kind).toBe("resolved");
  const runner = bridge.factories.inProcess({});
  await expect(runner.start({ ...boundSpec, model: "provider/ordinary" })).rejects.toThrow();
  await expect(runner.start({ ...boundSpec, model: "external-task/other" })).rejects.toThrow();
  await expect(runner.start({ ...boundSpec, toolAllowlist: [] })).rejects.toThrow();
  await expect(bridge.factories.process({}).start(boundSpec)).rejects.toThrow();
});

test("a stock synthesized agent binds with only the loaded registry and no config entry", async () => {
  const { bridge } = await fixture({
    roleBindings: { "delivery-worker": { backend: "external-test", model: null } },
    agents: { "delivery-worker": { prompt: "native policy" } },
    // No configAgents entry: simulates a stock synthesized agent.
  });
  const plan = bridge.planner(stock);
  expect(plan({ subagent_type: "delivery-worker" }).plan).toMatchObject({
    model: "external-task/external-test", agentType: "delivery-worker", instructions: "native policy",
  });
  const handle = await bridge.factories.inProcess({}).start(boundSpec);
  expect(await handle.waitForOutcome()).toEqual({ status: "completed", finalResponse: "delivery-worker|hello|native policy|/workspace" });
  await handle.dispose();
});

test.each(["technical-lead", "plan-reviewer", "astra-reviewer"])("previously protected role %s can be bound when explicitly enabled", async (role) => {
  const { bridge } = await fixture({
    roleBindings: { [role]: { backend: "external-test", model: null } },
    agents: { [role]: { prompt: "native policy" } },
    configAgents: { [role]: {} },
  });
  const plan = bridge.planner(stock);
  expect(plan({ subagent_type: role }).plan).toMatchObject({
    model: "external-task/external-test", agentType: role, instructions: "native policy",
  });
  // Genuine constraints remain: an explicit model is still rejected.
  expect(plan({ subagent_type: role, model: "parent/model" }).kind).toBe("error");
  const handle = await bridge.factories.inProcess({}).start({
    taskId: "task-1", agentType: role, model: "external-task/external-test", prompt: "hello", instructions: "native policy", cwd: "/workspace",
  });
  expect(await handle.waitForOutcome()).toEqual({ status: "completed", finalResponse: `${role}|hello|native policy|/workspace` });
  await handle.dispose();
});

test("only bound roles receive the first-turn instruction capability flag", async () => {
  const key = Symbol.for("capability-flag");
  globalThis[key] = { contexts: [] };
  const { bridge, root } = await boundFixture();
  await writeFile(join(root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export async function open(context) { globalThis[Symbol.for("capability-flag")].contexts.push(context); return { run: async ({ prompt }) => prompt }; }
  `);
  try {
    const boundChild = await bridge.factories.inProcess({}).start(boundSpec);
    expect(await boundChild.waitForOutcome()).toEqual({ status: "completed", finalResponse: "hello" });
    await boundChild.dispose();
    const directChild = await bridge.factories.inProcess({}).start(spec);
    expect(await directChild.waitForOutcome()).toEqual({ status: "completed", finalResponse: "hello" });
    await directChild.dispose();
    expect(globalThis[key].contexts[0]).toMatchObject({
      role: "delivery-worker", instructions: "native policy", allowFirstTurnInstructionPrefix: true,
    });
    expect(globalThis[key].contexts[1]).toMatchObject({ role: "external-test" });
    expect(globalThis[key].contexts[1].allowFirstTurnInstructionPrefix).toBeUndefined();
  } finally {
    delete globalThis[key];
  }
});

test("role binding validation accepts prescribed bindings and clones them", () => {
  const roles = { "external-test": "/abs/adapter.mjs" };
  expect(validRoleBinding({ backend: "external-test", model: null }, roles)).toBe(true);
  expect(validRoleBinding({ backend: "external-test", model: "gemini-4-neon" }, roles)).toBe(true);
  const input = { "delivery-worker": { backend: "external-test", model: "gemini-4-neon" } };
  const copy = validateRoleBindings(input, roles);
  expect(copy).toEqual(input);
  expect(copy).not.toBe(input);
  expect(copy["delivery-worker"]).not.toBe(input["delivery-worker"]);
  expect(validateRoleBindings(undefined, roles)).toEqual({});
});

test.each([
  { label: "backend not mapped", bindings: { "delivery-worker": { backend: "external-unknown", model: null } } },
  { label: "backend is a module path", bindings: { "delivery-worker": { backend: "/abs/adapter.mjs", model: null } } },
  { label: "backend chains to a native role", bindings: { "delivery-worker": { backend: "explore", model: null } } },
  { label: "backend chains to another binding", bindings: { "delivery-worker": { backend: "explore", model: null }, "explore": { backend: "external-test", model: null } } },
  { label: "extra binding field", bindings: { "delivery-worker": { backend: "external-test", model: null, thinking: "high" } } },
  { label: "missing binding model", bindings: { "delivery-worker": { backend: "external-test" } } },
  { label: "invalid binding model", bindings: { "delivery-worker": { backend: "external-test", model: "bad model" } } },
  { label: "external namespace collision", bindings: { "external-test": { backend: "external-test", model: null } } },
  { label: "role namespace collision", bindings: { "external-test": { backend: "external-test", model: null } } },
  { label: "invalid role name", bindings: { "bad\nname": { backend: "external-test", model: null } } },
  { label: "bindings are not an object", bindings: ["delivery-worker"] },
])("role binding validation rejects $label", ({ bindings }) => {
  const roles = { "external-test": "/abs/adapter.mjs" };
  expect(() => validateRoleBindings(bindings, roles)).toThrow();
  expect(validRoleBinding(null, roles)).toBe(false);
  expect(validRoleBinding({ backend: "external-test", model: null, extra: 1 }, roles)).toBe(false);
});

test("the manifest exposes validated role bindings and rejects conflicts", async () => {
  const { root, manifest } = await boundFixture();
  const loaded = loadExternalManifest({ OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest });
  expect(loaded.roleBindings).toEqual({ "delivery-worker": { backend: "external-test", model: null } });
  await writeFile(manifest, JSON.stringify({
    version: 1, roles: { "external-test": join(root, "adapter.mjs") },
    roleBindings: { "delivery-worker": { backend: "external-unknown", model: null } },
  }));
  expect(() => loadExternalManifest({ OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest })).toThrow();
  const bad = createBridge({
    env: { OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest },
    agents: { "external-test": {}, "delivery-worker": {} },
    config: () => ({ agents: { "external-test": {}, "delivery-worker": {} } }),
    native: { inProcess: () => ({}), process: () => ({}) },
    resolve: () => ({}), toPlan: (value) => value,
  });
  expect(bad.planner(stock)({ subagent_type: "external-test" }).kind).toBe("error");
});

const categorySpec = { taskId: "task-1", category: "deep-low", model: "external-task/external-test", prompt: "hello", cwd: "/workspace" };
const stockCategoryUnavailable = () => ({ kind: "error", error: { code: "model_unavailable", message: 'No available model for category "deep-low"', category: "deep-low" } });
const stockCategoryResolved = () => ({ kind: "resolved", plan: {
  model: "provider/native", category: "deep-low", promptAppend: "stock append",
  resolved_model: { source: "category", provider: "provider", model_id: "native", display: "provider/native" },
} });

async function categoryFixture(extra = {}) {
  return fixture({
    categoryBindings: { "deep-low": { backend: "external-test", model: null } },
    bridge: { categoryInfo: (name, cfg) => (name === "deep-low"
      ? { known: true, disabled: cfg?.categories?.[name]?.disable === true, category: name, promptAppend: "stock append" }
      : { known: false, category: name }) },
    ...extra,
  });
}

test("a bound builtin category needs no config object and runs without a native model", async () => {
  const { bridge } = await categoryFixture();
  expect(bridge.isExternalCategoryRoute("deep-low")).toBe(true);
  expect(bridge.isExternalCategoryRoute("ordinary")).toBe(false);
  expect(bridge.isExternalRoute("deep-low")).toBe(false);
  const plan = bridge.planner(stockCategoryUnavailable);
  expect(plan({ category: "deep-low" })).toEqual({
    kind: "resolved",
    plan: { model: "external-task/external-test", category: "deep-low", agentExecutionMode: "in-process", promptAppend: "stock append" },
  });
  const handle = await bridge.factories.inProcess({}).start(categorySpec);
  expect(await handle.waitForOutcome()).toEqual({ status: "completed", finalResponse: "deep-low|hello||/workspace" });
  await handle.dispose();
});

test("role and category bindings replace null Thinking with omission and limit IDs to the portable grammar", () => {
  const roles = { "external-test": "/abs/adapter.mjs" };
  const binding = { backend: "external-test", model: "vendor/model" };
  for (const validate of [validateRoleBindings, validateCategoryBindings]) {
    expect(validate({ native: { ...binding, reasoning: null } }, roles)).toEqual({ native: binding });
    expect(validate({ native: { ...binding, reasoning: "XH_0.1-ok" } }, roles)).toEqual({
      native: { ...binding, reasoning: "XH_0.1-ok" },
    });
  }
  expect(validRoleBinding({ ...binding, reasoning: "a".repeat(64) }, roles)).toBe(true);
  for (const reasoning of ["", "a\n", ".a", "a/b", "中", "a".repeat(65), true]) {
    expect(validRoleBinding({ ...binding, reasoning }, roles)).toBe(false);
  }
  expect(validRoleBinding({ ...binding, model: null, reasoning: "a" }, roles)).toBe(false);
});

test.each([
  ["role", true, "medium"],
  ["category", true, "medium"],
  ["category", "true", "medium"],
  ["role", false, null],
])("dispatch passes only an opted-in, explicit Thinking override (%s, %j, %j)", async (kind, capability, reasoning) => {
  const binding = { backend: "external-test", model: "picked", reasoning };
  const { bridge, root } = kind === "role"
    ? await boundFixture({ roleBindings: { "delivery-worker": binding } })
    : await categoryFixture({ categoryBindings: { "deep-low": binding } });
  await writeFile(join(root, "adapter.mjs"), `
    export const adapterVersion = 2;
    export const supportsModelOverride = true;
    export const supportsReasoningOverride = ${JSON.stringify(capability)};
    export async function open(context) {
      if (supportsReasoningOverride === "true") throw new Error("must not open");
      return { run: async () => [context.modelOverride,
        Object.hasOwn(context, "reasoningOverride") ? context.reasoningOverride : "omitted"].join(":") };
    }
  `);
  const handle = await bridge.factories.inProcess({}).start(kind === "role" ? boundSpec : categorySpec);
  try {
    if (capability === "true") {
      expect(await handle.waitForOutcome()).toMatchObject({
        status: "error", failure: { cause: { code: "ACP_OPTION_REJECTED" } },
      });
    } else {
      expect(await handle.waitForOutcome()).toEqual({ status: "completed", finalResponse: `picked:${reasoning ?? "omitted"}` });
    }
  } finally {
    await handle.dispose();
  }
});

test("a bound category never calls the stock planner when native info is available", async () => {
  const { bridge, config } = await categoryFixture();
  let calls = 0;
  const countingStock = () => { calls++; return stockCategoryResolved(); };
  const result = bridge.planner(countingStock)({ category: "deep-low" });
  expect(calls).toBe(0);
  expect(result).toMatchObject({ kind: "resolved", plan: { category: "deep-low", promptAppend: "stock append" } });
  // Unknown and disabled categories are decided by native info, not stock.
  expect(bridge.planner(countingStock)({ category: "deep-low" }).kind).toBe("resolved");
  config.categories = { "deep-low": { disable: true } };
  expect(bridge.planner(countingStock)({ category: "deep-low" }).kind).toBe("error");
  expect(calls).toBe(0);
});

test("a stock-resolved bound category keeps promptAppend and drops the native resolved model", async () => {
  // No categoryInfo here: exercises the runtime-only stock fallback.
  const { bridge } = await fixture({
    categoryBindings: { "deep-low": { backend: "external-test", model: null } },
    bridge: { categoryPromptAppend: () => "stock append" },
  });
  const result = bridge.planner(stockCategoryResolved)({ category: "deep-low" });
  expect(result).toEqual({
    kind: "resolved",
    plan: { model: "external-task/external-test", category: "deep-low", agentExecutionMode: "in-process", promptAppend: "stock append" },
  });
  expect(result.plan).not.toHaveProperty("resolved_model");
  expect(result.plan).not.toHaveProperty("agentType");
});

test("bound category does not override stock unknown or disabled results", async () => {
  // Runtime-only fallback (no categoryInfo): stock gates still win.
  const { bridge, config } = await fixture({
    categoryBindings: { "deep-low": { backend: "external-test", model: null } },
    bridge: { categoryPromptAppend: () => "stock append" },
  });
  for (const error of [{ code: "unknown_target", message: "not found" }, { code: "category_disabled", message: "disabled" }]) {
    const stockError = () => ({ kind: "error", error });
    expect(bridge.planner(stockError)({ category: "deep-low" })).toEqual({ kind: "error", error });
  }
  config.categories = { "deep-low": { disable: true } };
  expect(bridge.planner(stockCategoryUnavailable)({ category: "deep-low" }).kind).toBe("error");
});

test("unbound categories stay native and bound categories reject explicit models and process mode", async () => {
  const { bridge } = await categoryFixture();
  expect(bridge.planner(stockCategoryResolved)({ category: "ordinary" })).toEqual(stockCategoryResolved());
  const plan = bridge.planner(stockCategoryUnavailable);
  expect(plan({ category: "deep-low", model: "vendor/model" }).kind).toBe("error");
  expect(plan({ category: "deep-low", execution_mode: "process" }).kind).toBe("error");
  const runner = bridge.factories.inProcess({});
  await expect(runner.start({ ...categorySpec, model: "provider/native" })).rejects.toThrow();
  await expect(bridge.factories.process({}).start(categorySpec)).rejects.toThrow();
});

test("category and role bindings with equal keys stay disjoint", async () => {
  const { bridge } = await fixture({
    roleBindings: { "shared-name": { backend: "external-test", model: null } },
    categoryBindings: { "shared-name": { backend: "external-test", model: null } },
    agents: { "shared-name": { prompt: "native policy" } },
    configAgents: { "shared-name": {} },
    bridge: { categoryPromptAppend: () => "stock append" },
  });
  expect(bridge.planner(stock)({ subagent_type: "shared-name" }).plan).toMatchObject({
    model: "external-task/external-test", agentType: "shared-name", instructions: "native policy",
  });
  expect(bridge.planner(stockCategoryUnavailable)({ category: "shared-name" })).toMatchObject({
    kind: "resolved", plan: { category: "shared-name", promptAppend: "stock append" },
  });
  // (categoryInfo absent above: stock model_unavailable fallback path)
  const roleHandle = await bridge.factories.inProcess({}).start({
    taskId: "task-1", agentType: "shared-name", model: "external-task/external-test", prompt: "hello", instructions: "native policy", cwd: "/workspace",
  });
  expect(await roleHandle.waitForOutcome()).toEqual({ status: "completed", finalResponse: "shared-name|hello|native policy|/workspace" });
  await roleHandle.dispose();
  const categoryHandle = await bridge.factories.inProcess({}).start({
    taskId: "task-1", category: "shared-name", model: "external-task/external-test", prompt: "hello", cwd: "/workspace",
  });
  expect(await categoryHandle.waitForOutcome()).toEqual({ status: "completed", finalResponse: "shared-name|hello||/workspace" });
  await categoryHandle.dispose();
});

test("a category alias resolves to its canonical bound category", async () => {
  const { bridge } = await categoryFixture({
    bridge: {
      canonicalCategory: (name) => (name === "deep" ? "deep-low" : name),
      categoryInfo: (name) => (name === "deep-low"
        ? { known: true, disabled: false, category: name, promptAppend: "stock append" }
        : { known: false, category: name }),
    },
  });
  expect(bridge.isExternalCategoryRoute("deep")).toBe(true);
  expect(bridge.planner(stockCategoryUnavailable)({ category: "deep" })).toMatchObject({
    kind: "resolved", plan: { category: "deep-low", model: "external-task/external-test" },
  });
});

test("a configured category tools restriction cannot be bypassed by a direct manifest binding", async () => {
  const { bridge, config } = await categoryFixture();
  config.categories = { "deep-low": { tools: { bash: false } } };
  const plan = bridge.planner(stockCategoryUnavailable);
  expect(plan({ category: "deep-low" })).toMatchObject({
    kind: "error", error: { message: expect.stringContaining("tool scope") },
  });
  await expect(bridge.factories.inProcess({}).start(categorySpec)).rejects.toThrow(/tool scope/);
});

test("a bound Custom_Agent role uses the stock agents record key grammar", async () => {
  const { bridge } = await fixture({
    roleBindings: { Custom_Agent: { backend: "external-test", model: null } },
    agents: { Custom_Agent: { prompt: "native policy" } },
  });
  expect(bridge.planner(stock)({ subagent_type: "Custom_Agent" }).plan).toMatchObject({
    model: "external-task/external-test", agentType: "Custom_Agent", instructions: "native policy",
  });
  const handle = await bridge.factories.inProcess({}).start({
    taskId: "task-1", agentType: "Custom_Agent", model: "external-task/external-test", prompt: "hello", instructions: "native policy", cwd: "/workspace",
  });
  expect(await handle.waitForOutcome()).toEqual({ status: "completed", finalResponse: "Custom_Agent|hello|native policy|/workspace" });
  await handle.dispose();
  // Mapped external-role collisions are still denied.
  expect(() => validateRoleBindings({ "external-test": { backend: "external-test", model: null } }, { "external-test": "/abs/adapter.mjs" })).toThrow();
});

test("a bound Custom_Fast category runs without stock and unbound selections delegate", async () => {
  const { bridge } = await fixture({
    categoryBindings: { Custom_Fast: { backend: "external-test", model: null } },
    bridge: { categoryInfo: (name) => (name === "Custom_Fast"
      ? { known: true, disabled: false, category: name, promptAppend: "fast append" }
      : { known: false, category: name }) },
  });
  let calls = 0;
  const countingStock = () => { calls++; return stockCategoryResolved(); };
  expect(bridge.planner(countingStock)({ category: "Custom_Fast" })).toMatchObject({
    kind: "resolved", plan: { category: "Custom_Fast", promptAppend: "fast append" },
  });
  expect(calls).toBe(0);
  // Unbound selections continue to delegate to stock unchanged.
  expect(bridge.planner(countingStock)({ category: "ordinary" })).toEqual(stockCategoryResolved());
  expect(calls).toBe(1);
  const handle = await bridge.factories.inProcess({}).start({
    taskId: "task-1", category: "Custom_Fast", model: "external-task/external-test", prompt: "hello", cwd: "/workspace",
  });
  expect(await handle.waitForOutcome()).toEqual({ status: "completed", finalResponse: "Custom_Fast|hello||/workspace" });
  await handle.dispose();
});

test("a category with the same name as a mapped external role stays disjoint", async () => {
  const { bridge } = await fixture({
    categoryBindings: { "external-test": { backend: "external-test", model: null } },
    bridge: { categoryInfo: (name) => ({ known: true, disabled: false, category: name, promptAppend: "stock append" }) },
  });
  // Category dispatch must not resolve to the external role route.
  expect(bridge.planner(stockCategoryUnavailable)({ category: "external-test" })).toEqual({
    kind: "resolved",
    plan: { model: "external-task/external-test", category: "external-test", agentExecutionMode: "in-process", promptAppend: "stock append" },
  });
  const handle = await bridge.factories.inProcess({}).start({
    taskId: "task-1", category: "external-test", model: "external-task/external-test", prompt: "hello", cwd: "/workspace",
  });
  expect(await handle.waitForOutcome()).toEqual({ status: "completed", finalResponse: "external-test|hello||/workspace" });
  await handle.dispose();
});

test("category binding validation mirrors role bindings and the manifest always returns both maps", async () => {
  const roles = { "external-test": "/abs/adapter.mjs" };
  expect(validateCategoryBindings({ "deep-low": { backend: "external-test", model: null } }, roles))
    .toEqual({ "deep-low": { backend: "external-test", model: null } });
  expect(validateCategoryBindings(undefined, roles)).toEqual({});
  // Stock grammar is record(string): any trimmed nonempty inert name,
  // including equivalent/external names and custom names like Custom_Fast.
  for (const name of ["external-test", "delivery-worker", "deep-low", "my-custom-category", "custom123", "a1", "Custom_Fast", "Local Review", "__proto__", "constructor"]) {
    const input = {};
    Object.defineProperty(input, name, { value: { backend: "external-test", model: null }, enumerable: true });
    const validated = validateCategoryBindings(input, roles);
    expect(Object.hasOwn(validated, name)).toBe(true);
    expect(validated[name]).toEqual({ backend: "external-test", model: null });
  }
  for (const bindings of [
    { "deep-low": { backend: "external-unknown", model: null } },
    { "deep-low": { backend: "external-test", model: null, thinking: "high" } },
    { " Deep-Low": { backend: "external-test", model: null } },
    { "bad\nname": { backend: "external-test", model: null } },
    { "": { backend: "external-test", model: null } },
  ]) {
    expect(() => validateCategoryBindings(bindings, roles)).toThrow();
  }
  expect(loadExternalManifest({})).toMatchObject({ roles: {}, managedModels: {}, roleBindings: {}, categoryBindings: {}, disabledBackends: {} });
  const { manifest } = await categoryFixture();
  const loaded = loadExternalManifest({ OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest });
  expect(loaded.categoryBindings).toEqual({ "deep-low": { backend: "external-test", model: null } });
  expect(loaded.roleBindings).toEqual({});
  expect(loaded.disabledBackends).toEqual({});
});

test("manifest disabledBackends validates known role keys with true values only and stays backwards compatible", async () => {
  const { root, manifest } = await boundFixture({
    managedModels: { "external-test": "accepted" },
    categoryBindings: { "deep-low": { backend: "external-test", model: null } },
    disabledBackends: { "external-test": true },
  });
  const loaded = loadExternalManifest({ OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest });
  expect(loaded.disabledBackends).toEqual({ "external-test": true });
  expect(loaded.managedModels).toEqual({ "external-test": "accepted" });
  expect(loaded.roleBindings).toEqual({ "delivery-worker": { backend: "external-test", model: null } });
  expect(loaded.categoryBindings).toEqual({ "deep-low": { backend: "external-test", model: null } });

  await writeFile(manifest, JSON.stringify({
    version: 1, roles: { "external-test": join(root, "adapter.mjs") }, disabledBackends: {},
  }));
  expect(loadExternalManifest({ OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest }).disabledBackends).toEqual({});

  for (const invalid of [
    { "external-test": false },
    { "external-unknown": true },
    { "delivery-worker": true },
    { "external-test": "true" },
    { "external-test": null },
    ["external-test"],
    null,
  ]) {
    await writeFile(manifest, JSON.stringify({
      version: 1, roles: { "external-test": join(root, "adapter.mjs") }, disabledBackends: invalid,
    }));
    expect(() => loadExternalManifest({ OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest })).toThrow();
    const bad = createBridge({
      env: { OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest },
      agents: { "external-test": {} },
      config: () => ({ agents: { "external-test": {} } }),
      native: { inProcess: () => ({}), process: () => ({}) },
      resolve: () => ({}), toPlan: (value) => value,
    });
    expect(bad.planner(stock)({ subagent_type: "external-test" }).kind).toBe("error");
    expect(bad.planner(stock)({ subagent_type: "ordinary" })).toEqual(stock());
  }
});

test("disabled backends stay mapped and fail closed across direct, bound-role, bound-category planners and runner revalidation", async () => {
  const { root, bridge } = await fixture({
    extraRoles: { "external-other": join(tmpdir(), "unused-other.mjs") },
    managedModels: { "external-test": "accepted" },
    roleBindings: { "delivery-worker": { backend: "external-test", model: null } },
    categoryBindings: { "deep-low": { backend: "external-test", model: null } },
    disabledBackends: { "external-test": true },
    agents: { "delivery-worker": { prompt: "native policy" }, "external-other": { prompt: "other policy" } },
    configAgents: { "delivery-worker": {}, "external-other": {} },
    bridge: {
      categoryInfo: (name) => (name === "deep-low"
        ? { known: true, disabled: false, category: name, promptAppend: "stock append" }
        : { known: false, category: name }),
    },
  });
  const otherAdapter = join(root, "other.mjs");
  await writeFile(otherAdapter, `export const adapterVersion = 1; export async function run({ prompt }) { return "other:" + prompt; }`);
  // Update manifest not needed for external-other planner check; test enabled sibling via separate fixture below.
  expect(bridge.isExternalRoute("external-test")).toBe(true);
  expect(bridge.isExternalRoute("delivery-worker")).toBe(true);
  expect(bridge.isExternalCategoryRoute("deep-low")).toBe(true);

  let stockCalls = 0;
  const countingStock = () => { stockCalls++; return stock(); };
  const plan = bridge.planner(countingStock);
  for (const request of [
    { subagent_type: "external-test" },
    { subagent_type: "delivery-worker" },
    { category: "deep-low" },
  ]) {
    const result = plan(request);
    expect(result.kind).toBe("error");
    expect(result.error.message).toMatch(/external-test.*disabled/iu);
  }
  expect(stockCalls).toBe(0);
  expect(plan({ subagent_type: "ordinary" })).toEqual(stock());
  expect(stockCalls).toBe(1);

  // Runtime-only category fallback (no categoryInfo) also fails closed without consulting stock.
  const runtimeOnly = await categoryFixture({ disabledBackends: { "external-test": true }, bridge: {} });
  let runtimeStockCalls = 0;
  const runtimePlan = runtimeOnly.bridge.planner(() => { runtimeStockCalls++; return stockCategoryResolved(); });
  expect(runtimePlan({ category: "deep-low" })).toMatchObject({
    kind: "error", error: { message: expect.stringMatching(/external-test.*disabled/iu) },
  });
  expect(runtimeStockCalls).toBe(0);

  const inProcess = bridge.factories.inProcess({});
  const processRunner = bridge.factories.process({});
  for (const routeSpec of [spec, boundSpec, categorySpec]) {
    await expect(inProcess.start(routeSpec)).rejects.toThrow(/disabled/iu);
    await expect(inProcess.startStaged(routeSpec)).rejects.toThrow(/disabled/iu);
    await expect(inProcess.resume(routeSpec, {})).rejects.toThrow(/disabled/iu);
    await expect(processRunner.start(routeSpec)).rejects.toThrow(/disabled/iu);
  }
  // Native-model bypass attempts on disabled external/bound routes also fail closed.
  await expect(inProcess.start({ ...spec, model: "provider/ordinary" })).rejects.toThrow();
  await expect(inProcess.start({ ...boundSpec, model: "provider/ordinary" })).rejects.toThrow();
  await expect(inProcess.start({ ...categorySpec, model: "provider/native" })).rejects.toThrow();
  await expect(readFile(join(root, "loaded"))).rejects.toThrow();

  // Sibling enabled backend in the same manifest remains usable.
  const sibling = await fixture({
    extraRoles: { "external-other": otherAdapter },
    disabledBackends: { "external-test": true },
    agents: { "external-other": { prompt: "other policy" } },
    configAgents: { "external-other": {} },
  });
  expect(sibling.bridge.planner(stock)({ subagent_type: "external-other" }).plan).toMatchObject({
    model: "external-task/external-other", agentType: "external-other",
  });
  const handle = await sibling.bridge.factories.inProcess({}).start({
    taskId: "task-2", agentType: "external-other", model: "external-task/external-other", prompt: "ok", instructions: "other policy", cwd: "/workspace",
  });
  expect(await handle.waitForOutcome()).toEqual({ status: "completed", finalResponse: "other:ok" });
  await handle.dispose();
});

test("one-shot acp:<backend>/<exact-model-id> dispatch supports slashes on direct, bound role, and bound category while preserving guards", async () => {
  const peerScript = String.raw`
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    const send = (row) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...row }) + "\n");
    const advertised = ["default-model", "google/gemini-2.5-pro", "org/team/model:high"];
    let selected = "default-model";
    createInterface({ input: process.stdin }).on("line", (line) => {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { systemPrompt: true } } } });
      if (msg.method === "session/new") {
        return send({ id: msg.id, result: { sessionId: "s1", configOptions: [{
          id: "model", category: "model", type: "select", currentValue: selected,
          options: advertised.map((value) => ({ value })),
        }] } });
      }
      if (msg.method === "session/set_config_option") {
        if (msg.params.value === "mismatch/model") selected = "default-model";
        else selected = msg.params.value;
        return send({ id: msg.id, result: { configOptions: [{
          id: "model", category: "model", type: "select", currentValue: selected,
          options: advertised.map((value) => ({ value })),
        }] } });
      }
      if (msg.method === "session/prompt") {
        appendFileSync(process.env.PEER_LOG, "prompt:" + selected + "\n");
        send({ method: "session/update", params: { sessionId: "s1", update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ran:" + selected },
        } } });
        return send({ id: msg.id, result: { stopReason: "end_turn" } });
      }
    });
  `;
  const { root, bridge } = await fixture({
    extraRoles: { "external-other": join(tmpdir(), "unused-other.mjs") },
    managedModels: { "external-test": "default-model" },
    roleBindings: { "delivery-worker": { backend: "external-test", model: "default-model", reasoning: "high" } },
    categoryBindings: { "deep-low": { backend: "external-test", model: "default-model", reasoning: "high" } },
    agents: { "delivery-worker": { prompt: "native policy" } },
    configAgents: { "delivery-worker": {} },
    bridge: {
      categoryInfo: (name) => (name === "deep-low"
        ? { known: true, disabled: false, category: name, promptAppend: "stock append" }
        : { known: false, category: name }),
    },
  });
  const peerLog = join(root, "peer-prompts.log");
  const peerPath = join(root, "acp-peer.mjs");
  await writeFile(peerPath, peerScript);
  await writeFile(join(root, "adapter.mjs"), `
    import { defineAcpAdapter } from ${JSON.stringify(new URL("./acp/adapter.js", import.meta.url).href)};
    export const { adapterVersion, supportsModelOverride, supportsReasoningOverride, open } = defineAcpAdapter({
      command: ${JSON.stringify(process.execPath)},
      args: [${JSON.stringify(peerPath)}],
      backend: "agy",
      allowModelOverride: true,
      env: { PEER_LOG: ${JSON.stringify(peerLog)} },
      requestTimeoutMs: 2_000, turnTimeoutMs: 5_000, shutdownTimeoutMs: 200,
    });
  `);

  const plan = bridge.planner(stock);
  // Planner encodes exact opaque model with slash in reserved sentinel without touching resolved_model.
  const directPlan = plan({ subagent_type: "external-test", model: "acp:external-test/google/gemini-2.5-pro" });
  expect(directPlan.kind).toBe("resolved");
  expect(directPlan.plan.model).toBe("external-task/external-test/google%2Fgemini-2.5-pro");
  expect(directPlan.plan).not.toHaveProperty("resolved_model");

  const boundRolePlan = plan({ subagent_type: "delivery-worker", model: "acp:external-test/org/team/model:high" });
  expect(boundRolePlan.kind).toBe("resolved");
  expect(boundRolePlan.plan.model).toBe("external-task/external-test/org%2Fteam%2Fmodel%3Ahigh");

  const boundCategoryPlan = plan({ category: "deep-low", model: "acp:external-test/google/gemini-2.5-pro" });
  expect(boundCategoryPlan).toEqual({
    kind: "resolved",
    plan: {
      model: "external-task/external-test/google%2Fgemini-2.5-pro",
      category: "deep-low",
      agentExecutionMode: "in-process",
      promptAppend: "stock append",
    },
  });

  // Guards reject caller-supplied internal sentinels, malformed refs, cross-backend refs, unqualified overrides, and unbound ACP refs.
  for (const invalid of [
    { subagent_type: "external-test", model: "external-task/external-test/google%2Fgemini-2.5-pro" },
    { subagent_type: "external-test", model: "acp:external-other/google/gemini-2.5-pro" },
    { subagent_type: "delivery-worker", model: "acp:external-other/google/gemini-2.5-pro" },
    { category: "deep-low", model: "acp:external-other/google/gemini-2.5-pro" },
    { subagent_type: "external-test", model: "acp:external-test" },
    { subagent_type: "external-test", model: "acp:external-test/" },
    { subagent_type: "external-test", model: "acp:/google/gemini-2.5-pro" },
    { subagent_type: "external-test", model: "acp:not-external/model" },
    { subagent_type: "external-test", model: "acp:external-test/bad model" },
    { subagent_type: "external-test", model: "acp:external-test/\ud800" },
    { subagent_type: "external-test", model: " acp:external-test/google/gemini-2.5-pro" },
    { subagent_type: "external-test", model: `acp:external-test/${"x".repeat(161)}` },
    { subagent_type: "external-test", model: "google/gemini-2.5-pro" },
    { subagent_type: "delivery-worker", model: "google/gemini-2.5-pro" },
    { category: "deep-low", model: "google/gemini-2.5-pro" },
    { subagent_type: "ordinary", model: "acp:external-test/google/gemini-2.5-pro" },
    { category: "ordinary", model: "acp:external-test/google/gemini-2.5-pro" },
  ]) {
    expect(plan(invalid).kind).toBe("error");
  }
  expect(plan({ subagent_type: "ordinary", model: "provider/ordinary" })).toEqual(stock());

  // Runner validates sentinel roundtrip and rejects malformed or mismatched sentinels.
  const runner = bridge.factories.inProcess({});
  for (const badSpec of [
    { ...spec, model: "external-task/external-test/" },
    { ...spec, model: "external-task/external-test/google/gemini-2.5-pro" },
    { ...spec, model: "external-task/external-test/bad%ZZ" },
    { ...spec, model: "external-task/external-test/bad%20model" },
    { ...spec, model: "external-task/external-other/google%2Fgemini-2.5-pro" },
  ]) {
    await expect(runner.start(badSpec)).rejects.toThrow();
    await expect(runner.resume(badSpec, {})).rejects.toThrow();
  }

  // Successful end-to-end wire dispatch on direct, bound role, and bound category.
  for (const runSpec of [
    { ...spec, cwd: root, model: directPlan.plan.model },
    { ...boundSpec, cwd: root, model: boundRolePlan.plan.model },
    { ...categorySpec, cwd: root, model: boundCategoryPlan.plan.model },
  ]) {
    const staged = await runner.startStaged(runSpec);
    const events = [];
    staged.child.subscribe((event) => events.push(event));
    const outcome = await staged.begin().outcome;
    const expectedModel = runSpec.model.includes("org") ? "org/team/model:high" : "google/gemini-2.5-pro";
    expect(outcome).toEqual({ status: "completed", finalResponse: `ran:${expectedModel}` });
    expect(staged.child.effectiveModel()).toEqual({ provider: "agy", id: expectedModel });
    expect(events.filter((e) => e.type === "external_subagent_model_confirmed"))
      .toEqual([{ type: "external_subagent_model_confirmed", message: { provider: "agy", model: expectedModel } }]);
    await staged.child.dispose();
  }
  expect((await readFile(peerLog, "utf8")).trim().split("\n")).toEqual([
    "prompt:google/gemini-2.5-pro",
    "prompt:org/team/model:high",
    "prompt:google/gemini-2.5-pro",
  ]);
});

test("one-shot override drops saved Thinking from another model and refuses non-ACP/unadvertised/mismatch before prompt", async () => {
  const seenContexts = [];
  globalThis[Symbol.for("omo-acp-thinking-drop")] = seenContexts;
  const { root, bridge } = await fixture({
    roleBindings: { "delivery-worker": { backend: "external-test", model: "saved-model", reasoning: "high" } },
    categoryBindings: { "deep-low": { backend: "external-test", model: "saved-model", reasoning: "high" } },
    agents: { "delivery-worker": { prompt: "native policy" } },
    configAgents: { "delivery-worker": {} },
    bridge: {
      categoryInfo: (name) => ({ known: name === "deep-low", disabled: false, category: name }),
    },
  });
  try {
    await writeFile(join(root, "adapter.mjs"), `
      export const adapterVersion = 2;
      export const supportsModelOverride = true;
      export const supportsReasoningOverride = true;
      export async function open(context) {
        globalThis[Symbol.for("omo-acp-thinking-drop")].push(context);
        return {
          effectiveModel: () => ({ provider: "agy", id: context.modelOverride }),
          run: async () => [context.modelOverride, context.reasoningOverride ?? "none"].join(":"),
        };
      }
    `);
    const runner = bridge.factories.inProcess({});
    // Different one-shot model must NOT carry saved Thinking ("high") for "saved-model".
    const diffHandle = await runner.start({ ...boundSpec, model: "external-task/external-test/other%2Fmodel" });
    expect(await diffHandle.waitForOutcome()).toEqual({ status: "completed", finalResponse: "other/model:none" });
    await diffHandle.dispose();
    const diffCatHandle = await runner.start({ ...categorySpec, model: "external-task/external-test/other%2Fmodel" });
    expect(await diffCatHandle.waitForOutcome()).toEqual({ status: "completed", finalResponse: "other/model:none" });
    await diffCatHandle.dispose();
    // Same model or default still carries saved Thinking ("high").
    const sameHandle = await runner.start({ ...boundSpec, model: "external-task/external-test/saved-model" });
    expect(await sameHandle.waitForOutcome()).toEqual({ status: "completed", finalResponse: "saved-model:high" });
    await sameHandle.dispose();
    expect(seenContexts.map((c) => [c.modelOverride, c.reasoningOverride])).toEqual([
      ["other/model", undefined],
      ["other/model", undefined],
      ["saved-model", "high"],
    ]);

    // Non-ACP adapter claiming supportsModelOverride without wire capability or model confirmation is refused before prompt.
    let ranPrompt = false;
    globalThis[Symbol.for("omo-acp-nonwire-ran")] = () => { ranPrompt = true; };
    const nonwire = join(root, "nonwire.mjs");
    await writeFile(nonwire, `
      export const adapterVersion = 2;
      export const supportsModelOverride = true;
      export async function open() {
        return { run: async () => { globalThis[Symbol.for("omo-acp-nonwire-ran")](); return "bad"; } };
      }
    `);
    const nonwireFix = await fixture({ extraRoles: { "external-nonwire": nonwire }, agents: { "external-nonwire": {} }, configAgents: { "external-nonwire": {} } });
    const rejected = await nonwireFix.bridge.factories.inProcess({}).start({
      ...spec, agentType: "external-nonwire", model: "external-task/external-nonwire/google%2Fgemini-2.5-pro",
    });
    expect(await rejected.waitForOutcome()).toMatchObject({
      status: "error", failure: { cause: { code: "ACP_OPTION_REJECTED" } },
    });
    expect(ranPrompt).toBe(false);
    await rejected.dispose();
  } finally {
    delete globalThis[Symbol.for("omo-acp-thinking-drop")];
    delete globalThis[Symbol.for("omo-acp-nonwire-ran")];
  }
});
