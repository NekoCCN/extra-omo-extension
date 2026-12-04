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
