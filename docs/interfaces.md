# Extension commands

The original interfaces were tested on **OmO Native 5.1.84**. The
`prompts` command was verified on **5.1.99**. The menus
run inside OmO itself; no terminal multiplexer is required.

| Command | OmO TUI | RPC and CLI |
| --- | --- | --- |
| `mode` | Pick the current session's mode | Show or change `omo`, `standard`, or `bot` |
| `prompts` | Manage saved prompts and choose when they apply | RPC only: list, read, add, update, or remove prompts |
| `auto-compact` | Inspect usage and preview a model's reserve boundary | Show, preview, set, or remove the user override |
| `subagent-model` | Create and search native routes; edit ACP bindings and model-specific Thinking | Create, list, show, probe ACP bindings, or apply a confirmed edit |
| `acp-health` | Select, refresh, and inspect an adapter's advertised models | Run preflight; optionally verify one role with a model turn |
| `agent-detail` | Open task details from a native Agent link or `/actions` | Read a known task's status from its owning session; no transcript or output |
| `actions` | Open the keyboard-friendly sidebar action picker | Report available actions and their machine equivalents |
| `background` | Inspect jobs and monitors, with previews where available | Read this session's job and monitor IDs, states, and counts; no screen text or logs |

The existing `herdr-status` plugin is unchanged and is not part of this
command interface. The ACP bridge and `/acp-health` are opt-in; the normal
package installation does not patch the OmO runtime. To expose
`/acp-health` in an existing TUI or RPC host, load
`extensions/external-subagents/health-command.js` with `--extension`.

## Plain CLI

From a checkout with `bun install` completed:

```sh
node bin/omo-ext.js mode
node bin/omo-ext.js auto-compact --data '{"action":"preview","percent":45}'
node bin/omo-ext.js subagent-model --data '{"kind":"external"}'
node bin/omo-ext.js acp-health --data '{"role":"external-example"}' --json
```

Default output is plain human-readable text; errors go to stderr. `--json`
prints a single versioned result on stdout, including on failure.
`--pretty` selects indented JSON. The exit status is `0` for success,
`1` for command failures, and `2` for invalid CLI arguments. A health
request can succeed while reporting an unavailable backend in its result.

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
inference opt-in is ACP health `verify:true` for a named role with
`confirm:true`.

Legacy ACP automation remains supported: `/acp-health ROLE --json`
and bare `/acp-health --json` emit the original `ACP_HEALTH ` notification.
To use the new receipt even when listing all roles, pass
`/acp-health --json {}`.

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
  Bindings take effect in a new staged runtime; existing sessions keep
  their previous routes. They do not change approval rules or grant tool
  permissions the adapter cannot enforce.
- **External model route:** `list` with `kind:"external"` reads bindings
  without starting backends; `show` inspects one binding. `probe` with the
  external `name` opens and closes a preflight session without inference.
  An external binding does not imply that the role is enabled or that a
  provider is authenticated. If a manifest is configured but invalid, the
  manager reports `manifest_unavailable` instead of guessing which routes
  are external.

## Manage a model on an external role

Follow the [ACP setup guide](../extensions/external-subagents/ACP-README.md)
to stage a separate runtime and enable the role in OmO. In the trusted
manifest, opt in only the roles you want the manager to write:

```json
{
  "version": 1,
  "roles": {"external-example": "/absolute/path/to/adapter.mjs"},
  "managedModels": {"external-example": null}
}
```

For the collection's ACP adapter, set `allowModelOverride: true` in the
`defineAcpAdapter` options and export `supportsModelOverride` **as well as**
`adapterVersion`, `open` and `probe`. From `/subagent-model`, select the
external role, probe it, and choose an advertised model. The CLI equivalent:

```sh
node bin/omo-ext.js subagent-model --data \
  '{"action":"probe","kind":"external","name":"external-example"}'
node bin/omo-ext.js subagent-model --data \
  '{"action":"set","kind":"external","name":"external-example","field":"model","value":"advertised-model-id","confirm":true}'
```

Replace `advertised-model-id` with an exact ID returned by your backend.
The manager preflights it and writes only if the backend both advertises and
confirms that selection. `value:null` clears the managed value and restores
the adapter's default. A saved change is used by a **newly started** staged
runtime, not by an existing task or session. The runtime checks selection
again before dispatch; no fallback occurs if it cannot confirm the managed
model. The manager does not edit credentials, adapter code, approval policy,
or OmO's main model registry.

## /acpagent

Lists registered ACP backends and inspects advertised models in the TUI.
RPC uses `--json` and returns the shared machine envelope.

| Action | Request | Result |
|---|---|---|
| `list` | `{}` | every manifest role, its managed model, and separate role and category bindings; registration does not imply dispatchability |
| `models` | `{"action":"models","role":"external-qodercn"}` | the models and Thinking levels that backend advertises right now |
| `health` | `{"action":"health","role":"..."}` | probe result; sends no model turn unless `verify: true` |
| `set` | `{"action":"set","role":"...","model":"glm-5.4"}` | writes the managed model only after the backend confirms it; explicit `null` clears it |

`set` is the model-selection path. The value lands in the manifest's
`managedModels`, which the next staged runtime reads as `modelOverride`.
Unadvertised or unconfirmed models are refused. This is a role-level default,
not a per-task override. Health probes without a persona do not establish
whether a direct role can deliver system instructions.

```sh
/acpagent --json '{"action":"models","role":"external-codebuddy"}'
```

Measured 2026-12-07: after `set`, probing with that role returned
`status: ready` and `model.match: advertised` for `external-qodercn`
(`qmodel_latest`) and `external-codebuddy` (`glm-5.4`).
