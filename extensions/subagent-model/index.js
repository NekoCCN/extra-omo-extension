import { CommandError, machineCommand } from "../shared/command.js";
import { getExternalBindings, isExternalEnabled, probeExternal, setExternalModel } from "../external-subagents/external-models.js";
import { listRoutes, manageRoutes } from "./management.js";
import { pickList, pickModel, pickRouteAction } from "./model-picker.js";
import { availableModels, detailsFor, editFor, followsParent, readRoutes, readUserConfig, saveConfig, thinkingLevels } from "./routes.js";

const nativeModelChoices = async (ctx) => [...(await availableModels(ctx)).keys()].sort();
const adapterDefault = "适配器默认";

function routeLabel(route) {
  if (route.kind === "external") {
    const state = route.enabled === false ? "已禁用" : "已启用";
    return `ACP    ${route.name}  ·  ${state}  ·  ${route.managedModel ?? "适配器默认"}`;
  }
  const group = route.section === "agents" ? "角色" : "分类";
  if (route.acpBinding) {
    const native = followsParent(route) ? "跟随父会话" : route.primary ?? "未解析";
    const { backend, model, reasoning } = route.acpBinding;
    const backendState = route.acpBackendEnabled === false ? " (已禁用)" : "";
    return `${group}   ${route.name}  ·  ACP ${backend}${backendState} / ${model ?? adapterDefault}${reasoning ? ` · Thinking ${reasoning}` : ""}  ·  原生 ${native}`;
  }
  return `${group}   ${route.name}  ·  ${followsParent(route) ? "跟随父会话" : route.primary ?? "未解析"}`;
}

async function pickAcpThinking(ctx, target, binding, afterModelChoice = false) {
  const { backend, model, reasoning } = binding;
  ctx.ui.notify("正在探测指定模型的 ACP Thinking；不会发送模型请求。", "info");
  const { health, supportsReasoningOverride } = await manageRoutes(ctx, { action: "probe", ...target, backend, model });
  const choices = new Map((health.reasoning?.choices ?? []).map(({ id, label }) => [id, label]));
  const unavailable = health.status === "auth_required" ? "无法发现 ACP Thinking：需要后端认证。"
    : health.status === "unavailable" ? "无法发现 ACP Thinking：后端未就绪。"
    : !supportsReasoningOverride ? "此 ACP 适配器未启用 Thinking 覆盖。"
    : health.model?.selected !== model ? "后端未确认指定的 ACP 模型，无法选择 Thinking。"
    : !choices.size ? "此 ACP 模型未提供可选的 Thinking 档位。" : null;
  if (unavailable) {
    ctx.ui.notify(unavailable, health.status === "ready" || health.status === "unsupported" ? "info" : "warning");
    return afterModelChoice ? binding : undefined;
  }
  const reported = health.reasoning?.selected;
  const saved = reasoning ? `${reasoning}${choices.has(reasoning) ? "" : "（此模型不再提供）"}`
    : afterModelChoice ? "无（该模型）" : adapterDefault;
  const selected = await pickList(ctx.ui, {
    title: `ACP Thinking · ${target.name}`,
    details: [`模型：${model}`, `已保存：${saved}`,
      `适配器报告：${reported ?? "未报告"}（未应用覆盖）`],
    items: [{ value: null, label: `${adapterDefault}（不保存 Thinking 覆盖）` },
      ...[...choices].map(([id, label]) => ({
        value: id, label: `显式档位：${id}${id === reported ? " · 适配器报告" : ""}${id === label ? "" : ` · ${label}`}`,
      }))],
    selected: reasoning ?? null,
  });
  if (selected === undefined) return;
  return { backend, model, ...(selected === null ? {} : { reasoning: selected }) };
}

async function editNativeBinding(ctx, bindings, route) {
  const target = { kind: "native", section: route.section, name: route.name };
  const current = route.acpBinding;
  const enabledBackends = Object.keys(bindings.roles).sort().filter((name) => isExternalEnabled(bindings, name));
  const currentEnabled = current ? isExternalEnabled(bindings, current.backend) : false;
  let action;
  let value = null;
  do {
    action = await pickList(ctx.ui, {
      title: `ACP 绑定 · ${route.name}`,
      items: [
        ...(enabledBackends.length ? [{ value: "select", label: "探测并选择 ACP 后端和模型" }] : []),
        ...(current?.model && currentEnabled ? [{ value: "thinking", label: "探测并选择 ACP Thinking" }] : []),
        ...(current?.reasoning ? [{ value: "clearThinking", label: "恢复适配器默认 Thinking（保留模型，无需探测）" }] : []),
        ...(current ? [{ value: "clear", label: "清除 ACP 绑定" }] : []),
      ],
      details: [
        `当前  ${current ? `${current.backend}${currentEnabled ? "" : "（已禁用，运行时将 fail-closed）"} · ${current.model ?? adapterDefault}` : "未绑定"}`,
        ...(current ? [`ACP Thinking（已保存）：${current.reasoning ?? adapterDefault}`,
          ...(current.model === null ? ["指定 ACP 模型后才能设置 Thinking。"] : []),
          ...(!currentEnabled ? ["当前绑定的 ACP 后端已禁用：仅支持清除绑定或清除 Thinking，或在 /acp-model 中重新启用。"] : [])] : []),
        ...(!enabledBackends.length ? ["没有已启用的 ACP 后端可供新绑定（请在 /acp-model 中启用）。"] : []),
        "仅写入 ACP manifest（独立于原生 OMO 配置中的角色注册）；下一个 staged 运行时 / 重开 OMO 后生效；运行时会重新检查权限与执行模式。",
        "无系统指令通道时，角色说明放进首条用户消息。",
        "该说明不是权限限制。",
      ],
    });
    if (!action) return false;
    if (action === "thinking") {
      try {
        value = await pickAcpThinking(ctx, target, current);
      } catch (error) {
        if (!(error instanceof CommandError)) throw error;
        ctx.ui.notify(error.message, "warning");
        value = undefined;
      }
      if (value?.reasoning === current.reasoning) value = undefined;
    }
  } while (action === "thinking" && !value);
  if (action === "select") {
    if (!enabledBackends.length) {
      ctx.ui.notify("没有已启用的 ACP 后端可供新绑定。", "warning");
      return false;
    }
    const backend = await pickList(ctx.ui, {
      title: `选择 ACP 后端 · ${route.name}`,
      items: enabledBackends.map((name) => ({ value: name, label: name })),
    });
    if (!backend) return false;
    ctx.ui.notify("正在探测 ACP 会话；不会发送模型请求。", "info");
    const { health, supportsModelOverride, supportsReasoningOverride } = await manageRoutes(ctx, { action: "probe", ...target, backend });
    if (health.status !== "ready") throw new Error(`ACP 后端不可用：${health.status}`);
    const models = [...new Set((health.model?.choices ?? []).map(({ id }) => id).filter(Boolean))];
    const selected = await pickList(ctx.ui, {
      title: `选择 ACP 模型 · ${route.name}`,
      search: true,
      items: [{ value: null, label: "适配器默认" },
        ...(supportsModelOverride ? models.map((model) => ({ value: model, label: model })) : [])],
      details: [`后端  ${backend}`, `当前选中  ${health.model?.selected ?? "未确认"}`],
    });
    if (selected === undefined) return false;
    value = current?.backend === backend && current.model === selected ? current : { backend, model: selected };
    if (selected === null) ctx.ui.notify("指定 ACP 模型后才能设置 Thinking；此次使用适配器默认。", "info");
    else if (!supportsReasoningOverride) ctx.ui.notify("此 ACP 适配器未启用 Thinking 覆盖。", "info");
    else {
      value = await pickAcpThinking(ctx, target, value, true);
      if (!value) return false;
    }
  } else if (action === "clearThinking") {
    value = { backend: current.backend, model: current.model };
  } else if (action === "clear") {
    value = null;
  }
  const thinking = value?.reasoning ? `${value.reasoning}（显式覆盖）` : adapterDefault;
  const next = value ? `${value.backend} · ${value.model ?? adapterDefault}\nACP Thinking：${thinking}` : "未绑定";
  if (!await ctx.ui.confirm(`更新 ${route.name} 的 ACP 绑定？`,
    `${next}\n只写入 ACP manifest（独立于原生 OMO 配置中的角色注册）；下一个 staged 运行时 / 重开 OMO 后生效。角色说明可能以普通用户消息前缀传递，不能作为权限约束。`)) return false;
  await manageRoutes(ctx, { action: "set", ...target, field: "acpBinding", value, confirm: true });
  ctx.ui.notify(`已更新 ${route.name} 的 ACP 绑定；下一个 staged 运行时 / 重开 OMO 后生效。`, "info");
  return true;
}

async function editExternal(ctx, bindings, route) {
  let probe;
  for (;;) {
    const { health, supportsModelOverride } = probe ?? {};
    const models = [...new Set((health?.model?.choices ?? []).map(({ id }) => id).filter((id) => !!id))];
    const items = [
      { value: "probe", label: probe ? "重新探测（不发送模型请求）" : "探测后端与可用模型" },
      ...(route.managed && supportsModelOverride && models.length ? [{ value: "model", label: "选择 ACP 模型" }] : []),
      ...(route.managedModel !== null ? [{ value: "reset", label: "恢复适配器默认模型" }] : []),
    ];
    const action = await pickList(ctx.ui, {
      title: `外接子代理 · ${route.name}`,
      items,
      details: [
        `开关  ${route.enabled === false ? "已禁用（fail-closed；可在 /acp-model 中启用）" : "已启用（可在 /acp-model 中切换）"}`,
        `设置  ${route.managedModel ?? "适配器默认"}  ·  ${!route.managed || probe && !supportsModelOverride ? "只读" : "托管"}`,
        `选中  ${health?.model?.selected ?? "未确认"}`,
        `状态  ${health?.status ?? "未探测"}${health?.backend ? `  ·  ${health.backend}` : ""}`,
        "仅保存至 ACP manifest（独立于原生 OMO 配置中的角色注册）；下一个 staged 运行时 / 重开 OMO 后生效。",
      ],
    });
    if (!action) return false;
    if (action === "probe") {
      ctx.ui.notify("正在探测 ACP 会话；不会发送模型请求。", "info");
      probe = await probeExternal(ctx, bindings, route.name);
      continue;
    }
    const model = action === "reset" ? null : await pickModel(ctx.ui, models, `ACP · ${route.name}`, "");
    if (model === undefined || model === route.managedModel) continue;
    if (!await ctx.ui.confirm(`更新 ${route.name} 的 ACP 模型？`,
      `${route.managedModel ?? "适配器默认"} → ${model ?? "适配器默认"}\n只写 ACP manifest（独立于原生 OMO 角色注册）；下一个 staged 运行时 / 重启 OMO 后使用。`)) continue;
    await setExternalModel(ctx, bindings, route.name, model);
    ctx.ui.notify(`已保存 ${route.name} 的 ACP 模型；下一个 staged 运行时 / 重启 OMO 后使用。`, "info");
    return true;
  }
}

async function chooseNativeEdit(ctx, route, details, args, bindings) {
  const hasEnabledAcp = Object.keys(bindings.roles).some((role) => isExternalEnabled(bindings, role));
  for (;;) {
    const field = await pickRouteAction(ctx.ui, route, details, followsParent(route), hasEnabledAcp);
    if (!field) return;
    if (field === "acpBinding") return { field };
    if (field === "description") {
      const value = await ctx.ui.editor(`编辑描述 · ${route.name}（留空清除）`, details.description ?? "");
      if (value !== undefined) return { field, value };
    } else if (field === "model") {
      const models = await nativeModelChoices(ctx);
      if (!models.length) {
        ctx.ui.notify("没有可用的 OMO 模型。请检查提供方设置。", "warning");
        continue;
      }
      const value = await pickModel(ctx.ui, models, route.name, args.trim());
      if (value !== undefined) return { field, value };
    } else {
      const levels = await thinkingLevels(ctx, route);
      const value = await pickList(ctx.ui, {
        title: `${route.acpBinding ? "原生 Thinking（清除 ACP 绑定后用）" : "Thinking"} · ${route.primary}`,
        items: levels.map((level) => ({ label: level, value: level })),
        selected: details.reasoning,
      });
      if (value !== undefined) return { field, value };
    }
  }
}

async function createNativeRoute(ctx) {
  const section = await pickList(ctx.ui, {
    title: "新建原生路由",
    items: [{ label: "角色", value: "agents" }, { label: "分类", value: "categories" }],
  });
  if (!section) return false;
  const name = await ctx.ui.input("路由名称（可含空格，首尾不要空白）");
  if (name === undefined) return false;
  const description = await ctx.ui.editor("描述（可留空）", "");
  if (description === undefined) return false;
  const instructions = await ctx.ui.editor("指令（可留空）", "");
  if (instructions === undefined) return false;
  const modelAction = await pickList(ctx.ui, {
    title: "原生模型",
    items: [{ label: "暂不指定（可稍后绑定 ACP）", value: "none" }, { label: "选择可用模型", value: "select" }],
  });
  if (!modelAction) return false;
  let model;
  if (modelAction === "select") {
    const models = await nativeModelChoices(ctx);
    model = await pickModel(ctx.ui, models, name, "");
    if (model === undefined) return false;
  }
  if (!await ctx.ui.confirm(`创建 ${name}？`, "只写用户配置；Task/DAG 需要新启动的 OMO。")) return false;
  await manageRoutes(ctx, { action: "create", section, name, description, instructions,
    ...(model === undefined ? {} : { model }), confirm: true });
  ctx.ui.notify(`已创建 ${name}。重新打开 /subagent-model 并选择它来绑定 ACP；派工前重开 OMO。`, "info");
  return true;
}

export default function subagentModel(pi) {
  let active = true;
  pi.on("session_shutdown", () => { active = false; });
  pi.registerCommand("subagent-model", {
    description: "查看原生路由与外接 ACP 角色；编辑模型、Thinking 或描述",
    async handler(args, ctx) {
      const machine = machineCommand(args, ctx, "subagent-model", (input) => manageRoutes(ctx, input));
      if (machine) return machine;
      if (!ctx.hasUI || ctx.mode !== "tui") {
        ctx.ui.notify("Use /subagent-model --json for non-interactive access.", "warning");
        return;
      }
      let saved = false;
      try {
        const bindings = getExternalBindings(ctx);
        const routes = (await listRoutes(ctx, bindings)).filter((route) => route.status !== "disabled" || route.acpBinding);
        while (active) {
          const route = await pickList(ctx.ui, {
            title: "子代理管理",
            items: [{ label: "＋ 新建角色或分类", value: { kind: "create" } },
              ...routes.map((value) => ({ label: routeLabel(value), value }))],
            search: true,
          });
          if (!route) return;
          if (route.kind === "create") {
            if (await createNativeRoute(ctx)) return;
            continue;
          }
          if (route.kind === "external") {
            if (await editExternal(ctx, bindings, route)) return;
            continue;
          }
          const config = await readUserConfig();
          const details = detailsFor(route, config);
          const edit = await chooseNativeEdit(ctx, route, details, args, bindings);
          if (!edit) continue;
          if (edit.field === "acpBinding") {
            if (await editNativeBinding(ctx, bindings, route)) return;
            continue;
          }
          const source = await editFor(ctx, route, config, edit);
          if (source === config.source) continue;
          const labels = { description: "描述", reasoning: route.acpBinding ? "原生回退 Thinking" : "Thinking", model: "模型" };
          const label = labels[edit.field];
          const change = edit.field === "model" ? `${route.primary ?? "未解析"} → ${edit.value}` :
            edit.field === "reasoning" ? `${details.reasoning ?? "默认"} → ${edit.value}` : "只更新说明文字";
          if (!await ctx.ui.confirm(`保存 ${route.name} 的${label}？`,
            `${change}\n${config.path}\n配置档：${route.profile || "默认"}。项目覆盖优先。`)) continue;
          await saveConfig(config, source);
          saved = true;
          const resolved = edit.field === "model" && (await readRoutes(ctx.cwd))
            .find((entry) => entry.section === route.section && entry.name === route.name);
          if (!active) return;
          if (edit.field === "model" && resolved?.primary !== edit.value) {
            ctx.ui.notify(`已保存，但当前目录解析为 ${resolved?.primary ?? "未解析"}；请检查项目覆盖。`, "warning");
            return;
          }
          ctx.ui.notify(`已保存 ${route.name} · ${label}。用于后续派工。`, "info");
          return;
        }
      } catch (error) {
        if (active) ctx.ui.notify(`${saved ? "已保存，但无法核对路由" : "子代理管理失败"}：${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });
}
