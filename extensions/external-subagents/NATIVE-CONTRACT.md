# NATIVE-CONTRACT — external-subagents runner interface matrix

Pinned native: OMO Native **5.1.84**, under `plugin/` in the installed
`omo-ai` package. The absolute package path depends on the installation.
`package.json` version `5.1.84` re-read during this task (spot check).
`extensions/omo-task.js` SHA-256 prefix `d3608273…` matches the task audit's
`d3608273730e8bcacece264fced79e468e049f528df3742909cce61a32bc65a7`;
full-hash and `runtime/task-config/index.js` hash per task audit §Scope.
Staged overlay refuses any other version/hash before copying
(README §5; `stage.js` checks both source version and task-bundle hash).

Locator convention (inherited, not redefined here):
`T@N` = zero-based JS UTF-16 character offset in installed `extensions/omo-task.js`
(task audit, via `String.indexOf` on UTF-8-decoded source — UTF-16 code units,
not file bytes; do not use `dd`); `C@N` = same in `runtime/task-config/index.js`;
`B@N` = same file as `T@N` under the DAG audit's letter;
`SDK:L` = `runtime/dag/sdk.js` lines; `R:L` / `S:L` / `README:L` =
`extensions/external-subagents/runtime.js`, `stage.js`, `README.md` lines;
`RPC:L` = `.omo/qa/external-subagents-rpc.js` lines; `RES:L` = `.omo/qa/external-subagents-resident-rpc.js` lines (v2 checks).
Those paths refer to historical maintainer QA scripts; they are not included in
this repository. For public reproduction, use the [bridge test instructions](README.md#5-stage-verify-roll-back).
Symbol names are minified-bundle names for this exact hash.

Evidence labels: **S** = static inspection (all rows below unless marked **R**/**P-spot**);
**P** = live probe executed in the named audit. Both QA audits report
**no P** (task audit §Scope/§Verification; DAG audit §Scope/Coverage).
**P-spot** = the read-only spot check in §8. **R** = staged isolated 5.1.84
RPC acceptance witnessed in this task (`.omo/qa/external-subagents-rpc.js`
plus `.omo/qa/external-subagents-resident-rpc.js`, exit 0; exact check names
in §4/§6/§8). Nothing below marked "possible" is implemented.
Rows marked **provisional** are static inferences awaiting a live probe;
do not build on them. Row behavior says **v1**, **v2**, or both.

Current rule of thumb: the bridge is a **trusted, in-process adapter** with two contracts. **v1** (`adapterVersion: 1`, `run`) is the original one-shot: a single initial execution and final string, deliberately **rejecting** steering, follow-up, pause, restore and replay. **v2** (`adapterVersion: 2`, `open`) is the resident contract: the same managed-handle surface plus genuinely implemented live `send`, post-completion `followUp` turns, progress projection, and single-call `dispose`. Pause, restore/reattach and replay stay rejected on both; workpool and `permission`/tool-scope policies stay refused at planning.

## 1. Upstream entry points (native owns composition, planning, admission)

| Native entry / call site | Surface + exact input/output shape | Class | v1 / v2 behavior | Honest wrapper possibility / unsupported fallback |
|---|---|---|---|---|
| `Rse` composition, `T@1235512`; sites `T@1239900`, `T@1243159`; `$oe` `T@1206027` | Input: injected `runnerFactories` or `$oe` with `E.inProcess(I)`, `E.process(I)`. Output: task manager. | Required | Bridge patches this composition and wraps `Ese`, not the model registry (`B:stage.js:19-26` per task audit). | Keep patching composition. Never patch the general model registry. |
| `Ese` plan `T@1227619`; `xse` `T@1232041` | Input: `{subagent_type, model?, tools?, execution_mode?, depth?, allowed subagents?}`. Output: `{kind:"resolved",plan}` or `{kind:"error",error}`. Refuses unknown/disabled targets, unavailable models. | Required | `planner` wrapper: `external-*` + manifest-listed role → `resolve(role, "external-task/"+role)` → `toPlan`; reserved `external-task/` model as a model → planner error; unmapped roles stay native (`R:238-245`). | Preserve stock refusal paths. Manifest-unloadable fails closed for `external-*` only; ordinary roles keep resolving (`R:8-23`). |
| `q0.start` / `#Ee` `T@804566`; `sY` `T@680079`; `cX` `T@755754`; `ZQ` `T@738239` | Credential → admission assert → `sY` (rejects team members receiving parent kernel tools) → `cX(planner,e)` → re-assert → `plan_unresolved` on planner error → `ZQ` (residency/lease) → `#xe`. | Required / engine-owned | `checkRole` runs inside planner: role must match `external-*`, be explicitly enabled in both tables, not disabled, manifest-listed, no explicit `model`, in-process only, no tool-scope keys (`R:37-51`). | Cannot bypass admission, `sY`, or `ZQ`. |
| `q0.#xe` `T@806604`; `jQ` `T@727818`; `qQ` `T@728257`; `aY` `T@680335`; `dY` `T@681447`; `lY` `T@682768` | Enforces depth (`jQ`), selects execution (`qQ`: request mode > agent mode > configured/auto > in-process), allocates/persists task, optional isolation prep, builds managed spec + v1 `spawn_spec`, takes concurrency lease or queues. `dY` carries IDs, cwd/stateDir, prompt, model metadata, conditional instructions/tool bindings. | Required; instructions/tools conditional | `validateSpec` rejects `toolAllowlist/Denylist`, `memberScopedTools/Names`, `kernelTools` (`R:198-210`); `checkRole` rejects configured `tools/disallowed_tools` and any `permission` block (`R:37-60`). | Tool-scope rejection is permanent for a non-enforcing adapter. A future capability must enforce policy at the real execution boundary. |
| `GX` run `T@775944` (plan cites ~775944) | Consumes staged `{child, firstPrompt, begin}` **or** already-started child; verifies ownership, installs handle, activates staged child, calls tracker with optional initial turn. Failure / stale ownership / admission hold take different paths. | Required | `start` calls `startStaged` then `stage.begin()` and returns `stage.child` (`R:163-183,211-228`). | Do not conflate fresh admission with replay (see §7). |
| `q0` creation port `T@801196` (plan cites `startPaused` ~801040: same port, constructor vs commit site) | `runner.startStaged(spec) → {child, firstPrompt, begin}` if present, else `runner.start(spec)`. `activate` commits admission; missing `child.runPause` falls back to `begin()` / `waitForOutcome()`. `begin(): {turnId, outcome}` supplies an outcome thenable. | Conditional (capability) | Bridge adds its own `startStaged` (in-process only); `begin()` returns `{turnId:"initial", outcome}` where `outcome` is the staged turn promise — one-shot for v1, resident first turn for v2 (`R:62-184`). `externalOneShot` + staged patch **throws** on held admission instead of starting (`S:29`; `R:211-228`). Fail-closed, not pause support. | Expose `runPause` only with genuine parent-scoped hold/input/resume/outcome semantics. Merely omitting `runPause` does **not** hold safely — stock code starts. |
| `$oe.inProcess` `T@1206027`; `xG.start/startStaged` `T@583632` | Inner `startStaged` built over `xG.startStaged`, but outer filter object exposes `{start, resume}`, not `startStaged` (passes `excludeModels` **function**). | Conditional / engine-owned | Wrapper-method name ≠ deferred start. Do not infer true deferred start for ordinary native children from the bridge's method name (task audit §Routing). | Injected factories may differ; probe the actual object. |

## 2. Managed runner handle (what the manager actually calls)

"Required" = unguarded on that path, not exercised by every run.
Provide a Promise/thenable for the outcome — the tracker calls `.then` on it.

| Surface | Exact shape + callers | Class | v1 / v2 behavior | Wrapper possibility / fallback |
|---|---|---|---|---|
| Identity | `task_id: string`; `kind: "in-process" \| "rpc" \| "host-session"`; `sessionId`/`pid` may be `undefined` in-process. Callers: `jY T@708875`, `qY T@709275`, `$se T@1232766`, `pY T@684013`. | Required | `{task_id: spec.taskId, kind:"in-process", externalOneShot:true, sessionId:undefined, pid:undefined}` (`R:139-145`). | `externalOneShot` is a bridge marker, **not** `runPause`. |
| `waitForOutcome()` | `→ Promise<Outcome>`. `Outcome = {completed, finalResponse:string} \| {error, failure:{kind,message,…}} \| {cancelled} \| {interrupted,…}`. Consumed as `initial?.outcome ?? handle.waitForOutcome()` (`vX.trackOutcome T@760379`; `cH T@563492`). | Required when no `begin().outcome` | Throws before `begin`; afterwards returns the staged turn promise. v1: non-string → `TypeError` → `child-prompt-failed`; an empty string passes the bridge but the native tracker fails it. v2: blank/whitespace-only is rejected in the bridge (`child-prompt-failed`) (`R:98-110`). A throwing subscriber or diagnostic reporter cannot change the outcome (`R:73-85`). | Optional event interface may forward real adapter events; never synthesize a transcript. |
| `subscribe(cb)` | `→ unsubscribe: () => void`. `E0 T@790173` calls it repeatedly and unconditionally; `w0 T@788870` projects only recognized envelopes; `u0 T@785120`. | Required | Both contracts subscribe to final `message_end` with actual result text. Only v2 can publish `external_subagent_progress`. Progress is visible before completion without counting a turn, and does not appear in final `task_output` (**R**). No provider transcript, tool events, or usage are synthesized. | Forward real events only; progress is not a transcript. |
| `abort() / dispose()`; process `terminate()` | `→ Promise<void>`. In-process: abort then dispose; RPC: terminate then dispose; host park/detach separate (`$se T@1232766`; `T2 T@875075`; `_X T@762150`; `I2 T@870815`). | Required | `abort`/`dispose` abort the `AbortController` and await the existing outcome; pre-/post-import checks skip `run` after cancel. `abort`/`dispose` abort the lifetime controller, await the in-flight outcome, drain in-flight deliveries, then call the adapter's `dispose` once (`R:127-138`). A delivery scheduled before disposal never invokes the adapter afterwards. Non-cooperative adapters block cleanup; adapter-owned subprocesses must be killed/reaped on abort (`README` §4). Whole-DAG cancel takes the abort path for external work (`S:37`) — verified with adapter cleanup markers (**R**). | Cooperative cancellation + bounded engine policy + honest uncertainty. `dispose` ≠ truthful outcome; `dispose` ≠ killing every host task. |
| `steer(text, opts?) / followUp(text, opts?)` | `→ Promise`; queued route passes `{clientMessageId}` (`T@701332`); live `T@706825`; `AY T@689408`; `YX T@778326`; `o0 T@784133`. `followUp` also used on revival/continuation/restore. Native `sendToTask` (~`T@703350`, queue-drain ~`T@700800`) checks caller scope and epoch, then can admit queued work **before** invoking the live handle method. | Conditional (delivery route) | v1: both reject. v2: `steer` delivers live input while a turn is active, and `followUp` either delivers (active turn) or starts a genuinely new turn (settled resident) — verified **R** with external ack markers and `mode` (`steer` direct / `followUp` workflow). A rejecting method alone is **not** support: the staged send guard (`S:34`) returns native `not_continuable` after scope/owner/epoch verification but **before** hold/queue admission, so refused input is never queued and the adapter observes nothing. | Explicit unsupported must return a native `not_continuable` receipt **after** scope/owner/epoch verification but **before** hold/queue admission. `workflow send` shares the path except when storing guidance for a user-stopped run. Real delivery needs acknowledgements + client-message identity + queue/epoch/uncertainty handling. |
| `lastAssistantText() / effectiveModel()` | `string \| undefined` / model metadata. Forwarded by `jY`; `qY` exposes model only with `reportedModel`. (`jY/qY`; `cH`; `E0/u0`.) | Conditional | `lastAssistantText → text`, `effectiveModel → undefined` (`R:145,160`). Run stats report `token_status`/`cost_status: "unavailable"` (**R**). Model metadata optional; never present synthetic usage as provider metrics. | Do not advertise synthetic usage as real. |
| `startStaged(spec)` | `→ {child, firstPrompt, begin}`; `firstPrompt` must be the actual held prompt. | Capability | Present on in-process wrapper only (`R:211-220`); `process` mode wrapper omits it and `startStaged` throws for external specs. | See §1 creation-port row. |
| `resume(spec, sessionPath)` | `→ handle`. Absent → `i0` reports unrecoverable `respawn_failed`; fresh respawn calls `start` with persisted spec (distinct from pausing a live turn). `i0 T@779193`; `cY T@682977`; `q0.reattach T@820010`. | Capability | External `resume` always throws; `stage.js` intercepts `external-task/` records → unrecoverable `respawn_failed` (`R:230-232`; `S:31`). Deliberate no-replay on both contracts. Deliberate no-replay. | Only with stable provider session id + persisted state + ownership/reattach + no unsafe replay (see §7). |

Lower-level adapters behind `jY`/`qY` (not the bridge contract, listed so a
wrapper is not under-built): in-process `xG/uH` (`T@583632/T@564153`,
`beginTurn` → `session.prompt`, child `steer/followUp/abort/subscribe/
getLastAssistantText/dispose` + optional session pause); process mapping
(`$oe.process T@1207427`, `Roe T@1209571`, config `C@163792`: camelCase →
`{task_id,cwd,state_dir,taskStoreDir,prompt,model?,variant?,fallbackModels?,
extensions?,memberEnv?,depth,parent_session_id,root_session_id,traceparent?}`);
RPC `qY` conditional forwards (`switchSession, getEntries, extension events,
self-resume, runPause, reconcileInputs, effectiveModel, spawnSpec`,
`hasExited`/`exitOutcome` fallback → `child-prompt-failed` /
`child-turn-failed`); host-session extras (`hostSession, socket, routingId,
sessionPath, instanceId, onParked, liveness, onLiveness, onReplaced,
onDurableSessionId, transportRecovering, markStopping, hostEndAnswered,
publishTaskStatus, stopWhenReachable, onReconciled`; `qY/LY T@709275`,
host handle ~`T@658492`). Engine selection: defaults
`default_execution_mode:"auto"`, `process_runner:"host"`,
`host_engine_policy:"upgrade"`, `resume_children:true` (`C@163792`);
auto `FQ` needs non-Windows host + `session_context` + `generation_handoff`,
else in-process (`T@728257`; `Roe T@1209571`). Explicit mode/availability
still decide — default ≠ guaranteed host process.

## 3. State, progress, outcome, notification (manager-owned)

| Boundary | Contract | v1 / v2 note |
|---|---|---|
| Task record | `aY T@680335` (parent/root, depth, mode, model, target, background flag); `lY T@682768` persists v1 spawn spec (cwd, prompt, optional instructions, member tool names); `gY T@684727` terminal = completed/error/cancelled/interrupted/lost. | Bridge passes `spec.cwd` through but trusted JS can reach other paths/spawn processes — no confinement claim (`R:95-99`; isolation `C@162744`). |
| Event progress | `E0 T@790173` subscribes (record events, model observations, stats); `w0 T@788870` translates assistant-message-end / tool-end / retry-fallback; `m0 T@786134`, `u0 T@785120`; all unsubscribers disposed. | v2 foreground progress is projected through the patched `XL T@504908` accumulator and was observed through `onUpdate` before completion (**R**). v1 has no progress emitter. |
| Settlement | Tracker checks handle/ownership/epoch/pause/stop before transitioning (`vX T@756792`, `trackOutcome T@760379`); nonempty completed text (empty → failure); isolation merge only on nonempty completed. Event callback alone never completes. | `adapterVersion===1` + `run` function required; `run({taskId,role,prompt,instructions,cwd,signal}) → non-empty string`, at most once per task, not called on held admission / load failure / pre-start cancel (`R:86-117`; v1 import `R:169-174`, v2 open/run `R:175-180`; `README` §2). Throws → `child-prompt-failed`. |
| Notification | Background intent → `notify_on_terminal`; delivery via native notifier/composition with epoch markers (`aY`; `Rse T@1235512`; `n2 T@861426`; `i2 T@861679`). | Never forge or duplicate from the adapter. |

## 4. Steering, stop, pause, resume

| Situation | Contract | v1 / v2 behavior |
|---|---|---|
| Live / queued message | Persist `pending_steering` + id + `deliver_as`, drain via matching method with `{clientMessageId}` when resident live handle usable; host failure can detach + queue; uncertainty represented, not blindly replayed (queued `T@701332`; direct `T@706825`; `AY T@689408`). | v1 rejects (refusal verified before queue admission — **R**); v2 delivers via `send` (`steer` direct, `followUp` live-workflow) or refuses `not_continuable` when the adapter lacks the method or no live handle exists (**R**). |
| Continuation | `q0.continueTask T@811525` defaults `followUp`; `sendToTask` dispatches via send manager; revivable live terminal gets new epoch + `followUp` after capacity/ownership checks. | Continuing conversations are v2-only and verified (**R**): a completed resident revives through `followUp` under the same task id with a new epoch (direct receipt `kind: "revived"`, workflow `delivery: "revive"`), while a terminal resident without `followUp` is refused `not_continuable`. v1 has no continuing conversations; finished-task `task_send` is refused (`README` §3). Live v1 input is refused `not_continuable` before queue admission (no `steer_queued` record — **R**). |
| Child pause port | `jK.pauseForRun(handle,owner) → handle.runPause.pauseForRun(owner)`; `resumeTurn → runPause.resumeForRun({parentSessionId,parentPauseSeq,resumeId,childSeqCutoff}) → {turnId,outcome} \| {otherHoldLive:true}` or throws `native-resume-refused`; `holdInput(handle,input,{parentSessionId})`; optional `observeHold`. No `runPause` → `native_pause_unavailable`. (`jK T@609955`; `qK T@610423`.) | No `runPause` on either contract. Overlay throws on held admission (`S:29`); a parent Stop does not pause the external operation. |
| Live in-process pause | `uH T@564153` exposes `runPause` only if session has all of `pauseForRun/resumeForRun/holdInput/pauseView`; subscribes before resume for next turn outcome. Hold belongs to a parent — not generic abort/restart. | Not applicable to v1. |
| Abort vs stop | In-process abort→dispose; RPC terminate→dispose; `I2 T@870815` does **not** abort host-session before dispose/detach, but aborts non-host / terminates RPC; persisted state differs by kind. (`T2 T@875075`; `S2 T@868200`.) | `controller.abort()` + await outcome; adapter owns subprocess kill/reap (`README` §4). Import-abort → `run` never executes, no cleanup hook for module-top-level work. |

## 5. DAG surface (engine owns scheduling, journal, recovery)

Client: `SDK.define` (nonempty key, local duplicate check); `start` → `tool.workflow`, returns `{run_id, done, cancel}`, `done()` = wait `detach:false` (`SDK:L12-119`). Routes `moe B@1195961` (start/attach/snapshot/wait/cancel/cancel_node/retry/guide/send/amend/resume; run-scoped need `run_id`); route checks `poe B@1194659` + `A5 B@959619` (exactly one of category/subagent-type, no category+model, no model for built-ins; missing `TASK:`/`STOP WHEN`/verification node = advisory). Validation `ote B@1065813` (empty/oversize, bad/duplicate IDs, oversize prompts, fanout, unknown/self deps, cycles; edge dedupe; waves); public node inputs `aoe B@1186999` / schema `coe B@1188459` incl. `load_skills`. **Fingerprint gap (static inference, retain):** `kte B@1081484` (used by `wte B@1081853` and amend compare) excludes `load_skills` while `Oie B@1148410` materializes skills into effective prompts — a `load_skills`-only change is invisible to same-key reuse and amend diffing. Never treat the fingerprint as a full effective-prompt hash.
Fresh start `_te B@1073240`: validate, lock parent-session+key, compare definition fingerprint (`wte/kte`): equal → existing run; different → `definition_conflict`; else store definition/effective prompts/checkpoint/key index + `dag.run.created`. `attach`/`snapshot` check parent session.
Node → task: `Ine B@1103558` (ancestry, node id as name, effective prompt, route, background; `nodeSpawnPolicy` can deny/force); `Vie B@1172123` proxies `startOwned` with `run_in_background:false`, suppresses latched-run admissions; `Ene B@1104471` owner `{kind:"dag",runId,nodeId,fingerprint=SHA-256(canonical+nodeId[+execAttempt≥1])}`.
Scheduling: `xne B@1104693` eligible iff **all** deps completed; `$ne B@1104833` concurrent frontier subject to residency/lease; `Rne/Cne B@1108936/B@1109129` skip descendants of terminal non-completed deps; waves = admissions, not barriers; deps order only, no output interpolation.
Journal/results/wait: `hne B@1099078` (attach/promote), `vne B@1099942` (await native terminal), `pne B@1095880` (fold into checkpoint), `dte B@1070023` (locked mutations, seqnos, event append, checkpoint write, post-checkpoint replay, stream-overflow); `Gte B@1089115` persists final response as hashed artifact, checkpoint inline capped at 2,000 chars, `Ate/Ote B@1083487` read the artifact (write failure → journal-corrupt; completion ≠ persisted output); `workflow.wait` detaches vs `detach:false` blocks, unwired wait → snapshot + empty `nodes` (`moe`; `Tte B@1083487` closes wait-registration race).

## 6. Retry / amend / send / cancel / stop / restart (read twice: engine-owned vs replay)

**Engine-owned fresh admission (new attempt, same graph identity).**
`Yne B@1115896` refuses retry while pending/running; explicit targets must be
failed/cancelled/skipped (never completed; skipped needs causal ancestors);
omission = failed+cancelled+skipped-descendants; prompt override needs exactly
one explicit node. `Qne B@1117804` records prior task id, increments
`execAttempt` — a **fresh execution**, not a continuation. User-stopped retry
stages without restarting (`Rie B@1150313`; `doe B@1187501`).
Conditional **automatic** infra retries: `qne B@1110710` ≤2 with 1s/2s backoff
for `jne B@1110085` allowlist only (`child-unresponsive`,
`host_unavailable`, `suspended_unresumable`, selected
`session_unavailable`); `child-prompt-failed` explicitly excluded — the
bridge's failure kind never auto-retries. External tasks are additionally excluded from automatic infra-retry in source (`S:38-39`); the live fixture verifies explicit `workflow retry` creates a new task id and unblocks dependents (**R**). Either path can launch again: never
assume replay needs an explicit `retry`.
`_te.amend B@1073240`: same key+session, revalidate, reject
scheduled/running-node changes and running runs, preserve unchanged
state/results, invalidate changed nodes + transitive dependents (attempt++),
add new nodes, update key fingerprint; user-stopped stays stopped (plus §5
`load_skills` gap).

**Replay of an already-started child (recovery, not a new attempt).**
`ure B@1124705` reuses persisted completed results, attaches to live tasks via
owner records; never-started orphan → bounded re-admission with attempt++;
missing owner/artifacts or orphaned active tasks fail rather than assert
success. `pre B@1127558` refuses to wait for a recovered nonterminal record
without a resident child — **a stored task id is not a reattachment handle**.
`q0.reattach T@820010` checks host ownership/residency, epoch, residency
claim; rejects attached handles and unsuitable/changed/terminal records.
`i0 T@779193` (+process restore `T@781000`, `YX T@778326`): no session path →
fresh `start`; path → runner `resume` / process-host restart with persisted
spawn spec + `resumeSessionPath` / host `switchSession`; host-attached may
report awaiting-input or reconcile. No exactly-once guarantee for arbitrary
external providers. **Bridge: external resume/reattach explicitly denied**
(`R:230-232`; `S:31`) — deliberate no-replay degradation.

**Send.** `Xte B@1090801` → `taskManager.sendToTask`: refuses completed/
cancelled runs, taskless nodes, non-continuable children; user-stopped runs
store guidance (`Rie B@1150313`); revived child → node back to running. Direct
`task_send` (`I9 B@989484`) shares the manager but returns task-level
outcomes ≠ DAG guidance. Uncertain (`moe B@1195961`): do not resend — host
may still deliver; response carries effect id. v1 has no resident identity, so generic revival is unsupported there; v2 residents revive through `followUp` (direct `revived`, workflow `delivery: "revive"`, new epoch — **R**).

**Cancel / Stop / shutdown.** Whole-run cancel `yne B@1101588` passes
`abort:"skip"`: the manager (`RY.cancelTask B@695953`; `q0.cancelTask
B@811873`; `Vie`; `Pie B@1149081`) can mark the task cancelled and defer
destruction until `waitForOutcome` settles **without calling `abort`** — a
one-shot without `terminate` is left running while the wait settles silently.
The original bridge handle had no `terminate`, so its adapter could keep
producing effects after the run reported cancelled. The isolated RPC negative control
reproduced this on v1: the fixture observed the adapter start and a cancelled
workflow response but no adapter cleanup marker (`ENOENT`). Direct
`task_cancel` passed in the same run. The staged RPC run verifies both paths (**R**): direct `task_cancel` aborts and waits for adapter cleanup, and whole-workflow `cancel` aborts the live external node and observes its cleanup marker before accepting the response.
User-stop path: `Vie B@1172123/1181500` latches
admissions, suspends scheduler, appends `dag.run.paused(reason:"user_stop",
pauseSeq)`; `Gie B@1165357` snapshots participants + `manager.pauseTask`;
resume coordinates guidance/credentials/cutoffs/reinstall; tool `resume`
refused. Host boundary `DK/jK B@609871` + `OX B@765035`: bridge
`externalOneShot` ≠ `runPause`; parent Stop does not pause the external
operation. `cancel_node` (`Pie`) and user-paused cancel (`Vie`: cancel
nonterminal children with expected epoch, close holds, drop fence) are
separate paths; native abort stays cooperative. Shutdown recovery `sre
B@1121366` / `are B@1123080` / `cre B@1124154` / `Vie`: eligible runs →
`session_shutdown`, lease → `previousLeaseHolderPid`, install/reattach on
return; only paused runs claimed, live holders respected, user-stopped
excluded. Durable adapter checklist: stable provider operation id,
queryable operation state, fenced/idempotent delivery, reattachment bound to
native owner/lease/epoch — else report lost/uncertain, reconcile explicitly,
never auto-replay; native records or synthetic transcripts prove nothing
about provider effects.

## 7. Process / host / model / tool / approval / worktree boundaries

- Execution: config defaults `C@163792`; auto-select `FQ`/`qQ T@728257`;
  host vs in-process `Roe T@1209571`. Bridge: in-process only; `process`
  requested or configured → refused (`R:37-60,211-220`); `process` wrapper
  delegates non-external specs natively.
  Team assembly is a separate native surface and is out of scope here:
  unsupported for external adapters, unprobed, and not claimed to behave
  like the stage-tested workpool pre-admission refusal.
- Model: agent config accepts explicit model, but external roles reject it
  (planner error); `external-task/*` as a model refused in both directions
  (`R:37-60,238-245`); RPC `set_model` → `Model not found`
  (`README` §3); route/model mismatch → throw (`R:198-210`).
  `effectiveModel()` is `undefined` on both contracts — never present synthetic usage as
  provider metrics.
- Tools/approval: agent config accepts a `permission` block plus `tools/disallowed_tools` (`OmoAgentPermissionSchema C@142827`, `OmoAgentDefInputSchema C@143155`), but schema ≠ enforcement. Native scope computed by `VH/YH/QH/XH T@573679` (kernel-tool diagnostic warns parent-closure host calls use parent permissions); real sessions via `xG T@583632` + trust/scope `F0 T@839890`; process runners get parent permission/dialog context via `Roe`. **Enforced refusal (implemented, RPC-verified):** the bridge guard checks tool scope (`checkRole`/`validateSpec`, `R:37-60,198-210`) and since this change also checks the `permission` block (`R:57-59`; planner `R:238-245`): a manifest-bound role with an explicit native permission policy ends in a planner error before the adapter loads (**R**: adapter entry marker unchanged). Bridge passes only the explicit context into trusted local JS — v1 `{taskId,role,prompt,instructions,cwd,signal}`, v2 `{taskId,role,instructions,cwd,signal}` at open plus `{prompt,signal,emit}` per turn (`R:8-23,37-60,86-180,198-210`; `README` §2/§4). Absolute module path ≠ sandbox; cwd ≠ sandbox; no approval inheritance inside the adapter. Manifest: absolute path, `version:1`, `roles: {external-*: absolute-module}`; extra fields ignored, not rejected (`README` §1).
- Worktree/isolation: native isolation defaults `enabled:false`,
  `backend:auto`, `apply:true`, `merge:patch` (`C@162744`); prepared in
  `#xe`, metadata recorded, merged dir becomes manager cwd, settle/merge
  after outcome; `dY` prefers `spec.cwd ?? managerCwd` — trace the caller,
  claim nothing universal. DAG nodes expose no per-node
  isolated/apply/merge flags (`coe/aoe/Ine`; isolation manager `B@799518`;
  `q0 B@808881`). DAG isolation is filesystem/worktree, not provider
  sandboxing.
- Dispatch shapes: direct task has no `model` field (`README` §3);
  workflow node `{id, subagent_type: external-*, prompt}` then wait on run id
  (`README` §3); staged launcher + `OMO_EXTERNAL_SUBAGENTS_MANIFEST` +
  version/hash gate + rollback to stock launcher (`README` §5).

## 8. Verification, disagreements, and what is still unproven

- New spot check in this document (**P-spot**, read-only): installed
  `omo-task.js` exists (1,327,580 bytes); samples at `T@775944` (`async
  function GX`), `T@801196` (`startStaged` creation port), `T@790173`
  (`function E0`), `T@609955` (`jK…pauseForRun`) match the cited symbols;
  `T@703350` sits in the send-guard region cited as `sendToTask` ~703350;
  `package.json` reads `5.1.84`. Byte counts differ from char offsets by
  encoding — offsets were not re-derived, only symbol presence confirmed.
- Sources and labels: everything not marked **R** or **P-spot** is **S**: it restates the two QA audits and the bridge/README sources. `stage.js`, `bridge.test.js`, and the RPC fixtures are cited by exact check name below; those quoted assertions are the witnessed **R** checks of this task (staged isolated 5.1.84 run, exit 0), distinct from the audits' own no-probe scope.
- Disagreements: none material. Letter difference (`T@` vs `B@`) is the same
  file under two audit conventions. Plan `startPaused ~801040` vs task audit
  `T@801196` are constructor vs commit sites of the same creation port, not
  conflicting claims. `sendToTask ~703350` (plan) vs queued `T@701332` /
  live `T@706825` (task audit) are guard vs route sites.
- Verified in **R** (exact fixture check names): `native task completion, with external role instructions`; `adapter failure enters native task result`; `adapter timeout diagnostic is not recast as native model fallback`; `native cancel aborts adapter and waits for its cleanup`; `v1 live task_send is refused before queue admission` (no `steer_queued` record); `native DAG executes an external role`; `native whole-DAG cancel aborts and cleans up the live external node`; `foreground onUpdate observes genuine progress before completion` (progress visible pre-completion, transcript holds only the final); `explicit native permission policy is refused before adapter execution` (entry marker unchanged); `v2 live task_send delivers steer with external acknowledgement` (`mode: "steer"`); `native workflow send delivers live followUp mode` (receipt `sent`); `workflow send revives a completed resident node while its run is active` (`delivery: "revive"`); `completed resident revives through followUp with a new epoch and outcome` (receipt `revived`); `live task without send is refused before queue admission`; `uninitialized queued external task rejects input before queue admission` (no adapter marker); `terminal resident without followUp is not continuable`; `explicit failed-node retry creates a new task and unblocks its dependent` (new task id). Model isolation: `get_available_models` excludes `external-task/*`, `set_model` → `Model not found`. Pinned unit suite: **140 pass, 0 fail**; syntax checks and `git diff --check` clean; bundle hash unchanged (per plan parent-acceptance checkpoint).
- Retained gaps (still unproven, do not build on): caller-scope/epoch ordering across independently controlled owners (fixture LIMITATION; the `S:34` guard checks scope/epoch in source but the live probe does not vary owners); multi-node/lease-handoff/amend and automatic retry (auto-retry disabled for external in source `S:38-39`, not exercised live); the §5 `load_skills` fingerprint gap (static inference); pause/transport/restore behavior. Do not replay an external effect because a task record exists.
