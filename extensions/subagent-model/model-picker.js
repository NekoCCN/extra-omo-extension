import { stripVTControlCharacters } from "node:util";
import { Input, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

const clean = (text) => stripVTControlCharacters(text).replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ");

export function pickRouteAction(ui, route, details, followsParent, hasAcpBackends = false) {
  const choices = [
    { id: "model", label: "改模型", enabled: !followsParent },
    { id: "reasoning", label: route.acpBinding ? "只改原生 Thinking（清除 ACP 绑定后用）" : "只改 Thinking",
      enabled: !followsParent && !!route.primary },
    { id: "description", label: "改描述", enabled: true },
    ...(hasAcpBackends || route.acpBinding
      ? [{ id: "acpBinding", label: route.acpBinding ? "管理 ACP 绑定 / ACP Thinking" : "管理 ACP 绑定", enabled: true }] : []),
  ];
  return ui.custom((tui, theme, _keybindings, done) => {
    let selected = choices.findIndex(({ enabled }) => enabled);
    let offset = 0;
    let maxOffset = 0;
    const description = stripVTControlCharacters(details.description ?? "").trim();
    return {
      render(width) {
        const rows = wrapTextWithAnsi(
          description || "未配置描述（内置默认描述不由 doctor 提供）",
          Math.max(1, width - 2),
        );
        const shown = Math.max(1, Math.min(8, tui.terminal.rows - 12));
        maxOffset = Math.max(0, rows.length - shown);
        offset = Math.min(offset, maxOffset);
        const bound = route.acpBinding ?? null;
        return [
          theme.fg("accent", `${route.section === "agents" ? "角色" : "分类"} · ${route.name}`),
          ...(bound ? [
            `ACP 模型：${bound.backend} · ${bound.model ?? "适配器默认"}（重开 OMO 后生效）`,
            `ACP Thinking（已保存）：${bound.reasoning ?? "适配器默认"}`,
            `原生模型（清除绑定后用）：${followsParent ? "跟随父会话" : route.primary ?? "未解析"}`,
            `原生 Thinking（清除绑定后用）：${followsParent ? "不固定" : details.reasoning ?? "使用默认值"}`,
          ] : [
            `模型：${followsParent ? "跟随父会话" : route.primary ?? "未解析"}`,
            `Thinking：${followsParent ? "不固定" : details.reasoning ?? "使用默认值"}`,
          ]),
          ...((hasAcpBackends || route.acpBinding) && !bound ? ["ACP：未绑定"] : []),
          theme.fg("muted", `配置描述${maxOffset ? ` · ${offset + 1}/${rows.length}` : ""}`),
          ...rows.slice(offset, offset + shown).map((line) => `  ${line}`),
          "",
          ...choices.map(({ id, label, enabled }, index) => {
            const text = `${index + 1}. ${label}${enabled ? "" : id === "reasoning" && !followsParent ? "（模型未解析）" : "（跟随父会话）"}`;
            return index === selected ? theme.fg("accent", `→ ${text}`) : `  ${text}`;
          }),
          theme.fg("dim", `↑↓ / 1–${choices.length} 选择 · Enter 确认 · PgUp/PgDn 翻描述 · Esc 返回`),
        ].map((line) => truncateToWidth(line, width));
      },
      handleInput(data) {
        if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) return done(undefined);
        if (matchesKey(data, Key.enter)) return done(choices[selected].id);
        const direct = choices[Number(data) - 1];
        if (direct?.enabled) return done(direct.id);
        if (matchesKey(data, Key.pageUp)) offset = Math.max(0, offset - 1);
        if (matchesKey(data, Key.pageDown)) offset = Math.min(maxOffset, offset + 1);
        const step = matchesKey(data, Key.up) ? -1 : matchesKey(data, Key.down) ? 1 : 0;
        if (step) {
          for (let i = selected + step; i >= 0 && i < choices.length; i += step) {
            if (choices[i].enabled) { selected = i; break; }
          }
        }
        tui.requestRender();
      },
    };
  });
}

export function pickModel(ui, models, routeName, initialQuery) {
  return pickList(ui, {
    title: `选择模型 · ${routeName}`,
    items: models.map((value) => ({ label: value, value })),
    search: true,
    initialQuery,
  });
}

export function pickList(ui, { title, items, search = false, initialQuery = "", selected: initial, details = [], wrap = false }) {
  return ui.custom((tui, theme, _keybindings, done) => {
    const input = search ? new Input({ prompt: "⌕ ", placeholder: "输入即筛选",
      placeholderStyle: (text) => theme.fg("muted", text) }) : undefined;
    input?.setValue(initialQuery);
    let selected = Math.max(0, items.findIndex(({ value }) => value === initial));
    let matches = items;
    let page = 1;
    function filter() {
      const terms = input?.getValue().trim().toLowerCase().split(/\s+/u) ?? [];
      matches = items.filter(({ label }) => terms.every((term) => label.toLowerCase().includes(term)));
    }
    filter();
    selected = Math.min(selected, Math.max(0, matches.length - 1));
    return {
      get focused() { return input?.focused ?? true; },
      set focused(value) { if (input) input.focused = value; },
      invalidate() { input?.invalidate(); },
      render(width) {
        const columns = Math.max(0, Math.min(width, tui.terminal.columns ?? width, 86));
        if (columns < 15 || tui.terminal.rows < 8) return [truncateToWidth("Esc 关闭 · 终端过小", columns)];
        const bodyWidth = columns - 4;
        const shownDetails = details.slice(0, Math.max(0, tui.terminal.rows - 8));
        page = Math.max(1, Math.min(Math.max(1, items.length), 9, tui.terminal.rows - shownDetails.length - (search ? 7 : 6)));
        const start = Math.max(0, Math.min(selected - Math.floor(page / 2), matches.length - page));
        const border = (text) => theme.fg("borderMuted", text);
        const rule = "─".repeat(columns - 2);
        const row = (text, background = "toolPendingBg") => {
          const fitted = truncateToWidth(text, bodyWidth).replaceAll("\x1b[0m", "\x1b[22;39m");
          return `${border("│")}${theme.bg(background, ` ${fitted}${" ".repeat(bodyWidth - visibleWidth(fitted))} `)}${border("│")}`;
        };
        const rows = Array.from({ length: page }, (_, i) => {
          const entry = matches[start + i];
          if (!entry) return row(i === 0 ? theme.fg("muted", "没有匹配的选项") : "");
          const label = clean(entry.label);
          return i + start === selected ? row(theme.fg("accent", `› ${label}`), "selectedBg") : row(`  ${label}`);
        });
        const count = search ? `${matches.length}/${items.length}` : `${matches.length} 项`;
        return [
          border(`╭${rule}╮`),
          row(theme.fg("accent", theme.bold(`${clean(title)}  ·  ${count}`)), "customMessageBg"),
          ...shownDetails.map((line) => row(theme.fg("muted", clean(line)))),
          ...(input ? [row(input.render(bodyWidth)[0] ?? "")] : []),
          ...rows,
          row(theme.fg("muted", columns < 48 ? "↑↓ · Enter · Esc" : "↑↓ 选择 · PgUp/PgDn 翻页 · Enter 打开 · Esc 返回"), "customMessageBg"),
          border(`╰${rule}╯`),
        ];
      },
      handleInput(data) {
        if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) return done(undefined);
        if (matchesKey(data, Key.enter)) {
          if (matches[selected] !== undefined) done(matches[selected].value);
          return;
        }
        const motion = [[Key.up, -1], [Key.down, 1], [Key.pageUp, -page], [Key.pageDown, page]]
          .find(([key]) => matchesKey(data, key));
        if (motion) {
          const [key, step] = motion;
          selected = wrap && matches.length && (key === Key.up || key === Key.down)
            ? (selected + step + matches.length) % matches.length
            : Math.max(0, Math.min(matches.length - 1, selected + step));
        }
        else if (input) {
          const previous = input.getValue();
          input.handleInput(data);
          if (input.getValue() !== previous) {
            filter();
            selected = 0;
          }
        }
        tui.requestRender();
      },
    };
  });
}
