import { CommandError, machineCommand, requireFields } from "../shared/command.js";
import { botGuidance, filterGlobalGuidance } from "./mode-prompt.js";
import { blockedLaunch, workflowSchema } from "./dispatch.js";

/**
 * @typedef {"omo" | "standard" | "bot"} Mode
 * @typedef {import("./mode-prompt.js").PromptStart} PromptStart
 * @typedef {{
 *   agentDir: string,
 *   issuedByModel?: boolean,
 *   sessionManager: {
 *     getHeader(): {spawnedBy?: object} | undefined,
 *     getSessionId(): string,
 *     getEntries(): Promise<{type: string, customType?: string, data?: {sessionId?: string, mode?: unknown},
 *       content?: unknown, timestamp?: string}[]>,
 *   },
 *   hasUI?: boolean, mode?: string,
 *   ui: {notify(text: string, level: "info" | "warning"): void, custom?: (view: unknown) => Promise<unknown>},
 * }} SessionContext
 * @typedef {{toolName: string, toolCallId: string, parentToolCallId?: string, input: Record<string, unknown>}} ToolCall
 * @typedef {{role: string, customType?: string, timestamp?: number, content?: unknown}} ContextMessage
 * @typedef {{
 *   before_agent_start: PromptStart, session_start: object,
 *   context: {messages: readonly ContextMessage[]},
 *   message_end: {message: ContextMessage},
 *   tool_call: ToolCall,
 * }} Events
 * @typedef {{
 *   sessionKind: "interactive" | "worker", sessionContext?: Readonly<Record<string, string>>,
 *   on<K extends keyof Events>(name: K, handler: (event: Events[K], ctx: SessionContext) => unknown,
 *     options?: {previewSafe: true, runLast: true} | {mutatesMessages: false}): void,
 *   registerCommand(name: string, command: {description: string, handler(args: string, ctx: SessionContext): void}): void,
 *   registerTool(tool: {
 *     name: string, label: string, description: string, parameters: object, runs: "brain",
 *     execute(id: string, input: Record<string, unknown>, signal: AbortSignal | undefined, update: unknown,
 *       ctx: SessionContext): Promise<unknown>,
 *   }): void,
 *   appendEntry(customType: string, data: {sessionId: string, mode: Mode}): void,
 *   executeTool(name: string, args: Record<string, unknown>, options: {signal: AbortSignal | undefined}):
 *     Promise<unknown>,
 *   getActiveTools(): string[], getAllTools(): {name: string}[], setActiveTools(names: string[]): void,
 * }} PlanningHost
 */

const guidance = [
  "## OMO planning checkpoint",
  "Stop scoping when you know the outcome, owner, and proof; for bugs, reproduce or trace the cause. Plan before editing if a consequential decision is open, callers rely on the behavior, or changes need coordination. When the evidence favors one approach, proceed without another approval.",
  "Actively look for distinct deliverables, real handoffs, or an independent check for a specific risk when scoping nontrivial work. When any of these justifies orchestration, prefer mass-ulw and the native workflow by default; do not wait for the user to name it. Save a lightweight plan and show the diagram before starting one workflow per phase. Avoid invented nodes: handle lookups, explanations, and bounded investigations or fixes directly when one lane can own them through verification. Planning alone does not require a DAG.",
  "Continue authorized work, revise only what new evidence changes, and stop once the acceptance checks pass. Full Ultrawork requires explicit invocation; follow any active workflow. Use Superpowers for implementation methods, not planning.",
].join("\n");

const modeEntry = "planning-guide.mode";
const usageReminderType = "senpi-task.usage";
const botWorkspaceTools = new Set(["write", "edit", "apply_patch", "bash", "powershell"]);

/** @param {unknown} value @returns {value is Mode} */
function isMode(value) {
  return value === "omo" || value === "standard" || value === "bot";
}

export const MODE_OPTIONS = [
  { value: "omo", blurb: "planning checkpoint + orchestration" },
  { value: "standard", blurb: "plain instructions, no planning overlay" },
  { value: "bot", blurb: "delegate edits and shell to native tasks" },
];

/** @param {unknown} current @returns {number} */
export function initialModeIndex(current) {
  const found = MODE_OPTIONS.findIndex((option) => option.value === current);
  return found < 0 ? 0 : found;
}

/** @param {unknown} text @returns {number} terminal cells ignoring ANSI escapes */
export function visibleCells(text) {
  return [...String(text).replace(/\x1b\[[0-9;]*m/g, "")].length;
}

/**
 * @param {number} selected @param {1 | -1} step @param {number} count
 * @returns {number} wrap-around selection
 */
export function stepModeIndex(selected, step, count = MODE_OPTIONS.length) {
  return (selected + step + count) % count;
}

/**
 * Testable picker body shared by the TUI command. `tui` is the real TUI module
 * or a stub with the same Key/matchesKey/truncateToWidth shape; state flows
 * through getMode/setMode so the picker mutates the same mode as every path.
 * @param {{ctx: SessionContext, tui: {Key: Record<string, unknown>, matchesKey: (data: unknown, key: unknown) => boolean, truncateToWidth: (text: string, width: number) => string, visibleWidth?: (text: string) => number}, getMode: () => Mode, setMode: (value: Mode) => void}} deps
 */
export async function pickModeWith({ ctx, tui, getMode, setMode }) {
  let selected = initialModeIndex(getMode());
  const cell = (text, width) => {
    const line = tui.truncateToWidth(text, width);
    const seen = typeof tui.visibleWidth === "function" ? tui.visibleWidth(line) : visibleCells(line);
    return line + " ".repeat(Math.max(0, width - seen));
  };
  const choice = await ctx.ui.custom((_host, theme, _keys, done) => ({
    render(viewWidth) {
      const width = Math.min(Math.max(Number(viewWidth) || 40, 24), 56);
      return [
        cell(theme.bold(theme.fg("accent", "Session mode")), width),
        cell(theme.fg("muted", "This session only"), width),
        cell("", width),
        ...MODE_OPTIONS.map((option, i) => {
          const marker = i === selected ? "›" : " ";
          const current = option.value === getMode() ? " (current)" : "";
          const text = `${marker} ${option.value}${current}  ·  ${option.blurb}`;
          return cell(i === selected ? theme.fg("accent", text) : text, width);
        }),
        cell("", width),
        cell(theme.fg("dim", "↑↓ move · Enter ok · Esc keep"), width),
      ];
    },
    handleInput(data) {
      if (tui.matchesKey(data, tui.Key.escape) || tui.matchesKey(data, tui.Key.ctrl("c"))) return done(undefined);
      if (tui.matchesKey(data, tui.Key.enter)) return done(MODE_OPTIONS[selected]);
      if (tui.matchesKey(data, tui.Key.up)) selected = stepModeIndex(selected, -1);
      if (tui.matchesKey(data, tui.Key.down)) selected = stepModeIndex(selected, 1);
      _host.requestRender();
    },
  }));
  if (!choice || choice.value === getMode()) {
    ctx.ui.notify(`Session mode: ${getMode()}`, "info");
    return;
  }
  setMode(choice.value);
  ctx.ui.notify(`Session mode: ${getMode()}`, "info");
}

/** @param {PlanningHost} pi */
export default function planningGuide(pi) {
  if (pi.sessionKind === "worker" || pi.sessionContext?.task_id) return;
  /** @type {Mode} */
  let mode = "omo";
  /** @type {ContextMessage | undefined} */
  let liveUsage;
  // Bot is a dispatch desk. The official active-tool switch is the whole policy: the parent
  // keeps only delegation and read-only inspection, so it cannot edit, run shell, or start a
  // second kind of launch on its own. Launch, receipts, status, and cancellation stay native.
  const botTools = ["task", "run_workflow", "read", "task_output", "ask_user_question", "memory", "send_file"];
  /** @type {string[] | undefined} */
  let savedTools;
  let backgroundTurn = false;
  // True only while run_workflow forwards its own call, so the tool_call fence can tell a
  // forwarded start apart from a raw model-issued one.
  let forwarding = false;
  /** @param {SessionContext} ctx */
  function syncActiveTools(ctx) {
    if (ctx.sessionManager.getHeader()?.spawnedBy) return;
    if (mode === "bot") {
      savedTools ??= pi.getActiveTools();
      const known = new Set(pi.getAllTools().map((tool) => tool.name));
      pi.setActiveTools(botTools.filter((name) => known.has(name)));
    } else if (savedTools) {
      const restore = savedTools;
      savedTools = undefined;
      pi.setActiveTools(restore);
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.sessionManager.getHeader()?.spawnedBy) return;
    liveUsage = undefined;
    backgroundTurn = false;
    const sessionId = ctx.sessionManager.getSessionId();
    const entries = await ctx.sessionManager.getEntries();
    const saved = entries.findLast((entry) =>
      entry.type === "custom" && entry.customType === modeEntry && entry.data?.sessionId === sessionId);
    mode = isMode(saved?.data?.mode) ? saved.data.mode : "omo";
    syncActiveTools(ctx);
  });

  /** @param {Record<string, unknown>} input @param {SessionContext} ctx */
  function modeOperation(input, ctx) {
    requireFields(input, ["value"]);
    const { value } = input;
    if (value !== undefined && !isMode(value)) {
      throw new CommandError("invalid_arguments", "Expected value to be one of: omo, standard, bot.");
    }
    const previous = mode;
    if (value === undefined || value === previous) return { mode, previous, changed: false };
    if (ctx.sessionManager.getHeader()?.spawnedBy) {
      throw new CommandError("unsupported", "Mode changes are not available in a spawned session.");
    }
    setMode(value, ctx);
    return { mode: value, previous, changed: true };
  }

  /** @param {Mode} value @param {SessionContext} ctx */
  function setMode(value, ctx) {
    pi.appendEntry(modeEntry, { sessionId: ctx.sessionManager.getSessionId(), mode: value });
    mode = value;
    syncActiveTools(ctx);
  }

  /** @param {SessionContext} ctx */
  async function pickMode(ctx) {
    if (!ctx.hasUI || ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
      ctx.ui.notify(`Session mode: ${mode}`, "info");
      return;
    }
    let tui;
    try {
      tui = await import("@earendil-works/pi-tui");
    } catch {
      ctx.ui.notify(`Session mode: ${mode}`, "info");
      return;
    }
    return pickModeWith({ ctx, tui, getMode: () => mode, setMode: (value) => setMode(value, ctx) });
  }

  pi.registerCommand("mode", {
    description: "Show or select this session's mode: standard, bot, omo",
    async handler(args, ctx) {
      const machine = machineCommand(args, ctx, "mode", (input) => modeOperation(input, ctx));
      if (machine !== undefined) return machine;
      if (ctx.sessionManager.getHeader()?.spawnedBy) return;
      const next = args.trim().toLowerCase();
      if (next && !isMode(next)) {
        ctx.ui.notify("Usage: /mode [standard | bot | omo]", "warning");
        return;
      }
      if (isMode(next)) {
        if (mode !== next) setMode(next, ctx);
        ctx.ui.notify(`Session mode: ${mode}`, "info");
        return;
      }
      return pickMode(ctx);
    },
  });


  pi.on("before_agent_start", (event, ctx) => {
    if (ctx.sessionManager.getHeader()?.spawnedBy) return;
    if (mode === "omo") {
      if (event.trigger !== "prompt") return;
      return {
        systemPrompt: `${event.systemPrompt}\n\n${guidance}`,
        systemPromptCache: "stable",
      };
    }
    if (mode === "bot" && !event.preview) backgroundTurn = event.trigger !== "prompt";
    const base = filterGlobalGuidance(event, ctx.agentDir, mode === "bot");
    return {
      systemPrompt: mode === "bot" ? `${base}\n\n${botGuidance}` : base,
      systemPromptCache: "stable",
    };
  }, { previewSafe: true, runLast: true });

  pi.on("message_end", ({ message }) => {
    if (message.role === "custom" && message.customType === usageReminderType) liveUsage = message;
  });

  pi.on("context", async (event, ctx) => {
    if (mode === "omo" || ctx.sessionManager.getHeader()?.spawnedBy) return;
    // Some native loops project custom messages to user text before context runs.
    // Match their journal origin rather than removing a user message by text alone.
    const entries = await ctx.sessionManager.getEntries();
    const usage = entries.filter((entry) =>
      entry.type === "custom_message" && entry.customType === usageReminderType);
    const messages = event.messages.filter((message) => {
      if (message.role === "custom" && message.customType === usageReminderType) return false;
      if (message.role !== "user" || !Array.isArray(message.content) || message.content.length !== 1) return true;
      const [block] = message.content;
      if (block?.type !== "text") return true;
      // Live messages can be stamped before the journal records them.
      if (liveUsage?.timestamp !== undefined && message.timestamp === liveUsage.timestamp &&
          block.text === liveUsage.content) return false;
      return !usage.some((entry) =>
        typeof entry.content === "string" && block.text === entry.content &&
        entry.timestamp !== undefined && message.timestamp === Date.parse(entry.timestamp));
    });
    if (messages.length !== event.messages.length) return { messages };
  }, { mutatesMessages: false });

  // `workflow` is eval-only for the model, and Bot keeps `eval` out of the parent, so the one
  // delegation the model cannot reach natively is a DAG start. This forwards it unchanged.
  pi.registerTool({
    name: "run_workflow",
    label: "Run workflow",
    description: "Bot only: forward one native workflow action (start, snapshot, cancel) to the host's workflow tool.",
    runs: "brain",
    parameters: workflowSchema,
    async execute(_id, input, signal, _update, ctx) {
      if (mode !== "bot" || !ctx.issuedByModel || ctx.sessionManager.getHeader()?.spawnedBy) {
        return { isError: true, content: [{ type: "text", text: "run_workflow is only available to the model in the main Bot session." }] };
      }
      const args = { ...input, action: typeof input.action === "string" ? input.action : "start" };
      forwarding = true;
      try {
        return await pi.executeTool("workflow", args, { signal });
      } finally {
        forwarding = false;
      }
    },
  });
  pi.on("tool_call", (event, ctx) => {
    if (mode !== "bot" || ctx.sessionManager.getHeader()?.spawnedBy) return;
    if (backgroundTurn) {
      return { block: true, reason: "Bot only reports results on background turns. Wait for user input before using tools." };
    }
    if (event.toolName === "todo") {
      return { block: true, reason: "Bot leaves task checklists to its workers; parent todos can trigger reminders." };
    }
    // The active-tool switch already hides everything else. Eval-only names and nested calls
    // can still arrive by name, so refuse those here instead of adding a second policy layer.
    if (botWorkspaceTools.has(event.toolName)) {
      return { block: true, reason: "Bot delegates workspace writes and shell execution to a native task." };
    }
    const forwardedStart = forwarding && event.toolName === "workflow" && event.input.action === "start";
    if (!forwardedStart && blockedLaunch(event.toolName, event.input)) {
      return { block: true, reason: "Bot does not use this native action; the task engine reports completion on its own." };
    }
  });
}
