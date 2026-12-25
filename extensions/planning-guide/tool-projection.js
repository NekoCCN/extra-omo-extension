import { createHash } from "node:crypto";

// Only replace reviewed Native prose. Parameters (including descriptions),
// runtime tool registrations and the dynamic role catalogue remain untouched.
const digest = text => createHash("sha256").update(text).digest("hex").slice(0, 24);
const whole = new Map([
  ["apply_patch:7b281c3290d1adf1cb02c9d6", `Edit files via input, using relative paths only. Use one or more sections between *** Begin Patch and *** End Patch. Add File requires + on every content line; Delete File has no body; Update File allows optional *** Move to: newpath then one or more @@ hunks. Prefix lines with space (unchanged), - (remove), + (add). Give 3 context lines either side, no duplicated overlapping context. Use @@ class/function anchors (repeat if ambiguous); no line numbers. Example:
*** Begin Patch
*** Update File: src/app.py
@@ def greet():
-    print("hi")
+    print("hello")
*** Add File: note.txt
+Hello
*** Delete File: old.txt
*** End Patch`],
  ["todo:705da7462dc13f458946a8f2", `Track work in the user's language. Before working on a user checklist, phased or multi-item plan, MUST init with EVERY item as its own task. Never combine, omit, sample or track from memory. Also create on request or for a set of tasks. init replaces all: list:[{phase,items:[strings]}] or flat items. Unique short unnumbered phase names, unique stable 5–10 word tasks describing what. start/done/drop/rm by EXACT task string (never ID); done/drop/rm also take phase, bare rm clears all. view to recover names. append items with optional phase. Finish phases in order; done immediately advances to earliest open task. If blocked append work or drop. Reconcile new instructions before acting: keep compatible tasks, amend conflicts, add new tasks, replace only for explicit redirect. Pair updates with real work; never end with only a todo call.`],
  ["task_send:2c9d91516d1ede3bd20bfc49", `Send message to child id/name (other session needs all_scope=true) or team member mailbox. Text steers or queues in order; may resume a parked child with launch record, never killed/cancelled/lost or one-shot plan-reviewer. redispatch:true without message only for 'resumed, waiting for input': replays prompt in new session, abandons dead one. Team messages steer, default 32KB cap (split or use path); '*' broadcast lead-only. Lead-only structured message with team_run_id (defaults to single owned team): {type:'shutdown_request'}, then after wrap-up {type:'shutdown_response',approve:true,reason?}.`],
  ["request_user_input:ce9670aa1ab6edb361435484", `Ask 1–3 short questions directly (not eval or subagents) only when the answer materially affects work. Never for permission: ask directly in prose. Respect no-questions/no-choices instructions: skip tool, take safe default and explain. wait_for_answer=true pauses (30m idle, activity resets up to 2h); false continues and receives later user message. No answer: proceed with best judgment, don't repeat; if answer determines whether to act set required=true and do not act without it.`],
]);

const paragraphs = new Map([
  ["task:71ddad473d1b4d976a96cc88", "After inheritance use exactly one: category or a loaded subagent_type. Never use a category as subagent_type."],
  ["task:5d4a898433d5139052cc7ade", `English prompts; omit filler. load_skills prepends named skills. task always spawns; task_send continues. Set run_in_background once per batch (true returns id then notifies, false blocks; item flags must agree). name is a stable handle. Model overrides ONLY for custom subagent_type, never builtin or category; use configured routing. isolated clones checkout (default task.isolation.enabled); only then apply controls merge-back (false: artifacts only), merge selects patch or branch. Items inherit unless overridden.`],
  ["eval:5827ab78fe81369c126fb045", `After detach the cell keeps running and notifies once. Never resubmit. Same-language cells queue serially sharing state; other languages concurrent. Cap 15 background cells; excess cancelled at detach. action:list, peek/stop with cell_id. Own-time cap 300s excluding queue/host tools, hard wall from submission; raise timeout only for declared long runs. Unsettled killed JS resets all globals.`],
]);

function shorten(name, description) {
  const replacement = whole.get(`${name}:${digest(description)}`);
  if (replacement) return replacement;
  if (name !== "task" && name !== "eval") return description;
  return description.split("\n\n").map(part => {
    const key = `${name}:${digest(part)}`;
    if (key === "eval:108ea13d291cc7b87cb7aa1c") {
      // Keep signatures, fleet restrictions and isolation semantics. Help for
      // individual tools remains available from the live tool_schema registry.
      return part.split("\n").filter(line => !line.startsWith("    ") || /Isolation options|Images reach|explicitly close/.test(line)).join("\n");
    }
    return paragraphs.get(key) ?? part;
  }).join("\n\n");
}

// Native appends XML-escaped server instructions. Defer illustrative JSON
// only: policy, authentication, routing, URLs and unknown prose stay verbatim.
// On every provider call start from the unmodified context. A tool discovery
// in this turn restores examples on the next call, without journal patches.
function projectMcp(payload, request) {
  const messages = payload.messages;
  if (!Array.isArray(messages) || !["system", "developer"].includes(messages[0]?.role)) return;
  const text = messages[0].content;
  if (typeof text !== "string" || !text.includes("<mcp_instructions ")) return;
  const names = payload.tools.map(tool => tool?.function?.name ?? tool?.name);
  const content = text.replace(/<mcp_instructions server="([\w.-]+)">\n([^<>]*)\n<\/mcp_instructions>/g, (block, server, body) => {
    const prefix = server.toLowerCase().replaceAll("-", "_");
    if (request.toLowerCase().includes(server.toLowerCase()) || names.some(name =>
      typeof name === "string" && (name === prefix || name.startsWith(`mcp_${prefix}_`) || name.startsWith(`mcp__${prefix}__`)))) return block;
    const reduced = body.replace(/^(Examples?|示例)[:：] *(\{[^\n]{128,}\}) *$/gmi, (line, label, example) => {
      try { JSON.parse(example.replaceAll("&quot;", '"').replaceAll("&amp;", "&")); }
      catch { return line; }
      return `${label}: see ${server} tool schema when selected.`;
    });
    return block.replace(body, () => reduced);
  });
  if (text !== content) return [{ ...messages[0], content }, ...messages.slice(1)];
}

export function projectTools({ payload }, request = "") {
  if (!Array.isArray(payload?.tools)) return;
  let changed = false;
  const tools = payload.tools.map(tool => {
    if (tool?.type !== "function") return tool;
    const fn = tool.function ?? tool;
    if (typeof fn.description !== "string" || fn.description.length < 200) return tool;
    const description = shorten(fn.name, fn.description);
    if (description === fn.description) return tool;
    changed = true;
    const next = { ...fn, description };
    return tool.function ? { ...tool, function: next } : next;
  });
  const messages = projectMcp(payload, request);
  if (changed || messages) return { ...payload, tools, ...(messages && { messages }) };
}
