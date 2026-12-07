import { randomBytes } from "node:crypto";
import { toolResultPreview } from "../external-subagents-transcript.js";

const MAX_TOOL_EVENTS = 256;
const MAX_CONTENT_ITEMS = 64;
const PEER_TOOL_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u;
const TOKEN_PREFIX = /(?:^|[._-])(?:(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|[pr]k_(?:live|test)_)[A-Za-z0-9_-]{8,}|(?:bearer|token|secret|api[-_]?key)[-_][A-Za-z0-9_-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{20,})/iu;
const JWT_SHAPE = /(?:^|[._-])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/u;
const KINDS = new Set(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]);
const ACTION_LABELS = new Map([
  ["Reading", { name: "read", title: "Reading", kind: "read" }],
  ["Writing", { name: "write", title: "Writing", kind: "edit" }],
  ["Editing", { name: "edit", title: "Editing", kind: "edit" }],
  ["Searching", { name: "search", title: "Searching", kind: "search" }],
  ["Running", { name: "run", title: "Running", kind: "execute" }],
  ["Fetching", { name: "fetch", title: "Fetching", kind: "fetch" }],
]);
const TERMINAL_STATUSES = new Set(["completed", "failed"]);
const observedResultBackends = new Set(["agy", "qoder", "qodercn", "codebuddy"]);
const vendorFileTools = new Set(["qoder", "qodercn", "codebuddy"]);
const STATUSES = new Set(["pending", "in_progress", ...TERMINAL_STATUSES]);
const CONTENT_LABELS = new Map([
  ["text", ["text block", "text blocks"]],
  ["image", ["image block", "image blocks"]],
  ["audio", ["audio block", "audio blocks"]],
  ["resource_link", ["resource link", "resource links"]],
  ["resource", ["embedded resource", "embedded resources"]],
  ["diff", ["diff", "diffs"]],
  ["terminal", ["terminal", "terminals"]],
]);

function summarize(content) {
  if (!Array.isArray(content)) return undefined;
  const counts = new Map();
  for (const item of content.slice(0, MAX_CONTENT_ITEMS)) {
    let type;
    if (item?.type === "content") {
      type = item.content?.type;
      if (type === "diff" || type === "terminal") continue;
    } else if (item?.type === "diff" && typeof item.path === "string") {
      type = "diff";
    } else if (item?.type === "terminal" && typeof item.terminalId === "string") {
      type = "terminal";
    }
    if (CONTENT_LABELS.has(type)) counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  if (!counts.size) return undefined;
  const labels = [];
  for (const [type, [one, many]] of CONTENT_LABELS) {
    const count = counts.get(type);
    if (count) labels.push(`${count} ${count === 1 ? one : many}`);
  }
  const prefix = content.length > MAX_CONTENT_ITEMS ? `First ${MAX_CONTENT_ITEMS} items: ` : "";
  return prefix + labels.join(", ");
}

function normalizedLabel(value) {
  return value?.toLowerCase().replace(/[ ._-]+/gu, " ");
}

function safeName(name) {
  if (typeof name !== "string" || !TOOL_NAME.test(name) || TOKEN_PREFIX.test(name) || JWT_SHAPE.test(name)) return undefined;
  // Also omit long undelimited token-like segments without a known prefix.
  if (name.split(/[._-]/u).some((part) => part.length >= 24 &&
      (/\d/u.test(part) || (/[A-Z].*[A-Z]/u.test(part) && /[a-z]/u.test(part))))) return undefined;
  return name;
}

function safeTitle(title, name, kind) {
  // ACP titles may contain paths or arguments. Keep only a display spelling
  // of an already accepted name or kind, not an arbitrary peer title.
  if (typeof title !== "string" || title.length > 160 || !/^[A-Za-z][A-Za-z0-9 ._-]*$/u.test(title)) return undefined;
  const label = normalizedLabel(title);
  if (label === normalizedLabel(name) || label === normalizedLabel(kind)) return title;
}

function agreesWithKind(action, kind) {
  return kind === undefined || kind === "other" || kind === action.kind;
}

function titleAction({ title, rawInput }, kind, backend) {
  const hasText = (key) => typeof rawInput?.[key] === "string";
  if (vendorFileTools.has(backend)) {
    const path = hasText("file_path");
    const begins = (prefix) => typeof title === "string" && new RegExp(`^${prefix}(?=$|[ \\t:(])`, "u").test(title);
    if (kind === "edit" && path && hasText("content") && begins("Write")) return ACTION_LABELS.get("Writing");
    if (kind === "edit" && path && hasText("old_string") && hasText("new_string") && begins("Edit")) return ACTION_LABELS.get("Editing");
    if (kind === "search" && hasText("path") && hasText("pattern") &&
        (begins("[Gg]rep") || (backend !== "codebuddy" && begins("Search")))) {
      return { name: "grep", title: "grep", kind };
    }
    if (kind === "execute" && hasText("command")) return { name: "bash", title: "bash", kind };
  }
  if (typeof title !== "string") return;
  // Qoder and CodeBuddy omit the name on file reads and send `Read …` plus
  // kind=read. CodeBuddy also uses that prefix on kind=other setup events.
  if (kind === "read" && /^Read(?=$|[ \t:(])/u.test(title)) return ACTION_LABELS.get("Reading");
  const prefix = /^[A-Za-z]{1,9}(?=$|[ \t:])/u.exec(title)?.[0];
  const action = ACTION_LABELS.get(prefix);
  if (action && agreesWithKind(action, kind)) return action;
}

export function createToolProjection(backend) {
  const tools = new Map();
  const turnId = randomBytes(12).toString("hex");
  let emitted = 0;
  return (update) => {
    if (emitted >= MAX_TOOL_EVENTS || (update?.sessionUpdate !== "tool_call" && update?.sessionUpdate !== "tool_call_update")) return;
    const peerId = update.toolCallId;
    if (typeof peerId !== "string" || !PEER_TOOL_ID.test(peerId)) return;
    const record = tools.get(peerId);
    const previous = record?.event;
    let action = record?.action;
    const next = previous ? { ...previous } : { toolCallId: `tool-${turnId}-${tools.size + 1}` };
    if (TERMINAL_STATUSES.has(previous?.status)) {
      // A peer may send content separately after a terminal status. Only
      // fill a missing summary, never from an update claiming another state.
      if (update.sessionUpdate !== "tool_call_update" || previous.summary !== undefined ||
          (update.status != null && update.status !== previous.status)) return;
    } else {
      const name = safeName(update.name);
      if (KINDS.has(update.kind)) next.kind = update.kind;
      if (STATUSES.has(update.status)) next.status = update.status;
      if (action && (name !== undefined || !agreesWithKind(action, next.kind))) {
        action = undefined;
        delete next.name;
        delete next.title;
      }
      if (name !== undefined) next.name = name;
      if (next.name === undefined && update.name == null) action = titleAction(update, next.kind, backend);
      if (action) {
        // Only the fixed action label is public; the title suffix may be
        // a path, command, or other private peer data.
        next.name = action.name;
        next.title = action.title;
      } else {
        const title = safeTitle(update.title, next.name, next.kind);
        if (title !== undefined) next.title = title;
      }
    }
    const summary = summarize(update.content);
    if (summary !== undefined) next.summary = summary;
    if (!TERMINAL_STATUSES.has(previous?.status) && TERMINAL_STATUSES.has(next.status) && observedResultBackends.has(backend)) {
      const blocks = Array.isArray(update.content) ? update.content.slice(0, MAX_CONTENT_ITEMS) : [];
      const text = blocks.filter(block => block?.type === "content" && block.content?.type === "text")
        .map(block => block.content.text);
      if (text.length && text.every(part => typeof part === "string" && part.length <= 8192)) {
        const preview = toolResultPreview(text.join("\n\n"));
        if (preview) next.resultText = preview;
      }
    }
    const keys = Object.keys(next);
    if (previous && keys.length === Object.keys(previous).length && keys.every((key) => next[key] === previous[key])) return;
    tools.set(peerId, { event: next, action });
    emitted++;
    return { type: "tool", ...next };
  };
}
