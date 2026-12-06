import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managePrompts } from "./store.js";
import { managePromptUi } from "./ui.js";

function selectOptions(...selections) {
  return async (_title, options) => {
    const match = selections.shift();
    if (!match) return undefined;
    const choice = options.find((option) => match.test(option));
    expect(choice).toBeDefined();
    return choice;
  };
}

for (const confirmed of [false, true]) {
  test(confirmed ? "deletes the prompt when confirmed" : "keeps the prompt when deletion is declined", async () => {
    const agentDir = await mkdtemp(join(tmpdir(), "prompts-ui-"));
    try {
      await managePrompts(agentDir, { action: "add", name: "Review", text: "Review the changes." });
      await managePromptUi({
        agentDir,
        ui: {
          select: selectOptions(/^Review ·/, /^Delete prompt$/),
          async confirm() { return confirmed; },
        },
      });
      const { prompts } = await managePrompts(agentDir, { action: "list" });
      expect(prompts.map(({ name }) => name)).toEqual(confirmed ? [] : ["Review"]);
    } finally {
      await rm(agentDir, { recursive: true, force: true });
    }
  });
}

test("viewing accepts multiline text without saving anything typed in the native editor", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "prompts-ui-"));
  const text = "First line\nSecond line";
  let shown;
  try {
    await managePrompts(agentDir, { action: "add", name: "Review", text });
    await managePromptUi({
      agentDir,
      ui: {
        select: selectOptions(/^Review ·/, /^View text$/),
        async editor(_title, prefill) {
          shown = prefill;
          return "This must not become prompt text.";
        },
      },
    });
    expect(shown).toBe(text);
    const { prompt } = await managePrompts(agentDir, { action: "get", name: "Review" });
    expect(prompt.text).toBe(text);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});
