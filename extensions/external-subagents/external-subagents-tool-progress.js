import { toolResultPreview } from "./external-subagents-transcript.js";

const projectedToolId = /^tool-[a-f\d]{24}-[1-9]\d{0,2}$/u;
const toolNamePattern = /^[A-Za-z][A-Za-z\d._-]{0,63}$/u;
const toolSecret = /(?:^|[._-])(?:(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|[pr]k_(?:live|test)_)[A-Za-z\d_-]{8,}|(?:bearer|token|secret|api[-_]?key)[-_][A-Za-z\d_-]{12,}|(?:AKIA|ASIA)[A-Z\d]{16}|AIza[A-Za-z\d_-]{20,}|eyJ[A-Za-z\d_-]+\.[A-Za-z\d_-]+\.[A-Za-z\d_-]+)/iu;
const toolKinds = new Set(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]);
const toolActions = new Map([["read", "Reading"], ["write", "Writing"], ["edit", "Editing"], ["search", "Searching"], ["run", "Running"], ["fetch", "Fetching"]]);
const stockKinds = new Map([["read", "read"], ["write", "edit"], ["edit", "edit"], ["bash", "execute"],
  ["grep", "search"], ["find", "search"], ["glob", "search"], ["ls", "read"], ["web_search", "search"]]);
const terminalToolStatus = new Set(["completed", "failed"]);
const toolStatuses = new Set(["pending", "in_progress", ...terminalToolStatus]);
const maxTurnToolEvents = 256;
const toolSummaryItem = String.raw`[1-9]\d? (?:text blocks?|image blocks?|audio blocks?|resource links?|embedded resources?|diffs?|terminals?)`;
const toolSummaryPattern = new RegExp(`^(?:First 64 items: )?${toolSummaryItem}(?:, ${toolSummaryItem}){0,6}$`, "u");

function normalizedToolLabel(label) {
  return label.toLowerCase().replace(/[ ._-]+/gu, " ");
}

// Check the wire's public projection again at the adapter boundary. No
// paths, raw IDs, argument/result objects or arbitrary titles can enter it.
function publicTool({ id, name, kind, title, status, summary }) {
  if (typeof id !== "string" || !projectedToolId.test(id) || !toolStatuses.has(status)) return;
  const safeName = typeof name === "string" && toolNamePattern.test(name) && !toolSecret.test(name) &&
    !name.split(/[._-]/u).some((part) => part.length >= 24 &&
      (/\d/u.test(part) || (/[A-Z].*[A-Z]/u.test(part) && /[a-z]/u.test(part))));
  const safeKind = toolKinds.has(kind) ? kind : undefined;
  const label = safeName ? name : "acp-tool";
  const safeTitle = typeof title === "string" && title.length <= 160 && /^[A-Za-z][A-Za-z\d ._-]*$/u.test(title) &&
    (normalizedToolLabel(title) === normalizedToolLabel(label) ||
     (safeKind !== undefined && normalizedToolLabel(title) === normalizedToolLabel(safeKind)) ||
     title === toolActions.get(label));
  return { id, name: label, ...(safeKind === undefined ? {} : { kind: safeKind }), status,
    ...(safeTitle ? { title } : {}),
    ...(typeof summary === "string" && summary.length <= 240 && toolSummaryPattern.test(summary) ? { summary } : {}),
  };
}

function stockToolName(name, kind) {
  // Only translate known operations with the matching ACP kind.
  // Kind alone is not evidence of a specific command.
  if (kind === "read" && (name === "read_file" || name === "view_file")) return "read";
  if (kind === "edit") {
    if (name === "write_file" || name === "write_to_file") return "write";
    if (name === "edit_file" || name === "replace_file_content") return "edit";
  }
  if (name === "run_command" && kind === "execute") return "bash";
  if (name === "search_web" && kind === "search") return "web_search";
  if (stockKinds.has(name) && stockKinds.get(name) !== kind) return "acp-tool";
  return name;
}

export function toolProgress(notify) {
  const tools = new Map();
  let count = 0;
  return (event) => {
    if (count >= maxTurnToolEvents) return;
    const { toolCallId: id, name, kind, title, summary, resultText } = event;
    const previous = tools.get(id);
    // A metadata-only update after an end would reopen the stock live tool row.
    if (terminalToolStatus.has(previous?.status)) return;
    const status = toolStatuses.has(event.status) ? event.status : previous?.status ?? "pending";
    const tool = publicTool({ id, name, kind, status, title, summary });
    if (!tool) return;
    if (previous && Object.keys(previous).length === Object.keys(tool).length &&
        Object.keys(tool).every((key) => tool[key] === previous[key])) return;
    tools.set(tool.id, tool);
    count++;
    const { id: toolCallId, name: externalToolName, ...details } = tool;
    const toolName = stockToolName(externalToolName, tool.kind);
    const envelope = { toolCallId, toolName, ...details, externalTool: true,
      ...(toolName === externalToolName ? {} : { externalToolName }) };
    if (!previous) notify({ type: "tool_execution_start", ...envelope, args: {} });
    // Only sanitized, bounded text from a terminal structured result may
    // replace the metadata summary. Never forward remote arguments.
    const preview = terminalToolStatus.has(status) ? toolResultPreview(resultText) : undefined;
    const result = () => ({
      content: (preview ?? tool.summary) === undefined ? [] : [{ type: "text", text: preview ?? tool.summary }],
      details: { source: "acp", originalToolName: externalToolName, status, ...(preview ? { resultPreview: true } : {}) },
    });
    if (terminalToolStatus.has(status)) {
      notify({ type: "tool_execution_end", ...envelope, result: result(), isError: status === "failed" });
    } else if (previous) {
      notify({ type: "tool_execution_update", ...envelope, args: {}, partialResult: result() });
    }
  };
}
