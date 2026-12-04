# Extra OmO Extension

English | [简体中文](README.zh-CN.md)

A community collection of extensions and opt-in tooling for [OmO Native](https://omo.dev/). This is not an official OmO distribution. The repository does not bundle personal agent configurations, per-machine profiles, providers, API credentials, vendor CLIs, or third-party plugins.

It contains two separate tracks with different install paths and compatibility pins:

1. **Six default package extensions** declared in [`package.json`](package.json) (`pi.extensions`) and installed via `omo install`.
2. **An opt-in portable external-subagent & ACP bridge** under `extensions/external-subagents/`, which is **not** loaded by `omo install` and is staged separately against a pinned OmO Native version.

## Compatibility Pins

| Surface | Compatibility pin | Notes |
| --- | --- | --- |
| Default package extensions (6 plugins) | OmO Native **5.1.81**, Senpi **2026.11.19-5** | Original documented TUI extension set. Local extensions targeting the native TUI surface; other hosts and future OmO versions may differ. |
| Opt-in external-subagent & ACP bridge (`extensions/external-subagents`) | OmO Native **5.1.84** only | Companion pin enforced by `stage.js`, which checks both package version `5.1.84` and the exact `plugin/extensions/omo-task.js` SHA-256 hash before copying. |

## Default Extensions

### Installation

Install the six default extensions from GitHub in OmO Native:

```sh
omo install git:github.com/NekoCCN/extra-omo-extension
```

Restart OmO or run `/reload` in an idle session. If you already have a manual copy of an extension in your agent directory, do not load both copies.

To select only certain extensions, use an OmO package entry with an `extensions` list in `settings.json`:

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

> From this repository, `omo install` and `/reload` load the package extensions below. They do not activate the external-subagent bridge or `/acp-health`.

### Included Default Plugins

| Extension | What it does | Requirements and limits |
| --- | --- | --- |
| `agent-detail-style` | Restyles the popup opened from an existing **AGENTS** row. Tool groups and long replies fold independently without dropping text; click a row or use `Tab`/`Enter`/`Ctrl+O`. The outer frame stays fixed while scrolling. Capped native transcripts are explicitly marked. | Native clickable side panel in the fullscreen TUI. Uses the native transcript snapshot, not a live tool-output stream. Unknown popup shapes retain native rendering. |
| `auto-compact` | `/auto-compact` shows model context usage and lets you preview, save, or reset a per-model early-compaction boundary. | TUI. Writes a reserve override to `settings.json` on confirmation; does not run compaction or change its adaptive policy. |
| `herdr-status` | Uses `sakura-nocturne` for a session running inside Herdr without persisting the theme globally. | Herdr and an already-installed theme of that name. The theme itself is not bundled. |
| `planning-guide` | Reminds the main session to size its plan, prefer `mass-ulw` where appropriate, and stop once it has evidence. | Uses existing OmO workflows. It does not enable formal Ultrawork or inject the reminder into child sessions. |
| `sidebar-density` | Compacts tool and TODO displays, shows up to eight **AGENTS**, and adds a clickable **BACKGROUND** row for the current session’s shell jobs and monitors. | Native fullscreen sidebar. The background popup is read-only; this extension does not enable the sidebar on its own. |
| `subagent-model` | `/subagent-model` exposes model, thinking, and description editing for native roles and categories. | TUI, an existing OmO configuration, and `omo doctor --models --json`. No preset provider keys or model routing are shipped. |

The TUI adapters are local extensions, not modifications to the OmO installer or runtime.

## Opt-In External Subagents & ACP Bridge (Experimental)

`extensions/external-subagents/` ships a portable bridge and reusable [Agent Client Protocol](https://agentclientprotocol.com/) wrapper (`defineAcpAdapter`) for running caller-supplied local adapter modules (`adapterVersion` 1 one-shot or 2 resident) or external ACP servers as explicitly configured `external-*` roles through OmO Native's task and DAG manager.

### How the Bridge Fits OmO Native

- **Native Task and DAG behavior:** The bridge routes external subagents through the existing task manager. It preserves task ownership and reports outcomes through Native. It does not make an external task durably resumable or replay a dispatched turn after a failure.
- **Native child-session records:** The bridge records caller and follow-up prompts, bounded public assistant text, and tool calls it can attribute to the task. With **ACP wire v1**, it records a tool success or failure only when ACP reports it, adding a content-type count when available. An unfinished call has no result. **ACP wire v2** currently contributes attributable text, not tool records.
- **Read-only records and default output:** The record omits generated instructions, private thoughts, remote IDs, tool arguments, and raw output. Recognizable credentials and paths are redacted from visible text. If the child-session record is unavailable, the existing `task_output` remains available.
- **Default-deny permissions and zero bundled credentials/profiles:** `defineAcpAdapter` defaults to `backend: "generic"` and `permissionPolicy: "deny"`, denying `session/request_permission` unless a trusted wrapper explicitly opts in (`"auto-approve"` or `"always-approve"`, restricted to active ACP v1 prompts). No API keys, vendor binaries, or per-machine profiles are included. `stdio.js` inherits only a minimal allowlist of OS/locale variables (never home or credential variables unless explicitly passed by the caller), and native `tools`/`disallowed_tools` or `permission` blocks are refused at planning time because the bridge cannot enforce them.

As an end-to-end check, unmodified OmO Web **0.1.23** displayed the dialogue and tool outcomes from those same Native records, with no Web-specific integration.

### Separate Staging & Launch Path

The bridge is **not** activated through `omo install` or `/reload`. From a local checkout of this repository, stage an isolated overlay against an installed **OmO Native 5.1.84** package (the stock installation is never modified), point `OMO_EXTERNAL_SUBAGENTS_MANIFEST` at your absolute-path manifest, and launch the staged binary:

```sh
bun extensions/external-subagents/stage.js /absolute/path/to/omo-ai /absolute/new/overlay
OMO_EXTERNAL_SUBAGENTS_MANIFEST=/absolute/path/manifest.json /absolute/new/overlay/bin/omo.js
```

To restart with the bridge, launch `/absolute/new/overlay/bin/omo.js` again. To roll back, simply launch your stock `omo` binary.

The optional `/acp-health` diagnostic command is also opt-in and not loaded by default. Pass it explicitly at launch (default checks open a session without sending a model prompt; `--verify` is an explicit opt-in):

```sh
OMO_EXTERNAL_SUBAGENTS_MANIFEST=/absolute/path/manifest.json /absolute/new/overlay/bin/omo.js \
  --extension /absolute/path/to/extra-omo-extension/extensions/external-subagents/health-command.js
```

### Local Guides

- [External subagent bridge guide](extensions/external-subagents/README.md) — `external-*` role and manifest setup, v1/v2 adapter contracts, boundaries, staging, and verified limits.
- [ACP wrapper guide](extensions/external-subagents/ACP-README.md) — `defineAcpAdapter` API, backend examples, wire v1 vs v2 behavior, Native task records, `/acp-health`, and error codes.
- [ACP compatibility matrix](extensions/external-subagents/ACP-CAPABILITIES.md) — evidence-backed capability matrix across probed ACP backends.
- [Native 5.1.84 contract](extensions/external-subagents/NATIVE-CONTRACT.md) — pinned OmO Native 5.1.84 runner interface notes.

## Development

```sh
bun install
bun test ./extensions
```

The default test suite runs against deterministic local fixtures and requires no vendor binaries, credentials, or live model requests.

To also exercise the Native 5.1.84 staging and RPC integration tests, set `OMO_EXTERNAL_SUBAGENTS_TEST_SOURCE` to the absolute path to the pinned `omo-ai` package before running the suite.
