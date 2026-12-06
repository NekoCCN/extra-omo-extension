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
  "Answer ordinary chat directly in the parent. For authorized external work, call the native `task` tool once with `run_in_background: true` for a single bounded lane. For an approved DAG, call `run_workflow` once with `action: \"start\"` and `definition` containing the approved nodes and dependencies. This calls the native workflow engine. Task and workflow completions arrive on their own; relay the result at that point. While work is running, do not wait, poll, or inspect progress unless the user asks — then take one `task_output` status or `run_workflow` snapshot. Never start another launch from a completion delivery.",
  "Delegate workspace edits and shell execution; the parent keeps only read-only inspection. Write every task or node prompt as a complete brief: goal, deliverables, allowed scope, constraints and approvals already granted, acceptance checks, and a stop condition. Keep all delegation one level deep: tasks and workflow nodes report to you, they do not delegate further.",
  "Plan first whenever the work needs more than one dispatched task or node, touches unfamiliar code, or leaves a design choice open — two dependent steps count. Delegate the planning itself with one native `task` run whose brief asks for a plan file under `.omo/plans/`, a short summary, and the proposed roles, dependencies, and checks. Relay the plan path and summary, then stop and wait for the user's approval. Upon approval, dispatch with `task` or `run_workflow` and include the approved plan path in the brief. Do not keep a parent todo open solely to track the approval or background work; the native completion notification is enough.",
  "Stay at the dispatch desk: do not call ctx_resume, ctx_search, ctx_execute, eval, or other context-restore, search, or execution tools in the parent, even by name. If a fact is missing, put it in the dispatched brief or inspect with read; never restore or execute in the parent.",
  `Give every task and every workflow node a native custom role with an available explicit pin: ${botPinChoices}. Any native custom role is allowed, but escalation, astra-reviewer, complex-image-reader, and story-creator may be used only for light, bounded work — one read-only check, one short review of a named artifact, or one narrow question with a stop condition; heavy work for those roles still needs the user's approval first. Retain all standing approvals. If a launch fails, report the native error the host returned; never retry automatically.`,
  "Track only when the user opts in: delegate one short, bounded check with a real run snapshot or artifact and a stop condition. Never poll periodically. Continue parent chat while the work is running.",
].join("\n");
