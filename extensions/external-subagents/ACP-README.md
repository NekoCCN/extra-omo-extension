# ACP external-subagent wrapper (reusable, caller-supplied backend)

Run an external [Agent Client Protocol](https://agentclientprotocol.com/) server as an OMO Native external subagent through a small, portable wrapper. This is the public reusable surface under `extensions/external-subagents/acp/`. It is **not** a model, not a vendor installer, and not an OMO distribution.

Target native: **`omo-ai` 5.1.99 only**. The staged overlay refuses any other source version or task-bundle hash before copying (see `stage.js`). Native composition, admission, planning, and recovery stay native-owned; `NATIVE-CONTRACT.md` and `ACP-CAPABILITIES.md` retain the historical 5.1.84 audit and compatibility evidence. Do not claim native parity from a protocol handshake.

## 1. What the wrapper is and is not

- An OMO **`adapterVersion: 2`** module (resident `open` contract), not a model or tool. The consumer supplies a trusted module that re-exports the factory result.
- Wire version (`protocolVersion: 1 | 2`) is **not** the OMO adapter version. Version 1 is the wire default; version 2 is an explicit selection with a different handshake shape and lifecycle.
- A `backend` value (`generic | agy | codex | claude | qoder | codebuddy`) selects only documented dialect differences (instruction delivery, steering availability) and tags diagnostics with the real peer name. It is never a parity label. `qoder` and `codebuddy` add identity only: they take the same code paths as `generic`, and no branch is keyed on them.
- The wrapper launches exactly the caller-supplied executable and argv. It never bundles, downloads, installs, or updates a vendor CLI or adapter package.
- There is no pause, persisted resume, retry, effect rollback, or provider-client impersonation in this wrapper.

## 2. Files and actual exported surface

Portable surface (verified in source):

- `acp/stdio.js`
  - `export function openStdio({ command, args = [], cwd, env = {}, onNotification, onRequest, requestTimeoutMs, shutdownTimeoutMs })`
  - `export function duration(value, fallback)`
  - `export function transportError(message, code)`
  - `export const DEFAULT_REQUEST_TIMEOUT = 30000`
- `acp/adapter.js`
  - `export function defineAcpAdapter({ command, args = [], backend = "generic", protocolVersion = 1, options = {}, env = {}, steering = false, requestTimeoutMs, turnTimeoutMs, shutdownTimeoutMs })`
  - The factory returns `{ adapterVersion: 2, open }`.
  - `open({ cwd, instructions, signal })` resolves to `{ run, followUp, dispose }`, plus `send` only when `steering: true` was accepted.
  - `run({ prompt, signal, emit })` and `followUp({ prompt, signal, emit })` each resolve to a nonempty, non-blank assistant string.
- `runtime.js`
  - `export function createBridge({ env, agents, config, native, resolve, toPlan })`
- `stage.js`
  - `export async function getOverlayPatchFingerprint()`
  - `export async function stageRuntimeHash(bridgePath)`
  - `export async function stageOverlay(sourcePath, destinationPath)`

`defineAcpAdapter` rejects anything outside `backend in { generic, agy, codex, claude }` and `protocolVersion in { 1, 2 }`. Steering additionally requires `protocolVersion: 1` with `backend in { codex, claude }`; any other combination throws before any process is spawned. A version mismatch on `initialize` (`capabilities.protocolVersion !== requested`) also throws before `session/new`.

Timeout knobs are per-factory: `requestTimeoutMs` (default 30000) bounds short control RPCs and writes; `shutdownTimeoutMs` (default 1000) bounds each process shutdown wait. Normal prompt turns have no elapsed-time limit unless the wrapper explicitly supplies `turnTimeoutMs`. ACP v2 still bounds the separate prompt-insertion acknowledgment. The optional diagnostic inference probe retains a 300000 ms budget by default. Numeric settings must be positive integers within the timer range.

A task retries session setup once for a request timeout or lost transport, provided it was not cancelled and previous cleanup is not uncertain. It never replays a dispatched prompt. If the transport is lost or the prompt RPC times out after dispatch, inspect possible tool side effects before retrying. Authentication, verification and permission errors are not retried.

For stock Task Output compatibility, the bridge translates known ACP tool names only when their advertised kind agrees:

| Peer tool | ACP kind | Native display |
| --- | --- | --- |
| `read_file`, `view_file` | `read` | `read` |
| `write_file`, `write_to_file` | `edit` | `write` |
| `edit_file`, `replace_file_content` | `edit` | `edit` |
| `run_command` | `execute` | `bash` |
| `search_web` | `search` | `web_search` |
| Qoder / CodeBuddy unnamed `Write` or `Edit` with matching file input keys | `edit` | `write` or `edit` |
| CodeBuddy `Grep`, Qoder file `Search` with path and pattern | `search` | `grep` |
| Qoder / CodeBuddy unnamed command signature | `execute` | `bash` |

Live events retain the original name and send native start/update/end shapes keyed by a bridge-generated call ID. Generic MCP dispatch, task management and ambiguous tools do not get assigned an unrelated native name. Incoming inputs may identify a supported signature, but raw arguments, paths and peer IDs are not published. Tool display does not register an executor, alter permissions, or enable v2 events whose foreground ownership cannot be established.

AGY, Qoder and CodeBuddy can supply terminal text blocks in structured ACP tool results. The bridge forwards a redacted preview of up to 2,048 UTF-16 units through the native result, rather than publishing `rawOutput`. Omitted text is marked in the preview. Other results retain the content-type summary if available. This is not a lossless output stream or a guarantee that every vendor reports its output.

**Structured transcript in stock OmO Web.** Once a `defineAcpAdapter` instance opens, the staged bridge uses Native's `SessionManager` to write a v3 child journal and Native records its local ID as `child_session_id`. The journal uses the task's native directory and ancestry and is available before the ACP prompt completes. It shows the caller prompt and resident follow-up prompts as user messages, bounded public assistant text, and tool cards for attributable ACP v1 calls. A card gets a correlated success or failure only when observed, with the result preview or a metadata summary. An unfinished call has no result. ACP v2 contributes attributable text, not tool cards.

Incomplete lines are held during streaming so a token or path split across chunks is not written piecemeal. Fenced Markdown waits for its closing fence so it can be rendered in one message, subject to the existing 8,192 UTF-16-unit row limit. Blank separators are kept with the next visible text. A single longer line or block is previewed without dropping later complete lines in the batch. The existing turn and session limits still apply.

The journal excludes generated instructions and category suffixes from the user prompt, and never includes thoughts, remote IDs, tool arguments or raw outputs. It redacts recognizable credentials and paths in visible text before writing. It does not change the existing flattened `task_output` event log or its data. Non-ACP adapters and ACP setup failures without a journal continue to use that output. The journal is display-only: it cannot be attached, resumed, or replayed as a Native child.

## 3. Dependencies you supply (nothing bundled)

The wrapper depends only on Node built-ins (`node:child_process`, `node:util`). Every backend binary is caller-supplied:

- the ACP server executable and its exact argv,
- its own runtime (for example the Node runtime that runs a distributed adapter entry point),
- any vendor CLI the adapter itself shells out to (selected by that adapter's own documented variable, for example its code path or CLI-override variable),
- a writable empty workspace directory used as `cwd` for `session/new`.

`stdio.js` inherits only `PATH, SystemRoot, WINDIR, COMSPEC, PATHEXT, TMPDIR, TMP, TEMP, LANG, LC_ALL, LC_CTYPE, TERM` and then applies the caller `env` overlay. Home and credential variables are never inherited; passing them explicitly is your choice and is not a sandbox. This filtering is environment hygiene, not OS-level isolation: filesystem, network, and credential access remain whatever the caller and the vendor server allow.

Do not pin a vendor to an unversioned launcher in a reproducible setup. Use the exact published release you probed (see §9) and keep that pin next to the adapter module.

## 4. Copyable examples

Each example is a complete trusted adapter module. Save it outside the source tree at an absolute path, list that path in the manifest (see `README.md` §1), and keep `protocolVersion` matched to the shape the server actually speaks. Placeholders in `<angle brackets>` are caller inputs, not literals. No example sends a prompt, logs in, or spends anything by itself; prompts only run through native dispatch or the explicit opt-in smoke in §7.

Shared shape (all three backends):

```js
import { defineAcpAdapter } from "/absolute/path/to/omo-native-extensions/extensions/external-subagents/acp/adapter.js";

export const { adapterVersion, open } = defineAcpAdapter({
  command: "<executable>",
  args: ["<arg>", "<arg>"],
  backend: "<generic|agy|codex|claude|qoder|codebuddy>",
  protocolVersion: 1,
});
```

`adapterVersion` is always `2` here: that is the OMO resident interface. `protocolVersion` is the ACP wire version negotiated in `initialize`.

### 4a. First-party ACP server (`agy acp`, wire v1)

```js
// /absolute/path/to/adapters/agy-acp.mjs
import { defineAcpAdapter } from "/absolute/path/to/omo-native-extensions/extensions/external-subagents/acp/adapter.js";

export const { adapterVersion, open } = defineAcpAdapter({
  command: "/absolute/path/to/agy",
  args: ["acp", "--stdio", "--disable-telemetry"],
  backend: "agy",
  protocolVersion: 1,
  // Select only option IDs and values the server advertises in this
  // session's session/new reply (for example its thinking/mode knobs).
  // Unknown IDs or unadvertised values throw before any prompt runs.
  options: {},
  env: {},
});
```

Notes:

- First-party shape observed in evidence: `agy acp --stdio --disable-telemetry` speaks newline-delimited JSON-RPC over stdio with `initialize { protocolVersion: 1, clientCapabilities, clientInfo }` then `session/new { cwd, mcpServers: [] }`.
- Instruction delivery uses the standard `sessionCapabilities.systemPrompt` when advertised, else the vendor-advertised `agy` append extension. If neither is advertised, `open` throws `ACP backend cannot deliver role instructions` instead of silently dropping the persona.
- No steering flag: `steering: true` with `backend: "agy"` throws. A literal `session/steer` probe returned method-not-found; that rules out that method name only, not every hypothetical extension. Treat live input as unsupported.
- Never pass approval-bypass flags (for example the vendor's skip-permissions switch) and never set vendor auth variables in `env` for a fixture run.

### 4b. Third-party ACP adapter translating to a provider app-server (Codex, wire v1 or v2)

```js
// /absolute/path/to/adapters/codex-acp-v1.mjs
import { defineAcpAdapter } from "/absolute/path/to/omo-native-extensions/extensions/external-subagents/acp/adapter.js";

export const { adapterVersion, open } = defineAcpAdapter({
  command: "/absolute/path/to/node",
  args: ["/absolute/path/to/codex-acp-package/dist/index.js"],
  backend: "codex",
  protocolVersion: 1,
  options: {},
  // Select the provider CLI the adapter itself will invoke, using that
  // adapter's documented variable. This is adapter configuration, not OMO policy.
  env: { CODEX_PATH: "/absolute/path/to/codex" },
});
```

Wire-v2 variant (same backend, different handshake and lifecycle):

```js
// /absolute/path/to/adapters/codex-acp-v2.mjs
import { defineAcpAdapter } from "/absolute/path/to/omo-native-extensions/extensions/external-subagents/acp/adapter.js";

export const { adapterVersion, open } = defineAcpAdapter({
  command: "/absolute/path/to/node",
  args: ["/absolute/path/to/codex-acp-package/dist/index.js"],
  backend: "codex",
  protocolVersion: 2,
  options: {},
  env: { CODEX_PATH: "/absolute/path/to/codex" },
});
```

Notes:

- This is an ACP **adapter** under a community namespace, not the provider's first-party app-server command. Do not conflate the two handshakes: the app-server has its own `initialize`/`initialized` sequence, and its WebSocket transport is out of scope here.
- v1 `initialize` sends `{ protocolVersion: 1, clientCapabilities, clientInfo }`; v2 sends `{ protocolVersion: 2, capabilities, info }`. A v1-shaped request with `protocolVersion: 2` fails; negotiate per version.
- Optional live steering is v1-only in this wrapper and is **not** on by default. Add `steering: true` only with `protocolVersion: 1` and only after you have read §6 and can accept its limits; any other version throws before any process is spawned. The wrapper then requires the server to advertise `_meta.steering.supported`, otherwise `open` throws. Idle behavior is pinned to `promptRequired` so refused input stays at the host.
- The isolated unauthenticated probe reached only the auth gate (`session/new` returning authentication-required without sending a prompt). Any real turn needs separately authorized credentials and is never part of a default test run.

### 4c. Community ACP adapter wrapping an Agent SDK / CLI (Claude, wire v1 or v2)

```js
// /absolute/path/to/adapters/claude-acp-v1.mjs
import { defineAcpAdapter } from "/absolute/path/to/omo-native-extensions/extensions/external-subagents/acp/adapter.js";

export const { adapterVersion, open } = defineAcpAdapter({
  command: "/absolute/path/to/node",
  args: ["/absolute/path/to/claude-agent-acp-package/dist/index.js"],
  backend: "claude",
  protocolVersion: 1,
  options: {},
  // Select which installed CLI the adapter wraps, using that adapter's
  // documented override variable. Without it the adapter falls back to
  // its own resolution order, which may pick a different bundled CLI.
  env: { CLAUDE_CODE_EXECUTABLE: "/absolute/path/to/claude" },
});
```

Wire-v2 preview variant:

```js
// /absolute/path/to/adapters/claude-acp-v2.mjs
import { defineAcpAdapter } from "/absolute/path/to/omo-native-extensions/extensions/external-subagents/acp/adapter.js";

export const { adapterVersion, open } = defineAcpAdapter({
  command: "/absolute/path/to/node",
  args: ["/absolute/path/to/claude-agent-acp-package/dist/index.js"],
  backend: "claude",
  protocolVersion: 2,
  options: {},
  env: {
    CLAUDE_CODE_EXECUTABLE: "/absolute/path/to/claude",
    CLAUDE_AGENT_ACP_PROTOCOL: "v2",
  },
});
```

Notes:

- This is a community adapter, not a first-party vendor release. Its protocol selector accepts `auto`/`v1`/`v2`; the example pins the wire version on both sides so the wrapper and the adapter agree.
- With `backend: "claude"` and `protocolVersion: 1`, `steering: true` is accepted by the wrapper but still gated at runtime on `_meta.steering.supported`, and only the `injected` receipt counts. With `protocolVersion: 2`, `steering: true` throws in the wrapper because this adapter documents steering as v1-only. Do not substitute a queued v2 prompt for live steering.
- The probe observed `session/new` succeeding without credentials while reporting unauthenticated status. That proves session allocation only, not model invocation, entitlement, or billing.

- The adapter forwards host settings sources and a permission callback by default. That is approval routing, not a sandbox and not OMO policy. Keep native tool-scope and `permission` blocks refused at planning (the bridge already does) and enforce any real boundary outside this wrapper.

### 4d. Wiring the adapter into native (manifest + role)

The adapter module above is loaded only through the native external-subagent manifest (see `README.md` §1 and `runtime.js` `loadManifest`). Minimal wiring for one role:

```json
{
  "version": 1,
  "roles": {
    "external-acp-doc": "/absolute/path/to/adapters/agy-acp.mjs"
  }
}
```

`adapters.json` above is referenced by `OMO_EXTERNAL_SUBAGENTS_MANIFEST`. Role excerpt (`.omo/omo.json`):

```json
{
  "agents": {
    "external-acp-doc": {
      "description": "ACP doc helper",
      "prompt": "example persona",
      "execution_mode": "in-process"
    }
  }
}
```

```sh
export OMO_EXTERNAL_SUBAGENTS_MANIFEST=/absolute/path/adapters.json
```

Rules the parser enforces: the manifest path must be absolute, `version` must be `1`, and each entry maps an `external-[a-z0-9][a-z0-9-]*` role to an absolute module path. The role must appear in both the config `agents` table and the agent list and must not be disabled. Leave tool-scope keys unset and keep `in-process` execution; an explicit `permission` block is refused before the adapter ever loads.

### 4e. Ready presets for Qoder CLI and WorkBuddy / CodeBuddy Code
`presets/` holds wrappers for the vendor CLIs, including both regions of Qoder.

| Preset | Executable | Observable ACP shape (checked 2026-12-07) |
|---|---|---|
| `presets/qoder.mjs` | `qoder --acp` (`@qoder-ai/qodercli` 1.1.106) | v1 only (a v2 request negotiates down to 1); `agentInfo.name` = `qoder-cli`; no standard `sessionCapabilities.systemPrompt`; `_meta.qoder.promptQueueing` is vendor-specific; `session/new` needs a login (`authMethods: [qodercli-login]`) |
| `presets/qodercn.mjs` | `qodercn --acp` (`@qodercn-ai/qoderclicn` 1.1.106) | v1; separate login; no standard `sessionCapabilities.systemPrompt`; selectable model options observed in a logged-in session |
| `presets/codebuddy.mjs` | `codebuddy --acp` (`@tencent-ai/codebuddy-code` 2.189.0) | v1 only; no standard `sessionCapabilities.systemPrompt`; vendor keys instead (`metaPromptSupport`, `delegateToolsSupport`, `multitaskSupport`); `session/new` needs a login (`authMethods: iOA, external, internal, selfhosted`) |

**WorkBuddy** is Tencent's desktop agent; the terminal agent in the same family
is **CodeBuddy Code**, and that is the process that speaks ACP. The official
ACP registry lists it as `codebuddy-code`, and the vendor page documents
`codebuddy --acp` plus the Zed `agent_servers` entry.

Wire them like any other adapter:
```json
{
  "version": 1,
  "roles": {
    "external-qoder": "/absolute/path/to/omo-native-extensions/extensions/external-subagents/presets/qoder.mjs",
    "external-qodercn": "/absolute/path/to/omo-native-extensions/extensions/external-subagents/presets/qodercn.mjs",
    "external-codebuddy": "/absolute/path/to/omo-native-extensions/extensions/external-subagents/presets/codebuddy.mjs"
  }
}
```

Three limitations you must respect, because the presets cannot paper over them:

1. **No standard system-prompt channel.** None of these presets' backends advertise
   `sessionCapabilities.systemPrompt`. A role persona therefore reaches it only
   as a labeled first turn, which the bridge allows for an **explicitly bound
   role** (or category) at ordinary user priority. For direct external roles,
   omit the `prompt` field from the native role definition. If it is present,
   dispatch fails rather than dropping it. AGY can instead use its advertised
   vendor append channel.
2. **Their own accounts.** None uses OMO login. Each needs its CLI logged
   in, or the applicable env key (`QODER_PERSONAL_ACCESS_TOKEN` for Qoder,
   `QODERCN_PERSONAL_ACCESS_TOKEN` for Qoder CN; for CodeBuddy
   `CODEBUDDY_API_KEY` plus `CODEBUDDY_INTERNET_ENVIRONMENT` = unset for
   overseas, `internal` for China, `ioa` for iOA). A login lives under the user
   home, which the transport does **not** inherit by default. Set
   `OMO_ACP_PRESET_SHARE_HOME=1` to forward the home variables so the CLI finds
   its own login; that hands the child your home filesystem view and is
   environment hygiene, not a sandbox.
3. **No live steering.** Qoder's `promptQueueing` and CodeBuddy's
   `multitaskSupport` are vendor extensions, not the wrapper's accepted
   steering channel. `send` stays unavailable; use `followUp` after a turn
   completes.

Extra overrides, all optional: `OMO_ACP_PRESET_COMMAND` and
`OMO_ACP_PRESET_ARGS` (a JSON string array) repoint the executable, and
`OMO_ACP_PERMISSION_POLICY` = `always-approve` (default) | `auto-approve` |
`deny` matches the deployed trusted-wrapper convention. An ACP subagent is a
trusted local integration with no separate review layer, so full access is the
default; narrow it per machine when you want. The presets also
export `createQoderPreset()` and `createCodebuddyPreset()` so a module can pass
explicit arguments instead of relying on the environment.

**Model and Thinking delegation need an authenticated, credited session — not a
different build.** Both Qoder packages ship identical code: an `availableModels`
fallback that returns only the current model, plus the real adapter that
replaces it once a model catalogue loads. The fallback is what you observe when
the CLI is not signed in, which is why an unauthenticated probe shows `model`
with an empty `options` array and rejects every `session/set_config_option`.
Measured 2026-12-07 on a signed-in CN session with credit:

```
configOptions ids = ["mode", "model", "reasoning_effort"]
session/set_config_option model=dmodel            -> ok
session/set_config_option reasoning_effort=high   -> ok
```

A real CN session therefore reports `model` with 16 choices (Auto, Fast,
Qwen4-Max, Qwen3.8-Max/Flash, MiniMax-M4, Step-5, DeepSeek-V4-Pro/Flash,
GLM-5.4/5.3/5.3-Flash, Kimi-K3.1-Pro/K2.8-Preview, MiniMax-M3.1-Flash,
MiMo-V2.6-Pro) and `reasoning_effort` with high/max/none. Probing with both
overrides returned `status: ready`, `model.match: advertised`,
`reasoning.match: advertised`.

The international build behaves the same way once signed in with quota. Its
earlier empty catalogue was an unauthenticated account, not an implementation
gap. Sign-in state does not carry across the two products: the CN build writes
`~/.qoder-cn/.auth/user`, while the international build did not persist a
comparable credential in that run.

**Initial mode defaults to `yolo`.** The adapter takes `initialMode` and, when
the backend advertises that mode, sends `session/set_mode` right after
`session/new`; an unknown mode is skipped rather than failing the session. Since
this layer has no approval step, starting in the bypass-permissions mode is the
consistent default. Override with `OMO_ACP_INITIAL_MODE`.

The Qoder npm wrapper needs several seconds to exit once stdin closes. Measured
repeatedly with the shared home and with an empty home, close took **4.1–4.4 s**
and was independent of home contents, so this is the CLI's own teardown, not a
first-run download. The transport default of 1000 ms reaps it too early and
reports `Unable to reap ACP process`, so both presets raise the shutdown grace
(Qoder 20 s, CodeBuddy 5 s).

**Telemetry cannot be aligned with `agy`.** The AGY example passes
`--disable-telemetry`; neither vendor exposes an equivalent switch (`--help`
lists none). A probe run wrote a telemetry directory under the Qoder home, so
treat telemetry as on unless you isolate the home.

**`/acp-health` cannot see the persona path.** `health-data.js` calls `probe({
cwd, verify })` without `instructions` and without
`allowFirstTurnInstructionPrefix`. For any backend with no standard system
channel (AGY included, and both presets), a `ready` health result therefore
proves only that a session could be established. It does not prove that a real
dispatch carrying a role persona would be accepted.

That tuning is evidence-based, not a claim that the vendor binaries were
exercised end to end:
`presets/presets.test.mjs` proves argv/env shaping, the shutdown grace, the
auth classification, and instruction delivery against deterministic fixtures
only. No logged-in Qoder or CodeBuddy turn is part of the default test run.

## 4f. The layer-wide MCP and skills contract

Every backend admitted to this layer must satisfy one contract, not its own private
arrangement. `acp/contract.js` is the single place that defines and checks it.

**Why two different halves.** ACP has no field for skills. In both the v1 and v2
schemas, `session/new` takes a working directory and an `mcpServers` array; the
word "skill" does not appear in the schema at all. Skills are discovered by the
agent from disk. So:

| Half | Who owns it | What the layer can actually do |
|---|---|---|
| **MCP** | Protocol | Send the operator's servers on `session/new`. This is real, today, and previously hard-coded to `[]`. |
| **Skills** | Agent discovery | Bind `cwd` (project skills) and home (global skills), then report reach. The layer cannot inject a catalogue and must not claim one loaded. |

**The contract (`ACP_LAYER_CONTRACT.requires`).**

1. `protocol-version-negotiated` — the peer answers the wire version the layer requested.
2. `mcp-servers-forwarded-or-refused` — the layer sends the operator's MCP servers,
   or names the ones it refused. It never invents a server and never silently drops one.
3. `skills-discovery-bound-and-reported` — project skills are addressable through the
   bound `cwd`, global skills only when home is forwarded, and the result says
   `bound-unverified` rather than claiming the agent loaded them.

**What is code, and what is only a declaration.** Be precise here, because the
difference is the whole point of the contract:

- **Code-enforced:** MCP normalization and validation (`normalizeMcpServers`), the
  `session/new` payload, the refusal list, the cap at 64 servers, and the reach
  labels. `contractSatisfied()` is `false` while any reach is `unknown`.
- **Declaration only:** that a vendor agent actually reads `.omo/skills` or
  `~/.omo/agent/skills`, or honors a skill's `allowed-tools`. That is observed
  behaviour of the agent, not something a client can enforce. A backend that does
  not discover those directories fails the contract as a *delivered capability*
  and stays that vendor's private integration. The layer refuses it; it does not
  paper over it.

**Using it.** Pass the operator's MCP config and what is visible on disk:

```js
import { createQoderPreset } from ".../presets/qoder.mjs";

const adapter = createQoderPreset({
  mcpSource: await readJson("~/.omo/agent/mcp.json"),
  skills: { globalSkillsVisible: true, projectSkillsVisible: true },
});
const audit = adapter.audit({ cwd: projectRoot, homeShared: process.env.OMO_ACP_PRESET_SHARE_HOME === "1" });
```

`audit` returns counts and names only. It never contains a command line, URL,
header value, env value or token, so it is safe to surface in `/acp-health` output
and logs:

```json
{
  "contractVersion": 1,
  "workspace": { "cwd": "/work/project", "projectSkills": "bound-unverified" },
  "home": { "shared": true, "globalSkills": "bound-unverified" },
  "mcp": { "forwarded": 2, "names": ["codegraph", "officecli"], "refused": [], "truncated": false }
}
```

**Security.** `~/.omo/agent/mcp.json` holds API keys and headers. The layer forwards
only what the operator passes in, by explicit call. It never reads that file on its
own, never inherits it from the host, and the audit never echoes a value. Untrusted
or driver-shaped entries (`type: "websocket"`, a numeric `url`) are refused by name
instead of being forwarded or crashing the session.

**A peer that ignores all of this is not an ACP-compatible backend for this layer.**
It may still be reached through its own private integration, but it does not get the
`acp/` treatment, the contract audit, or a claim of skills/MCP support.

### 4f-bis. Qoder CLI CN: the build that actually exposes models

Qoder ships two independent products with separate accounts, packages and
commands. They share the same private MCP dialect but not the same ACP surface:

| | `qoder` (international) | `qodercn` (CN) |
|---|---|---|
| Package | `@qoder-ai/qodercli` | `@qodercn-ai/qoderclicn` |
| Token env | `QODER_PERSONAL_ACCESS_TOKEN` | `QODERCN_PERSONAL_ACCESS_TOKEN` |
| Config dir | `~/.qoder` | `~/.qoder-cn` |
| `model` config option | **empty `options`** (placeholder) | **16 real models** |
| Model delegation | cannot work | **works** — `match: advertised` |
| Login persistence | not written to disk | `~/.qoder-cn/.auth/user` |

Measured 2026-12-07 on the CN build: `session/new` advertises Auto, Fast,
Qwen4-Max, Qwen3.8-Max/Flash, MiniMax-M4, Step-5, DeepSeek-V4-Pro/Flash,
GLM-5.4/5.3/5.3-Flash, Kimi-K3.1-Pro/K2.8-Flash, MiniMax-M3.1-Flash and
MiMo-V2.6-Pro. Probing with `modelOverride` selected each one and reported
`status: ready`, `match: advertised`. So `presets/qodercn.mjs` is the one preset
that declares `supportsModelOverride: true`.

`--acp` works on the CN build even though `qodercn --help` never lists the flag.
Its portable `mcpServers` shape is rejected `-32602` exactly like the
international build, so it reuses `mcpDialect: "qoder"`.

### 4g. Private MCP dialects (opt-in, not ACP)

Qoder and CodeBuddy both **reject the portable `mcpServers` shape**. Verified
2026-12-07 by reading the peer's own JSON-RPC error:

| Peer | Rejects | Demands instead |
|---|---|---|
| Qoder | `{name, command, args}` | `type: "acp"` (not `stdio`), `url`, array `headers`, array `env`, `id` |
| CodeBuddy | same | same, but `serverId` instead of `id` |

Because `type: "stdio"` is not accepted, neither can carry a stdio MCP server
in the standard way. That is a deviation in their implementations, not in this
layer, and it is why the audit still reports them as non-standard for MCP.

To make them usable anyway, pass `mcpDialect` explicitly. It rewrites the wire
shape only; the audit keeps telling the truth about the standard.

```js
const adapter = createQoderPreset({ mcpSource, mcpDialect: "qoder" }); // or "codebuddy"
```

`toDialectServers()` converts `{name, command, args, env|headers}` into the
vendor spelling. The presets already set the right dialect for their backend.
Measured result: a real Qoder session with the six operator MCP servers from
`~/.omo/agent/mcp.json` reached `status: ready`, model `auto`, all six accepted.
CodeBuddy accepted the shape but returned `{category: "auth"}` because it was
not logged in, so its MCP path is shape-verified, not fully verified.

**CodeBuddy is fully usable once signed in.** Measured 2026-12-07 after a
China-site login: `status: ready`, 18 selectable models (hy4std, hy4flash,
minimax-m4, deepseek-v4.1-flash, glm-5.4/5.3/5.3-flash/5.2, kimi-k3.1-pro,
deepseek-v4-pro, step-5, mimo-v2.6-pro, space-bunny and others), and a
`reasoning_effort` option with low/high/max/enabled. Probing with `modelOverride`
selected each target and reported `match: advertised`; the same holds for
`reasoningOverride: "high"`. Like Qoder, the model list only appears for a
signed-in account, so an unauthenticated probe shows the auth gate instead.

**WorkBuddy is not a second backend.** Tencent ships two separate products:
CodeBuddy Code is the terminal coding agent (`codebuddy --acp`) and WorkBuddy is
an office-agent product with desktop/small-program/mobile surfaces and no CLI of
its own. Only CodeBuddy Code has an ACP entry point, so this layer registers one
`external-codebuddy` role rather than a WorkBuddy role.

**This is a vendor extension, not ACP.** A backend that needs it does not earn
the standard-compatibility claim; it earns "works through a documented private
dialect". Keep that distinction when reporting what a backend supports.

## 5. Wire v1/v2 versus OMO adapter 2

| Concern | ACP wire v1 | ACP wire v2 | OMO `adapterVersion: 2` in this repo |
|---|---|---|---|
| `initialize` shape | `{ protocolVersion: 1, clientCapabilities, clientInfo }` | `{ protocolVersion: 2, capabilities, info }` | Unchanged; the wrapper picks the shape from `protocolVersion`. |
| Prompt call | `session/prompt` returns a terminal `stopReason`. | `session/prompt` returns an insertion `{ messageId }`; foreground and final state arrive later via `session/update` lifecycle events. | `run`/`followUp` hide this split and resolve only to final assistant text. |
| Streaming | `agent_message_chunk { content: { type: text } }` accumulates into `turn.text`; chunk events forward as `emit({ type: "text", text })`. | Buffer updates until the insertion `messageId` is known. Inside the matching foreground interval, aggregate new assistant messages by ID and produce the final text in first-seen message order, even if chunks interleave. | `emit` displays deltas in arrival order; it is not the ordered final answer or a completion signal. |
| Completion | `stopReason: "end_turn"` with nonempty trimmed text. | Terminal `idle` with `stopReason: "end_turn"` after the matching insertion/running interval, with nonempty trimmed text. | `{ status: "completed", finalResponse }`; blank or whitespace-only is `child-prompt-failed`. |
| Cancel | `session/cancel` is a notification; the original prompt must ultimately answer `cancelled` after aborting. | Before insertion, the original `session/prompt` request itself rejects with `-32800`; the wrapper never sends `$/cancel_request`. After insertion, cancel sends `session/cancel` (notification); only the active turn's terminal `idle` counts. | `abort`/`dispose` plus owned-process cleanup; unconfirmed remote cancellation is reported, not hidden (see §6). |
| Close | Send [`session/close`](https://agentclientprotocol.com/protocol/v1/session-setup#closing-active-sessions) only if the agent advertises `sessionCapabilities.close`. | Send [`session/close`](https://agentclientprotocol.com/protocol/v2/session-setup#closing-active-sessions) for an allocated ordinary session. | Try once within the request timeout before ending the transport and reaping the process. `-32002` during close means the session is already inactive, not an unsuccessful close. |
| Follow-up | A later `session/prompt` is a new turn, not a steered turn. | Same; insertion receipts never prove completion. | `followUp` starts a genuinely new turn under the same task id with a new epoch once the prior turn settled. |

OMO creates an ordinary ACP session as the Client. It does not dispatch to an agent-owned [v2 child session](https://agentclientprotocol.com/protocol/v2/subagents), whose allowed client operations differ.

In [v2](https://agentclientprotocol.com/protocol/v2/prompt-lifecycle), an omitted or `null` `background` field means unknown, not empty. The adapter can collect attributable foreground text without that snapshot, but refuses known background conflicts, unsolicited user messages, stale assistant IDs, and rewrites of previously streamed text. These attribution limits do not mean the peer violated ACP. An insertion receipt or a successfully ended foreground turn is not proof that the session is quiescent.

**Tool events.** In the active, matching ACP v1 prompt, `tool_call` and `tool_call_update` notifications can produce `emit({ type: "tool", toolCallId, name?, title?, kind?, status?, summary? })`. `toolCallId` is an opaque, adapter-generated ASCII token: stable for updates to one call within the prompt, and distinct across prompts. The peer ID is used only for private correlation. A reported `name` is accepted only as a safe ASCII tool identifier (at most 64 characters, starting with a letter); credential-shaped names are omitted. `title` is retained only when it spells an accepted name or standard ACP kind, or as the fixed action label below.

For unnamed tools, an allowlisted title prefix can supply a generic `name` and `title`: `read` / `Reading`, `write` / `Writing`, `edit` / `Editing`, `search` / `Searching`, `run` / `Running`, or `fetch` / `Fetching`. The rest of the peer's title is discarded. These are action labels, not tool identifiers advertised by the peer. A safe reported name takes precedence, and a conflicting specific ACP `kind` suppresses the generic label. The adapter never infers or rewrites `kind`.

`status` is one of `pending`, `in_progress`, `completed`, or `failed` when reported. Sparse updates carry forward previously observed fields. The first terminal status is final; a later statusless or same-status update may fill a missing summary, but cannot replace it. The summary counts recognized content types from at most the first 64 items. For the supported vendor profiles, a terminal event may also carry `resultText`, the redacted structured text preview described above. Duplicate projections are suppressed, with at most 256 tool events per prompt. No peer `rawInput`, `rawOutput`, paths, or arguments are copied. Setup, other sessions, cancelled or completed turns, and v2 produce no tool events.

## 6. Permissions, cancellation, uncertainty, and no impersonation

**Permissions.** `defineAcpAdapter` denies `session/request_permission` by default (`permissionPolicy: "deny"`). A trusted wrapper can explicitly opt in to `"auto-approve"` to select the peer's advertised `allow_once`, or to `"always-approve"` to prefer `allow_always` and fall back to `allow_once` when no standing option is advertised. Both opt-ins apply only to well-formed requests for the matching session during an active ACP v1 prompt. Probes, other sessions, requests outside the prompt (including during cancellation), and ACP v2 requests remain unapproved. A denied request attributable to the task is reported as `ACP_PERMISSION_DENIED`.

A peer can persist an `allow_always` grant beyond this prompt or even beyond an adapter policy change. To revoke a persisted grant, use the vendor's own controls. The wrapper does not modify vendor permission files or advertise a filesystem or terminal relay. Vendor-local permissions and sandbox rules still apply, and the OMO bridge still refuses scoped tools and explicit native permission overrides it cannot enforce.

**Cancellation and uncertainty.** Cancelling or timing out a turn sends `session/cancel`, waits up to `requestTimeoutMs` for the terminal receipt, then tries formal close when applicable and reaps the owned subprocess:

- confirmed prompt cancellation → error code `ACP_CANCELLED`;
- confirmed timeout + cancelled → `ACP_TURN_TIMEOUT`;
- anything else (no ack, wrong reason, transport loss) → `ACP_CANCEL_UNCONFIRMED` with the message `ACP cancellation unconfirmed; external effects may be uncertain`.

Native `task_output` separately reports an unconfirmed prompt cancellation, an unconfirmed attempted session close, or unconfirmed local reaping. A failed close does not erase an earlier cancellation acknowledgement or replace a primary error. Local process exit is not a remote close receipt; neither result implies rollback. Never label cancellation as pause.

**No provider-client impersonation.** The wrapper identifies itself as `omo-external-subagents`, negotiates only the configured wire version, selects only options advertised in the current session reply (re-read after each accepted change; grouped selects and booleans validated, not just flat selects), and delivers role instructions only through an advertised channel (standard `systemPrompt` or, for the matching backend, its documented vendor append extension). It does not mimic an editor client, does not promise any particular provider model, and does not present adapter-selected names, tier metadata, or SDK stats as the effective model, usage, or cost. `effectiveModel()` stays `undefined`; run stats stay `unavailable` until a real metered path exists.

## 7. Opt-in commands (correct invocations)

Run from the repository root. Default fixture tests need no vendor binary, account, or network turn. Every live or staged check is an explicit opt-in.

```sh
# Default suite: deterministic fixture peers only, no vendor install or account.
bun test ./extensions
```

```sh
# Stage an isolated overlay of the pinned OMO package (refuses wrong version/hash).
bun extensions/external-subagents/stage.js /absolute/path/to/omo-ai /absolute/new/overlay

# Run the shipped integration tests against the pinned Native package.
OMO_EXTERNAL_SUBAGENTS_TEST_SOURCE=/absolute/path/to/omo-ai \
  bun test ./extensions/external-subagents
```

An overlay cache should include `await getOverlayPatchFingerprint()` from `stage.js` in its key, alongside its source-package identity. The fingerprint covers `stage.js` and the bytes of every bridge file that `stageOverlay` copies: `runtime.js`, `external-subagents-child.js`, `external-subagents-tool-progress.js`, and `external-subagents-transcript.js`. It is independent of checkout paths and mtimes; changes to docs or to the separately loaded `acp/adapter.js` do not invalidate the overlay. A cache hit does not rerun staging's Native version and task-bundle hash checks, so the fingerprint does not replace the source-package part of the key.

Launchers that already key on `stage.js` separately can instead use `await stageRuntimeHash(bridgePath)` for the runtime part. Pass an absolute path to the bridge source file, normally `runtime.js`. Tests can pass a differently named fixture file; the same three named leaves must be present beside it. Unlisted files are ignored and a missing listed file rejects the hash. The launcher can inject its own hash function in tests that do not create the staged dependencies.

The historical handshake, live smoke, and RPC probes cited as evidence below were run in a maintainer worktree and are not shipped. To check a configured peer without a model turn, use [`/acp-health <role> --json`](#11d-rpc-exact-event-schema-and-correlation). The bundled tests use local fixtures; they do not prove vendor authentication, entitlement, or billing behavior.

## 8. Explicit parity limits (what truthful wrappers refuse)

| Native need | Wrapper behavior |
|---|---|
| Pause / hold / resume a live turn (`runPause`, `holdInput`, `resumeForRun`) | Unsupported on both contracts. Held admission throws; a parent Stop does not pause the external operation. |
| Restore or reattach after restart | Denied as unrecoverable (`respawn_failed`). `session/resume`, `session/load`, and thread reopen recover conversation history only, not the running operation, lease, epoch, or pending-tool state. A stored task or session id is not a reattachment handle. |
| Replay an uncertain prompt | Never automatic. Idempotency keys dedup message insertion while retained, not filesystem, shell, network, or billing effects. |
| Native retries and DAG recovery | External tasks are excluded from automatic infra-retry. Explicit `workflow retry` is a fresh execution with a new task id, not continuation or proof that replay is safe. |
| Workpool workers | Refused pre-admission (`policy_denied`). Team assembly is out of scope. |
| Tool-scope / permission enforcement | Refused at planning before adapter load. Instruction text is not an allowlist, denylist, sandbox, or approval gate. |
| Live input without a proven path | Refused with `not_continuable` before native queue admission, so refused input is never queued and the adapter observes nothing. Applies to v1 without `send`, terminal residents without `followUp`, and queued tasks with no live handle. |
| Model, usage, cost accounting | `effectiveModel()` is `undefined`; token and cost status are `unavailable`. Do not synthesize transcripts, tool events, or provider metrics from progress events. |
| Outcome completeness | Final-looking text is not completion. Only the version-correct terminal observation plus nonempty text completes `waitForOutcome`. Transport failure, insertion receipts, acks, `close` results, and cancelled status never count as success. |

## 9. Version gate and platforms actually probed

- npm `omo-ai` **5.1.99**, task-bundle SHA-256 `3c07589c10f123b7a75ed190390454c60ab9c2e6af6cf814492d6f55ecce9a6a` (checked by `stage.js` before copying). The standalone executable is not a source package.
- Pinned extension suite: **177 pass, 0 fail**, plus **14** isolated staged RPC checks (including real native DAG cancellation) at the plan checkpoint; syntax and diff checks clean; installed bundle hash unchanged.
- ACP observations dated 2026-12-01, Linux x86-64, no paid or authenticated model turns:
  - first-party server 1.5.20 (clean-home `initialize` + `session/new` without credentials; proposing wire 2 negotiated down to wire 1; empty-session close/resume/load succeeded; literal `session/steer` and `session/pause` returned method-not-found for those names only);
  - third-party Codex adapter 2.12.1 with provider CLI 0.172.0 (both wire versions negotiated; both `session/new` calls reached an authentication gate without sending a prompt);
  - community Claude adapter 0.113.0 with CLI 2.1.332 (bundled CLI 2.1.331 without the executable override; both wire versions allocated empty sessions with unauthenticated status; idle steering probe returned no-running-turn without sending a prompt; no live injection tested).
- These are probed platforms, not a support claim. Other versions, accounts, CLIs, transports (for example WebSocket app-server access), and operating systems need their own handshake and authenticated acceptance before any deployment relies on them.

## 10. What was observed, what is fixture, what is still missing

- **Handshake-only vendor observations.** Clean-home `initialize`, capability advertisement, empty `session/new`, empty-session close/resume/load, config-option shape validation, and unauthenticated/auth-gated statuses. They prove allocation and request shape only. They do not prove model execution, entitlement, billing, streaming, tool use, approval behavior, live steering, cancellation of real work, pause, restart, lease/epoch fencing, sandboxing, or cost accounting.
- **Deterministic fixtures.** `acp/adapter.test.js`, `acp/stdio.test.js`, and `acp/adapter.integration.test.js` run a local scripted peer in the same process harness plus the OMO bridge lifecycle. They prove the per-version state machine, output limits, option validation, permission denial, cancel acknowledgement handling (including `ACP_CANCEL_UNCONFIRMED`), follow-up routing, and cleanup of the owned process. They prove nothing about any vendor binary.
- **Missing live authentication.** No backend has a credentialed end-to-end turn in this repo: actual model and level used versus advertised, real prompt events and terminal `stopReason` completeness, tool calls with allow/deny (including nested calls), cancel of real work with process cleanup, ordered live input with effect identity, post-completion follow-up, cross-process reload with nonempty history and settings, transport and process-failure recovery, owner/epoch/lease fencing, parent hold/input cutoffs, and native policy enforcement at every tool boundary. Each needs a separately authorized, cost-bounded fixture with deterministic gates. Do not replay persisted prompts or consume ambient credentials to reach it.

## 11. Health command (`/acp-health` adoption guide)

One command over native extension command dispatch. It does not register a model or a model-visible tool, does not change installed configuration, and never grants or bypasses permissions. AGY jobs keep the full access permitted by the operator's explicitly selected AGY configuration; the health command neither widens nor narrows that configuration.

### 11a. Opt in at launch

The command is not loaded by default. Pass it explicitly with `--extension` and point `OMO_EXTERNAL_SUBAGENTS_MANIFEST` at the same manifest used for real tasks:

```sh
export OMO_EXTERNAL_SUBAGENTS_MANIFEST=/absolute/path/adapters.json
bun /absolute/path/to/omo-ai/bin/omo.js --extension /absolute/path/to/omo-native-extensions/extensions/external-subagents/health-command.js
```

RPC uses the same flag:

```sh
bun /absolute/path/to/omo-ai/bin/omo.js --mode rpc --extension /absolute/path/to/omo-native-extensions/extensions/external-subagents/health-command.js
```

There is no background watcher, automatic polling, or startup probe. Health runs only when you invoke `/acp-health`. An `open_session` caller `env` value for `OMO_EXTERNAL_SUBAGENTS_MANIFEST` overrides the process value for that session only; otherwise the process (host) manifest applies. A session opened without that override falls back to the host manifest, so the same role name can report `unknown_role` there while it probes normally in the overridden session.

### 11b. Adapter export: add `probe`

New adapters destructure `probe` alongside `adapterVersion` and `open`:

```js
import { defineAcpAdapter } from "/absolute/path/to/omo-native-extensions/extensions/external-subagents/acp/adapter.js";

export const { adapterVersion, open, probe } = defineAcpAdapter({
  command: "/absolute/path/to/agy",
  args: ["acp", "--stdio", "--disable-telemetry"],
  backend: "agy",
  protocolVersion: 1,
  options: {},
  env: {},
});
```

Older adapters keep their existing export and keep running tasks unchanged:

```js
export const { adapterVersion, open } = defineAcpAdapter({
  command: "/absolute/path/to/agy",
  args: ["acp", "--stdio", "--disable-telemetry"],
  backend: "agy",
  protocolVersion: 1,
});
```

Health never launches an adapter without `probe`. A legacy module without a `probe` function is reported as `unsupported`, not opened, and no child process is spawned for it.

### 11c. TUI: picker, result, refresh

```text
/acp-health
/acp-health external-agy
/acp-health external-agy --verify
/acp-health --verify
```

- Bare `/acp-health` shows `ACP health: select role` with the manifest role names only. Cancelling the picker starts no adapter and sends no prompt.
- A named role skips the picker and probes that role once.
- The result screen is titled `ACP health: <role>` and lists `Status | Auth | Verify`, `Configured | Selected | Match`, one `Model: <label> (<id>)` line per advertised choice (or `Models: unknown`), plus `Refresh` and `Dismiss`.
- `Refresh` re-probes the same role with `verify: false`, even when the first probe used `--verify`. `Dismiss` exits without running anything further.
- `--verify` in TUI without a role asks the picker first, then verifies exactly the chosen role once. Later refreshes do not repeat the model turn.
- Non-JSON use outside TUI returns `interactive_ui_required` without starting an adapter.

### 11d. RPC: exact event, schema, and correlation

```text
/acp-health external-agy --json
/acp-health --json
/acp-health external-agy --json --verify
```

- `--json` is required on RPC. It never shows a picker and never asks an interactive question.
- The result is one matching health notification plus the normal prompt response. Call `get_commands` first to confirm `acp-health` is listed, then issue one `/acp-health` prompt at a time and look for an `extension_ui_request` notification with the prefix below between your `prompt` send and its matching `response`. Do not match the notify event's own `id` to the prompt `id`: they differ, so concurrent prompts would overlap windows.

```json
{
  "id": "health",
  "type": "prompt",
  "sessionId": "<session>",
  "message": "/acp-health external-agy --json"
}
```

Abbreviated result event:

```json
{
  "id": "<notify-id>",
  "type": "extension_ui_request",
  "method": "notify",
  "message": "ACP_HEALTH {\"results\": [{\"role\": \"external-agy\"}]}"
}
```

The prompt above uses `"id": "health"`; the notify event carries its own `"id"` (`"<notify-id>"`). The two ids differ by design.

- In JSON mode, `message` starts with `ACP_HEALTH ` followed by `{ "results": [...] }` or a command error: `invalid_arguments`, `verify_requires_role`, `manifest_unavailable`, or `unknown_role`. An explicit role is required only with `--verify`. Plain `--json` without a role checks every manifest role sequentially; a named role checks only that role.
- The check adds no conversation messages and emits no host `agent_start`, `turn_start`, or `message_start` event.
- Reports project only the documented fields, not raw peer errors, credentials, or prompt content. Model IDs and labels come from the peer; the command strips control characters, redacts recognized absolute paths and URLs, and caps each text field at 160 characters. This filtering is not a general secret scrubber. `errorCode` is a safe integer, `ACP_CANCELLED`, `ACP_TURN_TIMEOUT`, `ACP_CANCEL_UNCONFIRMED`, or `null`.

Example `results[0]` shape:

```json
{
  "role": "external-agy",
  "status": "ready",
  "backend": "agy",
  "requestedProtocol": 1,
  "negotiatedProtocol": 1,
  "stage": "ready",
  "auth": "unknown",
  "model": {
    "configured": "fixture-model",
    "selected": "fixture-model",
    "match": "advertised",
    "choices": [{ "id": "fixture-model", "label": "Fixture" }]
  },
  "verification": "not_run",
  "errorCode": null
}
```

### 11e. Status distinctions

- `status`: `ready` (reached `ready`), `auth_required` (peer answered `-32000`), `unavailable` (stopped at `initialize`, `session`, `options`, `verify`, or `cleanup`, including a configured-model mismatch), `unsupported` (legacy adapter without `probe`).
- `auth`: `required` only on `-32000`; otherwise `unknown`. `unknown` is not proof of anonymous access.
- `stage`: where the default check stopped: `initialize`, `session`, `options`, `ready`, `verify`, or `cleanup`. A configured model whose ID is absent or differs from the server-reported `currentValue` stops at `options` as `unavailable`, even when that ID appears in the advertised choices.
- `model.match`: `advertised` (configured ID is in the current advertised choices), `not_advertised`, `not_configured` (no configured model value), or `unknown` (no advertised option observed). `model.selected` is only the server `currentValue` from the final config options, or `null`; it is never inferred from `configured`.
- `verification`: `not_run` (default), `passed` (exact nonce echo), or `failed`.
- Profile and model advertisement do not prove execution identity. An advertised choice, a matching `configured` ID, or a peer-reported `selected` value describes what the server advertised in this session only. It does not prove which model, profile, entitlement, or billing path a real turn would use, and a passing preflight does not prove the selected AGY profile or tool policy.

### 11f. Default runs no prompt; `--verify` can spend one model turn

- Default (`verify: false`) opens a fresh ACP session (`initialize`, empty `session/new`, option validation), then follows the same formal close and transport cleanup path as the adapter. It never calls `authenticate` or sends `session/prompt`.
- After preflight succeeds, `--verify` sends one bounded model prompt to that session: `Do not use tools. Reply with exactly: <16-hex-char nonce>`. It passes only if the turn completes with an exact trimmed echo. A response mismatch, error, or cancellation fails verification; if preflight fails, verification does not run. The instruction not to use tools is not a sandbox or an override of vendor-local policy.
- `--verify` needs explicit authorization and may incur provider charges on a live backend. It is never used implicitly: RPC `--json --verify` without exactly one named role returns `verify_requires_role` and launches zero adapters, and TUI `Refresh` never repeats the verified turn.
- The health command never grants AGY permissions. The probe answers `session/request_permission` with `cancelled`, inherits only the wrapper's filtered environment plus your explicit `env` overlay, and adds no approval-bypass flags or credential variables. To preserve full file, network, or tool access for real AGY work, deliberately choose the AGY configuration that allows it (your AGY profile/config selection and its own server-side policy); host permission inheritance or an automatic bypass does not grant it, and health does not change it.

### 11g. No-live-credentials check (fixture only)

No vendor binary, account, or network turn is needed. Placeholders in `<angle brackets>` are caller inputs:

```sh
# Deterministic fixture peers only: adapter, stdio, bridge, and health-command cases.
bun test ./extensions
```

```sh
# Fixture health-command cases only (includes the fixture verify/no-verify paths).
bun test ./extensions/external-subagents/health-command.test.js
```

The historical staged entrypoint probe (not shipped) used a synthetic peer to check one `session/new`, zero `session/prompt` calls, and no assistant or turn events. The fixture `passed` results prove the `verify` plumbing only; they prove nothing about any vendor binary, model, entitlement, or charge.

Primary sources: ACP [session-setup](https://agentclientprotocol.com/protocol/session-setup), [session-config-options](https://agentclientprotocol.com/protocol/session-config-options), [prompt-turn](https://agentclientprotocol.com/protocol/prompt-turn), [tool-calls](https://agentclientprotocol.com/protocol/tool-calls), [v2 initialization](https://agentclientprotocol.com/protocol/v2/initialization), [v2 prompt-lifecycle](https://agentclientprotocol.com/protocol/v2/prompt-lifecycle), [v2 session-setup](https://agentclientprotocol.com/protocol/v2/session-setup), [v2 subagents](https://agentclientprotocol.com/protocol/v2/subagents), [v2 overview](https://agentclientprotocol.com/protocol/v2/overview); vendor and adapter docs linked from `ACP-CAPABILITIES.md` §0–§7.

## 12. Failure and manual recovery (what the parent model acts on)

Classified ACP task failures reach the parent as one stored, sanitized message — native keeps no retry, no credential guess, and no model fallback on this path (see `stage.js` external branch):

```text
[ACP_AUTH_REQUIRED] backend=agy stage=session: Check authentication for the external backend agy: this backend requires its own provider credentials and OMO login does not apply.
```

Shape: `[CODE] backend=<generic|agy|codex|claude|qoder|codebuddy> stage=<initialize|session|options|prompt|verify|cleanup|steering>: <fixed safe detail>`. An unlisted value still falls back to `generic`, so a typo degrades the label, never the behavior. Detail is capped at 500 characters and never contains peer text, stderr, config values, paths, or partial output.

### 12a. Diagnose without spending a turn

1. Read the stored message via native `task_output` for the failed task. Actual delivery to the parent can be held (for example under pause) and honors ownership and delivery rules, but the stored `error_message` remains queryable even when the parent turn cannot auto-start.
2. Probe the same role without a model turn: `/acp-health <role> --json` (see §11d). It returns `status | auth | stage`, `errorCode`, and the model block — no `authenticate`, no `session/prompt`.
3. A classified terminal failure removes the continue hint. `task_send` into that failed session is refused, and dependent DAG nodes are skipped instead of consuming partial output. Live steering has a separate injection receipt: it does not complete the underlying turn.

### 12b. Stable codes (from `acp/errors.js`)

| Code | Meaning | `errorCode` in health |
|---|---|---|
| `ACP_AUTH_REQUIRED` | Peer answered `-32000` at any stage: the external backend needs its own provider credentials. | `-32000`, `auth: required`, `status: auth_required` |
| `ACP_START_FAILED` | The configured executable could not be spawned. | `null`, `stage` where it stopped |
| `ACP_TRANSPORT_LOST` | Transport closed or the backend process exited unexpectedly (includes v2 loss after a running update). | `null` |
| `ACP_REQUEST_TIMEOUT` | A short ACP RPC or write missed its request budget; ordinary prompt turns have no elapsed-time deadline by default. | `null` |
| `ACP_PROTOCOL_MISMATCH` | Negotiated protocol version differs from the requested wire version. | `null` |
| `ACP_PROTOCOL_ERROR` | Malformed or invalid protocol data. | `null` |
| `ACP_ATTRIBUTION_UNSUPPORTED` | The wrapper cannot safely assign v2 output or terminal state to the task's foreground turn. This can occur with conforming peers. | `null` |
| `ACP_RPC_ERROR` | Any other peer request error; the peer text is dropped. | the numeric peer code |
| `ACP_OPTION_REJECTED` | Option ID or value not advertised by this session; the configured value is not echoed. | `null` |
| `ACP_SETUP_FAILED` | Role instructions have no advertised delivery channel. | `null` |
| `ACP_TURN_FAILED` | Non-success terminal `stopReason` (only `end_turn` completes). | `null` |
| `ACP_EMPTY_OUTPUT` / `ACP_INVALID_OUTPUT` | Blank assistant text, or a session response that fails validation. | `null` |
| `ACP_MODEL_MISMATCH` | Backend selected a different model than configured; the run is refused, neither value echoed. | `null`, health `stage: options`, `status: unavailable` |
| `ACP_STEERING_FAILED` | Live input was not injected into the active turn. | `null` |
| `ACP_INVALID_STATE` | Session not in a state that allows the operation. | `null` |
| `ACP_CLEANUP_FAILED` | Cleanup-only failure (for example reaping failed with no root error). When a root error exists it keeps its code and only gains an uncertainty note. | `null` |
| `ACP_CANCELLED` / `ACP_TURN_TIMEOUT` | Confirmed remote cancellation / confirmed timeout-plus-cancel. | kept verbatim |
| `ACP_CANCEL_UNCONFIRMED` | No usable acknowledgement: `ACP cancellation unconfirmed; external effects may be uncertain`. Native renders it as `ACP cancellation was not confirmed by the agent; external effects may still have occurred.` | kept verbatim |
| `ACP_UNKNOWN` | Anything else; still bounded and sanitized. | `null` |

Health text fields are capped at 160 characters with paths/URLs redacted (hygiene, not a secret scrubber) and at most 256 model choices.

### 12c. External auth is not OMO credentials

- `ACP_AUTH_REQUIRED` names the external `backend` (for example `agy`), never OMO login. Fix it outside the wrapper: the provider account, the adapter's own credential selection (for example which CLI the adapter shells out to), or the operator-chosen AGY profile/config — not the OMO model, registry, or login.
- Health never calls `authenticate` and never spends a turn by default; `--verify` needs explicit authorization and may be billed. A fixture `passed` proves only the echo plumbing.
- `auth: unknown` is not proof of anonymous access. A `session/new` that allocates while reporting unauthenticated status proves allocation only, not model invocation, entitlement, or billing (see §10).

### 12d. Safe manual recovery

1. Fix the cause outside the wrapper (provider auth, configured model/options, executable path, or protocol version), then re-probe with `/acp-health <role> --json` until `status: ready`. `ready` is preflight only — it never proves a turn will succeed. Closing an auth failure additionally needs the provider-side credential fix, confirmed by a fresh preflight and, only with explicit authorization, a consented `--verify` turn (see §11f).
2. Inspect side effects first when the code is `ACP_CANCEL_UNCONFIRMED`, `ACP_TURN_TIMEOUT`, or `ACP_TRANSPORT_LOST`: cancellation, timeout, and process loss are never proof that nothing ran. Check the workspace, the provider side, and billing before doing anything else.
3. Start a fresh task; never resume, replay, or `task_send` into the failed session. Explicit `workflow retry` is a new task id, not continuation, and external tasks are excluded from automatic infra-retry. Restore/reattach is refused as `respawn_failed`.
4. Never add login, fallback, paid preflight, retry, approval-bypass flags, or credential variables to work around a failure, and never widen or narrow the operator-selected AGY permission posture: health answers `session/request_permission` with `cancelled` and changes nothing, so full file/network/tool access stays exactly what the operator's AGY configuration allows (see §6, §11f).

### 12e. Historical staged proof (fixture only, no vendor)

The maintainer probe (not shipped) ran against an isolated overlay of the unmodified 5.1.84 package, a deterministic synthetic peer, and a local fake parent provider (`fixture-base` on 127.0.0.1 — no vendor binary, account, or charge). The public test commands are in §7.

The probe checks persisted `[ACP_AUTH_REQUIRED]` in the task record and `task_output`, and captures the same code and task ID in the local parent provider's actual HTTP input. Failed tasks have no final response, no model fallback, and no `task_send` continuation hint; an attempted continuation is refused without a new prompt. The dependent DAG node is skipped. The peer also verifies that an unadvertised model fails before prompt submission and that a v2 disconnect after insertion is reported as transport loss, not a completed answer or timeout. Per-variant request counts check for unintended retries, and a synthetic credential sentinel checks that raw errors are not leaked.
