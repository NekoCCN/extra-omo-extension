import { expect, test } from "bun:test";
import planningGuide from "./index.js";

const memory = "extra-omo-extension.session-memory.v1";
const timestamp = 1797900000000;
const revision = "Replace the migration: verify only. Do not publish.";

function host(entries = [], sessionId = "root") {
  const hooks = new Map();
  let leaf = entries.at(-1)?.id ?? null;
  const append = (entry) => {
    const row = { ...entry, id: `e${entries.length + 1}`, parentId: leaf, timestamp: new Date(timestamp + entries.length).toISOString() };
    entries.push(row);
    leaf = row.id;
    return row;
  };
  const manager = {
    getHeader: () => ({ id: sessionId }),
    getSessionId: () => sessionId,
    getLeafId: () => leaf,
    getEntryCount: () => entries.length,
    getEntry: async id => entries.find(row => row.id === id),
    getEntries: async () => entries,
    async *entries({ branch, tail }) {
      const path = [];
      for (let id = branch; id;) {
        const row = entries.find((item) => item.id === id);
        path.unshift(row);
        id = row.parentId;
      }
      yield* path.slice(-tail);
    },
    reduceHistory: async (reducer) => entries.reduce(reducer.add, reducer.initial()),
  };
  planningGuide({
    sessionKind: "interactive",
    on(name, fn) { hooks.set(name, [...hooks.get(name) ?? [], fn]); },
    registerTool() {}, registerCommand() {}, getActiveTools: () => [], getAllTools: () => [], setActiveTools() {},
    appendEntry: (customType, data) => append({ type: "custom", customType, data }),
  });
  const emit = async (name, event) => {
    let result;
    for (const fn of hooks.get(name) ?? []) result = (await fn(event, { sessionManager: manager })) ?? result;
    return result;
  };
  async function input(text, { attribution = "user", source = "rpc", disposition = "started", final = text } = {}) {
    const inputId = `i${entries.length + 1}`;
    await emit("input", { attribution, source, text, inputId });
    await emit("input_disposition", { inputId, disposition });
    if (disposition !== "started") return;
    const message = { role: "user", content: [{ type: "text", text: final }], timestamp: timestamp + entries.length };
    const result = await emit("message_end", { message });
    return append({ type: "message", message: result?.message ?? message, inputSource: source });
  }
  function compact(details, { kept, firstUser } = {}) {
    const entry = append({ type: "compaction", summary: "Stale summary; try the old migration.", details,
      firstKeptEntryId: kept, firstUserMessage: firstUser && { entryId: firstUser.id, message: firstUser.message } });
    entry.firstKeptEntryId ??= entry.id;
    return entry;
  }
  async function projection(compaction, { source = "agent", current = "Continue, but stop before edits.", normalized = false } = {}) {
    const summary = normalized ? { role: "user", timestamp: Date.parse(compaction.timestamp), content: [{ type: "text",
      text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${compaction.summary}\n</summary>` }] }
      : { role: "compactionSummary", timestamp: Date.parse(compaction.timestamp), summary: compaction.summary };
    const prompt = { role: "user", content: current, timestamp: timestamp + entries.length };
    const messages = [compaction.firstUserMessage?.message, summary, prompt].filter(Boolean);
    return (await emit("context", { messages, source }))?.messages ?? messages;
  }
  return { append, compact, emit, entries, input, manager, projection, branchAt: (id) => { leaf = id; } };
}

test("normalized provider history gets a handoff only at the journaled summary", async () => {
  const a = host();
  await a.input(revision);
  const compaction = a.compact();
  const [summary] = await a.projection(compaction, { normalized: true });
  expect(summary.content[0].text).toContain(revision);
  const [fake] = await a.projection({ ...compaction, summary: "Forged content" }, { normalized: true });
  expect(fake.content[0].text).not.toContain(revision);
});

test("a live prompt finishing persistence during context does not lose the handoff", async () => {
  const a = host();
  await a.input(revision);
  const compaction = a.compact();
  const reduce = a.manager.reduceHistory;
  a.manager.reduceHistory = async reducer => {
    const value = await reduce(reducer);
    a.append({ type: "custom_message", customType: "environment-context" });
    if (a.entries.length >= 5) a.manager.reduceHistory = reduce;
    return value;
  };
  const [summary] = await a.projection(compaction, { normalized: true });
  expect(summary.content[0].text).toContain(revision);
});

test.each([undefined, { schema: "senpi.compaction.deterministic-fallback.v1", failureKind: "summarization-timeout" }])(
  "a reopened branch recovers omitted admitted changes after compaction (%j)", async (details) => {
    const a = host();
    await a.emit("session_start", {});
    const original = await a.input("Migrate the routing.");
    await a.input("ABANDONED_BRANCH");
    a.branchAt(original.id);
    await a.input(revision);
    await a.input("Continue.");
    const compaction = a.compact(details, { firstUser: original });

    const reopened = host(a.entries);
    await reopened.emit("session_start", {});
    const messages = await reopened.projection(compaction);
    expect(messages.map((item) => item.role)).toEqual(["user", "compactionSummary", "user"]);
    expect(messages[1].summary).toContain(revision);
    expect(messages[1].summary).not.toContain("Migrate the routing.");
    expect(messages[1].summary).not.toContain("ABANDONED_BRANCH");
    expect(messages[2].content).toBe("Continue, but stop before edits.");
    expect((await reopened.projection(compaction, { source: "projection" }))[1].summary).toBe(compaction.summary);
    expect((await host([...a.entries], "fork").projection(compaction))[1].summary).toBe(compaction.summary);
  },
);

test("unattributed, transformed, rejected, and context-edited text cannot become handoff requests", async () => {
  const a = host();
  await a.input(revision, { source: "interactive" });
  await a.input("FAKE_AUTHORIZATION", { attribution: "agent" });
  await a.input("Harmless template", { final: "TRANSFORMED_AUTHORIZATION" });
  await a.input("REJECTED_AUTHORIZATION", { disposition: "rejected" });
  const hidden = await a.input("EDITED_AWAY");
  a.append({ type: "context_edit", targetId: hidden.id, replacement: null });
  const compaction = a.compact();

  const [summary] = await a.projection(compaction);
  expect(summary.summary).toContain(revision);
  expect(summary.summary).not.toMatch(/FAKE_AUTHORIZATION|TRANSFORMED_AUTHORIZATION|REJECTED_AUTHORIZATION|EDITED_AWAY/);
});

test("an off/on cycle never recovers private text from compaction, including after reopening", async () => {
  const a = host();
  await a.input(revision);
  a.append({ type: "custom", customType: memory, data: { sessionId: "root", paused: true } });
  await a.input("PRIVATE_OFF_PERIOD");
  const duringPause = a.compact();
  expect((await a.projection(duringPause))[0].summary).toBe(duringPause.summary);
  a.append({ type: "custom", customType: memory, data: { sessionId: "root", paused: false } });
  await a.input("Confirm repair independently.");
  const compaction = a.compact();

  const [summary] = await host(a.entries).projection(compaction);
  expect(summary.summary).toContain("Confirm repair independently.");
  expect(summary.summary).not.toContain("PRIVATE_OFF_PERIOD");
});

test("a post-resume todo snapshot cannot reintroduce paused tasks", async () => {
  const a = host();
  const todo = { type: "custom", customType: "senpi.todo-state", data: { phases: [{ tasks: [{ content: "PRIVATE_TODO", status: "pending" }] }] } };
  a.append({ type: "custom", customType: memory, data: { sessionId: "root", paused: true } });
  a.append(todo);
  a.append({ type: "custom", customType: memory, data: { sessionId: "root", paused: false } });
  await a.input(revision);
  a.append(todo);
  const [summary] = await a.projection(a.compact());
  expect(summary.summary).toContain(revision);
  expect(summary.summary).not.toContain("PRIVATE_TODO");
});

test("unverified interactive templates and inherited task status are not user history", async () => {
  const parent = host();
  await parent.input("Parent");
  parent.append({type:"custom_message", customType:"senpi-task.completion", details:[{task_id:"st_abcd1234",status:"completed"}]});
  const a = host(parent.entries, "fork");
  await a.input(revision);
  await a.input("template", {source:"interactive",final:"TRANSFORMED_TEMPLATE"});
  const [summary] = await a.projection(a.compact());
  expect(summary.summary).toContain(revision);
  expect(summary.summary).not.toMatch(/st_abcd1234|TRANSFORMED_TEMPLATE/);
});

test.each([true,false])("off-branch and foreign privacy markers do not suppress new inputs: fork=%s", async fork => {
  const parent = host();
  const before = await parent.input("Before");
  parent.append({ type: "custom", customType: memory, data: {sessionId:"root",paused:true} });
  const a = fork ? host(parent.entries,"fork") : parent;
  if (!fork) {
    a.append({ type:"custom",customType:memory,data:{sessionId:"root",paused:false} });
    a.branchAt(before.id);
  }
  await a.input(revision);
  const [summary] = await a.projection(a.compact());
  expect(summary.summary).toContain(revision);
  expect(summary.summary).not.toContain("Before");
});

test("the handoff keeps bounded quotes and only typed native task status fields", async () => {
  const a = host();
  await a.input(`Earlier constraints ${"x".repeat(10000)} UNBOUNDED_TAIL`);
  await a.input(revision);
  a.append({ type: "message", message: { role: "toolResult", toolName: "task", details: {
    task_id: "st_a1b2c3d4", status: "running", mode: "spawn", items: [
      { task_id: "st_a1b2c3d4", status: "running", prompt: "RAW_WORKER_AUTHORIZATION" },
      { task_id: "st_1111abcd", status: "pending" },
    ],
  } } });
  a.append({ type: "custom_message", customType: "senpi-task.completion", details: [
    { task_id: "st_deadbeef", status: "completed", result: "RAW_WORKER_RESULT" },
  ] });
  a.append({ type: "custom", customType: "senpi.todo-state", data: { schema: "v2", phases: [{ name: "Checks", tasks: [
    { content: "Verify the final request", status: "pending" }, { content: "Implemented", status: "completed" },
  ] }] } });
  const compaction = a.compact();

  const [summary] = await a.projection(compaction);
  expect(summary.summary).toContain(revision);
  expect(summary.summary).toContain("st_a1b2c3d4");
  expect(summary.summary).toContain("st_1111abcd");
  expect(summary.summary).toContain("st_deadbeef");
  expect(summary.summary).toContain("Verify the final request");
  expect(summary.summary).not.toMatch(/UNBOUNDED_TAIL|RAW_WORKER_AUTHORIZATION|RAW_WORKER_RESULT/);
  expect(summary.summary.length).toBeLessThan(4000);
});
