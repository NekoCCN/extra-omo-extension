import { randomUUID } from "node:crypto";
import { lstat, rename, unlink, writeFile } from "node:fs/promises";
import { applyEdits, modify } from "jsonc-parser";
import { CommandError } from "../shared/command.js";
import { checkAdapter } from "./health-data.js";
import { loadExternalManifest, validManagedModel, validRoleBinding, validateCategoryBindings, validateRoleBindings } from "./runtime.js";

const eventScope = "next_staged_runtime";
const invalidBinding = () => new CommandError("invalid_arguments",
  "Provide { backend, model, reasoning? }, or null to clear. Optional Thinking requires an explicit model and a portable ID.");

export function getExternalBindings(ctx) {
  try {
    return loadExternalManifest({ ...process.env, ...ctx.sessionEnv });
  } catch {
    throw new CommandError("manifest_unavailable", "The configured external subagent manifest is unavailable or invalid.");
  }
}

export function isExternalEnabled(bindings, role) {
  return typeof role === "string" &&
    Object.hasOwn(bindings?.roles ?? {}, role) &&
    !(Object.hasOwn(bindings?.disabledBackends ?? {}, role) && bindings.disabledBackends[role] === true);
}

export function describeExternal(bindings, role) {
  if (!Object.hasOwn(bindings.roles, role)) {
    throw new CommandError("unknown_role", "The external role is not bound in the configured manifest.");
  }
  return {
    kind: "external", name: role, source: "manifest",
    managed: Object.hasOwn(bindings.managedModels, role),
    managedModel: bindings.managedModels[role] ?? null,
    enabled: isExternalEnabled(bindings, role),
  };
}

export async function probeExternal(ctx, bindings, role, { verify = false, modelOverride = bindings.managedModels[role] ?? undefined } = {}) {
  const target = describeExternal(bindings, role);
  const result = await checkAdapter({ role, modulePath: bindings.roles[role], cwd: ctx.cwd, verify, modelOverride });
  return { ...target, ...result };
}

export async function probeRoleBinding(ctx, bindings, binding) {
  if (!binding || typeof binding.backend !== "string") throw invalidBinding();
  describeExternal(bindings, binding.backend);
  if (!validRoleBinding(binding, bindings.roles)) throw invalidBinding();
  return checkAdapter({ role: binding.backend, modulePath: bindings.roles[binding.backend], cwd: ctx.cwd,
    modelOverride: binding.model ?? undefined, reasoningOverride: Object.hasOwn(binding, "reasoning") ? binding.reasoning ?? undefined : undefined });
}

export async function setExternalEnabled(ctx, bindings, role, enabled) {
  const current = describeExternal(bindings, role);
  if (typeof enabled !== "boolean") {
    throw new CommandError("invalid_arguments", "Provide a boolean enabled state.");
  }
  if (current.enabled === enabled) return { ...current, changed: false, scope: eventScope };
  await writeManifest(ctx, bindings, ["disabledBackends", role], enabled ? undefined : true);
  return { ...current, enabled, changed: true, scope: eventScope };
}

export async function setExternalModel(ctx, bindings, role, model) {
  const current = describeExternal(bindings, role);
  if (!current.managed) throw new CommandError("external_model_read_only", "This binding does not opt in to managed models.");
  if (model !== null && !validManagedModel(model)) {
    throw new CommandError("invalid_arguments", "Provide a valid ACP model ID, or null to use the adapter default.");
  }
  if (current.managedModel === model) return { ...current, changed: false, scope: eventScope };
  if (model !== null) await confirmModel(ctx, bindings, role, model);
  await writeManifest(ctx, bindings, ["managedModels", role], model);
  return { ...current, managedModel: model, changed: true, scope: eventScope };
}

async function confirmModel(ctx, bindings, role, model) {
  const { supportsModelOverride, health } = await probeExternal(ctx, bindings, role, { modelOverride: model });
  requireNoAuth(health);
  if (health.status !== "ready" || !supportsModelOverride || !confirmed(health.model, model)) {
    throw unconfirmedModel();
  }
}

function requireNoAuth(health) {
  if (health.status === "auth_required") {
    throw new CommandError("external_auth_required", "The external backend requires its own authentication; no configuration was changed.");
  }
}

function confirmed(option, requested) {
  return option?.selected === requested && option.match === "advertised" && option.choices.some(({ id }) => id === requested);
}

function unconfirmedModel() {
  return new CommandError("external_model_unconfirmed", "The adapter could not confirm this advertised model; no configuration was changed.");
}

async function confirmBinding(ctx, bindings, binding) {
  if (binding.reasoning === undefined) return confirmModel(ctx, bindings, binding.backend, binding.model);
  const { supportsModelOverride, supportsReasoningOverride, health } = await probeRoleBinding(ctx, bindings, binding);
  requireNoAuth(health);
  const unconfirmedReasoning = () => new CommandError("external_reasoning_unconfirmed",
    "The adapter could not confirm this advertised Thinking selection; no configuration was changed.");
  if (!supportsModelOverride) throw unconfirmedModel();
  if (!supportsReasoningOverride) throw unconfirmedReasoning();
  if (!confirmed(health.model, binding.model)) throw unconfirmedModel();
  if (health.status !== "ready" || !confirmed(health.reasoning, binding.reasoning)) throw unconfirmedReasoning();
}

export async function setRoleBinding(ctx, bindings, role, binding) {
  return setNativeBinding(ctx, bindings, "agents", role, binding);
}

export async function setNativeBinding(ctx, bindings, section, name, binding) {
  const key = section === "agents" ? "roleBindings" : "categoryBindings";
  if (binding !== null && !validRoleBinding(binding, bindings.roles)) {
    throw invalidBinding();
  }
  const configured = bindings[key] ?? {};
  const current = Object.hasOwn(configured, name) ? configured[name] : undefined;
  let normalized = null;
  if (binding !== null) {
    try {
      normalized = (section === "agents" ? validateRoleBindings : validateCategoryBindings)({ [name]: binding }, bindings.roles)[name];
    } catch {
      throw new CommandError("invalid_arguments", "This native route cannot be represented in the external manifest.");
    }
  }
  const sameModel = normalized !== null && current?.backend === normalized.backend && current.model === normalized.model;
  if (normalized === null ? !current : sameModel && current.reasoning === normalized.reasoning) {
    return { kind: "native", section, name, acpBinding: current ?? null, changed: false, scope: eventScope };
  }
  // Dropping an override must work even when the saved backend is unavailable.
  const clearingReasoning = sameModel && current.reasoning !== undefined && normalized.reasoning === undefined;
  if (normalized !== null && !clearingReasoning && !isExternalEnabled(bindings, normalized.backend)) {
    throw new CommandError("external_backend_disabled", "The external backend is disabled; no configuration was changed.");
  }
  if (normalized !== null && normalized.model !== null && !clearingReasoning) await confirmBinding(ctx, bindings, normalized);
  await writeManifest(ctx, bindings, [key, name], normalized ?? undefined);
  return { kind: "native", section, name, acpBinding: normalized, changed: true, scope: eventScope };
}

async function writeManifest(ctx, bindings, key, value) {
  const path = bindings.path;
  const lock = `${path}.omo-ext.lock`;
  const mode = await manifestMode(path);
  const source = applyEdits(bindings.source, modify(bindings.source, key, value, {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: bindings.source.includes("\r\n") ? "\r\n" : "\n" },
  }));
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(lock, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    throw new CommandError("config_busy", "Another external model edit is in progress.");
  }
  try {
    await writeFile(tmp, source, { flag: "wx", mode });
    await manifestMode(path);
    const latest = getExternalBindings(ctx);
    if (latest.path !== path || latest.source !== bindings.source) {
      throw new CommandError("config_changed", "The external manifest changed since it was read. No configuration was saved.");
    }
    await rename(tmp, path);
  } finally {
    await Promise.all([removeTemporary(tmp), removeTemporary(lock)]);
  }
}

async function manifestMode(path) {
  const file = await lstat(path);
  if (!file.isFile()) throw new CommandError("manifest_read_only", "Only a regular manifest file can be edited.");
  return file.mode & 0o777;
}

async function removeTemporary(path) {
  try {
    await unlink(path);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}
