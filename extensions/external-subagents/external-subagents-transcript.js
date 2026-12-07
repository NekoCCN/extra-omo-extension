import { stripVTControlCharacters } from "node:util";

const MAX_TEXT_ROW = 8 * 1024;
const MAX_TURN_TEXT = 64 * 1024;
const MAX_SESSION_TEXT = 1024 * 1024;
const MAX_TEXT_ROWS = 4096;
const MAX_CALLS = 1024;
const toolPreviewLimit = 2048;
const toolPreviewOmitted = "[tool result preview truncated]";
const hidden = "[redacted]";
const pemMarker = /-----(BEGIN|END) [A-Z ]*PRIVATE KEY-----/giu;
const pemBlock = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/giu;
const credential = /\b(authorization|bearer|api[_ -]?key|password|passwd|(?:access[_ -]?|refresh[_ -]?)?token|(?:client[_ -]?)?secret)(["']?[ \t]*[:=][ \t]*)(?:(?:Basic|Bearer)[ \t]+[\w./=+-]+|"[^"\r\n]*"?|'[^'\r\n]*'?|`[^`\r\n]*`?|[^\s"'`&;,]+)/giu;
const tokens = /\b(?:Bearer[ \t]+[\w.-]+|(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|[pr]k_(?:live|test)_)[\w-]{8,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{20,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/giu;
const quotedPath = /(["'`])((?:~?\/|[A-Za-z]:[\\/]|\\\\|(?:file|local):\/\/)[^\r\n]*?)\1/gu;
const inlinePath = /(?:\b(?:file|local):\/\/|(?<![A-Za-z])[A-Za-z]:[\\/]|\\\\|(?<=[\s"'`([{=,]|^)~?\/)[^\s"'`)\]}<>|,;]+/gu;
const urlAuth = /(?<=\bhttps?:\/\/)[^/\s"'`@]+@/giu;

function clean(text) {
  return stripVTControlCharacters(text).replace(/[\p{Cf}\p{Cs}]|[^\S\r\n\t ]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu, "");
}

function safeText(text) {
  return clean(text).replace(pemBlock, hidden).replace(credential, `$1$2${hidden}`)
    .replace(tokens, hidden).replace(urlAuth, `${hidden}@`).replace(quotedPath, `$1${hidden}$1`)
    .replace(inlinePath, hidden);
}

export function toolResultPreview(text) {
  if (typeof text !== "string") return;
  const display = safeText(boundedPrefix(text, MAX_TEXT_ROW)).trim();
  if (text.length <= MAX_TEXT_ROW && display.length <= toolPreviewLimit) return display || undefined;
  const limit = toolPreviewLimit - toolPreviewOmitted.length - 1;
  const prefix = (boundedPrefix(display, limit) || display.slice(0, limit)).trimEnd();
  return prefix ? `${prefix}\n${toolPreviewOmitted}` : toolPreviewOmitted;
}

function* markdownParts(source) {
  let opening;
  let block = "";
  for (const line of source.split(/(?<=\n)/u)) {
    const fence = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/u.exec(line);
    if (opening) {
      block += line;
      if (fence && fence[1][0] === opening[0] && fence[1].length >= opening.length && !fence[2].trim()) {
        yield { value: block, complete: true };
        opening = undefined;
        block = "";
      }
    } else if (fence && (fence[1][0] === "~" || !fence[2].includes("`"))) {
      opening = fence[1];
      block = line;
    } else {
      yield { value: line, complete: true };
    }
  }
  if (block) yield { value: block, complete: false };
}

// This owns the display projection, not the conversation, adapter, or task record.
export async function openTranscript(openJournal, prompt, isActive) {
  let journal;
  try {
    journal = await openJournal();
    if (!isActive()) {
      journal.dispose();
      return;
    }
    const visible = boundedPrefix(prompt, MAX_TURN_TEXT);
    const display = safeText(visible).slice(0, MAX_TEXT_ROW);
    if (display.trim()) journal.appendMessage({ role: "user", content: display, timestamp: Date.now() });
    // Wait for the native writer before publishing its id, including if the
    // original caller prompt was entirely filtered out.
    await journal.persistHeaderNow();
  } catch (error) {
    journal?.dispose();
    transcriptWarning(error);
    return;
  }
  if (!isActive()) {
    journal.dispose();
    return;
  }

  let textUnits = 0;
  let textRows = 0;
  let callsRecorded = 0;
  let writable = true;
  function append(message) {
    if (!writable) return false;
    try {
      journal.appendMessage({ ...message, timestamp: Date.now() });
      return true;
    } catch (error) {
      writable = false;
      transcriptWarning(error);
      return false;
    }
  }
  function appendTextRow(role, text) {
    if (!writable || textRows >= MAX_TEXT_ROWS || textUnits >= MAX_SESSION_TEXT) return false;
    const display = text.slice(0, Math.min(MAX_TEXT_ROW, MAX_SESSION_TEXT - textUnits));
    if (!display.trim()) return true;
    textUnits += display.length;
    textRows++;
    return append({ role, content: role === "user" ? display : [{ type: "text", text: display }] });
  }
  function text(role, source) {
    if (!source || !writable || textRows >= MAX_TEXT_ROWS || textUnits >= MAX_SESSION_TEXT) return;
    const display = safeText(source);
    if (role === "user") {
      appendTextRow(role, display);
      return;
    }
    // Redact the full flush before packing rows; a preview of one long
    // line must not consume the complete lines after it.
    let row = "";
    for (const { value } of markdownParts(display)) {
      const ending = value.endsWith("\n") ? "\n" : "";
      const preview = value.length <= MAX_TEXT_ROW ? value : value.slice(0, MAX_TEXT_ROW - ending.length) + ending;
      if (row.length + preview.length > MAX_TEXT_ROW) {
        if (!appendTextRow(role, row)) return;
        row = "";
      }
      row += preview;
    }
    appendTextRow(role, row);
  }
  return {
    sessionId: journal.getSessionId(),
    dispose: () => journal.dispose(),
    turn(userPrompt) {
      if (typeof userPrompt === "string") text("user", boundedPrefix(userPrompt, MAX_TURN_TEXT));
      const calls = new Map();
      function recordCall(id, name) {
        if (callsRecorded >= MAX_CALLS || !append({ role: "assistant", content: [{ type: "toolCall", id, name }] })) {
          calls.delete(id);
          return;
        }
        calls.set(id, name);
        callsRecorded++;
      }
      let streamed = "";
      let position = 0;
      let overflow = false;
      return {
        chunk(chunk) {
          if (!writable || overflow || textRows >= MAX_TEXT_ROWS || textUnits >= MAX_SESSION_TEXT) return;
          if (chunk.length > MAX_TURN_TEXT - streamed.length) {
            overflow = true;
            return;
          }
          streamed += chunk;
          if (!chunk.includes("\n")) return;
          // Do not persist tokens or paths piecemeal across wire chunks.
          const rest = streamed.slice(position);
          let end = rest.lastIndexOf("\n") + 1;
          const rawLines = rest.slice(0, end);
          const complete = clean(rawLines);
          let begin;
          for (const marker of complete.matchAll(pemMarker)) {
            if (marker[1].toUpperCase() === "BEGIN") begin ??= marker.index;
            else begin = undefined;
          }
          if (begin !== undefined) {
            // Controls can hide a marker in the raw text and shift offsets.
            end = complete !== rawLines || begin === 0 ? 0 : rest.lastIndexOf("\n", begin - 1) + 1;
          }
          let completeMarkdown = 0;
          for (const { value, complete } of markdownParts(rest.slice(0, end))) {
            if (!complete) break;
            completeMarkdown += value.length;
          }
          end = completeMarkdown;
          if (end > 0 && rest.slice(0, end).trim()) {
            text("assistant", rest.slice(0, end));
            position += end;
          }
        },
        finish(final) {
          for (const [id, name] of calls) if (name === null) recordCall(id, "acp-tool");
          if (overflow) return;
          // ACP v2 may assemble separate messages differently in its final
          // response. Never append a second copy of already-persisted text.
          if (!position || final.startsWith(streamed.slice(0, position))) {
            text("assistant", boundedPrefix(final.slice(position), MAX_TURN_TEXT));
          } else {
            text("assistant", streamed.slice(position));
          }
        },
        tool(event) {
          const { type, toolCallId: id, toolName, status, summary, result } = event;
          if (type === "tool_execution_start") {
            // Live progress can rename a placeholder in place, but journal
            // rows are append-only. Wait for identity or the call's end.
            if (toolName === "acp-tool") calls.set(id, null);
            else recordCall(id, toolName);
            return;
          }
          if (calls.get(id) === null && (toolName !== "acp-tool" || type === "tool_execution_end")) {
            recordCall(id, toolName);
          }
          if (type === "tool_execution_end" && calls.has(id)) {
            const name = calls.get(id);
            calls.delete(id);
            const isError = status === "failed";
            const label = isError ? "Failed" : "Completed";
            const content = result?.details?.resultPreview === true ? result.content
              : [{ type: "text", text: summary === undefined ? label : `${label} · ${summary}` }];
            append({ role: "toolResult", toolCallId: id, toolName: name, isError, content });
          }
        },
      };
    },
  };
}

function boundedPrefix(text, max) {
  if (text.length <= max) return text;
  // A long line without a trustworthy end could contain a split credential.
  return text.slice(0, text.lastIndexOf("\n", max - 1) + 1);
}

function transcriptWarning(error) {
  if (!(error instanceof Error)) throw error;
  // A filesystem error can contain an absolute path or journal contents.
  process.emitWarning("ACP child journal unavailable or incomplete; native task output remains available.", { code: "ACP_CHILD_JOURNAL" });
}
