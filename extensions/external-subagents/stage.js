import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const version = "5.1.84";
const expectedHash = "d3608273730e8bcacece264fced79e468e049f528df3742909cce61a32bc65a7";
const plugin = "plugin/extensions/omo-task.js";
const runtimeFiles = [
  ["runtime.js", "external-subagents-runtime.js"],
  ["external-subagents-child.js"],
  ["external-subagents-tool-progress.js"],
  ["external-subagents-transcript.js"],
];

function runtimeEntries(bridgePath) {
  const directory = dirname(bridgePath);
  return runtimeFiles.map(([name]) => [name, name === "runtime.js" ? bridgePath : join(directory, name)]);
}

async function hashEntries(files) {
  const digests = await Promise.all(files.map(async ([name, path]) =>
    [name, createHash("sha256").update(await readFile(path)).digest("hex")]));
  return createHash("sha256").update(JSON.stringify(digests)).digest("hex");
}

export async function stageRuntimeHash(bridgePath) {
  if (!isAbsolute(bridgePath)) throw new Error("Bridge path must be absolute");
  return hashEntries(runtimeEntries(bridgePath));
}

export async function getOverlayPatchFingerprint() {
  const bridgePath = fileURLToPath(new URL("./runtime.js", import.meta.url));
  return hashEntries([["stage.js", fileURLToPath(import.meta.url)], ...runtimeEntries(bridgePath)]);
}

function replaceOnce(source, anchor, replacement) {
  const index = source.indexOf(anchor);
  if (index < 0 || source.indexOf(anchor, index + anchor.length) !== -1) {
    throw new Error(`OMO 5.1.84 staging anchor missing or ambiguous: ${anchor}`);
  }
  return source.slice(0, index) + replacement + source.slice(index + anchor.length);
}

function patch(source) {
  let result = `import { createBridge as __omoExternalBridge, withAcpDagModels as __omoAcpDagModels, quoteExternalAssistantLog as __omoQuoteExternalAssistantLog } from "./external-subagents-runtime.js";\nconst __omoExternalTask = e => typeof e?.model==="string"&&e.model.startsWith("external-task/");\nconst __failedAcpTask = e => e.status==="error"&&__omoExternalTask(e)&&/^\\[ACP_[A-Z_]+\\]/.test(e.error_message??"");\n${source}`;
  const factory = "E=e.runnerFactories??$oe,x=()=>o.modelRegistry()";
  result = replaceOnce(result, factory,
    "__externalBridge=__omoExternalBridge({env:e.env??process.env,agents:u,config:k,native:e.runnerFactories??$oe,resolve:(role,model)=>Lk(role,u,void 0,{modelOverride:model}),toPlan:value=>xse(value,void 0),canonicalCategory:name=>Zc(name),categoryInfo:(name,cfg)=>{let s=Zc(name),d=Object.hasOwn(cfg?.categories??{},s)?cfg.categories[s]:void 0,l=Object.hasOwn(Wy??{},s)?Wy[s]:void 0;if(d?.disable===true)return{known:true,disabled:true,category:s};if(l===void 0&&d==null)return{known:false,category:s};let t=d?.model??l?.model,r=(Object.hasOwn(Vy??{},s)?Vy[s]:void 0)?.(t)??(Object.hasOwn(Ky??{},s)?Ky[s]:void 0)??\"\",a=d?.prompt_append;return{known:true,disabled:false,category:s,promptAppend:a?r?`${r}\\n\\n${a}`:a:r||void 0}}}),E=__externalBridge.factories,x=()=>o.modelRegistry()");
  // The bridge wraps the runner *before* F0, so resolve the same native
  // child directory from its managed spec. Do not create an AgentSession.
  result = replaceOnce(result, "native:e.runnerFactories??$oe,resolve:",
    "native:e.runnerFactories??$oe,openJournal:async spec=>{let{SessionManager}=await Os(),s=F0(spec,{});return SessionManager.create(s.cwd,kG(s),{spawnedBy:{parentSessionId:s.parentSessionId,rootSessionId:s.rootSessionId,taskId:s.taskId}})},resolve:");
  result = replaceOnce(result, 'stateDir:nY(o,"children",t.task_id),prompt:s,depth:',
    'stateDir:nY(o,"children",t.task_id),prompt:s,...typeof r.model==="string"&&r.model.startsWith("external-task/")?{externalTaskPrompt:n.prompt}:{},depth:');
  // Admission finishes before the adapter is opened. On the ready signal
  // use the native spawn-facts writer again without another started notice.
  result = replaceOnce(result, 'd=WV({store:e.store,taskId:n,now:r}),l=t.subscribe(r=>{',
    'd=WV({store:e.store,taskId:n,now:r}),l=t.subscribe(r=>{if("external_subagent_transcript_ready"===r.type&&t.externalOneShot===true){e.onTranscriptReady?.();return}');
  result = replaceOnce(result, '#qe(e,t){return E0({handle:e,taskId:t,',
    '#qe(e,t){return E0({handle:e,taskId:t,onTranscriptReady:()=>{if(this.#Z.get(t)?.handle===e)this.#He(t,e,!1)},');
  result = replaceOnce(result, '#He(e,t){let n=t.effectiveModel?.(),r=!1;',
    '#He(e,t,announce=!0){let n=t.effectiveModel?.(),r=!1;');
  result = replaceOnce(result, 'r&&this.#ae.notifyStarted(e)}#Je(',
    'r&&announce&&this.#ae.notifyStarted(e)}#Je(');
  // These consumers treat a transcript or child id as a live execution
  // target. Display journals may still be read by the separate Web reader.
  result = replaceOnce(result, 'function EX(e,t){let n=Lx(',
    'function EX(e,t){if(__omoExternalTask(e.store.load(t)))return;let n=Lx(');
  result = replaceOnce(result, 'find(t=>t.child_session_id===e&&"running"===t.status',
    'find(t=>!__omoExternalTask(t)&&t.child_session_id===e&&"running"===t.status');
  result = replaceOnce(result, 'find(e=>(e.child_session_id===t||void 0!==n&&e.task_id===n)',
    'find(e=>(!__omoExternalTask(e)&&e.child_session_id===t||void 0!==n&&e.task_id===n)');
  result = replaceOnce(result, 'n.has(t.parent_session_id)&&void 0!==t.child_session_id&&!n.has(t.child_session_id)',
    'n.has(t.parent_session_id)&&!__omoExternalTask(t)&&void 0!==t.child_session_id&&!n.has(t.child_session_id)');
  result = replaceOnce(result, '),t).flatMap(e=>void 0===e.child_session_id?[]:[e.child_session_id])',
    '),t).flatMap(e=>__omoExternalTask(e)||void 0===e.child_session_id?[]:[e.child_session_id])');
  result = replaceOnce(result, '[t,...n.flatMap(e=>void 0===e.child_session_id?[]:[e.child_session_id])]',
    '[t,...n.flatMap(e=>__omoExternalTask(e)||void 0===e.child_session_id?[]:[e.child_session_id])]');
  // Keep ACP task_output on its existing event-log path. The display
  // journal is not another source for the native flattened text parser.
  result = replaceOnce(result, 'P1=({taskId:e,stateDir:t})=>',
    'P1=({taskId:e,stateDir:t,record})=>');
  result = replaceOnce(result, 'return n;let r=O1(t,e);',
    'return n;if(__omoExternalTask(record))return{entries:[],source:"none"};let r=O1(t,e);');
  result = replaceOnce(result, 'let o=e.transcriptReader??P1,{entries:s,source:a,truncated:d}=o({taskId:t.task_id',
    'let o=e.transcriptReader??(args=>P1({...args,record:t})),{entries:s,source:a,truncated:d}=o({taskId:t.task_id');
  result = replaceOnce(result, "planner:Ese(k,u,x,", "planner:__externalBridge.planner(Ese(k,u,x,");
  const end = "({cwd:o.cwd(),agentDir:w.agentDir??$O({env:e.env??process.env})})),omoConfig:k";
  result = replaceOnce(result, end, "({cwd:o.cwd(),agentDir:w.agentDir??$O({env:e.env??process.env})}))),omoConfig:k");
  const admission = 'let t=n.commit();if("launch"===t.kind||void 0===i.runPause)';
  result = replaceOnce(result, admission,
    'let t=n.commit();if("launch"!==t.kind&&i.externalOneShot===true)throw Error("External subagents cannot start while admission is held");if("launch"===t.kind||void 0===i.runPause)');
  result = replaceOnce(result, "async function i0(e){return",
    'async function i0(e){if(typeof e.record.model==="string"&&e.record.model.startsWith("external-task/"))return t0("unrecoverable","respawn_failed","External subagent runs cannot be restored or replayed");return');
  const send = "if(wY(o,t.expectedRunEpoch))return bY(o);let f=DP(o);";
  result = replaceOnce(result, send,
    'if(wY(o,t.expectedRunEpoch))return bY(o);if(typeof o.model==="string"&&o.model.startsWith("external-task/")){let h=e.liveHandle(o.task_id),m=t.deliverAs??"followUp",live="running"===o.status;if(!["steer","followUp"].includes(m)||"resident"!==o.residency_state||void 0!==o.cancel_requested||!0===o.killed||void 0!==o.suspension_reason||h?.task_id!==o.task_id||(live?!h.externalCanSend?.():!["completed","error","interrupted"].includes(o.status)||!h.externalCanFollowUp?.()))return{kind:"not_continuable",task_id:o.task_id,reason:"External task cannot accept this input.",suggestion:NY}}let f=DP(o);');
  const cancel = "async cancelTask(e,t,n){let r=await this.#ae.cancelTask(e,t,n);";
  result = replaceOnce(result, cancel,
    'async cancelTask(e,t,n){let a=this.#ve(e);if("skip"===n?.abort&&typeof a?.model==="string"&&a.model.startsWith("external-task/"))n={...n,abort:void 0};let r=await this.#ae.cancelTask(e,t,n);');
  const cancelEvent = 'return e.store.appendEvent(c.task_id,{type:"cancelled",payload:{previous_status:c.status,...void 0!==d?{reason:d}:{}}})';
  result = replaceOnce(result, cancelEvent,
    `let __externalNote=y?.externalCancellationNote?.();if(__externalNote)e.store.mutate(c.task_id,e=>"cancelled"===e.status&&e.notification.run_epoch===c.notification.run_epoch?{...e,error_message:[e.error_message,__externalNote].filter(Boolean).join("\\n")}:e);${cancelEvent}`);
  result = replaceOnce(result, "function jne(e){if(void 0!==e.cancel_requested)return!1;",
    'function jne(e){if(typeof e.model==="string"&&e.model.startsWith("external-task/"))return!1;if(void 0!==e.cancel_requested)return!1;');
  result = replaceOnce(result, "return{runPause:j,admissionBarrier:n,manager:A,",
    "return{externalBridge:__externalBridge,runPause:j,admissionBarrier:n,manager:A,");
  result = replaceOnce(result, "taskToolDeps:t=>({manager:A,omoConfig:e.omoConfig,",
    "taskToolDeps:t=>({externalBridge:__externalBridge,manager:A,omoConfig:e.omoConfig,");
  result = replaceOnce(result, 'function I5(e,t){if("subagentType"in e)return',
    'function I5(e,t){if("category"in e&&t.externalBridge?.isExternalCategoryRoute(e.category)&&"auto"===t.omoConfig.task?.default_execution_mode&&void 0===t.omoConfig.categories?.[e.category]?.execution_mode)return"in-process";if("subagentType"in e&&t.externalBridge?.isExternalRoute(e.subagentType)&&"auto"===t.omoConfig.task?.default_execution_mode&&void 0===t.agents[e.subagentType]?.executionMode&&void 0===t.omoConfig.agents?.[e.subagentType]?.execution_mode)return"in-process";if("subagentType"in e)return');
  result = replaceOnce(result, "executionMode:{agents:e.engine.agents,config:e.engine.omoConfig,",
    "executionMode:{externalBridge:e.engine.externalBridge,agents:e.engine.agents,config:e.engine.omoConfig,");
  result = replaceOnce(result, 'if("message_end"!==e.type)return t;let n=nF(e.message);',
    'if("external_subagent_progress"===e.type&&"string"==typeof e.text){let n=nF({role:"assistant",content:[{type:"text",text:e.text}]});return void 0===n?t:(s=n,!0)}if("message_end"!==e.type)return t;let n=nF(e.message);');
  // Native BL counts the stock start once; XL keeps the original ACP label
  // for active calls and clears it at turn end without forging an outcome.
  result = replaceOnce(result, "function XL(e,t,n,r=Date.now,i){let o,s,a,",
    "function XL(e,t,n,r=Date.now,i){let __acpActive=new Map,o,s,a,");
  const toolProgress = 'if("tool_execution_start"===e.type&&"string"==typeof e.toolName)return o=tF';
  result = replaceOnce(result, toolProgress,
    `if(!0===e.externalTool){if("completed"===e.status||"failed"===e.status)__acpActive.delete(e.toolCallId);else __acpActive.set(e.toolCallId,e.externalToolName??e.toolName);return o=[...__acpActive.values()].at(-1),!0}if("message_end"===e.type&&__acpActive.size>0)__acpActive.clear(),o=void 0;${toolProgress}`);
  // w0 has already built this assistant payload; the event and final stay raw.
  const appendChildEvent = "void 0!==r&&e.appendEvent(t,r)}function b0(";
  result = replaceOnce(result, appendChildEvent,
    `if(r?.type===_0)r.payload.text=__omoQuoteExternalAssistantLog(r.payload.text,e.load?.(t)?.model);${appendChildEvent}`);
  result = replaceOnce(result, "let o=i.plan,s=jQ({childDepth:r.depth",
    'let o=i.plan;if(typeof o.model==="string"&&o.model.startsWith("external-task/"))throw new Us("policy_denied","External subagents do not support workpool workers");let s=jQ({childDepth:r.depth');
  result = replaceOnce(result, "function HV(e,t,n){let r=",
    'function HV(e,t,n){if(typeof e.model==="string"&&e.model.startsWith("external-task/"))return{error_message:t.message,failure_kind:t.kind};let r=');
  result = replaceOnce(result, 'function q1(e){return"not-continuable"===Ww(',
    'function q1(e){if(__failedAcpTask(e))return"";return"not-continuable"===Ww(');
  result = replaceOnce(result, '+R5(e.task_id),n)',
    '+(__failedAcpTask(e)?`\\n\\n[task_id: ${e.task_id}]`:R5(e.task_id)),n)');
  result = replaceOnce(result, 'continuation:!0}}(e.record,t.result,t.skills)',
    'continuation:!__failedAcpTask(e)}}(e.record,t.result,t.skills)');
  result = replaceOnce(result, "async#be(e){if(this.workpools.ownsTask(e.taskId))return!1;",
    'async#be(e){let __externalRecord=this.#ve(e.taskId);if(typeof __externalRecord?.model==="string"&&__externalRecord.model.startsWith("external-task/"))return!1;if(this.workpools.ownsTask(e.taskId))return!1;');
  const workflowMode = 'function Sne(e,t){if(void 0===e.executionMode)return{};';
  result = replaceOnce(result, workflowMode,
    'function Sne(e,t){if(void 0===e.executionMode)return{};if("agent"===t.kind&&e.executionMode.externalBridge?.isExternalRoute(t.agent)&&"auto"===e.executionMode.config.task?.default_execution_mode&&void 0===e.executionMode.agents[t.agent]?.executionMode)return{execution_mode:"in-process"};if("category"===t.kind&&e.executionMode.externalBridge?.isExternalCategoryRoute(t.category)&&"auto"===e.executionMode.config.task?.default_execution_mode&&void 0===e.executionMode.config.categories?.[t.category]?.execution_mode)return{execution_mode:"in-process"};');
  // Carry the real category from the native record (aY) through dY to
  // the runner/adaptor; no fake agent is synthesized for categories.
  const dyAgent = "...void 0!==t.agent_type?{agentType:t.agent_type}:{},...void 0!==a?{instructions:a}:{},";
  result = replaceOnce(result, dyAgent,
    "...void 0!==t.agent_type?{agentType:t.agent_type}:{},...void 0!==r.category?{category:r.category}:{},...void 0!==t.category?{category:t.category}:{},...void 0!==a?{instructions:a}:{}," );
  // No persistence hook is needed for the ACP model: the staged runtime
  // emits message:{provider,model} and the native u0 observer already
  // persists only effective_model under its gY guard. record.model stays
  // the external-task/* sentinel; resolved_model is never touched.
  // Presentation-only carriage: prefer effective_model in the DAG line.
  result = replaceOnce(result, 'r=n?.resolved_model?.display??n?.model??("agent"===e.route.kind?e.route.model:void 0);',
    'r=n?.effective_model?.display??n?.resolved_model?.display??n?.model??("agent"===e.route.kind?e.route.model:void 0);');
  result = replaceOnce(result, "execute:(e,t)=>moe(i,t)",
    "execute:async(e,t)=>__omoAcpDagModels(await moe(i,t),n.taskRecord)");
  // Presentation-only carriage: prefer effective_model in the task list.
  result = replaceOnce(result, 'ML({category:e.category,agentType:e.subagent_type,resolvedModel:e.resolved_model,model:e.model})',
    'ML({category:e.category,agentType:e.subagent_type,resolvedModel:e.resolved_model,effectiveModel:e.effective_model,model:e.model})');
  return result;
}

export async function stageOverlay(sourcePath, destinationPath) {
  if (!isAbsolute(sourcePath) || !isAbsolute(destinationPath)) throw new Error("Source and destination must be absolute paths");
  const source = await realpath(sourcePath);
  const parent = await realpath(dirname(destinationPath));
  const destination = join(parent, basename(destinationPath));
  const relation = relative(source, destination);
  if (relation === "" || (!relation.startsWith("..") && !isAbsolute(relation)) ||
      relative(destination, source) === "") throw new Error("Overlay must be outside the source package");
  const packageInfo = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  const original = await readFile(join(source, plugin));
  const hash = createHash("sha256").update(original).digest("hex");
  if (packageInfo.version !== version || hash !== expectedHash) throw new Error("OMO source version or task plugin hash does not match 5.1.84");
  const patched = patch(original.toString("utf8"));
  await mkdir(destination);
  for (const entry of await readdir(source)) {
    await cp(join(source, entry), join(destination, entry), { recursive: true, force: false, errorOnExist: true });
  }
  const target = join(destination, plugin);
  for (const directory of [join(destination, "plugin"), dirname(target)]) {
    if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) {
      throw new Error("Staged plugin parents must be real directories inside the overlay");
    }
  }
  if (!(await lstat(target)).isFile()) throw new Error("Staged task plugin is not a regular file");
  await writeFile(target, patched);
  for (const [sourceName, targetName = sourceName] of runtimeFiles) {
    await cp(fileURLToPath(new URL(sourceName, import.meta.url)), join(dirname(target), targetName), { errorOnExist: true, force: false });
  }
  try {
    await lstat(join(destination, "node_modules"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await symlink(dirname(source), join(destination, "node_modules"), "dir");
  }
  return destination;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , source, destination] = process.argv;
  if (!source || !destination || process.argv.length !== 4) {
    console.error("Usage: bun stage.js /absolute/path/to/omo-ai /absolute/new/overlay");
    process.exitCode = 1;
  } else {
    stageOverlay(source, destination).then(
      (path) => console.log(path),
      (error) => { console.error(error); process.exitCode = 1; },
    );
  }
}
