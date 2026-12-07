import { CommandError } from "../shared/command.js";
import {
  describeExternal,
  getExternalBindings,
  isExternalEnabled,
  probeExternal,
  setExternalEnabled,
  setExternalModel,
} from "../external-subagents/external-models.js";
import { validManagedModel } from "../external-subagents/runtime.js";

const MAX_TOOL_ROLES = 24;
const MAX_TOOL_MODELS_PER_ROLE = 40;

function boundBy(entries, role) {
  return Object.entries(entries ?? {})
    .filter(([, value]) => value.backend === role)
    .map(([name]) => name)
    .sort();
}

export function listAgents(ctx) {
  const bindings = getExternalBindings(ctx);
  const agents = Object.keys(bindings.roles).sort().map((role) => {
    const { managed, managedModel, enabled } = describeExternal(bindings, role);
    return {
      role,
      backend: role.replace(/^external-/, ""),
      module: bindings.roles[role],
      registered: true,
      managed,
      managedModel,
      enabled,
      boundRoles: boundBy(bindings.roleBindings, role),
      boundCategories: boundBy(bindings.categoryBindings, role),
    };
  });
  return { manifest: bindings.path, scope: "next_staged_runtime", restartRequired: true, agents };
}

export async function probeAgent(ctx, role, { verify = false, model } = {}) {
  const bindings = getExternalBindings(ctx);
  const result = await probeExternal(ctx, bindings, role, { verify, modelOverride: model ?? undefined });
  return { role, registered: true, ...result };
}

function isPortableModelId(id) {
  return validManagedModel(id) && id !== "[redacted]";
}

function nonSelectableReason({ enabled, status, supportsModelOverride, portable }) {
  if (!enabled) return "backend_disabled";
  if (status !== "ready") return status;
  if (!supportsModelOverride) return "override_unsupported";
  if (!portable) return "non_portable_model_id";
  return undefined;
}

function summarizeModelChoice(role, { enabled, status, supportsModelOverride }, { id, label }) {
  const portable = isPortableModelId(id);
  const ref = portable ? `acp:${role}/${id}` : null;
  const reason = nonSelectableReason({ enabled, status, supportsModelOverride, portable });
  const selectable = reason === undefined;
  return {
    id,
    label,
    ref,
    selectable,
    ...(reason ? { reason } : {}),
  };
}

function summarizeProbe(role, probed) {
  const health = probed.health ?? {};
  const enabled = Boolean(probed.enabled);
  const supportsModelOverride = Boolean(probed.supportsModelOverride);
  const status = health.status ?? "unavailable";
  return {
    role,
    backend: role.replace(/^external-/, ""),
    enabled,
    managed: probed.managed,
    managedModel: probed.managedModel,
    supportsModelOverride,
    supportsReasoningOverride: Boolean(probed.supportsReasoningOverride),
    status,
    auth: health.auth ?? "unknown",
    errorCode: health.errorCode ?? null,
    configured: health.model?.configured ?? null,
    selected: health.model?.selected ?? null,
    reasoning: (health.reasoning?.choices ?? []).map(({ id, label }) => ({ id, label })),
    models: (health.model?.choices ?? []).map((choice) =>
      summarizeModelChoice(role, { enabled, status, supportsModelOverride }, choice)),
  };
}

function failedProbeSummary(bindings, role, error) {
  const described = describeExternal(bindings, role);
  return {
    role,
    backend: role.replace(/^external-/, ""),
    enabled: described.enabled,
    managed: described.managed,
    managedModel: described.managedModel,
    supportsModelOverride: false,
    supportsReasoningOverride: false,
    status: "unavailable",
    auth: "unknown",
    errorCode: null,
    error: error instanceof CommandError ? error.code : "probe_failed",
    configured: null,
    selected: null,
    reasoning: [],
    models: [],
  };
}

export async function agentModels(ctx, role) {
  return summarizeProbe(role, await probeAgent(ctx, role));
}

export async function catalogueModels(ctx) {
  const bindings = getExternalBindings(ctx);
  const enabledRoles = Object.keys(bindings.roles).sort().filter((role) => isExternalEnabled(bindings, role));
  const roles = [];
  for (const role of enabledRoles) {
    try {
      const probed = await probeExternal(ctx, bindings, role, { verify: false });
      roles.push(summarizeProbe(role, probed));
    } catch (error) {
      roles.push(failedProbeSummary(bindings, role, error));
    }
  }
  return { manifest: bindings.path, roles };
}

function boundToolRole(entry) {
  const totalModels = entry.models.length;
  let models = entry.models;
  let modelsTruncated = false;
  if (totalModels > MAX_TOOL_MODELS_PER_ROLE) {
    modelsTruncated = true;
    const head = entry.models.slice(0, MAX_TOOL_MODELS_PER_ROLE);
    const selected = entry.selected
      ? entry.models.find((item) => item.id === entry.selected)
      : undefined;
    models = selected && !head.includes(selected)
      ? [...entry.models.slice(0, MAX_TOOL_MODELS_PER_ROLE - 1), selected]
      : head;
  }
  return {
    role: entry.role,
    backend: entry.backend,
    enabled: entry.enabled,
    supportsModelOverride: entry.supportsModelOverride,
    supportsReasoningOverride: entry.supportsReasoningOverride,
    status: entry.status,
    auth: entry.auth,
    errorCode: entry.errorCode,
    ...(entry.error ? { error: entry.error } : {}),
    selected: entry.selected,
    reasoning: entry.reasoning,
    models,
    totalModels,
    ...(modelsTruncated ? { modelsTruncated: true } : {}),
  };
}

export async function discoverToolModels(ctx, { backend, signal } = {}) {
  const bindings = getExternalBindings(ctx);
  const allRoles = Object.keys(bindings.roles).sort();
  if (backend !== undefined) {
    const matchedRole = allRoles.find((role) => role === backend || role.replace(/^external-/, "") === backend);
    if (!matchedRole) {
      throw new CommandError("unknown_role", `Unknown ACP backend: ${backend}`);
    }
    if (!isExternalEnabled(bindings, matchedRole)) {
      return {
        roles: [{
          role: matchedRole,
          backend: matchedRole.replace(/^external-/, ""),
          enabled: false,
          supportsModelOverride: false,
          supportsReasoningOverride: false,
          status: "disabled",
          auth: "unknown",
          errorCode: null,
          selected: null,
          reasoning: [],
          models: [],
          totalModels: 0,
        }],
        truncated: false,
      };
    }
    if (signal?.aborted) throw new CommandError("cancelled", "ACP model discovery was cancelled.");
    let summary;
    try {
      summary = summarizeProbe(matchedRole, await probeExternal(ctx, bindings, matchedRole, { verify: false }));
    } catch (error) {
      summary = failedProbeSummary(bindings, matchedRole, error);
    }
    const bounded = boundToolRole(summary);
    return { roles: [bounded], truncated: Boolean(bounded.modelsTruncated) };
  }

  const enabledRoles = allRoles.filter((role) => isExternalEnabled(bindings, role));
  const rolesTruncated = enabledRoles.length > MAX_TOOL_ROLES;
  const targetRoles = enabledRoles.slice(0, MAX_TOOL_ROLES);
  const roles = [];
  let anyModelsTruncated = false;
  for (const role of targetRoles) {
    if (signal?.aborted) throw new CommandError("cancelled", "ACP model discovery was cancelled.");
    let summary;
    try {
      summary = summarizeProbe(role, await probeExternal(ctx, bindings, role, { verify: false }));
    } catch (error) {
      summary = failedProbeSummary(bindings, role, error);
    }
    const bounded = boundToolRole(summary);
    if (bounded.modelsTruncated) anyModelsTruncated = true;
    roles.push(bounded);
  }
  return { roles, truncated: rolesTruncated || anyModelsTruncated };
}

export async function setAgentModel(ctx, role, model) {
  const bindings = getExternalBindings(ctx);
  const result = await setExternalModel(ctx, bindings, role, model);
  return {
    role,
    managed: result.managed,
    managedModel: result.managedModel,
    enabled: result.enabled,
    changed: result.changed,
    scope: result.scope,
    restartRequired: true,
  };
}

export async function setAgentEnabled(ctx, role, enabled) {
  const bindings = getExternalBindings(ctx);
  const result = await setExternalEnabled(ctx, bindings, role, enabled);
  return {
    role,
    enabled: result.enabled,
    managed: result.managed,
    managedModel: result.managedModel,
    changed: result.changed,
    scope: result.scope,
    restartRequired: true,
  };
}
