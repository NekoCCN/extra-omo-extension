import { expect, test } from "bun:test";
import { withAcpDagModels } from "./runtime.js";

test("workflow receipts include confirmed metadata only from the matching ACP task", () => {
  const nodes = ["confirmed", "unknown", "native", "other-run"].map((id) => ({ id, taskId: id }));
  const snapshot = { runId: "dag-current", nodes };
  const receipt = { content: [], details: { kind: "waited", result: { snapshot } } };
  const effective = { provider: "agy", model_id: "neon", display: "agy/neon", source: "explicit" };
  const lookup = new Map(nodes.map(({ id }) => [id, {
    owner: { kind: "dag", runId: id === "other-run" ? "dag-other" : snapshot.runId, nodeId: id },
    model: id === "native" ? "magpie/native" : "external-task/external-agy",
    ...(id === "unknown" ? {} : { effective_model: effective }),
  }]));

  const updated = withAcpDagModels(receipt, (id) => lookup.get(id));

  expect(updated.details.result.snapshot.nodes).toEqual([{ ...nodes[0], effective_model: effective }, ...nodes.slice(1)]);
  expect(snapshot.nodes[0]).not.toHaveProperty("effective_model");
});

test("workflow snapshots carry effective_model for one-shot ACP sentinel models on both snapshot and result.snapshot", () => {
  const nodes = [
    { id: "n1", taskId: "t1" },
    { id: "n2", taskId: "t2" },
    { id: "n3", taskId: "t3" },
  ];
  const effective = { provider: "agy", model_id: "google/gemini-2.5-pro", display: "agy/google/gemini-2.5-pro", source: "explicit" };
  const lookup = new Map([
    ["t1", { owner: { kind: "dag", runId: "dag-1", nodeId: "n1" }, model: "external-task/external-agy/google%2Fgemini-2.5-pro", effective_model: effective }],
    ["t2", { owner: { kind: "dag", runId: "dag-1", nodeId: "n2" }, model: "external-task/external-agy/google%2Fgemini-2.5-pro" }],
    ["t3", { owner: { kind: "dag", runId: "dag-1", nodeId: "n3" }, model: "provider/native", effective_model: effective }],
  ]);

  const direct = withAcpDagModels({ content: [], details: { kind: "snapshot", snapshot: { runId: "dag-1", nodes } } }, (id) => lookup.get(id));
  expect(direct.details.snapshot.nodes).toEqual([{ ...nodes[0], effective_model: effective }, nodes[1], nodes[2]]);
});
