/**
 * @typedef {{
 *   task_id?: string, run_id?: string, reused?: boolean, kind?: string, mode?: string, status?: string,
 *   run_in_background?: boolean, snapshot?: {task_id?: string, status?: string, parent_session_id?: string},
 * }} NativeDetails
 * @typedef {{content?: unknown[], details?: NativeDetails, isError?: boolean}} NativeResult
 * @typedef {{
 *   toolCall?: {id: string | undefined}, isError: boolean, result?: NativeResult,
 * }} NativeOutcome
 * @typedef {{
 *   modelRegistry: {
 *     getAll(): readonly RegisteredModel[],
 *     getAvailable(): readonly RegisteredModel[],
 *     getUpstreamModelId(model: RegisteredModel): string | undefined,
 *   },
 *   issuedByModel: boolean,
 *   executeTool(name: string, args: Record<string, unknown>, options: {signal: AbortSignal}): Promise<NativeOutcome>,
 * }} ToolContext
 * @typedef {{provider: string, id: string, api: string, baseUrl: string}} RegisteredModel
 * @typedef {{name: "task" | "workflow", args: Record<string, unknown>, plan: boolean, afterTaskId: string | undefined}} DispatchRequest
 */

const passiveWorkflow = ["attach", "snapshot", "cancel", "cancel_node", "guide"];
const protectedRoles = ["technical-lead", "escalation", "astra-reviewer", "complex-image-reader", "story-creator"];
const gpt5 = /^gpt-5(?:\.\d+)?(?:-(?:mini|nano|codex(?:-spark)?|pro))?(?:-\d{4}-\d{2}-\d{2})?$/;
const magpiePins = [
  "nekoccapi/gpt-6.2-sol",
  "nekoccapi/gpt-6.1-terra",
  "nekoccapi/muse-spark-1.3",
  "nekoccapi/muse-spark-1.3-contributor",
  "nekoccapi/muse-ember-1.0",
];
export const botPinChoices = `OpenAI or ChatGPT Subscription GPT-5 pins, or ${magpiePins.map((id) => `magpie/${id}`).join(", ")}`;
const text = { type: "string", minLength: 1 };
const targetFields = {
  subagent_type: text, model: text, prompt: text,
  task_summary: { ...text, maxLength: 80 }, description: text,
};
const nodeFields = { ...targetFields, id: text, label: text, dependsOn: { type: "array", items: text } };
const graphFields = {
  key: text,
  name: text,
  nodes: {
    type: "array", minItems: 1,
    items: { type: "object", properties: nodeFields, required: ["id", "subagent_type", "model", "prompt"], additionalProperties: false },
  },
};
export const dispatchSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    task: { type: "object", properties: targetFields, required: ["subagent_type", "model", "prompt"], additionalProperties: false },
    workflow: { type: "object", properties: graphFields, required: ["key", "name", "nodes"], additionalProperties: false },
    plan: { type: "boolean", description: "Declare that this task is planning, not implementation." },
    after_task_id: { ...text, description: "Exact native task ID of this issuance's completed planning task." },
  },
};

/** @param {string} name @param {Record<string, unknown>} input */
export function blockedLaunch(name, input) {
  switch (name) {
    case "task":
    case "team_create":
    case "task_send":
      // A send to a finished child can revive it, even without redispatch=true.
      return true;
    case "workflow":
      return typeof input.action !== "string" || !passiveWorkflow.includes(input.action);
    case "workpool":
      return input.op !== "inspect" && input.op !== "cancel";
    default:
      return false;
  }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is string} */
function nonempty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/** @param {Record<string, unknown>} value @param {object} fields */
function hasOnly(value, fields) {
  return Object.keys(value).every((key) => Object.hasOwn(fields, key));
}

/** @param {Record<string, unknown>} value @param {ToolContext} ctx */
function pinnedTarget(value, ctx) {
  if (!nonempty(value.prompt) || typeof value.subagent_type !== "string" ||
      !/^[a-z0-9][a-z0-9_-]*$/.test(value.subagent_type) || protectedRoles.includes(value.subagent_type) ||
      typeof value.model !== "string") return false;
  const pinName = value.model;
  const slash = pinName.indexOf("/");
  if (slash <= 0) return false;
  const provider = pinName.slice(0, slash);
  const id = pinName.slice(slash + 1);
  let api = "openai-responses";
  let baseUrl;
  switch (provider) {
    case "magpie":
      if (!magpiePins.includes(id)) return false;
      baseUrl = "http://127.0.0.1:3425/v1";
      break;
    case "openai":
      if (!gpt5.test(id)) return false;
      baseUrl = "https://api.openai.com/v1";
      break;
    case "chatgpt-subscription":
      if (!gpt5.test(id)) return false;
      api = "openai-codex-responses";
      baseUrl = "https://chatgpt.com/backend-api";
      break;
    default:
      return false;
  }
  const model = ctx.modelRegistry.getAvailable().find((entry) =>
    entry.provider === provider && entry.id === id && entry.api === api && entry.baseUrl === baseUrl);
  if (!model) return false;
  const upstream = ctx.modelRegistry.getUpstreamModelId(model);
  // The native explicit-model path skips configured routing/fallback chains. Require an available
  // exact provider/model and reject the slash-ID aliases that the native resolver can prefer.
  return (upstream === undefined || upstream === id) && ctx.modelRegistry.getAll().every((entry) =>
    entry.id.toLowerCase() !== pinName && (entry.provider.toLowerCase() !== provider || entry.provider === provider));
}

/** @param {Record<string, unknown>} input @param {ToolContext} ctx @returns {DispatchRequest | string} */
export function dispatchRequest(input, ctx) {
  const { task, workflow, plan, after_task_id: afterTaskId } = input;
  if (!hasOnly(input, dispatchSchema.properties) || (task === undefined) === (workflow === undefined) ||
      (plan !== undefined && typeof plan !== "boolean") ||
      (afterTaskId !== undefined && !nonempty(afterTaskId)) ||
      (plan === true && (task === undefined || afterTaskId !== undefined))) {
    return "Provide exactly one task or workflow. Only a new task can be marked as planning.";
  }
  if (task !== undefined) {
    if (!record(task) || !hasOnly(task, targetFields) || !pinnedTarget(task, ctx)) {
      return "Expected one native custom role with an available, explicit non-Astra model pin.";
    }
    const { task_summary: summary, description, ...target } = task;
    const normalizedSummary = nonempty(summary) ? summary.trim().replace(/\s+/gu, " ") : undefined;
    return {
      name: "task",
      args: {
        ...target, run_in_background: true,
        ...(nonempty(description) ? { description } : {}),
        ...(normalizedSummary ? { task_summary: normalizedSummary } : {}),
      },
      plan: plan === true,
      afterTaskId,
    };
  }
  if (!record(workflow) || !hasOnly(workflow, graphFields) || !nonempty(workflow.key) || !nonempty(workflow.name) ||
      !Array.isArray(workflow.nodes) || !workflow.nodes.length ||
      !workflow.nodes.every((node) => record(node) && hasOnly(node, nodeFields) && nonempty(node.id) && pinnedTarget(node, ctx))) {
    return "Every workflow node must use a native custom role with an available, explicit non-Astra model pin.";
  }
  return { name: "workflow", args: { action: "start", definition: workflow }, plan: false, afterTaskId };
}

/** @param {NativeOutcome} outcome */
export function nativeDetails(outcome) {
  return outcome.isError === false ? outcome.result?.details : undefined;
}

/** @param {string} reason @param {unknown[]} [content] */
export function failure(reason, content = []) {
  return { isError: true, content: [{ type: "text", text: reason }, ...content] };
}
