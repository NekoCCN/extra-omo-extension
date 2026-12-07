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
  prompts: "Prompts",
  "auto-compact": "Auto-compact",
  "subagent-model": "Subagent models",
  "acp-model": "ACP models",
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

function acpModelEntry(model) {
  const ref = model.ref !== undefined ? (model.ref ?? `${model.id ?? "invalid"} [non-portable]`) : model.id;
  if (model.selectable === true) return `${ref} [selectable]`;
  if (model.selectable === false) return `${ref} [read-only${model.reason ? `: ${model.reason}` : ""}]`;
  return ref;
}

function acpModels(result) {
  if (result.agents) {
    if (!result.agents.length) return [line("No external ACP roles configured.")];
    return [
      ...result.agents.map((agent) => {
        const bindings = [
          ...(agent.boundRoles?.length ? [`roles: ${agent.boundRoles.join(", ")}`] : []),
          ...(agent.boundCategories?.length ? [`categories: ${agent.boundCategories.join(", ")}`] : []),
        ];
        return line(
          agent.role,
          ...(Object.hasOwn(agent, "enabled") ? [agent.enabled ? "enabled" : "disabled"] : []),
          agent.managedModel ?? "adapter default",
          ...(Object.hasOwn(agent, "managed") ? [agent.managed ? "managed" : "read only"] : []),
          ...bindings,
        );
      }),
      line("Scope: manifest (separate from native OMO role registration) · next staged runtime / restart required"),
    ];
  }
  if (result.roles) {
    if (!result.roles.length) return [line("No enabled external ACP backends configured.")];
    return result.roles.flatMap((entry, index) => [
      ...(index ? [""] : []),
      line(entry.role, entry.status, entry.selected ?? "unselected", `${entry.models.length} advertised`),
      ...(Object.hasOwn(entry, "supportsModelOverride")
        ? [field("Override", entry.supportsModelOverride ? "supported" : "read-only")]
        : []),
      ...(entry.status !== "ready" ? [field("Auth", entry.auth), ...(entry.errorCode || entry.error ? [field("Error", entry.errorCode ?? entry.error)] : [])] : []),
      field("Models", entry.models.length ? entry.models.map(acpModelEntry).join(", ") : "none"),
    ]);
  }
  if (result.health) {
    return [
      ...(Object.hasOwn(result, "enabled") ? [field("Enabled", result.enabled)] : []),
      ...(Object.hasOwn(result, "managed") ? [field("Managed", result.managed)] : []),
      ...health(result.health),
    ];
  }
  if (Array.isArray(result.models)) {
    return [
      field("Role", result.role),
      ...(Object.hasOwn(result, "enabled") ? [field("Enabled", result.enabled)] : []),
      ...(Object.hasOwn(result, "managed") ? [field("Managed", result.managed)] : []),
      ...(Object.hasOwn(result, "supportsModelOverride")
        ? [field("Override", result.supportsModelOverride ? "supported" : "read-only")]
        : []),
      field("Status", result.status),
      field("Configured", result.configured),
      field("Selected", result.selected),
      field("Models", result.models.length ? result.models.map(acpModelEntry).join(", ") : "none"),
      ...(result.reasoning?.length ? [field("Reasoning", result.reasoning.map(({ id }) => id).join(", "))] : []),
    ];
  }
  return [
    field("Role", result.role),
    ...(Object.hasOwn(result, "enabled") ? [field("Enabled", result.enabled)] : []),
    ...(Object.hasOwn(result, "managedModel") || Object.hasOwn(result, "managed")
      ? [field("Managed model", result.managedModel ?? "adapter default")]
      : []),
    field("Scope", "manifest (separate from native OMO role registration)"),
    line(result.changed ? "Saved to manifest · next staged runtime / restart required" : "No change"),
  ];
}

function subagents(result) {
  const binding = (item) => item.acpBinding
    ? `ACP ${item.acpBinding.backend}${item.acpBackendEnabled === false ? " (disabled)" : ""} / ${item.acpBinding.model ?? "adapter default"}`
    : "ACP unassigned";
  const savedThinking = (binding) => field("ACP Thinking (saved)",
    binding ? binding.reasoning ?? "adapter default" : "not bound");
  if (result.routes) {
    return result.routes.length ? result.routes.map((route) => route.kind === "external"
      ? line("ACP", route.name, ...(Object.hasOwn(route, "enabled") ? [route.enabled ? "enabled" : "disabled"] : []),
        route.managedModel ?? "adapter default", route.managed ? "managed" : "read only")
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
    ...(result.kind === "external" ? [
      ...(Object.hasOwn(result, "enabled") ? [field("Enabled", result.enabled)] : []),
      field("Configured", result.managedModel ?? "adapter default"),
      field("Managed", result.managed),
    ]
      : [...(result.acpBinding ? [field("Model", binding(result)),
          ...(result.acpBackendEnabled === false ? [field("ACP backend", "disabled")] : []),
          field("Native model (after clearing)", result.nativeFollowsParent || result.followsParent ? "follows parent" : result.primary),
          result.acpBinding.reasoning ? savedThinking(result.acpBinding) : field("Thinking", "n/a (bound to ACP)"),
          ...(result.reasoning ? [field("Native thinking (after clearing)", result.reasoning)] : []),
          field("Scope", "next staged runtime")]
        : [field("Model", result.followsParent ? "follows parent" : result.primary), field("Thinking", result.reasoning)]),
        ...(result.acpIncompatibility ? [field("ACP unavailable", result.acpIncompatibility)] : []),
        field("Status", result.status), ...(result.description ? [field("Description", result.description)] : [])])];
}

function cleanMultiline(input) {
  return stripVTControlCharacters(String(input))
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, " ");
}

function prompts(result) {
  if (result.prompts) {
    if (!result.prompts.length) return [line("No saved prompts.")];
    return result.prompts.map((entry) => line(entry.name, entry.enabled ? "enabled" : "disabled", entry.mode));
  }
  if (result.removed !== undefined) {
    return [field("Removed", result.removed)];
  }
  if (result.prompt) {
    const { name, enabled, mode, text } = result.prompt;
    const rows = [
      field("Prompt", name),
      field("Enabled", enabled),
      field("Schedule", mode),
    ];
    if (text !== undefined) {
      const normalized = String(text).replace(/\r\n|\r/gu, "\n");
      if (normalized.includes("\n")) {
        rows.push("  Text", ...normalized.split("\n").map((entry) => `    ${cleanMultiline(entry)}`));
      } else {
        rows.push(field("Text", text));
      }
    }
    return rows;
  }
  return [line("Command completed.")];
}

export function formatReceipt(receipt) {
  const { command, result } = receipt;
  if (!receipt.ok) return `Error [${clean(receipt.error.code)}]: ${clean(receipt.error.message)}`;
  let rows;
  switch (command) {
    case "mode":
      rows = [field("Current", result.mode), ...(result.changed ? [field("Previous", result.previous)] : [])];
      if (result.restartRequired) {
        rows.push(field("Requested", result.requestedMode), line("Restart required · current session unchanged"));
        if (result.sessionFile) rows.push(field("Session file", result.sessionFile));
      }
      break;
    case "prompts": rows = prompts(result); break;
    case "auto-compact": rows = compaction(result); break;
    case "subagent-model": rows = subagents(result); break;
    case "acp-model": rows = acpModels(result); break;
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
