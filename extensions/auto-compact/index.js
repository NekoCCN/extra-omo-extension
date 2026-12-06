import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { CommandError, machineCommand } from "../shared/command.js";
import { preview, setLimit } from "./config.js";
import { loadUserSettings, machineAction, resolveModelWindow, writeSettings } from "./machine.js";

const tokens = (value) => new Intl.NumberFormat("en-US").format(value);
const limitLabel = (count, window) => `${(100 * count / window).toFixed(1)}% · ${tokens(count)} tokens`;

function choose(ui, text, config, model, window, used) {
  const current = preview(config, model, window);
  const options = [...new Set([40, 50, 60, 70, current.baseline].filter((p) => p <= current.baseline))]
    .map((percent) => ({ label: `${percent}%`, percent }));
  options.push({ label: "自定义", custom: true }, { label: "移除本模型覆盖" });
  return ui.custom((host, theme, _keys, done) => {
    // Start on the current setting so the destructive reset is never the default.
    let selected = options.findIndex((option) => option.percent !== undefined &&
      preview(setLimit({ compaction: config }, model, window, option.percent).compaction ?? {}, model, window).limit ===
        current.limit);
    if (selected < 0) selected = options.findIndex((option) => option.custom);
    return {
      render(width) {
        const option = options[selected];
        const candidate = option.custom ? current : preview(
          setLimit({ compaction: config }, model, window, option.percent).compaction ?? {}, model, window,
        );
        const size = Math.max(1, Math.min(width - 9, 36));
        const count = Math.min(size, Math.max(0, Math.floor(size * (used ?? 0) / window)));
        const bar = theme.fg("accent", "━".repeat(count)) + theme.fg("dim", "─".repeat(size - count));
        return [
          theme.bold(theme.fg("accent", "Auto-Compact  /  提前压缩")),
          theme.fg("muted", model),
          "",
          `用量  ${bar}  ${used == null ? "未知" : `${(100 * used / window).toFixed(1)}%`}`,
          `窗口  ${tokens(window)} tokens  ·  引擎自适应基准 ${current.baseline}%`,
          `当前  ${limitLabel(current.limit, window)}  ·  ${current.override == null ? "继承默认预留" : "模型覆盖"}`,
          theme.fg("accent", `预览  ${option.custom ? `40–${current.baseline}% 可输入` : limitLabel(candidate.limit, window)}`),
          "",
          ...options.map(({ label, percent }, i) => {
            const text = `${i === selected ? "›" : " "}  ${label}${percent === undefined ? "" : `  ·  ${tokens(Math.floor(window * percent / 100))} tokens`}`;
            return i === selected ? theme.fg("accent", text) : text;
          }),
          "",
          theme.fg("muted", "引擎可能更早压缩；增大预留也会影响响应和摘要预算。"),
          theme.fg("dim", "↑↓ 预览  ·  Enter 选择  ·  Esc 取消"),
        ].map((line) => text.truncateToWidth(line, width));
      },
      handleInput(data) {
        if (text.matchesKey(data, text.Key.escape) || text.matchesKey(data, text.Key.ctrl("c"))) return done(undefined);
        if (text.matchesKey(data, text.Key.enter)) return done(options[selected]);
        if (text.matchesKey(data, text.Key.up)) selected = (selected + options.length - 1) % options.length;
        if (text.matchesKey(data, text.Key.down)) selected = (selected + 1) % options.length;
        host.requestRender();
      },
    };
  });
}

export function registerAutoCompact(pi, loadTerminal) {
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
        const text = await loadTerminal();
        const option = await choose(ctx.ui, text, config, model, window, usage?.tokens);
        if (!option) return;
        let percent = option.percent;
        if (option.custom) {
          const max = preview(config, model, window).baseline;
          const value = await ctx.ui.input(`提前压缩线 · 输入 40–${max} 的整数`);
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
  registerAutoCompact(pi, () => import("@earendil-works/pi-tui"));
}
