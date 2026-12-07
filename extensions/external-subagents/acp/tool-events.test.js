import { expect, test } from "bun:test";
import { createToolProjection } from "./tool-events.js";
import { toolProgress } from "../external-subagents-tool-progress.js";

test("vendor file and command signatures map to precise native tools without disclosing inputs", () => {
  const project = createToolProjection("codebuddy");
  const events = [];
  const emit = toolProgress(event => events.push(event));
  for (const [title, kind, rawInput, expected] of [
    ["Write /private/fixture", "edit", { file_path: "/private/fixture", content: "secret-data" }, "write"],
    ["Edit /private/fixture", "edit", { file_path: "/private/fixture", old_string: "old", new_string: "new" }, "edit"],
    ["grep /private/fixture", "search", { path: "/private/fixture", pattern: "secret-data" }, "grep"],
    ["printf marker", "execute", { command: "printf marker" }, "bash"],
    ["Write /private/fixture", "other", { file_path: "/private/fixture" }, "acp-tool"],
    ["Search for things", "search", {}, "acp-tool"],
  ]) {
    const toolCallId = `call-${events.length}`;
    const mapped = project({ sessionUpdate: "tool_call", title, kind, rawInput, status: "completed", toolCallId });
    emit(mapped);
    expect(events.at(-1).toolName).toBe(expected);
  }
  emit(project({ sessionUpdate: "tool_call", toolCallId: "conflicting-name", name: "read", kind: "search", status: "completed" }));
  expect(events.at(-1)).toMatchObject({ toolName: "acp-tool", externalToolName: "read" });
  expect(JSON.stringify(events)).not.toMatch(/\/private\/|secret-data|printf marker|call-\d/u);
});

test.each(["agy", "qodercn", "codebuddy"])("%s projects only attributable structured text results", backend => {
  const project = createToolProjection(backend);
  const events = [];
  const emit = toolProgress(event => events.push(event));
  const toolCallId = "peer-read";
  emit(project({ sessionUpdate: "tool_call", toolCallId, name: "read_file", kind: "read", status: "pending" }));
  emit(project({ sessionUpdate: "tool_call_update", toolCallId, status: "completed",
    rawOutput: "raw-result-must-not-be-visible", content: [
      { type: "content", content: { type: "text", text: "result marker; password=private-password" } },
      { type: "content", content: { type: "resource_link", uri: "https://private.example/result" } },
    ] }));
  const result = events.at(-1);
  expect(result).toMatchObject({ type: "tool_execution_end", toolName: "read", isError: false,
    toolCallId: events[0].toolCallId, result: { content: [{ type: "text", text: "result marker; password=[redacted]" }] } });
  expect(JSON.stringify(events)).not.toMatch(/raw-result-must-not-be-visible|private-password|private\.example/u);
});

test("raw-only remote output remains a metadata receipt", () => {
  const project = createToolProjection("codebuddy");
  const events = [];
  const emit = toolProgress(event => events.push(event));
  emit(project({ sessionUpdate: "tool_call", toolCallId: "raw-only", name: "run_command",
    kind: "execute", status: "completed", rawOutput: { stdout: "not-structured-content" } }));
  expect(events.at(-1)).toMatchObject({ toolName: "bash", result: { content: [] } });
  expect(JSON.stringify(events)).not.toContain("not-structured-content");
});
