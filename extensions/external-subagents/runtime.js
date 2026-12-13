import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { childFor } from "./external-subagents-child.js";

const prefix = "external-task/";
const acpPrefix = "acp:";
const rolePattern = /^external-[a-z0-9][a-z0-9-]*$/;
export function quoteExternalAssistantLog(text, model) {
  if (typeof model !== "string" || !model.startsWith(prefix)) return text;
  // Stock Task Output flattens assistant text and tool records into one
  // transcript. A printable marker keeps prose distinct even after trimming.
  const marker = /(^|\r\n?|\n)(?=tool(?:\[error\])?:)/giu;
  const quoted = text.replace(marker, "$1› ");
  const visible = stripVTControlCharacters(quoted).replace(/[\p{Cf}\p{Cs}]|[^\S\r\n\t ]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu, "");
  const visibleQuoted = visible.replace(marker, "$1› ");
  // Only remove controls if stock Web would otherwise uncover a bare marker.
  return visibleQuoted === visible ? quoted : visibleQuoted;
}

export function validManagedModel(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 160 &&
    value.trim() === value && !/[\s\p{Cs}\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value);
}

export function validReasoningId(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(value);
}

// Keep stock route names, including printable internal spaces; reject
// edge whitespace stripped by dispatch and control characters unsafe to display.
function validBoundTargetName(value) {
  return typeof value === "string" && value.length > 0 && value.trim() === value &&
    !/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u.test(value);
}

// Pure binding validation shared by the staged runtime and role management.
// Reasoning is an opaque ACP choice for an explicit model, never a native
// Thinking level. Backends must be mapped external roles, not chains.
export function validRoleBinding(value, roles) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  if (!Object.hasOwn(value, "backend") || !Object.hasOwn(value, "model") ||
      Object.keys(value).some((key) => !["backend", "model", "reasoning"].includes(key))) return false;
  if (roles === null || typeof roles !== "object" || Array.isArray(roles)) return false;
  if (typeof value.backend !== "string" || !Object.hasOwn(roles, value.backend)) return false;
  if (value.model !== null && !validManagedModel(value.model)) return false;
  return !Object.hasOwn(value, "reasoning") || value.reasoning == null ||
    (value.model !== null && validReasoningId(value.reasoning));
}

function canonicalBinding(binding) {
  return {
    backend: binding.backend, model: binding.model,
    ...(Object.hasOwn(binding, "reasoning") && binding.reasoning != null ? { reasoning: binding.reasoning } : {}),
  };
}

export function validateRoleBindings(bindings, roles) {
  if (bindings === undefined) return {};
  if (bindings === null || typeof bindings !== "object" || Array.isArray(bindings)) {
    throw new Error("Role bindings must be an object mapping native roles to { backend, model, reasoning? }");
  }
  const mapped = roles !== null && typeof roles === "object" && !Array.isArray(roles) ? roles : {};
  const normalized = {};
  for (const [role, binding] of Object.entries(bindings)) {
    // Stock agents record keys are string2() like categories: any
    // trimmed nonempty inert name. The only name deny preserved is a
    // collision with a mapped external role.
    if (!validBoundTargetName(role)) throw new Error("Invalid bound role name");
    if (Object.hasOwn(mapped, role)) throw new Error(`Bound role ${role} collides with an external role`);
    if (!validRoleBinding(binding, mapped)) {
      throw new Error(`Invalid binding for role ${role}: expected { backend, model, reasoning? } with a mapped external role and valid ACP options`);
    }
    Object.defineProperty(normalized, role, {
      value: canonicalBinding(binding),
      enumerable: true, writable: true, configurable: true,
    });
  }
  return normalized;
}

// Category bindings use the exact same binding shape as role
// bindings. Categories are a disjoint namespace from roles and from
// external agents: a category named like a role (including an
// external-* name) is independent and a binding for one never implies
// a binding for the other, so no external-namespace collision check
// applies here.
export function validateCategoryBindings(bindings, roles) {
  if (bindings === undefined) return {};
  if (bindings === null || typeof bindings !== "object" || Array.isArray(bindings)) {
    throw new Error("Category bindings must be an object mapping native categories to { backend, model, reasoning? }");
  }
  const mapped = roles !== null && typeof roles === "object" && !Array.isArray(roles) ? roles : {};
  const normalized = {};
  for (const [category, binding] of Object.entries(bindings)) {
    if (!validBoundTargetName(category)) throw new Error("Invalid bound category name");
    if (!validRoleBinding(binding, mapped)) {
      throw new Error(`Invalid binding for category ${category}: expected { backend, model, reasoning? } with a mapped external role and valid ACP options`);
    }
    // defineProperty so special literal names (__proto__, constructor)
    // become own properties instead of mutating the prototype.
    Object.defineProperty(normalized, category, {
      value: canonicalBinding(binding),
      enumerable: true, writable: true, configurable: true,
    });
  }
  return normalized;
}

export function loadExternalManifest(env) {
  const path = env.OMO_EXTERNAL_SUBAGENTS_MANIFEST;
  if (path === undefined) return { roles: {}, managedModels: {}, roleBindings: {}, categoryBindings: {}, disabledBackends: {} };
  if (!isAbsolute(path)) throw new Error("External subagent manifest path must be absolute");
  const source = readFileSync(path, "utf8");
  const manifest = JSON.parse(source);
  if (manifest === null || typeof manifest !== "object" || manifest.version !== 1 ||
      manifest.roles === null || typeof manifest.roles !== "object" || Array.isArray(manifest.roles)) {
    throw new Error("Invalid external subagent manifest version or roles");
  }
  for (const [role, module] of Object.entries(manifest.roles)) {
    if (!rolePattern.test(role) || typeof module !== "string" || !isAbsolute(module)) {
      throw new Error("External subagent manifest requires external roles and absolute module paths");
    }
  }
  const managedModels = Object.hasOwn(manifest, "managedModels") ? manifest.managedModels : {};
  if (!managedModels || typeof managedModels !== "object" || Array.isArray(managedModels) ||
      Object.entries(managedModels).some(([role, model]) =>
        !Object.hasOwn(manifest.roles, role) || (model !== null && !validManagedModel(model)))) {
    throw new Error("Managed models require mapped roles and valid ACP model IDs or null");
  }
  const roleBindings = Object.hasOwn(manifest, "roleBindings")
    ? validateRoleBindings(manifest.roleBindings, manifest.roles) : {};
  const categoryBindings = Object.hasOwn(manifest, "categoryBindings")
    ? validateCategoryBindings(manifest.categoryBindings, manifest.roles) : {};
  const disabledBackends = Object.hasOwn(manifest, "disabledBackends") ? manifest.disabledBackends : {};
  if (!disabledBackends || typeof disabledBackends !== "object" || Array.isArray(disabledBackends) ||
      Object.entries(disabledBackends).some(([role, disabled]) =>
        !Object.hasOwn(manifest.roles, role) || disabled !== true)) {
    throw new Error("Disabled backends require mapped roles with true values");
  }
  return { path, source, roles: manifest.roles, managedModels, roleBindings, categoryBindings, disabledBackends };
}

export function loadManifest(env) {
  return loadExternalManifest(env).roles;
}

function failure(message) {
  return { kind: "error", error: { code: "invalid_target", message } };
}

function reserved(model) {
  return typeof model === "string" && model.trim().startsWith(prefix);
}

function isAcpModelRef(value) {
  return typeof value === "string" && value.trim().startsWith(acpPrefix);
}

function parseAcpModelRef(value) {
  if (typeof value !== "string" || value.trim() !== value || !value.startsWith(acpPrefix)) return undefined;
  const rest = value.slice(acpPrefix.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return undefined;
  const backend = rest.slice(0, slash);
  const modelId = rest.slice(slash + 1);
  if (!rolePattern.test(backend) || !validManagedModel(modelId)) return undefined;
  return { backend, modelId };
}

function encodeSentinel(backend, modelId) {
  return modelId === undefined ? `${prefix}${backend}` : `${prefix}${backend}/${encodeURIComponent(modelId)}`;
}

function parseSentinel(value) {
  if (typeof value !== "string" || value.trim() !== value || !value.startsWith(prefix)) return undefined;
  const rest = value.slice(prefix.length);
  const slash = rest.indexOf("/");
  if (slash === -1) return rolePattern.test(rest) ? { backend: rest, modelId: undefined } : undefined;
  if (slash === 0 || slash === rest.length - 1) return undefined;
  const backend = rest.slice(0, slash);
  if (!rolePattern.test(backend)) return undefined;
  const encoded = rest.slice(slash + 1);
  let modelId;
  try {
    modelId = decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
  if (!validManagedModel(modelId) || encodeURIComponent(modelId) !== encoded) return undefined;
  return { backend, modelId };
}

function resolveRequestedModel(model, targetBackend, label) {
  if (model === undefined) return { ok: true, modelId: undefined };
  if (reserved(model)) return { ok: false, error: "External task routes cannot be used as models" };
  if (!isAcpModelRef(model)) return { ok: false, error: `${label} do not accept an explicit model` };
  const parsed = parseAcpModelRef(model);
  if (!parsed) return { ok: false, error: "Invalid ACP model reference; expected acp:<external-role>/<model-id>" };
  if (parsed.backend !== targetBackend) {
    return { ok: false, error: `ACP model backend ${parsed.backend} does not match target backend ${targetBackend}` };
  }
  return { ok: true, modelId: parsed.modelId };
}

export function withAcpDagModels(receipt, taskRecord) {
  const details = receipt.details;
  const snapshot = details?.snapshot ?? details?.result?.snapshot;
  if (!Array.isArray(snapshot?.nodes)) return receipt;
  let changed = false;
  const nodes = snapshot.nodes.map((node) => {
    if (!node.taskId) return node;
    const task = taskRecord(node.taskId);
    if (!reserved(task?.model) || !task.effective_model || task.owner?.kind !== "dag" ||
        task.owner.runId !== snapshot.runId || task.owner.nodeId !== node.id) return node;
    changed = true;
    return { ...node, effective_model: task.effective_model };
  });
  if (!changed) return receipt;
  const view = { ...snapshot, nodes };
  return { ...receipt, details: details.snapshot
    ? { ...details, snapshot: view }
    : { ...details, result: { ...details.result, snapshot: view } } };
}

function externalRole(role) {
  return typeof role === "string" && role.trim().startsWith("external-");
}

function checkExecutionScope(role, request, agents, config, label) {
  // config.agents entries are optional overrides: stock synthesized
  // agents exist only in the loaded agent registry, so a missing
  // configured entry is valid and must not be dereferenced.
  const configured = config.agents?.[role];
  const agent = agents[role];
  if ((configured?.execution_mode !== undefined && configured.execution_mode !== "in-process") ||
      (request.execution_mode !== undefined && request.execution_mode !== "in-process") ||
      (agent?.executionMode !== undefined && agent.executionMode !== "in-process") ||
      (request.execution_mode === undefined && configured?.execution_mode === undefined &&
       agent?.executionMode === undefined && config.task?.default_execution_mode !== undefined &&
       !["auto", "in-process"].includes(config.task.default_execution_mode))) {
    return `${label} require in-process execution`;
  }
  if (configured?.tools !== undefined || configured?.disallowed_tools !== undefined ||
      agent?.tools !== undefined || agent?.disallowedTools !== undefined) {
    return "External adapters cannot enforce tool scope restrictions";
  }
  if (configured?.permission !== undefined || agent?.permission !== undefined) {
    return "External adapters cannot enforce native permissions";
  }
}
function isBackendDisabled(disabledBackends, backend) {
  return Object.hasOwn(disabledBackends ?? {}, backend) && disabledBackends[backend] === true;
}
function checkRole(role, request, agents, config, modules, manifestError, disabledBackends) {
  if (!rolePattern.test(role)) return "Invalid external subagent role";
  if (manifestError) return `External subagent manifest unavailable: ${manifestError.message}`;
  if (!Object.hasOwn(config.agents ?? {}, role) || !Object.hasOwn(agents, role) || agents[role].disable === true ||
      config.agents[role].disable === true) return `External subagent ${role} is not explicitly enabled`;
  if (!Object.hasOwn(modules, role)) return `External subagent ${role} has no adapter`;
  if (isBackendDisabled(disabledBackends, role)) return `External subagent backend ${role} is disabled`;
  const modelCheck = resolveRequestedModel(request.model, role, "External subagents");
  if (!modelCheck.ok) return modelCheck.error;
  return checkExecutionScope(role, request, agents, config, "External subagents");
}
function checkBoundRole(role, request, agents, config, modules, binding, disabledBackends) {
  if (!validBoundTargetName(role)) return "Invalid bound subagent role";
  // The manifest binding plus the loaded agent registry are the opt-in:
  // stock synthesized agents need no config.agents entry. A present
  // config override still applies (including disable).
  if (!Object.hasOwn(agents, role) || agents[role].disable === true ||
      config.agents?.[role]?.disable === true) return `Subagent ${role} is not explicitly enabled`;
  if (!binding || !Object.hasOwn(modules, binding.backend)) return `Bound subagent ${role} backend has no adapter`;
  if (isBackendDisabled(disabledBackends, binding.backend)) return `Bound subagent ${role} backend ${binding.backend} is disabled`;
  const modelCheck = resolveRequestedModel(request.model, binding.backend, "Bound subagents");
  if (!modelCheck.ok) return modelCheck.error;
  return checkExecutionScope(role, request, agents, config, "Bound subagents");
}
function checkBoundCategory(category, request, config, modules, binding, disabledBackends) {
  if (!validBoundTargetName(category)) return "Invalid bound subagent category";
  const configured = Object.hasOwn(config.categories ?? {}, category) ? config.categories[category] : undefined;
  if (configured?.disable === true) return `Subagent category ${category} is not explicitly enabled`;
  if (!binding || !Object.hasOwn(modules, binding.backend)) return `Bound subagent category ${category} backend has no adapter`;
  if (isBackendDisabled(disabledBackends, binding.backend)) return `Bound subagent category ${category} backend ${binding.backend} is disabled`;
  const modelCheck = resolveRequestedModel(request.model, binding.backend, "Bound categories");
  if (!modelCheck.ok) return modelCheck.error;
  // A built-in category needs no config entry. The native category metadata
  // lookup checks that it exists; no synthetic agent config is needed.
  if (request.execution_mode !== undefined && request.execution_mode !== "in-process") {
    return "Bound categories require in-process execution";
  }
  if (configured?.execution_mode !== undefined && configured.execution_mode !== "in-process") {
    return "Bound categories require in-process execution";
  }
  if (request.execution_mode === undefined && configured?.execution_mode === undefined &&
      config.task?.default_execution_mode !== undefined &&
      !["auto", "in-process"].includes(config.task.default_execution_mode)) {
    return "Bound categories require in-process execution";
  }
  if (configured?.permission !== undefined) {
    return "External adapters cannot enforce native permissions";
  }
  // OmoCategoryConfigObjectSchema allows tools:record(string,boolean);
  // configured tool restrictions cannot be enforced by an ACP adapter.
  if (configured?.tools !== undefined) {
    return "External adapters cannot enforce tool scope restrictions";
  }
}

export function createBridge({ env, agents, config, native, resolve, toPlan, canonicalCategory, categoryInfo, categoryPromptAppend, openJournal }) {
  let modules = {};
  let managedModels = {};
  let roleBindings = {};
  let categoryBindings = {};
  const ambiguousCategories = new Set();
  let disabledBackends = {};
  let manifestError;
  try {
    ({ roles: modules, managedModels, roleBindings, categoryBindings, disabledBackends } = loadExternalManifest(env));
    const normalized = new Map();
    for (const [category, binding] of Object.entries(categoryBindings)) {
      const name = canonical(category);
      if (name !== category && Object.hasOwn(categoryBindings, name)) continue;
      if (normalized.has(name)) ambiguousCategories.add(name);
      normalized.set(name, binding);
    }
    categoryBindings = Object.fromEntries(normalized);
  } catch (error) {
    manifestError = error instanceof Error ? error : new Error(String(error));
  }
  // Unmapped roles stay native; an invalid manifest fails closed for external names.
  // Bound native routes come from the validated manifest only.
  function canonical(category) {
    if (typeof category !== "string") return category;
    const trimmed = category.trim();
    return typeof canonicalCategory === "function" ? canonicalCategory(trimmed) : trimmed;
  }
  function boundBinding(role) {
    if (manifestError !== undefined || typeof role !== "string") return undefined;
    const trimmed = role.trim();
    return Object.hasOwn(roleBindings, trimmed) ? roleBindings[trimmed] : undefined;
  }
  function boundCategoryBinding(category) {
    if (manifestError !== undefined || typeof category !== "string") return undefined;
    const name = canonical(category);
    return Object.hasOwn(categoryBindings, name) ? categoryBindings[name] : undefined;
  }
  function routedRole(role) {
    return (externalRole(role) && (manifestError !== undefined || Object.hasOwn(modules, role.trim()))) ||
      boundBinding(role) !== undefined;
  }
  function routedCategory(category) {
    return ambiguousCategories.has(canonical(category)) || boundCategoryBinding(category) !== undefined;
  }
  function validateSpec(spec) {
    const role = spec.agentType;
    const category = spec.category;
    if (ambiguousCategories.has(canonical(category))) {
      throw new Error(`Ambiguous ACP bindings for category ${canonical(category)}; use the canonical category name.`);
    }
    const bound = boundBinding(role);
    const boundCategory = boundCategoryBinding(category);
    if (bound && boundCategory) throw new Error("External task route and agent type do not match");
    const sentinel = parseSentinel(spec.model);
    if (boundCategory) {
      if (!sentinel || sentinel.backend !== boundCategory.backend) throw new Error("External task route and category do not match");
      const error = checkBoundCategory(canonical(category), {}, config(), modules, boundCategory, disabledBackends);
      if (error) throw new Error(error);
    } else {
      const routed = routedRole(role);
      if (!routed && !reserved(spec.model)) return false;
      if (!routed || !sentinel || sentinel.backend !== (bound?.backend ?? role)) throw new Error("External task route and agent type do not match");
      const error = bound
        ? checkBoundRole(role, {}, agents, config(), modules, bound, disabledBackends)
        : checkRole(role, {}, agents, config(), modules, manifestError, disabledBackends);
      if (error) throw new Error(error);
    }
    if (spec.toolAllowlist !== undefined || spec.toolDenylist !== undefined ||
        spec.memberScopedTools !== undefined || spec.memberScopedToolNames !== undefined ||
        spec.kernelTools !== undefined) {
      throw new Error("External adapters cannot enforce tool scope restrictions");
    }
    return true;
  }
  function wrapRunner(runner, mode) {
    async function startStaged(spec) {
      if (validateSpec(spec)) {
        if (mode !== "in-process") throw new Error("External subagents cannot run in process mode");
        const oneShotModel = parseSentinel(spec.model)?.modelId;
        const bound = boundBinding(spec.agentType) ?? boundCategoryBinding(spec.category);
        if (bound) {
          const modelOverride = oneShotModel !== undefined ? oneShotModel : (bound.model ?? undefined);
          // An explicit different one-shot model must not inherit saved Thinking for another model.
          const reasoningOverride = oneShotModel !== undefined
            ? (oneShotModel === bound.model ? bound.reasoning : undefined)
            : bound.reasoning;
          return childFor(spec, {
            modulePath: modules[bound.backend], modelOverride,
            bound: true, reasoningOverride, requireWireModel: oneShotModel !== undefined, openJournal,
          });
        }
        return childFor(spec, {
          modulePath: modules[spec.agentType],
          modelOverride: oneShotModel !== undefined ? oneShotModel : (managedModels[spec.agentType] ?? undefined),
          requireWireModel: oneShotModel !== undefined,
          openJournal,
        });
      }
      if (runner.startStaged) return runner.startStaged(spec);
      const child = await runner.start(spec);
      return { child, firstPrompt: spec.prompt, begin: () => ({ turnId: "initial", outcome: child.waitForOutcome() }) };
    }
    return {
      ...runner,
      async start(spec) {
        if (!validateSpec(spec)) return runner.start(spec);
        const stage = await startStaged(spec);
        stage.begin();
        return stage.child;
      },
      ...(mode === "in-process" ? { startStaged } : {}),
      ...(runner.resume ? { async resume(spec, ...args) {
        if (validateSpec(spec)) throw new Error("External subagent runs cannot be restored or replayed");
        return runner.resume(spec, ...args);
      } } : {}),
    };
  }
  return {
    isExternalRoute: routedRole,
    isExternalCategoryRoute: routedCategory,
    planner: (stock) => (request, currentConfig) => {
      const role = request.subagent_type;
      if (typeof request.category === "string" && role === undefined && ambiguousCategories.has(canonical(request.category))) {
        return failure(`Ambiguous ACP bindings for category ${canonical(request.category)}; use the canonical category name.`);
      }
      if (typeof request.category === "string" && request.subagent_type === undefined &&
          boundCategoryBinding(request.category) !== undefined) {
        const bound = boundCategoryBinding(request.category);
        const name = canonical(request.category);
        const effectiveConfig = currentConfig ?? config();
        const error = checkBoundCategory(name, request, effectiveConfig, modules, bound, disabledBackends);
        if (error) return failure(error);
        const oneShotModel = parseAcpModelRef(request.model)?.modelId;
        const sentinel = encodeSentinel(bound.backend, oneShotModel);
        // Preferred (staged) path: validate existence and prompt-append
        // via the extracted native category helper without calling the
        // stock planner, so no native model-registry lookup, round-robin
        // distribution, or available-model-dependent resolution runs.
        if (typeof categoryInfo === "function") {
          const info = categoryInfo(name, effectiveConfig);
          if (!info?.known) return failure(`Category "${name}" not found.`);
          if (info.disabled) return failure(`Category "${info.category ?? name}" is disabled by omo.json`);
          return {
            kind: "resolved",
            plan: {
              model: sentinel,
              category: info.category ?? name,
              agentExecutionMode: "in-process",
              ...(info.promptAppend !== undefined ? { promptAppend: info.promptAppend } : {}),
            },
          };
        }
        // Fallback for runtime-only consumers without native Wy/Zc/Vy/Ky:
        // ask the stock planner so existence, disabled and prompt-append
        // rules stay stock; only a model_unavailable stock result
        // (category exists, no native model) falls back to a plan built
        // from stock definitions without the model registry. The staged
        // bundle always provides categoryInfo, so this path never runs
        // at the actual OMO boundary.
        const stockResult = stock(request.model === undefined ? request : { ...request, model: undefined }, currentConfig);
        if (stockResult.kind === "resolved") {
          const stockPlan = stockResult.plan ?? {};
          const plan = {
            model: sentinel,
            category: stockPlan.category ?? name,
            agentExecutionMode: "in-process",
            ...(stockPlan.promptAppend !== undefined ? { promptAppend: stockPlan.promptAppend } : {}),
          };
          return { kind: "resolved", plan };
        }
        if (stockResult.kind !== "error" || stockResult.error?.code !== "model_unavailable") return stockResult;
        let promptAppend;
        if (typeof categoryPromptAppend === "function") {
          promptAppend = categoryPromptAppend(name, effectiveConfig);
        } else {
          promptAppend = Object.hasOwn(effectiveConfig.categories ?? {}, name) ? effectiveConfig.categories[name]?.prompt_append : undefined;
        }
        return {
          kind: "resolved",
          plan: {
            model: sentinel,
            category: name,
            agentExecutionMode: "in-process",
            ...(promptAppend !== undefined ? { promptAppend } : {}),
          },
        };
      }
      if (routedRole(role)) {
        const bound = boundBinding(role);
        const effectiveConfig = currentConfig ?? config();
        const error = bound
          ? checkBoundRole(role, request, agents, effectiveConfig, modules, bound, disabledBackends)
          : checkRole(role, request, agents, effectiveConfig, modules, manifestError, disabledBackends);
        if (error) return failure(error);
        const oneShotModel = parseAcpModelRef(request.model)?.modelId;
        const result = resolve(role, encodeSentinel(bound?.backend ?? role, oneShotModel));
        return result.kind === "resolved" ? { kind: "resolved", plan: { ...toPlan(result), agentExecutionMode: "in-process" } }
          : failure(`Cannot resolve ${bound ? "bound" : "external"} subagent ${role}`);
      }
      if (reserved(request.model)) return failure("External task routes cannot be used as models");
      if (isAcpModelRef(request.model)) return failure("ACP model references require an ACP-routed target");
      const result = stock(request, currentConfig);
      return result.kind === "resolved" && reserved(result.plan.model) ? failure("External task routes cannot be used as models") : result;
    },
    factories: {
      inProcess: (context) => wrapRunner(native.inProcess(context), "in-process"),
      process: (context) => wrapRunner(native.process(context), "process"),
    },
  };
}
