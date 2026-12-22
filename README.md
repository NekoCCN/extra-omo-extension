# Extra OmO Extension

English | [简体中文](README.zh-CN.md)

**Nine extensions for [OmO Native](https://omo.dev/):** a more readable terminal, reusable prompts, model routing, per-session memory controls, and optional ACP agents for Tasks and DAGs.

[Install](#install) · [Feature cards](#features) · [Web compatibility](#web) · [ACP setup](#acp) · [CLI & RPC](#interfaces) · [Tests](#tests)

**Current target: Native 5.1.164.** The standard install loads extensions without patching Native. ACP **dispatch** uses a separately staged copy of the exact `omo-ai` 5.1.164 npm package. The pinned 5.1.108 package remains supported.

## Install

```sh
omo install git:github.com/NekoCCN/extra-omo-extension
```

Restart OmO or run `/reload` in an idle session. This loads the extensions listed in [`package.json`](package.json). External dispatch and session memory control require the staged runtime below.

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

If you already installed an extension by hand, keep only one copy loaded.

<a id="features"></a>
## Feature cards

The diagrams illustrate the workflows; they are not screenshots.

### Task and background views

![The AGENTS and BACKGROUND sidebar rows beside a scrollable agent detail popup](docs/images/tasks.svg)

| Extension | Try it in Native |
| --- | --- |
| [`agent-detail-style`](extensions/agent-detail-style/index.js) | Open a native **AGENTS** link for a fixed-size, scrollable popup. Expand or collapse replies and tool groups separately. |
| [`sidebar-density`](extensions/sidebar-density/index.js) | Scan tighter tool and TODO rows, see up to eight agents, and open **BACKGROUND** for shell jobs and monitors. Use `/actions` to find available views from the keyboard. |

### Model routing and ACP

![A Task or DAG node can use its native model route or an explicit ACP binding](docs/images/routing.svg)

| Extension | Try it in Native |
| --- | --- |
| [`subagent-model`](extensions/subagent-model/index.js) | Use `/subagent-model` to create or edit native role and category routes, manage ACP bindings and Thinking, or inspect opted-in external defaults. |
| [`acpagent` → `/acp-model`](docs/interfaces.md#acp-model) | Browse searchable advertised models (`模型列表`), enable or disable backends, set direct-role defaults, or run preflight and confirmed verification. Use read-only `acp_models` for exact dispatch references. |

### Prompts and context

![Prompt scheduling after compaction and an example per-model compaction threshold](docs/images/context.svg)

| Extension | Try it in Native |
| --- | --- |
| [`prompts`](extensions/prompts/index.js) | Use [`/prompts`](#manage-prompts) to save reusable instructions and decide when they apply. |
| [`auto-compact`](extensions/auto-compact/index.js) | Use `/auto-compact` to inspect context usage and preview, save, or reset a model’s threshold without triggering compaction. |

### Session modes and Herdr

![Five live-switchable modes and a Herdr-only theme](docs/images/modes.svg)

| Extension | Try it in Native |
| --- | --- |
| [`planning-guide`](extensions/planning-guide/index.js) | Switch between **OmO**, **Standard**, **Bot**, **Senpi**, and **Chat** live with `/mode`. For process isolation, dedicated launches remain available via [`omo-session --session-mode <mode>`](docs/interfaces.md#restricted-session-modes). |
| [`herdr-status`](extensions/herdr-status/index.js) | Use the installed `sakura-nocturne` theme in a Herdr terminal pane without changing the global theme. No slash command or RPC is needed. |
| [`session-memory`](docs/interfaces.md#session-memory) | Pause long-term memory for one conversation with `/session-memory off`. Check `status` or resume with `on`. Requires the matching staged runtime. **Not incognito:** chat history is still saved. |

<a id="web"></a>
## OmO Web compatibility

OmO Web **0.1.42** has its own browser UI. It talks to loaded Extra commands through structured Native interfaces; it does not render the terminal sidebar, popups, or theme in the browser.

| Where in Web | What works there |
| --- | --- |
| **Composer → Options → Prompt library** · **Session management → Runtime settings** | Manage saved prompts and switch all five live modes from visual cards. |
| **Run details → Overview** | Inspect or edit Extra’s per-model threshold. Context sampling, the session auto-compaction toggle, and manual compaction are first-party Web/Native features. |
| **Run details → Subagents / Background** | Inspect child tasks, transcripts and background work in Web’s own views. The TUI’s sidebar density, collapsible popup and job previews do not carry over as widgets. |
| **Run details → Subagents / Capabilities / DAG** | Manage routes, ACP bindings and backends; dispatch ACP agents or build mixed Native/ACP DAGs when a compatible staged runtime **and** manifest are loaded. Management alone does not enable dispatch. |
| **Terminal only** | Herdr theming, dedicated restricted launches, CLI scripts, provider credentials, and ACP backend installation/login, manifest creation, and staging. Web can display a Herdr connection snapshot read-only. |

Web can reuse a verified Extra checkout or attempt to install its own reviewed revision (`ffc0bcc`) when Extra is missing; this does not guarantee the latest Extra changes or a matching ACP runtime. See [Web’s integration guide](https://github.com/NekoCCN/OmO-Web/blob/a2f9cd96816f65857535a088a020d423bab9932c/docs/extra-omo-extension.md) for availability, busy-session limits, and runtime selection, or see real Web screenshots of [ACP routes](https://github.com/NekoCCN/OmO-Web/blob/a2f9cd96816f65857535a088a020d423bab9932c/docs/images/readme-acp-routes.webp) and [background jobs](https://github.com/NekoCCN/OmO-Web/blob/a2f9cd96816f65857535a088a020d423bab9932c/docs/images/readme-background-jobs.webp).

Web’s published integration evidence uses Native 5.1.99; the earlier unmodified Web 0.1.23 journal read is also historical, not a blanket compatibility claim for newer combinations.

## Manage prompts

Open `/prompts` to add or edit a reusable prompt. New entries are saved disabled. Enable one to use it on the first normal turn and the first normal turn after compaction, or on every normal turn. Disabling keeps the text and schedule; deleting requires confirmation.

`/prompts` is independent of `planning-guide`: you can load either on its own. `/mode` still controls the built-in planning guidance, not your saved prompts. See the [RPC examples](docs/interfaces.md#prompt-library).

`omo` adds orchestration guidance. `standard` keeps the tools without adding a mode prompt. `bot` delegates execution. `senpi` narrows a live session to stock coding tools without OmO task, ACP, or memory tools; dedicated launches keep full process isolation. `chat` allows only questions and read-only local and web search, with shell input refused. On supported compacted branches, the live modes can recover up to three recent eligible user quotes and bounded task status. History is not authorization. The handoff skips paused memory periods, does not erase logs, and cannot reconstruct every earlier instruction.

<a id="acp"></a>
## Run an ACP agent as a subagent

The [Agent Client Protocol](https://agentclientprotocol.com/) bridge runs an external agent under OmO's own Task manager. You can start it from a Task or a DAG node. OmO tracks the task, reports the result, and keeps the child conversation under the parent session.

ACP v1 can record real tool calls and their reported success or failure. An unfinished call stays without a result. ACP v2 currently records text that can be attributed to the turn. The journal leaves out private reasoning, raw tool arguments and output.

Set up a trusted adapter and a manifest using the [bridge guide](extensions/external-subagents/README.md). From a local checkout, stage a separate copy of the **5.1.164** `omo-ai` npm package:

```sh
bun extensions/external-subagents/stage.js /absolute/path/to/omo-ai /absolute/new/overlay
OMO_EXTERNAL_SUBAGENTS_MANIFEST=/absolute/path/manifest.json bun /absolute/new/overlay/bin/omo.js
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

<a id="interfaces"></a>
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

<a id="tests"></a>
## Development and tests

```sh
bun install
bun run test
```

The tests use local fixtures and don’t call a model. To include the staged integration tests, set `OMO_EXTERNAL_SUBAGENTS_TEST_SOURCE` to the absolute path of the installed `omo-ai` **5.1.164** package. To check the stock runtime in an isolated profile without credentials, run `bash scripts/native-smoke.sh /absolute/path/to/omo`. For 5.1.108, pass `5.1.108` as the second smoke-test argument.

Historical checks: earlier TUI extensions were tested on Native **5.1.81** / Senpi **2026.11.19-5**; `/prompts` was verified on Native **5.1.99**.
