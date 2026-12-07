import { getExternalBindings, probeExternal, setExternalModel } from "../external-subagents/external-models.js";

export function listAgents(ctx) {
  const bindings = getExternalBindings(ctx);
  const boundBy = (entries, role) => Object.entries(entries ?? {})
    .filter(([, value]) => value.backend === role).map(([name]) => name);
  const agents = Object.keys(bindings.roles).sort().map((role) => {
    return {
      role,
      backend: role.replace(/^external-/, ""),
      module: bindings.roles[role],
      registered: true,
      managedModel: bindings.managedModels?.[role] ?? null,
      boundRoles: boundBy(bindings.roleBindings, role),
      boundCategories: boundBy(bindings.categoryBindings, role),
    };
  });
  return { manifest: bindings.path, agents };
}

export async function probeAgent(ctx, role, { verify = false, model } = {}) {
  const bindings = getExternalBindings(ctx);
  const result = await probeExternal(ctx, bindings, role, { verify, modelOverride: model ?? undefined });
  return { role, registered: true, ...result };
}

export async function agentModels(ctx, role) {
  const probed = await probeAgent(ctx, role);
  const health = probed.health ?? {};
  return {
    role,
    status: health.status,
    configured: health.model?.configured ?? null,
    selected: health.model?.selected ?? null,
    reasoning: (health.reasoning?.choices ?? []).map(({ id, label }) => ({ id, label })),
    models: (health.model?.choices ?? []).map(({ id, label }) => ({ id, label })),
  };
}

export async function setAgentModel(ctx, role, model) {
  const bindings = getExternalBindings(ctx);
  const result = await setExternalModel(ctx, bindings, role, model);
  return { role, managedModel: result.managedModel, changed: result.changed, scope: result.scope };
}
