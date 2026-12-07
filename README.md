# Extra OmO Extension

English | [简体中文](README.zh-CN.md)

Extensions for [OmO Native](https://omo.dev/). Make the sidebar easier to scan, switch subagent models from the terminal, or run an external ACP agent in an OmO Task or DAG.

## Install

```sh
omo install git:github.com/NekoCCN/extra-omo-extension
```

Restart OmO or run `/reload` in an idle session. This loads the eight extensions listed in [`package.json`](package.json). Use the ACP setup below if you want external agents.

To load just one extension, add its path to the package entry in `settings.json`:

```json
{
  "packages": [
    {
      "source": "git:github.com/NekoCCN/extra-omo-extension",
      "extensions": ["extensions/agent-detail-style/index.js"]
    }
  ]
}
```

Earlier TUI extensions were tested on OmO Native **5.1.81** with Senpi **2026.11.19-5**. `/prompts` was verified on OmO Native **5.1.99**. If you already installed an extension by hand, keep only one copy loaded.

## Extensions

| Extension | What you get |
| --- | --- |
| `acp-model` | Search advertised ACP models across backends (`模型列表`), expose the read-only `acp_models` discovery tool, set direct-role defaults, enable/disable backends, and run preflight or confirmed verification. |
| `agent-detail-style` | Open an **AGENTS** row and scroll its fixed-size popup. Fold long replies and tool groups separately. |
| `sidebar-density` | Shorter tool and TODO rows, up to eight **AGENTS**, and a **BACKGROUND** popup for shell jobs and monitors. |
| `subagent-model` | Edit native routes and manage per-role/category ACP bindings and opted-in direct external defaults with `/subagent-model`. |
| `auto-compact` | Check context usage with `/auto-compact` and choose when each model starts compacting. |
| `planning-guide` | Switch the current session between OmO, Standard, and Bot with `/mode`; adds planning guidance in OmO mode. |
| `prompts` | Manage reusable prompts and choose when enabled prompts are injected. |
| `herdr-status` | Use the installed `sakura-nocturne` theme inside Herdr without changing your global theme. |

## Manage prompts

Open `/prompts` to add or edit a reusable prompt. New entries are saved disabled. Enable one to use it on the first normal turn and the first normal turn after compaction, or on every normal turn. Disabling keeps the text and schedule; deleting requires confirmation.

`/prompts` is independent of `planning-guide`: you can load either on its own. `/mode` still controls the built-in planning guidance, not your saved prompts. See the [RPC examples](docs/interfaces.md#prompt-library).

## Run an ACP agent as a subagent

The [Agent Client Protocol](https://agentclientprotocol.com/) bridge runs an external agent under OmO's own Task manager. You can start it from a Task or a DAG node. OmO tracks the task, reports the result, and keeps the child conversation under the parent session.

ACP v1 can record real tool calls and their reported success or failure. An unfinished call stays without a result. ACP v2 currently records text that can be attributed to the turn. The journal leaves out private reasoning, raw tool arguments and output. Unmodified OmO Web **0.1.23** read the same Native records during testing.

Set up a trusted adapter and a manifest using the [bridge guide](extensions/external-subagents/README.md). From a local checkout, stage a separate copy of OmO Native **5.1.99**:

```sh
bun extensions/external-subagents/stage.js /absolute/path/to/omo-ai /absolute/new/overlay
OMO_EXTERNAL_SUBAGENTS_MANIFEST=/absolute/path/manifest.json /absolute/new/overlay/bin/omo.js
```

`stage.js` checks the package version and task bundle hash before copying. Use your stock `omo` binary to go back. The generic adapter starts with `permissionPolicy: "deny"`. Bring your own provider credentials and configuration.

Use `/acp-model` (included in `package.json`) to manage ACP backends declared in your manifest and run diagnostics.

Key boundaries for `/acp-model` and `/subagent-model`:

- **Manifest enablement vs. native role registration:** Enabling or disabling a backend in `/acp-model` updates `disabledBackends` in the ACP manifest and is separate from native OmO role registration (`omo.json`). A disabled backend remains registered in the manifest, so direct external roles and bound native roles/categories fail closed instead of falling back to native routing; `/subagent-model` blocks new bindings to disabled backends while preserving inspection and clearing of existing bindings.
- **Direct role defaults vs. per-role/category bindings vs. one-shot dispatch:** `/acp-model` sets the default model (`managedModels`) for direct external roles (`external-*`), whereas explicit per-role (`roleBindings`) and per-category (`categoryBindings`) ACP bindings are managed separately in `/subagent-model`. For a single Task or DAG node on an ACP-routed target (direct external role, bound native role, or bound native category), pass `model: "acp:<external-role>/<exact-model-id>"` (discover exact refs via `/acp-model` `模型列表`, `action: "models"`, or the read-only `acp_models` tool); it preserves slashes, drops saved Thinking for a different model, leaves defaults unchanged, never writes the manifest or registers in `/model`, and fails closed before prompt on disabled, unbound, unsupported, or unconfirmed selections. See [one-shot ACP model dispatch](docs/interfaces.md#one-shot-acp-model-dispatch-task-and-dag).
- **Advertised models & scope:** Discovery and selection show only the model IDs currently advertised by each adapter during preflight, not every vendor model. ACP model management does not add models to OmO's startup/native model registry or change the main session's default model.
- **Preflight vs. confirmed verification:** Listing, model discovery, and default health checks send no model prompt. Only explicit verification (`verify: true` with `confirm: true` in RPC/CLI, or confirming Verify in the TUI) sends one model prompt and may incur cost.
- **Restart required:** Saved manifest edits (`set`, `enable`, `disable`, and ACP bindings) apply only in a newly started staged OmO runtime (restart OmO).

See the [`/acp-model` reference](docs/interfaces.md#acp-model) for CLI/RPC examples and receipt details, the [ACP adapter guide](extensions/external-subagents/ACP-README.md) for backend examples, the [compatibility matrix](extensions/external-subagents/ACP-CAPABILITIES.md) for what each peer can do, and the [Native runner contract](extensions/external-subagents/NATIVE-CONTRACT.md) for integration details.

Presets are available for Qoder CLI, Qoder CLI CN, and CodeBuddy Code (the terminal agent, not the WorkBuddy desktop client). These ACP v1 backends use their own login and do not advertise a system-prompt channel. Omit `prompt` on direct external roles; an explicitly bound role can send its persona as a labeled user-priority prefix instead. See [§4e](extensions/external-subagents/ACP-README.md#4e-ready-presets-for-qoder-cli-and-workbuddy--codebuddy-code) for setup.

## TUI, RPC, and CLI

Use the slash menus in the TUI or use the same operations programmatically via
native RPC. From a checkout with dependencies installed, the plain CLI needs
no interactive TUI:

```sh
node bin/omo-ext.js mode
node bin/omo-ext.js auto-compact --data '{"action":"preview","percent":45}'
node bin/omo-ext.js subagent-model --data '{"kind":"external"}' --json
node bin/omo-ext.js acp-model --data '{"action":"list"}'
node bin/omo-ext.js acp-model --data '{"action":"models"}' --json
```

See the [interface reference](docs/interfaces.md) for all commands, machine
request/response examples, session ownership, and the external-model opt-ins.
Terminal rendering stays in the TUI; headless requests return status or data,
not simulated clicks, windows, or themes. CLI output is readable text by
default and stable JSON with `--json`.

## Development

```sh
bun install
bun run test
```

The tests use local fixtures and don't call a model. To include the Native staging and RPC tests, set `OMO_EXTERNAL_SUBAGENTS_TEST_SOURCE` to the absolute path of an installed `omo-ai` **5.1.99** package.
