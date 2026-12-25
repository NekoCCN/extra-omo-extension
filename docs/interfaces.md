# Extension commands

The stock extension RPC smoke target is **OmO Native 5.1.164**. The
[staged ACP runner](../extensions/external-subagents/README.md) also requires
matching Task and memory bundles from **5.1.164** or **5.1.108**. The original interfaces were tested on **5.1.84**, and
`prompts` was first verified on **5.1.99**. The menus run inside OmO itself;
no terminal multiplexer is required.

| Command | OmO TUI | RPC and CLI |
| --- | --- | --- |
| `mode` | Pick the current session's mode | Show or change `omo`, `standard`, `bot`, `senpi`, or `chat` |
| `session-memory` | Text only; no menu | [Pause, resume or query one session](#session-memory) on the staged host |
| `prompts` | Search and manage saved prompts and choose when they apply | Native RPC and `omo-ext`: list, read, add, update, or remove prompts |
| `auto-compact` | Inspect usage and preview a model's reserve boundary | Show, preview, set, or remove the user override |
| `subagent-model` | Create and search native routes; edit per-role/category ACP bindings, ACP Thinking, and managed direct defaults (surfaces disabled backends and blocks new bindings to them) | Create, list, show, probe ACP bindings, or apply a confirmed edit |
| `acp-model` | Open a first-screen searchable cross-backend `模型列表` (with exact one-shot dispatch refs), manage manifest ACP backends, browse per-role advertised models (including read-only), confirm direct-role defaults, toggle backend enablement, and run preflight or confirmed verify | List backends, catalogue or inspect advertised models with `ref`/`selectable`/`reason`, preflight or verify one role, set/clear direct-role defaults, and enable/disable backends; also registers the read-only `acp_models` tool |
| `agent-detail` | Open task details from a native Agent link or `/actions` | Read a known task's status from its owning session; no transcript or output |
| `actions` | Open the keyboard-friendly sidebar action picker | Report available actions and their machine equivalents |
| `background` | Inspect jobs and monitors, with previews where available | Read this session's job and monitor IDs, states, and counts; no screen text or logs |

The existing `herdr-status` plugin is unchanged and is not part of this
command interface. The ACP extension is listed in `package.json` and
registers `/acp-model` plus the read-only [`acp_models`](#read-only-discovery-tool-acp_models)
discovery tool (no model prompts, no main `/model` registration). The ACP
runtime bridge is opt-in; normal package installation does not patch the OmO
runtime.

## Session memory

Use `/session-memory off` in the target conversation between turns. Check `/session-memory status` before sending sensitive text; `/session-memory on` resumes future memory work. The switch belongs to the session journal, not the workspace. Two sessions in one host can differ.

For Native multi-session RPC, use the **route handle** returned by `open_session` in the outer envelope, never a target ID inside `data`:

```json
{"type":"extension_request","id":"pause","sessionId":"ROUTE","name":"session-memory","data":{"action":"off"}}
```

`action` accepts `off`, `on` or `status`. A successful pause returns `paused: true` and the journal's session ID. The Web command relay also accepts `/session-memory off`; machine clients can use `/session-memory --json {"action":"status"}` for an `OMO_EXT_V1` receipt. Treat errors and missing receipts as **unconfirmed**, not paused. `paused: false` only means the gate is open, not that the memory repository is healthy.

Load the Extra extension **and** start the matching [staged Native 5.1.164 copy](../extensions/external-subagents/README.md). A stock or unpatched host cannot enforce the switch. Installing the package alone does not change the host. Reopening the journal outside this runtime does not enforce the pause either.

This pauses Native's long-term memory injection, recall and collection for subsequent turns. The memory tool may still be listed but is blocked. It does not delete earlier memories, cancel work already started, remove past messages or disable repository sync, ordinary files, tools or logging. The model still sees conversation history. Forks with new session IDs do not inherit the switch. After resuming, a new message or answer may quote earlier content and become eligible for memory. Use a separate conversation if that matters.

In this staged runtime, Reflection and Dream use the filtered memory path from the first turn, even for sessions that never pause. They cannot reuse a raw parent journal via `--fork`: a queued worker could otherwise read messages added after `off`. 5.1.164 has no memory fork route; the 5.1.108 adapter disables both parent getters. Ordinary Task forks are unchanged.

## Plain CLI

From a checkout with `bun install` completed:

```sh
node bin/omo-ext.js mode
node bin/omo-ext.js auto-compact --data '{"action":"preview","percent":45}'
node bin/omo-ext.js subagent-model --data '{"kind":"external"}'
node bin/omo-ext.js acp-model --data '{"action":"list"}'
node bin/omo-ext.js acp-model --data '{"action":"models"}' --json
node bin/omo-ext.js acp-model --data '{"action":"health","role":"external-example"}' --json
```

Default output is plain
human-readable text; errors go to stderr. `--json` prints a single versioned
result on stdout, including on failure. `--pretty` selects indented JSON. The
exit status is `0` for success, `1` for command failures, and `2` for invalid
CLI arguments. A health or catalogue request can succeed while reporting an
unavailable backend in its result.

The CLI starts a native RPC host for one operation. It uses `omo` on `PATH`
unless you set `--omo <executable-or-js-entrypoint>`. Use `--cwd` to select a
project and `--timeout` to change the 30-second deadline. The host is
ephemeral by default. **Never** pass the session file of a running OmO
instance to `--session`. For live state, send RPC to the existing host.
`--session <inactive-file>` lets you reopen a saved session, for example to
read a previously chosen mode. A mode set in an ephemeral process is not a
global default. The CLI verifies that the path is a regular file, not that
no other process has opened it; checking that the session is inactive is
the caller's responsibility.

## Native RPC

First send `{"type":"get_commands","id":"discover"}` and check that the
requested extension command is present. Then send the slash command via
`prompt` on the same connection, with a JSON object after `--json`:

```json
{"type":"prompt","id":"mode","message":"/mode --json {\"value\":\"standard\"}"}
```

Match the `notify` method of `extension_ui_request` and parse the part of
`message` after `OMO_EXT_V1 ` as JSON. Wait for the matching RPC response as
well; RPC `success:true` by itself does not mean the operation succeeded.

```json
{"version":1,"command":"mode","ok":true,"result":{"mode":"standard","previous":"omo","changed":true}}
```

An operation failure has `ok:false` and `error:{code,message}`. The request
must be an object (maximum 64 KiB); unknown fields fail. No picker or
approval dialog opens. Default queries do not invoke a model. The sole
inference opt-in is `verify:true` with `confirm:true` for a named role on
`/acp-model`.

## Restricted session modes

The five choices are `omo`, `standard`, `bot`, `senpi`, and `chat`. All
five switch live in a normal session. Dedicated restricted launches via
`omo-session --session-mode <mode>` (or `omo --session-mode <mode>` when
using the integrated local launcher) remain available for process-level
isolation: close the conversation's current instance first and pass its
file with `--session <inactive-file>`. Add `--mode rpc` for stdio RPC.

| Mode | Agent tools | Startup |
| --- | --- | --- |
| `senpi` (live) | Stock coding tools with shell and editing, without OmO task, ACP or memory tools | Approximates the dedicated launch; loaded extensions stay loaded |
| `senpi` (dedicated) | Same stock surface | No MCP, Skills, command hooks or rule hooks |
| `chat` (live) | Read/search/question tools only; direct shell input is refused | Approximates the dedicated launch; loaded extensions stay loaded |
| `chat` (dedicated) | Same read/search/question ceiling | Same isolation as dedicated `senpi` |

The live profiles compose instructions separately from tool selection. `omo`
keeps the planning checkpoint. `standard` retains the full tool set without
the stock planning script. `bot` keeps dispatch guidance. `bot`, `senpi` and
`chat` omit recognized bundled skill listings and unused terminal instructions.
Custom system prompts, unknown Native variants and user rules take precedence.
In particular, a user's own instructions can still request a specific workflow.

Profiles are rendered per turn, not appended to the transcript. Standard and
the lean profiles keep a short skill index with source locations. Naming a
listed skill restores its full available description; the skill file remains
the source of truth. Mandatory hints are not abbreviated. For OpenAI-style
function requests, only recognized stock descriptions are shortened. Argument
schemas, tool IDs and the host registry are unchanged. In chat-completions
system messages, large standalone MCP JSON examples can be deferred until
the server is named or its tool is visible. Other server instructions stay.

On hosts that put Bash behind `eval`, live `senpi` exposes `senpi_shell` for
foreground commands using the native executor, not the general eval interface.
Live `senpi` and `chat` select one question tool for the active model family.
Switching modes does not clear previous messages or pause memory collection.

Live `senpi`/`chat` narrow the model-facing tool set and fence model calls;
they do not unload already-registered extensions or background effects.
Use a dedicated launch when that isolation matters.

The CLI still accepts the retired launch arguments `pure` and `purechat` for
`senpi` and `chat`. Legacy `liner` retains its old no-eval, no-task ceiling
with native MCP and skills. These arguments are not selectable mode values.

These dedicated launches bypass the ACP overlay and automatic user extensions.
OmO's optional plugin is disabled, including its task engine and bundled
integrations. Hook-free launches also skip project settings that could re-enable
hooks and use a private copy of startup settings; changes to that copy are not
saved to your original configuration. This is a session policy, not an OS sandbox.

`/mode --json {"value":"chat"}` from a normal session switches live and
augments the receipt in `result` with `changed:true`. From a dedicated
restricted launch it returns `restartRequired:true` with the unchanged
mode; reopen normally (without `--session-mode`), then use `/mode`.

## Prompt library

Open `/prompts` to search your library or add, edit, rename, enable,
disable, or delete a prompt in the native TUI. The library is shared by sessions under the same
agent home (`prompts.json`), not by Git repositories. A new prompt is
saved disabled. Disabling it keeps its text and schedule; deleting it
removes the entry and requires confirmation.

`start-and-compact` is the default schedule. It applies on the first
normal prompt turn of a conversation and the first normal prompt turn
after each successful compaction. `always` applies on every normal
prompt turn. No extra turn is started, and workers and background
delivery turns do not receive these prompts.

The prompt library does not manage the built-in planner. The independent
`planning-guide` extension still provides planning guidance in OmO mode.
Switching modes does not change your saved prompt entries or schedules.

The extension appends enabled text to the host's system prompt. It does
not alter `AGENTS.md`, grant permissions, or send a model request to
manage the library. Store only text you intend to send to your model.

For RPC, use `/prompts --json` followed by one of these JSON objects:

| Action | Example request |
| --- | --- |
| List names and modes | `{"action":"list"}` |
| Read the full text | `{"action":"get","name":"review"}` |
| Add a prompt | `{"action":"add","name":"review","text":"Lead with findings.","mode":"start-and-compact"}` |
| Enable or disable | `{"action":"update","name":"review","enabled":true}` |
| Edit text, rename, or change schedule | `{"action":"update","name":"review","mode":"always"}` |
| Delete | `{"action":"remove","name":"review","confirm":true}` |

For an update, supply at least one of `text`, `nextName`, `mode`, and
`enabled`.
The management interface does not invoke a model. The same request objects
work with the standalone CLI:

```sh
node bin/omo-ext.js prompts --data '{"action":"list"}' --json
```

## Configuration operations

- **Mode:** `{}` shows the current mode; `{"value":"standard"}` sets it.
  `omo` adds orchestration guidance. `standard` retains the same tools without
  the OmO mode prompt. Standard removes the known stock opener and fixed
  reporting cadence, retaining role hints for dispatch questions and the reload
  note for configuration questions. Tool contracts, explicit user prompts,
  project policy and authorization rules still apply. Previous Plan journal
  entries reopen as plain Standard; `collaboration` is no longer accepted.
  On stdio, use a durable session ID to persist settings before the first turn.
  The saved choice belongs to that session. A spawned session cannot change
  it. Bot narrows active tools, rejects late by-name calls outside its dispatch
  and inspection policy, and alone exposes `run_workflow` for native DAGs.
- **After compaction:** In `standard`, `omo` and `bot`, the live request can
  supplement the native summary with up to three omitted input excerpts,
  eight task IDs with recorded status, and six checklist items. These are
  historical clues, **not** instructions, proof of completion, or permission.
  Check current user limits, live tasks and artifacts before acting. The
  projection is rebuilt from the active branch on reopen, including a native
  deterministic fallback. The extension reads no raw session files or long-term
  memory. The last 512 entries must include the checkpoint and retained
  boundary; edited inputs and unverified RPC text are not restored. A session
  memory pause suppresses the supplement; resuming starts a new history
  window. Neither action removes ordinary Native history or changes what
  Native itself retains. Pinned profiles have no handoff overlay.
- **Compaction:** `{}` or `{"action":"show"}` reports the current model's
  user settings and token boundary. `preview` and `set` take an integer
  `percent`, from 20 to the model's adaptive baseline. `set` and `reset`
  require `confirm:true`. This never executes compaction. A saved override
  affects future turns after settings reload; project settings can win.
  Writes preserve the host's selected JSON/JSONC source and use the same
  locks as OmO Native 5.1.84. If another writer holds a lock, reopen the
  command and retry rather than editing around it.
- **Native model route:** `list` optionally filters by `kind:"native"`.
  `show` and `set` take `section:"agents"` or `"categories"` and `name`.
  `set` takes `field` (`model`, `reasoning`, or `description`), `value`,
  and `confirm:true`. Native model IDs must be available to OmO; Thinking
  must be valid for that model. The write is to user configuration and
  does not replace an effective project override.
- **Create a native role or category:** Select `＋ 新建角色或分类` in the
  unfiltered `/subagent-model` menu, or use the same request through CLI
  `--data` or RPC `--json`:

  ```json
  {"action":"create","section":"agents","name":"example-worker","description":"Example role","instructions":"Work on the assigned task.","confirm":true}
  ```

  `kind:"native"` is optional; use `section:"categories"` for a category.
  Names must be nonempty, have no leading or trailing whitespace, and
  contain no control characters or unsafe directional formatting. `description`,
  `instructions`, and `model` are optional. Instructions become `prompt`
  for roles and `prompt_append` for categories. A specified native `model`
  must be currently available; omitting it does not invent a fallback.
  The new route can appear as unavailable in doctor until a model is set
  or ACP is bound. Saving in the TUI does not open an ACP dialog: reopen
  `/subagent-model`, select the new route, and choose ACP binding. No
  backend is probed before selection.
  Create and ACP binding are separate writes. Restart the OMO host before
  using changed routes or bindings in Task/DAG.
- **ACP assignment for a role or category:** In `/subagent-model`, open a
  native route and select `管理 ACP 绑定` (shown as
  `管理 ACP 绑定 / ACP Thinking` on bound routes). `探测并选择 ACP 后端和模型`
  offers Thinking after you select an explicit model, if the adapter
  supports the override and reports choices for that model. For an existing
  explicit model, `探测并选择 ACP Thinking` opens the same model-specific
  picker. It distinguishes the saved override from what the adapter reports
  without the override. A vendor choice with the ID `default` is an
  explicit override, not the picker's `适配器默认` (no override). Use
  `恢复适配器默认 Thinking（保留模型，无需探测）` in the binding menu to clear
  only Thinking, even if discovery fails or no longer lists the saved ID.
  `清除 ACP 绑定` removes the entire binding and restores native routing.
  `只改原生 Thinking（清除 ACP 绑定后用）` edits only the native fallback.

  Machine requests identify the route by `section:"agents"` or
  `"categories"` and `name`. `probe` without `backend` or `model` checks
  the saved binding, including its saved Thinking. A `backend` alone
  probes that mapped adapter's default model. To preview a candidate,
  include `model` as an exact ACP model ID or `null` for the adapter's
  default model. The candidate uses the request's `backend` if present,
  otherwise the saved binding's backend, and does not apply saved Thinking.
  An unbound route requires an explicit `backend`. Probes don't save
  changes or send an inference request. The structured receipt keeps
  the probed `acpBinding`, the candidate's `savedAcpBinding` (`null` if
  unbound), and the adapter's optional `health.reasoning` report with
  `configured`, `selected`, `match`, and `choices` (`id` and `label`).
  `supportsReasoningOverride` reports whether the adapter opts in.

  `set` takes `field:"acpBinding"`, `confirm:true`, and a binding value:

  ```json
  {"action":"set","section":"agents","name":"example-worker","field":"acpBinding","value":{"backend":"external-example","model":"advertised-model-id","reasoning":"advertised-thinking-id"},"confirm":true}
  ```

  `reasoning` is optional. It must be an advertised ID for an explicit
  `model`; the adapter must confirm both before the manager saves the
  override. A failed confirmation does not save a fallback. Omit
  `reasoning` or set it to `null` while keeping the saved `backend` and
  `model` to remove the override without another probe. Use `model:null` for the
  adapter's default model, or `value:null` to clear the entire assignment.
  `/subagent-model` surfaces each backend's saved manifest enablement state
  (`acpBackendEnabled` in `list` and `show`, and `(已禁用)` in the TUI).
  Disabled backends are excluded from new binding choices in the TUI and
  rejected with `external_backend_disabled` on new or modified bindings in
  RPC/CLI, while existing bindings to a disabled backend stay inspectable and
  can still have their Thinking override or entire binding cleared (or be
  switched to an enabled backend).
  Per-role (`roleBindings`) and per-category (`categoryBindings`) bindings are
  independent of direct external role defaults (`managedModels`).
  Bindings take effect in a new staged runtime (restart OmO); existing sessions
  keep their previous routes. They do not change approval rules or grant tool
  permissions the adapter cannot enforce.
- **External model route:** `list` with `kind:"external"` reads the manifest
  without starting backends and reports each role's saved `enabled`, `managed`,
  and `managedModel` state; `show` inspects one role. `probe` with the
  external `name` opens and closes a preflight session without inference.
  Manifest backend enablement (`disabledBackends`) is separate from native OmO
  role registration and does not imply that the direct role is enabled in
  `omo.json` or that a provider is authenticated. If a manifest is configured
  but invalid, the manager reports `manifest_unavailable` instead of guessing
  which routes are external.

## Manage a model on an external role

Follow the [ACP setup guide](../extensions/external-subagents/ACP-README.md)
to stage a separate runtime and register/enable the role in OmO's native
configuration. In the trusted manifest, opt in only the roles whose **direct
role default** you want editable via `managedModels`, and optionally record
disabled backends in `disabledBackends` (mapping registered role IDs to `true`
only; enabling removes the key):

```json
{
  "version": 1,
  "roles": {"external-example": "/absolute/path/to/adapter.mjs"},
  "managedModels": {"external-example": null},
  "disabledBackends": {}
}
```

For the collection's ACP adapter, set `allowModelOverride: true` in the
`defineAcpAdapter` options and export `supportsModelOverride` **as well as**
`adapterVersion`, `open` and `probe`. Manage direct-role defaults, advertised
model discovery (including read-only roles), backend enablement, and
diagnostics with [`/acp-model`](#acp-model), or manage direct defaults and
explicit per-role/category bindings from `/subagent-model`:

```sh
node bin/omo-ext.js subagent-model --data \
  '{"action":"probe","kind":"external","name":"external-example"}'
node bin/omo-ext.js subagent-model --data \
  '{"action":"set","kind":"external","name":"external-example","field":"model","value":"advertised-model-id","confirm":true}'
```

Replace `advertised-model-id` with an exact ID advertised by your backend in
preflight (not every model a vendor offers in general).
The manager preflights it and writes only if the backend both advertises and
confirms that selection. `value:null` clears the managed value and restores
the adapter's default. A saved change is used by a **newly started** staged
runtime (restart OmO), not by an existing task or session. The runtime checks
selection again before dispatch; no fallback occurs if it cannot confirm the
managed model. Neither `/acp-model` nor `/subagent-model` edits credentials,
adapter code, approval policy, native OmO role registration, OmO's
startup/native model registry, or the main session's default model.

## /acp-model

Canonical command for managing ACP backends declared in the external subagent
manifest (TUI, Native RPC via `--json`, and `node bin/omo-ext.js acp-model`).

The former `/acpagent` and `/acp-health` commands have been removed.
Use `action: "health"` for diagnostics and `action: "models"` for discovery.
Remove any startup flag that loads the old standalone health extension.

### Actions

| Action | Request | Result |
| --- | --- | --- |
| `list` | `{}` or `{"action":"list"}` | Every manifest role with `enabled`, `managed`, `managedModel`, `boundRoles`, `boundCategories`, `scope: "next_staged_runtime"`, and `restartRequired: true`. Does not start adapters. |
| `models` (catalogue) | `{"action":"models"}` | Probes every **enabled** manifest backend without sending a model prompt and returns `{ manifest, roles }`. Each role reports `supportsModelOverride`, `status`, `auth`, `selected`, `reasoning`, and `models` entries with `{ id, label, ref, selectable, reason? }`. `ref` is `"acp:<external-role>/<exact-model-id>"` (or `null` when non-portable). `selectable: true` requires `enabled`, `status: "ready"`, `supportsModelOverride: true`, and a portable ID (no `managedModels` opt-in needed). Read-only adapters (`reason: "override_unsupported"`), non-portable/redacted IDs (`reason: "non_portable_model_id"`), non-ready statuses, empty model lists, and per-backend probe failures are reported honestly without masking other backends. |
| `models` (single role) | `{"action":"models","role":"external-example"}` | Probes that role (enabled or disabled, managed or read-only; no model prompt) and returns the same summary including `models` with `ref`, `selectable`, and `reason` (`"backend_disabled"` when the role is disabled in `disabledBackends`). |
| `health` | `{"action":"health","role":"external-example"}` | No-cost preflight (`verify` defaults to `false`, `verification: "not_run"`). Optional `model` previews a candidate override. Passing `verify:true` sends one model prompt and requires `confirm:true` (otherwise `confirmation_required`). |
| `set` | `{"action":"set","role":"external-example","model":"advertised-model-id","confirm":true}` | Writes the **direct role default** to `managedModels` only after the adapter advertises and confirms that ID; explicit `"model":null` clears back to the adapter default. Read-only roles fail with `external_model_read_only`; `confirm:false` fails with `confirmation_required`. |
| `enable` / `disable` | `{"action":"disable","role":"external-example","confirm":true}` (or `"action":"enable"`) | Atomically updates `disabledBackends` in the manifest (`disable` writes `true`; `enable` removes the key) for either managed or read-only roles. `confirm:false` fails with `confirmation_required`. |

### CLI and RPC examples

Plain CLI (pass `--json` or `--pretty` for machine output):

```sh
node bin/omo-ext.js acp-model --data '{"action":"list"}'
node bin/omo-ext.js acp-model --data '{"action":"models"}' --json
node bin/omo-ext.js acp-model --data '{"action":"models","role":"external-example"}' --json
node bin/omo-ext.js acp-model --data '{"action":"set","role":"external-example","model":"advertised-model-id","confirm":true}' --json
node bin/omo-ext.js acp-model --data '{"action":"disable","role":"external-example","confirm":true}' --json
node bin/omo-ext.js acp-model --data '{"action":"health","role":"external-example"}' --json
node bin/omo-ext.js acp-model --data '{"action":"health","role":"external-example","verify":true,"confirm":true}' --json
```

Native RPC (send raw JSON after `--json` in the `prompt` message, then read the
`OMO_EXT_V1 ` `notify` payload):

```json
{"type":"prompt","id":"acp-list","message":"/acp-model --json {\"action\":\"list\"}"}
{"type":"prompt","id":"acp-models","message":"/acp-model --json {\"action\":\"models\",\"role\":\"external-example\"}"}
{"type":"prompt","id":"acp-disable","message":"/acp-model --json {\"action\":\"disable\",\"role\":\"external-example\",\"confirm\":true}"}
{"type":"prompt","id":"acp-verify","message":"/acp-model --json {\"action\":\"health\",\"role\":\"external-example\",\"verify\":true,\"confirm\":true}"}
```

### Searchable TUI model list (`模型列表`)

Opening `/acp-model` in the TUI displays a searchable first-screen picker
(`ACP 模型与后端`) whose first entry is `模型列表` followed by every manifest
backend (enabled and disabled). Selecting `模型列表` probes only **enabled**
manifest backends without sending a model prompt (disabled backends are skipped
without probing and counted in the header) and opens a cross-backend searchable
catalogue:

- Selectable entries display their exact dispatch reference
  `acp:<external-role>/<exact-model-id>` tagged `可单次派发` (or
  `可单次派发 · 当前选中` when matching the backend's current selection).
- Advertised models on read-only adapters (`supportsModelOverride: false`)
  remain visible and searchable, tagged `仅只读通告（不支持模型覆盖）` rather
  than selectable. Non-portable or redacted model IDs are tagged
  `不可派发（模型 ID 不可移植）`.
- Enabled backends that advertise no models or fail preflight appear honestly as
  `无已通告模型（ready）` or `探测失败 / 无可用模型（<status> …）`.
- Choosing an entry only prints its one-shot dispatch reference (or why it is
  not selectable) in a notification. It sends no model prompt, does not add
  models to `/model`, and does not write the manifest.

Plain CLI output (`node bin/omo-ext.js acp-model --data '{"action":"models"}'`)
similarly shows `Override: supported | read-only` and tags each entry as
`acp:<external-role>/<exact-model-id> [selectable]` or
`[read-only: <reason>]` (and `Models: none` when empty or unavailable).

### Read-only discovery tool: `acp_models`

When loaded in OmO, the `acp-model` extension also registers a read-only
model-facing tool named `acp_models` (`runs: "brain"`). Use it only when the
user explicitly asks to inspect ACP models or select an ACP model for a
dispatch. Routine Task and DAG calls use saved routing without a catalogue
lookup, including for targets with an existing ACP binding. The tool does not
send model prompts or add ACP models to `/model`.

Parameters (`additionalProperties: false`):

| Field | Type | Meaning |
| --- | --- | --- |
| `backend` | `string` (optional, non-empty, no whitespace or control characters) | Filter to one backend by full manifest role (e.g. `"external-codex"`) or stripped backend name (e.g. `"codex"`). Omit (`{}`) to inspect all enabled manifest backends. |

Examples:

```json
{}
```

```json
{"backend":"codex"}
```

```json
{"backend":"external-codex"}
```

Behavior and bounds:

- Unfiltered calls probe enabled manifest backends only and omit disabled ones.
  Passing a disabled backend explicitly does **not** probe it; it returns a
  non-error entry with `enabled: false`, `status: "disabled"`, and `models: []`.
- Passing an unknown backend or invalid/extra arguments returns an error tool
  result (`isError: true`).
- Output distinguishes `[selectable]` (and `[selectable, selected]`) from
  `[read-only: <reason>]` and lists empty (`models: none`) or failed backends
  honestly. Local manifest/adapter file paths and adapter secrets are omitted.
- Output is bounded to at most 24 roles, 40 models per role (preserving the
  currently `selected` model in the slice if truncated), and 8,000 text
  characters. Structured `details` returns
  `{ scope: "task_and_dag_dispatch_only", roles, truncated }`.

### One-shot ACP model dispatch (Task and DAG)

On a staged OmO **5.1.164** or **5.1.108** runtime, native `task` (single and batch) and
`workflow` (DAG) calls accept an optional one-shot ACP model override using the
`acp:` namespace:

```text
model: "acp:<external-role>/<exact-model-id>"
```

- `<external-role>` must match `external-[a-z0-9][a-z0-9-]*` and must match the
  resolved ACP backend for that target (either the direct external role itself,
  or the `backend` in `roleBindings` / `categoryBindings`).
- `<exact-model-id>` is everything after the first `/` following
  `<external-role>`. Exact IDs containing slashes or colons are preserved
  verbatim (for example `acp:external-acp/google/gemini-2.5-pro` or
  `acp:external-acp/org/team/claude:high`). Model IDs must be non-empty, at most
  160 characters, and contain no whitespace, control characters, or directional
  overrides.
- **Supported targets:**
  1. Direct external roles (`subagent_type: "external-*"`).
  2. ACP-bound native roles (`roleBindings`, including bound built-in roles such
     as `explore` and custom roles such as `delivery-worker`).
  3. ACP-bound native categories (`categoryBindings`, including canonicalized
     aliases such as `deep-low` → `deep`), in single `task`, batch `tasks`, and
     `workflow` DAG nodes (including `workflow retry` from the DAG journal).

#### Direct `task` examples

Direct external role (exact model ID containing slashes):

```json
{
  "subagent_type": "external-acp",
  "model": "acp:external-acp/google/gemini-2.5-pro",
  "execution_mode": "in-process",
  "prompt": "Summarize the repository layout."
}
```

ACP-bound native role (`roleBindings["delivery-worker"].backend === "external-acp"`):

```json
{
  "subagent_type": "delivery-worker",
  "model": "acp:external-acp/org/team/claude:high",
  "execution_mode": "in-process",
  "prompt": "Review the staged diff."
}
```

ACP-bound native category (`categoryBindings.deep.backend === "external-acp"`):

```json
{
  "category": "deep",
  "model": "acp:external-acp/google/gemini-2.5-pro",
  "execution_mode": "in-process",
  "prompt": "Audit the error handling path."
}
```

Batch `task` item with an ACP-bound category:

```json
{
  "tasks": [
    {
      "category": "deep",
      "model": "acp:external-acp/google/gemini-2.5-pro",
      "prompt": "Check bridge validation rules."
    }
  ],
  "execution_mode": "in-process"
}
```

#### `workflow` (DAG) example

```json
{
  "action": "start",
  "definition": {
    "key": "acp-oneshot-example",
    "name": "ACP One-Shot DAG",
    "nodes": [
      {
        "id": "direct",
        "subagent_type": "external-acp",
        "model": "acp:external-acp/google/gemini-2.5-pro",
        "prompt": "TASK: Inspect module A.\nSTOP WHEN done."
      },
      {
        "id": "bound-role",
        "subagent_type": "delivery-worker",
        "model": "acp:external-acp/org/team/claude:high",
        "dependsOn": ["direct"],
        "prompt": "TASK: Review findings.\nSTOP WHEN done."
      },
      {
        "id": "bound-cat",
        "category": "deep",
        "model": "acp:external-acp/google/gemini-2.5-pro",
        "dependsOn": ["bound-role"],
        "prompt": "TASK: Produce final summary.\nSTOP WHEN done."
      }
    ]
  }
}
```

DAG route persistence, fingerprinting, recovery specs, and explicit
`workflow retry` preserve `category` + `model` (and `subagent_type` + `model`)
from the DAG journal.

#### Defaults, Thinking isolation, and caveats

- **Unchanged defaults:** Omitting `model` keeps the existing default route
  (`managedModels[role]` or adapter default for direct external roles; saved
  `roleBindings` / `categoryBindings` `model` and `reasoning` for bound routes).
  Unbound native roles and categories keep stock OmO behavior, including plain
  model overrides on ordinary native roles where stock OmO allows them.
- **Saved Thinking is not carried to a different model:** If an ACP-bound native
  role or category has saved `reasoning` (Thinking) for its bound `model`, a
  one-shot dispatch targeting a **different** `acp:...` model drops the saved
  Thinking instead of applying it to the wrong model. Passing the same model ID
  as the saved binding (or omitting `model`) keeps the saved Thinking.
- **No main `/model` registration:** Neither `acp:<external-role>/<model-id>`
  nor the internal `external-task/...` dispatch sentinel is registered in OmO's
  native model registry or `/model` list, and `set_model` rejects them. Task
  records keep `resolved_model` unset; once the ACP adapter confirms the model
  on the wire, `effective_model` (`{ provider, model_id, display, source }`) is
  populated on the Task result, live progress activity, batch item detail, and
  DAG node snapshots.
- **No manifest write & no `managedModels` opt-in required:** One-shot dispatch
  never writes `managedModels`, `roleBindings`, `categoryBindings`, `omo.json`,
  or `settings.json`. It requires a v2 ACP adapter with
  `supportsModelOverride: true` (`allowModelOverride: true` in
  `defineAcpAdapter`), not a `managedModels` entry in the manifest.

#### Errors and refusals

Both the planner and the runner validate the route and fail closed without
falling back to native models or sending a prompt:

| Condition | Exact error / code |
| --- | --- |
| Disabled ACP backend (direct, bound role, or bound category) | Planner / runner fails closed with `External subagent backend <role> is disabled`, `Bound subagent <role> backend <backend> is disabled`, or `Bound subagent category <category> backend <backend> is disabled`. |
| Unbound native category with `model: "acp:..."` | Stock guard error `category_with_model` (`Provide EITHER category OR model, never both. ...`). |
| Unbound built-in native agent (e.g. `librarian`) with `model: "acp:..."` | Stock guard error `agent_with_model`. |
| Unbound ordinary/custom native role with `model: "acp:..."` | Planner error `invalid_target`: `ACP model references require an ACP-routed target`. |
| Plain (non-`acp:`) `model` on an ACP-routed target | Stock guard (`category_with_model` / `agent_with_model`) or planner error `External subagents do not accept an explicit model` / `Bound subagents do not accept an explicit model` / `Bound categories do not accept an explicit model`. |
| Caller passes internal `external-task/...` sentinel as `model` | Planner error `invalid_target`: `External task routes cannot be used as models`. |
| Malformed `acp:` ref (missing `/`, empty backend or model, non-`external-*` backend, whitespace, or >160 chars) | Planner error `invalid_target`: `Invalid ACP model reference; expected acp:<external-role>/<model-id>`. |
| `acp:<other-role>/...` does not match target route's backend | Planner error `invalid_target`: `ACP model backend <other-role> does not match target backend <targetBackend>`. |
| Adapter lacks `adapterVersion: 2`, `supportsModelOverride: true`, or verified ACP wire model confirmation | Runner fails **before** `session/prompt` with `[ACP_OPTION_REJECTED]`. |
| Requested model ID is not advertised by the backend in `session/new` `configOptions` | Adapter fails **before** `session/prompt` with `[ACP_OPTION_REJECTED]`. |
| Backend does not confirm the exact requested model ID after `session/set_config_option` | Adapter/runner fails **before** `session/prompt` with `[ACP_MODEL_MISMATCH]`. |

All runner/wire model rejections (`ACP_OPTION_REJECTED`, `ACP_MODEL_MISMATCH`)
abort before `session/prompt` (zero prompts sent), never fall back to another
model, and are excluded from automatic retry.

### Scope, semantics, and safety boundaries

- **Manifest enablement vs. native role registration:** `enable` and `disable`
  edit only `disabledBackends` in the ACP manifest, separate from native OmO
  role registration (`omo.json` `agents` / `categories`). A disabled backend
  stays registered in `manifest.roles`, so direct external roles, bound native
  roles, and bound categories **fail closed** during planning and runner
  revalidation instead of falling back to native model routing. Enabling a
  backend in the manifest does not register the role in OmO's native config or
  authenticate the provider.
- **Direct role defaults vs. per-role/category bindings vs. one-shot dispatch:**
  `/acp-model` `set` writes `managedModels[role]`, which sets the default
  `modelOverride` for **direct** external role dispatch. Explicit per-role
  (`roleBindings`) and per-category (`categoryBindings`) ACP bindings are
  configured separately in `/subagent-model` with their own `model` and
  optional `reasoning` choices; editing one does not overwrite the other.
  Per-call overrides on Task/DAG nodes use
  `model: "acp:<external-role>/<exact-model-id>"` at dispatch and never write
  the manifest.
- **Advertised models vs. all vendor models:** Discovery and selection reflect
  only the exact model IDs the adapter currently advertises during preflight
  (`health.model.choices`), not every model a vendor offers across all plans or
  versions. Unadvertised or unconfirmed models are refused without saving a
  fallback. Read-only roles (not in `managedModels` or adapter without
  `supportsModelOverride`) remain browsable and searchable in `/acp-model`
  without writing configuration.
- **Out of scope:** `/acp-model` manages staged ACP subagent configuration in
  the manifest only. It does **not** add ACP models to OmO's startup/native
  model registry, does **not** change the main session's default model, and
  does **not** modify credentials, adapter code, or approval policy.
- **No-cost preflight vs. confirmed verify:** `list` reads the manifest without
  starting backends; `models`, the `acp_models` tool, and default `health` open
  and close a preflight session with zero model turns (`verification: "not_run"`).
  Only explicit verification (`verify:true` with `confirm:true` in RPC/CLI, or
  confirming paid Verify in the TUI) sends **one** real model prompt, which may
  incur provider cost or quota. Health probes without a persona do not establish
  whether a direct role can deliver system instructions.
- **Restart required:** All manifest writes (`set`, `enable`, `disable`) return
  `scope: "next_staged_runtime"` and `restartRequired: true`. Changes take
  effect only in a newly started staged OmO runtime (restart OmO); running
  sessions, tasks, and DAG runs keep the manifest loaded at startup.

Measured 2026-12-07: after `set`, probing with that role returned
`status: ready` and `model.match: advertised` for `external-qodercn`
(`qmodel_latest`) and `external-codebuddy` (`glm-5.4`).
