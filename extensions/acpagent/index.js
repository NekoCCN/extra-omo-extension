// /acpagent — manage ACP backends the way /subagent-model manages native routes.
//
// TUI and RPC share one command. RPC uses `--json` and answers with the shared
// machine envelope; the TUI picker is only opened for a real terminal so a
// scripted caller never blocks on a dialog.
import { CommandError, machineCommand } from "../shared/command.js";
import { agentModels, listAgents, probeAgent, setAgentModel } from "./agents.js";

function label(agent) {
  const model = agent.managedModel ?? "适配器默认";
  return `ACP  ${agent.role}  ·  ${model}`;
}

async function pickAgent(ctx, agents) {
  const { pickList } = await import("../subagent-model/model-picker.js");
  return pickList(ctx.ui, {
    title: "ACP 智能体",
    items: agents.map((value) => ({ label: label(value), value })),
    search: true,
  });
}

export default function acpagent(pi) {
  pi.registerCommand("acpagent", {
    description: "管理 ACP 智能体：列出、探测模型与健康状态",
    async handler(args, ctx) {
      const run = async (input) => {
        const { action = "list", role, verify, model } = input ?? {};
        if (action === "list") return listAgents(ctx);
        if (action === "models") {
          if (typeof role !== "string" || !role) throw new CommandError("invalid_arguments", "role is required for models");
          return agentModels(ctx, role);
        }
        if (action === "health") {
          if (typeof role !== "string" || !role) throw new CommandError("invalid_arguments", "role is required for health");
          return probeAgent(ctx, role, { verify: verify === true, model });
        }
        if (action === "set") {
          if (typeof role !== "string" || !role) throw new CommandError("invalid_arguments", "role is required for set");
          return setAgentModel(ctx, role, model);
        }
        throw new CommandError("invalid_arguments", "Unknown ACP management action.");
      };
      const machine = machineCommand(args, ctx, "acpagent", run);
      if (machine) return machine;
      if (!ctx.hasUI || ctx.mode !== "tui") {
        ctx.ui.notify("Use /acpagent --json for non-interactive access.", "warning");
        return;
      }
      const { agents } = await listAgents(ctx);
      if (!agents.length) {
        ctx.ui.notify("清单里还没有 ACP 角色。", "warning");
        return;
      }
      const chosen = await pickAgent(ctx, agents);
      if (!chosen) return;
      ctx.ui.notify(`正在探测 ${chosen.role}（不发模型请求）…`, "info");
      const models = await agentModels(ctx, chosen.role);
      const summary = models.status === "ready"
        ? `${chosen.role}：${models.models.length} 个模型，当前 ${models.selected ?? "未知"}`
        : `${chosen.role}：${models.status}`;
      ctx.ui.notify(summary, models.status === "ready" ? "info" : "warning");
      return summary;
    },
  });
}
