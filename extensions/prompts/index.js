import { CommandError, machineCommand } from "../shared/command.js";
import { loadPrompts, managePrompts } from "./store.js";

/**
 * @typedef {{type?: string, message?: {role?: string}}} JournalEntry
 * @typedef {{
 *   agentDir?: string,
 *   hasUI?: boolean,
 *   mode?: string,
 *   sessionManager?: {
 *     getHeader?: () => {spawnedBy?: unknown} | undefined,
 *     getBranch?: () => readonly JournalEntry[] | Promise<readonly JournalEntry[]>,
 *   },
 *   ui?: {notify?: (text: string, level: "info" | "warning" | "error") => void},
 * }} PromptsContext
 * @typedef {{trigger?: string, preview?: boolean, systemPrompt: string}} PromptStartEvent
 * @typedef {{
 *   sessionKind?: string,
 *   sessionContext?: Readonly<Record<string, string>>,
 *   registerCommand: (name: string, spec: {description: string, handler: (args: string, ctx: PromptsContext) => unknown}) => void,
 *   on: (name: string, handler: (event: PromptStartEvent, ctx: PromptsContext) => unknown, options?: {previewSafe: boolean}) => void,
 * }} PromptsHost
 */

/**
 * Scan the active journal branch backward to determine whether the incoming
 * prompt turn is the first prompt of the conversation or the first after the
 * latest compaction. The host persists the new user message after `before_agent_start`.
 *
 * @param {readonly JournalEntry[]} branch
 */
function isStartOrCompactTurn(branch) {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type === "compaction") return true;
    if (entry?.type === "message" && entry.message?.role === "user") return false;
  }
  return true;
}

/** @param {unknown} agentDir @returns {agentDir is string} */
function hasUsableAgentDir(agentDir) {
  return typeof agentDir === "string" && agentDir.trim().length > 0;
}

/** @param {PromptsContext} ctx */
function isSpawnedSession(ctx) {
  return Boolean(ctx.sessionManager?.getHeader?.()?.spawnedBy);
}

/** @param {PromptStartEvent} event @param {PromptsContext} ctx */
async function injectPrompts(event, ctx) {
  if (event.trigger !== "prompt" || isSpawnedSession(ctx) || !hasUsableAgentDir(ctx.agentDir)) return;

  const manager = ctx.sessionManager;
  let records;
  try {
    records = await loadPrompts(ctx.agentDir);
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    if (!event.preview) ctx.ui?.notify?.(error.message, "warning");
    return;
  }

  const active = records.filter((prompt) => prompt.enabled);
  let startOrCompact = false;
  if (active.some((prompt) => prompt.mode === "start-and-compact")) {
    const branch = await manager?.getBranch?.();
    startOrCompact = Array.isArray(branch) && isStartOrCompactTurn(branch);
  }

  const additions = active.filter((prompt) => prompt.mode === "always" || startOrCompact);
  if (additions.length) {
    const systemPrompt = [event.systemPrompt, ...additions.map((prompt) => prompt.text)].filter(Boolean).join("\n\n");
    return { systemPrompt, systemPromptCache: "stable" };
  }
}

/** @param {string | undefined} args @param {PromptsContext} ctx */
async function handlePromptsCommand(args, ctx) {
  const rawArgs = typeof args === "string" ? args : "";
  const machine = machineCommand(rawArgs, ctx, "prompts", (input) => {
    if (isSpawnedSession(ctx)) throw new CommandError("unsupported", "Prompt management is available in the main session.");
    return managePrompts(ctx.agentDir, input);
  });
  if (machine !== undefined) return machine;
  if (isSpawnedSession(ctx)) return;
  if (rawArgs.trim()) {
    ctx.ui?.notify?.("Usage: /prompts or /prompts --json <object>", "warning");
    return;
  }
  if (!ctx.hasUI || ctx.mode !== "tui") {
    ctx.ui?.notify?.("Use /prompts --json for non-interactive access.", "warning");
    return;
  }
  const { managePromptUi } = await import("./ui.js");
  try {
    return await managePromptUi(ctx);
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    ctx.ui?.notify?.(error.message, "warning");
  }
}

/**
 * Register the `/prompts` command and prompt injection hook on root interactive/RPC sessions.
 *
 * @param {PromptsHost} pi
 */
export default function prompts(pi) {
  if (pi.sessionKind === "worker" || pi.sessionContext?.task_id) return;

  pi.registerCommand("prompts", {
    description: "Manage saved prompts and configure prompt injection",
    handler: handlePromptsCommand,
  });

  pi.on("before_agent_start", injectPrompts, { previewSafe: true });
}
