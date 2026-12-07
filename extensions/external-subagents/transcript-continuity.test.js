import { expect, test } from "bun:test";
import { openTranscript, toolResultPreview } from "./external-subagents-transcript.js";

test("wire chunks do not split a fenced Markdown block or lose a blank separator", async () => {
  const messages = [];
  const journal = {
    appendMessage: message => messages.push(message),
    persistHeaderNow: async () => {},
    getSessionId: () => "continuity",
  };
  const transcript = await openTranscript(async () => journal, "Show source", () => true);
  const turn = transcript.turn();
  const chunks = ["Intro\n", "\n", "```js\n", "const answer = 42;\n", "```\n", "Tail"];
  for (const chunk of chunks) turn.chunk(chunk);
  turn.finish(chunks.join(""));
  const blocks = messages.filter(message => message.role === "assistant").map(message => message.content[0].text);
  expect(blocks.join("")).toBe(chunks.join(""));
  expect(blocks.some(block => block.includes("```js\nconst answer = 42;\n```"))).toBe(true);
});

test("a bounded tool result marks the omission instead of silently ending mid-output", () => {
  const text = `first line\n${"data\n".repeat(2200)}last line`;
  const preview = toolResultPreview(text);
  expect(preview).toStartWith("first line\n");
  expect(preview).toEndWith("[tool result preview truncated]");
  expect(preview.length).toBeLessThanOrEqual(2048);
});
