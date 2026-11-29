import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { botGuidance, filterGlobalGuidance } from "./mode-prompt.js";
import { blockedLaunch, botPinChoices, dispatchSchema, dispatchRequest, failure, nativeDetails } from "./dispatch.js";

/**
 * @typedef {"omo" | "standard" | "bot"} Mode
 * @typedef {import("./dispatch.js").DispatchRequest} DispatchRequest
 * @typedef {{ready: boolean, pending?: string | undefined, used?: boolean, planId?: string | undefined}} Issuance
 * @typedef {{id: string, issuance: Issuance, abort: AbortController, request: DispatchRequest, allowedId?: string}} Admission
 * @typedef {import("./mode-prompt.js").PromptStart} PromptStart
 * @typedef {import("./dispatch.js").ToolContext & {
 *   agentDir: string,
 *   sessionManager: {
 *     getHeader(): {spawnedBy?: object} | undefined,
 *     getSessionId(): string,
 *     getEntries(): {type: string, customType?: string, data?: {sessionId?: string, mode?: unknown},
 *       content?: unknown, timestamp?: string}[],
 *   },
 *   ui: {notify(text: string, level: "info" | "warning"): void},
 * }} SessionContext
 * @typedef {{toolName: string, toolCallId: string, parentToolCallId?: string, input: Record<string, unknown>}} ToolCall
 * @typedef {{role: string, customType?: string, timestamp?: number, content?: unknown}} ContextMessage
 * @typedef {{
 *   before_agent_start: PromptStart, session_start: object, session_shutdown: object,
 *   input: {attribution?: string, source: string, text: string, streamingBehavior?: string},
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
 *     name: string, label: string, description: string, parameters: object, runs: "brain", exposure: "search",
 *     execute(id: string, input: Record<string, unknown>, signal: AbortSignal | undefined, update: unknown,
 *       ctx: SessionContext): Promise<unknown>,
 *   }): void,
 *   appendEntry(customType: string, data: {sessionId: string, mode: Mode}): void,
 *   executeTool(name: string, args: Record<string, unknown>, options: {signal: AbortSignal}):
 *     Promise<import("./dispatch.js").NativeResult>,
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

/** @param {PlanningHost} pi */
export default function planningGuide(pi) {
  if (pi.sessionKind === "worker" || pi.sessionContext?.task_id) return;
  /** @type {Mode} */
  let mode = "omo";
  /** @type {Issuance} */
  let issuance = { ready: false };
  /** @type {Admission | undefined} */
  let active;
  /** @type {ContextMessage | undefined} */
  let liveUsage;
  const workflowCall = new AsyncLocalStorage();

  function invalidate() {
    issuance = { ready: false };
    active?.abort.abort();
  }

  pi.on("session_start", (_event, ctx) => {
    if (ctx.sessionManager.getHeader()?.spawnedBy) return;
    liveUsage = undefined;
    const sessionId = ctx.sessionManager.getSessionId();
    const saved = ctx.sessionManager.getEntries().findLast((entry) =>
      entry.type === "custom" && entry.customType === modeEntry && entry.data?.sessionId === sessionId);
    mode = isMode(saved?.data?.mode) ? saved.data.mode : "omo";
  });
  pi.on("session_shutdown", invalidate);

  pi.registerCommand("mode", {
    description: "Show or select this session's mode: standard, bot, omo",
    handler(args, ctx) {
      if (ctx.sessionManager.getHeader()?.spawnedBy) return;
      const next = args.trim().toLowerCase();
      if (next && !isMode(next)) {
        ctx.ui.notify("Usage: /mode [standard | bot | omo]", "warning");
        return;
      }
      if (isMode(next) && mode !== next) {
        pi.appendEntry(modeEntry, { sessionId: ctx.sessionManager.getSessionId(), mode: next });
        invalidate();
        mode = next;
      }
      ctx.ui.notify(`Session mode: ${mode}`, "info");
    },
  });

  pi.on("input", (event, ctx) => {
    if (mode !== "bot" || ctx.sessionManager.getHeader()?.spawnedBy) return;
    if (event.attribution !== "agent") {
      invalidate();
      if (event.attribution === "user" && !event.streamingBehavior) issuance.pending = event.text;
    } else {
      issuance.pending = undefined;
      issuance.ready = false;
    }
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
    if (mode === "bot" && !event.preview) {
      issuance.ready = event.trigger === "prompt" && issuance.pending !== undefined && event.prompt === issuance.pending;
      if (event.trigger === "prompt") issuance.pending = undefined;
    }
    const base = filterGlobalGuidance(event, ctx.agentDir);
    return {
      systemPrompt: mode === "bot" ? `${base}\n\n${botGuidance}` : base,
      systemPromptCache: "stable",
    };
  }, { previewSafe: true, runLast: true });

  pi.on("message_end", ({ message }) => {
    if (message.role === "custom" && message.customType === usageReminderType) liveUsage = message;
  });

  pi.on("context", (event, ctx) => {
    if (mode !== "standard" || ctx.sessionManager.getHeader()?.spawnedBy) return;
    // Some native loops project custom messages to user text before context runs.
    // Match their journal origin rather than removing a user message by text alone.
    const usage = ctx.sessionManager.getEntries().filter((entry) =>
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

  pi.on("tool_call", (event, ctx) => {
    if (mode !== "bot" || ctx.sessionManager.getHeader()?.spawnedBy) return;
    if (botWorkspaceTools.has(event.toolName)) {
      return { block: true, reason: "Bot delegates workspace writes and shell execution through omo_dispatch. Use read-only tools to inspect artifacts." };
    }
    const admission = active;
    const originMatches = admission?.request.name === "workflow"
      ? event.parentToolCallId === undefined && workflowCall.getStore() === admission
      : event.parentToolCallId === admission?.id;
    if (admission && originMatches && event.toolName === admission.request.name) {
      if (issuance === admission.issuance && !admission.abort.signal.aborted &&
          !admission.allowedId && isDeepStrictEqual(event.input, admission.request.args)) {
        admission.allowedId = event.toolCallId;
        return;
      }
      return { block: true, reason: "Bot launch permit expired, changed, or was already used." };
    }
    if (blockedLaunch(event.toolName, event.input)) {
      if (event.toolName === "workflow" && event.input.action === "wait") {
        return { block: true, reason: "Bot does not use workflow wait. Use workflow snapshot or the native status UI." };
      }
      return { block: true, reason: "Use omo_dispatch for Bot launches." };
    }
  });

  pi.registerTool({
    name: "omo_dispatch",
    label: "OMO Bot dispatch",
    description: `Bot only: start one native background task or nonblocking workflow. Use a custom role with an available explicit pin: ${botPinChoices}. Category and implicit routes are not admitted.`,
    exposure: "search",
    runs: "brain",
    parameters: dispatchSchema,
    async execute(id, input, signal, _update, ctx) {
      if (mode !== "bot" || !ctx.issuedByModel || ctx.sessionManager.getHeader()?.spawnedBy) {
        return failure("Bot dispatch is only available to the model in the main Bot session.");
      }
      const current = issuance;
      const request = dispatchRequest(input, ctx);
      if (typeof request === "string") return failure(request);
      if (active) return failure("A dispatch is already being admitted.");
      const planId = request.afterTaskId;
      if (planId ? current.planId !== planId : !current.ready || current.used) {
        return failure("Dispatch needs fresh human input or the unconsumed task ID of this issuance's Bot plan.");
      }

      // Reserve before checking status or calling any other tool; sibling calls execute concurrently.
      /** @type {Admission} */
      const admission = { id, request, issuance: current, abort: new AbortController() };
      active = admission;
      const launchSignal = signal ? AbortSignal.any([signal, admission.abort.signal]) : admission.abort.signal;
      try {
        if (planId) {
          const status = nativeDetails(await ctx.executeTool("task_output", { task_id: planId, mode: "status" }, { signal: launchSignal }));
          const snapshot = status?.snapshot;
          if (status?.kind !== "status" || snapshot?.task_id !== planId || snapshot.status !== "completed" ||
              snapshot.parent_session_id !== ctx.sessionManager.getSessionId()) {
            return failure("Native status did not prove that this session's planning task completed.");
          }
          if (!isDeepStrictEqual(request, dispatchRequest(input, ctx))) {
            return failure("The implementation route could not be rechecked after reading native status.");
          }
        }
        if (launchSignal.aborted || issuance !== current || mode !== "bot") {
          return failure("Bot dispatch invalidated before native launch.");
        }
        // A lost or ambiguous launch receipt is not permission to try a second launch.
        current.used = true;
        current.planId = undefined;
        const args = structuredClone(request.args);
        const options = { signal: launchSignal };
        // Workflow is a fixed eval-only tool on this host, absent from ctx.executeTool's nested registry.
        const outcome = request.name === "workflow"
          ? await workflowCall.run(admission, async () => {
              const result = await pi.executeTool("workflow", args, options);
              return { toolCall: { id: admission.allowedId }, result, isError: result.isError === true };
            })
          : await ctx.executeTool(request.name, args, options);
        const details = nativeDetails(outcome);
        const started = request.name === "task"
          ? details?.mode === "spawn" && details.run_in_background === true &&
            (details.status === "running" || details.status === "pending") &&
            typeof details.task_id === "string" && /^st_[0-9a-f]{8}$/.test(details.task_id)
          : details?.kind === "started" && typeof details.run_id === "string" && details.run_id.length > 0 &&
            typeof details.reused === "boolean";
        if (!admission.allowedId || outcome.toolCall?.id !== admission.allowedId || !started) {
          return failure("Native launch was not confirmed; inspect native status instead of retrying.", outcome.result?.content);
        }
        if (request.plan && issuance === current && !launchSignal.aborted) current.planId = details?.task_id;
        return outcome.result;
      } finally {
        active = undefined;
      }
    },
  });
}
