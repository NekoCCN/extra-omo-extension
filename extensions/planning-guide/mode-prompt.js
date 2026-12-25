import { realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, join, normalize } from "node:path";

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

/** @param {string} content @param {boolean} keepRoleGuidance */
function removeOwnedSections(content, keepRoleGuidance) {
  const rolePrefix = "- Choose a role or category by its own description. Use its configured routing and reasoning by default. ";
  let planning = false;
  let subagents = false;
  let omit = false;
  let fence = "";
  return content.split(/(?<=\n)/).map((line) => {
    const trimmed = line.trimEnd();
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(trimmed);
    const marker = delimiter?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && !delimiter?.[2]?.trim()) fence = "";
      return omit ? "" : line;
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
    if (!keepRoleGuidance && subagents && /^- (?:`technical-lead` uses the parent session|Prefer `technical-writing` whenever)\b/.test(trimmed)) {
      return "";
    }
    if (!keepRoleGuidance && subagents && line.startsWith(rolePrefix)) {
      return "- " + line.slice(rolePrefix.length);
    }
    return omit ? "" : line;
  }).join("").trimEnd();
}

/** @param {PromptStart} event @param {string | undefined} agentDir @param {boolean} keepRoleGuidance */
export function filterGlobalGuidance(event, agentDir, keepRoleGuidance) {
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
  return systemPrompt.slice(0, index) + start + removeOwnedSections(content, keepRoleGuidance) + systemPrompt.slice(end);
}

export const botGuidance = [
  "## OMO Bot session",
  "Be the user's conversational continuity: answer ordinary chat yourself and keep your persona, their preferences and decisions, and the current goal, milestone, or blocker in view. Save only durable facts and decisions using the existing memory rules. Leave transient logs, detailed progress, and work notes in native task records or worker artifacts, not long-term memory.",
  "Delegate research, planning, execution, and verification. Use the native `task` tool once in background mode for a bounded lane or use one `run_workflow` start for an approved DAG. Keep delegation one level deep. Brief workers with the goal, scope, approvals, checks, and stop condition. Ask for a short result with the outcome, blocker if any, and artifact links; do not ask workers to send progress updates.",
  "If the work spans multiple lanes, touches unfamiliar code, or has an open design choice, delegate a plan first. Ask for a plan under `.omo/plans/` and a short approval summary. Present it and wait for the user before launching the work. Do not track work with parent todos or poll; when the user asks for status, take one `task_output` or `run_workflow` snapshot.",
  "On a background delivery, briefly relay a finished task or whole DAG, a plan awaiting approval, or a blocker that needs the user. Do not relay routine status chatter. Do not use tools, retry, or start work on that turn. On a user turn, use `read` only for a specific handoff or artifact; leave investigation and workspace work to workers.",
  "Use the existing native role bindings and standing approval rules. Omit `model` unless an explicit override or role-specific rule requires it. The roles astra-reviewer and story-creator may be auto-dispatched only for light, bounded work with a stop condition; heavier work requires approval. Report native launch errors without automatic retries.",
].join("\n");

// The product appends one surface-specific paragraph. Only strip an exact
// known suffix; an unrelated project section with the same heading is data.
const reloadInfo = " Saved edits to omo config (omo.json / omo.jsonc: categories, agents, model profiles) hot-reload by themselves once this session is idle with no subagent or DAG run in flight. Tasks started with the `task` tool after that reload use the new settings; a task already running keeps the model it started with.";
const configTails = [
  ["This session runs in the senpi terminal UI.", reloadInfo + " To apply a change sooner, the user can run /reload."],
  ["This session runs in the OmO app, which has no slash commands and no terminal keyboard shortcuts, so never tell the user to type a command or press a key from the senpi terminal UI.", reloadInfo + " The user needs no other step; the app's \"Reload runtime settings\" control only re-reads the values it displays. To use a changed per-task model, start a new task (or a new thread) after the reload instead of resuming one that already ran."],
  ["This session is driven by an RPC client, which has no slash commands and no terminal keyboard shortcuts, so never tell the user to type a command or press a key from the senpi terminal UI.", reloadInfo + " A client that needs the change at once opens a new session."],
  ["This is a one-shot run, which has no slash commands and no terminal keyboard shortcuts, so never tell the user to type a command or press a key from the senpi terminal UI.", " It reads omo config once when it starts, so a config change applies to the next run."],
];

// Match complete stock paragraphs only in the native preamble. Never scan
// the project, skills or user-provided suffix for presentation instructions.
const nativeStart = "This is OmO, a coding agent session in the user's workspace. You carry the user's goal to a finished, verified result: they hand you a problem and come back to find it solved.\n\n## Intent Gate\n";
const opener = "Tell the user what you understood in one or two sentences, then start working:\n\nI read this as [what you take the user to want], so that [what it is for].\n\nSay it once per request: at once when the request stands on its own, and after that first look when its meaning depends on what it points at. Name any assumption your reading rests on.\n\n";
const progressCadence = "About every five tool calls while work is ongoing, report what has changed: an item closed, a finding changed the picture, you decided something for the user, an obstacle changed the route. Say what it means for what they asked, with the concrete detail such as the file or the cause. While nothing has changed, send nothing. An update does not end the turn: while work remains that you can do now, the next tool call goes in the same response.\n\n";

/** @param {string} base */
function leanPresentation(base) {
  if (!base.startsWith(nativeStart)) return base;
  const end = base.indexOf("\n## Limits\n");
  if (end < 0) return base;
  return base.slice(0, end).replace(opener, "").replace(progressCadence, "") + base.slice(end);
}

// Native 5.1.164 emits different stock sections depending on available tools.
// Unknown variants survive verbatim. Never match by a heading alone.
const stockSections = new Map([
  ["1062d40495d79ec3db010e6b", "intentTemplate"],
  ["bdbb6b277aa0295502c9b0f2", "intent"],
  ["9b17cb7cb6cbf16af5573075", "planning"],
  ["e6268a119ddfa718a99b4b54", "investigation"],
  ["b98cee03bfb2e9fbf63502c2", "persistence"],
  ["882cfc42ed9fc9fecb6e621e", "persistence"],
  ["c8863d99cc2123924a8de5a6", "reporting"],
  ["cbede40c1cd19a83991f9951", "terminal"],
  ["399226eefcfddeace511b942", "evalSearch"],
  ["0159967e2a37bc7dd95d712f", "evalThreads"],
]);
const profiles = {
  standard: { identity: "You are a coding assistant in the user's workspace.", compact: false },
  bot: { identity: "You coordinate delegated work in the user's workspace.", compact: true },
  senpi: { identity: "You are a coding assistant. Work directly with the available file and shell tools.", compact: true },
  chat: { identity: "You are a read-only assistant. Answer questions using conversation, reads and search. Do not execute commands or change files.", compact: true },
};

function stockSection(text) {
  return stockSections.get(createHash("sha256").update(text.trimEnd()).digest("hex").slice(0, 24));
}

// Keep personal and project skills, including ones with a bundled name.
function compactCatalog(text, compact, request) {
  const frame = /(?:^|\n)<skill_roots>\n([\s\S]*?)\n<\/skill_roots>\n[^\n]*\n\n<available_skills>\n([\s\S]*?)\n<\/available_skills>(?=\n\n<workstation>)/g;
  const matches = [...text.matchAll(frame)];
  if (matches.length !== 1 || text.indexOf("<skill_roots>") !== text.lastIndexOf("<skill_roots>")) return text;
  const [whole, roots, skills] = matches[0];
  const bundled = new Set();
  for (const line of roots.split("\n")) {
    const root = /^  <(r\d+)>([^<>]+)<\/\1>$/.exec(line);
    if (!root) return text;
    if (/(?:\/node_modules\/(?:omo-ai\/plugin\/skills|@code-yeongyu\/senpi-codemode\/src\/skill)|\/dist\/core\/extensions\/builtin\/imagegen|\/senpi-computer-skill-[a-f\d]+)$/.test(root[2].replaceAll("\\", "/"))) bundled.add(root[1]);
  }
  const query = request.toLowerCase();
  function hint(name, description) {
    if (description.length < 84 || query.includes(name.toLowerCase()) ||
        /\b(?:must|never|required|forbidden|only|permission|approval|do not|always)\b|禁止|必须|授权|不得|务必|仅限/iu.test(description)) return description;
    const lead = description.slice(0, 64).split(/(?<=[。！？.!?])\s+/u)[0].trimEnd();
    return lead.replace(/\s+\S*$/u, word => lead.length === 64 ? "" : word).replace(/&\w*$/, "") + "…";
  }
  const kept = skills.startsWith("- ") ? skills.split("\n").flatMap(line => {
    const match = /^- ([\w.-]+) \[(r\d+)(?:\/[^\]]+)?\]: (.+)$/u.exec(line);
    if (!match) return [line];
    const [, name, root, description] = match;
    if (compact && bundled.has(root)) return [];
    return [line.slice(0, -description.length) + hint(name, description)];
  }).join("\n") : skills.replace(/^  <skill>\n(?:(?!^  <\/skill>)[\s\S])*?^  <\/skill>\n?/gm, block => {
    const location = /^    <location>(r\d+)\//m.exec(block);
    if (compact && location && bundled.has(location[1])) return "";
    const name = /^    <name>([\w.-]+)<\/name>$/m.exec(block)?.[1];
    return !name ? block : block.replace(/<description>([^<>\n]+)<\/description>/, (_, detail) =>
      `<description>${hint(name, detail)}</description>`);
  });
  return text.replace(whole, () => kept.trim() ? whole.replace(skills, () => kept.trimEnd()) : "\n");
}

function composeNative(base, profile) {
  if (!base.startsWith(nativeStart)) return base;
  const end = base.indexOf("\n## Limits\n");
  if (end < 0) return base;
  const sections = leanPresentation(base).split(/(?=^## |^<!-- senpi-memory:)/m);
  let preamble = true;
  let toolsSeen = false;
  const result = sections.map((text, index) => {
    if (index === 0) return profile.identity + "\n\n";
    if (text.startsWith("## Limits\n")) preamble = false;
    if (profile.compact && !toolsSeen && text.startsWith("## Tool Guidelines\n")) {
      toolsSeen = true;
      return text.replace(/^(?:- [^\n]+\n)+/m, list => list.split("\n").filter(line => {
        const kind = stockSection(line);
        return kind !== "evalSearch" && kind !== "evalThreads";
      }).join("\n"));
    }
    const key = stockSection(text);
    if (profile.compact && key === "terminal") return "";
    if (!preamble || !key) return text;
    if (key === "intent") return "Respect the user's scope. For review, investigation or explanation only, do not edit.\n\n";
    if (key === "persistence") return "Respect permission denials. Never retry a refused action through another tool, path or host.\n\n";
    return "";
  }).join("");
  return result;
}

function withoutConfigHint(base) {
  for (const [surface, hint] of configTails) {
    const tail = `\n\n## Applying omo config changes\n\n${surface}${hint}`;
    if (base.endsWith(tail)) return base.slice(0, -tail.length) + "\n\n" + surface;
  }
  return base;
}

// Native's extension API accepts a complete replacement, not partial patches.
// Derive each part from this turn only; never save projected text to the journal.
export function promptSections(event, agentDir, mode, guidance) {
  const policy = mode === "omo" ? guidance : mode === "bot" ? botGuidance : "";
  let base = event.systemPrompt;
  for (const owned of [guidance, botGuidance]) {
    if (base.endsWith(`\n\n${owned}`)) {
      base = base.slice(0, -owned.length - 2);
      break;
    }
  }
  const request = event.prompt ?? "";
  const routing = mode === "standard" && /subagent|dispatch|delegat|子代理|派工|派分|角色路由/iu.test(request);
  if (mode !== "omo") base = filterGlobalGuidance({ ...event, systemPrompt: base }, agentDir, mode === "bot" || routing);
  const stock = event.systemPromptOptions?.customPrompt === undefined;
  const native = stock && base.startsWith(nativeStart);
  if (mode === "omo" && native &&
      stockSection(base.split(/(?=^## )/m)[1] ?? "") === "intentTemplate") base = leanPresentation(base);
  const profile = profiles[mode];
  if (profile && native) base = composeNative(base, profile);
  const configRequest = /omo\.jsonc?|omo[- ]config|omo\s*配置|热加载|hot[- ]reload/iu.test(request);
  if (mode !== "omo" && stock && !configRequest) base = withoutConfigHint(base);
  if (native && profile) base = compactCatalog(base, profile.compact, request);
  return { base, mode: policy };
}

export function modePrompt(event, agentDir, mode, guidance) {
  const parts = promptSections(event, agentDir, mode, guidance);
  return [parts.base, parts.mode].filter(Boolean).join("\n\n");
}
