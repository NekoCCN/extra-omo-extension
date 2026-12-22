# External subagent bridge (experimental)

Run an explicitly configured `external-*` role through the existing native task
manager using a local adapter module. This is not an official OmO distribution
and targets the **5.1.164** and **5.1.108** `omo-ai` npm packages (see section 5).

An adapter is **not** a model, shell command, new model-visible tool, or
replacement for an existing role.

Two adapter contracts exist. **v1** is the original one-shot `run(input)`
shape. **v2** is the resident `open(context)` shape: live input delivery while a turn is running, a follow-up
turn after an acknowledged result, genuine progress events, cooperative
cancellation, explicit permission refusal, and model-registry isolation. What
is not implemented is refused rather than simulated: steering/follow-up on v1,
pause/resume, cross-restart restore/replay, workpool workers, and any send the
adapter cannot accept. See section 6 for the exact verified scope.

## 1. Register the role

Minimal `agents` entry in `.omo/omo.json`:

```json
{
  "agents": {
    "external-example": {
      "description": "Example external role",
      "prompt": "example persona",
      "execution_mode": "in-process"
    }
  }
}
```

The role name must match `external-[a-z0-9][a-z0-9-]*`, appear in both the
agent table and the config's `agents`, and not be disabled. Leave tool-scope
keys unset on both sides (the adapter receives no host tools, so there is
nothing to scope) and keep `in-process` execution: `process` mode is refused.
An explicit `permission` block is also refused: a manifest-bound role with a
native permission policy ends in a planner error before the adapter ever
loads, because the bridge cannot enforce it.

Point the staged launcher at a manifest (absolute path, JSON):

```sh
export OMO_EXTERNAL_SUBAGENTS_MANIFEST=/absolute/path/manifest.json
```

```json
{
  "version": 1,
  "roles": {
    "external-example": "/absolute/path/example-adapter.mjs"
  }
}
```

Only roles listed in the manifest are routed externally. With no manifest
configured, or a valid manifest that does not list the role, an `external-*`
request stays on the native route. An explicitly configured but unloadable
manifest (missing file, relative path, bad JSON, wrong `version`, bad role
entry) reports a planner error for `external-*` roles only; ordinary roles
keep resolving. Extra fields are currently ignored, not rejected.

## 2. Write the adapter

### v1: one-shot (original contract)

```js
// /absolute/path/example-adapter.mjs
export const adapterVersion = 1;

export async function run({ taskId, role, prompt, instructions, cwd, signal }) {
  const persona = instructions ?? "no persona configured";
  return `${role} saw ${prompt} as ${persona} in ${cwd} (${taskId})`;
}
```

- `adapterVersion` must be `1` and `run` a function; otherwise the task ends in
  a `child-prompt-failed` error, as does any throw inside `run`.
- `run` must resolve to a **string**. An empty string passes the bridge type
  check but the native tracker fails it, so it does not produce a usable
  result. `null`, `undefined`, objects, and other non-strings throw inside the
  bridge (`child-prompt-failed`).
- `instructions` may be `undefined`; `prompt`, `cwd`, `taskId`, `role` are strings.
- Cancel: when `signal` aborts, finish cleanup promptly; the bridge waits for it
  before settling the task as `cancelled`. If the abort lands during module
  import, `run` never executes and there is no cleanup hook for work the
  module's top level already started.
- Each task calls `run` at most once. It is not called if admission is held,
  loading fails, or the task is cancelled before `run` starts. There is no
  steering, follow-up, resume, or replay. To run the same prompt again,
  dispatch a fresh task.
- v1 has no resident identity: `steer`/`followUp` reject, and a finished-task
  `task_send` is refused with `not_continuable` before anything is queued.

### v2: resident (live input + follow-up turns)

```js
// /absolute/path/resident-adapter.mjs
// Runnable resident: echoes the prompt, records live input,
// and answers follow-up turns.
import { setTimeout as delay } from "node:timers/promises";

export const adapterVersion = 2;

export async function open({ taskId, role, instructions, cwd, signal }) {
  signal.throwIfAborted();
  const notes = [];
  const persona = instructions ?? "no persona configured";
  return {
    async run({ prompt, signal: turnSignal, emit }) {
      emit({ type: "text", text: `working on ${prompt}` });
      await delay(1000, undefined, { signal: turnSignal });
      const extra = notes.length ? ` [live: ${notes.join("; ")}]` : "";
      return `${role} saw ${prompt} as ${persona} in ${cwd} (${taskId})${extra}`;
    },
    // Optional. Without it, live input is refused with `not_continuable`.
    async send({ message, mode, clientMessageId }) {
      notes.push(`${mode}:${message}#${clientMessageId ?? "none"}`);
    },
    // Optional. Without it, a new turn after completion is refused.
    async followUp({ prompt, signal: turnSignal, emit }) {
      emit({ type: "text", text: "continuing" });
      turnSignal.throwIfAborted();
      return `continued:${prompt}`;
    },
    // Optional. Always awaited on abort/dispose, exactly once.
    async dispose() {
      notes.length = 0;
    },
  };
}
```

- `adapterVersion` must be `2` and `open` a function; `open` must resolve to
  an object with a `run` function. Anything else is an invalid contract and
  the task ends in `child-prompt-failed`.
- `open` receives `{ taskId, role, instructions, cwd, signal }` (lifetime
  scope). `run` and `followUp` each receive `{ prompt, signal, emit }` scoped
  to that turn: use the turn `signal` for cancellation and the turn `emit`
  for progress. A stale turn's `emit` is dropped once the next turn starts.
- `send` receives `{ message, mode, clientMessageId }` with
  `mode: "steer"` for direct live `task_send` and `mode: "followUp"` for live
  workflow `send`. There is no `emit` or per-delivery signal on `send`; keep
  the handler short and synchronous with the running turn.
- `emit({ type: "text", text })` forwards genuine adapter text to the native
  foreground accumulator as `external_subagent_progress`. It never completes
  a turn and never counts as an assistant turn. It is progress display only:
  the RPC run confirms progress is observable via `onUpdate` before
  completion while `task_output` shows only the final text.
  Non-text or empty events are ignored; a throwing subscriber cannot change
  the adapter outcome.
- `run`/`followUp` must resolve to a **nonempty, non-blank string**;
  whitespace-only is rejected (`child-prompt-failed`). The bridge publishes
  the final string in a `message_end` event and settles the turn outcome as
  `{ status: "completed", finalResponse }`: the event is the delivery
  envelope, `finalResponse` is the outcome. OMO can count the resulting
  completed turn and store final text as a task event. This is not a full
  model-session transcript: the bridge supplies no provider usage, tool
  history, or provider session identity.
- Follow-up routing: `followUp(prompt)` sent while a turn is still active is
  delivered as live `followUp` input through `send`; once the turn has
  settled with an acknowledged result, it starts a genuinely new turn under
  the same task id with a new epoch. The adapter instance stays resident
  between those turns; there is no second `open()` call.
- Cancel/dispose: `abort()`/`dispose()` aborts the lifetime controller, waits
  for the in-flight outcome, drains in-flight deliveries, then calls the
  adapter's `dispose` (if present) exactly once. A delivery scheduled before
  disposal never invokes the adapter afterwards. Non-cooperative adapters
  block cleanup; an adapter that spawns subprocesses owns them: kill and reap
  them on abort.

### Capability table

| Capability | v1 | v2 (`open` handle) |
|---|---|---|
| Initial execution + final string | yes | yes |
| Genuine progress text (`emit`) | no | yes, optional; forwarded only, never synthesized |
| Live input while running (`send`) | refused (`not_continuable`, never queued) | yes iff `send` is implemented; else refused before queue admission |
| Follow-up turn after acknowledged result | refused | yes iff `followUp` is implemented; same task id, new epoch |
| Pause a live turn (`runPause`) | no | no |
| Restore / reattach after restart | denied (`unrecoverable`/`respawn_failed`) | denied (same) |
| Workpool workers | refused (`policy_denied`, pre-admission, stage-tested) | refused (same) |
| Tool-scope / permission enforcement | refused at planning | refused at planning |
| Model registry presence | absent (see section 4) | absent (same) |

## 3. Dispatch through native tools

Direct task using the role's default (`managedModels` or adapter default):

```json
{ "subagent_type": "external-example", "prompt": "Summarize the repo layout.", "run_in_background": false }
```

Direct task with an optional one-shot ACP model override (preserves exact IDs
with slashes; requires a v2 ACP adapter with `supportsModelOverride: true` and
never writes the manifest or registers a main model):

```json
{
  "subagent_type": "external-example",
  "model": "acp:external-example/google/gemini-2.5-pro",
  "execution_mode": "in-process",
  "prompt": "Summarize the repo layout."
}
```

Workflow (DAG) nodes using a direct external role, an ACP-bound native role,
and an ACP-bound native category (`categoryBindings`):

```json
{ "id": "demo", "subagent_type": "external-example", "prompt": "Summarize the repo layout." }
```

```json
{ "id": "direct-oneshot", "subagent_type": "external-example", "model": "acp:external-example/google/gemini-2.5-pro", "prompt": "TASK: Inspect repo.\nSTOP WHEN done." }
```

```json
{ "id": "bound-cat", "category": "deep", "model": "acp:external-example/google/gemini-2.5-pro", "prompt": "TASK: Audit changes.\nSTOP WHEN done." }
```

Model-argument rules (see [`docs/interfaces.md`](../../docs/interfaces.md#one-shot-acp-model-dispatch-task-and-dag) for the full error table and discovery via `/acp-model` or `acp_models`):

- Only `model: "acp:<external-role>/<exact-model-id>"` is accepted, and only on
  ACP-routed targets whose resolved backend matches `<external-role>` (direct
  `external-*` roles, ACP-bound native roles, and ACP-bound native categories).
  Plain (non-`acp:`) `model` overrides on ACP routes, `acp:...` on unbound
  routes, cross-backend mismatches, disabled backends (fail-closed), and
  caller-supplied `external-task/*` sentinels are rejected.
- Omitting `model` preserves existing defaults (`managedModels`, saved
  `roleBindings`/`categoryBindings`, or adapter default). On a bound route with
  saved Thinking (`reasoning`), a different one-shot model drops the saved
  Thinking rather than applying it to another model.
- Adapters without `supportsModelOverride: true`, unadvertised model IDs, or
  unconfirmed wire selections fail before `session/prompt` (`ACP_OPTION_REJECTED`
  / `ACP_MODEL_MISMATCH`) with zero prompts sent, no fallback, and no auto-retry.

Messaging:

- v1: messaging a finished external task (`task_send`) is refused. Live input
  to a running v1 task is refused with `not_continuable` before queue
  admission (no `steer_queued` record is written).
- v2: `task_send` to a running resident delivers through `send`
  (`mode: "steer"`); workflow `send` to a live node delivers with
  `mode: "followUp"` (receipt `sent`). A completed resident revives through
  `followUp` under the same task id (direct receipt `revived`, workflow
  `delivery: "revive"`) with a new epoch and a new outcome. A live task whose
  adapter has no `send`, a queued task with no initialized handle yet, or a
  terminal task whose adapter has no `followUp`, is refused with
  `not_continuable` before anything is queued; the adapter observes nothing.
- Explicit retry is engine-owned fresh admission: `workflow retry` on a failed
  node creates a new task id and unblocks dependents. That is different from
  replaying an already-started operation, which the bridge never does.

The route `external-task/external-example` is absent from the model list, and
RPC `set_model` returns `Model not found` for it. A role the manifest does
not list is not claimed: its specs run natively.

## 4. Model, tool, approval, and execution boundaries

- The adapter is trusted local code: host sandbox and approval behavior is not
  inherited inside `run()`/`open()`, and no credentials or parent tools are
  passed in. Only the explicit context object crosses the boundary
  (`{ taskId, role, prompt?, instructions, cwd, signal }` plus `emit` on
  turn callbacks). An adapter that spawns subprocesses owns them.
- Tool scope (`tools`/`disallowed_tools`, kernel/member tool fields) and the
  agent `permission` block are refused at planning time, before the adapter
  loads. Absolute module path, `cwd`, or worktree placement is not a sandbox.
- Execution is in-process only. `process` mode, a `process` global default
  without an explicit in-process role override, and `auto` mode resolving
  anywhere else are refused for external routes; staged mode selectors pin
  external `auto` routes to `in-process`.
- `effectiveModel()` stays `undefined` unless the ACP adapter positively
  confirms a wire model selection (which populates `effective_model` while
  `resolved_model` stays unset); run stats report
  `token_status`/`cost_status: "unavailable"`. Never present synthetic usage,
  unconfirmed model names, tool calls, or session transcripts as provider data.
- Adapter errors stay adapter errors (`child-prompt-failed`) and are never
  recast as native model fallback (`model_chain_exhausted`).
- Workpool workers are refused pre-admission (`policy_denied`, covered by the
  stage test). Team assembly is a separate native surface and is out of scope
  here: unsupported for external adapters, unprobed, and not claimed to
  behave like the workpool refusal.

## 5. Stage, verify, roll back

```sh
bun extensions/external-subagents/stage.js /absolute/path/to/omo-ai /absolute/new/overlay
bun /absolute/new/overlay/bin/omo.js --version # omo 5.1.164
OMO_EXTERNAL_SUBAGENTS_MANIFEST=/absolute/path/manifest.json bun /absolute/new/overlay/bin/omo.js
```

On Windows, use absolute Windows paths and set
`$env:OMO_EXTERNAL_SUBAGENTS_MANIFEST` in PowerShell before running the staged
`bin/omo.js` with Bun. The standalone `omo.exe` is not a staging source.

Staging copies the package into a new directory outside the source (staging the
same destination twice fails) and patches the overlay's `plugin/extensions/omo-task.js`
and `plugin/extensions/omo.js` for [session memory](../../docs/interfaces.md#session-memory).
It checks the package name and version, matching Task and memory bundle SHA-256 values,
the adapter hash and unique patch anchors.

| omo-ai | omo-task.js | omo.js |
| --- | --- | --- |
| 5.1.164 | `15e52f8145444b0cb35f9cae2516e4b66256118207ceeb514420f03b7d9fd6d7` | `fa48909121d06a8591ee012f85f6aaae8d15df97db52b5e56bdde1ce229f1dc7` |
| 5.1.108 | `8e8cf634b0899574a9d96ce073ec210cda7e0e6077b839b208c2582a12e4fd9a` | `7bae83f67e3c139cf74486ffbc3b291528628c08a67b9e8ffa3684b2f15de242` |

A different version, hash, or patch
layout is rejected before copying. When a flat npm install keeps dependencies
beside the source package, the overlay shares them through a directory
junction on Windows or a symlink on Linux. Revalidate the runtime after an
upstream upgrade rather than bypassing the guard.
Both versions alias `deep-low` and `deep-high` to `deep`. Use `deep` in new
manifests. A lone legacy key still works; an explicit canonical key wins, and
both legacy keys without a canonical key make the route fail closed.
Staging does not write to the source package. To roll back, use the stock `omo`
launcher again; task history in the state directory stays intact.

Run the published Native integration tests against the pinned package:

```sh
OMO_EXTERNAL_SUBAGENTS_TEST_SOURCE=/absolute/path/to/omo-ai \
  bun test ./extensions/external-subagents --isolate
```

The separate historical RPC probe used for the evidence below is not shipped
with this repository. It checked direct task completion with role instructions, model-override
refusal, adapter failure surfacing, adapter-timeout preservation (not recast
as model fallback), cancel with adapter cleanup, one DAG node, v1 live
`task_send` refusal before queue admission, whole-DAG cancel with adapter
cleanup, native permission refusal before adapter execution, v2 live steer
(`mode: "steer"` with external acknowledgement), live workflow delivery
(`mode: "followUp"`), direct and workflow resident revival with a new epoch,
missing-capability and queued-task refusals without adapter side effects,
explicit failed-node retry with a new task id and dependent scheduling,
foreground `onUpdate` for genuine progress before completion, ordinary native
control, absence from the model list, and `set_model` refusal.

## 6. Verified scope and hard limits

Historical 5.1.84 acceptance (exit 0; pinned unit suite 140
pass; syntax checks and `git diff --check` clean; installed task bundle
SHA-256 still
`d3608273730e8bcacece264fced79e468e049f528df3742909cce61a32bc65a7`):

- v1 completion/plan-error/failure/cancel paths, one DAG node, finished-task
  refusal, ordinary native control, and model-list isolation.
- v2 live steer + live workflow delivery, both revival paths, all three
  refusal paths (no `send`, no `followUp`, uninitialized queued task),
  explicit retry/dependency scheduling, permission refusal, progress
  projection, and timeout-error preservation.

Resident continuation is **in-process residency**, not pause and not durable
recovery: the same adapter instance serves the next turn while the native
record keeps the task id and advances the epoch. Real pause (`runPause`),
cross-restart restore/reattach, and replaying an already-started external
operation are separate contracts and are all refused or unsupported here. A
stored task id is not a reattachment handle, and an explicit fresh retry (new
task id) is not evidence that recovery replay is safe.

Not proven by this fixture and not claimed: caller-scope/epoch ordering
against independently controlled native callers (the send guard checks scope
and epoch in source, but the live probe does not vary owners), multi-node
scheduling beyond the covered shapes, lease handoff, amend, automatic
retry (automatic infra-retry is disabled for external tasks and was not
exercised live), transport/restore behavior, and anything requiring a real
pause implementation. `NATIVE-CONTRACT.md` keeps the pinned 5.1.84 offsets,
the static-audit history (v1-era rows distinguished from current v2 rows),
and the per-row evidence labels; anything there marked provisional or
unproven stays unclaimed here too.
