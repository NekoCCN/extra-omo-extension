import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const version = "5.1.99";
const expectedHash = "3c07589c10f123b7a75ed190390454c60ab9c2e6af6cf814492d6f55ecce9a6a";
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
    throw new Error(`OMO ${version} staging anchor missing or ambiguous: ${anchor}`);
  }
  return source.slice(0, index) + replacement + source.slice(index + anchor.length);
}

function patch(source) {
  let result = `import { createBridge as __omoExternalBridge, withAcpDagModels as __omoAcpDagModels, quoteExternalAssistantLog as __omoQuoteExternalAssistantLog } from "./external-subagents-runtime.js";\nconst __omoExternalTask = e => typeof e?.model==="string"&&e.model.startsWith("external-task/");\nconst __failedAcpTask = e => e.status==="error"&&__omoExternalTask(e)&&/^\\[ACP_[A-Z_]+\\]/.test(e.error_message??"");\n${source}`;
  const factory = "E=e.runnerFactories??Cle,$=()=>s.modelRegistry()";
  // The bridge wraps the runner before u2, so resolve the same native
  // child directory from its managed spec. Do not create an AgentSession.
  result = replaceOnce(result, factory,
    "__externalBridge=__omoExternalBridge({env:e.env??process.env,agents:p,config:w,native:e.runnerFactories??Cle,openJournal:async spec=>{let{SessionManager}=await Os(),s=u2(spec,{});return SessionManager.create(s.cwd,JK(s),{spawnedBy:{parentSessionId:s.parentSessionId,rootSessionId:s.rootSessionId,taskId:s.taskId}})},resolve:(role,model)=>Xk(role,p,void 0,{modelOverride:model}),toPlan:value=>Mue(value,void 0),canonicalCategory:name=>Qu(name),categoryInfo:(name,cfg)=>{let s=Qu(name),d=Ck(cfg?.categories??{},s),l=Ck(ik,s);if(d?.disable===true)return{known:true,disabled:true,category:s};if(l===void 0&&d==null)return{known:false,category:s};let t=d?.model??l?.model,r=Ck(uk,s)?.(t)??Ck(ak,s)??\"\",a=d?.prompt_append;return{known:true,disabled:false,category:s,promptAppend:a?r?`${r}\\n\\n${a}`:a:r||void 0}}}),E=__externalBridge.factories,$=()=>s.modelRegistry()");
  result = replaceOnce(result, 'stateDir:UQ(o,"children",t.task_id),prompt:s,depth:',
    'stateDir:UQ(o,"children",t.task_id),prompt:s,...__omoExternalTask(r)?{externalTaskPrompt:n.prompt}:{},depth:');
  // Admission finishes before the adapter is opened. On the ready signal
  // use the native spawn-facts writer again without another started notice.
  result = replaceOnce(result, 'l=t.subscribe(r=>{"retry_fallback_exhausted"===r.type&&e.fallbackExhaustions.add(t),',
    'l=t.subscribe(r=>{if("external_subagent_transcript_ready"===r.type&&t.externalOneShot===true){e.onTranscriptReady?.();return}"retry_fallback_exhausted"===r.type&&e.fallbackExhaustions.add(t),');
  result = replaceOnce(result, '#Ve(e,t){let n=j2({handle:e,taskId:t,',
    '#Ve(e,t){let n=j2({handle:e,taskId:t,onTranscriptReady:()=>{if(this.#ie.get(t)?.handle===e)this.#rt(t,e,!1)},');
  result = replaceOnce(result, '#rt(e,t){let n=t.effectiveModel?.(),r=!1;',
    '#rt(e,t,announce=!0){let n=t.effectiveModel?.(),r=!1;');
  result = replaceOnce(result, 'r&&this.#ye.notifyStarted(e)}#st(',
    'r&&announce&&this.#ye.notifyStarted(e)}#st(');
  // These consumers treat a transcript or child id as a live execution
  // target. Display journals may still be read by the separate Web reader.
  result = replaceOnce(result, 'function t0(e,t){let n=NT(',
    'function t0(e,t){if(__omoExternalTask(e.store.load(t)))return;let n=NT(');
  result = replaceOnce(result, 'find(t=>t.child_session_id===e&&"running"===t.status',
    'find(t=>!__omoExternalTask(t)&&t.child_session_id===e&&"running"===t.status');
  result = replaceOnce(result, 'find(e=>(e.child_session_id===t||void 0!==n&&e.task_id===n)',
    'find(e=>(!__omoExternalTask(e)&&e.child_session_id===t||void 0!==n&&e.task_id===n)');
  result = replaceOnce(result, 'n.has(t.parent_session_id)&&void 0!==t.child_session_id&&!n.has(t.child_session_id)',
    'n.has(t.parent_session_id)&&!__omoExternalTask(t)&&void 0!==t.child_session_id&&!n.has(t.child_session_id)');
  result = replaceOnce(result, '),t).flatMap(e=>void 0===e.child_session_id?[]:[e.child_session_id])',
    '),t).flatMap(e=>__omoExternalTask(e)||void 0===e.child_session_id?[]:[e.child_session_id])');
  result = replaceOnce(result, '[e,...r.flatMap(e=>void 0===e.child_session_id?[]:[e.child_session_id])]',
    '[e,...r.flatMap(e=>__omoExternalTask(e)||void 0===e.child_session_id?[]:[e.child_session_id])]');
  // Keep ACP task_output on its existing event-log path. The display
  // journal is not another source for the native flattened text parser.
  result = replaceOnce(result, 'F3=({taskId:e,stateDir:t})=>',
    'F3=({taskId:e,stateDir:t,record})=>');
  result = replaceOnce(result, 'return n;let r=L3(t,e);',
    'return n;if(__omoExternalTask(record))return{entries:[],source:"none"};let r=L3(t,e);');
  result = replaceOnce(result, 'let o=e.transcriptReader??F3,{entries:s,source:a,truncated:d}=o({taskId:t.task_id',
    'let o=e.transcriptReader??(args=>F3({...args,record:t})),{entries:s,source:a,truncated:d}=o({taskId:t.task_id');
  result = replaceOnce(result, "planner:Rue(w,p,$,", "planner:__externalBridge.planner(Rue(w,p,$,");
  const end = "({cwd:s.cwd(),agentDir:b.agentDir??$R({env:e.env??process.env})})),omoConfig:w";
  result = replaceOnce(result, end, "({cwd:s.cwd(),agentDir:b.agentDir??$R({env:e.env??process.env})}))),omoConfig:w");
  const admission = 'let t=n.commit();if("launch"===t.kind||void 0===i.runPause)';
  result = replaceOnce(result, admission,
    'let t=n.commit();if("launch"!==t.kind&&i.externalOneShot===true)throw Error("External subagents cannot start while admission is held");if("launch"===t.kind||void 0===i.runPause)');
  result = replaceOnce(result, "async function g2(e){return void 0===e.sessionPath?",
    'async function g2(e){if(__omoExternalTask(e.record))return a2("unrecoverable","respawn_failed","External subagent runs cannot be restored or replayed");return void 0===e.sessionPath?');
  result = replaceOnce(result, 'let n=function(e){return nX(e)?{kind:"invalid_state",task_id:e.task_id,reason:`Task ${e.task_id} is ${e.status}; only a task waiting for input can be re-dispatched.`}',
    'if(__omoExternalTask(t))return{kind:"invalid_state",task_id:t.task_id,reason:"External subagent runs cannot be re-dispatched or replayed"};let n=function(e){return nX(e)?{kind:"invalid_state",task_id:e.task_id,reason:`Task ${e.task_id} is ${e.status}; only a task waiting for input can be re-dispatched.`}');
  const send = 'let f=e.sendWhileRunHeld?.(o,t.message);';
  // Keep 5.1.99's caller-scoped lookup, epoch check and native policy
  // first. Stop before the held-input path as well as the ordinary queue.
  result = replaceOnce(result, send,
    'if(__omoExternalTask(o)){let h=e.liveHandle(o.task_id),mode=t.deliverAs??"followUp",live="running"===o.status;if(!["steer","followUp"].includes(mode)||"resident"!==o.residency_state||void 0!==o.cancel_requested||!0===o.killed||void 0!==o.suspension_reason||h?.task_id!==o.task_id||(live?!h.externalCanSend?.():!["completed","error","interrupted"].includes(o.status)||!h.externalCanFollowUp?.()))return{kind:"not_continuable",task_id:o.task_id,reason:"External task cannot accept this input.",suggestion:AX}}'+send);
  // Native destroy now aborts in-process handles even on the DAG skip route.
  // Read cleanup evidence after that single destruction, including rejection.
  const destroy = 'await e.destruction.destroyResidentTask(u.task_id,"cancel"),{kind:"cancelled",task_id:u.task_id,previous_status:u.status';
  result = replaceOnce(result, destroy,
    'await(async()=>{try{await e.destruction.destroyResidentTask(u.task_id,"cancel")}finally{let note=_?.externalCancellationNote?.();if(note)e.store.mutate(u.task_id,e=>"cancelled"===e.status&&e.notification.run_epoch===u.notification.run_epoch?{...e,error_message:[e.error_message,note].filter(Boolean).join("\\n")}:e)}})(),{kind:"cancelled",task_id:u.task_id,previous_status:u.status');
  result = replaceOnce(result, "function wse(e){if(void 0!==e.cancel_requested)return!1;",
    'function wse(e){if(__omoExternalTask(e))return!1;if(void 0!==e.cancel_requested)return!1;');
  result = replaceOnce(result, "return{runPause:q,admissionBarrier:r,manager:O,",
    "return{externalBridge:__externalBridge,runPause:q,admissionBarrier:r,manager:O,");
  result = replaceOnce(result, "taskToolDeps:t=>({manager:O,omoConfig:e.omoConfig,",
    "taskToolDeps:t=>({externalBridge:__externalBridge,manager:O,omoConfig:e.omoConfig,");
  result = replaceOnce(result, 'function D8(e,t){if("subagentType"in e)return',
    'function D8(e,t){if("category"in e&&t.externalBridge?.isExternalCategoryRoute(e.category)&&"auto"===t.omoConfig.task?.default_execution_mode&&void 0===t.omoConfig.categories?.[e.category]?.execution_mode)return"in-process";if("subagentType"in e&&t.externalBridge?.isExternalRoute(e.subagentType)&&"auto"===t.omoConfig.task?.default_execution_mode&&void 0===t.agents[e.subagentType]?.executionMode&&void 0===t.omoConfig.agents?.[e.subagentType]?.execution_mode)return"in-process";if("subagentType"in e)return');
  result = replaceOnce(result, "executionMode:{agents:e.engine.agents,config:e.engine.omoConfig,",
    "executionMode:{externalBridge:e.engine.externalBridge,agents:e.engine.agents,config:e.engine.omoConfig,");
  result = replaceOnce(result, 'if("message_end"!==e.type)return t;let n=hz(e.message);',
    'if("external_subagent_progress"===e.type&&"string"==typeof e.text){let n=hz({role:"assistant",content:[{type:"text",text:e.text}]});return void 0===n?t:(s=n,!0)}if("message_end"!==e.type)return t;let n=hz(e.message);');
  // Native nz counts the stock start once; pz keeps the original ACP label
  // for active calls and clears it at turn end without forging an outcome.
  result = replaceOnce(result, "function pz(e,t,n,r=Date.now,i){let o,s,a,",
    "function pz(e,t,n,r=Date.now,i){let __acpActive=new Map,o,s,a,");
  result = replaceOnce(result, "{resolvedModel:l,model:u}=t,c=0,p=!1,f=!0===i?.awaitingInput,m=n=>ZF({identity:WF({taskId:e,name:t.name,description:t.description,taskSummary:t.taskSummary}),target:KF({category:t.category,agentType:t.agentType,resolvedModel:l,model:u,fallbackCount:c}),",
    "{resolvedModel:l,effectiveModel:__em,model:u}=t,c=0,p=!1,f=!0===i?.awaitingInput,m=n=>ZF({identity:WF({taskId:e,name:t.name,description:t.description,taskSummary:t.taskSummary}),target:KF({category:t.category,agentType:t.agentType,resolvedModel:l,effectiveModel:__em,model:u,fallbackCount:c}),");
  const toolProgress = 'if("tool_execution_start"===e.type&&"string"==typeof e.toolName)return o=mz';
  result = replaceOnce(result, toolProgress,
    `if("external_subagent_model_confirmed"===e.type&&"string"==typeof e.message?.provider&&"string"==typeof e.message?.model)return __em={provider:e.message.provider,model_id:e.message.model,display:\`\${e.message.provider}/\${e.message.model}\`},!0;if(!0===e.externalTool){if("completed"===e.status||"failed"===e.status)__acpActive.delete(e.toolCallId);else __acpActive.set(e.toolCallId,e.externalToolName??e.toolName);return o=[...__acpActive.values()].at(-1),!0}if("message_end"===e.type&&__acpActive.size>0)__acpActive.clear(),o=void 0;${toolProgress}`);
  // M2 has already built this assistant payload; the event and final stay raw.
  const appendChildEvent = "void 0!==r&&e.appendEvent(t,r)}function C2(";
  result = replaceOnce(result, appendChildEvent,
    `if(r?.type===O2)r.payload.text=__omoQuoteExternalAssistantLog(r.payload.text,e.load?.(t)?.model);${appendChildEvent}`);
  result = replaceOnce(result, "let o=i.plan,s=F0({childDepth:r.depth",
    'let o=i.plan;if(__omoExternalTask(o))throw new Us("policy_denied","External subagents do not support workpool workers");let s=F0({childDepth:r.depth');
  result = replaceOnce(result, "function PQ(e,t,n,r){let i=",
    'function PQ(e,t,n,r){if(__omoExternalTask(e))return{error_message:t.message,failure_kind:t.kind};let i=');
  result = replaceOnce(result, 'function K3(e){return"not-continuable"===lb(',
    'function K3(e){if(__failedAcpTask(e))return"";return"not-continuable"===lb(');
  result = replaceOnce(result, '+W8(e.task_id),n),{...F5(e,t)',
    '+(__failedAcpTask(e)?`\\n\\n[task_id: ${e.task_id}]`:W8(e.task_id)),n),{...F5(e,t)');
  result = replaceOnce(result, 'continuation:!0}}(e.record,t.result,t.skills)',
    'continuation:!__failedAcpTask(e)}}(e.record,t.result,t.skills)');
  result = replaceOnce(result, "async#Ne(e){if(\"error\"!==e.outcome.status)return!1;",
    'async#Ne(e){if(__omoExternalTask(this.#Oe(e.taskId)))return!1;if("error"!==e.outcome.status)return!1;');
  const workflowMode = 'function Yoe(e,t){if(void 0===e.executionMode)return{};';
  result = replaceOnce(result, workflowMode,
    'function Yoe(e,t){if(void 0===e.executionMode)return{};if("agent"===t.kind&&e.executionMode.externalBridge?.isExternalRoute(t.agent)&&"auto"===e.executionMode.config.task?.default_execution_mode&&void 0===e.executionMode.agents[t.agent]?.executionMode&&void 0===e.executionMode.config.agents?.[t.agent]?.execution_mode)return{execution_mode:"in-process"};if("category"===t.kind&&e.executionMode.externalBridge?.isExternalCategoryRoute(t.category)&&"auto"===e.executionMode.config.task?.default_execution_mode&&void 0===e.executionMode.config.categories?.[t.category]?.execution_mode)return{execution_mode:"in-process"};');
  // Carry the real category from the native record (KQ) through ZQ to
  // the runner/adaptor; no fake agent is synthesized for categories.
  const dyAgent = "...void 0!==t.agent_type?{agentType:t.agent_type}:{},...void 0!==a?{instructions:a}:{},";
  result = replaceOnce(result, dyAgent,
    "...void 0!==t.agent_type?{agentType:t.agent_type}:{},...void 0!==r.category?{category:r.category}:{},...void 0!==t.category?{category:t.category}:{},...void 0!==a?{instructions:a}:{}," );
  // No persistence hook is needed for the ACP model: the staged runtime
  // emits message:{provider,model} and the native S2 observer already
  // persists only effective_model under its nX guard. record.model stays
  // the external-task/* sentinel; resolved_model is never touched.
  // Presentation-only carriage: prefer effective_model in the DAG line.
  result = replaceOnce(result, 'r=n?.resolved_model?.display??n?.model??("agent"===e.route.kind?e.route.model:void 0);',
    'r=n?.effective_model?.display??n?.resolved_model?.display??n?.model??e.route.model;');
  result = replaceOnce(result, 'childRecord:n.taskRecord},{name:"workflow",label:"Workflow",description:vle,parameters:gle,execute:(e,t)=>wle(i,t)',
    'childRecord:n.taskRecord,externalBridge:t.externalBridge},{name:"workflow",label:"Workflow",description:vle,parameters:gle,execute:async(e,t)=>__omoAcpDagModels(await wle(i,t),n.taskRecord)');
  // Presentation-only carriage: prefer effective_model in the task list.
  result = replaceOnce(result, 'GF({category:e.category,agentType:e.subagent_type,resolvedModel:e.resolved_model,model:e.model})',
    'GF({category:e.category,agentType:e.subagent_type,resolvedModel:e.resolved_model,effectiveModel:e.effective_model,model:e.model})');
  result = replaceOnce(result, 'GF({category:e.category,agentType:e.agent_type,resolvedModel:e.resolved_model,model:e.model})',
    'GF({category:e.category,agentType:e.agent_type,resolvedModel:e.resolved_model,effectiveModel:e.effective_model,model:e.model})');
  result = replaceOnce(result, '...void 0===t.resolved_model?{}:{resolved_model:t.resolved_model},status:t.status',
    '...void 0===t.resolved_model?{}:{resolved_model:t.resolved_model},...void 0===t.effective_model?{}:{effective_model:t.effective_model},status:t.status');
  result = replaceOnce(result, 'if("agent"===e.kind){let t=NF(e.agent);return void 0===e.model?`agent:${t}`:`agent:${t}(${NF(e.model)})`}return`category:${NF(e.category)}`',
    'if("agent"===e.kind){let t=NF(e.agent);return void 0===e.model?`agent:${t}`:`agent:${t}(${NF(e.model)})`}return void 0===e.model?`category:${NF(e.category)}`:`category:${NF(e.category)}(${NF(e.model)})`');
  result = replaceOnce(result, 'pz(i.task_id,{name:i.name,taskSummary:i.task_summary,description:i.description,category:i.category,agentType:i.agent_type,resolvedModel:i.resolved_model,model:i.model}',
    'pz(i.task_id,{name:i.name,taskSummary:i.task_summary,description:i.description,category:i.category,agentType:i.agent_type,resolvedModel:i.resolved_model,effectiveModel:i.effective_model,model:i.model}');
  result = replaceOnce(result, 'function G5(e){let{item:t,result:n}=e;return{..."category"===t.kind?{category:t.category}:{agentType:t.subagentType},...void 0===n.resolved_model?{}:{resolvedModel:n.resolved_model},',
    'function G5(e){let{item:t,result:n}=e;return{..."category"===t.kind?{category:t.category}:{agentType:t.subagentType},...void 0===n.resolved_model?{}:{resolvedModel:n.resolved_model},...void 0===n.effective_model?{}:{effectiveModel:n.effective_model},');
  // Allow explicit acp:<backend>/<model-id> overrides only on ACP-routed targets,
  // and preserve model across DAG route persistence, fingerprinting, and recovery.
  const acpModelHelp = "Use saved routing by default. Only override an ACP model if the user explicitly requests it, using an exact acp:<external-role>/<model-id> ref on an ACP-routed target.";
  result = replaceOnce(result, "Each node targets EITHER category OR subagent_type, never both; model is an explicit override valid only alongside subagent_type.",
    `Each node targets EITHER category OR subagent_type, never both. Omit node model by default. An ordinary model override is only valid alongside subagent_type. ${acpModelHelp}`);
  result = replaceOnce(result, "NEVER combine model with category: a category-routed task always takes its model from omo.json (categories.<name>.models), so passing both fails with invalid_arguments.",
    `Ordinary category-routed tasks take their model from omo.json; do not pass an ordinary model alongside category. ${acpModelHelp}`);
  for (const description of [
    "Explicit model override, e.g. anthropic/claude-opus-4, for a custom omo.json agent named by subagent_type. Refused with category (categories.<name>.models routes it) and with a builtin agent such as explore, librarian, plan-consultant or plan-reviewer, which runs on its designated chain (agents.<name>.models routes it).",
    "Model override for this task. Only valid when the item's effective target is a custom agent named by subagent_type; rejected with a category target or a builtin agent.",
    "Explicit model override for a custom omo.json agent named by subagent_type; rejected alongside category or a builtin agent, which take their model from omo.json.",
  ]) {
    result = replaceOnce(result, description,
      `An ordinary explicit model is only valid for a custom native agent named by subagent_type. ${acpModelHelp}`);
  }
  result = replaceOnce(result,
    'function z8(e){let t=F8(e.category),n=F8(e.subagent_type);if(t&&n)return{kind:"error",error:{code:"both_targets",message:"Provide EITHER category OR subagent_type, not both. Remove one and retry."}};if(t&&F8(e.model))return{kind:"error",error:{code:"category_with_model",message:"Provide EITHER category OR model, never both. A category-routed task always takes its model from the omo.json category config; a call-site model override would silently bypass that routing. Remove model and retry, or configure categories.<name>.model or categories.<name>.models in omo.json."}};if(n&&F8(e.model)){let t=Yk(e.subagent_type.trim());if(Object.hasOwn(ma,t))return{kind:"error",error:{code:"agent_with_model",message:L8(t)}}}return F8(e.category)?{kind:"category",category:Qu(e.category.trim())}:F8(e.subagent_type)?{kind:"subagent_type",subagentType:e.subagent_type.trim()}:{kind:"error",error:{code:"no_target",message:\'You MUST provide EITHER category OR subagent_type. Omitting BOTH will FAIL. Example: task(category="quick", prompt="...") or task(subagent_type="plan-reviewer", prompt="...").\'}}}',
    'function z8(e,b){let t=F8(e.category),n=F8(e.subagent_type),a=F8(e.model)&&e.model.trim().startsWith("acp:");if(t&&n)return{kind:"error",error:{code:"both_targets",message:"Provide EITHER category OR subagent_type, not both. Remove one and retry."}};if(t&&F8(e.model)&&!(a&&b?.isExternalCategoryRoute?.(Qu(e.category.trim()))))return{kind:"error",error:{code:"category_with_model",message:"Provide EITHER category OR model, never both. A category-routed task always takes its model from the omo.json category config; a call-site model override would silently bypass that routing. Remove model and retry, or configure categories.<name>.model or categories.<name>.models in omo.json."}};if(n&&F8(e.model)){let t=Yk(e.subagent_type.trim());if(Object.hasOwn(ma,t)&&!(a&&b?.isExternalRoute?.(e.subagent_type.trim())))return{kind:"error",error:{code:"agent_with_model",message:L8(t)}}}return F8(e.category)?{kind:"category",category:Qu(e.category.trim())}:F8(e.subagent_type)?{kind:"subagent_type",subagentType:e.subagent_type.trim()}:{kind:"error",error:{code:"no_target",message:\'You MUST provide EITHER category OR subagent_type. Omitting BOTH will FAIL. Example: task(category="quick", prompt="...") or task(subagent_type="plan-reviewer", prompt="...").\'}}}');
  result = replaceOnce(result, 'let d=z8(n);if("error"===d.kind)return B8(d.error.message',
    'let d=z8(n,e.externalBridge);if("error"===d.kind)return B8(d.error.message');
  result = replaceOnce(result, 'let l=d.runInBackground,u=function(e){let t=U8(e)',
    'let l=d.runInBackground,u=function(e,__b){let t=U8(e)');
  result = replaceOnce(result, 'l=z8({category:s,subagent_type:a,model:d});',
    'l=z8({category:s,subagent_type:a,model:d},__b);');
  result = replaceOnce(result, 'return{kind:"ok",items:r}}(r);if("error"===u.kind){if("single"===a.kind&&"item_target"===u.error.code){let e=z8(r);if("error"===e.kind)return J8(e.error.message)}return J8(u.error.message)}',
    'return{kind:"ok",items:r}}(r,e.externalBridge);if("error"===u.kind){if("single"===a.kind&&"item_target"===u.error.code){let __d=z8(r,e.externalBridge);if("error"===__d.kind)return J8(__d.error.message)}return J8(u.error.message)}');
  result = replaceOnce(result, 'function cle(e){let t=[];for(let n of e){let e=z8({...void 0===n.category?{}:{category:n.category},...void 0===n.subagent_type?{}:{subagent_type:n.subagent_type},...void 0===n.model?{}:{model:n.model}});"error"===e.kind&&t.push({node_id:n.id,code:e.error.code,message:e.error.message})}return t}',
    'function cle(e,b){let t=[];for(let n of e){let r=z8({...void 0===n.category?{}:{category:n.category},...void 0===n.subagent_type?{}:{subagent_type:n.subagent_type},...void 0===n.model?{}:{model:n.model}},b);"error"===r.kind&&t.push({node_id:n.id,code:r.error.code,message:r.error.message})}return t}');
  result = replaceOnce(result, 'function fle(e){return{key:e.key,name:e.name,nodes:e.nodes.map(e=>{let t={id:e.id,prompt:e.prompt,...void 0===e.label?{}:{label:e.label},...void 0===e.dependsOn?{}:{dependsOn:e.dependsOn},...void 0===e.task_summary?{}:{task_summary:e.task_summary},...void 0===e.description?{}:{description:e.description},...void 0===e.load_skills?{}:{load_skills:e.load_skills}};return void 0!==e.category?{...t,category:e.category}:{...t,subagent_type:e.subagent_type,...void 0===e.model?{}:{model:e.model}}})}}',
    'function fle(e){return{key:e.key,name:e.name,nodes:e.nodes.map(e=>{let t={id:e.id,prompt:e.prompt,...void 0===e.label?{}:{label:e.label},...void 0===e.dependsOn?{}:{dependsOn:e.dependsOn},...void 0===e.task_summary?{}:{task_summary:e.task_summary},...void 0===e.description?{}:{description:e.description},...void 0===e.load_skills?{}:{load_skills:e.load_skills}};return void 0!==e.category?{...t,category:e.category,...void 0===e.model?{}:{model:e.model}}:{...t,subagent_type:e.subagent_type,...void 0===e.model?{}:{model:e.model}}})}}');
  result = replaceOnce(result, 'let r=cle(n.nodes);if(r.length>0)return ple(r);',
    'let r=cle(n.nodes,e.externalBridge);if(r.length>0)return ple(r);');
  result = replaceOnce(result, 'let i=cle(r.nodes);if(i.length>0)return ple(i);',
    'let i=cle(r.nodes,e.externalBridge);if(i.length>0)return ple(i);');
  result = replaceOnce(result, 'function vre(e){return void 0!==e.category?{kind:"category",category:e.category}:{kind:"agent",agent:e.subagent_type.trim(),...void 0===e.model?{}:{model:e.model}}}',
    'function vre(e){return void 0!==e.category?{kind:"category",category:e.category,...void 0===e.model?{}:{model:e.model}}:{kind:"agent",agent:e.subagent_type.trim(),...void 0===e.model?{}:{model:e.model}}}');
  result = replaceOnce(result, 'function tie(e){return{nodeId:e.id,label:e.label??e.id,dependsOn:e.dependsOn??[],prompt:e.prompt,route:void 0!==e.category?{kind:"category",category:e.category}:{kind:"agent",agent:e.subagent_type,...void 0===e.model?{}:{model:e.model}},',
    'function tie(e){return{nodeId:e.id,label:e.label??e.id,dependsOn:e.dependsOn??[],prompt:e.prompt,route:void 0!==e.category?{kind:"category",category:e.category,...void 0===e.model?{}:{model:e.model}}:{kind:"agent",agent:e.subagent_type,...void 0===e.model?{}:{model:e.model}},');
  result = replaceOnce(result, '..."category"===r.route.kind?{category:r.route.category}:{subagent_type:r.route.agent,...void 0===r.route.model?{}:{model:r.route.model}},name:r.id,...void 0===i.description?{}:{description:i.description},run_in_background:!0};if("category"!==r.route.kind&&void 0!==e.nodeSpawnPolicy)',
    '..."category"===r.route.kind?{category:r.route.category,...void 0===r.route.model?{}:{model:r.route.model}}:{subagent_type:r.route.agent,...void 0===r.route.model?{}:{model:r.route.model}},name:r.id,...void 0===i.description?{}:{description:i.description},run_in_background:!0};if("category"!==r.route.kind&&void 0!==e.nodeSpawnPolicy)');
  result = replaceOnce(result, '..."category"===r.route.kind?{category:r.route.category}:{subagent_type:r.route.agent,...void 0===r.route.model?{}:{model:r.route.model}},name:r.id,...void 0===i.description?{}:{description:i.description},run_in_background:!0}}function nae(',
    '..."category"===r.route.kind?{category:r.route.category,...void 0===r.route.model?{}:{model:r.route.model}}:{subagent_type:r.route.agent,...void 0===r.route.model?{}:{model:r.route.model}},name:r.id,...void 0===i.description?{}:{description:i.description},run_in_background:!0}}function nae(');
  return result;
}

async function checkPluginParents(root, label) {
  for (const directory of [join(root, "plugin"), dirname(join(root, plugin))]) {
    if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) {
      throw new Error(`${label} plugin parents must be real directories inside the package`);
    }
  }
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
  await checkPluginParents(source, "Source");
  const original = await readFile(join(source, plugin));
  const hash = createHash("sha256").update(original).digest("hex");
  if (packageInfo.version !== version || hash !== expectedHash) throw new Error(`OMO source version or task plugin hash does not match ${version}`);
  const patched = patch(original.toString("utf8"));
  await mkdir(destination);
  for (const entry of await readdir(source)) {
    await cp(join(source, entry), join(destination, entry), { recursive: true, force: false, errorOnExist: true });
  }
  const target = join(destination, plugin);
  await checkPluginParents(destination, "Staged");
  if (!(await lstat(target)).isFile()) throw new Error("Staged task plugin is not a regular file");
  await writeFile(target, patched);
  for (const [sourceName, targetName = sourceName] of runtimeFiles) {
    await cp(fileURLToPath(new URL(sourceName, import.meta.url)), join(dirname(target), targetName), { errorOnExist: true, force: false });
  }
  try {
    await lstat(join(destination, "node_modules"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await symlink(dirname(source), join(destination, "node_modules"), process.platform === "win32" ? "junction" : "dir");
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
