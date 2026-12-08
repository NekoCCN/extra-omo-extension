// /acp-model — manage ACP backends in the manifest.
//
// TUI and RPC share one handler. RPC uses `--json` and answers with the shared
// machine envelope; the TUI picker only opens in a real terminal so scripted
// callers never block on a dialog.
import { CommandError, machineCommand, requireFields } from "../shared/command.js";
import {
  agentModels,
  catalogueModels,
  discoverToolModels,
  listAgents,
  probeAgent,
  setAgentEnabled,
  setAgentModel,
} from "./agents.js";

const MAX_TOOL_TEXT_CHARS = 8000;

export const acpModelsSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    backend: {
      type: "string",
      minLength: 1,
      description: "Optional ACP external role (e.g. external-codex) or backend name (e.g. codex) to filter discovery.",
    },
  },
};

const stagedScopeNote = "仅保存至 ACP manifest（独立于原生 OMO 配置中的角色注册）；下一个 staged 运行时 / 重启 OMO 后生效。";

function agentLabel(agent) {
  const state = agent.enabled ? "已启用" : "已禁用";
  const model = agent.managedModel ?? "适配器默认";
  const mode = agent.managed ? "托管" : "只读";
  const bindings = [
    ...(agent.boundRoles?.length ? [`角色:${agent.boundRoles.join(",")}`] : []),
    ...(agent.boundCategories?.length ? [`分类:${agent.boundCategories.join(",")}`] : []),
  ].join(" ");
  return `ACP  ${agent.role}  ·  ${state}  ·  ${model} (${mode})${bindings ? `  ·  绑定 ${bindings}` : ""}`;
}

function modelLabel(item) {
  const id = item?.id ?? "";
  const label = item?.label ?? id;
  if (!label) return "Unknown";
  return id && label !== id ? `${label} · ${id}` : label;
}

function summarizeHealth(role, probed) {
  const health = probed.health ?? {};
  const status = health.status ?? "unavailable";
  const count = health.model?.choices?.length ?? 0;
  const selected = health.model?.selected ?? "未知";
  const verify = health.verification ?? "not_run";
  return status === "ready"
    ? `${role}：${status}（${count} 个已通告模型，当前 ${selected}，Verify：${verify}）`
    : `${role}：${status}${health.auth === "required" ? "（需要认证）" : ""}（Verify：${verify}）`;
}

async function confirmSaveModel(ctx, role, currentModel, nextModel) {
  const title = nextModel === null ? `清除 ${role} 的直接角色默认模型？` : `设置 ${role} 的直接角色默认模型？`;
  const message = `${currentModel ?? "适配器默认"} → ${nextModel ?? "适配器默认"}\n${stagedScopeNote}`;
  if (!await ctx.ui.confirm(title, message)) return false;
  await setAgentModel(ctx, role, nextModel);
  ctx.ui.notify(
    nextModel === null
      ? `已清除 ${role} 的直接角色默认模型（恢复适配器默认）；${stagedScopeNote}`
      : `已保存 ${role} 默认模型为 ${nextModel}；${stagedScopeNote}`,
    "info",
  );
  return true;
}

function nonSelectableSummary(roleEntry, model) {
  switch (model.reason) {
    case "override_unsupported":
      return "仅只读通告（不支持模型覆盖）";
    case "non_portable_model_id":
      return "不可派发（模型 ID 不可移植）";
    case "backend_disabled":
      return "不可派发（后端已禁用）";
    default:
      return `不可派发（状态：${roleEntry.status}）`;
  }
}

async function browseCatalogueModels(ctx, picker, isActive) {
  const { agents } = listAgents(ctx);
  const disabledCount = agents.filter((agent) => !agent.enabled).length;
  ctx.ui.notify("正在探测已启用 ACP 后端的模型列表（不发模型请求）…", "info");
  const catalogue = await catalogueModels(ctx);
  if (!isActive()) return;
  if (!catalogue.roles.length) {
    ctx.ui.notify(
      disabledCount
        ? "没有已启用的 ACP 后端（已禁用后端不会出现在跨后端模型列表中）。"
        : "清单里还没有已启用的 ACP 后端。",
      "warning",
    );
    return;
  }

  const items = [];
  const entriesByValue = new Map();
  const reserveValue = (candidate) => {
    let key = candidate;
    let index = 1;
    while (entriesByValue.has(key)) key = `${candidate}#${index++}`;
    return key;
  };

  for (const roleEntry of catalogue.roles) {
    if (roleEntry.models.length > 0) {
      roleEntry.models.forEach((model, idx) => {
        const refOrId = model.ref ?? `${roleEntry.role} / ${model.id ?? "无效模型ID"}`;
        const displayName = model.label && model.label !== model.id ? ` · ${model.label}` : "";
        const stateTag = model.selectable
          ? (model.id === roleEntry.selected ? "可单次派发 · 当前选中" : "可单次派发")
          : nonSelectableSummary(roleEntry, model);
        const value = reserveValue(model.ref ?? `unportable:${roleEntry.role}:${idx}`);
        entriesByValue.set(value, { kind: "model", roleEntry, model, stateTag });
        items.push({
          value,
          label: `${refOrId}${displayName}  ·  ${stateTag}（${roleEntry.backend}）`,
        });
      });
    } else {
      const detail = roleEntry.status === "ready"
        ? "无已通告模型（ready）"
        : `探测失败 / 无可用模型（${roleEntry.status}${roleEntry.auth === "required"
          ? " · 需要认证"
          : (roleEntry.errorCode ?? roleEntry.error)
            ? ` · ${roleEntry.errorCode ?? roleEntry.error}`
            : ""}）`;
      const value = reserveValue(`backend:${roleEntry.role}`);
      entriesByValue.set(value, { kind: "backend", roleEntry, detail });
      items.push({
        value,
        label: `${roleEntry.role}  ·  ${detail}`,
      });
    }
  }

  const details = [
    "展示已启用 ACP 后端的通告模型与精确派发引用（acp:<external-role>/<model-id>）；不发送模型请求，不注册到全局 /model。",
    "「可单次派发」需后端 ready、支持模型覆盖且 ID 可移植（无需 managedModels）；「仅只读通告」与无模型/失败后端也会列出。",
    ...(disabledCount ? [`已跳过 ${disabledCount} 个已禁用后端（可在主列表查看或启用）。`] : []),
  ];

  const chosen = await picker.pickList(ctx.ui, {
    title: "模型列表",
    search: true,
    details,
    items,
  });
  if (chosen === undefined || !isActive()) return;
  const entry = entriesByValue.get(chosen);
  if (!entry) return;
  if (entry.kind === "backend") {
    ctx.ui.notify(`${entry.roleEntry.role}：${entry.detail}`, "warning");
    return;
  }
  if (entry.model.selectable && entry.model.ref) {
    ctx.ui.notify(
      `单次派发模型引用：${entry.model.ref}（用于 Task/DAG 的 model 参数；不会写入全局 /model 或 manifest）`,
      "info",
    );
    return;
  }
  ctx.ui.notify(
    `不可单次派发：${entry.model.ref ?? entry.model.id ?? entry.roleEntry.role}（${entry.stateTag}）`,
    "warning",
  );
}

async function browseAdvertisedModels(ctx, picker, agent, probe) {
  const choices = probe.health?.model?.choices ?? [];
  if (!choices.length) {
    ctx.ui.notify(`${agent.role} 未通告可选模型（状态：${probe.health?.status ?? "unknown"}）。`, "warning");
    return false;
  }
  const writable = agent.managed && probe.supportsModelOverride;
  const chosen = await picker.pickList(ctx.ui, {
    title: `已通告模型 · ${agent.role}${writable ? "" : " · 只读"}`,
    search: true,
    details: [
      `状态：${probe.health?.status ?? "unknown"}  ·  当前选中：${probe.health?.model?.selected ?? "未知"}  ·  已保存默认：${agent.managedModel ?? "适配器默认"}`,
      writable
        ? "选择模型并确认后可设为直接角色默认模型（仅写入 ACP manifest；下一个 staged 运行时 / 重启 OMO 后生效）。"
        : `${!agent.managed ? "此角色未开启 managedModels" : "此适配器未启用模型覆盖"}，仅支持只读搜索与查看。`,
    ],
    selected: agent.managedModel ?? probe.health?.model?.selected ?? undefined,
    items: choices.map((item) => ({ value: item.id, label: modelLabel(item) })),
  });
  if (chosen === undefined) return false;
  if (!writable) {
    ctx.ui.notify(`仅只读查看：${chosen}（${agent.role} 为只读默认模型，未修改配置）。`, "info");
    return false;
  }
  if (!chosen || chosen === agent.managedModel) return false;
  return confirmSaveModel(ctx, agent.role, agent.managedModel, chosen);
}

async function manageRole(ctx, picker, role, isActive) {
  let probe;
  while (isActive()) {
    const agent = listAgents(ctx).agents.find((entry) => entry.role === role);
    if (!agent) return;
    const health = probe?.health;
    const details = [
      `角色：${agent.role}  ·  开关：${agent.enabled ? "已启用" : "已禁用"}  ·  默认模型设置：${agent.managed ? "托管（可改）" : "只读"}`,
      `已保存默认模型：${agent.managedModel ?? "适配器默认"}`,
      `已绑定原生角色：${agent.boundRoles.length ? agent.boundRoles.join("、") : "无"}`,
      `已绑定原生分类：${agent.boundCategories.length ? agent.boundCategories.join("、") : "无"}`,
      health
        ? `探测状态：${health.status}  ·  认证：${health.auth ?? "unknown"}  ·  Verify：${health.verification ?? "not_run"}  ·  选中：${health.model?.selected ?? "未知"}（已通告 ${health.model?.choices?.length ?? 0} 个）`
        : "探测状态：未探测（查看模型或预检健康不会发送模型请求）",
      stagedScopeNote,
    ];
    const items = [
      { value: "models", label: "查看所有已通告模型（可搜索，支持只读）" },
      ...(agent.managed ? [{ value: "set", label: "设置直接角色默认模型（需探测与确认）" }] : []),
      ...(agent.managed && agent.managedModel !== null
        ? [{ value: "clear", label: "清除直接角色默认模型（恢复适配器默认，需确认）" }]
        : []),
      agent.enabled
        ? { value: "disable", label: "禁用此 ACP 后端（fail-closed，需确认）" }
        : { value: "enable", label: "启用此 ACP 后端（需确认）" },
      { value: "health", label: probe ? "重新预检健康状态（不发模型请求）" : "预检健康状态（不发模型请求）" },
      { value: "verify", label: "执行付费 Verify 探测（将发送 1 次模型请求，需确认）" },
      { value: "back", label: "返回角色列表" },
    ];
    const action = await picker.pickList(ctx.ui, { title: `ACP 后端 · ${agent.role}`, details, items });
    if (!action || action === "back" || !isActive()) return;
    try {
      if (action === "health") {
        ctx.ui.notify(`正在预检 ${role}（不发模型请求）…`, "info");
        probe = await probeAgent(ctx, role, { verify: false });
        ctx.ui.notify(summarizeHealth(role, probe), probe.health?.status === "ready" ? "info" : "warning");
      } else if (action === "verify") {
        if (!await ctx.ui.confirm(
          `确认对 ${role} 执行付费 Verify？`,
          "这将向该 ACP 后端发送 1 次模型请求以验证端到端响应（可能产生费用）。",
        )) continue;
        ctx.ui.notify(`正在验证 ${role}（发送 1 次模型请求）…`, "info");
        probe = await probeAgent(ctx, role, { verify: true });
        ctx.ui.notify(summarizeHealth(role, probe), probe.health?.verification === "passed" ? "info" : "warning");
      } else if (action === "models") {
        if (!probe) {
          ctx.ui.notify(`正在探测 ${role} 的已通告模型（不发模型请求）…`, "info");
          probe = await probeAgent(ctx, role, { verify: false });
        }
        if (await browseAdvertisedModels(ctx, picker, agent, probe)) probe = undefined;
      } else if (action === "set") {
        if (!probe) {
          ctx.ui.notify(`正在探测 ${role} 的已通告模型（不发模型请求）…`, "info");
          probe = await probeAgent(ctx, role, { verify: false });
        }
        const models = [...new Set((probe.health?.model?.choices ?? []).map(({ id }) => id).filter(Boolean))];
        if (!probe.supportsModelOverride || !models.length) {
          ctx.ui.notify(`${role} 未启用模型覆盖或未通告可选模型（状态：${probe.health?.status ?? "unknown"}）。`, "warning");
          continue;
        }
        const chosen = await picker.pickModel(ctx.ui, models, `ACP · ${role}`, "");
        if (chosen === undefined || chosen === agent.managedModel) continue;
        if (await confirmSaveModel(ctx, role, agent.managedModel, chosen)) probe = undefined;
      } else if (action === "clear") {
        if (await confirmSaveModel(ctx, role, agent.managedModel, null)) probe = undefined;
      } else if (action === "enable" || action === "disable") {
        const nextEnabled = action === "enable";
        const effect = nextEnabled
          ? "启用后，直接角色与绑定到此后端的原生角色/分类将在下一个 staged 运行时恢复路由。"
          : "禁用后，该后端仍保持注册，但直接角色与所有绑定到此后端的原生角色/分类将 fail-closed，不会回退到原生模型。";
        if (!await ctx.ui.confirm(`${nextEnabled ? "启用" : "禁用"} ACP 后端 ${role}？`, `${effect}\n${stagedScopeNote}`)) continue;
        await setAgentEnabled(ctx, role, nextEnabled);
        ctx.ui.notify(`已${nextEnabled ? "启用" : "禁用"} ${role}；${stagedScopeNote}`, "info");
      }
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      if (isActive()) ctx.ui.notify(error.message, "error");
    }
  }
}

function createHandler(isActive) {
  return async function handler(args, ctx) {
    const run = async (input) => {
      const { action = "list", role, verify, model, confirm } = input ?? {};
      if (action === "list") {
        requireFields(input, ["action"]);
        return listAgents(ctx);
      }
      if (action === "models") {
        requireFields(input, ["action", "role"]);
        if (role === undefined) return catalogueModels(ctx);
        if (typeof role !== "string" || !role) throw new CommandError("invalid_arguments", "role must be a non-empty string");
        return agentModels(ctx, role);
      }
      if (action === "health") {
        requireFields(input, ["action", "role", "verify", "model", "confirm"]);
        if (typeof role !== "string" || !role) throw new CommandError("invalid_arguments", "role is required for health");
        if (verify !== undefined && typeof verify !== "boolean") {
          throw new CommandError("invalid_arguments", "verify must be a boolean");
        }
        if (confirm !== undefined && typeof confirm !== "boolean") {
          throw new CommandError("invalid_arguments", "confirm must be a boolean");
        }
        if (model !== undefined && model !== null && typeof model !== "string") {
          throw new CommandError("invalid_arguments", "model must be a string or null");
        }
        if (verify === true && confirm !== true) {
          throw new CommandError("confirmation_required", "Verification sends one model prompt; set confirm to true.");
        }
        return probeAgent(ctx, role, { verify: verify === true, model });
      }
      if (action === "set") {
        requireFields(input, ["action", "role", "model", "confirm"]);
        if (typeof role !== "string" || !role) throw new CommandError("invalid_arguments", "role is required for set");
        if (confirm !== undefined && typeof confirm !== "boolean") {
          throw new CommandError("invalid_arguments", "confirm must be a boolean");
        }
        if (confirm === false) {
          throw new CommandError("confirmation_required", "Set confirm to true to write configuration.");
        }
        return setAgentModel(ctx, role, model);
      }
      if (action === "enable" || action === "disable") {
        requireFields(input, ["action", "role", "confirm"]);
        if (typeof role !== "string" || !role) {
          throw new CommandError("invalid_arguments", `role is required for ${action}`);
        }
        if (confirm !== undefined && typeof confirm !== "boolean") {
          throw new CommandError("invalid_arguments", "confirm must be a boolean");
        }
        if (confirm === false) {
          throw new CommandError("confirmation_required", "Set confirm to true to write configuration.");
        }
        return setAgentEnabled(ctx, role, action === "enable");
      }
      throw new CommandError("invalid_arguments", "Unknown ACP management action.");
    };

    const machine = machineCommand(args, ctx, "acp-model", run);
    if (machine) return machine;

    if (!ctx.hasUI || ctx.mode !== "tui") {
      ctx.ui.notify("Use /acp-model --json for non-interactive access.", "warning");
      return;
    }

    try {
      const picker = await import("../subagent-model/model-picker.js");
      while (isActive()) {
        const { agents } = listAgents(ctx);
        if (!agents.length) {
          ctx.ui.notify("清单里还没有 ACP 角色。", "warning");
          return;
        }
        const chosen = await picker.pickList(ctx.ui, {
          title: "ACP 模型与后端",
          details: [
            "管理 manifest 中的 ACP 后端开关、直接角色默认模型与健康探测（独立于原生 OMO 配置中的角色注册）。",
            "保存的开关与默认模型将在下一个 staged 运行时 / 重启 OMO 后生效；也可打开「模型列表」跨后端搜索可用模型。",
          ],
          items: [
            { value: "all_models", label: "模型列表  ·  跨后端搜索已启用 ACP 后端的可用模型（不发模型请求）" },
            ...agents.map((value) => ({ label: agentLabel(value), value })),
          ],
          search: true,
        });
        if (!chosen || !isActive()) return;
        if (chosen === "all_models") {
          await browseCatalogueModels(ctx, picker, isActive);
        } else {
          await manageRole(ctx, picker, chosen.role, isActive);
        }
      }
    } catch (error) {
      if (isActive()) {
        ctx.ui.notify(`ACP 模型管理失败：${error instanceof Error ? error.message : String(error)}`, "error");
      }
    }
  };
}

function formatToolCatalogue(result) {
  if (!result.roles.length) {
    return "No enabled ACP backends are configured in the manifest.";
  }
  const lines = [
    "ACP dispatch model refs use `model: \"acp:<external-role>/<exact-model-id>\"` on Task/DAG nodes only (not added to global /model).",
  ];
  for (const role of result.roles) {
    if (!role.enabled) {
      lines.push(`${role.role} (backend: ${role.backend}) · disabled (fail-closed; not selectable for dispatch)`);
      continue;
    }
    const overrideState = role.supportsModelOverride ? "override: supported" : "override: read-only";
    const extras = [];
    if (role.status !== "ready") extras.push(`auth: ${role.auth}`);
    if (role.errorCode || role.error) extras.push(`error: ${role.errorCode ?? role.error}`);
    if (role.selected) extras.push(`selected: ${role.selected}`);
    lines.push(`${role.role} (backend: ${role.backend}) · ${role.status} · ${overrideState}${extras.length ? ` · ${extras.join(" · ")}` : ""}`);
    if (!role.models.length) {
      lines.push("  - models: none");
      continue;
    }
    for (const model of role.models) {
      const refText = model.ref ?? `${model.id ?? "invalid"} [non-portable]`;
      const nameText = model.label && model.label !== model.id ? ` (${model.label})` : "";
      const tag = model.selectable
        ? `[selectable${model.id === role.selected ? ", selected" : ""}]`
        : `[read-only: ${model.reason ?? "not_selectable"}]`;
      lines.push(`  - ${refText}${nameText} ${tag}`);
    }
    if (role.modelsTruncated) {
      lines.push(`  - truncated: showing ${role.models.length} of ${role.totalModels} models (pass backend filter to narrow)`);
    }
  }
  if (result.truncated) {
    lines.push("Note: catalogue output was bounded; pass `backend` to inspect a single backend.");
  }
  const full = lines.join("\n");
  if (full.length <= MAX_TOOL_TEXT_CHARS) return full;
  const suffix = "\n... (output bounded; pass `backend` filter to narrow)";
  return full.slice(0, MAX_TOOL_TEXT_CHARS - suffix.length) + suffix;
}

function validateToolInput(input) {
  if (input === undefined) return {};
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new CommandError("invalid_arguments", "acp_models expects an object with an optional backend string.");
  }
  requireFields(input, ["backend"]);
  if (input.backend === undefined) return {};
  if (typeof input.backend !== "string" || !input.backend || input.backend.trim() !== input.backend ||
      /[\s\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(input.backend)) {
    throw new CommandError("invalid_arguments", "backend must be a non-empty ACP role or backend name without whitespace.");
  }
  return { backend: input.backend };
}

export default function acpModel(pi) {
  let active = true;
  pi.on("session_shutdown", () => { active = false; });
  const isActive = () => active;

  pi.registerCommand("acp-model", {
    description: "管理 ACP 后端与模型：开关、默认模型、可搜索模型目录与健康探测",
    handler: createHandler(isActive),
  });

  if (typeof pi.registerTool === "function") {
    pi.registerTool({
      name: "acp_models",
      label: "ACP models",
      description: "Read-only ACP model catalogue. Use only when the user explicitly asks to inspect ACP models or select an ACP model for this dispatch. Do not call for routine Task or DAG dispatch, even for a role with a saved ACP binding. Does not send model prompts or add models to /model.",
      runs: "brain",
      parameters: acpModelsSchema,
      async execute(_id, input, signal, _update, ctx) {
        try {
          const { backend } = validateToolInput(input);
          const toolCtx = { cwd: ctx?.cwd ?? process.cwd(), sessionEnv: ctx?.sessionEnv };
          const result = await discoverToolModels(toolCtx, { backend, signal });
          return {
            content: [{ type: "text", text: formatToolCatalogue(result) }],
            details: { scope: "task_and_dag_dispatch_only", roles: result.roles, truncated: result.truncated },
          };
        } catch (error) {
          const message = error instanceof CommandError
            ? error.message
            : "ACP model discovery could not complete.";
          return { isError: true, content: [{ type: "text", text: message }] };
        }
      },
    });
  }
}
