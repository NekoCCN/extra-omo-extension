import { managePrompts, promptModes } from "./store.js";

const addLabel = "Add prompt";
const schedules = {
  "start-and-compact": "Start / after compaction",
  always: "Every prompt",
};

function promptLabel({ name, mode, enabled }) {
  return `${name} · ${enabled ? "Enabled" : "Disabled"} · ${schedules[mode]}`;
}

async function chooseSchedule(ui, current) {
  const modes = current ? [current, ...promptModes.filter((mode) => mode !== current)] : promptModes;
  const choices = new Map(modes.map((mode) => [`${schedules[mode]}${mode === current ? " (current)" : ""}`, mode]));
  return choices.get(await ui.select("Injection schedule", [...choices.keys()]));
}

async function addPrompt({ agentDir, ui }) {
  const name = await ui.input("New prompt name");
  if (name === undefined) return;
  const text = await ui.editor(`Prompt text · ${name}`, "");
  if (text === undefined) return;
  const mode = await chooseSchedule(ui);
  if (mode === undefined) return;
  await managePrompts(agentDir, { action: "add", name, text, mode });
}

async function managePrompt({ agentDir, ui }, selectedName) {
  let name = selectedName;
  for (;;) {
    const { prompt } = await managePrompts(agentDir, { action: "get", name });
    const { enabled, mode, text } = prompt;
    const toggle = enabled ? "Disable prompt" : "Enable prompt";
    const choices = ["View text", "Edit text", "Rename prompt", toggle, "Change schedule", "Delete prompt"];

    switch (await ui.select(promptLabel(prompt), choices)) {
      case "View text":
        await ui.editor("View text · changes are not saved", text);
        break;
      case "Edit text": {
        const edited = await ui.editor(`Edit text · ${name}`, text);
        if (edited !== undefined && edited !== text) {
          await managePrompts(agentDir, { action: "update", name, text: edited });
        }
        break;
      }
      case "Rename prompt": {
        const nextName = await ui.input(`Rename · ${name}`, undefined, { initialValue: name });
        if (nextName !== undefined && nextName !== name) {
          const result = await managePrompts(agentDir, { action: "update", name, nextName });
          name = result.prompt.name;
        }
        break;
      }
      case toggle:
        await managePrompts(agentDir, { action: "update", name, enabled: !enabled });
        break;
      case "Change schedule": {
        const nextMode = await chooseSchedule(ui, mode);
        if (nextMode !== undefined && nextMode !== mode) {
          await managePrompts(agentDir, { action: "update", name, mode: nextMode });
        }
        break;
      }
      case "Delete prompt":
        if (await ui.confirm(`Delete prompt "${name}"?`, "This cannot be undone.") === true) {
          await managePrompts(agentDir, { action: "remove", name, confirm: true });
          return;
        }
        break;
      default:
        return;
    }
  }
}

export async function managePromptUi(ctx) {
  for (;;) {
    const { prompts } = await managePrompts(ctx.agentDir, { action: "list" });
    const entries = new Map(prompts.map((prompt) => [promptLabel(prompt), prompt.name]));
    const title = prompts.length ? "Prompts" : "Prompts · No user prompts yet";
    const choice = await ctx.ui.select(title, [addLabel, ...entries.keys()]);
    if (choice === undefined) return;
    if (choice === addLabel) {
      await addPrompt(ctx);
    } else if (entries.has(choice)) {
      await managePrompt(ctx, entries.get(choice));
    }
  }
}
