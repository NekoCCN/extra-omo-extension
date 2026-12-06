import { CommandError, requireFields } from "../shared/command.js";

const nativeStates = new Set(["pending", "running", "paused", "completed", "error", "cancelled", "interrupted", "lost"]);

export async function readTaskStatus(pi, ctx, input) {
  requireFields(input, ["taskId"]);
  const { taskId } = input;
  const scope = "parent-session";
  const unavailable = "Native task status is not available in this session.";
  const parent = ctx.sessionManager?.getSessionId?.();
  const supported = Boolean(parent) && typeof pi.executeTool === "function";
  if (taskId === undefined) {
    return { scope, reason: supported ? "Provide a native taskId to look up its status; listing is not supported." : unavailable };
  }
  if (typeof taskId !== "string" || !/^st_[a-z0-9_-]{1,96}$/iu.test(taskId)) {
    throw new CommandError("invalid_arguments", "taskId must be a native st_ task ID.");
  }
  if (!supported) throw new CommandError("task_status_unavailable", unavailable);
  let reply;
  try {
    // Native task_output scopes the lookup to the executing parent session.
    // Its status payload can still contain the final response and diagnostics.
    reply = await pi.executeTool("task_output", { task_id: taskId, mode: "status" });
  } catch (error) {
    if (error?.code !== "unknown_tool" && error?.code !== "inactive_tool") throw error;
    throw new CommandError("task_status_unavailable", unavailable);
  }
  const details = reply?.details;
  const status = details?.kind === "status" ? details.snapshot : details;
  if (ctx.sessionManager.getSessionId() !== parent || details?.kind === "not_found" ||
      (details?.kind === "status" && status?.parent_session_id !== parent)) {
    throw new CommandError("task_not_found", "No native task with that ID in this parent session.");
  }
  if (reply?.isError || !["status", "no_progress"].includes(details?.kind) ||
      status?.task_id !== taskId || !nativeStates.has(status.status)) {
    throw new CommandError("task_status_unavailable", unavailable);
  }
  return { scope, taskId, status: status.status };
}
