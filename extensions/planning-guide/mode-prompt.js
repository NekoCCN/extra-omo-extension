import { realpathSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import { botPinChoices } from "./dispatch.js";

/**
 * @typedef {{path: string, scope?: string, content: string}} ContextFile
 * @typedef {{
 *   trigger: "prompt" | "delivery" | "extension", prompt?: string, preview?: boolean, systemPrompt: string,
 *   systemPromptOptions?: {customPrompt?: string, contextFiles?: readonly ContextFile[]},
 * }} PromptStart
 */

const planningHeading = "## OMO planning and orchestration: mass-ulw first for DAG work";
const subagentHeading = "## OMO Native subagents";

/** @param {string} path */
function pathKey(path) {
  let key = normalize(path);
  try {
    key = realpathSync.native(key);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    // The native prompt may contain a normalized path to a file removed since loading.
  }
  return process.platform === "win32" ? key.toLowerCase() : key;
}

/** @param {string} content */
function removeOwnedSections(content) {
  let planning = false;
  let subagents = false;
  let omit = false;
  let fence = "";
  return content.split(/(?<=\n)/).filter((line) => {
    const trimmed = line.trimEnd();
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(trimmed);
    const marker = delimiter?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && !delimiter?.[2]?.trim()) fence = "";
      return !omit;
    }
    if (marker) fence = marker;
    const heading = /^ {0,3}(#{1,6})[ \t]+/.exec(trimmed)?.[1];
    if (heading) {
      const label = trimmed.trimStart();
      if (heading.length <= 2) {
        planning = label === planningHeading;
        subagents = label === subagentHeading;
      }
      omit = planning && (label === planningHeading || label === "### Stage exit criteria" || label === "### Execution routes");
    }
    if (subagents && /^- (?:`technical-lead` uses the parent session|Prefer `technical-writing` whenever)\b/.test(trimmed)) {
      return false;
    }
    return !omit;
  }).join("").trimEnd();
}

/** @param {PromptStart} event @param {string | undefined} agentDir */
export function filterGlobalGuidance(event, agentDir) {
  const { systemPrompt, systemPromptOptions: options } = event;
  if (!agentDir || options?.customPrompt !== undefined || !options?.contextFiles) return systemPrompt;
  const global = pathKey(join(agentDir, "AGENTS.md"));
  const matches = options.contextFiles.filter((file) =>
    file.scope === "user" && isAbsolute(file.path) && pathKey(file.path) === global);
  const [match] = matches;
  if (matches.length !== 1 || !match) return systemPrompt;
  const { path, content } = match;
  const start = `### ${path}\n\n`;
  const frame = start + content.trimEnd();
  const index = systemPrompt.indexOf(frame);
  if (index === -1 || index !== systemPrompt.lastIndexOf(frame)) return systemPrompt;
  if (index > 0 && systemPrompt[index - 1] !== "\n") return systemPrompt;
  const end = index + frame.length;
  if (end !== systemPrompt.length && systemPrompt[end] !== "\n") return systemPrompt;
  return systemPrompt.slice(0, index) + start + removeOwnedSections(content) + systemPrompt.slice(end);
}

export const botGuidance = [
  "## OMO Bot session",
  "Answer ordinary chat directly in the parent. For authorized external work, discover and call omo_dispatch once: one native background task or one nonblocking workflow start. Do not use raw launch tools or workflow wait, even detached. Native results arrive normally; use workflow snapshot or the native status UI to check progress.",
  "Delegate workspace edits and shell execution. Use read-only tools in the parent to inspect plans and artifacts.",
  "When planning is useful, set plan=true on a task. After its native completion, pass that exact ID as after_task_id to omo_dispatch with a task or workflow. Human input invalidates the old handoff. Replan if continuing that work on current requirements; a new, unrelated human request may dispatch directly.",
  `Only use locally available explicit pins with native custom roles: ${botPinChoices}. Do not automate Astra, escalation, or another approval-sensitive/unproven route; retain all standing approvals. If a dispatch is uncertain, inspect native status, do not retry automatically.`,
  "Track only when the user opts in: delegate one short, bounded check with a real run snapshot or artifact and a stop condition. Never poll periodically. Continue parent chat while the work is running.",
].join("\n");
