import { stripVTControlCharacters } from "node:util";

const clean = (value) => stripVTControlCharacters(String(value))
  .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, " ").trim();
const number = new Intl.NumberFormat("en-US");
const value = (input) => input == null ? "—" : typeof input === "boolean" ? input ? "yes" : "no"
  : typeof input === "number" ? number.format(input) : clean(input);
const field = (label, data) => `  ${label.padEnd(Math.max(17, label.length + 2))}${value(data)}`;
const line = (...parts) => `  ${parts.map(value).join("  ·  ")}`;

const titles = {
  mode: "Session mode",
  "auto-compact": "Auto-compact",
  "subagent-model": "Subagent models",
  "acp-health": "ACP health",
  "agent-detail": "Agent status",
  actions: "Sidebar actions",
  background: "Background activity",
};

function compaction(result) {
  const current = result.current ?? result;
  const lines = [field("Model", result.model), field("Context window", result.window),
    field("Reserve", current.reserve), field("Saved override", current.override),
    field("Token boundary", current.limit), field("Adaptive trigger", current.trigger)];
  if (result.proposed) lines.push(field("Proposed limit", result.proposed.limit), line("Preview only · no changes saved"));
  if (result.changed !== undefined) lines.push(line(result.changed ? "Saved to user settings · reload to apply" : "No change"));
  return lines;
}

function health(item) {
  if (!item.model) return [line(item.role, item.status)];
  return [
    line(item.role, item.status, item.backend ?? "backend unknown"),
    field("Configured", item.model.configured),
    field("Selected", item.model.selected),
    field("Advertised", item.model.choices.length),
    field("Authentication", item.auth),
    field("Verification", item.verification),
  ];
}

function subagents(result) {
  const binding = (item) => item.acpBinding
    ? `ACP ${item.acpBinding.backend} / ${item.acpBinding.model ?? "adapter default"}` : "ACP unassigned";
  const savedThinking = (binding) => field("ACP Thinking (saved)",
    binding ? binding.reasoning ?? "adapter default" : "not bound");
  if (result.routes) {
    return result.routes.length ? result.routes.map((route) => route.kind === "external"
      ? line("ACP", route.name, route.managedModel ?? "adapter default", route.managed ? "managed" : "read only")
      : line(route.section === "categories" ? "Category" : "Role", route.name,
        ...(route.acpBinding ? [binding(route), ...(route.acpBinding.reasoning ? [`Thinking ${route.acpBinding.reasoning}`] : []),
          `native ${route.nativeFollowsParent ? "follows parent" : route.primary ?? "unresolved"}`, route.status, "next staged runtime"]
          : [route.followsParent ? "follows parent" : route.primary ?? "unresolved", route.status])))
      : [line("No matching routes.")];
  }
  if (result.health) {
    if (result.kind !== "native") return health(result.health);
    const observation = result.health.reasoning;
    const preview = Object.hasOwn(result, "savedAcpBinding");
    const savedBinding = preview ? result.savedAcpBinding : result.acpBinding;
    const thinking = observation || savedBinding?.reasoning || result.supportsReasoningOverride
      ? [savedThinking(savedBinding), field("ACP Thinking (reported)", observation?.selected ?? "not reported"),
        ...(observation?.choices?.length ? [field("ACP Thinking choices", observation.choices.map(({ id }) => id).join(", "))] : [])]
      : [];
    return [field("Route", result.name), field("Type", result.section === "categories" ? "Category" : "Role"),
      field(preview ? "Candidate" : "Assignment", binding(result)), ...health(result.health), ...thinking];
  }
  if (result.changed !== undefined) {
    if (result.restartRequired && result.scope === "user_config") {
      return [field("Route", result.name), field("Type", result.section === "categories" ? "Category" : "Role"),
        line("Created in user config · restart OMO for Task/DAG")];
    }
    if (result.scope === "next_staged_runtime" && result.kind === "native") {
      return [field("Route", result.name), ...(result.section ? [field("Type", result.section === "categories" ? "Category" : "Role")] : []),
        field("Assignment", binding(result)),
        ...(result.acpBinding?.reasoning ? [savedThinking(result.acpBinding)] : []),
        line(result.changed ? "Saved to manifest · restart staged OMO to apply" : "No change")];
    }
    return [field("Route", result.name), field("Value", result.kind === "external" ? result.managedModel : result.value),
      line(!result.changed ? "No change" : result.kind === "external"
        ? "Saved to manifest · restart staged OMO to apply" : "Saved to user config · project overrides can still apply")];
  }
  return [field("Route", result.name), field("Type", result.kind === "native" && result.section
    ? result.section === "categories" ? "Category" : "Role" : result.kind),
    ...(result.kind === "external" ? [field("Configured", result.managedModel ?? "adapter default"), field("Managed", result.managed)]
      : [...(result.acpBinding ? [field("Model", binding(result)),
          field("Native model (after clearing)", result.nativeFollowsParent || result.followsParent ? "follows parent" : result.primary),
          result.acpBinding.reasoning ? savedThinking(result.acpBinding) : field("Thinking", "n/a (bound to ACP)"),
          ...(result.reasoning ? [field("Native thinking (after clearing)", result.reasoning)] : []),
          field("Scope", "next staged runtime")]
        : [field("Model", result.followsParent ? "follows parent" : result.primary), field("Thinking", result.reasoning)]),
        ...(result.acpIncompatibility ? [field("ACP unavailable", result.acpIncompatibility)] : []),
        field("Status", result.status), ...(result.description ? [field("Description", result.description)] : [])])];
}

export function formatReceipt(receipt) {
  const { command, result } = receipt;
  if (!receipt.ok) return `Error [${clean(receipt.error.code)}]: ${clean(receipt.error.message)}`;
  let rows;
  switch (command) {
    case "mode":
      rows = [field("Current", result.mode), ...(result.changed ? [field("Previous", result.previous)] : [])];
      break;
    case "auto-compact": rows = compaction(result); break;
    case "subagent-model": rows = subagents(result); break;
    case "acp-health":
      rows = result.results.length ? result.results.flatMap((item, index) => [...(index ? [""] : []), ...health(item)])
        : [line("No external ACP roles configured.")];
      break;
    case "agent-detail":
      rows = result.taskId ? [field("Task", result.taskId), field("Status", result.status), field("Scope", result.scope)]
        : [line(result.reason)];
      break;
    case "actions":
      rows = result.actions.flatMap((action) => [line(action.id, action.machineCommand), ...(action.reason ? [line(`  ${action.reason}`)] : [])]);
      break;
    case "background":
      rows = [field("Active shells", result.active.shells), field("Active monitors", result.active.monitors),
        ...(result.tasks.length ? ["", ...result.tasks.map(({ id, role, state }) => line(role, id, state))]
          : [line("No background jobs in this session.")])];
      break;
    default: rows = [line("Command completed.")];
  }
  return [titles[command] ?? clean(command), ...rows].join("\n");
}
