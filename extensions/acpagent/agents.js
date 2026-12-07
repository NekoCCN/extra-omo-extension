import { CommandError } from "../shared/command.js";
import {
  describeExternal,
  getExternalBindings,
  isExternalEnabled,
  probeExternal,
  setExternalEnabled,
  setExternalModel,
} from "../external-subagents/external-models.js";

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

function summarizeProbe(role, probed) {
  const health = probed.health ?? {};
  return {
    role,
    backend: role.replace(/^external-/, ""),
    enabled: probed.enabled,
    managed: probed.managed,
    managedModel: probed.managedModel,
    supportsModelOverride: Boolean(probed.supportsModelOverride),
    supportsReasoningOverride: Boolean(probed.supportsReasoningOverride),
    status: health.status ?? "unavailable",
    auth: health.auth ?? "unknown",
    errorCode: health.errorCode ?? null,
    configured: health.model?.configured ?? null,
    selected: health.model?.selected ?? null,
    reasoning: (health.reasoning?.choices ?? []).map(({ id, label }) => ({ id, label })),
    models: (health.model?.choices ?? []).map(({ id, label }) => ({ id, label })),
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
      const described = describeExternal(bindings, role);
      roles.push({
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
      });
    }
  }
  return { manifest: bindings.path, roles };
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
