import { pickList } from "../subagent-model/model-picker.js";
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
  const items = modes.map((mode) => ({
    value: mode,
    label: `${schedules[mode]}${mode === current ? " (current)" : ""}`,
  }));
  return pickList(ui, {
    title: "Injection schedule",
    details: [
      "Start / after compaction: first root prompt turn & first turn after compaction.",
      "Every prompt: every root user prompt turn (never workers or delivery).",
    ],
    items,
    ...(current ? { selected: current } : {}),
  });
}

async function addPrompt({ agentDir, ui }) {
  const name = await ui.input("New prompt name");
  if (name === undefined) return;
  const text = await ui.editor(`Prompt text · ${name}`, "");
  if (text === undefined) return;
  const mode = await chooseSchedule(ui);
  if (mode === undefined) return;
  const { prompt } = await managePrompts(agentDir, { action: "add", name, text, mode });
  return prompt.name;
}

async function managePrompt({ agentDir, ui }, selectedName) {
  let name = selectedName;
  for (;;) {
    const { prompt } = await managePrompts(agentDir, { action: "get", name });
    const { enabled, mode, text } = prompt;
    const items = [
      { value: "view", label: "View text" },
      { value: "edit", label: "Edit text" },
      { value: "rename", label: "Rename prompt" },
      { value: "toggle", label: enabled ? "Disable prompt" : "Enable prompt" },
      { value: "schedule", label: "Change schedule" },
      { value: "delete", label: "Delete prompt" },
    ];

    switch (await pickList(ui, {
      title: `Prompt · ${name}`,
      details: [
        `Status: ${enabled ? "Enabled" : "Disabled"}  ·  Schedule: ${schedules[mode]}`,
        "Applies to root prompt turns only; full text opens only in the editor.",
      ],
      items,
    })) {
      case "view":
        await ui.editor("View text · changes are not saved", text);
        break;
      case "edit": {
        const edited = await ui.editor(`Edit text · ${name}`, text);
        if (edited !== undefined && edited !== text) {
          await managePrompts(agentDir, { action: "update", name, text: edited });
        }
        break;
      }
      case "rename": {
        const nextName = await ui.input(`Rename · ${name}`, undefined, { initialValue: name });
        if (nextName !== undefined && nextName !== name) {
          const result = await managePrompts(agentDir, { action: "update", name, nextName });
          name = result.prompt.name;
        }
        break;
      }
      case "toggle":
        await managePrompts(agentDir, { action: "update", name, enabled: !enabled });
        break;
      case "schedule": {
        const nextMode = await chooseSchedule(ui, mode);
        if (nextMode !== undefined && nextMode !== mode) {
          await managePrompts(agentDir, { action: "update", name, mode: nextMode });
        }
        break;
      }
      case "delete":
        if (await ui.confirm(`Delete prompt "${name}"?`, "This cannot be undone.") === true) {
          await managePrompts(agentDir, { action: "remove", name, confirm: true });
          return undefined;
        }
        break;
      default:
        return name;
    }
  }
}

export async function managePromptUi(ctx) {
  let selectedName;
  for (;;) {
    const { prompts } = await managePrompts(ctx.agentDir, { action: "list" });
    const items = [
      { label: addLabel, value: { kind: "add" } },
      ...prompts.map((prompt) => ({ label: promptLabel(prompt), value: { kind: "prompt", name: prompt.name } })),
    ];
    const title = prompts.length ? "Prompts" : "Prompts · No user prompts yet";
    const details = [
      "Shared across sessions under the same agent home (prompts.json).",
      "New prompts start disabled; root session prompt turns only.",
    ];
    const selected = items.find((item) => item.value.kind === "prompt" && item.value.name === selectedName)?.value;
    const choice = await pickList(ctx.ui, { title, details, items, search: true, selected });
    if (choice === undefined) return;
    if (choice.kind === "add") {
      selectedName = (await addPrompt(ctx)) ?? selectedName;
    } else if (choice.kind === "prompt") {
      selectedName = await managePrompt(ctx, choice.name);
    }
  }
}
