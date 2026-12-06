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
// Offered to the model as the pins it may name; the host validates the actual model.
const magpiePins = [
  "nekoccapi/gpt-6.2-sol",
  "nekoccapi/gpt-6.1-terra",
  "nekoccapi/muse-spark-1.3",
  "nekoccapi/muse-spark-1.3-contributor",
  "nekoccapi/muse-ember-1.0",
];
export const botPinChoices = `OpenAI or ChatGPT Subscription GPT-5 pins, or ${magpiePins.map((id) => `magpie/${id}`).join(", ")}`;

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
      description: "The native workflow definition: key, name, and nodes with id, subagent_type, model, prompt.",
    },
  },
};
