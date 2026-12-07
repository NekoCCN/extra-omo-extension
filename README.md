# Extra OmO Extension

English | [简体中文](README.zh-CN.md)

Extensions for [OmO Native](https://omo.dev/). Make the sidebar easier to scan, switch subagent models from the terminal, or run an external ACP agent in an OmO Task or DAG.

## Install

```sh
omo install git:github.com/NekoCCN/extra-omo-extension
```

Restart OmO or run `/reload` in an idle session. This loads the seven extensions listed in [`package.json`](package.json). Use the ACP setup below if you want external agents.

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
| `agent-detail-style` | Open an **AGENTS** row and scroll its fixed-size popup. Fold long replies and tool groups separately. |
| `sidebar-density` | Shorter tool and TODO rows, up to eight **AGENTS**, and a **BACKGROUND** popup for shell jobs and monitors. |
| `subagent-model` | Edit native routes and manage opted-in ACP role bindings with `/subagent-model`. |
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

Add `/acp-health` when you need to check an adapter. It doesn't send a model prompt unless you pass `--verify`:

```sh
OMO_EXTERNAL_SUBAGENTS_MANIFEST=/absolute/path/manifest.json /absolute/new/overlay/bin/omo.js \
  --extension /absolute/path/to/extra-omo-extension/extensions/external-subagents/health-command.js
```

See the [ACP adapter guide](extensions/external-subagents/ACP-README.md) for backend examples, the [compatibility matrix](extensions/external-subagents/ACP-CAPABILITIES.md) for what each peer can do, and the [Native runner contract](extensions/external-subagents/NATIVE-CONTRACT.md) for integration details.

Presets are available for Qoder CLI, Qoder CLI CN, and CodeBuddy Code (the terminal agent, not the WorkBuddy desktop client). These ACP v1 backends use their own login and do not advertise a system-prompt channel. Omit `prompt` on direct external roles; an explicitly bound role can send its persona as a labeled user-priority prefix instead. See [§4e](extensions/external-subagents/ACP-README.md#4e-ready-presets-for-qoder-cli-and-workbuddy--codebuddy-code) for setup.

## TUI, RPC, and CLI

Use the slash menus in the TUI or use the same operations programmatically via
native RPC. From a checkout with dependencies installed, the plain CLI needs
no interactive TUI:

```sh
node bin/omo-ext.js mode
node bin/omo-ext.js auto-compact --data '{"action":"preview","percent":45}'
node bin/omo-ext.js subagent-model --data '{"kind":"external"}' --json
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
