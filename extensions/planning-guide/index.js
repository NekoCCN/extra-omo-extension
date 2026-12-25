import { CommandError, machineCommand, requireFields } from "../shared/command.js";
import { modePrompt } from "./mode-prompt.js";
import { botPolicy } from "./dispatch.js";
import { READ_TOOLS, RESTRICTED_MODES, launchModeFromEnv } from "./launch-profile.js";
import { trackInputs, withHandoff } from "./handoff.js";
import { projectTools } from "./tool-projection.js";

/**
 * @typedef {"omo" | "standard" | "bot" | "senpi" | "chat"} Mode
 * @typedef {import("./mode-prompt.js").PromptStart} PromptStart
 * @typedef {{
 *   agentDir: string,
 *   issuedByModel?: boolean,
 *   sessionManager: {
 *     getHeader(): {spawnedBy?: object} | undefined,
 *     getSessionId(): string,
 *     getSessionFile?(): string | undefined,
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
 *   user_bash: object,
 *   before_provider_request: { payload: unknown },
 *   agent_end: object, tool_activated: {toolNames: string[]},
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
 *     exposure?: "search", allowLazyActivation?: boolean,
 *     execute(id: string, input: Record<string, unknown>, signal: AbortSignal | undefined, update: unknown,
 *       ctx: SessionContext): Promise<unknown>,
 *   }): void,
 *   appendEntry(customType: string, data: {sessionId: string, mode: Mode}): void,
 *   executeTool(name: string, args: Record<string, unknown>, options: {signal: AbortSignal | undefined}):
 *     Promise<unknown>,
 *   getActiveTools(): string[], getAllTools(): {name: string, evalOnly?: boolean}[],
 *   setActiveTools(names: string[], options?: {respectDefaultTools: boolean}): void,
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
  return value === "omo" || value === "standard" || value === "bot" || value === "senpi" || value === "chat";
}

// Native Senpi's stock coding surface. `eval` is deliberately absent:
// in this runtime it is the carrier that can reach registered tools
// inside a cell, which would bypass a live mode ceiling.
const SENPI_STOCK_TOOLS = Object.freeze([
  "read", "bash", "powershell", "edit", "write", "grep", "find", "ls", "web_search", "webfetch", "request_user_input", "ask_user_question",
]);

/**
 * One live tool ceiling owned here. Bot retains its own dispatch desk and
 * workflow permit in dispatch.js; restricted modes only narrow/restore the
 * active set and fence model calls. Configuration is snapshotted once, then
 * every later activation is re-checked against it.
 * @param {PlanningHost} pi @param {() => Mode} currentMode @param {() => (string | undefined)} pinnedMode
 */
function restrictedToolPolicy(pi, currentMode, pinnedMode) {
  /** @type {string[] | undefined} */
  let baseline;
  const effective = () => pinnedMode() ?? currentMode();

  function allowed() {
    const modeNow = effective();
    return modeNow === "senpi" ? SENPI_STOCK_TOOLS : modeNow === "chat" ? READ_TOOLS : undefined;
  }

  /** @param {readonly string[]} a @param {readonly string[]} b */
  function sameList(a, b) {
    return a.length === b.length && a.every((name, index) => name === b[index]);
  }

  function targetTools() {
    const registered = new Map(pi.getAllTools().map(tool => [tool.name, tool]));
    const names = allowed() ?? [];
    const questions = ["request_user_input", "ask_user_question"];
    const question = questions.find(name => baseline?.includes(name)) ?? questions.find(name => registered.has(name));
    const bridge = registered.get("bash")?.evalOnly && baseline?.includes("eval") && registered.has("senpi_shell");
    return names.map(name => name === "bash" && bridge ? "senpi_shell" : name)
      .filter(name => registered.has(name) && !registered.get(name)?.evalOnly && (!questions.includes(name) || name === question));
  }

  function applyTarget() {
    if (!allowed()) return;
    const target = targetTools();
    const current = pi.getActiveTools();
    if (!sameList(current, target)) pi.setActiveTools(target, { respectDefaultTools: true });
  }

  // Native keeps bash eval-only even after eval is hidden. Forward just a
  // foreground command through the native executor, never an eval program.
  if (!pinnedMode()) pi.registerTool({
    name: "senpi_shell", label: "Shell", runs: "brain", exposure: "search", allowLazyActivation: false,
    description: "Senpi only: run one foreground shell command in the session workspace.",
    parameters: { type: "object", additionalProperties: false, required: ["command"],
      properties: { command: { type: "string", minLength: 1 } } },
    async execute(_id, { command }, signal, _update, ctx) {
      if (effective() !== "senpi" || !ctx.issuedByModel || ctx.sessionManager.getHeader()?.spawnedBy ||
          !pi.getActiveTools().includes("senpi_shell") || typeof command !== "string" || !command.trim()) {
        return { isError: true, content: [{ type: "text", text: "Shell unavailable." }] };
      }
      return pi.executeTool("bash", { command }, { signal });
    },
  });

  return {
    sync() {
      if (!allowed()) {
        if (!baseline) return;
        const restore = [...baseline];
        baseline = undefined;
        if (!sameList(pi.getActiveTools(), restore)) {
          pi.setActiveTools(restore, { respectDefaultTools: true });
        }
        return;
      }
      baseline ??= [...pi.getActiveTools()];
      // A dedicated restricted process already registered its launch
      // tools; only live sessions get their active set rewritten.
      if (!pinnedMode()) applyTarget();
    },
    /** @param {string} toolName */
    blocks(toolName) {
      if (toolName === "senpi_shell") return effective() !== "senpi" || !pi.getActiveTools().includes(toolName);
      const allow = allowed();
      return allow ? !allow.includes(toolName) : false;
    },
    activated({ toolNames }, ctx) {
      if (ctx.sessionManager.getHeader()?.spawnedBy) return;
      if (allowed() && toolNames.some(name => !(pinnedMode() ? allowed() : targetTools()).includes(name))) applyTarget();
    },
  };
}

export const MODE_OPTIONS = [
  { value: "omo", blurb: "planning checkpoint + orchestration" },
  { value: "standard", blurb: "OmO tools without mode guidance" },
  { value: "bot", blurb: "delegate edits and shell to native tasks" },
  ...RESTRICTED_MODES.map((value) => ({ value, blurb: {
    senpi: "native tools without OmO features",
    chat: "questions and read-only search",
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
  let mode = pinnedMode ?? "omo";
  /** @type {ContextMessage | undefined} */
  let liveUsage;
  const bot = pinnedMode ? undefined : botPolicy(pi, () => (pinnedMode ?? mode) === "bot");
  const restricted = restrictedToolPolicy(pi, () => mode, () => pinnedMode);

  /**
   * The active mode owns the tool ceiling. Leaving a restricted mode must
   * restore its baseline before Bot snapshots one; leaving Bot must clear
   * its desk before a restricted ceiling snapshots the full set.
   * @param {Mode} previous
   */
  function syncModeTools(previous) {
    const targetMode = mode;
    if (previous === "senpi" || previous === "chat" || previous === "bot") {
      const leaving = previous;
      mode = "standard";
      if (leaving === "bot") bot?.sync();
      restricted.sync();
      mode = targetMode;
    }
    bot?.sync();
    restricted.sync();
  }

  /** @param {Record<string, unknown>} input @param {SessionContext} ctx */
  function modeOperation(input, ctx) {
    requireFields(input, ["value"]);
    const { value } = input;
    if (value !== undefined && (typeof value !== "string" || !modeValues.includes(value))) {
      throw new CommandError("invalid_arguments", `Expected value to be one of: ${modeValues.join(", ")}.`);
    }
    return selectMode(value, ctx);
  }

  /** @param {string | undefined} value @param {SessionContext} ctx */
  function selectMode(value, ctx) {
    const previous = pinnedMode ?? mode;
    if (value === undefined || value === previous) {
      return { mode: previous, previous, changed: false };
    }
    if (ctx.sessionManager.getHeader()?.spawnedBy) {
      throw new CommandError("unsupported", "Mode changes are not available in a spawned session.");
    }
    if (pinnedMode || !isMode(value)) {
      const sessionFile = ctx.sessionManager.getSessionFile?.();
      return { mode: previous, previous, changed: false, restartRequired: true, requestedMode: value,
        ...(sessionFile ? { sessionFile } : {}) };
    }
    pi.appendEntry(modeEntry, { sessionId: ctx.sessionManager.getSessionId(), mode: value });
    mode = value;
    syncModeTools(previous);
    return { mode: value, previous, changed: true };
  }

  /** @param {string | undefined} value @param {SessionContext} ctx */
  function selectAndNotify(value, ctx) {
    const result = selectMode(value, ctx);
    if (!result.restartRequired) {
      ctx.ui.notify(`Session mode: ${result.mode}`, "info");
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
      details: [pinnedMode ? "Locked at launch · changes require restart" : "This session only"],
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
    pi.on("tool_activated", restricted.activated);
    pi.on("tool_call", ({ toolName }, ctx) => {
      if (ctx.sessionManager.getHeader()?.spawnedBy) return;
      if (restricted.blocks(toolName)) return { block: true, reason: `Tool disabled in ${pinnedMode} mode.` };
    });
    if (pinnedMode === "chat") {
      // The TUI's !command and the equivalent RPC request bypass the model tool registry.
      pi.on("user_bash", () => ({ result: {
        output: `Shell commands are disabled in ${pinnedMode} mode.`,
        cancelled: false, truncated: false, exitCode: 1,
      } }));
    }
    return;
  }

  let turnPrompt = "";
  pi.on("before_provider_request", (event, ctx) => {
    if (!ctx.sessionManager.getHeader()?.spawnedBy) return projectTools(event, turnPrompt);
  });
  pi.on("agent_end", () => { turnPrompt = ""; });
  pi.on("user_bash", (_event, ctx) => {
    if (ctx.sessionManager.getHeader()?.spawnedBy || mode !== "chat") return;
    return { result: {
      output: "Shell commands are disabled in chat mode.",
      cancelled: false, truncated: false, exitCode: 1,
    } };
  });
  pi.on("tool_call", (event, ctx) => {
    const decision = bot.gate(event, ctx);
    if (decision) return decision;
    if (ctx.sessionManager.getHeader()?.spawnedBy) return;
    if (restricted.blocks(event.toolName)) return { block: true, reason: `Tool disabled in ${mode} mode.` };
  });

  pi.on("tool_activated", (event, ctx) => {
    restricted.activated(event, ctx);
    bot.activated(event, ctx);
  });

  const inputs = trackInputs(pi);
  pi.on("session_start", async (_event, ctx) => {
    turnPrompt = "";
    inputs.reset();
    if (ctx.sessionManager.getHeader()?.spawnedBy) return;
    liveUsage = undefined;
    const sessionId = ctx.sessionManager.getSessionId();
    const entries = await ctx.sessionManager.getEntries();
    const saved = entries.findLast((entry) =>
      entry.type === "custom" && entry.customType === modeEntry && entry.data?.sessionId === sessionId);
    const previousMode = pinnedMode ?? mode;
    mode = isMode(saved?.data?.mode) ? saved.data.mode : "omo";
    syncModeTools(previousMode);
  });

  pi.on("before_agent_start", (event, ctx) => {
    if (ctx.sessionManager.getHeader()?.spawnedBy) return;
    if (!event.preview) turnPrompt = event.prompt ?? "";
    if (mode === "omo" && event.trigger !== "prompt") return;
    if (mode === "bot" && !event.preview) bot.background = event.trigger !== "prompt";
    return {
      systemPrompt: modePrompt(event, ctx.agentDir, mode, guidance),
      systemPromptCache: mode === "standard" || mode === "senpi" || mode === "chat" ? "volatile" : "stable",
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
