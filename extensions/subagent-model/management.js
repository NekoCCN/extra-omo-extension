import { CommandError, requireFields } from "../shared/command.js";
import { describeExternal, getExternalBindings, isExternalEnabled, probeExternal, probeRoleBinding, setExternalModel, setNativeBinding } from "../external-subagents/external-models.js";
import { canonicalRouteName, createRoute, readRouteConfig, readTaskConfig } from "./config.js";
import { availableModels, detailsFor, editFor, followsParent, readRoutes, readUserConfig, saveConfig, sections } from "./routes.js";

export async function listRoutes(ctx, bindings, kind) {
  const external = kind === "native" ? [] : Object.keys(bindings.roles).sort().map((name) => describeExternal(bindings, name));
  const native = kind === "external" ? [] : (await readRoutes(ctx.cwd)).filter(
    (route) => route.section !== "agents" || !Object.hasOwn(bindings.roles, route.name),
  ).map((route) => {
    const map = route.section === "agents" ? bindings.roleBindings : bindings.categoryBindings ?? {};
    const acpBinding = Object.hasOwn(map, route.name) ? map[route.name] : undefined;
    const nativeFollowsParent = followsParent(route);
    return { ...route,
      ...(acpBinding ? { acpBinding, acpBackendEnabled: isExternalEnabled(bindings, acpBinding.backend) } : {}),
      followsParent: nativeFollowsParent && !acpBinding,
      ...(nativeFollowsParent && acpBinding ? { nativeFollowsParent: true } : {}) };
  });
  if (kind !== "external") {
    for (const section of sections) {
      const map = section === "agents" ? bindings.roleBindings : bindings.categoryBindings ?? {};
      for (const [name, acpBinding] of Object.entries(map)) {
        if (!native.some((route) => route.section === section && route.name === name)) {
          native.push({
            kind: "native", section, name, primary: null, status: "unavailable", missing: true, profile: null,
            acpBinding, acpBackendEnabled: isExternalEnabled(bindings, acpBinding.backend),
          });
        }
      }
    }
  }
  return [...native, ...external];
}

function bindingProblem(route, config) {
  if (route.status === "disabled" || route.missing) return "This native route is disabled or missing.";
  const configured = readRouteConfig(config.source, route.section, route.name, route.profile) ?? {};
  if (configured.disable === true) return "This native route is disabled or missing.";
  if (configured.execution_mode !== undefined && configured.execution_mode !== "in-process") return "ACP requires in-process execution.";
  const defaultMode = readTaskConfig(config.source, route.profile).default_execution_mode;
  if (configured.execution_mode === undefined && defaultMode !== undefined && !["auto", "in-process"].includes(defaultMode)) {
    return "ACP requires in-process execution; the configured task default is incompatible.";
  }
  if (configured.tools !== undefined || configured.disallowed_tools !== undefined) return "ACP cannot enforce native tool restrictions.";
  if (configured.permission !== undefined) return "ACP cannot enforce native permissions.";
}

function presented(route, config) {
  const nativeFollowsParent = followsParent(route);
  return { ...route, followsParent: nativeFollowsParent && !route.acpBinding,
    ...(nativeFollowsParent && route.acpBinding ? { nativeFollowsParent: true } : {}), ...detailsFor(route, config) };
}

export async function manageRoutes(ctx, input) {
  const { action = "list", kind, section, name, field, value, confirm, backend, description, instructions, model } = input;
  if (!["list", "show", "probe", "set", "create"].includes(action) ||
      (kind !== undefined && !["native", "external"].includes(kind)) ||
      (action !== "list" && (typeof name !== "string" || !name))) {
    throw new CommandError("invalid_arguments", "Use list, show, probe or set with a valid target.");
  }
  const target = ["action", "kind", "section", "name"];
  requireFields(input, action === "list" ? ["action", "kind"] : action === "create"
    ? [...target, "description", "instructions", "model", "confirm"] : action === "set" ? [...target, "field", "value", "confirm"] :
    action === "probe" ? [...target, "backend", "model"] : target);
  if (["set", "create"].includes(action) && confirm !== true) {
    throw new CommandError("confirmation_required", "Set confirm to true to write configuration.");
  }

  const bindings = getExternalBindings(ctx);
  if (action === "list") return { routes: await listRoutes(ctx, bindings, kind) };
  if (action === "create") {
    if (kind === "external" || !sections.includes(section) || name.trim() !== name ||
        /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u.test(name) ||
        [description, instructions].some((item) => item !== undefined && (typeof item !== "string" || item.length > 4096))) {
      throw new CommandError("invalid_arguments", "Provide a valid native route name, section, and optional text.");
    }
    const routes = await readRoutes(ctx.cwd);
    if (canonicalRouteName(section, name) !== name ||
        routes.some((route) => route.section === section && canonicalRouteName(section, route.name) === name) ||
        section === "agents" && Object.hasOwn(bindings.roles, name)) {
      throw new CommandError("route_exists", "A route with this name already exists.");
    }
    if (model !== undefined && (typeof model !== "string" || !(await availableModels(ctx)).has(model))) {
      throw new CommandError("model_unavailable", "The requested native model is not available.");
    }
    const config = await readUserConfig();
    const fields = {
      ...(description?.trim() ? { description: description.trim() } : {}),
      ...(instructions?.trim() ? { [section === "agents" ? "prompt" : "prompt_append"]: instructions.trim() } : {}),
      ...(model !== undefined ? { model } : {}),
    };
    const source = createRoute(config.source, section, name, fields);
    await saveConfig(config, source);
    return { kind: "native", section, name, changed: true, scope: "user_config", restartRequired: true };
  }
  const mapped = Object.hasOwn(bindings.roles, name);
  const external = kind === "external" || (kind !== "native" && section !== "categories" && mapped);
  if (external) {
    if (backend !== undefined) throw new CommandError("invalid_arguments", "External probes do not accept a backend.");
    if (model !== undefined) throw new CommandError("invalid_arguments", "Candidate models are only accepted for native probes.");
    if (section !== undefined && section !== "agents") throw new CommandError("invalid_arguments", "External routes are roles, not categories.");
    if (action === "show") return describeExternal(bindings, name);
    if (action === "probe") return probeExternal(ctx, bindings, name);
    if (field !== "model") throw new CommandError("invalid_arguments", "Only the external model can be managed here.");
    return setExternalModel(ctx, bindings, name, value);
  }
  if (!sections.includes(section)) throw new CommandError("invalid_arguments", "Select agents or categories for a native route.");
  const route = (await listRoutes(ctx, bindings, "native")).find((entry) => entry.section === section && entry.name === name);
  if (!route) throw new CommandError("unknown_route", "The native route is not available.");
  const config = await readUserConfig();
  if (action === "show") {
    const problem = bindingProblem(route, config);
    return { ...presented(route, config), ...(problem ? { acpIncompatibility: problem } : {}) };
  }
  if (action === "probe" || field === "acpBinding") {
    if (section === "categories" && !Object.hasOwn(bindings, "categoryBindings")) {
      throw new CommandError("runtime_incompatible", "The external subagent runtime does not support category bindings.");
    }
    const saved = route.acpBinding;
    const clearingThinking = saved?.reasoning !== undefined && value?.backend === saved.backend &&
      value.model === saved.model && value.reasoning == null;
    if (action === "set" && (value === null || clearingThinking)) {
      return setNativeBinding(ctx, bindings, section, name, value);
    }
    const problem = bindingProblem(route, config);
    if (problem) throw new CommandError("incompatible_route", problem);
    if (action === "probe") {
      const candidate = model !== undefined;
      const binding = candidate ? { backend: backend === undefined ? route.acpBinding?.backend : backend, model }
        : backend === undefined ? route.acpBinding : { backend, model: null };
      if (!binding || typeof binding.backend !== "string") {
        throw new CommandError("invalid_arguments", "Provide a mapped backend or save an ACP binding before probing.");
      }
      const observation = await probeRoleBinding(ctx, bindings, binding);
      const showSaved = candidate || (backend !== undefined &&
        (route.acpBinding?.reasoning || observation.supportsReasoningOverride || observation.health.reasoning));
      return { kind: "native", section, name, acpBinding: binding,
        ...(showSaved ? { savedAcpBinding: route.acpBinding ?? null } : {}), ...observation };
    }
    return setNativeBinding(ctx, bindings, section, name, value);
  }
  const edited = await editFor(ctx, route, config, { field, value });
  if (edited !== config.source) await saveConfig(config, edited);
  return { section, name, field, value, changed: edited !== config.source, scope: "user_config" };
}
