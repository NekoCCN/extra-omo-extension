import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { CommandError, machineCommand } from "../shared/command.js";
import { preview, setLimit } from "./config.js";
import { loadUserSettings, machineAction, resolveModelWindow, writeSettings } from "./machine.js";

const tokens = (value) => new Intl.NumberFormat("en-US").format(value);
const limitLabel = (count, window) => `${(100 * count / window).toFixed(1)}% · ${tokens(count)} tokens`;

function usageBar(used, window, size = 24) {
  const count = used == null ? 0 : Math.min(size, Math.max(0, Math.floor(size * used / window)));
  return "━".repeat(count) + "─".repeat(size - count);
}

function choose(ui, picker, config, model, window, used) {
  const current = preview(config, model, window);
  const presetOptions = [...new Set([20, 30, 40, 50, 60, 70, current.baseline].filter((p) => p <= current.baseline))]
    .map((percent) => {
      const candidate = preview(setLimit({ compaction: config }, model, window, percent).compaction ?? {}, model, window);
      const isCurrent = candidate.limit === current.limit;
      return {
        percent,
        isCurrent,
        label: `${percent}%${isCurrent ? " (当前)" : ""}  ·  边界 ${limitLabel(candidate.limit, window)}  ·  预留 ${tokens(candidate.reserve)}`,
      };
    });
  const matchedPreset = presetOptions.find((option) => option.isCurrent);
  const customOption = {
    custom: true,
    label: `自定义${!matchedPreset && current.override != null ? " (当前)" : ""}  ·  输入 20–${current.baseline}% 整数百分比`,
  };
  const resetCandidate = preview(setLimit({ compaction: config }, model, window, undefined).compaction ?? {}, model, window);
  const resetOption = {
    label: `移除本模型覆盖  ·  ${current.override == null ? `当前无覆盖 (${limitLabel(resetCandidate.limit, window)})` : `恢复 ${limitLabel(resetCandidate.limit, window)}`}`,
  };
  const options = [...presetOptions, customOption, resetOption];
  // Start on the current setting so the destructive reset is never the default.
  const initial = matchedPreset ?? customOption;
  return picker.pickList(ui, {
    title: "Auto-Compact / 提前压缩",
    details: [
      `模型  ${model}  ·  窗口 ${tokens(window)} tokens（基准 ${current.baseline}%）`,
      `用量  ${usageBar(used, window)}  ${used == null ? "未知" : `${(100 * used / window).toFixed(1)}% (${tokens(used)})`}`,
      `当前  ${limitLabel(current.limit, window)}  ·  ${current.override == null ? "继承默认预留" : "模型覆盖"}`,
      "引擎可能更早压缩；增大预留也会影响响应和摘要预算。",
    ],
    items: options.map((option) => ({ value: option, label: option.label })),
    selected: initial,
  });
}

export function registerAutoCompact(pi, loadPicker = () => import("../subagent-model/model-picker.js")) {
  pi.registerCommand("auto-compact", {
    description: "查看上下文用量并调整当前模型的提前压缩线",
    async handler(args, ctx) {
      const machine = machineCommand(args, ctx, "auto-compact", async (input) => {
        const { model, window } = resolveModelWindow(ctx);
        const settings = await loadUserSettings(getAgentDir());
        const { result, next } = machineAction(input, settings.value, model, window);
        const receipt = { ...result, scope: "user", file: settings.file };
        if (!next || next === settings.value || JSON.stringify(next) === JSON.stringify(settings.value)) return receipt;
        await writeSettings(settings.path, settings.source, next);
        return receipt;
      });
      if (machine !== undefined) return machine;
      if (!ctx.hasUI || ctx.mode !== "tui") return;
      const usage = ctx.getContextUsage();
      const window = usage?.contextWindow ?? ctx.model?.contextWindow;
      if (!ctx.model || !Number.isSafeInteger(window) || window <= 0) {
        ctx.ui.notify("当前模型没有已知的上下文窗口。", "warning");
        return;
      }
      if (typeof ctx.ui?.custom !== "function") return;
      const model = `${ctx.model.provider}/${ctx.model.id}`;
      let settings;
      try {
        settings = await loadUserSettings(getAgentDir());
      } catch (error) {
        const reason = error instanceof CommandError ? error.message : "用户设置文件无法读取。";
        ctx.ui.notify(`无法读取提前压缩设置：${reason}`, "error");
        return;
      }
      const config = settings.value.compaction ?? {};
      try {
        const picker = await loadPicker();
        const option = await choose(ctx.ui, picker, config, model, window, usage?.tokens);
        if (!option) return;
        let percent = option.percent;
        if (option.custom) {
          const max = preview(config, model, window).baseline;
          const value = await ctx.ui.input(`提前压缩线 · 输入 20–${max} 的整数`);
          if (value === undefined) return;
          percent = /^\d+$/u.test(value.trim()) ? Number(value) : NaN;
        }
        const next = setLimit(settings.value, model, window, percent);
        if (next === settings.value || JSON.stringify(next) === JSON.stringify(settings.value)) return;
        const result = preview(next.compaction ?? {}, model, window);
        if (!await ctx.ui.confirm(`保存 ${model} 的提前压缩设置？`,
          `预留边界：${limitLabel(result.limit, window)}。引擎可能更早触发；预留也影响响应和摘要预算。只写用户设置；项目设置可覆盖。`)) return;
        await writeSettings(settings.path, settings.source, next);
        ctx.ui.notify("已保存当前模型的提前压缩设置；空闲重载后用于后续轮次。没有执行压缩。", "info");
      } catch (error) {
        const reason = error?.code === "conflict" ? "设置已被其他操作修改，请重新打开菜单。" : error.message;
        ctx.ui.notify(`无法保存提前压缩设置：${reason}`, "error");
      }
    },
  });
}

export default function autoCompact(pi) {
  registerAutoCompact(pi);
}
