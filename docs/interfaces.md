# Extension commands

The original interfaces were tested on **OmO Native 5.1.84**. The
`prompts` command was verified on **5.1.99**. The menus
run inside OmO itself; no terminal multiplexer is required.

| Command | OmO TUI | RPC and CLI |
| --- | --- | --- |
| `mode` | Pick the current session's mode | Show or change `omo`, `standard`, or `bot` |
| `prompts` | Manage saved prompts and choose when they apply | RPC only: list, read, add, update, or remove prompts |
| `auto-compact` | Inspect usage and preview a model's reserve boundary | Show, preview, set, or remove the user override |
| `subagent-model` | Create and search native routes; edit per-role/category ACP bindings, ACP Thinking, and managed direct defaults (surfaces disabled backends and blocks new bindings to them) | Create, list, show, probe ACP bindings, or apply a confirmed edit |
| `acp-model` | List manifest ACP backends, browse advertised models (including read-only), confirm direct-role defaults, toggle backend enablement, and run preflight or confirmed verify | List backends, catalogue or inspect advertised models, preflight or verify one role, set/clear direct-role defaults, and enable/disable backends |
| `agent-detail` | Open task details from a native Agent link or `/actions` | Read a known task's status from its owning session; no transcript or output |
| `actions` | Open the keyboard-friendly sidebar action picker | Report available actions and their machine equivalents |
| `background` | Inspect jobs and monitors, with previews where available | Read this session's job and monitor IDs, states, and counts; no screen text or logs |

The existing `herdr-status` plugin is unchanged and is not part of this
command interface. The ACP extension is listed in `package.json` and
registers `/acp-model`. The ACP runtime bridge is opt-in; normal package
installation does not patch the OmO runtime.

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

## Prompt library

Open `/prompts` to add, edit, rename, enable, disable, or delete a prompt
in the native TUI. The library is shared by sessions under the same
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
The management interface does not invoke a model. The standalone
`omo-ext` CLI does not expose `prompts`.

## Configuration operations

- **Mode:** `{}` shows the current mode; `{"value":"standard"}` sets it.
  The saved choice belongs to that session. A spawned session cannot change
  it.
- **Compaction:** `{}` or `{"action":"show"}` reports the current model's
  user settings and token boundary. `preview` and `set` take an integer
  `percent`, from 40 to the model's adaptive baseline. `set` and `reset`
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
| `models` (catalogue) | `{"action":"models"}` | Probes every **enabled** manifest backend without sending a model prompt and returns each role's currently advertised `models` and `reasoning` choices; individual failures are reported per entry without masking other backends. |
| `models` (single role) | `{"action":"models","role":"external-example"}` | Probes that role (enabled or disabled, managed or read-only; no model prompt) and returns its currently advertised `models`, `reasoning`, `status`, `auth`, `configured`, `selected`, and metadata. |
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

### Scope, semantics, and safety boundaries

- **Manifest enablement vs. native role registration:** `enable` and `disable`
  edit only `disabledBackends` in the ACP manifest, separate from native OmO
  role registration (`omo.json` `agents` / `categories`). A disabled backend
  stays registered in `manifest.roles`, so direct external roles, bound native
  roles, and bound categories **fail closed** during planning and runner
  revalidation instead of falling back to native model routing. Enabling a
  backend in the manifest does not register the role in OmO's native config or
  authenticate the provider.
- **Direct role defaults vs. per-role/category bindings:** `/acp-model` `set`
  writes `managedModels[role]`, which sets the default `modelOverride` for
  **direct** external role dispatch (not a per-task override). Explicit
  per-role (`roleBindings`) and per-category (`categoryBindings`) ACP bindings
  are configured separately in `/subagent-model` with their own `model` and
  optional `reasoning` choices; editing one does not overwrite the other.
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
  starting backends; `models` and default `health` open and close a preflight
  session with zero model turns (`verification: "not_run"`). Only explicit
  verification (`verify:true` with `confirm:true` in RPC/CLI, or confirming
  paid Verify in the TUI) sends **one** real model prompt, which may incur
  provider cost or quota. Health probes without a persona do not establish
  whether a direct role can deliver system instructions.
- **Restart required:** All manifest writes (`set`, `enable`, `disable`) return
  `scope: "next_staged_runtime"` and `restartRequired: true`. Changes take
  effect only in a newly started staged OmO runtime (restart OmO); running
  sessions, tasks, and DAG runs keep the manifest loaded at startup.

Measured 2026-12-07: after `set`, probing with that role returned
`status: ready` and `model.match: advertised` for `external-qodercn`
(`qmodel_latest`) and `external-codebuddy` (`glm-5.4`).
