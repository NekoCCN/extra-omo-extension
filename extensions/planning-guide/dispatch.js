import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Launch policy for the Bot session.
 *
 * Bot work starts through the host's own `task` and `workflow` tools; this module only
 * decides whether one raw call is allowed. Launch, receipts, status, and cancellation stay
 * with the native task engine, so no permit, plan receipt, or abort state lives here.
 */

// Only these workflow actions may pass the raw fence. `start` reaches the host exclusively
// through run_workflow, which marks its own forwarded call.
const passiveWorkflow = ["attach", "snapshot", "cancel", "cancel_node", "guide"];
/**
 * Native actions Bot never takes, because each one either starts work outside the task
 * engine's accounting or revives a finished child.
 * @param {string} name @param {Record<string, unknown>} input
 */
export function blockedLaunch(name, input) {
  switch (name) {
    case "team_create":
    case "task_send":
      // A send to a finished child can revive it, even without redispatch=true.
      return true;
    case "workpool":
      return input.op !== "inspect" && input.op !== "cancel";
    case "workflow":
      return !passiveWorkflow.includes(/** @type {string} */ (input.action));
    default:
      return false;
  }
}

/**
 * The host exposes `workflow` to the model only through `eval` (evalOnly), and Bot keeps
 * `eval` out of the parent. This is the one narrow door: it forwards the model's own
 * workflow call unchanged, so the run, its id, and its status stay entirely native.
 */
export const workflowSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    action: { type: "string", enum: ["start", "snapshot", "cancel"], description: "Defaults to start." },
    run_id: { type: "string", minLength: 1 },
    definition: {
      type: "object",
      additionalProperties: true,
      description: "The native workflow definition: key, name, and nodes with id, subagent_type or category, and prompt. Omit node model by default to use configured routing. Only override an ACP model if the user explicitly requests it.",
    },
  },
};

const desk = ["task", "run_workflow", "acp_models", "read", "task_output", "ask_user_question", "request_user_input", "memory", "send_file"];
const inspection = new Set(["grep", "glob", "bash_output", "workflow", "workpool"]);

export function botPolicy(pi, isBot) {
  let saved;
  let active = [];
  // Native clones validated arguments; its session-level workflow tool is
  // absent from ctx.executeTool's nested registry. Scope the one-use permit
  // to this async call, not to every sibling while pi.executeTool is pending.
  const forwarding = new AsyncLocalStorage();
  let generation = 0;
  const policy = {
    background: false,
    sync() {
      const current = pi.getActiveTools();
      const baseline = saved ?? current.filter(name => name !== "run_workflow");
      saved = isBot() ? baseline : undefined;
      policy.background = false;
      generation++;
      active = isBot() ? desk.filter(name => baseline.includes(name) || name === "run_workflow" &&
        baseline.includes("task") && pi.getAllTools().some(tool => tool.name === name)) : baseline;
      if (active.length !== current.length || active.some((name, i) => current[i] !== name)) {
        pi.setActiveTools(active, { respectDefaultTools: true });
      }
    },
    /** @param {{toolNames: string[]}} event @param {{sessionManager: {getHeader(): {spawnedBy?: object} | undefined}}} ctx */
    activated({ toolNames }, ctx) {
      if (ctx.sessionManager.getHeader()?.spawnedBy) return;
      if (isBot() && toolNames.some(name => !active.includes(name))) pi.setActiveTools(active, { respectDefaultTools: true });
      if (!isBot() && toolNames.includes("run_workflow")) policy.sync();
    },
    /** @param {{toolName: string, input: Record<string, unknown>, parentToolCallId?: string}} event @param {{sessionManager: {getHeader(): {spawnedBy?: object} | undefined}}} ctx */
    gate({ toolName, input, parentToolCallId }, ctx) {
      if (ctx.sessionManager.getHeader()?.spawnedBy) return;
      if (!isBot()) return toolName === "run_workflow" ? { block: true, reason: "Bot only." } : undefined;
      if (policy.background) return { block: true, reason: "Bot only reports results on background turns." };
      const permit = forwarding.getStore();
      if (toolName === "workflow" && !parentToolCallId && input.action === "start" && permit?.start && permit.generation === generation) {
        permit.start = false;
        return;
      }
      if ((!active.includes(toolName) && !inspection.has(toolName)) || blockedLaunch(toolName, input)) {
        return { block: true, reason: "Bot delegates execution to native tasks. This action is unavailable." };
      }
    },
  };
  pi.registerTool({
    name: "run_workflow", label: "Run workflow", runs: "brain",
    description: "Bot only: forward a native workflow start, snapshot, or cancel.",
    exposure: "search", allowLazyActivation: false, parameters: workflowSchema,
    async execute(_id, input, signal, _update, ctx) {
      if (!isBot() || policy.background || !active.includes("run_workflow") || !ctx.issuedByModel || ctx.sessionManager.getHeader()?.spawnedBy) {
        return { isError: true, content: [{ type: "text", text: "run_workflow is only available to the model in the main Bot session." }] };
      }
      const args = { ...input, action: input.action ?? "start" };
      const permit = { generation, start: args.action === "start" };
      try {
        return await forwarding.run(permit, () => pi.executeTool("workflow", args, { signal }));
      } finally {
        permit.start = false;
      }
    },
  });
  return policy;
}
