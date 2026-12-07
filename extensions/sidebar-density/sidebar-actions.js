import { stripVTControlCharacters } from "node:util";
import { Input, Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { machineCommand, requireFields } from "../shared/command.js";

const margin = { top: 1, right: 2, bottom: 1, left: 2 };
const overlayWidth = 86;
const clean = (text) => stripVTControlCharacters(text).replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ");

function createMenu(tui, theme, { choices, title, guidance, finish }) {
  const muted = (text) => theme.fg("muted", text);
  const search = new Input({ prompt: "⌕ ", placeholder: "Search actions", placeholderStyle: muted });
  const frameRows = guidance ? 6 : 5;
  let results = choices;
  let selected = 0;
  let page = 9;
  search.onEscape = () => finish();

  return {
    get focused() { return search.focused; },
    set focused(value) { if (search) search.focused = value; },
    invalidate() { search.invalidate?.(); },
    handleInput(data) {
      if (matchesKey(data, Key.escape) || (typeof Key.ctrl === "function" && matchesKey(data, Key.ctrl("c")))) {
        return finish();
      }
      if (matchesKey(data, Key.enter) || data === "\n") {
        const action = results[selected];
        if (action) finish(action);
        return;
      }
      const motion = [
        [Key.up, -1], [Key.down, 1], [Key.pageUp, -page], [Key.pageDown, page],
      ].find(([key]) => matchesKey(data, key));
      if (motion && results.length) {
        selected = Math.max(0, Math.min(results.length - 1, selected + motion[1]));
      } else {
        const previous = search.getValue();
        search.handleInput(data);
        const query = search.getValue();
        if (query !== previous) {
          const words = query.trim().toLowerCase().split(/\s+/u);
          results = choices.filter(({ label }) => words.every((word) => clean(label).toLowerCase().includes(word)));
          selected = 0;
        }
      }
      tui.requestRender();
    },
    render(width) {
      const columns = Math.max(0, Math.min(width, overlayWidth));
      const height = tui.terminal.rows - margin.top - margin.bottom;
      if (columns < 15 || height <= frameRows) {
        return [truncateToWidth(columns >= 30 ? "Esc close · Terminal too small" : "Esc close", columns)];
      }
      page = Math.max(1, Math.min(9, height - frameRows, choices.length));
      const start = Math.max(0, Math.min(selected - Math.floor(page / 2), results.length - page));
      const body = results.slice(start, start + page);
      const inner = columns - 4;
      const border = (text) => theme.fg("borderMuted", text);
      const framed = (text, bg) => {
        const pad = " ".repeat(Math.max(0, inner - visibleWidth(text)));
        return `${border("│")}${theme.bg(bg, ` ${text}${pad} `)}${border("│")}`;
      };
      const line = (text, bg = "toolPendingBg") => framed(
        truncateToWidth(text, inner).replaceAll("\x1b[0m", "\x1b[22;39m"), bg,
      );
      const rule = "─".repeat(columns - 2);
      const count = `${results.length}/${choices.length}`;
      const help = [
        "↑↓ select · PgUp/PgDn page · Enter open · Esc close",
        "↑↓ · Enter · Esc",
        "Esc · ↑↓",
        "Esc",
      ].find((text) => visibleWidth(text) <= inner) ?? "Esc";
      const heading = [
        `${clean(title)}  ·  ${count}`,
        `Sidebar actions  ·  ${count}`,
        `Actions · ${count}`,
        "Sidebar actions",
      ].find((candidate) => visibleWidth(candidate) <= inner) ?? "Actions";
      const empty = inner >= visibleWidth("No matching actions") ? "No matching actions" : "No matches";
      return [
        border(`╭${rule}╮`),
        line(theme.fg("accent", theme.bold(heading)), "customMessageBg"),
        ...(guidance ? [line(muted(visibleWidth(guidance) <= inner ? guidance : "Agent links: /tasks"))] : []),
        line(search.render(inner)[0] ?? "", "toolPendingBg"),
        ...Array.from({ length: page }, (_, index) => {
          const choice = body[index];
          if (!choice) return line(index === 0 ? muted(empty) : "");
          const label = clean(choice.label);
          return start + index === selected
            ? line(theme.fg("accent", `› ${label}`), "selectedBg")
            : line(`  ${label}`);
        }),
        line(muted(help), "customMessageBg"),
        border(`╰${rule}╯`),
      ];
    },
  };
}

export function registerSidebarActions(pi, { bg, agents, agentLinksAvailable }) {
  let retire;
  pi.on("session_shutdown", () => {
    retire?.();
    retire = undefined;
  });
  pi.registerCommand("actions", {
    description: "Search sidebar actions: Background tasks and native Agent details",
    async handler(args, ctx) {
      const result = machineCommand(args, ctx, "actions", (input) => {
        requireFields(input, []);
        const interactive = Boolean(ctx.hasUI && ctx.mode === "tui" && typeof ctx.ui.custom === "function");
        const agentLinks = interactive && Boolean(agentLinksAvailable());
        return {
          interactive,
          actions: [
            { id: "background", interactive, machineCommand: "/background --json" },
            {
              id: "agent-detail", interactive: agentLinks, machineCommand: "/agent-detail --json",
              interactiveRequires: "native-agent-link",
              ...(!agentLinks && { reason: interactive ? "Native sidebar links are unavailable." : "Only the visual overlay requires a TUI." }),
            },
          ],
        };
      });
      if (result) return result;
      if (!ctx.hasUI || ctx.mode !== "tui" || retire) return;
      const entries = agents();
      const choices = [
        { label: "Background tasks", run: () => bg.open(ctx) },
        ...entries.map(({ label, run }) => ({ label: `Agent · ${label}`, run })),
      ];
      const choice = Promise.withResolvers();
      let handle;
      let closed = false;
      function finish(action) {
        if (closed) return;
        closed = true;
        // Hide this overlay, not whichever overlay is currently on top.
        handle?.hide();
        choice.resolve(action);
      }
      retire = finish;
      let action;
      try {
        const custom = ctx.ui.custom((tui, theme) => createMenu(tui, theme, {
          choices,
          title: `Sidebar actions${entries.length ? ` · ${entries.length} Agents` : ""}`,
          guidance: entries.length ? "" : "See /tasks · No Agent links",
          finish,
        }), {
          overlay: true,
          overlayOptions: { width: overlayWidth, margin },
          onHandle(overlay) {
            if (closed) overlay.hide();
            else handle = overlay;
          },
        });
        action = await Promise.race([custom, choice.promise]);
      } finally {
        if (retire === finish) retire = undefined;
      }
      if (closed) await action?.run();
    },
  });
}
