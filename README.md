# Extra OmO Extension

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

> `omo install` and `/reload` load **only** the six plugins exported in `package.json` (`pi.extensions`) below. They do **not** install, stage, or activate the external-subagent bridge or `/acp-health`.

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

### Safety and Stock OmO Web Compatibility

- **Structured task transcript in stock OmO Web:** After the ACP session opens, the staged bridge can write a display-only Native child journal, which stock OmO Web **0.1.23** can read while the task is running. No Web patch is required. If the journal is unavailable, the task can still run and use the existing Task output.
  - **ACP wire v1:** Shows caller and follow-up prompts, bounded public assistant text, and tool cards with **real observed tool outcomes** (correlated success/failure and safe content-type counts only when observed; unfinished calls show no result).
  - **ACP wire v2:** Contributes **attributable text only** (no tool cards).
  - Excludes generated instructions/category suffixes, thoughts, remote IDs, tool arguments, and raw outputs; redacts recognizable credentials and paths in visible text. The journal is display-only (it cannot be attached, resumed, or replayed as a Native child) and leaves `task_output` unchanged.
- **Default-deny permissions and zero bundled credentials/profiles:** `defineAcpAdapter` defaults to `backend: "generic"` and `permissionPolicy: "deny"`, denying `session/request_permission` unless a trusted wrapper explicitly opts in (`"auto-approve"` or `"always-approve"`, restricted to active ACP v1 prompts). No API keys, vendor binaries, or per-machine profiles are included. `stdio.js` inherits only a minimal allowlist of OS/locale variables (never home or credential variables unless explicitly passed by the caller), and native `tools`/`disallowed_tools` or `permission` blocks are refused at planning time because the bridge cannot enforce them.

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
- [ACP wrapper guide](extensions/external-subagents/ACP-README.md) — `defineAcpAdapter` API, copyable backend examples, wire v1 vs v2 behavior, stock Web transcript rules, `/acp-health`, and error codes.
- [ACP compatibility matrix](extensions/external-subagents/ACP-CAPABILITIES.md) — evidence-backed capability matrix across probed ACP backends.
- [Native 5.1.84 contract](extensions/external-subagents/NATIVE-CONTRACT.md) — pinned OmO Native 5.1.84 runner interface notes.

## Development

```sh
bun install
bun test ./extensions
```

The default test suite runs against deterministic local fixtures and requires no vendor binaries, credentials, or live model requests.

To also exercise the Native 5.1.84 staging and RPC integration tests, set `OMO_EXTERNAL_SUBAGENTS_TEST_SOURCE` to the absolute path to the pinned `omo-ai` package before running the suite.

## 中文速览

- **两套独立路径**：`omo install git:github.com/NekoCCN/extra-omo-extension`（随后重启或 `/reload`）**只会加载** `package.json` 中的 6 个默认 TUI 扩展，**不会**自动启用外部子代理 / ACP 桥接或 `/acp-health`。
- **兼容版本区分**：6 个默认扩展文档与测试基线为 **OmO Native 5.1.81 / Senpi 2026.11.19-5**；可选的 `extensions/external-subagents/` 桥接严格锁定 **OmO Native 5.1.84**（`stage.js` 校验版本与任务插件 SHA-256），需单独构建 overlay 目录并从 overlay 启动，切回原版 `omo` 即可回滚。
- **安全边界与原生 Web 转录**：不捆绑任何凭据、供应商 CLI 或本机配置；`defineAcpAdapter` 默认 `generic` 且默认拒绝权限请求（`permissionPolicy: "deny"`）。启用桥接后，原生 OmO Web 可显示安全的只读结构化任务记录（ACP v1 仅显示真实观测到的工具结果，ACP v2 仅显示可归属文本）。
- **详细文档**：参阅 [桥接指南](extensions/external-subagents/README.md) 与 [ACP 封装指南](extensions/external-subagents/ACP-README.md)。
