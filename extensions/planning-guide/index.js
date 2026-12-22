import { CommandError, machineCommand, requireFields } from "../shared/command.js";
import { modePrompt } from "./mode-prompt.js";
import { botPolicy } from "./dispatch.js";
import { READ_TOOLS, RESTRICTED_MODES, launchModeFromEnv } from "./launch-profile.js";
import { trackInputs, withHandoff } from "./handoff.js";

/**
 * @typedef {"omo" | "standard" | "bot"} Mode
 * @typedef {import("./mode-prompt.js").PromptStart} PromptStart
 * @typedef {{
 *   agentDir: string,
 *   issuedByModel?: boolean,
 *   sessionManager: {
 *     getHeader(): {spawnedBy?: object} | undefined,
 *     getSessionId(): string,
 *     getSessionFile?(): string | undefined,
 *     getEntries(): Promise<{type: string, customType?: string, data?: {sessionId?: string, mode?: unknown, collaboration?: string},
 *       content?: unknown, timestamp?: string}[]>,
 *   },
 *   hasUI?: boolean, mode?: string,
 *   ui: {notify(text: string, level: "info" | "warning"): void, custom?: (view: unknown) => Promise<unknown>},
 * }} SessionContext
 * @typedef {{toolName: string, toolCallId: string, parentToolCallId?: string, input: Record<string, unknown>}} ToolCall
 * @typedef {{role: string, customType?: string, timestamp?: number, content?: unknown}} ContextMessage
 * @typedef {{
 *   before_agent_start: PromptStart, session_start: object,
 *   user_bash: object,
 *   context: {messages: readonly ContextMessage[], source?: string},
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
 *   appendEntry(customType: string, data: {sessionId: string, mode: Mode, collaboration?: string}): void,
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

/** @param {unknown} value @returns {value is Mode} */
function isMode(value) {
  return value === "omo" || value === "standard" || value === "bot";
}

export const MODE_OPTIONS = [
  { value: "omo", blurb: "planning checkpoint + orchestration" },
  { value: "standard", blurb: "direct work, no orchestration overlay" },
  { value: "bot", blurb: "delegate edits and shell to native tasks" },
  ...RESTRICTED_MODES.map((value) => ({ value, blurb: {
    liner: "no native tasks or hooks",
    chat: "read/search tools only",
    pure: "no hooks, MCP, or skills",
    purechat: "read/search only; no hooks, MCP, or skills",
  }[value] })),
];
const modeValues = MODE_OPTIONS.map(({ value }) => value);

/** @param {unknown} current */
function modePickerItems(current) {
  return MODE_OPTIONS.map((option) => ({
    value: option.value,
    label: `${option.value}${option.value === current ? " (current)" : ""}  ·  ${option.blurb}`,
  }));
}

/** @param {PlanningHost} pi @param {{loadPicker?: () => Promise<{pickList?: Function}>, env?: Record<string, string | undefined>}} [options] */
export default function planningGuide(pi, { loadPicker = () => import("../subagent-model/model-picker.js"), env = process.env } = {}) {
  if (pi.sessionKind === "worker" || pi.sessionContext?.task_id) return;
  const pinnedMode = launchModeFromEnv(env);
  /** @type {Mode} */
  let mode = "omo";
  let planning = false;
  /** @type {ContextMessage | undefined} */
  let liveUsage;
  const bot = pinnedMode ? undefined : botPolicy(pi, () => mode === "bot");

  /** @param {Record<string, unknown>} input @param {SessionContext} ctx */
  function modeOperation(input, ctx) {
    requireFields(input, ["value", "collaboration"]);
    const { value, collaboration } = input;
    if (collaboration !== undefined && (value !== "standard" || collaboration !== "plan")) {
      throw new CommandError("invalid_arguments", "Only standard accepts collaboration: plan (advisory only).");
    }
    if (value !== undefined && (typeof value !== "string" || !modeValues.includes(value))) {
      throw new CommandError("invalid_arguments", `Expected value to be one of: ${modeValues.join(", ")}.`);
    }
    return selectMode(value, ctx, collaboration === "plan");
  }

  /** @param {string | undefined} value @param {SessionContext} ctx @param {boolean} [plan] */
  function selectMode(value, ctx, plan = false) {
    const previous = pinnedMode ?? mode;
    if (value === undefined || (value === previous && planning === plan)) {
      return { mode: previous, previous, changed: false, ...(planning ? { collaboration: "plan", advisory: true } : {}) };
    }
    if (ctx.sessionManager.getHeader()?.spawnedBy) {
      throw new CommandError("unsupported", "Mode changes are not available in a spawned session.");
    }
    if (pinnedMode || !isMode(value)) {
      const sessionFile = ctx.sessionManager.getSessionFile?.();
      return { mode: previous, previous, changed: false, restartRequired: true, requestedMode: value,
        ...(sessionFile ? { sessionFile } : {}) };
    }
    pi.appendEntry(modeEntry, { sessionId: ctx.sessionManager.getSessionId(), mode: value, ...(plan ? { collaboration: "plan" } : {}) });
    mode = value;
    planning = plan;
    bot?.sync();
    return { mode: value, previous, changed: true, ...(plan ? { collaboration: "plan", advisory: true } : {}) };
  }

  /** @param {string | undefined} value @param {SessionContext} ctx */
  function selectAndNotify(value, ctx) {
    const result = selectMode(value, ctx);
    if (!result.restartRequired) {
      ctx.ui.notify(`Session mode: ${result.mode}${planning ? " (Plan, advisory only)" : ""}`, "info");
      return;
    }
    const { requestedMode, sessionFile } = result;
    const prefix = `Session mode: ${result.mode} (unchanged). Restart required: `;
    // Keep the native path verbatim in RPC, but only offer a copyable shell argument when safe to display.
    const sessionArg = sessionFile && !sessionFile.startsWith("-") && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(sessionFile)
      ? ` --session '${sessionFile.replaceAll("'", "'\\''")}'` : "";
    const instruction = isMode(requestedMode)
      ? `launch normally with omo${sessionArg}, then use /mode ${requestedMode}.`
      : `omo --session-mode ${requestedMode}${sessionArg}`;
    ctx.ui.notify(prefix + instruction, "warning");
  }

  /** @param {SessionContext} ctx */
  async function pickMode(ctx) {
    const current = pinnedMode ?? mode;
    if (!ctx.hasUI || ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
      selectAndNotify(undefined, ctx);
      return;
    }
    let picker;
    try {
      picker = await loadPicker();
    } catch {
      selectAndNotify(undefined, ctx);
      return;
    }
    if (typeof picker?.pickList !== "function") {
      selectAndNotify(undefined, ctx);
      return;
    }
    const choice = await picker.pickList(ctx.ui, {
      title: "Session mode",
      details: [pinnedMode ? "Locked at launch · changes require restart" : "This session only · restricted modes require restart"],
      items: modePickerItems(current),
      selected: current,
      wrap: true,
    });
    selectAndNotify(choice || undefined, ctx);
  }

  pi.registerCommand("mode", {
    description: `Show or select this session's mode: ${modeValues.join(", ")}`,
    async handler(args, ctx) {
      const machine = machineCommand(args, ctx, "mode", (input) => modeOperation(input, ctx));
      if (machine !== undefined) return machine;
      if (ctx.sessionManager.getHeader()?.spawnedBy) return;
      const next = args.trim().toLowerCase();
      if (!next) return pickMode(ctx);
      if (!modeValues.includes(next)) {
        ctx.ui.notify(`Usage: /mode [${modeValues.join(" | ")}]`, "warning");
        return;
      }
      selectAndNotify(next, ctx);
    },
  });

  if (pinnedMode) {
    if (pinnedMode === "chat" || pinnedMode === "purechat") {
      // The TUI's !command and the equivalent RPC request bypass the model tool registry.
      pi.on("user_bash", () => ({ result: {
        output: `Shell commands are disabled in ${pinnedMode} mode.`,
        cancelled: false, truncated: false, exitCode: 1,
      } }));
      pi.on("tool_call", ({ toolName }) => {
        if (!READ_TOOLS.includes(toolName)) return { block: true, reason: `Tool disabled in ${pinnedMode} mode.` };
      });
    }
    return;
  }

  const inputs = trackInputs(pi);
  pi.on("session_start", async (_event, ctx) => {
    inputs.reset();
    if (ctx.sessionManager.getHeader()?.spawnedBy) return;
    liveUsage = undefined;
    const sessionId = ctx.sessionManager.getSessionId();
    const entries = await ctx.sessionManager.getEntries();
    const saved = entries.findLast((entry) =>
      entry.type === "custom" && entry.customType === modeEntry && entry.data?.sessionId === sessionId);
    mode = isMode(saved?.data?.mode) ? saved.data.mode : "omo";
    planning = mode === "standard" && saved?.data?.collaboration === "plan";
    bot.sync();
  });

  pi.on("before_agent_start", (event, ctx) => {
    if (ctx.sessionManager.getHeader()?.spawnedBy) return;
    if (mode === "omo" && event.trigger !== "prompt") return;
    if (mode === "bot" && !event.preview) bot.background = event.trigger !== "prompt";
    return {
      systemPrompt: modePrompt(event, ctx.agentDir, mode, planning, guidance),
      systemPromptCache: "stable",
    };
  }, { previewSafe: true, runLast: true });

  pi.on("message_end", ({ message }, ctx) => {
    if (message.role === "custom" && message.customType === usageReminderType) liveUsage = message;
    if (message.role === "user") return inputs.end(message, ctx.sessionManager);
  });

  pi.on("context", async (event, ctx) => {
    if (ctx.sessionManager.getHeader()?.spawnedBy) return;
    const history = event.messages;
    // Some native loops project custom messages to user text before context runs.
    // Match their journal origin rather than removing a user message by text alone.
    const entries = mode === "omo" ? [] : await ctx.sessionManager.getEntries();
    const usage = entries.filter((entry) =>
      entry.type === "custom_message" && entry.customType === usageReminderType);
    const filtered = mode === "omo" ? history : history.filter((message) => {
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
    const messages = event.source === "agent" ? await withHandoff(filtered, ctx.sessionManager) : filtered;
    if (messages !== filtered || messages.length !== event.messages.length) return { messages };
  }, { mutatesMessages: false });

}
